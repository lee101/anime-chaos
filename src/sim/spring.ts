import { angleDelta, clamp, copy, lerp, set, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { GRAVITY, STEP } from '../core/world'
import type { PlayerState, World } from '../core/world'
import { TUNING, type Stroke } from './combat'
import { footfall } from './footfall'
import type { Pose } from './pose'
import { BearingPair, Traction } from './traction'

// A short step can take the whole weight. With the other knee folded on
// a rim, the unloaded leg can extend much further without moving the root.
const TRANSFER = 1.25
const EXTEND = 11
const STEP_UP = 3.8
const HEEL_STRIKE = 0.85
// Back and out from the resting ankle. Keep a stagger even if the long
// step would put the shin through a lip, or the ball over a cut.
const BRACE_STEPS = [
  [6.8, 1.2],
  [5.1, 3.6],
  [8.7, 3.2],
  [5.4, -1.3],
  [9.2, -1.1],
] as const

// The IK pin is directly below the high hock. The load pad is further out
// and over four metres ahead of that pin, under the toe hinge.
class Pad {
  readonly pin = v3()
  readonly start = v3()
  readonly goal = v3()
  readonly at = v3()
  readonly sole = v3()
  private heel = 0
  private toe = 0
  private heelPitch = 0
  private toePitch = 0
  readonly dx: number
  readonly dz: number
  private readonly hinge: number
  yaw: number
  startYaw = 0
  goalYaw = 0
  flex = 0
  startFlex = 0
  support: number
  landing = false

  get bearingWeight(): number {
    return this.seated ? 1 : 0
  }

  get seated(): boolean {
    return this.pin.y <= this.support + 0.01
  }

  constructor(
    readonly side: number,
    readonly hock: V3,
    toes: V3,
    p: PlayerState,
  ) {
    this.dx = toes.x - hock.x
    this.dz = toes.z - hock.z
    this.hinge = toes.y
    this.support = p.position.y
    this.yaw = p.yaw
    this.anchor(p, p.yaw, 0, 0, 0, this.pin)
  }

  anchor(p: PlayerState, yaw: number, lead: number, spread: number, reach: number, out: V3): void {
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const x = this.hock.x + this.side * spread,
      z = this.hock.z - reach
    set(
      out,
      p.position.x + p.velocity.x * lead + c * x - s * z,
      p.position.y,
      p.position.z + p.velocity.z * lead + s * x + c * z,
    )
  }

  // A slab needs to support more than one corner of the pad. In particular,
  // neither a single kerb nor a falling piece of cladding can lift the hips.
  floor(w: World, pin: V3, yaw: number, ceiling: number): number {
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const at = set(
      this.at,
      pin.x + c * this.dx - s * this.dz,
      pin.y,
      pin.z + s * this.dx + c * this.dz,
    )
    let first = -Infinity,
      second = -Infinity,
      front = -Infinity,
      rear = -Infinity,
      middle = 0
    for (let i = 0; i < 5; i++) {
      const lateral = i === 4 ? 0 : i & 1 ? 1.65 : -1.65
      const along = i === 4 ? 0 : i < 2 ? -2.45 : 3.15
      const x = at.x + c * lateral - s * along,
        z = at.z + s * lateral + c * along
      const y = Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, ceiling))
      if (i < 2) front = Math.max(front, y)
      else if (i < 4) rear = Math.max(rear, y)
      else middle = y
      if (y >= first) {
        second = first
        first = y
      } else if (y > second) second = y
    }
    // Reject a lone high corner before fitting the two halves of the sole.
    // Where the pad bridges a trench, limit the bend at the toe break.
    front = Math.min(front, second)
    rear = Math.min(rear, second)
    const ball = Math.max(Math.min(middle, second), front - 0.95, rear - 1.22)
    this.heel = clamp(Math.atan2(ball - rear, 3.15), -0.37, 0.37)
    this.toe = clamp(Math.atan2(front - ball, 2.45), -0.4, 0.4)
    return ball
  }

  // The pin is a flat-ground reference. Turn the raised hock about the
  // loaded ball, not about the ankle nine metres above it. Use this same
  // endpoint for both pelvic compression and the final two-link solve.
  seat(p: PlayerState, bearing: boolean, drive: number): void {
    // The trailing hock extends as the body passes over it. Braking keeps
    // the full pad down. This rotation is additional to the terrain fit.
    let rise = 0
    if (bearing && drive > 0) {
      const past =
        (p.position.x - this.pin.x) * Math.sin(this.yaw) -
        (p.position.z - this.pin.z) * Math.cos(this.yaw) +
        this.hock.z
      rise = 0.17 * drive * smoothstep(0.7, 5.8, past)
    }
    this.heelPitch += clamp((bearing ? this.heel - rise : 0) - this.heelPitch, -0.045, 0.045)
    this.toePitch += clamp((bearing ? this.toe : 0) - this.toePitch, -0.06, 0.06)
    const sole = copy(this.pin, this.sole)
    if (!this.heelPitch && !this.toePitch) return
    // Account for the height of the toe hinge. The toe and upper pad
    // need not have the same pitch. Subtract the flat toe-off already
    // applied by Pose.leg so the ground point, not the ankle, stays put.
    const roll = Math.min(0, this.flex)
    const pitch = roll + this.heelPitch
    const sin = Math.sin(pitch) - Math.sin(roll)
    const drop = Math.cos(roll) - Math.cos(pitch)
    const height = this.hock.y - this.hinge
    const along = this.dz * drop + height * sin + this.hinge * Math.sin(this.toePitch)
    sole.x -= along * Math.sin(this.yaw)
    sole.z += along * Math.cos(this.yaw)
    sole.y += this.dz * sin - height * drop - this.hinge * (1 - Math.cos(this.toePitch))
  }

  solve(pose: Pose, thigh: B.LeftThigh | B.RightThigh, yaw: number): void {
    pose.leg(thigh, this.sole, yaw, this.yaw, this.flex)
    if (this.heelPitch) pose.absolute(thigh + 2, this.yaw, this.flex + this.heelPitch)
    if (this.heelPitch || this.toePitch)
      pose.absolute(thigh + 3, this.yaw, Math.max(0, 0.35 * this.flex) + this.toePitch)
  }
}

// Alternating load, not a clocked run cycle. There is always a bearing
// through toe-off; only a real loss of support puts the mass in flight.
export class Spring {
  grounded = true
  drive = 0
  run = 0
  turn = 0
  brake = 0
  check = 0
  travel = 0
  catching = false
  split = 0
  readonly traction: Traction
  private readonly stance = new BearingPair()
  impact = 0
  side = 0
  age = 1
  readonly supports: readonly Pad[]
  private readonly left: Pad
  private readonly right: Pad
  private readonly aim = v3()
  private moving: Pad | null = null
  private next = 1
  private phase = 0
  private period = 0
  private height = 0
  private sink = 0
  private stamping = false
  private stagger = 0
  private rear = -1
  private retreat: number = BRACE_STEPS[0][0]
  private widen: number = BRACE_STEPS[0][1]
  private back = 0
  private sway = 0

  get load(): number {
    return this.stance.load
  }

  constructor(
    private readonly pose: Pose,
    p: PlayerState,
  ) {
    this.traction = new Traction(p, pose.rest[B.Pelvis].y)
    this.left = new Pad(-1, pose.rest[B.LeftFoot], pose.rest[B.LeftToes], p)
    this.right = new Pad(1, pose.rest[B.RightFoot], pose.rest[B.RightToes], p)
    this.supports = [this.left, this.right]
  }

  private begin(f: Pad, period: number, stamp: boolean): void {
    this.moving = f
    f.landing = false
    this.next = -f.side
    this.stamping = stamp
    this.period = period
    this.phase = 0
    this.height = stamp ? 10.8 : 1.75 + 2.6 * this.travel + 1.85 * this.run + 0.9 * this.brake
    copy(f.pin, f.start)
    f.startYaw = f.yaw
    f.startFlex = f.flex
  }

  private planBrace(w: World): void {
    const p = w.player
    // Recover the low pad rather than stepping off the last intact bearing.
    const f = this.right.support < this.left.support - TRANSFER ? this.right : this.left
    this.rear = f.side
    let best = Infinity
    for (const [back, spread] of BRACE_STEPS) {
      f.anchor(p, p.yaw, 0, spread, -back, this.aim)
      const y = f.floor(w, this.aim, p.yaw, p.position.y + STEP_UP)
      // The ball may clear a roof corner which would bury the high hock.
      const { x, z } = this.aim
      const lip = Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, y + f.hock.y))
      const cost = Math.abs(y - p.position.y) + 2 * Math.max(0, lip - y - 1.45)
      if (cost < best) {
        this.retreat = back
        this.widen = spread
        best = cost
      }
      if (best < TRANSFER) break
    }
  }

  private reach(f: Pad): number {
    return this.stagger * (f.side === this.rear ? -this.retreat : 3.1)
  }

  private spread(f: Pad): number {
    return this.stagger * (f.side === this.rear ? this.widen : 0.85)
  }

  private choose(p: PlayerState, speed: number, turn: number, stop: number): void {
    let f = this.next > 0 ? this.right : this.left
    const stopping = stop > 0 && speed / stop < 1.1
    const transverse = p.velocity.x * Math.cos(p.yaw) + p.velocity.z * Math.sin(p.yaw)
    if (speed < 1 || stopping) {
      const lead = stopping ? (0.5 * speed) / stop : 0
      let miss = p.charge > 0 && turn < 0.15 ? 4 : 2.45
      let worst: Pad | null = null
      for (let i = 0; i < 2; i++) {
        const pad = i ? this.right : this.left
        if (speed < 1 && (i ? this.left : this.right).support < p.position.y - TRANSFER) continue
        pad.anchor(p, p.yaw, lead, this.spread(pad), this.reach(pad), this.aim)
        const d =
          Math.hypot(this.aim.x - pad.pin.x, this.aim.z - pad.pin.z) +
          3.2 * Math.abs(angleDelta(pad.yaw, p.yaw))
        if (d > miss) {
          worst = pad
          miss = d
        }
      }
      if (!worst) return
      f = worst
    } else if (this.travel < 0.15 && Math.abs(transverse) > 0.75 * speed) {
      f = transverse > 0 ? this.right : this.left
    }
    const other = f === this.left ? this.right : this.left
    if (other.support < p.position.y - TRANSFER) {
      f.anchor(p, p.yaw, 0, 0, 0, this.aim)
      if (Math.hypot(this.aim.x - f.pin.x, this.aim.z - f.pin.z) < 5.5) {
        if (speed < 1) return
        f = other
      }
    }
    // Load a recovered foot before lifting the same side again.
    if (this.age < 0.19 && this.side === f.side) return
    // On a reversal the lateral carry is still towards the old outside
    // foot. Keep that pin while it can check the turn; release it before
    // the hip outruns the pad or twists the loaded ankle too far.
    if (this.brake > 0.45 && f.side * transverse > 1.5 && this.left.seated && this.right.seated) {
      const x = f.at.x - p.position.x,
        z = f.at.z - p.position.z
      const span = f.side * (x * Math.cos(p.yaw) + z * Math.sin(p.yaw))
      if (span > 4.8 && x * x + z * z < 144 && Math.abs(angleDelta(f.yaw, p.yaw)) < 0.48)
        return
    }
    const period = Math.min(
      stopping ? 0.67 : 0.57 + 0.57 * this.travel,
      12.6 / Math.max(1, speed),
      6.5 / Math.max(1, Math.abs(transverse)),
      0.66 / Math.max(0.1, turn),
    )
    this.begin(f, Math.max(0.32, period), false)
  }

  private swing(
    w: World,
    f: Pad,
    speed: number,
    turn: number,
    stop: number,
    stampAge: number,
  ): void {
    const p = w.player
    if (!this.stamping) {
      this.period = Math.min(
        this.period,
        12.6 / Math.max(1, speed),
        0.72 / Math.max(0.1, Math.abs(turn)),
      )
      // Finish a left recovery under the moving hips before transferring the
      // weight for a stomp. A right swing flows straight into the high lift.
      if (stampAge >= 0) this.period = Math.min(this.period, 0.34)
    }
    const delta = STEP / this.period
    const t = this.stamping
      ? stampAge + 0.5 * STEP >= HEEL_STRIKE
        ? 1
        : 1 - (HEEL_STRIKE - stampAge) / this.period
      : this.phase + 1.5 * delta >= 1
        ? 1
        : this.phase + delta
    const remaining = (1 - t) * this.period
    const track = this.phase === 0 ? 1 : 0.32 * (1 - smoothstep(0.58, 0.83, t))
    if (track > 0) {
      const hold = stampAge >= 0 && !this.stamping ? 0.34 : this.period * 0.44
      const heading = p.yaw + clamp(turn * (remaining + hold), -0.62, 0.62)
      let lead = remaining + hold
      if (stop > 0 && speed > 0) {
        lead = Math.min(speed / stop, lead)
        lead *= 1 - (0.5 * lead * stop) / speed
      }
      // Step back during windup, not on every pulse. Once loaded the rear
      // pad keeps its world pin until movement or recovery demands a step.
      const spread = this.stamping ? 1.65 : this.brake * 2.15 + this.spread(f)
      const reach = this.stamping ? 5.4 : this.reach(f)
      f.anchor(p, heading, lead, spread, reach, this.aim)
      const goal = f.goal
      goal.x = lerp(goal.x, this.aim.x, track)
      goal.z = lerp(goal.z, this.aim.z, track)
      f.goalYaw += track * angleDelta(f.goalYaw, heading)
    }
    // Keep sampling the locked patch on descent: a bridge can peel or a
    // rooted slab can settle after the lateral part of the step has ended.
    if (track > 0 || t < 1) {
      const y = f.floor(w, f.goal, f.goalYaw, p.position.y + STEP_UP)
      const down = this.stamping ? TRANSFER : lerp(TRANSFER, EXTEND, this.stagger)
      const height = clamp(y, p.position.y - down, p.position.y + STEP_UP)
      f.goal.y = lerp(f.goal.y, height, this.phase === 0 ? 1 : 0.32)
    }
    const slide = smoothstep(0.12, 0.88, t)
    const arch = Math.sin(Math.PI * slide) * (0.58 + 0.68 * this.travel) * f.side
    const peak = this.stamping ? 0.65 : 0.45
    const drop = Math.max(0, (t - peak) / (1 - peak))
    const raise = smoothstep(0.075, peak, t)
    const loft = raise * (1 - drop * drop)
    // Lift out of a crater before travelling across its rim.
    const lift = f.goal.y > f.start.y ? raise : slide
    // Keep the toe fixed as the hock folds. The flat heel and the sound
    // arrive together, with vertical velocity left on the last interval.
    f.yaw = f.startYaw + slide * angleDelta(f.startYaw, f.goalYaw)
    f.flex =
      lerp(f.startFlex, -0.34 - 0.1 * this.run, smoothstep(0, 0.2, t)) *
        (1 - smoothstep(0.24, 0.58, t)) +
      (this.stamping ? 0.32 : 0.24) * smoothstep(0.48, 0.76, t) * (1 - smoothstep(0.82, 1, t))
    set(
      f.pin,
      lerp(f.start.x, f.goal.x, slide) + arch * Math.cos(f.yaw),
      lerp(f.start.y, f.goal.y, lift) + this.height * loft,
      lerp(f.start.z, f.goal.z, slide) + arch * Math.sin(f.yaw),
    )
    this.phase = t
    if (t > 0.075) f.support = -Infinity
    if (t >= 1) {
      this.moving = null
      f.landing = !this.stamping
    }
  }

  private plant(w: World, f: Pad): void {
    const p = w.player
    if (!this.grounded) {
      // Both pins travel with an unsupported body, not with a vanished deck.
      f.anchor(p, p.yaw, 0, 0, 0, this.aim)
      f.pin.x = lerp(f.pin.x + STEP * p.velocity.x, this.aim.x, 0.08)
      f.pin.z = lerp(f.pin.z + STEP * p.velocity.z, this.aim.z, 0.08)
      f.yaw += 0.08 * angleDelta(f.yaw, p.yaw)
    }
    // A sloped contact can sit 1.22 m above the ball. Don't lose that
    // same rear bearing on the first frame after a step onto a broken slab.
    const floor = f.floor(w, f.pin, f.yaw, f.pin.y + (p.launched ? 0.06 : 1.25))
    if (p.launched) {
      // Preserve the takeoff split, including a raised or hanging pad.
      // Fold the hocks on ascent and level the toes before catching a deck.
      const y = f.pin.y + p.velocity.y * STEP
      f.pin.y = y + clamp((p.position.y - y) * 0.16, -0.42, 0.42)
      f.flex += clamp(-0.2 * smoothstep(-2, 3, p.velocity.y) - f.flex, -0.035, 0.035)
      f.landing = false
      f.support = p.velocity.y <= 0 && f.pin.y <= floor ? floor : -Infinity
      f.pin.y = f.at.y = Math.max(f.pin.y, f.support)
      return
    }
    const down = this.grounded && !this.moving ? EXTEND : TRANSFER
    const target = Math.max(floor, p.position.y - down)
    f.pin.y += clamp(target - f.pin.y, -Math.max(16, -p.velocity.y) * STEP, 10 * STEP)
    f.support = Math.min(f.pin.y, floor)
    f.at.y = f.support
  }

  private bear(w: World, landing: Pad | null): void {
    const p = w.player
    const loaded = this.left.support > this.right.support ? this.left : this.right
    const gap = loaded.support - p.position.y
    const thrown = p.launched
    let speed = 0
    if (thrown) {
      if (!loaded.seated) return
      speed = -p.velocity.y
      p.position.y = loaded.support
      p.launched = false
      landing = loaded
    } else if (gap < -0.42 || (!this.grounded && gap < 0)) {
      p.velocity.y -= GRAVITY * STEP
      p.position.y += p.velocity.y * STEP
      if (p.position.y > loaded.support) {
        this.grounded = false
        return
      }
      speed = -p.velocity.y
      p.position.y = loaded.support
    } else {
      if (!this.grounded) speed = -p.velocity.y
      p.position.y += clamp(0.21 * gap, -4 * STEP, 6 * STEP)
    }
    p.velocity.y = 0
    this.grounded = true
    // Missing a predicted landing isn't a footfall. Keep the step pending
    // until the folded leg actually reaches solid ground, even under a tug.
    let contact = speed > 3.6 ? loaded : landing
    if (!contact) {
      if (this.left.landing && this.left.seated) contact = this.left
      else if (this.right.landing && this.right.seated) contact = this.right
    }
    if (!contact || !contact.seated || contact.support < p.position.y - EXTEND) return
    const stomp = this.stamping && contact === this.right
    this.catching = !!thrown
    contact.landing = false
    this.side = contact.side
    this.age = 0
    this.impact = stomp
      ? 1.48
      : Math.min(1.75, 0.36 + 0.54 * this.travel + 0.32 * this.run + 0.09 * speed)
    if (!stomp) footfall(w, contact.at, contact.side, this.impact)
  }

  advance(w: World, turn: number, oldSpeed: number, stop: number, stroke: Stroke | null): void {
    const p = w.player,
      v = p.velocity
    // A throw interrupts even an in-flight stamp. Pilot owns horizontal
    // translation; the released mass follows gravity without stride drive.
    if (p.launched) {
      this.grounded = this.stamping = false
      this.moving = null
      v.y -= GRAVITY * STEP
      p.position.y += v.y * STEP
    }
    const speed = Math.hypot(v.x, v.z)
    const c = Math.cos(p.yaw),
      s = Math.sin(p.yaw)
    this.age += STEP
    // Absorb the vertical impulse before putting the running lean and
    // stride compression back through the same knees.
    const purchase = p.launched ? 0 : this.catching ? smoothstep(0, 0.38, this.age) : 1
    const { cruise, sprint } = TUNING.nacre
    this.travel = lerp(this.travel, purchase * smoothstep(0, cruise, speed), 0.12)
    this.drive = lerp(this.drive, (purchase * (v.x * s - v.z * c)) / sprint, 0.105)
    this.run = lerp(this.run, purchase * smoothstep(cruise, sprint, speed), 0.1)
    this.turn = lerp(this.turn, turn, 0.15)
    const brake = purchase * clamp((oldSpeed - speed) / (STEP * 7), 0, 1)
    this.brake = lerp(this.brake, brake, 0.075)
    const stagger = p.launched ? 0 : smoothstep(0, 0.21, p.charge) * smoothstep(8, 2, speed)
    if (stagger && !this.stagger && this.grounded) this.planBrace(w)
    this.stagger = stagger
    const stampAge = !p.launched && stroke?.move === 'stomp' ? stroke.age : -1
    if (stampAge >= 0 && stampAge < HEEL_STRIKE && !this.stamping) {
      if (!this.moving && stampAge === 0 && speed > 10 && this.grounded)
        this.begin(this.left, 0.31, false)
      else if (this.moving !== this.left) this.begin(this.right, HEEL_STRIKE - stampAge, true)
    } else if (!this.moving && this.grounded && (stampAge < 0 || stampAge > 0.94)) {
      this.choose(p, speed, Math.abs(turn), stop)
    }
    const swing = this.moving
    if (swing) this.swing(w, swing, speed, turn, stop, stampAge)
    // Splicing a stamp into an airborne swing must not reacquire the pad
    // halfway up, even during the new stroke's toe-off interval.
    if (this.moving !== this.left || this.left.support > -Infinity) this.plant(w, this.left)
    if (this.moving !== this.right || this.right.support > -Infinity) this.plant(w, this.right)
    this.bear(w, this.moving ? null : swing)
    if (!this.moving) this.stamping = false
    this.traction.step(p, this.grounded)
    // Only an opposing ground reaction can check a slide. Keep the bend
    // through double support, then let the unloaded knee extend gradually.
    const across = v.x * c + v.z * s
    const outside = across > 0 ? this.right : this.left
    const check =
      this.grounded && outside.seated && this.traction.across * across < 0
        ? -this.traction.across * this.brake * smoothstep(0.75, 4, Math.abs(across))
        : 0
    this.check = lerp(this.check, check, 0.18)
    this.stance.step(
      this.traction,
      this.left.at,
      this.right.at,
      this.grounded && this.left.seated ? 1 : 0,
      this.grounded && this.right.seated ? 1 : 0,
    )
    const dx = this.right.pin.x - this.left.pin.x,
      dz = this.right.pin.z - this.left.pin.z
    this.split = lerp(this.split, clamp((dx * s - dz * c - 0.9) / 12, -1, 1), 0.18)
  }

  // Both hocks constrain one hip height. Release the extra compression more
  // slowly than it loads, even when changing the supporting side mid-turn.
  solve(
    p: PlayerState,
    yaw: number,
    pitch: number,
    roll: number,
    shift: number,
    crouch: number,
    haul: number,
    pivot: number,
    unload: number,
  ): number {
    const { left, right, pose } = this
    crouch += pose.kneeYield
    const hip = pose.pivots[B.Pelvis]
    const c = Math.cos(p.yaw),
      s = Math.sin(p.yaw)
    // Transfer onto the ankle that actually landed. A moving or hanging
    // pad cannot take a sideways push, even when the weapon is fully armed.
    const planted = this.grounded && !this.moving
    const pair = planted && left.seated && right.seated
    const rear = this.rear < 0 ? left : right
    const brace = pair ? this.stagger * smoothstep(0.15, 0.92, p.charge) : 0
    const x = rear.pin.x - p.position.x,
      z = rear.pin.z - p.position.z
    const retreat = clamp(z * c - x * s - rear.hock.z, 0, 8)
    this.back = lerp(this.back, brace * retreat * (0.45 + 0.24 * haul), 0.15 * unload)
    const push = brace * clamp(x * c + z * s, -8, 8) * (0.25 + 0.15 * haul)
    this.sway = lerp(this.sway, push + (pair ? 2.65 * pivot : 0), 0.21 * unload)
    shift += this.sway
    roll += 0.33 * this.stance.grade - 0.026 * this.sway
    const back =
      this.back - (1 - this.stagger) * (1.5 * this.traction.ahead - 0.6 * this.traction.lean)
    set(
      hip,
      p.position.x + shift * c - back * s,
      p.position.y + pose.rest[B.Pelvis].y - crouch,
      p.position.z + shift * s + back * c,
    )
    const drop = pair ? right.pin.y - left.pin.y : 0
    pose.absolute(B.Pelvis, yaw, pitch, roll)
    const drive = Math.max(0, this.drive) * (1 - this.brake) * (1 - this.stagger)
    left.seat(p, this.grounded && left.seated, drive)
    right.seat(p, this.grounded && right.seated, drive)
    // A hanging foot can reach down, but a void beyond its full extension
    // cannot pull the pelvis off the supporting ledge.
    const floor = p.position.y - (planted ? EXTEND : TRANSFER)
    const need = Math.max(
      left.support >= floor ? pose.compression(B.LeftThigh, left.sole, left.yaw, left.flex) : 0,
      right.support >= floor
        ? pose.compression(B.RightThigh, right.sole, right.yaw, right.flex)
        : 0,
    )
    // On unequal footings a plain crouch merely replaces IK compression,
    // leaving the lower knee straight. Reserve real bend *after* solving
    // reach, without folding the high leg past its own shorter link.
    const bend = pair ? brace * (0.9 + 1.55 * haul) + 1.8 * pivot * pivot : 0
    const required = Math.min(need + bend, 6.5 + Math.abs(drop) * 0.5)
    this.sink = clamp(Math.max(required, this.sink - 6.5 * STEP), 0, Math.max(0, 14 - crouch))
    if (this.sink > 0) {
      hip.y -= this.sink
      pose.absolute(B.Pelvis, yaw, pitch, roll)
    }
    left.solve(pose, B.LeftThigh, yaw)
    right.solve(pose, B.RightThigh, yaw)
    return this.sway
  }
}
