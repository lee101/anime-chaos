import { angleDelta, distanceSq } from '../core/math'
import type { V3 } from '../core/math'
import type { Assignment, Exposure } from '../core/reportage'

export interface Negative extends Exposure {
  eye: V3
  yaw: number
  pitch: number
  fov: number
}

export type Picks = Partial<Record<Assignment, Negative>>
export type Edition = Record<Assignment, Negative>

// A pan across ⅓ of the short gate, a similarly substantial change of
// focal length, or a new position across the street reveals a new view.
// Elapsed time and different captions alone don't establish a new angle.
function difference(a: Negative, b: Negative): number {
  const gate = Math.min(a.fov, b.fov)
  const pan = angleDelta(a.yaw, b.yaw) * Math.cos((a.pitch + b.pitch) * 0.5)
  const tilt = a.pitch - b.pitch
  const scale = Math.log(a.zoom / b.zoom)
  const shape = Math.log((a.width * b.height) / (b.width * a.height))
  const change = distanceSq(a.eye, b.eye) / 100 + (pan * pan + tilt * tilt) * 9 / (gate * gate) +
    5 * scale * scale + shape * shape
  return Math.min(1, change)
}

// At most 4 × 4 × 4 candidate stories in a twelve-frame magazine. Do
// this only at the desk, never while playing or developing. No automatic
// choice can sacrifice more than 12 points to avoid a near duplicate.
export function edition(roll: readonly Negative[], preferred: Picks): Edition | undefined {
  const candidates = (key: Assignment) => {
    const pick = preferred[key]
    return pick ? [pick] : roll.filter(p => p.category === key && p.points > 0)
  }
  const portraits = candidates('portrait'), powers = candidates('power'), impacts = candidates('impact')
  let choice: Edition | undefined
  let score = -1
  for (const portrait of portraits) for (const power of powers) {
    const pair = portrait.points + power.points + 6 * difference(portrait, power)
    for (const impact of impacts) {
      const grade = pair + impact.points + 6 * (difference(power, impact) + difference(portrait, impact))
      if (grade > score) {
        score = grade
        choice = { portrait, power, impact }
      }
    }
  }
  return choice
}
