import { clamp, lerp } from '../core/math'
import type { V3 } from '../core/math'
import { GRAVITY, STEP } from '../core/world'
import type { PlayerState } from '../core/world'
import type { Animal } from './combat'

// Ground reaction in body weights. Differentiate in world space BEFORE
// projecting: a constant-speed curve needs traction, a yaw in place doesn't.
// The short response belongs to the leg, the longer one to the trunk. Scale
// both times with sqrt(hip height / g), not a change to the movement clock.
export class Traction {
  private vx: number
  private vz: number
  private ax = 0
  private az = 0
  private readonly take: number
  readonly follow: number
  across = 0
  ahead = 0
  bank = 0
  lean = 0

  constructor(p: PlayerState, readonly height: number) {
    this.vx = p.velocity.x
    this.vz = p.velocity.z
    const tick = STEP * Math.sqrt(GRAVITY / height)
    this.take = 1 - Math.exp(-23 * tick)
    this.follow = 1 - Math.exp(-10 * tick)
  }

  step(p: PlayerState, grounded: boolean): void {
    const v = p.velocity
    const dx = v.x - this.vx,
      dz = v.z - this.vz
    this.vx = v.x
    this.vz = v.z
    // A blocked hip can lose all its speed in a tick. Don't put the
    // collision impulse through the soles as well, or push off thin air.
    const gain = grounded ? 1 / Math.max(GRAVITY * STEP, Math.hypot(dx, dz)) : 0
    this.ax = lerp(this.ax, dx * gain, this.take)
    this.az = lerp(this.az, dz * gain, this.take)
    const c = Math.cos(p.yaw),
      s = Math.sin(p.yaw)
    this.across = this.ax * c + this.az * s
    this.ahead = this.ax * s - this.az * c
    this.bank = lerp(this.bank, this.across, this.follow)
    this.lean = lerp(this.lean, this.ahead, this.follow)
  }

  // The moment h*a/g moves the pressure centre opposite the acceleration.
  // Resolve only its component along this actual stance line. The trunk
  // takes up most of the moment by leaning; the rest biases the two loads.
  bias(dx: number, dz: number, span: number): number {
    return (-0.4 * this.height * (dx * this.ax + dz * this.az)) / (span * span)
  }
}

// Signed right-minus-left support. A pair may be staggered, split over a
// ledge, or down to one pin. Never read an airborne goal as a slope sample.
export class BearingPair {
  private pressure = 0
  load = 0
  grade = 0

  step(force: Traction, left: V3, right: V3, l: number, r: number): void {
    let grade = 0,
      bias = 0
    if (l && r) {
      const dx = right.x - left.x,
        dz = right.z - left.z
      const span = Math.max(1, Math.hypot(dx, dz))
      grade = clamp((right.y - left.y) / span, -0.5, 0.5)
      // Keep more weight on the shorter, uphill leg as the low one reaches.
      bias = clamp(1.55 * grade + force.bias(dx, dz, span), -0.85, 0.85)
    }
    const target = (r - l + 2 * Math.min(l, r) * bias) / Math.max(1, l + r)
    const rate = force.follow
    this.pressure = lerp(this.pressure, target, 2.4 * rate)
    this.load = lerp(this.load, this.pressure, 1.55 * rate)
    this.grade = lerp(this.grade, grade, rate)
  }
}

// Take the last solved prints into the next leg solve. The knee catches
// the change of bearing first; the heavier collar follows the diagonal
// later. No displacement or impulse is given to the player motor.
export class Suspension {
  private hip = 0
  private collar = 0
  private turn = 0
  private check = 0
  private settle = 0
  private recoil = 0
  private brace = 0
  private x = 0
  private z = 0
  private drop = 0
  pivot = 0
  bank = 0
  twist = 0
  roll = 0
  pitch = 0

  step(
    p: PlayerState,
    animal: Animal,
    yawRate: number,
    oldSpeed: number,
    free: number,
    deflection: V3,
    draw: number,
    cast: number,
  ): void {
    const pads = animal.supports
    const broad = pads.length === 4
    const left = pads[pads.length - 2], right = pads[pads.length - 1]
    const l = left.bearingWeight, r = right.bearingWeight
    const front = broad ? pads[1].bearingWeight - pads[0].bearingWeight : 0
    const grounded = animal.grounded && !p.launched
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
    const rate = broad ? 0.13 : 0.17
    const rear = grounded ? Math.min(1, l + r) : 0
    const brake = clamp((oldSpeed - Math.hypot(p.velocity.x, p.velocity.z)) / (GRAVITY * STEP), 0, 1)
    // A stop loads the forward leg even in double support. Keep the rear
    // leg out of the comparison while it is crossing to its next print.
    const lead = l && r
      ? clamp(((right.at.x - left.at.x) * s - (right.at.z - left.at.z) * c) / 10, -1, 1)
      : 0
    const load = r - l + Math.min(l, r) * lead * brake
    this.hip = lerp(this.hip, grounded ? free * load : 0, rate)
    this.collar = lerp(this.collar, broad && grounded ? free * front : this.hip, rate * 0.76)
    this.turn = lerp(this.turn, free * rear * clamp(yawRate, -1.45, 1.45), rate)
    this.check = lerp(this.check, free * rear * brake, rate)
    this.settle = lerp(this.settle, this.check, 0.078)
    // Project residual impact rotation into the new heading. The legs
    // catch the falling shoulder, not the side of the last input.
    const lean = deflection.x * s - deflection.z * c
    this.recoil = lerp(this.recoil, rear * clamp(lean * 4, -1, 1), 0.085)
    const weight = this.hip + 0.55 * this.recoil
    // Reaction stops as soon as the heel unloads, but the loaded hip
    // cannot cross the stance in a single tick over a missing step.
    // Limit only that change of support, not the timing of the throw.
    const slew = 0.5 * rate
    this.brace = draw || cast ? clamp(rear, this.brace - slew, this.brace + slew) : rear
    const shift = 1.18 * weight + this.brace * (3.3 * draw - 2.45 * cast)
    const advance = 0.65 * this.settle - 1.52 * this.check +
      this.brace * (1.72 * Math.abs(cast) - 1.6 * Math.abs(draw))
    this.x = shift * c + advance * s
    this.z = shift * s - advance * c
    this.drop = 0.85 * this.check + 0.55 * this.settle + 0.94 * Math.abs(this.recoil) +
      this.brace * (2.65 * Math.abs(draw) + 1.9 * Math.abs(cast))
    this.bank = -0.074 * weight - 0.14 * draw + 0.115 * cast
    this.pivot = -0.095 * this.turn - 0.086 * this.hip + 0.235 * draw - 0.19 * cast
    this.twist = -0.12 * this.turn - 0.115 * this.collar - 0.14 * this.recoil
    this.roll = -0.078 * this.turn + (broad ? -0.098 : 0.086) * this.collar
    this.pitch = 0.26 * this.settle - 0.14 * this.check
  }

  // The common suspension may rebuild its orientation a second time
  // after measuring reach. Spend the translation only on the first pass.
  seat(hip: V3): void {
    hip.x += this.x
    hip.y -= this.drop
    hip.z += this.z
    this.x = this.drop = this.z = 0
  }
}
