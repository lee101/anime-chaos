import { Material } from '../core/scene'
import { GRAVITY } from '../core/world'
import { AIR_WORK, CAPILLARY, FLOW_STEP, RHO } from './basin'
import type { Basin } from './basin'

const ROUGHNESS = FLOW_STEP * GRAVITY * 0.026
const DRAG = 1 + FLOW_STEP * 0.035
const FOAM_DECAY = Math.exp(-FLOW_STEP / 1.62)
const FILM_DECAY = Math.exp(-FLOW_STEP / 48)
// Merge short dry gaps so even a fragmented row needs at most ceil(cols / 8) runs.
const RUN_STRIDE = 8

// Only damp the normal component on open approaches to a chart edge. Walk
// in from the sea, stopping at the first break in the surveyed water.
function beach(b: Basin, stride: number, span: number, lanes: number, pitch: number): Float32Array {
  const drag = new Float32Array(b.count)
  if (!b.sea.charted || (b.cols - 1) * b.step <= 128 || (b.rows - 1) * b.step <= 128) return drag
  for (let lane = 0; lane < lanes; lane++) {
    for (let sign = -1; sign <= 1; sign += 2) {
      let i = lane * pitch + (sign < 0 ? (span - 1) * stride : 0)
      for (let d = 0.5 * b.step; d < 18; d += b.step) {
        const j = i + sign * stride
        if (!b.rest[i] || !b.rest[j]) break
        const face = Math.min(i, j)
        if ((stride === 1 ? b.sillX : b.sillZ)[face] >= b.tide) break
        drag[face] = FLOW_STEP * 2.4 * (1 - d / 18) ** 2
        i = j
      }
    }
  }
  return drag
}

// A face can carry inertia only from a submerged donor. A wet column can
// nevertheless start a new overtopping flow into an entirely dry neighbour.
function discharge(
  a: number,
  b: number,
  ha: number,
  hb: number,
  sill: number,
  q: number,
  gravity: number,
  absorption: number,
  paved: boolean,
): number {
  const left = a + ha
  const right = b + hb
  if (!q && Math.abs(left - right) < 1e-10) return 0
  const crest = Math.max(a, b, sill)
  const x = left > crest ? left - crest : 0
  const y = right > crest ? right - crest : 0
  const depth = x > y ? x : y
  // Arrest films, not their volume. They can pool and remobilize later.
  if (depth <= CAPILLARY) return 0
  if (!(q > 0 ? x : y)) q = 0
  const h = depth < 0.05 ? 0.05 : depth
  // The same reach carries a faster sheet while the paving is exposed.
  // Halving effective Manning roughness quarters the quadratic resistance.
  const friction = q ? ((paved ? 0.25 : 1) * ROUGHNESS * Math.abs(q)) / (h * h * Math.cbrt(h)) : 0
  const flow = (q + gravity * depth * (x - y)) / (DRAG + friction + absorption)
  const mass = Math.max(0.1, 0.5 * (ha + hb))
  // At a raised sill only the donor's water above the lip can cross.
  // In an unobstructed pool inertia may instead empty a shallow donor.
  const opening = flow > 0 ? (crest > a ? x : depth) : crest > b ? y : depth
  const limit = 12 * Math.min(opening, mass)
  return Math.max(-limit, Math.min(limit, flow))
}

// A free sheet breaks in the pool BELOW the lip. Its fall does not
// accelerate the horizontal face. Use only unspent work of this transfer,
// and limit the air to 8% of incoming volume even on a high drop.
function plunge(
  b: Basin,
  i: number,
  q: number,
  drop: number,
  tail: number,
  next: number,
  limit: number,
  after: number,
): void {
  const fall = drop - Math.max(tail, next) - 0.25
  if (fall <= 0 || Math.min(tail, next) <= 0.08) return
  const loss = (0.5 * RHO * (limit - q * q)) / after
  const sheet = (FLOW_STEP / b.step) * Math.abs(q)
  const work = Math.min(loss, RHO * GRAVITY * fall * sheet)
  const dose = Math.min(work / AIR_WORK, (0.08 / 0.008) * sheet)
  b.foam[i] += (1 - b.foam[i]) * (dose / (1 + dose))
}

// Opposing jets mix as the entry cavity closes. Spend the incoming
// momentum only on the fraction filled above the quiet strain rate.
// Neither a passing small swell nor an advancing sheet is a cavity.
function closeCavity(b: Basin, i: number, q: number, next: number, gain: number): number {
  const deficit = b.rest[i] - next
  if (deficit <= 0) return q
  const closure = Math.min(1, 2 * deficit) * (gain - 1.5 * FLOW_STEP)
  return q / (1 + (4 * closure) / b.step)
}

// Pressure work uses the head halfway through the accepted transfer. Using
// the old head here pays twice for a steep crest, and keeping q fixed as a
// face drains increases its kinetic energy. Limit only that face's residual
// momentum; neither change the volume transferred nor tax a separate pool.
function residual(
  q: number,
  prior: number,
  a: number,
  b: number,
  ha: number,
  hb: number,
  nextA: number,
  nextB: number,
  gravity: number,
  basin: Basin,
  receiver: number,
): number {
  const before = Math.max(0.1, (ha + hb) * 0.5)
  const after = Math.max(0.1, (nextA + nextB) * 0.5)
  const work = gravity * q * (2 * a + ha + nextA - (2 * b + hb + nextB))
  const limit = after * ((prior * prior) / before + work)
  if (q * q > limit) q = Math.sign(q) * Math.sqrt(Math.max(0, limit))
  else if (Math.abs(a - b) > 0.25) {
    if (q > 0) plunge(basin, receiver, q, a - b, hb, nextB, limit, after)
    else plunge(basin, receiver, q, b - a, ha, nextA, limit, after)
  }
  const next = q > 0 ? nextB : nextA
  const gain = next - (q > 0 ? hb : ha)
  return gain > 1.5 * FLOW_STEP ? closeCavity(basin, receiver, q, next, gain) : q
}

// Bedload advances one ground interval per exchange. Alternate sending
// sites, so a deposit cannot be picked up again in the same sweep, even
// where several jets converge. The finer chart resolves the halfway sill.
function scour(
  b: Basin,
  i: number,
  j: number,
  q: number,
  depth: Float64Array,
  sill: number,
  from: number,
  pitch: number,
  phase: number,
): number {
  const { ground: g, bed, h } = b
  const stride = b.step / g.step
  const dir = q > 0 ? pitch : -pitch
  const col = from % g.cols
  const row = (from - col) / g.cols
  if (stride === 1 && ((col + row) & 1) !== phase) return q

  // No bed transport over a solid or under a dry gap. Require a
  // submerged path along the actual bed at both ends of the solve.
  const lip = Math.max(bed[i], bed[j], sill)
  const left = bed[i] + Math.min(h[i], depth[i]) - lip
  const right = bed[j] + Math.min(h[j], depth[j]) - lip
  if (Math.min(left, right) < 0.04) return q
  const mid = stride === 2 ? g.heights[phase ? from : from + dir] : -Infinity
  if (sill > Math.max(bed[i], bed[j], mid)) return q

  // Incipient motion at 1.1 m/s. Bound pickup by both the moving water
  // (up to 4.5% by mass over the two phases) and its remaining kinetic
  // energy. Pay for rolling, uphill travel and lifting the receiving
  // water column when material lands on a coarse hydraulic post.
  const section = (bed[i] + bed[j]) * 0.5 + (h[i] + h[j] + depth[i] + depth[j]) * 0.25 - lip
  const speed = Math.abs(q) / section
  if (speed <= 1.1) return q
  const capacity = 0.09 * RHO * FLOW_STEP * b.step * Math.abs(q) * (1 - (1.1 / speed) ** 2)
  const mean = Math.max(0.1, 0.5 * (depth[i] + depth[j]))
  const energy = (0.5 * RHO * b.area * q * q) / mean
  const lift = Math.max(0, g.heights[from + dir] - g.heights[from])
  const head = stride === 2 && !phase ? 0 : depth[q > 0 ? j : i]
  // Four converging faces can raise the receiving bed by at most a
  // fifth of its submerged section before the next survey.
  const rise = 0.05 * Math.min(left, right)
  const water = head ? (RHO / 1.5) * stride * stride * (head + 2 * rise) : 0
  const cost = GRAVITY * (0.35 * g.step + lift + rise + water)
  const load = Math.min(capacity, (0.1 * energy) / cost, 1.5 * g.step * g.step * rise)
  const x = g.x + col * g.step
  const z = g.z + row * g.step
  const moved = -b.terrain.transferRubble(x, z, -load)
  if (!moved) return q
  const run = q > 0 ? g.step : -g.step
  b.terrain.transferRubble(pitch === 1 ? x + run : x, pitch === 1 ? z : z + run, moved)
  return q * Math.sqrt(1 - (moved * cost) / energy)
}

export class Bore {
  private readonly b: Basin
  private readonly dragX: Float32Array
  private readonly dragZ: Float32Array
  private readonly depth: Float64Array
  private readonly oldX: Float64Array
  private readonly oldZ: Float64Array
  private readonly source: Int32Array
  private readonly instigator: Int32Array
  private readonly runs: Int32Array
  private phase = 0

  constructor(b: Basin) {
    this.b = b
    this.dragX = beach(b, 1, b.cols, b.rows, b.cols)
    this.dragZ = beach(b, b.cols, b.rows, b.cols, 1)
    this.depth = new Float64Array(b.count)
    this.oldX = new Float64Array(b.count)
    this.oldZ = new Float64Array(b.count)
    this.source = b.swash
    this.instigator = new Int32Array(b.count)
    this.runs = new Int32Array(3 * b.rows * Math.ceil(b.cols / RUN_STRIDE))
  }

  step(): void {
    const { b, dragX, dragZ, runs, oldX, oldZ } = this
    if (!b.active) return
    const { cols, rows, left, right, front, back, bed, h, east, south, sillX, sillZ } = b
    const { rest, damp, rise, foam, vx, vz, source, instigator } = b
    const { material, cols: pitch } = b.ground
    const stride = b.step / b.ground.step
    const ratio = FLOW_STEP / b.step
    const gravity = GRAVITY * ratio
    const lo = Math.max(0, left - 1)
    const hi = Math.min(cols - 1, right + 1)
    const start = Math.max(0, front - 1)
    const end = Math.min(rows - 1, back + 1)

    // Predict from the same surface throughout. Only cut faces touching the
    // original work rectangle; adding a neighbour must not advance it again.
    let used = 0
    let tagged = 0
    for (let v = start; v <= end; v++) {
      const inside = v >= front && v <= back
      const eastEnd = inside ? hi : lo
      const southEnd = v < end ? right : -1
      let first = lo
      let last = lo - RUN_STRIDE
      for (let u = lo, i = v * cols + lo; u <= hi; u++, i++) {
        // Test both possible donors before fetching the bed, sill and drag.
        // Even dry pairs must overwrite any externally supplied momentum.
        const here = h[i]
        const post = stride * (v * pitch + u)
        // Pavement only affects resistance to existing momentum. In particular
        // a dry run or a first crossing needs no material survey.
        const exposed = !rest[i]
        const x =
          u < eastEnd && (here || h[i + 1])
            ? discharge(
                bed[i],
                bed[i + 1],
                here,
                h[i + 1],
                sillX[i],
                east[i],
                gravity,
                dragX[i],
                exposed &&
                  east[i] !== 0 &&
                  !rest[i + 1] &&
                  material[post] <= Material.Road &&
                  material[post + 1] <= Material.Road &&
                  material[post + stride] <= Material.Road,
              )
            : 0
        const z =
          u >= left && u <= southEnd && (here || h[i + cols])
            ? discharge(
                bed[i],
                bed[i + cols],
                here,
                h[i + cols],
                sillZ[i],
                south[i],
                gravity,
                dragZ[i],
                exposed &&
                  south[i] !== 0 &&
                  !rest[i + cols] &&
                  material[post] <= Material.Road &&
                  material[post + pitch] <= Material.Road &&
                  material[post + stride * pitch] <= Material.Road,
              )
            : 0
        if (x) oldX[i] = east[i]
        if (z) oldZ[i] = south[i]
        east[i] = x
        south[i] = z
        const w = u > lo ? east[i - 1] : 0
        const n = v > start ? south[i - cols] : 0
        const moving = x || z || w || n
        if (!moving) {
          if (!here && !rest[i] && !damp[i] && !rise[i]) continue
          // A distant exchange can put an entire quiet bay inside the
          // rectangle. It has no transfer, tracer, film or velocity to age.
          if (
            here === rest[i] &&
            !foam[i] && !damp[i] && !rise[i] &&
            !vx[i] && !vz[i] && !source[i] && !instigator[i]
          ) continue
        }
        tagged |= source[i] | instigator[i]

        // Keep the fringe until all four sides of the final rectangle are known.
        if (u - last >= RUN_STRIDE) {
          if (last >= first) {
            runs[used++] = v
            runs[used++] = first
            runs[used++] = last
          }
          first = u
        }
        last = u
        if (!moving) continue
        if (!inside || u < left || u > right) b.include(u, v)

        // West and north were predicted earlier. Only the donor can scale
        // a face, so no later node can change this node's outgoing total.
        const out = ratio * (Math.max(x, 0) + Math.max(z, 0) - Math.min(w, 0) - Math.min(n, 0))
        if (out > 0 && out >= here * (1 - 4 * Number.EPSILON)) {
          const share = (here * (1 - 8 * Number.EPSILON)) / out
          if (x > 0) east[i] *= share
          if (z > 0) south[i] *= share
          if (w < 0) east[i - 1] *= share
          if (n < 0) south[i - cols] *= share
        }
      }
      if (last >= first) {
        runs[used++] = v
        runs[used++] = first
        runs[used++] = last
      }
    }
    this.transfer(ratio, used, tagged)
    this.publish(gravity, used, tagged)
    this.phase ^= 1
  }

  private transfer(ratio: number, used: number, tagged: number): void {
    const { b, depth, source, instigator, runs } = this
    const { left, right, front, back, cols, h, east, south } = b
    for (let r = 0; r < used; r += 3) {
      const v = runs[r]
      if (v < front || v > back) continue
      const first = (runs[r + 1] = Math.max(left, runs[r + 1]))
      const last = (runs[r + 2] = Math.min(right, runs[r + 2]))
      for (let u = first, i = v * cols + first; u <= last; u++, i++) {
        const w = u > left ? east[i - 1] : 0
        const n = v > front ? south[i - cols] : 0
        const e = east[i]
        const s = south[i]
        if (!w && !n && !e && !s) {
          depth[i] = h[i]
          if (tagged) {
            source[i] = b.source[i]
            instigator[i] = b.instigator[i]
          }
          continue
        }
        // The identical signed face amount is subtracted here and added on
        // the other side. Never round away the first deposit on dry ground.
        depth[i] = h[i] + (ratio * w - ratio * e + (ratio * n - ratio * s))
        // Every endpoint of a live face participated in prediction. Without
        // a single tag among them there is no cause to trace or stage.
        if (!tagged) continue

        // Follow the largest accepted inflow. A drawdown also travels into
        // quiet water: the new donor inherits the cause of the draining face.
        // Stage both IDs so a sweep cannot carry a cause across several cells.
        let from = i
        const incoming = Math.max(w, n, -e, -s)
        if (incoming > 0) {
          const j =
            incoming === w ? i - 1 : incoming === n ? i - cols : incoming === -e ? i + 1 : i + cols
          if (b.source[j] || b.instigator[j]) from = j
        }
        if (from === i && !b.source[i] && !b.instigator[i]) {
          const out = Math.max(-w, -n, e, s)
          if (out > 0)
            from = out === -w ? i - 1 : out === -n ? i - cols : out === e ? i + 1 : i + cols
        }
        source[i] = b.source[from]
        instigator[i] = b.instigator[from]
      }
    }
  }

  private publish(gravity: number, used: number, tagged: number): void {
    const { b, depth, source, instigator, oldX, oldZ, runs } = this
    const { front, back, cols, h, bed, east, south, foam, damp, rest } = b
    const { material, cols: pitch } = b.ground
    const stride = b.step / b.ground.step
    const offset = (stride - 1) * this.phase
    let shifted = false
    let sites = 0
    for (let r = 0; r < used; r += 3) {
      const v = runs[r]
      if (v < front || v > back) continue
      const first = runs[r + 1]
      const last = runs[r + 2]
      let west = 0
      for (let u = first, i = v * cols + first; u <= last; u++, i++) {
        const before = h[i]
        const after = depth[i]
        if (!before && !after && !rest[i] && !damp[i] && !b.rise[i]) continue
        const rise = (after - before) / FLOW_STEP
        // Traversal is west-to-east, then north-to-south: h still holds the
        // old depth at both ends. Incoming faces have already been corrected.
        if (east[i]) {
          const j = i + 1
          east[i] = residual(
            east[i],
            oldX[i],
            bed[i],
            bed[j],
            before,
            h[j],
            after,
            depth[j],
            gravity,
            b,
            east[i] > 0 ? j : i,
          )
          if (Math.abs(east[i]) > 0.1) {
            const from = stride * (v * pitch + u) + (east[i] > 0 ? offset : stride - offset)
            if (material[from] === Material.Ruin) {
              const q = east[i]
              east[i] = scour(b, i, j, q, depth, b.sillX[i], from, 1, this.phase)
              if (east[i] !== q) shifted = true
            }
          }
        }
        if (south[i]) {
          const j = i + cols
          south[i] = residual(
            south[i],
            oldZ[i],
            bed[i],
            bed[j],
            before,
            h[j],
            after,
            depth[j],
            gravity,
            b,
            south[i] > 0 ? j : i,
          )
          if (Math.abs(south[i]) > 0.1) {
            const from = stride * (v * pitch + u) + pitch * (south[i] > 0 ? offset : stride - offset)
            if (material[from] === Material.Ruin) {
              const q = south[i]
              south[i] = scour(b, i, j, q, depth, b.sillZ[i], from, pitch, this.phase)
              if (south[i] !== q) shifted = true
            }
          }
        }
        b.rise[i] = rise
        h[i] = after
        // Each open face contributes the same half-velocity to both posts.
        // Pass it east in a register and south in the spent momentum slot.
        // A gap between runs never has a crossing, even at the chart edge.
        const north = v > front && south[i - cols] ? oldZ[i - cols] : 0
        const x = east[i] ? east[i] / Math.max(0.2, after + depth[i + 1]) : 0
        const z = south[i] ? south[i] / Math.max(0.2, after + depth[i + cols]) : 0
        const vx = after > 0 ? west + x : 0
        const vz = after > 0 ? north + z : 0
        west = x
        oldZ[i] = z
        b.vx[i] = vx
        b.vz[i] = vz
        if (tagged) {
          const quiet = after === rest[i] && !rise && !vx && !vz
          b.source[i] = quiet ? 0 : source[i]
          b.instigator[i] = quiet ? 0 : instigator[i]
        }

        // Runs are disjoint and ordered, so sites <= i. Reuse the spent
        // source slots rather than visiting the entire harbour again.
        // A steady race on flooded ground can have flow without rise.
        if (rest[i] ? rise >= 0.12 && after >= rest[i] + 0.08 : rise || vx || vz)
          b.swash[sites++] = i

        // Preserve entry froth; only converging, steep or supercritical
        // fronts entrain more air. A smooth travelling swell stays clear.
        let froth = after > 0 ? foam[i] * FOAM_DECAY : 0
        if (rise > 0.08 && vx * vx + vz * vz + rise * rise > 0.55 * GRAVITY * after) {
          froth += (1 - froth) * Math.min(1, FLOW_STEP * 0.46 * (rise - 0.08))
        }
        foam[i] = froth < 1e-5 ? 0 : froth
        // A pore film can darken dry paving well before the first mobile
        // sheet. Once pinned it no longer refreshes itself every solve.
        if (!rest[i] && after > CAPILLARY) damp[i] = 1
        else if (damp[i] || after > before || before > CAPILLARY) {
          let film = damp[i] * FILM_DECAY
          if (before > CAPILLARY && after <= CAPILLARY) film = 1
          else if (!rest[i] && after > before && after > 0.00002)
            film = Math.max(film, Math.sqrt(after / CAPILLARY))
          damp[i] = film < 1e-5 ? 0 : film
        }
      }
    }
    b.swashCount = sites
    // Ground settled earlier this tick. Publish its newly marked spans
    // before the renderer clears them, including on intervening film frames.
    if (shifted) b.ground.revision++
  }
}
