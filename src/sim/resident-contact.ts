import { TAU } from '../core/math'
import type { Footway } from './footways'

// A pivot advances the contact clock even when travel stalls. Extrapolate
// the next contact over that shorter cycle, not a full walking stride.
export const TURN_STEP = 1.8

export function strideTime(length: number, speed: number, yawRate: number): number {
  return length / Math.max(0.95, speed, (TURN_STEP / TAU) * Math.abs(yawRate) * length)
}

// Clip the projected hip to the surveyed ribbon before adding the
// shoe's lateral offset. A free foot and its next strike share this edge.
export function sideExcess(path: Footway, x: number, z: number): number {
  const side = (z - path.z) * path.dx - (x - path.x) * path.dz
  return side - Math.max(-path.width, Math.min(path.width, side))
}

// Clearance per unit of swing. Keep the ordinary step packed when a
// sudden halt catches the shoe, including the lift before heel strike.
export function clearance(t: number, arc: number): number {
  return (0.015 + 0.037 * arc) * (1.46 - t) + 0.023 * t * t * t
}

// Different reaction times, but the pelvis and both footfalls must use the
// same clock. The old support only lifts after the checking foot is down.
export function braceTime(seed: number): number {
  return 0.29 + 0.017 * ((seed >>> 16) & 7)
}

export const CHECK_DOWN = 0.39
export const LOAD_OFF = 0.62
