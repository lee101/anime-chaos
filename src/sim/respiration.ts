import { lerp, saturate, smoothstep } from '../core/math'
import { Bone as B } from '../core/rig'
import { MAX_ENERGY, STEP, waterLevel } from '../core/world'
import type { World } from '../core/world'
import { TUNING } from './combat'
import type { Animal, Stroke } from './combat'

const DRAW = 0.42 // the return through the gills takes longer than the intake
const LENGTH = { inhale: 2.18, vent: 2.33, pant: 1.75 }

// Sample completed weight transfer, not the requested stride. The current
// muzzle owns the sound; the next skeletal solve inherits the rib excursion.
export class Respiration {
  private effort = 0
  private phase = (1 + DRAW) / 2
  private end = -Infinity
  private lastPant = false

  step(
    w: World,
    animal: Animal,
    oldSpeed: number,
    rise: number,
    turn: number,
    stroke: Stroke | null,
  ): void {
    const p = w.player,
      titan = w.options.titan
    const { cruise, sprint } = TUNING[titan]
    const charging = p.power === 'charging',
      firing = p.power === 'channeling'
    const braced = charging || firing || stroke !== null
    const cut = w.run.phase !== 'playing' && w.run.phase !== 'roam'
    p.breathHeld = braced || cut || !animal.grounded || p.hp <= 0
    // A new load shuts the throat and the mixer fades the current take.
    // Start the silent gap here, not at the end of a now inaudible breath.
    if (p.breathHeld && this.end > w.time) {
      this.end = w.time
      this.lastPant = false
    }

    // Normalized work: the motor pays for acceleration and lifting the
    // grounded pivot. Water drag rises with immersed depth and speed squared.
    let work = 0
    if (animal.grounded) {
      const speed = Math.hypot(p.velocity.x, p.velocity.z)
      const pace = speed / sprint
      const launch = saturate((speed - oldSpeed) / (0.5 * cruise * STEP))
      const climb = saturate(rise / (4 * STEP))
      const { x, y, z } = p.position
      const wet = speed ? saturate((waterLevel(w, x, z) - y) / 10) : 0
      work =
        0.28 * pace +
        (0.65 + 0.72 * wet) * pace * pace +
        0.19 * launch +
        0.36 * climb +
        0.17 * Math.abs(turn)
    }
    if (stroke) work += stroke.move === 'left' || stroke.move === 'right' ? 0.64 : 0.87
    else if (firing) work += 0.94
    else if (charging) work += 0.32 * p.charge
    // Fast recruitment, slower repayment. A spent reservoir keeps the
    // animal working after a long channel, even on a motionless stance.
    const demand = saturate(work + 0.32 * (1 - p.energy / MAX_ENERGY))
    this.effort = lerp(this.effort, demand, STEP / (demand > this.effort ? 1.35 : 4.4))
    const effort = this.effort
    const ribs = p.breath ?? 0
    if (braced || !animal.grounded) {
      p.breath = lerp(ribs, 0, 0.14)
      // A sustained attack spends the air. Finish that exhalation on
      // release, rather than resuming a half-finished intake under the shot.
      if (braced && effort > 0.24) this.phase = 0.9
      return
    }

    const pitch = titan === 'caldera' ? 0.85 : titan === 'nacre' ? 1.09 : 1
    const previous = this.phase
    this.phase += (STEP * pitch * (1 + 1.25 * effort)) / 5.5
    const intake = this.phase >= 1
    if (intake) this.phase -= 1
    const vent = previous < DRAW && this.phase >= DRAW
    const fill = this.phase < DRAW ? this.phase / DRAW : (1 - this.phase) / (1 - DRAW)
    const lift = (2 * smoothstep(0, 1, fill) - 1) * (1 + 0.4 * effort)
    p.breath = lerp(ribs, lift, 0.18)
    if (p.breathHeld || (!intake && !vent)) return

    // Most turns of the chest are quiet. Leave real silence after each
    // master, shortening it for the first urgent catch, not every pant.
    const pant = intake && effort > 0.6
    const gap = pant && !this.lastPant ? 0.8 : 1.25 + 2.85 * (1 - effort)
    if (w.time - this.end < gap / pitch) return
    const cue = vent ? 'vent' : pant ? 'pant' : 'inhale'
    const rate = pitch * (0.96 + 0.17 * effort)
    const at = vent ? animal.pose.pivots[B.Head] : p.mouth
    w.effects.sound(cue, at, 0.34 + 0.66 * effort, rate)
    this.end = w.time + LENGTH[cue] / rate
    this.lastPant = pant
  }
}
