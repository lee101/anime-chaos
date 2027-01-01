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

export const SECTORS = 24
export const ROWS = 3

// The waist is fixed. Each lower ring has radial springs, inter-ring tension
// and bending resistance around the circumference. Length determines lift.
class Pleats {
  private radius = new Float32Array(SECTORS * ROWS)
  private velocity = new Float32Array(SECTORS * ROWS)
  private sin = Float32Array.from({ length: SECTORS }, (_, i) => Math.sin(i * 2 * Math.PI / SECTORS))

  step(run: number, stride: number, inertia: number, turn: number, impact: number, kick: number) {
    const r = this.radius
    const v = this.velocity
    for (let i = 0; i < r.length; i++) {
      const sector = i % SECTORS
      const row = Math.floor(i / SECTORS)
      const x = this.sin[sector]
      const z = this.sin[(sector + SECTORS / 4) % SECTORS]
      const t = (row + 1) / ROWS
      const prev = sector === 0 ? i + SECTORS - 1 : i - 1
      const next = sector === SECTORS - 1 ? i - SECTORS + 1 : i + 1
      const above = row ? r[i - SECTORS] : 0
      const below = row < ROWS - 1 ? r[i + SECTORS] : r[i]
      const bend = (r[prev] + r[next] - 2 * r[i]) * 440
      const tension = (above + below - 2 * r[i]) * 190
      const drag = -z * (run * 3.5 + inertia * 5) + turn * (x * 5 + turn * 9)
      const stridePush = Math.max(0, 2 * x * z * Math.sin(stride)) * run * 7
      const force = (drag + stridePush + impact * 31) * t
      v[i] += STEP * (force + bend + tension - 132 * r[i] - 8 * v[i])
      // The raised left knee pushes the front panels out before the stomp.
      const contact = kick * Math.max(0, x * .48 + z * .88 - .69) * t * .29
      if (contact > 0 && r[i] < contact) v[i] = Math.max(v[i], (contact - r[i]) / STEP)
    }
    for (let i = 0; i < r.length; i++) {
      const t = (Math.floor(i / SECTORS) + 1) / ROWS
      const next = r[i] + STEP * v[i]
      r[i] = clamp(next, -.036 * t, .102 * t)
      if (next < -.036 * t || next > .102 * t) v[i] = 0
    }
  }

  sample() {
    return this.radius.slice()
  }
}

class Locks {
  private bend = [new Spring(), new Spring(), new Spring()]
  private swing = [new Spring(), new Spring(), new Spring()]

  step(side: number, turn: number, sway: number, run: number, inertia: number, jolt: number) {
    let roll = .125 * sway + .25 * turn + side * .085 * turn ** 2
    let pitch = .24 * run + .18 * inertia + .36 * jolt - side * turn * .16
    for (let i = 0; i < 3; i++) {
      const frequency = 14 - 2.6 * i + side * .35
      this.swing[i].step(roll, frequency, -.17, .17)
      this.bend[i].step(pitch, frequency, -.04, i ? .13 : .36)
      roll = .68 * this.swing[i].angle
      pitch = .37 * this.bend[i].angle
    }
  }

  sample() {
    return this.swing.flatMap((spring, i) => [this.bend[i].angle, spring.angle])
  }
}

// Integrate on the simulation clock. Render and replay only read the sampled angles.
export class Costume {
  private left = new Locks()
  private right = new Locks()
  private pleats = new Pleats()
  private ribbon = new Spring()
  private journal = new Spring()
  private skirt = new Spring()

  step(speed: number, previous: number, yawRate: number, stride: number, landing: number, spin: number, kick = 0) {
    const running = Math.min(1, speed / 15)
    const inertia = clamp((speed - previous) / STEP / 22, -1, 1)
    const jolt = Math.min(1, Math.max(0, landing) / 12)
    const turn = clamp(yawRate * 0.16 + spin, -1, 1)
    const sway = running * Math.sin(stride)
    const bounce = running * Math.cos(2 * stride)
    this.pleats.step(running, stride, inertia, turn, jolt, kick)
    this.left.step(1, turn, sway, running, inertia, jolt)
    this.right.step(-1, turn, sway, running, inertia, jolt)
    this.ribbon.step(0.1 * bounce - 0.18 * inertia - 0.4 * jolt, 19, -0.25, 0.045)
    this.journal.step(0.075 * running + 0.08 * bounce + 0.13 * inertia + 0.3 * jolt, 15, -0.025, 0.22)
    this.skirt.step(0.13 * sway + 0.2 * turn, 14, -0.22, 0.22)
  }

  sample() {
    return {
      left: this.left.sample(),
      right: this.right.sample(),
      pleats: this.pleats.sample(),
      ribbon: this.ribbon.angle,
      journal: this.journal.angle,
      skirt: this.skirt.angle,
    }
  }
}
