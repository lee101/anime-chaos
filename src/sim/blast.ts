import { firstHit } from '../core/damage'
import { clamp, copy, dot, lerp, madd, normalize, saturate, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { RayHit } from '../core/world'
import type { BlastExposure, DamageRequest, RaySource } from '../core/world'
import type { Feedback } from './effects'

// A cube of directions centred on the detonation. Share corners and edges:
// 218 traces even when a collapsing block has thousands of exposed members.
const H = 3
const N = 2 * H + 1
const ROW = N * N
const probes: { direction: V3; index: number }[] = []
for (let z = -H; z <= H; z++) {
  for (let y = -H; y <= H; y++) {
    for (let x = -H; x <= H; x++) {
      if (Math.max(Math.abs(x), Math.abs(y), Math.abs(z)) !== H) continue
      const direction = v3(x, y, z)
      const index = x + H + (y + H) * N + (z + H) * ROW
      probes.push({ direction: normalize(direction, direction), index })
    }
  }
}

// Skip only the contact skin: a shell bursting on a facade can vent back
// into the street, but rays into that same facade start inside solid cover.
const SKIN = 0.025
// A free chassis can take at most this change in speed from one impact (m/s).
export const VEHICLE_KICK = 25

export class BlastField implements BlastExposure {
  // Preserve the solid behind a yielding vehicle, not just the nearest plane.
  private readonly planes = new Float32Array(N ** 3 * 10)
  private readonly hit = new RayHit()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly face = v3()
  private readonly outward = v3()

  constructor(
    private readonly cover: readonly RaySource[],
    private readonly traffic?: RaySource,
    private readonly feedback?: Pick<Feedback, 'pressure'>,
  ) {}

  private store(k: number, opacity: number, limit = 1): void {
    const { planes, hit, ray } = this
    const n = hit.normal
    const incidence = dot(n, ray.direction)
    const sign = incidence < 0 ? -1 : 1
    // Longer paths through a skin transmit less. At grazing incidence
    // retain some edge leakage; never charge a yielding body beyond its J.
    const cosine = Math.min(1, Math.abs(incidence))
    planes[k] = Math.min(limit, 1 - (1 - opacity) * (0.24 + 0.76 * cosine))
    planes[k + 1] = sign * n.x
    planes[k + 2] = sign * n.y
    planes[k + 3] = sign * n.z
    planes[k + 4] = Math.abs(incidence) * (SKIN + hit.distance)
  }

  capture(event: DamageRequest): BlastExposure | undefined {
    if (event.radius <= SKIN) return
    const { ray, hit, planes } = this
    ray.ignore = event.source
    ray.range = event.radius - SKIN
    let blocked = false
    const pulse = event.amount > 0 && (event.impulse ?? 0) >= 8 ? this.feedback : undefined
    let strongest = 0
    for (let i = 0; i < probes.length; i++) {
      const { direction, index } = probes[i]
      ray.direction = direction
      madd(event.from, direction, SKIN, ray.origin)
      const k = index * 10
      planes[k] = planes[k + 5] = 0
      if (firstHit(ray, this.cover, hit)) {
        // Air and water are poorly impedance matched. The interface is
        // neither a yielding car nor a solid bed that can take a full cut.
        this.store(k, hit.kind === 'water' ? 0.89 : hit.kind === 'prop' ? 0.68 : 0.94)
        blocked = true
      }
      // Stop the traffic query at that first solid. A chassis crossing the
      // epicentre can intercept rays in every direction but cannot arrest
      // more of the local pulse than it can carry away.
      this.traffic?.trace(ray, hit)
      // A direct hit brings a sheet of powder back off the incident side.
      // Sample the dominant vertical face before a receiver can breach it.
      // Never nominate a wall through an intervening chassis.
      if (pulse && hit.kind === 'structure' && Math.abs(hit.normal.y) < 0.6) {
        const cosine = -dot(hit.normal, direction)
        const score = cosine * (ray.range - hit.distance)
        if (score > strongest) {
          strongest = score
          madd(ray.origin, direction, hit.distance, this.face)
          copy(hit.normal, this.outward)
        }
      }
      if (hit.kind !== 'car') continue
      let load = Math.abs(event.impulse ?? 0)
      if (event.falloff !== 'flat') {
        const falloff = 1 - (SKIN + hit.distance) / event.radius
        load *= event.falloff === 'quadratic' ? falloff * falloff : falloff
      }
      this.store(k + 5, 0.68, load > 0 ? (hit.mass * VEHICLE_KICK) / load : 1)
      blocked = true
    }
    pulse?.pressure(event, this, strongest ? this.face : undefined, this.outward)
    return blocked ? this : undefined
  }

  // Compare the near side of the receiver with each *plane* before
  // filtering. Interpolating range instead would shade the wall itself on
  // oblique hits and invent solid surfaces halfway across open doorways.
  private shade(k: number, x: number, y: number, z: number, radius: number): number {
    const p = this.planes
    const behind = x * p[k + 1] + y * p[k + 2] + z * p[k + 3] - p[k + 4] - radius
    return p[k] * saturate((behind - SKIN) / 0.55)
  }

  private shadow(index: number, x: number, y: number, z: number, radius: number): number {
    const k = index * 10
    const fixed = this.planes[k] ? this.shade(k, x, y, z, radius) : 0
    return this.planes[k + 5] ? fixed + (1 - fixed) * this.shade(k + 5, x, y, z, radius) : fixed
  }

  transmission(x: number, y: number, z: number, radius: number): number {
    const extent = Math.max(Math.abs(x), Math.abs(y), Math.abs(z))
    if (extent <= SKIN) return 1
    const side = Math.abs(x) === extent ? 1 : Math.abs(y) === extent ? N : ROW
    const major = side === 1 ? x : side === N ? y : z
    const du = side === 1 ? N : 1,
      dv = side === ROW ? N : ROW
    const u = clamp(H + (H * (side === 1 ? y : x)) / extent, 0, N - 1)
    const v = clamp(H + (H * (side === ROW ? y : z)) / extent, 0, N - 1)
    const i = Math.min(N - 2, Math.floor(u)),
      j = Math.min(N - 2, Math.floor(v))
    const a = (major > 0 ? (N - 1) * side : 0) + i * du + j * dv
    const b = a + dv
    const lo = lerp(this.shadow(a, x, y, z, radius), this.shadow(a + du, x, y, z, radius), u - i)
    const hi = lerp(this.shadow(b, x, y, z, radius), this.shadow(b + du, x, y, z, radius), u - i)
    return 1 - lerp(lo, hi, v - j)
  }
}

// Authored impulse is the peak on a broad (~5 m²) panel. Project the
// oriented box onto the wavefront: an edge-on plate intercepts less than
// its broad face. Dotting with J directly folds in its magnitude (kN·s).
export function interceptedImpulse(
  impulse: V3,
  axes: readonly V3[],
  hx: number,
  hy: number,
  hz: number,
): number {
  const x = Math.abs(dot(impulse, axes[0])) * hy * hz
  const y = Math.abs(dot(impulse, axes[1])) * hx * hz
  const z = Math.abs(dot(impulse, axes[2])) * hx * hy
  return (4 / 5) * (x + y + z)
}
