import { copy, dot, lengthSq, madd, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { BAY, STEP } from '../core/world'
import type { RayHit } from '../core/world'

// The tint's high byte survives footage and is separate from the arc tag.
// Zero on a free end, including the join between two parts of a pilot.
export function beamTint(rgb: number, hit: RayHit): number {
  return rgb | (hit.kind === 'miss' ? 0 : hit.kind === 'water' ? 0x02000000 : 0x01000000)
}

// Flow in the struck face. Incoming tangential momentum survives; the
// expanding material also escapes down the lower-pressure, receding side
// of a moving footprint. Measure slip relative to the struck body, never
// from the reticle or between independent contacts across an opening.
export class WallFlow {
  private readonly point = v3()
  private readonly travel = v3()
  private owner = -1
  private tick = -Infinity
  readonly slide = v3()
  sweep = 0

  sample(hit: RayHit, axis: V3, tick: number, core = true): number {
    const { normal, point } = hit
    const incidence = -dot(axis, normal)
    madd(axis, normal, incidence, this.slide)
    this.sweep = 0
    if (core) {
      const elapsed = tick - this.tick
      if (elapsed <= 6 && this.owner === hit.id) {
        const d = sub(point, this.point, this.travel)
        madd(d, hit.velocity, -STEP * elapsed, d)
        const depth = dot(d, normal)
        if (Math.abs(depth) < 0.9 && lengthSq(d) < 2.25 * BAY * BAY) {
          madd(d, normal, -depth, d)
          const distance = Math.sqrt(lengthSq(d))
          const scale = 1 / (distance + 12 * STEP * elapsed)
          this.sweep = distance * scale
          madd(this.slide, d, -scale, this.slide)
        }
      }
      this.owner = hit.id
      this.tick = tick
      copy(point, this.point)
    }
    return Math.max(0, incidence)
  }
}
