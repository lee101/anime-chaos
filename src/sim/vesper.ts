import { angleDelta, clamp, copy, lerp, set, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { VESPER_MOUTH, Bone as B } from '../core/rig'
import type { Rig } from '../core/rig'
import { GRAVITY, STEP } from '../core/world'
import type { PlayerState, World } from '../core/world'
import { TUNING, type Animal, type Stroke } from './combat'
import { footfall } from './footfall'
import { Pose } from './pose'
import { BearingPair, Traction } from './traction'

const { cruise, sprint, charge } = TUNING.vesper
const TAIL_LINKS = B.Paddle - B.Tail0 + 1
const TAIL_REST = 2.52
const BITE_STRIKE = 0.5
const HEEL_STRIKE = 0.85
const HAMMER_STRIKE = 0.75
// With the other knee folded, a leg can reach down roughly two fifths of
// its length. Beyond that, wait for the weight-bearing foot to step off.
const STEP_DOWN = 10
const HEEL = 1.7
const TOE_LENGTH = 4.6

function anchor(out: V3, p: PlayerState, rest: V3, yaw: number): void {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  set(
    out,
    p.position.x + rest.x * c - rest.z * s,
    p.position.y,
    p.position.z + rest.x * s + rest.z * c,
  )
}

function surface(w: World, x: number, z: number, ceiling: number): number {
  return Math.max(w.terrain.height(x, z), w.structures.supportHeight(x, z, ceiling))
}

// Require two bearings across the width of each pad. A single chip can't
// lever the whole leg up, or one punctured triangle drop it through a deck.
function pad(w: World, x: number, z: number, dx: number, dz: number, cap: number): number {
  const center = surface(w, x, z, cap)
  const a = surface(w, x - dx, z - dz, cap)
  if (a === center) return a
  return clamp(surface(w, x + dx, z + dz, cap), Math.min(a, center), Math.max(a, center))
}

class Foot {
  readonly at = v3()
  readonly start = v3()
  readonly goal = v3()
  readonly rest: V3
  private readonly pin = v3()
  private readonly span: number
  private readonly hinge: number
  private slope = 0
  private toes = 0
  private goalSlope = 0
  private goalToes = 0
  private closing = 0
  yaw: number
  startYaw = 0
  goalYaw = 0
  flex = 0
  support = -Infinity

  constructor(
    readonly side: number,
    private readonly thigh: B.LeftThigh | B.RightThigh,
    private readonly pose: Pose,
    p: PlayerState,
  ) {
    const ball = pose.rest[thigh + 3]
    this.rest = pose.rest[thigh + 2]
    this.span = HEEL + this.rest.z - ball.z
    this.hinge = ball.y
    this.yaw = p.yaw
    anchor(this.at, p, this.rest, p.yaw)
  }

  bearing(w: World, at: V3, yaw: number, cap: number): number {
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const x = at.x - HEEL * s,
      z = at.z + HEEL * c
    const heel = pad(w, x, z, 1.25 * c, 1.25 * s, cap)
    // Follow the splayed pads, not a rectangle centred on the shin. The
    // distal talons can hook over a lip without raising the entire ankle.
    const bx = x + this.span * s + this.side * 2.25 * c
    const bz = z - this.span * c + this.side * 2.25 * s
    const ball = pad(w, bx, bz, 1.85 * c, 1.85 * s, cap)
    const tip = pad(w, bx + TOE_LENGTH * s, bz - TOE_LENGTH * c, 1.5 * c, 1.5 * s, cap)
    const rise = clamp(ball - heel, -0.5 * this.span, 0.5 * this.span)
    this.goalSlope = Math.atan2(rise, this.span)
    this.goalToes = clamp(
      Math.atan2(tip - ball, TOE_LENGTH),
      this.goalSlope - 0.53,
      this.goalSlope + 0.53,
    )
    return Math.max(heel, ball - rise)
  }

  conform(amount: number): void {
    this.slope += clamp(amount * this.goalSlope - this.slope, -1.6 * STEP, 1.6 * STEP)
    this.toes += clamp(amount * this.goalToes - this.toes, -2.4 * STEP, 2.4 * STEP)
  }

  // The heel arrests the descending leg first. Carry some of that speed
  // round the heel until the forepad seats on its own measured grade.
  touch(descent: number): void {
    this.closing = clamp((0.4 * descent) / this.span, 0.38, 1.6)
  }

  load(): void {
    this.closing += (GRAVITY * STEP) / this.span
    this.flex = Math.max(0, this.flex - this.closing * STEP)
  }

  get bearingWeight(): number {
    if (this.at.y > this.support + 0.01) return 0
    // A heel can check forward travel before the whole sole is down.
    // The departing ball still carries some pressure until the toe peels.
    return 1 - 0.64 * smoothstep(0, 0.16, Math.abs(this.flex))
  }

  push(p: PlayerState, drive: number): void {
    if (!drive && !this.flex) return
    const past =
      (p.position.x - this.at.x) * Math.sin(this.yaw) -
      (p.position.z - this.at.z) * Math.cos(this.yaw) +
      this.rest.z
    const rise = this.at.y <= this.support + 0.01 ? smoothstep(1.5, this.span, past) * drive : 0
    this.flex = lerp(this.flex, -0.13 * rise, 0.24)
  }

  // The shared leg solve uses the *sign* of its pitch to choose heel or
  // ball as pivot. On a slope that choice belongs to the stride alone.
  // Translate the virtual flat pin by the difference in hinge positions,
  // so toe-off holds the ball and touchdown holds the heel in world space.
  compression(grade: number): number {
    const pitch = this.slope + this.flex
    const seat = this.flex < 0 ? this.slope : pitch
    const pivot = Math.max(0, pitch)
    const pin = copy(this.at, this.pin)
    if (seat !== pivot) {
      const rise = Math.sin(seat) - Math.sin(pivot)
      const drop = Math.cos(pivot) - Math.cos(seat)
      const along = this.span * drop + this.hinge * rise
      pin.x -= along * Math.sin(this.yaw)
      pin.z += along * Math.cos(this.yaw)
      pin.y += this.span * rise - this.hinge * drop
    }
    // Follow a downswing below the supporting ledge before impact, without
    // asking the airborne heel to carry any of the body's weight.
    const reach = this.support === -Infinity ? smoothstep(0, 1.5, grade - this.at.y) : 1
    return reach ? reach * this.pose.compression(this.thigh, pin, this.yaw, pitch) : 0
  }

  place(hips: number): void {
    this.pose.leg(this.thigh, this.pin, hips, this.yaw, this.slope + this.flex)
    if (this.slope || this.toes)
      this.pose.absolute(this.thigh + 3, this.yaw, this.toes + 0.35 * Math.max(0, this.flex))
  }
}

// Envelope with a short compression and a slower return. The knee leads the
// shoulders, which in turn lead the travelling recoil in the tail.
function settle(age: number): number {
  return smoothstep(0, 0.095, age) * (1 - smoothstep(0.095, 0.4, age))
}

// Accelerate and brake over the ends of a link's arc. Between them the
// blade cuts at full speed instead of rushing through the middle of a spline.
function lashTurn(t: number): number {
  const duration = 0.6,
    ramp = 0.1
  t = clamp(t, 0, duration)
  const edge = Math.min(t, duration - t)
  if (edge < ramp) {
    const travel = (edge * edge) / (ramp * (duration - ramp))
    return t < ramp ? 1 - travel : travel - 1
  }
  return (duration - 2 * t) / (duration - ramp)
}

// Keep angular speed through the middle of the lift and feather both ends.
// A long hook amplifies even a short burst of shoulder rotation.
function easeArc(t: number): number {
  const edge = 0.16
  if (t < edge) return t <= 0 ? 0 : (t * t) / (2 * edge * (1 - edge))
  if (t > 1 - edge) return t >= 1 ? 1 : 1 - (1 - t) ** 2 / (2 * edge * (1 - edge))
  return (t - edge * 0.5) / (1 - edge)
}

// One reusable set of body targets, relative to the player's heading. The
// planted feet and hit reactions remain live underneath the gesture.
class Gesture {
  weight = 0
  side = 0
  high = 0
  drive = 0
  engage = 0
  shift = 0
  advance = 0
  squat = 0
  hips = 0
  twist = 0
  bank = 0
  lean = 0
  neck = 0
  arch = 0
  look = 0
  chin = 0
  gape = 0
  spread = 0
  guard = 0
  fold = 0

  sample(stroke: Stroke, p: PlayerState, aim: World['aim']): Gesture {
    const { move, age: t, duration } = stroke
    const onset = t + STEP
    // Only an approaching pick can raise the strike plane. An empty pick
    // ahead still permits an upward swat; looking back never steers a claw.
    this.side = move === 'left' ? -1 : move === 'right' ? 1 : 0
    if ((this.side || move === 'bite') && t < (this.side ? 0.28 : 0.4)) {
      const dx = aim.target.x - p.position.x,
        dz = aim.target.z - p.position.z
      const c = Math.cos(p.yaw),
        s = Math.sin(p.yaw)
      const ahead = dx * s - dz * c
      let plane = 0
      if (ahead > 0.5 * Math.abs(dx * c + dz * s)) {
        plane = aim.targetFound
          ? smoothstep(11, 48, aim.target.y - p.position.y)
          : smoothstep(-0.82, -0.23, Math.atan2(aim.target.y - p.mouth.y, Math.hypot(dx, dz)))
      }
      this.high = t ? this.high + clamp((plane - this.high) * 0.24, -0.06, 0.06) : plane
    }
    const high = this.high
    this.shift = this.advance = this.look = this.arch = this.fold = 0
    switch (move) {
      case 'left':
      case 'right': {
        const side = this.side
        // The planted knee starts the turn. Keep the head up through the
        // crossing, then take the load successively in ribs and crest.
        const plant = smoothstep(0.08, 0.365, t)
        const cut = smoothstep(0.09, 0.448, t)
        const recover = smoothstep(0.36, 0.57, t)
        const take = settle(t - 0.35)
        this.weight = easeArc(onset / 0.24) * (1 - easeArc((t - 0.37) / (duration - 0.37)))
        this.drive = 0.875 * smoothstep(0.145, 0.43, t)
        this.engage = easeArc(onset / 0.278) * (1 - easeArc((t - 0.34) / (duration - 0.34)))
        this.shift = side * (0.89 - 2.7 * plant + 0.55 * recover)
        this.advance = 2.2 * plant - 0.8 * recover
        this.squat = 2.15 + 0.93 * (1 - plant) + 0.68 * take
        this.hips = side * (0.24 - 0.58 * plant + 0.26 * recover)
        this.twist = side * (0.21 - 1.08 * cut + 0.15 * recover)
        this.bank = side * (0.13 - 0.28 * cut + 0.065 * take)
        this.lean = 0.055 - (0.47 - 0.25 * high) * cut - 0.08 * take
        this.neck = -0.42 * cut - 0.09 * settle(t - 0.41)
        this.look = side * (0.08 - 0.35 * cut)
        this.chin = -0.33 + 0.44 * high - 0.12 * settle(t - 0.45)
        this.gape = 0.24 * cut
        this.spread = 0.22 + 0.18 * cut
        this.guard = 0.23 - 0.55 * cut
        break
      }
      case 'bite': {
        // The legs bring the open mouth down to the ledge. The upper teeth
        // are still descending at tick 30; the lower tusks scissor forward
        // over the next four ticks before the shoulders haul the bite back.
        const drive = smoothstep(0.15, BITE_STRIKE + STEP, t)
        const lunge = smoothstep(0.23, BITE_STRIKE + 2 * STEP, t)
        const clampDown = smoothstep(BITE_STRIKE - 2 * STEP, BITE_STRIKE + 4 * STEP, t)
        const wrench = smoothstep(0.6, 0.8, t)
        this.weight = smoothstep(0, 0.2, onset) * (1 - smoothstep(0.75, duration, t))
        this.advance = -0.8 + 5.7 * drive + 0.7 * clampDown - 3.7 * wrench
        this.squat = 1.3 + (6.6 - 4.2 * high) * drive + 0.56 * clampDown - 1.6 * wrench
        this.hips = -0.19 + 0.38 * wrench
        this.twist = 0.19 - 0.3 * drive + 0.67 * wrench
        this.bank = -0.07 + 0.28 * wrench
        this.lean = 0.12 - (1.58 - 0.89 * high) * drive + 0.29 * wrench
        this.neck = 0.2 - (1.7 - 0.68 * high) * lunge + 0.29 * wrench
        this.look = -0.13 + 0.13 * lunge + 0.71 * wrench
        this.chin = 0.53 - (0.26 - 0.36 * high) * lunge - 0.29 * clampDown + 0.24 * wrench
        this.gape = 0.9 * (1 - clampDown)
        this.spread = 0.27 + 0.42 * drive
        this.guard = 0.28 - 0.46 * drive
        break
      }
      case 'smash': {
        // Knees and shoulders break first. The hooks hang high for a
        // moment longer than the elbows before driving through the deck.
        const legs = smoothstep(0.35, HAMMER_STRIKE, t)
        const drop = smoothstep(0.37, HAMMER_STRIKE, t)
        const press = settle(t - HAMMER_STRIKE)
        const fold = settle(t - HAMMER_STRIKE - 0.055)
        const nod = settle(t - HAMMER_STRIKE - 0.11)
        this.weight = smoothstep(0, 0.33, onset) * (1 - smoothstep(0.945, duration, t))
        this.advance = -1.6 + 4.9 * legs + 0.65 * press
        this.squat = 0.62 + 2.9 * (1 - smoothstep(0.115, 0.335, t)) + 8.3 * legs + 1.35 * press
        this.hips = 0.15 * (1 - legs)
        this.twist = 0.27 * (1 - drop) - 0.17 * fold
        this.bank = 0.13 - 0.19 * drop - 0.1 * fold
        this.lean = 0.13 - 1.34 * drop - 0.075 * fold
        this.neck = 0.05 - 1.02 * drop - 0.06 * nod
        this.chin = 0.58 - 1.09 * drop - 0.12 * nod
        this.gape = 0.59 - 0.51 * drop
        this.spread = this.guard = 0
        break
      }
      case 'tail': {
        // Sit on the outside leg before the chest winds across it. Catch
        // the turn on the other knee while the paddle is still travelling.
        const plant = smoothstep(0, 0.25, onset) * (1 - smoothstep(0.3, 0.59, t))
        const pivot = 1 - 2 * smoothstep(0.33, 0.92, t)
        const whip = 1 - 2 * smoothstep(0.43, 1.04, t)
        this.weight = smoothstep(0.04, 0.41, onset) * (1 - smoothstep(1.1, duration, t))
        this.shift = 1.55 * pivot + 0.8 * plant
        this.squat = 2.4 + 1.15 * plant + 0.72 * settle(t - 0.9)
        this.hips = 0.73 * pivot
        this.twist = -0.78 * whip
        this.bank = 0.22 * whip
        this.lean = -0.43
        this.neck = -0.28
        this.look = -1.07 * (1 - 2 * smoothstep(0.5, 1.11, t))
        this.chin = -0.25
        this.gape = 0.16
        this.spread = 0.54
        this.guard = 0.28
        break
      }
      case 'stomp': {
        const lift = smoothstep(0, 0.46, t) * (1 - smoothstep(0.59, 0.91, t))
        const press = smoothstep(0.58, 0.91, t)
        this.weight = smoothstep(0, 0.31, onset) * (1 - smoothstep(0.94, duration, t))
        this.shift = -2.4 * lift + 1.45 * press
        this.advance = 1.75 * press
        this.squat = 0.85 + 2.1 * press
        this.hips = -0.36 * lift
        this.twist = 0.54 * lift - 0.31 * press
        this.bank = 0.21 * lift - 0.22 * press
        this.lean = 0.14 * lift - 0.52 * press
        this.neck = -0.49
        this.look = 0.34
        this.chin = -0.52
        this.gape = 0.26 * lift
        this.spread = 0.26 + 0.29 * lift
        this.guard = 0.46 * lift - 0.15 * press
        break
      }
      case 'roar': {
        // Voice breaks on the original forward mouth position. Carry the
        // exhalation up past it: turn the horns off the shoulder sails,
        // then straighten the upper neck and throw the muzzle skyward.
        const open = smoothstep(0.15, 0.4, t)
        const turn = smoothstep(0.4, 0.81, t)
        const toss = smoothstep(0.44, 0.73, t)
        const fold = smoothstep(1.06, 1.51, t)
        const pulse = open * (1 - fold) * Math.sin(26 * t)
        this.weight = smoothstep(0, 0.19, onset) * (1 - smoothstep(1.22, duration, t))
        this.squat = 2.7 - 2.48 * open + 1.65 * fold
        this.hips = 0.15
        this.twist = 0.19 + 0.09 * Math.sin(5 * t)
        this.bank = -0.08 - 0.07 * turn
        this.lean = -0.38 + 0.44 * open + 0.018 * pulse - 0.24 * fold
        this.neck = -0.59 + 0.7 * open - 0.35 * fold
        this.arch = 0.4 * turn * (1 - fold)
        this.look = 0.13 + 0.81 * turn - 0.46 * fold
        this.chin = -0.36 + 1.1 * open + 0.44 * toss + 0.043 * pulse - 0.98 * fold
        // The last lift is in the nape, not another stretch of the hinge.
        this.gape = 0.1 + 0.58 * open - 0.06 * toss + 0.024 * pulse - 0.48 * fold
        this.fold = smoothstep(0.9, 1.27, t) - smoothstep(1.13, 1.5, t)
        this.spread = 0.15 + 0.63 * open - 0.47 * fold
        this.guard = 0.62 - 0.99 * open - 0.17 * turn + 0.48 * fold
        break
      }
    }
    return this
  }
}

const REST = new Gesture()

// Splay the elbow, then bring the wrist and point back into the shoulder
// plane. Project each real bind link into that plane once; the three lateral
// offsets sum to zero, so the final pitch solve reaches the actual hook tip.
class HammerLink {
  readonly roll: number
  readonly pitch: number
  readonly length: number

  constructor(a: V3, b: V3, across: number) {
    const x = b.x - a.x,
      y = a.y - b.y,
      z = b.z - a.z
    const down = Math.sqrt(x * x + y * y - across * across)
    this.roll = Math.atan2(across, down) - Math.atan2(x, y)
    this.pitch = Math.atan2(z, down)
    this.length = Math.hypot(down, z)
  }
}

class Hammer {
  private readonly upper: HammerLink
  private readonly lower: HammerLink
  private readonly hook: HammerLink
  private readonly at = v3()
  private readonly reach: number
  private readonly elbow: number
  private readonly fold = 0.46
  private outer = false
  yaw = 0
  shoulderPitch = 0
  elbowPitch = 0
  wristPitch = 0

  constructor(
    pose: Pose,
    bone: B,
    private readonly side: number,
    tip: V3,
  ) {
    const rest = pose.rest
    this.upper = new HammerLink(rest[bone], rest[bone + 1], 5 * side)
    this.lower = new HammerLink(rest[bone + 1], rest[bone + 2], -2 * side)
    this.hook = new HammerLink(rest[bone + 2], tip, -3 * side)
    // Keep a bend in the elbow and solve shoulder-to-wrist and wrist-to-tip
    // as two links. Additional compression folds the wrist over the strike.
    const along = this.upper.length + this.lower.length * Math.cos(this.fold)
    const lift = this.lower.length * Math.sin(this.fold)
    this.reach = Math.hypot(along, lift)
    this.elbow = Math.atan2(lift, along)
  }

  aim(w: World, shoulder: V3, heading: number, age: number): void {
    const { at, side } = this
    const root = w.player.position
    const trailing = side > 0
    const start = trailing ? 24 * STEP : 21 * STEP
    if (age === 0) this.outer = false
    if (!this.outer && age <= HAMMER_STRIKE) {
      const forward = 26 + 1.5 * side
      const c = Math.cos(heading),
        s = Math.sin(heading)
      at.x = root.x + forward * s + side * 8 * c
      at.z = root.z - forward * c + side * 8 * s
      // The longer throw opens a hook-length past its low pin before
      // curling under. At release commit to an intervening roof instead
      // of dragging a loaded hook through the deck on the way back.
      if (trailing && age === start) {
        const x = at.x + s * this.hook.length
        const z = at.z - c * this.hook.length
        const arc = w.structures.bearingHeight(x, z, root.y + this.reach + this.hook.length)
        if (arc > root.y + this.reach && arc > at.y + 0.5 * this.hook.length) {
          this.outer = true
          at.x = x
          at.z = z
        }
      }
    }
    // Pin the two independent patches through the knee buckle. A sheared
    // roof can take the hook down with it, but not teleport it to the road.
    const cap = age <= HAMMER_STRIKE ? root.y + 48 : at.y + 0.6
    const top = surface(w, at.x, at.z, cap)
    if (age === 0) at.y = top
    else {
      const travel = (age <= HAMMER_STRIKE ? 120 : 12) * STEP
      at.y += clamp(top - at.y, -travel, travel)
    }
    // Move a single target through the shoulder plane, not three pitch
    // tracks towards the floor. The elbow stays bent through the crest;
    // the hook still has closing speed when it seats. Clear ground gives
    // the trailing hand three extra ticks to finish the inward curl.
    const strike = HAMMER_STRIKE + (trailing && !this.outer ? 3 * STEP : 0)
    const swing = clamp((age - start) / (strike - start), 0, 1)
    const drop = swing * swing * (2 - swing + 0.34 * swing * (1 - swing))
    const dx = at.x - shoulder.x,
      dz = shoulder.z - at.z
    const down = lerp(-17, shoulder.y - at.y, drop)
    const forward = lerp(26, Math.hypot(dx, dz), smoothstep(0.2, 1, swing))
    this.yaw = heading + angleDelta(heading, Math.atan2(dx, dz)) * smoothstep(0.15, 1, swing)
    const a = this.reach,
      b = this.hook.length
    const span = clamp(Math.hypot(forward, down), Math.abs(a - b) + 0.01, a + b)
    const along = (span * span + a * a - b * b) / (2 * span)
    const height = Math.sqrt(Math.max(0, a * a - along * along))
    const angle = Math.atan2(forward, down)
    const arm = angle + Math.atan2(height, along) - this.elbow
    this.shoulderPitch = arm + this.upper.pitch
    this.elbowPitch = arm + this.fold + this.lower.pitch
    this.wristPitch = angle - Math.atan2(height, span - along) + this.hook.pitch
  }

  place(pose: Pose, bone: B, stroke: Stroke): void {
    // Take the weight low, then open the elbow and finally lift the
    // hook outside the horns. Close the fan before either sweep starts.
    const t = stroke.age
    const trailing = this.side > 0
    const onset = t + STEP - (trailing ? 0.05 : 0)
    const hoist = easeArc((onset - 0.015) / 0.345)
    const raise = easeArc((onset - 0.045) / 0.345)
    const turn = easeArc((onset - 0.09) / 0.345)
    const fan = smoothstep(0, 0.28, onset) * (1 - smoothstep(0.35, 0.73, onset))
    const shoulder = lerp(-0.32, this.shoulderPitch, hoist)
    const elbow = lerp(0.19, this.elbowPitch, raise)
    const hook = lerp(-0.31, this.wristPitch, turn)

    // Leave the two-link solution alone through seating. The leading
    // elbow then twists free while the other wrist still bears the load.
    const release = t - (trailing ? 0.16 : 0)
    const pull = smoothstep(0.88, 1.09, release)
    const peel = pull - smoothstep(0.975, 1.2, release)
    const weight =
      smoothstep(0, 0.19, onset) * (1 - smoothstep(trailing ? 1.12 : 1, stroke.duration, t))
    const yaw = this.yaw + this.side * 0.32 * pull
    const flare = this.side * fan
    pose.follow(
      bone,
      yaw + (trailing ? 0.49 : 0.13) * flare,
      shoulder - 0.15 * pull,
      this.upper.roll + (trailing ? 0.49 : 0.22) * flare + this.side * 0.24 * pull,
      weight,
    )
    pose.follow(
      bone + 1,
      yaw + (trailing ? 0.53 : 0.16) * flare,
      elbow + 0.42 * pull + 0.24 * peel,
      this.lower.roll + (trailing ? 0.56 : 0.37) * flare,
      weight,
    )
    const wind = 0.29 * flare - this.side * 0.43 * peel
    if (wind) pose.pronate(bone, wind)
    pose.follow(
      bone + 2,
      yaw + (trailing ? 0.59 : 0.26) * flare,
      hook - 0.4 * pull + 0.28 * peel,
      this.hook.roll + (trailing ? 0.51 : 0.28) * flare + this.side * 0.38 * peel,
      weight,
    )
  }
}

export class Vesper implements Animal {
  readonly pose: Pose
  headYaw: number
  grounded = true
  readonly supports: readonly Foot[]
  private readonly left: Foot
  private readonly right: Foot
  private readonly traction: Traction
  private readonly stance = new BearingPair()
  private readonly leftHammer: Hammer
  private readonly rightHammer: Hammer
  private readonly goal = v3()
  private readonly gesture = new Gesture()
  private readonly muzzleDip: number
  private startFlex = 0
  private lashAge = TAIL_REST
  private readonly tail = new Float64Array(TAIL_LINKS)
  private readonly pendulum = new Float64Array(TAIL_LINKS)
  private swing: Foot | null = null
  private landing: Foot | null = null
  private contactSide = 0
  private nextSide = 1
  private duration = 0
  private phase = 0
  private clearance = 0
  private catchStep = false
  private sink = 0
  private cant = 0
  private stride = 0
  private counterStride = 0
  private carry = 0
  private run = 0
  private lean = 0
  private turn = 0
  private brake = 0
  private compression = 0
  private contactAge = 1
  private ribLoad = 0
  private shoulderRoll = 0
  private crownLoad = 0
  private gaze = 0
  private lift = 0
  private ribPitch = 0
  private inhale = 0
  private brace = 0
  private resistance = 0
  private heave = 0
  private scapula = 0
  private reach = 0
  private shoulders = 0
  private elbows = 0
  private wrists = 0
  private gather = 0
  private balance = 0
  private channeling = false
  private kickAge = 2
  private wound = 0
  private struck = 0
  private woundAge = 0
  private flinch = 0
  private reel = 0
  private load = 0
  private drag = 0

  constructor(rig: Rig, p: PlayerState) {
    this.pose = new Pose(rig)
    this.traction = new Traction(p, this.pose.rest[B.Pelvis].y)
    const hinge = this.pose.rest[B.Jaw]
    this.muzzleDip = Math.atan2(hinge.y - VESPER_MOUTH.y, hinge.z - VESPER_MOUTH.z)
    this.left = new Foot(-1, B.LeftThigh, this.pose, p)
    this.right = new Foot(1, B.RightThigh, this.pose, p)
    this.supports = [this.left, this.right]
    this.leftHammer = new Hammer(this.pose, B.LeftUpperArm, -1, v3(-12.13, 12.94, -8.35))
    this.rightHammer = new Hammer(this.pose, B.RightUpperArm, 1, v3(12.24, 12.86, -8.42))
    this.tail.fill(p.yaw + 0.2)
    this.headYaw = p.yaw
    this.animate(p, 0)
  }

  private get pressure(): number {
    return this.wound * (1 - smoothstep(0.24, 0.8 + 0.22 * this.wound, this.woundAge))
  }

  hit(side: number, strength: number): void {
    if (strength > this.pressure) {
      this.wound = Math.min(1, strength)
      this.struck = side
      this.woundAge = 0
    }
  }

  private land(w: World, foot: Foot, weight: number, stomp: boolean): void {
    this.contactSide = foot.side
    this.compression = stomp ? 1.75 : weight
    this.contactAge = 0
    // Melee owns the planned impact, including the ground impulse.
    if (!stomp) footfall(w, foot.at, foot.side, weight)
  }

  private coast(p: PlayerState, foot: Foot): void {
    anchor(this.goal, p, foot.rest, p.yaw)
    foot.at.x = lerp(foot.at.x + p.velocity.x * STEP, this.goal.x, 0.06)
    foot.at.z = lerp(foot.at.z + p.velocity.z * STEP, this.goal.z, 0.06)
    foot.yaw += 0.06 * angleDelta(foot.yaw, p.yaw)
  }

  private plant(w: World, foot: Foot): void {
    const p = w.player,
      at = foot.at
    const seated = at.y <= foot.support + 0.01
    if (!this.grounded && !seated) {
      // A falling body carries its unweighted feet with it. A lower leg
      // already planted in the cut stays pinned as the mass follows it.
      this.coast(p, foot)
    }
    const floor = foot.bearing(w, at, foot.yaw, at.y + 0.5)
    foot.conform(1)
    // A disappearing pad can be followed independently of the root. If
    // both bearings fail, gravity carries the mass and the loose legs.
    const drop = this.grounded || seated ? STEP_DOWN : 1.25
    const target = Math.max(floor, p.position.y - drop)
    const travel = clamp(target - at.y, -18 * STEP, 10 * STEP)
    at.y += travel
    // If the deck went away, the later descent replaces the swing's
    // closing speed. Wait for support before rolling the toes down.
    if (this.landing === foot && travel < 0) foot.touch(-travel / STEP)
    foot.support = Math.min(floor, at.y)
    if (foot.flex > 0 && this.landing !== foot) foot.load()
    else if (foot.flex <= 0 && foot !== this.swing)
      foot.push(p, this.grounded ? Math.max(0, this.lean) * (1 - this.brake) : 0)
  }

  private support(w: World, stomp: boolean): void {
    const p = w.player
    const stance = this.left.support > this.right.support ? this.left : this.right
    const gap = stance.support - p.position.y
    let fallSpeed = Math.max(0, -p.velocity.y)
    if (p.launched) {
      if (stance.support === -Infinity) {
        this.grounded = false
        return
      }
      p.position.y = stance.support
    } else if (gap < -0.45 || (gap < 0 && p.velocity.y < 0)) {
      // One ballistic trajectory for the mass, not a new impact each time
      // an individual foot settles into rubble or its own footprint.
      p.velocity.y -= GRAVITY * STEP
      p.position.y += p.velocity.y * STEP
      if (p.position.y > stance.support) {
        this.grounded = false
        return
      }
      fallSpeed = -p.velocity.y
      p.position.y = stance.support
    } else {
      // A change of supporting leg can present an entire stair in one tick.
      // Extend under load; the new knee takes the difference in the meantime.
      p.position.y += clamp(gap * 0.2, -4 * STEP, 6 * STEP)
    }
    this.grounded = true
    p.velocity.y = 0
    // A deck can disappear between aim and heel strike. Keep the step
    // pending until a real bearing takes it, not just the end of the arc.
    const contact = p.launched || fallSpeed > 4 ? stance : this.landing
    if (p.launched) {
      p.launched = false
      this.nextSide = -stance.side
    }
    if (
      contact &&
      contact.at.y <= contact.support + 0.01 &&
      contact.support >= p.position.y - STEP_DOWN
    ) {
      const weight = 0.48 + this.carry * 0.54 + this.run * 0.4 + fallSpeed * 0.095
      this.land(w, contact, Math.min(1.85, weight), stomp && contact === this.right)
      this.landing = null
    }
  }

  private beginStride(p: PlayerState, speed: number, turning: number, stopRate: number): void {
    let foot = this.nextSide > 0 ? this.right : this.left
    const setting = stopRate > 0 && p.charge > 0
    const stopping = setting || (stopRate > 0 && speed / stopRate < 1.05)
    // Leave time to load the heel before the end of the wind-up.
    const plantTime = charge * (1 - p.charge) - 0.05
    if (speed < 1 || stopping) {
      // Keep the loaded heel where it landed. Pick the trailing foot for
      // the last recovery step against the predicted stop, not today's hip.
      const lead = stopping ? 0.5 * Math.max(0, speed / stopRate - STEP) : 0
      let error = p.charge && turning < 0.2 ? 4.5 : 2
      let selected: Foot | null = null
      for (let side = -1; side <= 1; side += 2) {
        const f = side < 0 ? this.left : this.right
        anchor(this.goal, p, f.rest, p.yaw)
        this.goal.x += p.velocity.x * lead
        this.goal.z += p.velocity.z * lead
        const miss =
          Math.hypot(f.at.x - this.goal.x, f.at.z - this.goal.z) +
          3 * Math.abs(angleDelta(f.yaw, p.yaw))
        if (miss > error) {
          selected = f
          error = miss
        }
      }
      if (!selected) return
      // Too late for a full step? Fire from a split stance, then gather
      // the rear foot after recoil. Never hold a turn or a lost bearing.
      if (
        setting &&
        plantTime < 0.42 &&
        (!this.channeling || this.kickAge < 0.18) &&
        turning < 0.2 &&
        error < 13 &&
        Math.min(this.left.support, this.right.support) >= p.position.y - 1.25
      )
        return
      foot = selected
    }
    // Recover a dangling foot first rather than voluntarily stepping off
    // the only bearing. Once the hip moves past it we must descend.
    const other = foot === this.left ? this.right : this.left
    if (other.support < p.position.y - 1.25 && foot.support >= p.position.y - 0.45) {
      anchor(this.goal, p, foot.rest, p.yaw)
      if (Math.hypot(foot.at.x - this.goal.x, foot.at.z - this.goal.z) < 5.5) {
        if (speed < 1) return
        foot = other
      }
    }
    // A recovery step may pick the same leg again. Finish loading it first.
    if (foot.flex > 0 && this.landing !== foot) return
    if (this.landing === foot) this.landing = null
    const across = Math.abs(p.velocity.x * Math.cos(p.yaw) + p.velocity.z * Math.sin(p.yaw))
    // A cruise step advances the pelvis twelve metres. Side-steps and tight
    // pivots shorten the period before the planted leg runs out of reach.
    const period = lerp(0.68, 1.2, smoothstep(0, cruise, speed))
    this.duration = Math.max(
      0.34,
      Math.min(
        period,
        12 / Math.max(1, speed),
        7.6 / Math.max(1, across),
        0.72 / Math.max(0.1, turning),
      ),
    )
    // Commit to a lift at takeoff. Deceleration should not erase the arch
    // halfway through the step, especially while crouching into the shot.
    if (stopping) this.duration = Math.min(this.duration, 0.82)
    if (setting && plantTime >= 0.42) this.duration = Math.min(this.duration, plantTime)
    this.clearance = 1.9 + 1.95 * this.carry + 1.15 * this.run + 1.4 * this.brake
    if (setting) this.clearance *= Math.min(1, this.duration / 0.68)
    this.catchStep = setting && plantTime >= 0.42
    this.swing = foot
    this.nextSide = -foot.side
    this.startFlex = foot.flex
    copy(foot.at, foot.start)
    foot.startYaw = foot.yaw
    this.phase = 0
  }

  private advanceFeet(
    w: World,
    speed: number,
    turnRate: number,
    stopRate: number,
    stroke: Stroke | null,
  ): void {
    const p = w.player
    if (p.launched) {
      // Release both pins, including a half-finished stride. Let the
      // moving pads meet a deck only on the way down, from above.
      this.swing = this.landing = null
      const from = p.position.y
      p.velocity.y -= GRAVITY * STEP
      const dy = p.velocity.y * STEP
      p.position.y += dy
      for (const foot of this.supports) {
        this.coast(p, foot)
        const at = foot.at
        const floor = foot.bearing(w, at, foot.yaw, Math.min(at.y, from) + 0.01)
        at.y += dy + clamp(from - at.y, -14 * STEP, 14 * STEP)
        foot.flex -= clamp(foot.flex, -1.6 * STEP, 1.6 * STEP)
        foot.conform(1 - smoothstep(0.05, 1.5, at.y - floor))
        if (dy < 0 && at.y <= floor && p.position.y <= floor) foot.support = at.y = floor
        else foot.support = -Infinity
      }
      this.support(w, false)
      return
    }
    const remainingToHeel = stroke?.move === 'stomp' ? HEEL_STRIKE - stroke.age : -1
    const stomp = remainingToHeel > -0.5 * STEP
    if (stomp) {
      if (this.swing === this.left) {
        // Finish loading the supporting leg before taking the right one
        // off the ground. A right swing instead flows straight into the lift.
        this.duration = Math.min(this.duration, 0.28)
      } else if (!this.swing || stroke?.age === 0) {
        const foot = this.right
        if (this.landing === foot) this.landing = null
        this.swing = foot
        this.nextSide = -1
        this.phase = 0
        this.duration = remainingToHeel
        this.clearance = 11.6
        this.startFlex = foot.flex
        copy(foot.at, foot.start)
        foot.startYaw = foot.yaw
      }
    } else if (!this.swing && this.grounded) {
      // Do not gather a split stance during the load. Still step to catch
      // a moving hip or a hard pivot instead of dragging a weighted sole.
      const planted =
        stroke &&
        speed < 1.5 &&
        Math.abs(turnRate) < 0.35 &&
        stroke.age < stroke.duration - 0.28 &&
        Math.min(this.left.support, this.right.support) >= p.position.y - 1.25
      if (!planted) this.beginStride(p, speed, Math.abs(turnRate), stopRate)
    }
    const stamping = stomp && this.swing === this.right
    const foot = this.swing
    if (foot) {
      // Shorten a stride when accelerating; don't drag the supporting leg
      // beyond reach while waiting for a walk-period swing to finish.
      // Finish the current swing at sprint cadence rather than hanging
      // over the planted leg for a walk period while the jaws open.
      const cadence = stopRate && p.power === 'charging' ? 0.65 : this.duration
      if (!stamping) this.duration = Math.min(this.duration, cadence, 12 / Math.max(1, speed))
      // Resolve strike on the nearest tick. A fractional last frame must
      // not leave the heel resting on the street a tick before the sound.
      const increment = STEP / this.duration
      const t = stamping
        ? remainingToHeel < 0.5 * STEP
          ? 1
          : 1 - remainingToHeel / this.duration
        : this.phase + 1.5 * increment >= 1
          ? 1
          : this.phase + increment
      const remaining = (1 - t) * this.duration
      const heading = p.yaw + clamp(turnRate * (remaining + this.duration * 0.35), -0.58, 0.58)
      anchor(this.goal, p, foot.rest, heading)
      if (stamping) {
        this.goal.x += 4.8 * Math.sin(heading)
        this.goal.z -= 4.8 * Math.cos(heading)
      }
      let lead = remaining + this.duration * 0.5
      if (stopRate && speed) {
        const untilStop = speed / stopRate
        lead = Math.min(lead, untilStop)
        lead *= 1 - (0.5 * lead) / untilStop
        // A short catch before ignition must still get in front of the
        // stopping hip. Otherwise both heels finish behind it, almost
        // abreast. Keep the rear pad pinned; only extend a forward swing.
        if (this.catchStep && !stamping) {
          const ahead = p.velocity.x * Math.sin(heading) - p.velocity.z * Math.cos(heading)
          const load =
            smoothstep(0, cruise, ahead) * (1 - smoothstep(0.15, 0.7, Math.abs(turnRate)))
          const stop = 0.5 * Math.max(0, untilStop - STEP)
          lead += load * clamp(stop + HEEL / speed - lead, 0, 3.8 / speed)
        }
      }
      this.goal.x += p.velocity.x * lead
      this.goal.z += p.velocity.z * lead

      // Track the predicted half-step under the next hip, then commit the
      // last part of the downswing so steering can't skate a landing foot.
      const follow = !this.phase ? 1 : 0.27 * (1 - smoothstep(0.6, 0.8, t))
      const goal = foot.goal
      if (follow) {
        goal.x = lerp(goal.x, this.goal.x, follow)
        goal.z = lerp(goal.z, this.goal.z, follow)
        foot.goalYaw += angleDelta(foot.goalYaw, heading) * follow
        const floor = foot.bearing(w, goal, foot.goalYaw, p.position.y + 4.3)
        goal.y = lerp(goal.y, clamp(floor, p.position.y - STEP_DOWN, p.position.y + 4.3), follow)
      }
      if (t > 0.1) foot.conform(smoothstep(0.48, 0.9, t))
      // Double support through toe-off. Commit horizontal placement before
      // the heel comes down, with downward velocity left at actual impact.
      if (t > 0.1) foot.support = -Infinity
      const eased = smoothstep(0.16, 0.86, t)
      const drop = stamping ? Math.max(0, (t - 0.62) / 0.38) : Math.max(0, (t - 0.52) / 0.48)
      const lift = this.clearance * smoothstep(0.1, 0.46, t) * (1 - drop * drop)
      foot.at.x = lerp(foot.start.x, goal.x, eased)
      foot.at.z = lerp(foot.start.z, goal.z, eased)
      const previousY = foot.at.y
      foot.at.y = lerp(foot.start.y, goal.y, eased) + lift
      foot.yaw = foot.startYaw + angleDelta(foot.startYaw, foot.goalYaw) * eased
      foot.flex =
        lerp(this.startFlex, -0.32, smoothstep(0, 0.18, t)) * (1 - smoothstep(0.25, 0.57, t)) +
        0.27 * smoothstep(0.49, 0.77, t) -
        0.12 * smoothstep(0.82, 1, t)
      if (stamping) {
        foot.flex =
          lerp(this.startFlex, foot.flex, smoothstep(0, 0.22, t)) * (1 - smoothstep(0.79, 1, t))
      }
      this.phase = t
      if (t === 1) {
        foot.touch((previousY - foot.at.y) / STEP)
        this.swing = null
        this.landing = foot
      }
    }
    if (this.swing !== this.left || this.phase <= 0.1) this.plant(w, this.left)
    if (this.swing !== this.right || this.phase <= 0.1) this.plant(w, this.right)
    this.support(w, stamping)
  }

  step(
    w: World,
    turnRate: number,
    oldSpeed: number,
    stopRate: number,
    stroke: Stroke | null,
  ): void {
    const p = w.player,
      v = p.velocity
    const speed = Math.hypot(v.x, v.z)
    this.contactAge += STEP
    this.carry = lerp(this.carry, smoothstep(0, 0.9 * cruise, speed), 0.1)
    this.run = lerp(this.run, smoothstep(cruise, sprint, speed), 0.09)
    this.turn = lerp(this.turn, turnRate, 0.12)
    this.lean = lerp(this.lean, (v.x * Math.sin(p.yaw) - v.z * Math.cos(p.yaw)) / sprint, 0.08)
    const acceleration = (speed - oldSpeed) / (cruise * STEP)
    this.brake = lerp(this.brake, clamp(-1.5 * acceleration, 0, 1), 0.045)
    this.advanceFeet(w, speed, turnRate, stopRate, stroke)
    this.traction.step(p, this.grounded)
    this.stance.step(
      this.traction,
      this.left.at,
      this.right.at,
      this.grounded ? this.left.bearingWeight : 0,
      this.grounded ? this.right.bearingWeight : 0,
    )
    // Roll the low hip down as the heel searches; keep the centre of
    // mass towards the high knee, then unwind over the next step.
    const split = this.grounded
      ? Math.min(p.position.y, this.right.at.y) - Math.min(p.position.y, this.left.at.y)
      : 0
    this.cant = lerp(this.cant, clamp(split / 8, -1, 1), 0.14)
    const dx = this.right.at.x - this.left.at.x,
      dz = this.right.at.z - this.left.at.z
    const separation = dx * Math.sin(p.yaw) - dz * Math.cos(p.yaw)
    this.stride = lerp(this.stride, clamp(separation / 12, -1, 1), 0.17)
    this.counterStride = lerp(this.counterStride, this.stride, 0.14)
    // Free orbit is not a muscle target. Let the shot unwind on release
    // without tracking any subsequent camera motion.
    const aiming = p.power === 'charging' || p.power === 'channeling'
    let look = 0,
      elevation = 0
    if (aiming) {
      const aim = w.aim.target
      const x = aim.x - p.mouth.x,
        z = p.mouth.z - aim.z
      look = clamp(angleDelta(p.yaw, Math.atan2(x, z)), -1.05, 1.05)
      elevation = clamp(Math.atan2(aim.y - p.mouth.y, Math.hypot(x, z)), -1.28, 0.57)
    }
    this.gaze += clamp((look - this.gaze) * (aiming ? 0.32 : 0.12), -0.073, 0.073)
    this.lift += clamp((elevation - this.lift) * (aiming ? 0.42 : 0.1), -0.081, 0.081)
    this.ribPitch = lerp(this.ribPitch, this.lift, 0.14)
    const draw = smoothstep(0, 0.35, p.charge) * (1 - smoothstep(0.35, 0.8, p.charge))
    this.inhale = lerp(this.inhale, draw, 0.19)
    this.brace = lerp(this.brace, smoothstep(0.03, 0.72, p.charge), p.charge ? 0.16 : 0.09)
    // Lower the head while the dorsal wave is still travelling. Carry that
    // movement through successively heavier joints rather than switching
    // the whole silhouette on the first live tick.
    this.reach = lerp(this.reach, smoothstep(0.26, 0.81, p.charge), p.charge ? 0.21 : 0.08)
    this.shoulders = lerp(this.shoulders, this.reach, 0.19)
    this.elbows = lerp(this.elbows, this.shoulders, 0.13)
    this.wrists = lerp(this.wrists, this.elbows, 0.1)
    if (p.power === 'channeling' && !this.channeling) this.kickAge = 0
    this.channeling = p.power === 'channeling'
    this.kickAge += STEP
    // The jaw leads. The legs keep taking the load after the short kick
    // has passed down the back, then straighten more slowly on release.
    this.resistance = lerp(this.resistance, this.channeling ? 1 : 0, this.channeling ? 0.09 : 0.065)
    // Once the ignition kick has passed, alternate rib compression and
    // refill twice per weight shift. The shoulder blades follow under load
    // and coast out of the last contraction when the channel closes.
    const pulse = this.channeling
      ? smoothstep(0.22, 0.55, this.kickAge) * Math.sin(4.84 * (this.kickAge - 0.22))
      : 0
    this.heave = lerp(this.heave, pulse, 0.18)
    this.scapula = lerp(this.scapula, this.heave, 0.12)
    // Draw over the port leg, then oppose the shot and its traverse.
    // The feet stay pinned; the pelvis moves between them even at zero speed.
    const sway = this.channeling ? 0.48 * Math.sin(2.42 * this.kickAge) : 0
    const counter =
      -0.42 * this.brace - 0.52 * this.inhale + this.shoulders * (0.58 + sway - 0.32 * this.turn)
    this.balance = lerp(this.balance, this.grounded ? counter * (1 - this.carry) : 0, 0.075)
    // The struck arm snaps back only on the initial impulse. Ribs fold
    // under the longer load, then lift before the crown and claw return.
    // Opposing blows can reverse the twist without unbending the knees.
    const pressure = this.pressure
    const twist = this.struck * pressure
    const impulse = twist * (1 - smoothstep(0.08, 0.34, this.woundAge))
    this.woundAge += STEP
    this.flinch = lerp(this.flinch, impulse, 0.34)
    this.reel = lerp(this.reel, twist, 0.12)
    this.load = lerp(this.load, pressure, 0.105)
    this.drag = lerp(this.drag, this.reel, 0.071)
    this.animate(p, w.time, w, stroke)
  }

  private animate(p: PlayerState, time: number, world?: World, stroke: Stroke | null = null): void {
    const pose = this.pose
    const g = stroke && world ? this.gesture.sample(stroke, p, world.aim) : REST
    const weight = g.weight
    // The planted pivot starts and finishes before the opposing shoulders.
    const hipWeight =
      stroke?.move === 'tail'
        ? smoothstep(0, 0.29, stroke.age + STEP) * (1 - smoothstep(0.96, 1.4, stroke.age))
        : weight
    const breath = p.breath ?? 0
    const force = this.traction
    const transfer = this.stance.load + this.balance
    const brace = this.brace,
      reach = this.reach
    // The long forward stride hinges at the hips before the thorax
    // pitches. Backpedalling and strafing don't carry that momentum.
    const hinge = smoothstep(0.3, 0.95, this.lean) * (1 - 0.86 * brace)
    const surge = smoothstep(0.05, 0.9, this.lean) * (1 - brace) * (1 - weight)
    const give = (1 - weight) * (1 - 0.6 * brace)
    const jolt = this.flinch * give
    const reel = this.reel * give
    const load = this.load * give
    const stagger = this.drag * give
    const lag = stagger * (1 - 0.75 * brace)
    // The hips check first. The breastplate keeps moving over the toes
    // until the slower braking load takes up the forward momentum.
    const drive = clamp(1.85 * force.lean, -1, 1)
    const check = Math.max(0, -1.25 * force.ahead) * (1 - brace)
    const arrest = this.brake * (1 - brace)
    // Follow the actual bearing impulse, not a walk clock. The old shoulder
    // can still be rising when a short pivot loads the opposite knee.
    const knee = this.compression * settle(this.contactAge * 0.84)
    this.ribLoad = lerp(this.ribLoad, knee, 0.14)
    this.shoulderRoll = lerp(this.shoulderRoll, this.contactSide * knee, 0.14)
    this.crownLoad = lerp(this.crownLoad, this.ribLoad, 0.12)
    const rolling = this.carry * (1 - brace)
    const shock = this.ribLoad * (1 - 0.6 * brace)
    const press = this.resistance * (1 - weight)
    const heave = press * this.heave
    const blade = press * this.scapula
    const seated = (1 - this.carry) * (1 - hipWeight)
    const thrust = settle(this.kickAge)
    const kick = thrust + (this.channeling ? 0.09 * Math.sin(22 * this.kickAge) : 0)
    const recoil = settle(this.kickAge - 0.115)
    const pelvis = pose.pivots[B.Pelvis]
    // A three-quarter stance: the port hip and trailing paddle balance
    // the shoulders looking right, without turning the locomotion vector.
    const quarter = 0.2 - 0.1 * this.carry + 0.06 * brace
    const hips =
      lerp(p.yaw + quarter - this.stride * 0.19, p.yaw + g.hips, hipWeight) +
      0.18 * stagger -
      0.08 * jolt
    const shift =
      transfer * (1.38 + 0.95 * this.carry + 0.34 * surge) -
      0.65 * (1 - this.carry) +
      1.26 * force.bank * give +
      0.52 * this.cant +
      hipWeight * g.shift -
      2.3 * reel -
      0.95 * stagger
    const forward =
      hipWeight * g.advance +
      give * (1.22 * force.ahead - 0.48 * force.lean) -
      0.95 * load -
      0.9 * seated -
      0.85 * press +
      (1 - hipWeight) * (0.32 * thrust - 0.86 * recoil)
    const squat =
      0.42 +
      0.76 * this.carry +
      0.47 * this.run +
      0.4 * hinge +
      (0.77 + 0.24 * hinge + 0.46 * surge) * knee +
      rolling * (1.05 * knee + 0.48 * this.ribLoad) +
      4.9 * load +
      0.48 * seated +
      1.45 * brace +
      1.35 * press +
      0.92 * reach +
      0.74 * recoil +
      0.66 * check +
      0.68 * this.brake
    set(
      pelvis,
      p.position.x + shift * Math.cos(p.yaw) + forward * Math.sin(p.yaw),
      p.position.y +
        pose.rest[B.Pelvis].y -
        lerp(squat, g.squat + 0.72 * knee, hipWeight) -
        pose.kneeYield +
        0.13 * breath,
      p.position.z + shift * Math.sin(p.yaw) - forward * Math.cos(p.yaw),
    )
    const pitch = lerp(
      -0.045 * this.lean -
        0.08 * hinge -
        0.055 * reach -
        0.12 * press -
        0.025 * seated +
        0.05 * check,
      0.23 * g.lean,
      hipWeight,
    )
    const hipRoll =
      transfer * 0.056 -
      this.contactSide * knee * 0.052 +
      0.42 * hipWeight * g.bank +
      0.12 * stagger +
      0.17 * this.cant +
      0.18 * this.stance.grade -
      0.058 * force.across * give
    pose.absolute(B.Pelvis, hips, pitch, hipRoll)
    // Don't solve an overextended leg by sliding its planted foot. Lower the
    // common pelvis and let it unload gradually when the bearing changes.
    const { left, right } = this
    const bend = Math.abs(this.cant)
    const needed =
      Math.max(left.compression(p.position.y), right.compression(p.position.y)) +
      bend * (0.42 + 1.18 * press)
    this.sink = Math.max(this.sink - 6 * STEP, clamp(needed, 0, 5 + 6 * bend))
    if (this.sink) {
      pelvis.y -= this.sink
      pose.absolute(B.Pelvis, hips, pitch, hipRoll)
    }
    // Flex the loaded knee over the leading foot while the trailing one
    // opens away from the hook. Neither ankle moves off its bearing.
    const spread = 0.12 * seated + 0.24 * press + 0.08 * heave
    const braceTurn = -0.26 * press * this.stride
    left.place(hips - spread + braceTurn)
    // Open the raised knee around the belly without rotating the pinned sole.
    const turnout =
      stroke?.move === 'stomp' && this.swing === right
        ? 0.48 * smoothstep(0.1, 0.46, this.phase) * (1 - smoothstep(0.61, 0.96, this.phase))
        : 0
    right.place(hips + spread + braceTurn + turnout)

    // Load the leading leg, counter-rotate the shoulders, then uncoil from
    // lumbar to nape. All reach comes from hinges, including the shot kick.
    const sway =
      -0.136 -
      this.turn * 0.026 -
      0.19 * force.bank * (1 - 0.75 * brace) +
      transfer * 0.065 +
      0.028 * breath * seated +
      0.09 * this.inhale -
      0.105 * reach -
      this.shoulderRoll * (0.06 + 0.045 * rolling) * (1 - 0.6 * brace)
    const bank = lerp(sway, g.bank, weight)
    // The struck shoulder buckles first. Then the ribs turn away from
    // the impact, carrying the head through a later downward follow-through.
    const roll = bank - 0.36 * jolt + 0.42 * reel + (0.052 * thrust - 0.086 * recoil) * (1 - weight)
    const gaitLean =
      -0.075 -
      0.2 * this.lean -
      0.17 * hinge -
      0.12 * Math.max(0, drive) * (1 - 0.8 * this.run) -
      0.09 * check +
      0.15 * arrest -
      0.09 * shock +
      rolling * (0.08 * knee - 0.17 * shock) -
      surge * (0.17 + 0.09 * Math.max(0, drive) + 0.07 * shock) +
      0.145 * brace +
      0.09 * this.inhale +
      0.22 * this.ribPitch -
      0.46 * this.shoulders -
      0.11 * press -
      0.025 * thrust +
      0.103 * recoil
    const lean =
      lerp(gaitLean, g.lean, weight) + 0.27 * Math.abs(jolt) - 0.22 * load - 0.42 * Math.abs(lag)
    const spine = p.yaw + quarter + 0.18 * this.gaze + this.stride * 0.05
    const heading = p.yaw
    pose.absolute(
      B.Spine,
      lerp(spine, heading + 0.52 * g.twist + 0.32 * g.hips, weight) + 0.33 * reel,
      lean * 0.73 - 0.06 * hinge - 0.17 * heave,
      bank * 0.69 + 0.14 * reel,
    )
    const chest =
      p.yaw +
      quarter +
      0.097 +
      this.counterStride * (0.235 - 0.11 * brace) +
      0.35 * this.gaze -
      0.11 * this.inhale +
      0.085 * reach +
      0.075 * recoil
    pose.absolute(
      B.Chest,
      lerp(chest, heading + g.twist, weight) + 0.35 * jolt + 0.52 * reel + 0.085 * blade,
      lean + 0.025 * breath + 0.14 * Math.abs(jolt) - 0.14 * load - 0.085 * heave,
      roll + 0.062 * blade,
    )
    // Let the throat resist the initial dip and then follow the ribs.
    // Keep this out of the firing brace and committed strike planes.
    const nod = rolling * (0.09 * knee - 0.24 * this.crownLoad)
    const neck =
      this.lift +
      (1 - 0.85 * reach) * (nod - 0.021 * breath + 0.2 * Math.abs(jolt) - 0.63 * Math.abs(lag))
    // Counter-flex the two short throat links against the longer spinal
    // links. Keep the pressure cycle out of the head's absolute aim.
    pose.absolute(
      B.Neck,
      lerp(
        p.yaw + 0.18 + 0.56 * this.gaze + 0.39 * reach + 0.24 * reel - 0.24 * lag,
        heading + 0.5 * (g.twist + g.look),
        weight,
      ),
      lerp(
        0.46 * neck +
          0.32 * lean -
          0.12 * hinge +
          0.16 * brace +
          0.16 * this.inhale -
          0.47 * reach -
          0.09 * thrust +
          0.11 * press +
          0.19 * heave,
        g.neck,
        weight,
      ),
      bank - 0.09 + 0.19 * reach - 0.33 * reel,
    )
    pose.absolute(
      B.Nape,
      lerp(p.yaw + 0.095 + 0.82 * this.gaze + 0.48 * reach, heading + g.look, weight) -
        0.25 * reel -
        0.5 * lag,
      lerp(
        0.73 * neck -
          0.09 * hinge +
          0.15 * brace +
          0.18 * this.inhale -
          0.41 * reach -
          0.07 * thrust +
          0.065 * recoil +
          0.17 * press +
          0.16 * heave,
        g.neck + g.arch,
        weight,
      ),
      bank - 0.05 + 0.43 * reach - 0.32 * lag,
    )
    // The live axis is the downward-sloping line from hinge to lip, not
    // bind -Z. Counter the crown cant as the jaw comes onto that line.
    this.headYaw = lerp(
      p.yaw + this.gaze + 0.15 - 0.26 * reach + 0.16 * (jolt - reel) - 0.84 * lag,
      heading + g.look,
      weight,
    )
    pose.absolute(
      B.Head,
      this.headYaw,
      lerp(
        neck + 0.18 * this.inhale + this.muzzleDip * reach + 0.025 * kick - 0.018 * recoil,
        g.chin,
        weight,
      ),
      0.24 * bank + 0.17 * brace + 0.11 * reach - 0.31 * lag,
    )
    pose.local(
      B.Jaw,
      0,
      lerp(
        -0.03 - 0.02 * breath - 0.22 * brace - 0.46 * reach - 0.04 * kick - 0.54 * load,
        -g.gape,
        weight,
      ),
    )
    pose.point(B.Head, VESPER_MOUTH, p.mouth)
    const draw = 0.12 * reach + 0.14 * thrust + 0.11 * recoil - 0.16 * press
    // Catch the returning hook in front of the ribs. A chained attack
    // inherits this guard instead of passing through a running backswing.
    this.gather = g.side && g.drive > 0.52 ? 1 : Math.max(0, this.gather - STEP * 2.8)
    this.arm(B.LeftUpperArm, -1, breath, shock, draw, g, heading)
    this.arm(B.RightUpperArm, 1, breath, shock, draw, g, heading)
    if (world && stroke?.move === 'smash') {
      this.leftHammer.aim(world, pose.pivots[B.LeftUpperArm], heading, stroke.age)
      this.rightHammer.aim(world, pose.pivots[B.RightUpperArm], heading, stroke.age)
      this.leftHammer.place(pose, B.LeftUpperArm, stroke)
      this.rightHammer.place(pose, B.RightUpperArm, stroke)
    }
    this.trail(p, time, world, stroke)
  }

  private arm(
    bone: B,
    side: number,
    breath: number,
    shock: number,
    draw: number,
    g: Gesture,
    heading: number,
  ): void {
    const swing =
      -side *
      ((this.counterStride + 0.23 * this.traction.bank) * (1 - 0.57 * this.brace) +
        0.52 * this.balance)
    const recoil = Math.max(0, side * this.flinch)
    const fold = Math.max(0, side * this.reel)
    const lag = Math.max(0, side * this.drag)
    const free = Math.max(0, -side * this.drag)
    const tuck = this.run * (1 - 0.68 * this.brace)
    const arc = 0.28 + 0.07 * side
    // Draw the elbows back as the neck extends. Keep the hooks clear
    // of the loaded knee; the wrist catches up after the forearm.
    const press = this.resistance * (1 - g.weight)
    const blade = press * this.scapula
    const retract = side < 0 ? 0.14 * press + 0.17 * blade : -0.085 * blade
    const sweep = this.shoulders * arc + draw + (0.12 + 0.1 * side) * this.inhale + retract
    const elbow = this.elbows * arc + 0.22 * settle(this.kickAge - 0.17) + 0.25 * blade
    const wrist = 0.12 * this.wrists - 0.19 * settle(this.kickAge - 0.27) - 0.12 * blade
    const clearance = side > 0 ? 0.085 + 0.15 * this.carry + 0.13 * this.reach : 0
    const guard = g.side ? 0 : g.weight
    // Finish the free chain before blending absolute strike targets.
    // Otherwise each child inherits its parent's partial turn and then
    // takes another full share of the lift, compounding tip velocity.
    this.pose.local(
      bone,
      side * (-0.08 - 0.11 * tuck + 0.08 * this.brace),
      0.39 * swing -
        0.41 * tuck -
        0.47 * recoil -
        0.27 * fold +
        0.4 * lag +
        0.76 * free +
        shock * 0.063 -
        sweep +
        guard * (g.guard - side * 0.26 * g.fold),
      side *
        (0.054 +
          (0.028 + 0.012 * side) * breath +
          (0.1 - 0.06 * side) * this.inhale +
          0.095 * this.brake +
          0.23 * this.brace +
          0.27 * draw +
          0.25 * recoil +
          0.15 * fold +
          0.12 * free +
          clearance +
          0.65 * retract +
          guard * (g.spread + side * 0.22 * g.fold)),
    )
    this.pose.local(
      bone + 1,
      -side * (0.15 * tuck + 0.13 * this.brace),
      0.11 +
        0.61 * tuck +
        0.11 * swing +
        0.28 * this.brace +
        0.57 * elbow -
        0.55 * lag +
        0.38 * free,
      0.4 * clearance,
    )
    this.pose.local(
      bone + 2,
      -side * (0.085 + 0.13 * tuck + 0.13 * this.brace),
      -0.09 - 0.25 * tuck - 0.16 * swing + 0.036 * breath + wrist + 0.61 * lag - 0.5 * free,
    )
    const pose = this.pose
    const engage = g.side ? g.engage : 0
    if (this.gather && engage < 1) {
      pose.follow(bone, heading + side * 0.16, 0.12, side * 0.26, this.gather)
      pose.follow(bone + 1, heading - side * 0.08, 0.44, side * 0.05, this.gather)
      pose.follow(bone + 2, heading - side * 0.15, 0.24, side * 0.12, this.gather)
    }
    if (!engage) return
    if (g.side !== side) {
      pose.follow(bone, heading + side * 0.3, g.guard * 0.65 - 0.14, side * g.spread, engage)
      pose.follow(bone + 1, heading + side * 0.24, 0.18 + g.guard * 0.7, side * 0.1, engage)
      pose.follow(bone + 2, heading + side * 0.15, g.guard * 0.7, side * 0.2, engage)
      return
    }
    const cut = g.drive
    pose.follow(
      bone,
      heading + side * (0.44 - 1.15 * cut),
      0.99 + 0.69 * g.high - 0.18 * cut,
      side * (0.49 - 0.455 * cut),
      engage,
    )
    pose.follow(
      bone + 1,
      heading + side * (0.52 - 1.49 * cut),
      0.6 + 0.64 * g.high - 0.21 * cut,
      side * (0.17 - 0.29 * cut),
      engage,
    )
    pose.follow(
      bone + 2,
      heading + side * (0.65 - 1.76 * cut),
      1.24 + 0.77 * g.high - 0.41 * cut,
      side * (0.25 - 0.32 * cut),
      engage,
    )
  }

  private trail(
    p: PlayerState,
    time: number,
    world: World | undefined,
    stroke: Stroke | null,
  ): void {
    let parent = p.yaw + 0.2 - 0.1 * this.carry
    // The stroke ends with the hands free, not the paddle back at rest.
    // Continue relaxing the solved links even if another move has begun.
    if (stroke?.move === 'tail') this.lashAge = stroke.age
    // A victory can interrupt the wind-up. Never perform the cut after
    // melee has relinquished the chain; only a spent stroke trails on.
    else if (this.lashAge < 1.1) this.lashAge = TAIL_REST
    else if (this.lashAge < TAIL_REST) this.lashAge += STEP
    // Transport the actual alternating load down the links independently
    // of heading lag, so a straight run still sends a wave into the paddle.
    let swing =
      0.36 * this.stance.load - 0.25 * this.stride + 0.22 * this.balance + 0.18 * this.traction.bank
    for (let i = 0; i < TAIL_LINKS; ++i) {
      const u = i / (TAIL_LINKS - 1)
      const lag = angleDelta(parent, this.tail[i])
      const heading = parent + clamp(lag * (0.69 + 0.14 * u), -0.145, 0.145)
      this.tail[i] = parent = heading
      const bone = B.Tail0 + i
      swing = this.pendulum[i] = lerp(this.pendulum[i], swing, 0.24 - 0.08 * u)
      const swell = Math.sin(1.82 * time - 4.7 * u)
      // Let the shaft trail before the crescent hooks to port. The impulse
      // travels outwards; the paddle is still banking as the arms settle.
      // Bank the thick proximal links to port, tapering the bias away
      // before the paddle so the braking fan can still unfold.
      const bank = 1 - smoothstep(0.12, 0.6, u)
      const curl = 0.08 + 0.21 * bank + 0.34 * smoothstep(0, 0.6, u) + 0.55 * smoothstep(0.5, 1, u)
      const fan = this.brake * 0.65 * u * u
      const wave = settle(this.kickAge - 0.12 - 0.65 * u)
      let yaw = heading + curl + fan + swing * (0.72 + u) + (0.16 * swell + 0.14 * wave) * u
      let pitch =
        -0.045 -
        0.1 * this.carry -
        0.05 * this.run -
        0.076 * this.brake * u -
        0.09 * wave +
        0.068 * Math.sin(2.6 * time - 4.6 * u) * u +
        0.066 * settle(this.contactAge - 0.54 * u)
      let roll =
        -0.14 * (1 - u) - 0.09 * bank - 0.29 * swing + u * (0.21 * swell - 0.38 * this.brake)
      let gain = world ? 0.31 - 0.21 * u : 1
      if (this.lashAge < TAIL_REST) {
        // The bend reaches the crescent at tick 36. Recover from the root
        // outward, feathering the edge up clear of the street on the return.
        const t = this.lashAge
        const delay = 0.23 * u
        const whip = lashTurn(t - 0.37 - delay)
        const tip = smoothstep(0.05, 0.6, u)
        const load = smoothstep(0.08 * u, 0.39 + 0.14 * u, t)
        const release = smoothstep(1 + delay, TAIL_REST - 0.7 * (1 - u), t)
        const drive = load * (1 - release)
        yaw = lerp(yaw, p.yaw + (0.82 + 1.04 * tip) * whip - 0.29 * tip, drive)
        const feather = smoothstep(1.1 + delay, 1.54 + delay, t)
        pitch = lerp(pitch, -0.035 + 0.1 * u - 0.16 * feather, drive)
        roll = lerp(roll, (0.75 - 0.15 * whip) * smoothstep(0.64, 1, u), drive)
        gain = lerp(gain, 0.72, load * (1 - smoothstep(0.92 + delay, 1.14 + delay, t)))
      }
      if (world && i >= 5) {
        const pivot = this.pose.pivots[bone - 1]
        const ground = world.terrain.height(pivot.x, pivot.z)
        pitch -= 0.32 * smoothstep(6.3, 2.5, pivot.y - ground)
      }
      this.pose.follow(bone, yaw, pitch, roll, gain)
    }
  }
}
