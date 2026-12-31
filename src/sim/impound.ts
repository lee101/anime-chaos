import { saturate, smoothstep, v3 } from '../core/math'
import { sampleSpout } from '../core/squall'
import type { Spout } from '../core/squall'
import { GRAVITY, STEP } from '../core/world'
import { CAPILLARY, FLOW_STEP, RHO } from './basin'
import type { Basin } from './basin'
import type { Sounding } from './sounding'

const DRAW_RADIUS = 24
const MAX_FOOTPRINT = 19.8
// A displaced plug vents at the perimeter. The skirt rolls off over
// the outer 28% of the contact radius and that far again beyond it.
const TAPER = 1 / 1.28
// 108 MW at full pull, about 40 MJ integrated over the rising stroke.
const DRAW_POWER = 108000
const AIR = 0.0012 // t/m³
const WIND_DRAG = 0.0025 // bulk sea drag levels off under hurricane winds

// Integrating dp/dr = rho_air * v_t²/r gives 2 rho_air V²/(1 + r²)
// in core radii. Continue the deficit with a cubic taper from 2R to 4R,
// matching both value and slope. Differencing one scalar head per post
// prevents the radial suction from imparting spurious grid circulation.
function deficit(r2: number): number {
  if (r2 <= 4) return 1 / (1 + r2) - 1 / 9
  if (r2 >= 16) return 0
  const t = (16 - r2) / 12
  return (4 * t * t * t) / (9 * (1 + r2))
}

// Only the water shared above the higher bank and the intervening sill
// transmits a shove. A one-sided overtopping front belongs to Bore.
function opening(b: Basin, i: number, j: number, sill: number): number {
  const a = b.bed[i]
  const c = b.bed[j]
  const depth = Math.min(a + b.h[i], c + b.h[j]) - Math.max(a, c, sill)
  return depth > CAPILLARY ? depth : 0
}

// The energy book uses the full staggered mass, not just the open throat.
// Momentum = rho * area * q; kinetic energy = momentum * q / (2 * depth).
function depthAtFace(b: Basin, i: number, j: number): number {
  return Math.max(0.1, (b.h[i] + b.h[j]) * 0.5)
}

export class Impound {
  private readonly b: Basin
  private readonly seen: Uint8Array
  private readonly queue: Int32Array
  private readonly faces: Int32Array
  private readonly changes: Float64Array
  private readonly at = v3()
  private readonly air = v3()
  // Work received from braking bodies, separate from vertical entry and
  // suction. Loss is a lower bound when the impulse had to be shortened.
  braking = 0
  wakeWork = 0

  constructor(
    b: Basin,
    private readonly sounding: Sounding,
  ) {
    this.b = b
    // A face midpoint in the kernel admits endpoints up to half a pitch beyond it.
    const reach = Math.max(DRAW_RADIUS, MAX_FOOTPRINT / TAPER)
    const span = Math.ceil((2 * reach) / b.step) + 2
    const capacity = Math.min(b.count, span * span)
    this.seen = new Uint8Array(b.count)
    this.queue = new Int32Array(capacity)
    this.faces = new Int32Array(2 * capacity)
    this.changes = new Float64Array(2 * capacity)
  }

  plunge(
    x: number,
    z: number,
    radius: number,
    speed: number,
    lost: number,
    source: number,
    instigator: number,
  ): number {
    if (lost <= 0 || speed <= 0 || radius <= 0) return 0
    const footprint = Math.min(MAX_FOOTPRINT, Math.max(4.2, radius * 1.35))
    return this.force(x, z, footprint / TAPER, speed * 0.87, lost * 0.18, source, instigator)
  }

  drawIn(x: number, z: number, strength: number, source: number): number {
    if (strength <= 0) return 0
    const duration = STEP * Math.min(1, strength)
    return this.force(x, z, DRAW_RADIUS, -18 * duration, DRAW_POWER * duration, source, source)
  }

  // Apply atmospheric loads to the live staggered momentum only. Bore
  // transfers the actual water, including the free wake after landfall.
  wind(s: Readonly<Spout>, airWork: number): boolean {
    const { b, at, air } = this
    const { x, z, step, cols, rows, h, foam } = b
    const reach = 4 * s.radius
    const left = Math.max(0, Math.floor((s.x - reach - x) / step))
    const right = Math.min(cols - 1, Math.ceil((s.x + reach - x) / step))
    const front = Math.max(0, Math.floor((s.z - reach - z) / step))
    const back = Math.min(rows - 1, Math.ceil((s.z + reach - z) / step))
    const head = (2 * AIR * s.speed * s.speed) / (RHO * GRAVITY)
    const pressure = (FLOW_STEP * GRAVITY * head) / step
    const inv = 1 / (s.radius * s.radius)
    // The lowest air layer follows the surface even when the axis has
    // crossed a higher quay. Local wet faces, not a global wet fraction,
    // decide how much of the circulation still couples to the sea.
    at.y = s.y
    let loaded = false
    for (let v = front; v <= back; v++) {
      const pz = z + v * step
      const dz = pz - s.z
      for (let u = left, i = v * cols + left; u <= right; u++, i++) {
        if (h[i] <= CAPILLARY) continue
        const px = x + u * step
        const dx = px - s.x
        const here = deficit((dx * dx + dz * dz) * inv)
        for (let axis = 0; axis < 2; axis++) {
          if (axis ? v === back : u === right) continue
          const j = i + (axis ? cols : 1)
          const wet = opening(b, i, j, axis ? b.sillZ[i] : b.sillX[i])
          if (!wet) continue
          const r = axis ? dz + step : dx + step
          const across = axis ? dx : dz
          const there = deficit((r * r + across * across) * inv)
          if (!here && !there) continue
          const flow = axis ? b.south : b.east
          const q = flow[i]
          const depth = depthAtFace(b, i, j)
          let dq = pressure * wet * (there - here)
          at.x = axis ? px : px + step / 2
          at.z = axis ? pz + step / 2 : pz
          if (sampleSpout(s, at, air)) {
            const slip = (axis ? air.z : air.x) - q / depth
            const cross = axis ? b.vx : b.vz
            const side = (axis ? air.x : air.z) - 0.5 * (cross[i] + cross[j])
            const speed = Math.sqrt(slip * slip + side * side)
            const stress = AIR * WIND_DRAG * speed * slip * Math.min(1, wet / 0.1)
            dq += (FLOW_STEP * stress) / RHO

            // Short breaking waves take ~16% of slip work. Split each
            // component between its posts; pressure work makes no bubbles.
            if (speed > 12) {
              const work = 0.5 * 0.16 * FLOW_STEP * stress * slip
              const fill = work / (work + airWork)
              foam[i] += (1 - foam[i]) * fill
              foam[j] += (1 - foam[j]) * fill
            }
          }
          if (!dq) continue
          flow[i] = q + dq
          // Do not seed an environmental wave with the credit of a
          // spent impulse. Retain the tracer on a stronger live current.
          if (Math.abs(dq) > Math.abs(q)) {
            const dv = Math.abs(dq) / depth
            if (b.source[i] && dv > Math.abs(b.vx[i]) + Math.abs(b.vz[i]) + Math.abs(b.rise[i]))
              b.source[i] = b.instigator[i] = 0
            if (b.source[j] && dv > Math.abs(b.vx[j]) + Math.abs(b.vz[j]) + Math.abs(b.rise[j]))
              b.source[j] = b.instigator[j] = 0
          }
          loaded = true
          if (u < b.left || v < b.front) b.include(u, v)
          if (u + 1 > b.right || v + 1 > b.back) b.include(u + 1 - axis, v + axis)
        }
      }
    }
    return loaded
  }

  private force(
    x: number,
    z: number,
    reach: number,
    speed: number,
    budget: number,
    source: number,
    instigator: number,
  ): number {
    const { b, seen, queue, faces, changes } = this
    const start = this.sounding.contact(x, z, b.index(x, z))
    if (start < 0) return 0
    const inward = speed < 0
    const head = b.bed[start] + b.h[start] - b.tide
    if (inward && head >= 7.5) return 0
    const core = inward ? 5.5 : TAPER * reach
    const vx = b.vx[start]
    const vz = b.vz[start]
    const limit = inward ? 8 : 6.5
    const mass = RHO * b.area
    let linear = 0
    let quadratic = 0
    let count = 0
    let tail = 1
    queue[0] = start
    seen[start] = 1
    // Flood only across open faces inside the kernel. Process each face once,
    // even on a loop; a tangential face still connects its two wet cells.
    for (let at = 0; at < tail; at++) {
      const i = queue[at]
      seen[i] = 2
      const u = i % b.cols
      const v = (i - u) / b.cols
      const dx = b.x + u * b.step - x
      const dz = b.z + v * b.step - z
      for (let axis = 0; axis < 2; axis++) {
        const stride = axis ? b.cols : 1
        const coord = axis ? v : u
        const last = (axis ? b.rows : b.cols) - 1
        const flow = axis ? b.south : b.east
        const sill = axis ? b.sillZ : b.sillX
        const across = axis ? dx : dz
        for (let sign = -1; sign <= 1; sign += 2) {
          if (coord === (sign < 0 ? 0 : last)) continue
          const j = i + sign * stride
          if (seen[j] === 2) continue
          const along = (axis ? dz : dx) + sign * 0.5 * b.step
          const r2 = along * along + across * across
          if (r2 >= reach * reach) continue
          const face = sign < 0 ? j : i
          const wet = opening(b, i, j, sill[face])
          if (!wet) continue
          if (!seen[j]) {
            seen[j] = 1
            queue[tail++] = j
          }
          if (!along) continue
          const r = Math.sqrt(r2)
          let kick: number
          if (inward) {
            const to = along < 0 ? face + stride : face
            const rise = b.bed[to] + b.h[to] - b.tide
            const weight = (1 - r / reach) * smoothstep(7.5, 3, Math.max(head, rise))
            kick = (speed * weight * along) / Math.max(core, r)
          } else {
            // A descending plate displaces volume as r² through a skirt
            // of circumference 2πr: radial speed grows linearly up to the
            // bevel. The upstream side meets the faster relative entry.
            // Price both sides together against the live face momenta.
            const incident = (axis ? vz * along + vx * across : vx * along + vz * across) / r
            const slip = Math.max(-0.4 * speed, Math.min(0.4 * speed, incident))
            kick = ((speed - slip) * along * smoothstep(reach, 2 * core - reach, r)) / core
          }
          const q = flow[face]
          const direction = Math.sign(kick)
          // Cap the proposed increment, never trim an existing faster current.
          const room = limit * wet - direction * q
          if (room <= 0 || !kick) continue
          const dq = direction * Math.min(room, Math.abs(kick) * wet)
          const coefficient = (mass * dq) / depthAtFace(b, i, j)
          linear += coefficient * q
          quadratic += 0.5 * coefficient * dq
          faces[count] = 2 * face + axis
          changes[count++] = dq
        }
      }
    }
    for (let at = 0; at < tail; at++) seen[queue[at]] = 0
    if (!count) return 0

    // Solve A f² + B f <= budget against the live flow. Rationalize the
    // positive-B root; opposed flow can absorb work but never increase f past 1.
    let fraction = 1
    if (quadratic + linear > budget) {
      const root = Math.sqrt(linear * linear + 4 * quadratic * budget)
      fraction = linear >= 0 ? (2 * budget) / (root + linear) : (root - linear) / (2 * quadratic)
    }
    const charging = linear + quadratic * fraction > 0
    let gain = 0
    for (let k = 0; k < count; k++) {
      const axis = faces[k] & 1
      const i = faces[k] >> 1
      const j = i + (axis ? b.cols : 1)
      const flow = axis ? b.south : b.east
      const before = flow[i]
      const after = before + fraction * changes[k]
      if (before === after) continue
      flow[i] = after
      const depth = depthAtFace(b, i, j)
      const dv = (after - before) / depth
      gain += 0.5 * mass * dv * (before + after)
      if (charging) {
        b.source[i] = b.source[j] = source
        b.instigator[i] = b.instigator[j] = instigator
        // Only the receiving side of a shearing skirt takes air. A
        // smooth intake is clear until the flow actually converges.
        const to = dv > 0 ? j : i
        const shear = inward ? Math.max(0, Math.abs(after) / depth - 1.2) : Math.abs(dv)
        const dose = (inward ? 0.14 : 0.055) * Math.abs(dv) * shear
        b.foam[to] += (1 - b.foam[to]) * (dose / (1 + dose))
      }
    }
    b.cover(x, z, reach)
    return Math.max(0, Math.min(budget, gain))
  }

  exchange(x: number, z: number, jx: number, jz: number, work: number): number {
    if (!jx && !jz) return 0
    const { b } = this
    const gx = (x - b.x) / b.step
    const gz = (z - b.z) / b.step
    const stride = b.cols
    const col = Math.round(gx)
    const row = Math.round(gz)
    const rounded = col + row * stride
    const i = this.sounding.contact(x, z, rounded)
    if (i < 0) return 0
    // Along an axis shifted off dry grade use the receiving column's
    // own centre. Extrapolating would select only the closed bank face.
    const u = i === rounded ? col : i % stride
    const v = i === rounded ? row : (i - u) / stride

    // Require support on both requested axes before pricing any face. Read
    // openings afresh: a sill or column may change even at the same post.
    let west = 0
    let east = 0
    let north = 0
    let south = 0
    if (jx) {
      const t = u === col ? saturate(0.5 + gx - u) : 0.5
      const left = u > 0 ? (1 - t) * opening(b, i, i - 1, b.sillX[i - 1]) : 0
      const right = u < stride - 1 ? t * opening(b, i, i + 1, b.sillX[i]) : 0
      const total = left + right
      if (total <= 0) return 0
      // Normalize before multiplying so a closed right face gets exactly zero.
      west = jx * (left / total)
      east = jx - west
    }
    if (jz) {
      const t = v === row ? saturate(0.5 + gz - v) : 0.5
      const left = v > 0 ? (1 - t) * opening(b, i, i - stride, b.sillZ[i - stride]) : 0
      const right = v < b.rows - 1 ? t * opening(b, i, i + stride, b.sillZ[i]) : 0
      const total = left + right
      if (total <= 0) return 0
      north = jz * (left / total)
      south = jz - north
    }

    // Keep the four changes local, in staggered energy accumulation order.
    const mass = RHO * b.area
    let available = 0
    let cost = 0
    let dw = 0
    let de = 0
    let dn = 0
    let ds = 0
    if (west) {
      dw = west / mass
      const weight = west / depthAtFace(b, i - 1, i)
      available += weight * b.east[i - 1]
      cost += 0.5 * weight * dw
    }
    if (east) {
      de = east / mass
      const weight = east / depthAtFace(b, i, i + 1)
      available += weight * b.east[i]
      cost += 0.5 * weight * de
    }
    if (north) {
      dn = north / mass
      const weight = north / depthAtFace(b, i - stride, i)
      available += weight * b.south[i - stride]
      cost += 0.5 * weight * dn
    }
    if (south) {
      ds = south / mass
      const weight = south / depthAtFace(b, i, i + stride)
      available += weight * b.south[i]
      cost += 0.5 * weight * ds
    }
    // A body outrunning a current can push water, not just ride it. Its
    // kinetic change at fraction f is at most f * work (convex quadratic).
    // The water changes by f * (f * cost - available). Solve for the largest
    // simultaneous impulse with nonpositive combined work, on live q.
    const spare = available - work
    if (spare <= 0) return 0
    const fraction = spare > cost ? 1 : Math.min(1, spare / cost)
    if (work < 0) {
      this.braking -= fraction * work
      this.wakeWork += fraction * Math.max(0, fraction * cost - available)
    }
    if (west) b.east[i - 1] -= fraction * dw
    if (east) b.east[i] -= fraction * de
    if (north) b.south[i - stride] -= fraction * dn
    if (south) b.south[i] -= fraction * ds

    // Keep the halo around the receiving faces even on a shifted stencil.
    if (u - 2 < b.left || u + 2 > b.right || v - 2 < b.front || v + 2 > b.back) {
      if (i === rounded) b.cover(x, z, b.step * 0.5)
      else b.cover(b.x + u * b.step, b.z + v * b.step, b.step * 0.5)
    }
    return fraction
  }
}
