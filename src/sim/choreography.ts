import { clamp, smoothstep } from '../core/math'
import { STEP } from '../core/world'
import { MOVES, type Move } from './combat'

export const GAIT = 0.29

// Contact comes from the combat clock. A short follow-through and a longer
// recovery keep attacks legible when they are chained on adjacent ticks.
export function beat(move: Move | undefined, progress: number) {
  const p = clamp(progress, 0, 1)
  const at = move ? (MOVES[move].contact * STEP) / MOVES[move].duration : 0.5
  const before = p / at
  const after = (p - at) / (1 - at)
  const wind = smoothstep(0, 0.54, before) * (1 - smoothstep(0.54, 0.98, before))
  const drive = smoothstep(0.5, 1, before) * (1 - smoothstep(0.06, 0.94, after))
  const brace = smoothstep(0, 0.6, before) * (1 - smoothstep(0.22, 1, after))
  const follow = smoothstep(0.85, 1.03, before) * (1 - smoothstep(0.035, 0.49, after))
  const contact = Math.max(0, 1 - (Math.abs(p - at) * (move ? MOVES[move].duration : 1)) / 0.055)
  const kick =
    move === 'stomp' ? smoothstep(0.04, 0.5, before) * (1 - smoothstep(0.53, 1, before)) : 0
  const spin = move === 'tail' ? smoothstep(0.09, 0.86, p) : 0
  return {
    before,
    wind,
    drive,
    brace,
    follow,
    contact,
    kick,
    sweep: 2 * Math.PI * spin,
    whirling: Math.sin(Math.PI * spin),
  }
}
