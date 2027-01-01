import { clamp } from '../core/math'
import { STEP } from '../core/world'

class Spring {
  private velocity = 0
  angle = 0

  step(target: number, frequency: number, min: number, max: number) {
    const acceleration = (target - this.angle) * frequency ** 2 - this.velocity * frequency * 1.25
    this.velocity += STEP * acceleration
    const next = this.angle + STEP * this.velocity
    this.angle = clamp(next, min, max)
    if (this.angle !== next) this.velocity = 0
  }
}

// Integrate on the simulation clock. Render and replay only read the sampled angles.
export class Costume {
  private root = new Spring()
  private middle = new Spring()
  private tip = new Spring()
  private ribbon = new Spring()
  private journal = new Spring()
  private skirt = new Spring()
  private trail = new Spring()

  step(speed: number, previous: number, yawRate: number, stride: number, landing: number, spin: number) {
    const running = Math.min(1, speed / 15)
    const inertia = clamp((speed - previous) / STEP / 22, -1, 1)
    const jolt = Math.min(1, Math.max(0, landing) / 12)
    const turn = clamp(yawRate * 0.16 + spin, -1, 1)
    const sway = running * Math.sin(stride)
    const bounce = running * Math.cos(2 * stride)
    this.root.step(0.09 * sway + 0.2 * turn, 12, -0.19, 0.19)
    this.middle.step(0.79 * this.root.angle, 10, -0.15, 0.15)
    this.tip.step(0.85 * this.middle.angle, 8, -0.13, 0.13)
    this.trail.step(0.27 * running + 0.16 * inertia + 0.4 * jolt, 9, -0.035, 0.4)
    this.ribbon.step(0.1 * bounce - 0.18 * inertia - 0.4 * jolt, 19, -0.25, 0.045)
    this.journal.step(0.075 * running + 0.08 * bounce + 0.13 * inertia + 0.3 * jolt, 15, -0.025, 0.22)
    this.skirt.step(0.13 * sway + 0.2 * turn, 14, -0.22, 0.22)
  }

  sample() {
    return {
      root: this.root.angle,
      middle: this.middle.angle,
      tip: this.tip.angle,
      trail: this.trail.angle,
      ribbon: this.ribbon.angle,
      journal: this.journal.angle,
      skirt: this.skirt.angle,
    }
  }
}
