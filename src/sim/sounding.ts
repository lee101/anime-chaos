import { recordHit } from '../core/damage'
import { clamp, normalize, saturate, set, v3 } from '../core/math'
import { TERRAIN_ID } from '../core/world'
import type { Ray, RayHit, WetSample } from '../core/world'
import { CAPILLARY } from './basin'
import type { Basin } from './basin'
import { shipWakes } from './ship-wake'

const UP = v3(0, 1, 0)
const CLIP = 1e-5
const SHAPE = 1
const FLOW = 2
const WET = 4
const PUMPED = 8

// A selected face carries the union of its posts in the low nibble
// and their intersection in the high nibble.
const ALL_WET = WET << 4
const ALL_FLOW = FLOW << 4

// Three rows of liquid occupancy per column, shifted north as we publish.
const NORTH = 1
const HERE = 2
const SOUTH = 4

// Signed three-bit surface drift. Resolve low speeds more finely than
// fast jets; floodVertex decodes 0, ±0.45, ±1.6 and ±3.45 m/s.
function drift(v: number): number {
  const speed = Math.abs(v)
  const n = speed < 0.22 ? 0 : speed < 1 ? 1 : speed < 2.5 ? 2 : 3
  return (v < 0 ? -n : n) & 7
}

// A pinned deposit stays in the volume ledger, not in the free surface.
function liquid(b: Basin, i: number): boolean {
  const depth = b.h[i]
  return depth > CAPILLARY || (depth > 0 && b.rest[i] > 0)
}

// Extend the surface through the bank, not up the bank. Only posts sharing
// a triangle edge can supply a head. An isolated cut stays under dry grade.
function shore(b: Basin, i: number, west: number, middle: number, east: number): number {
  const { h, bed, cols } = b
  let sum = 0,
    n = 0
  if (west & HERE) {
    sum += bed[i - 1] + h[i - 1]
    n++
  }
  if (west & SOUTH) {
    sum += bed[i + cols - 1] + h[i + cols - 1]
    n++
  }
  if (east & HERE) {
    sum += bed[i + 1] + h[i + 1]
    n++
  }
  if (east & NORTH) {
    sum += bed[i - cols + 1] + h[i - cols + 1]
    n++
  }
  if (middle & NORTH) {
    sum += bed[i - cols] + h[i - cols]
    n++
  }
  if (middle & SOUTH) {
    sum += bed[i + cols] + h[i + cols]
    n++
  }
  return sum / n
}

// A dry support at grade would draw a wedge of sea through a closed wall,
// all the way to the next post. Reflect the sea head about grade at the
// shared half-step so the triangle clips there, on the CPU and GPU alike.
// A newly wet neighbour behind a closed face needs the same clip as the
// original sea. An open run-up, though, may reach into the dry half-cell.
function dryShore(b: Basin, x: number, z: number, i: number, y: number): number {
  const { cols, rows, step, terrain, rest, h, bed } = b
  const px = b.x + x * step,
    pz = b.z + z * step,
    half = step / 2
  for (let dz = -1; dz <= 1; dz++) {
    if (z + dz < 0 || z + dz >= rows) continue
    for (let dx = -1; dx <= 1; dx++) {
      // Neither the centre nor the two off-diagonal posts share an edge.
      if (dx === dz || x + dx < 0 || x + dx >= cols) continue
      const j = i + dz * cols + dx
      if (!liquid(b, j)) continue
      const head = bed[j] + h[j]
      if (!rest[j]) {
        // Diagonal paths have two possible turns. Resolve those against
        // the actual wet triangle at contact rather than closing both.
        if (dx && dz) continue
        const sill = dx ? b.sillX : b.sillZ
        if (head - sill[Math.min(i, j)] > CAPILLARY) continue
      }
      const mid = terrain.height(px + dx * half, pz + dz * half)
      y = Math.min(y, 2 * mid - head)
    }
  }
  return y
}

// One survey for immersion, damage rays and the render mesh. The packed
// height, not the double-precision volume, defines the actual contact plane.
export class Sounding {
  private readonly b: Basin
  private readonly state: Uint8Array
  private readonly columns: Uint8Array
  private readonly bounds: Float32Array
  private readonly source: Int32Array
  private readonly instigator: Int32Array
  private readonly normal = v3()
  private displaced = 0

  // Last selected face, relative to its right-angle corner.
  private lastX = NaN
  private lastZ = NaN
  private i = 0
  private j = 0
  private k = 0
  private s = 0
  private t = 0

  constructor(b: Basin) {
    this.b = b
    this.state = new Uint8Array(b.count)
    this.columns = new Uint8Array(b.cols + 2)
    this.bounds = new Float32Array(2 * b.rows)
    // Producers may tag a face between solves. Keep the cause with the
    // published velocities, not a new impulse that hasn't moved water yet.
    this.source = new Int32Array(b.count)
    this.instigator = new Int32Array(b.count)
  }

  publish(): void {
    const { b, state } = this
    const wake = shipWakes.get(b)
    if (!wake) return this.publishFlow()
    const { grid, surface } = b
    const { count, post, original } = wake
    // Remove only the old short waves before recomputing long-wave bounds.
    // Their orbital displacement has no mean discharge to feed back to Bore.
    if (count) {
      grid.low = wake.low
      grid.high = wake.high
      for (let k = 0; k < count; k++) {
        const i = post[k]
        state[i] = wake.state[k]
        grid.data[2 * i] = original[2 * k]
        grid.data[2 * i + 1] = original[2 * k + 1]
      }
      this.displaced -= count
    }
    this.publishFlow()
    wake.advance()
    if (!count && !wake.count) return
    wake.low = grid.low
    wake.high = grid.high
    for (let k = 0; k < wake.count; k++) {
      const i = post[k]
      wake.state[k] = state[i]
      original[2 * k] = grid.data[2 * i]
      const flags = (original[2 * k + 1] = grid.data[2 * i + 1])
      state[i] |= SHAPE
      const y = Math.fround(surface[2 * i] + wake.lift[k])
      surface[2 * i] = y
      grid.low = Math.min(grid.low, y)
      grid.high = Math.max(grid.high, y)
      const air = flags & 255
      grid.data[2 * i + 1] = flags + Math.round((255 - air) * saturate(wake.air[k]))
    }
    this.displaced += wake.count
    grid.revision++
  }

  private publishFlow(): void {
    const b = this.b,
      { grid, cols, rows, surface, bed, h, rest, damp, foam, vx, vz, rise } = b
    const first = grid.revision === 0
    if (!first && !b.active) return
    const left = first ? 0 : Math.max(0, b.left - 1),
      right = first ? cols - 1 : Math.min(cols - 1, b.right + 1),
      front = first ? 0 : Math.max(0, b.front - 1),
      back = first ? rows - 1 : Math.min(rows - 1, b.back + 1)
    // Rebuild the one-post halo from live depths, not the previous publication.
    // The two padding bytes stay zero even when the rectangle meets the coast.
    const { columns, state } = this,
      start = Math.max(0, left - 1),
      end = Math.min(cols - 1, right + 1),
      datum = Math.fround(b.tide),
      { dry } = b.ground,
      stride = b.step / b.ground.step
    for (let x = start; x <= end; x++) {
      const i = front * cols + x
      columns[x + 1] = (front > 0 && liquid(b, i - cols) ? HERE : 0) | (liquid(b, i) ? SOUTH : 0)
    }
    let displaced = this.displaced,
      changed = first,
      resized = first
    for (let z = front; z <= back; z++) {
      const row = z * cols
      if (z + 1 < rows) {
        for (let x = start; x <= end; x++) {
          columns[x + 1] = (columns[x + 1] >> 1) | (liquid(b, row + cols + x) ? SOUTH : 0)
        }
      } else {
        for (let x = start; x <= end; x++) columns[x + 1] >>= 1
      }
      const oldLow = this.bounds[2 * z],
        oldHigh = this.bounds[2 * z + 1]
      let low = datum,
        high = datum,
        lostLow = false,
        lostHigh = false
      for (let x = left; x <= right; x++) {
        const i = row + x,
          middle = columns[x + 1],
          previous = state[i]
        let y: number,
          flags = 0,
          next = 0
        if (middle & HERE) {
          y = Math.fround(bed[i] + h[i])
          const air = foam[i] ? Math.round(255 * saturate(foam[i])) : 0
          flags = 0xff00 | air
          // The spare byte travels with the foam through film and replay.
          // Drying or slack patches lose their drift; clear currents need
          // no extra publication. The last two bits distinguish fronts
          // from the falling water at the same height on the way back.
          if (air) {
            const dh = rise[i]
            const front = dh < -0.18 ? 3 : dh < 0.18 ? 0 : dh < 1.5 ? 1 : 2
            flags |= (drift(vx[i]) << 24) | (drift(vz[i]) << 27) | (front << 30)
          }
          this.source[i] = b.source[i]
          this.instigator[i] = b.instigator[i]
          next = vx[i] || vz[i] || rise[i] ? WET | FLOW : WET
        } else {
          const west = columns[x] & (HERE | SOUTH),
            east = columns[x + 2] & (HERE | NORTH)
          const adjacent = west | middle | east
          // An unshaped dry post was already at datum, with no original
          // water. Away from the bank only a cut or a film can change it.
          if (
            !adjacent &&
            !previous &&
            !first &&
            bed[i] > b.tide &&
            !damp[i] &&
            !grid.data[2 * i + 1]
          )
            continue
          const head = adjacent ? shore(b, i, west, middle, east) : b.tide
          const support = Math.min(bed[i], head)
          if (adjacent && dry?.[stride * (z * b.ground.cols + x)]) {
            next = PUMPED
            y = Math.fround(dryShore(b, x, z, i, support))
          } else y = Math.fround(support)
          if (previous & WET) {
            this.source[i] = 0
            this.instigator[i] = 0
          }
        }
        const old = surface[2 * i]
        if (old === oldLow && y > old) lostLow = true
        if (old === oldHigh && y < old) lostHigh = true
        low = Math.min(low, y)
        high = Math.max(high, y)
        if (damp[i]) flags |= Math.round(255 * saturate(damp[i])) << 16
        if (old !== y || grid.data[2 * i + 1] !== flags >>> 0) {
          surface[2 * i] = y
          grid.data[2 * i + 1] = flags
          changed = true
        }
        if (y !== datum || !!(next & WET) !== rest[i] > 0) next |= SHAPE
        if (next !== previous) {
          displaced += (next & SHAPE) - (previous & SHAPE)
          state[i] = next
        }
      }
      // Retain extrema from untouched water. Only an extremum retreating
      // inside a partial row can require looking at that row's other posts.
      if (!first) {
        if (!lostLow) low = Math.min(low, oldLow)
        if (!lostHigh) high = Math.max(high, oldHigh)
        if (low > oldLow || high < oldHigh) {
          for (let x = 0; x < cols; x++) {
            if (x === left) x = right + 1
            if (x === cols) break
            const y = surface[2 * (row + x)]
            low = Math.min(low, y)
            high = Math.max(high, y)
          }
        }
      }
      if (low !== oldLow || high !== oldHigh) {
        this.bounds[2 * z] = low
        this.bounds[2 * z + 1] = high
        resized = true
      }
    }
    this.displaced = displaced
    if (!changed) return
    grid.revision++
    if (!resized) return
    let low = b.tide,
      high = b.tide
    for (let z = 0; z < rows; z++) {
      low = Math.min(low, this.bounds[2 * z])
      high = Math.max(high, this.bounds[2 * z + 1])
    }
    grid.low = low
    grid.high = high
  }

  // Closed rectangle of posts, addressed by the start of its first and
  // last rows. Unshaped posts retain their original wet/dry coverage.
  // FLOW can change without a grid revision; SHAPE includes even a short
  // wave whose lift rounded back to the packed datum.
  atRest(first: number, last: number, width: number): boolean {
    const { state, b } = this
    for (let row = first; row <= last; row += b.cols)
      for (let i = row; i < row + width; i++) if (state[i] & ~WET) return false
    return true
  }

  private select(x: number, z: number): number {
    // A keel sample is often followed by a level or contact at the same
    // point. Only the geometry is fixed; always read the current flags.
    if (x !== this.lastX || z !== this.lastZ) {
      const b = this.b,
        u = (x - b.x) / b.step,
        v = (z - b.z) / b.step
      if (u < 0 || v < 0 || u > b.cols - 1 || v > b.rows - 1) return -1
      const col = Math.min(Math.floor(u), b.cols - 2),
        row = Math.min(Math.floor(v), b.rows - 2),
        s = u - col,
        t = v - row,
        i = col + row * b.cols
      this.lastX = x
      this.lastZ = z
      if (s + t > 1) {
        this.i = i + b.cols + 1
        this.j = i + b.cols
        this.k = i + 1
        this.s = 1 - s
        this.t = 1 - t
      } else {
        this.i = i
        this.j = i + 1
        this.k = i + b.cols
        this.s = s
        this.t = t
      }
    }
    const a = this.state[this.i],
      b = this.state[this.j],
      c = this.state[this.k]
    return a | b | c | ((a & b & c) << 4)
  }

  private blend(a: number, b: number, c: number): number {
    return a + this.s * (b - a) + this.t * (c - a)
  }

  private channel(shift: number): number {
    const data = this.b.grid.data,
      a = (data[2 * this.i + 1] >>> shift) & 255,
      b = (data[2 * this.j + 1] >>> shift) & 255,
      c = (data[2 * this.k + 1] >>> shift) & 255
    return a === b && a === c ? a / 255 : this.blend(a, b, c) / 255
  }

  private head(bed: number, state: number, checkBank = true): number {
    const h = this.b.surface
    const y = state & SHAPE ? this.blend(h[2 * this.i], h[2 * this.j], h[2 * this.k]) : this.b.tide
    if (y <= bed + CLIP || (!(state & ALL_WET) && this.channel(8) <= CLIP)) return -Infinity
    // At a jamb one corner can re-wet while its neighbour stays sealed.
    // A sloping triangle alone cannot authorize a hit on the pumped side
    // of that leaf. Require the same open path used by an actual impulse.
    if (checkBank && state & PUMPED) {
      const { i, j, k, s, t } = this
      const near = j > i
      let post = (near ? s >= 0.5 : s > 0.5) ? j : i
      if (near ? t >= 0.5 : t > 0.5) post += k - i
      if (this.state[post] & PUMPED && this.donor(post, y) < 0) return -Infinity
    }
    return y
  }

  level(x: number, z: number): number {
    const ground = this.b.terrain
    const state = this.select(x, z)
    if (state < 0) return ground.water(x, z)
    // Even a flat triangle needs coverage: cutting a hole below the datum
    // between dry posts does not supply the first drop of water.
    return state & WET ? this.head(ground.height(x, z), state) : -Infinity
  }

  // The rendered toe of a wave can lie in the dry post's half-cell. Use
  // only the wet part of that same triangle, never a nearest-water search.
  contact(x: number, z: number, rounded: number): number {
    const flags = this.select(x, z)
    if (flags < 0 || !(flags & WET)) return -1
    const level = this.head(this.b.terrain.height(x, z), flags, false)
    return level === -Infinity ? -1 : this.donor(rounded, level)
  }

  private donor(rounded: number, level: number): number {
    const { b, i, j, k, s, t, state } = this
    // At the exact cell centre rounding can pick the fourth corner,
    // which does not participate in this diagonal at all.
    if (
      b.h[rounded] > CAPILLARY &&
      state[rounded] & WET &&
      (rounded === i || rounded === j || rounded === k)
    )
      return rounded

    let winner = -1
    let weight = 0
    for (let n = 0; n < 3; n++) {
      const fraction = n === 0 ? 1 - s - t : n === 1 ? s : t
      if (fraction <= weight) continue
      const post = n === 0 ? i : n === 1 ? j : k
      if (!(state[post] & WET) || b.h[post] <= CAPILLARY) continue
      const head = Math.min(level, b.bed[post] + b.h[post])
      const span = Math.abs(rounded - post)
      if (span === 1 || span === b.cols) {
        if (!this.clear(rounded, post, head)) continue
      } else {
        // Diagonal contributors need a continuous wet turn around at
        // least one corner. A pair of dry banks cannot pass an impulse.
        const dx = (post % b.cols) - (rounded % b.cols)
        if (
          !this.turn(rounded, rounded + dx, post, head) &&
          !this.turn(rounded, post - dx, post, head)
        )
          continue
      }
      winner = post
      weight = fraction
    }
    return winner
  }

  private clear(a: number, c: number, head: number): boolean {
    const sill = Math.abs(a - c) === 1 ? this.b.sillX : this.b.sillZ
    return head - sill[Math.min(a, c)] > CAPILLARY
  }

  private turn(a: number, mid: number, c: number, head: number): boolean {
    const { h, bed } = this.b
    if (h[mid] <= CAPILLARY || !(this.state[mid] & WET)) return false
    const y = Math.min(head, bed[mid] + h[mid])
    return y - bed[mid] > CAPILLARY && this.clear(a, mid, y) && this.clear(mid, c, y)
  }

  film(x: number, z: number): number {
    return this.select(x, z) < 0 ? 0 : this.channel(16)
  }

  private flow(field: Float32Array, flags: number): number {
    const { state, i, j, k } = this
    if (flags & ALL_FLOW) return this.blend(field[i], field[j], field[k])
    return this.blend(
      state[i] & FLOW ? field[i] : 0,
      state[j] & FLOW ? field[j] : 0,
      state[k] & FLOW ? field[k] : 0,
    )
  }

  sample(x: number, z: number, out: WetSample): boolean {
    const state = this.select(x, z)
    if (state < 0 || !(state & (SHAPE | FLOW))) return false
    const { b, i, j, k } = this
    if (!(state & WET) && !b.rest[i] && !b.rest[j] && !b.rest[k]) return false
    const bed = b.terrain.height(x, z)
    const level = this.head(bed, state)
    const flowing = level !== -Infinity && state & FLOW
    const vx = flowing ? this.flow(b.vx, state) : 0
    const vz = flowing ? this.flow(b.vz, state) : 0
    const rise = flowing ? this.flow(b.rise, state) : 0
    // A receded column overrides still water. A fresh cut with no original
    // coverage is neither a drained bay nor a source of standing water.
    if (!vx && !vz && !rise) {
      if (!(state & SHAPE)) return false
      if (level === -Infinity || level === b.tide || level === Math.fround(b.tide)) {
        const rest = this.blend(b.rest[i] ? 1 : 0, b.rest[j] ? 1 : 0, b.rest[k] ? 1 : 0)
        const still = rest > CLIP && b.terrain.water(x, z) === b.tide
        if (level === -Infinity) {
          if (!still) return false
        } else if (still) {
          // Compare occupancy in the same units. A packed, unmodified
          // datum next to a clipped support isn't itself an arriving wave.
          const wet = this.blend(
            this.state[i] & WET ? 1 : 0,
            this.state[j] & WET ? 1 : 0,
            this.state[k] & WET ? 1 : 0,
          )
          if (wet === rest) return false
        }
      }
    }
    out.level = level
    out.depth = Math.max(0, level - bed)
    out.vx = vx
    out.vz = vz
    out.rise = rise
    out.foam = level === -Infinity ? 0 : this.channel(0)
    out.damp = this.channel(16)
    // IDs are indivisible. Select the largest tagged barycentric contribution.
    const a = this.source[i] ? 1 - this.s - this.t : 0
    const c = this.source[j] ? this.s : 0
    const d = this.source[k] ? this.t : 0
    const winner = a >= c && a >= d ? i : c >= d ? j : k
    out.source = level !== -Infinity && (a > 0 || c > 0 || d > 0) ? this.source[winner] : 0
    out.instigator = out.source ? this.instigator[winner] : 0
    return true
  }

  trace(ray: Ray, nearest: RayHit): void {
    if (ray.ignore === TERRAIN_ID) return
    const b = this.b,
      o = ray.origin,
      d = ray.direction,
      part = b.ground.heights.length
    const { high, low } = b.grid
    if ((o.y > high && d.y >= 0) || (o.y < low && d.y <= 0)) return

    // Only the exterior uses the original plane. Quiet interior faces
    // still need the same coverage and grade clip as a displaced face.
    const flat = d.y ? (b.tide - o.y) / d.y : b.tide === o.y ? 0 : Infinity
    if (flat >= 0 && flat <= ray.range && flat <= nearest.distance && flat !== Infinity) {
      const x = o.x + flat * d.x,
        z = o.z + flat * d.z
      const state = this.select(x, z)
      const still =
        state < 0
          ? b.terrain.water(x, z) === b.tide
          : !(state & SHAPE) &&
            state & WET &&
            this.head(b.terrain.height(x, z), state) !== -Infinity
      if (still) recordHit(ray, nearest, flat, TERRAIN_ID, 'water', part, UP)
    }
    if (!this.displaced) return

    const u = (o.x - b.x) / b.step,
      v = (o.z - b.z) / b.step,
      dx = d.x / b.step,
      dz = d.z / b.step,
      nx = b.cols - 1,
      nz = b.rows - 1
    if ((!dx && (u < 0 || u > nx)) || (!dz && (v < 0 || v > nz))) return
    let t = Math.max(
      0,
      dx ? ((dx > 0 ? 0 : nx) - u) / dx : 0,
      dz ? ((dz > 0 ? 0 : nz) - v) / dz : 0,
      d.y ? ((d.y > 0 ? low - CLIP : high + CLIP) - o.y) / d.y : 0,
    )
    const end = Math.min(
      ray.range,
      nearest.distance,
      dx ? ((dx > 0 ? nx : 0) - u) / dx : Infinity,
      dz ? ((dz > 0 ? nz : 0) - v) / dz : Infinity,
      d.y ? ((d.y > 0 ? high + CLIP : low - CLIP) - o.y) / d.y : Infinity,
    )
    if (t > end) return
    let x = clamp(Math.floor(u + dx * t), 0, nx - 1),
      z = clamp(Math.floor(v + dz * t), 0, nz - 1)
    const h = b.surface,
      n = b.cols
    // Water is a two-sided sheet, not a solid half-space. A submerged
    // downward ray can still reach the bed. Split at every diagonal peak.
    while (x >= 0 && x < nx && z >= 0 && z < nz) {
      const tx = dx ? (x + (dx > 0 ? 1 : 0) - u) / dx : Infinity
      const tz = dz ? (z + (dz > 0 ? 1 : 0) - v) / dz : Infinity
      const exit = Math.min(tx, tz, end),
        i = x + z * n
      const split = dx + dz ? (x + z + 1 - u - v) / (dx + dz) : Infinity
      let stop = split > t && split < exit ? split : exit
      for (;;) {
        const s = u - x + dx * t,
          r = v - z + dz * t
        const far = s + r + (dx + dz ? (dx + dz) * (stop - t) * 0.5 : 0) > 1
        const corner = far ? i + n + 1 : i
        const flags = this.state[corner] | this.state[i + 1] | this.state[i + n]
        if (flags & SHAPE && flags & WET) {
          const y = h[2 * corner]
          const gx = far ? y - h[2 * (i + n)] : h[2 * (i + 1)] - y
          const gz = far ? y - h[2 * (i + 1)] : h[2 * (i + n)] - y
          // Solve relative to this span. Extrapolating a steep clipped
          // face all the way back to the eye loses a grazing seam hit.
          const base = y + gx * (far ? s - 1 : s) + gz * (far ? r - 1 : r)
          const closing = dx * gx + dz * gz - d.y
          const gap = o.y + d.y * t - base
          const at =
            !dx && !dz ? (base - o.y) / d.y : closing ? t + gap / closing : gap === 0 ? t : Infinity
          if (at >= t && at <= stop && at !== Infinity) {
            const px = o.x + at * d.x,
              pz = o.z + at * d.z
            const state = this.select(px, pz)
            if (
              state > 0 &&
              state & SHAPE &&
              this.head(b.terrain.height(px, pz), state) !== -Infinity
            ) {
              // Use the canonical face at seams even when approached from
              // its neighbour, exactly as the point queries choose it.
              const a = h[2 * this.i],
                sign = this.j > this.i ? 1 : -1
              const normal = set(
                this.normal,
                sign * (a - h[2 * this.j]),
                b.step,
                sign * (a - h[2 * this.k]),
              )
              recordHit(ray, nearest, at, TERRAIN_ID, 'water', part, normalize(normal, normal))
              return
            }
          }
        }
        t = stop
        if (stop === exit) break
        stop = exit
      }
      if (exit >= end) break
      if (tx <= tz) x += dx > 0 ? 1 : -1
      if (tz <= tx) z += dz > 0 ? 1 : -1
    }
  }
}
