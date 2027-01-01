import { clamp, smoothstep } from '../core/math'
import { STEP } from '../core/world'
import { Fabric } from './fabric'
import type { Stroke } from './combat'
import { beat } from './choreography'

class Spring {
  private velocity = 0
  angle = 0

  step(target: number, frequency: number, min: number, max: number, drag = 1.25) {
    const acceleration = (target - this.angle) * frequency ** 2 - this.velocity * frequency * drag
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
  private sin = Float32Array.from({ length: SECTORS }, (_, i) =>
    Math.sin((i * 2 * Math.PI) / SECTORS),
  )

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
      const contact = kick * Math.max(0, x * 0.48 + z * 0.88 - 0.69) * t * 0.29
      if (contact > 0 && r[i] < contact) v[i] = Math.max(v[i], (contact - r[i]) / STEP)
    }
    for (let i = 0; i < r.length; i++) {
      const t = (Math.floor(i / SECTORS) + 1) / ROWS
      const next = r[i] + STEP * v[i]
      r[i] = clamp(next, -0.036 * t, 0.102 * t)
      if (next < -0.036 * t || next > 0.102 * t) v[i] = 0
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
    let roll = 0.125 * sway + 0.25 * turn + side * 0.085 * turn ** 2
    let pitch = 0.24 * run + 0.18 * inertia + 0.36 * jolt - side * turn * 0.16
    for (let i = 0; i < 3; i++) {
      const frequency = 14 - 2.6 * i + side * 0.35
      this.swing[i].step(roll, frequency, -0.17, 0.17)
      this.bend[i].step(pitch, frequency, -0.04, i ? 0.13 : 0.36)
      roll = 0.68 * this.swing[i].angle
      pitch = 0.37 * this.bend[i].angle
    }
  }

  sample() {
    return this.swing.flatMap((spring, i) => [this.bend[i].angle, spring.angle])
  }
}

// Short locks and suspended jewellery respond to the same head acceleration
// on different time scales. Only offsets from the gravity pose are stored.
class Accents {
  private fringe = new Spring()
  private comb = new Spring()
  private pendant = new Spring()
  private swing = new Spring()

  constructor(private side: number) {}

  step(sway: number, turn: number, bounce: number, inertia: number, jolt: number, torque: number) {
    const s = this.side
    const fore = 0.22 * bounce + 0.35 * inertia - 1.3 * jolt + 0.13 * s * turn
    const cross = 0.33 * turn + 0.21 * sway - 0.23 * torque
    this.fringe.step(fore * 0.16 - Math.abs(cross) * 0.13, 28 + s, -0.091, 0.018, 1.08)
    this.comb.step(cross * 0.17 + s * 0.012 * bounce, 23 - s, -0.078, 0.078)
    this.pendant.step(fore * 0.76, 19 - s, -0.39, 0.34, 0.62)
    this.swing.step(cross - 0.035 * s * bounce, 18 + s, -0.32, 0.32, 0.67)
  }

  sample() {
    return [this.fringe.angle, this.comb.angle, this.pendant.angle, this.swing.angle]
  }
}

// Relative joint deflections, with the root carrying most of the load. Later
// links follow the motion of their parent instead of sampling the same gust.
class Ponytail {
  private bend = Array.from({ length: 5 }, () => new Spring())
  private swing = Array.from({ length: 5 }, () => new Spring())
  private age = 0

  constructor(private readonly rate = 1) {}

  step(run: number, turn: number, sway: number, inertia: number, jolt: number, torque: number) {
    this.age = (this.age + STEP) % (20 * Math.PI)
    const split = this.rate - 1
    let pitch = run * 0.29 + 0.205 * inertia - 0.37 * jolt + Math.abs(torque) * 0.08
    let roll = turn * 0.325 + sway * 0.083 - 0.11 * torque
    for (let i = 0; i < 5; i++) {
      // The ends are lighter and experience their own drag. The two
      // flanking falls catch crosswinds on opposite sides of the core.
      const frequency = (18 - 2.35 * i) * this.rate
      const weight = i / 4
      const gust = 0.025 + 0.065 * run + 0.083 * Math.abs(turn)
      const phase = 3.7 * this.age - i * 1.01 + split * 5
      const air = weight * gust
      this.bend[i].step(
        pitch + air * Math.sin(phase),
        frequency,
        i ? -0.16 : -0.15,
        i ? 0.21 : 0.36,
        1.32 - 0.34 * weight,
      )
      this.swing[i].step(
        roll + air * Math.cos(phase) + split * weight * 0.065,
        frequency,
        i ? -0.185 : -0.31,
        i ? 0.185 : 0.31,
        1.34 - 0.37 * weight,
      )
      pitch = 0.52 * this.bend[i].angle
      roll = 0.56 * this.swing[i].angle
    }
  }

  sample() {
    return this.bend.flatMap((joint, i) => [joint.angle, this.swing[i].angle])
  }
}

class Support {
  private vertical = new Spring()
  private lateral = new Spring()
  private roll = new Spring()
  private follow = new Spring()
  private previous = 0

  step(
    side: number,
    bounce: number,
    turn: number,
    sway: number,
    inertia: number,
    jolt: number,
    torque: number,
    bend: number,
    partner: number,
  ) {
    // Two coupled, damped layers under a fitted garment. Follow-through
    // is relative to the support, never an additive displacement each tick.
    const change = clamp((bend - this.previous) / STEP, -4, 4)
    this.previous = bend
    const bias = 0.14 * (partner - this.vertical.angle)
    this.vertical.step(
      0.048 * bounce +
        0.013 * side * sway +
        0.17 * jolt -
        0.039 * inertia +
        0.014 * bend -
        0.009 * change +
        bias,
      22 + side * 0.33,
      -0.075,
      0.085,
    )
    this.lateral.step(-0.034 * turn + 0.022 * sway + 0.028 * torque, 20, -0.042, 0.042)
    this.roll.step(0.016 * side * bounce + 0.021 * turn + 0.015 * torque, 26, -0.03, 0.03)
    this.follow.step(this.vertical.angle, 16, -0.084, 0.088, 1.16)
  }

  get offset() {
    return this.vertical.angle
  }

  sample() {
    return [
      this.vertical.angle,
      this.lateral.angle,
      this.roll.angle,
      clamp(this.follow.angle - this.vertical.angle, -0.045, 0.045),
    ]
  }
}

class Muscles {
  private elbow = new Spring()
  private thigh = new Spring()
  private calf = new Spring()

  step(side: number, run: number, stride: number, lift: number, impact: number, load: number) {
    const phase = side * Math.cos(stride)
    const push = run * Math.max(-phase, 0)
    const transfer = lift * (side === 1 ? 0.62 : 1)
    this.elbow.step(load + 0.28 * run * (1 - side * Math.sin(stride)), 25, 0, 1)
    this.thigh.step(0.83 * push + 0.32 * run + 0.92 * transfer + 0.95 * impact, 19, 0, 1)
    this.calf.step(
      run * Math.max(0, -side * Math.cos(stride - 0.65)) + 0.76 * transfer + 0.73 * impact,
      23,
      0,
      1,
    )
  }

  sample() {
    return [this.elbow.angle, this.thigh.angle, this.calf.angle]
  }
}

// Integrate on the simulation clock. Render and replay only read the sampled angles.
export class Costume {
  private fabric = new Fabric()
  private ponytail = new Ponytail()
  private veil = new Ponytail(0.76)
  private fan = new Ponytail(1.21)
  private supportL = new Support()
  private supportR = new Support()
  private flexL = new Muscles()
  private flexR = new Muscles()
  private accentsL = new Accents(1)
  private accentsR = new Accents(-1)
  private grasp = new Spring()
  private armSwing = new Spring()
  private armDrive = new Spring()
  private left = new Locks()
  private right = new Locks()
  private pleats = new Pleats()
  private ribbon = new Spring()
  private journal = new Spring()
  private skirt = new Spring()

  advance(
    speed: number,
    previous: number,
    yawRate: number,
    stride: number,
    landing: number,
    stroke?: Stroke | null,
    grip = false,
    power = 0,
  ) {
    const action = beat(stroke?.move, stroke ? stroke.age / stroke.duration : 0)
    const impact = stroke?.move === 'stomp' ? 10 : stroke?.move === 'smash' ? 7 : stroke ? 3 : 0
    const jolt = Math.max(landing, impact * action.contact)
    const run = clamp(speed / 19, 0, 1)
    const hand =
      stroke?.move === 'left' ? 1 : stroke?.move === 'right' || stroke?.move === 'bite' ? -1 : 0
    this.grasp.step(grip ? 1 : 0, 14, 0, 1)
    const load = Math.max(this.grasp.angle, power * 0.71, action.brace * 0.72)
    this.flexL.step(
      1,
      run,
      stride,
      action.kick,
      jolt / 12,
      load + (hand === 1 ? 0.45 * action.wind : 0),
    )
    this.flexR.step(
      -1,
      run,
      stride,
      action.kick,
      jolt / 12,
      load + (hand === -1 ? 0.45 * action.wind : 0),
    )
    this.step(
      speed,
      previous,
      yawRate,
      stride,
      jolt,
      action.whirling,
      action.kick,
      hand * (action.drive - action.wind),
      (stroke?.move === 'smash' ? action.drive : 0) + 0.31 * action.follow - 0.32 * action.kick,
    )
  }

  step(
    speed: number,
    previous: number,
    yawRate: number,
    stride: number,
    landing: number,
    spin: number,
    kick = 0,
    torque = 0,
    bend = 0,
  ) {
    const running = Math.min(1, speed / 15)
    // Keep the shoulder follow-through as the feet plant under braking.
    // Only the amplitudes lag. The hands still follow the actual stride.
    this.armSwing.step(smoothstep(0, 7, speed), 17, 0, 1, 1.64)
    this.armDrive.step(smoothstep(7, 21, speed), 21, 0, 1, 1.6)
    const inertia = clamp((speed - previous) / STEP / 22, -1, 1)
    const jolt = Math.min(1, Math.max(0, landing) / 12)
    const turn = clamp(yawRate * 0.16 + spin, -1, 1)
    const sway = running * Math.sin(stride)
    const bounce = running * Math.cos(2 * stride)
    this.ponytail.step(running, turn, sway, inertia, jolt, torque)
    this.veil.step(running, turn, sway, inertia, jolt, torque)
    this.fan.step(running, turn, sway, inertia, jolt, torque)
    this.accentsL.step(sway, turn, bounce, inertia, jolt, torque)
    this.accentsR.step(sway, turn, bounce, inertia, jolt, torque)
    const left = this.supportL.offset
    this.supportL.step(1, bounce, turn, sway, inertia, jolt, torque, bend, this.supportR.offset)
    this.supportR.step(-1, bounce, turn, sway, inertia, jolt, torque, bend, left)
    this.pleats.step(running, stride, inertia, turn, jolt, kick)
    this.fabric.step(running, stride, turn, inertia, jolt, kick, torque)
    this.left.step(1, turn, sway, running, inertia, jolt)
    this.right.step(-1, turn, sway, running, inertia, jolt)
    this.ribbon.step(0.1 * bounce - 0.18 * inertia - 0.4 * jolt, 19, -0.25, 0.045)
    this.journal.step(
      0.075 * running + 0.08 * bounce + 0.13 * inertia + 0.3 * jolt,
      15,
      -0.025,
      0.22,
    )
    this.skirt.step(0.13 * sway + 0.2 * turn, 14, -0.22, 0.22)
  }

  sample() {
    return {
      ponytail: this.ponytail.sample(),
      veil: this.veil.sample(),
      fan: this.fan.sample(),
      supportL: this.supportL.sample(),
      supportR: this.supportR.sample(),
      flexL: this.flexL.sample(),
      flexR: this.flexR.sample(),
      accentsL: this.accentsL.sample(),
      accentsR: this.accentsR.sample(),
      grasp: this.grasp.angle,
      armSwing: this.armSwing.angle,
      armDrive: this.armDrive.angle,
      left: this.left.sample(),
      right: this.right.sample(),
      pleats: this.pleats.sample(),
      fabric: this.fabric.sample(),
      ribbon: this.ribbon.angle,
      journal: this.journal.angle,
      skirt: this.skirt.angle,
    }
  }
}
