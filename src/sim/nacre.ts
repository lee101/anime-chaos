import { angleDelta, clamp, lerp, smoothstep, v3 } from '../core/math'
import { Bone as B } from '../core/rig'
import type { Rig } from '../core/rig'
import { STEP } from '../core/world'
import type { PlayerState, World } from '../core/world'
import { TUNING } from './combat'
import type { Animal, Stroke } from './combat'
import { Pose } from './pose'
import { Spring } from './spring'

const MOUTH = v3(0.15, 60.5, -18.13)
const LEFT_TIP = v3(-15.1, 6.17, -10.04)
const RIGHT_TIP = v3(14.48, 5.57, -13.01)
const LEFT_EDGE = v3(-17.37, 11.05, -11.05)
const RIGHT_EDGE = v3(17.62, 12.43, -14.49)
const LINKS = B.Paddle - B.Tail0 + 1
const RECOVER = 0.87

function beat(t: number, start: number, peak: number, release: number, end: number): number {
  return smoothstep(start, peak, t) * (1 - smoothstep(release, end, t))
}

// Integrate a velocity pulse with smooth take-up and braking on the outer
// quarters. Carry speed through the middle instead of peaking at full reach.
function sweep(t: number, start: number, end: number): number {
  const u = clamp((t - start) / (end - start), 0, 1)
  const v = 4 * Math.min(u, 1 - u)
  const travel = v < 1 ? (v * v * v * (2 - v)) / 6 : (v - 0.5) / 3
  return u < 0.5 ? travel : 1 - travel
}

// The crown and the two hooks are stabilised in world space. The mantle
// between them rides the ribs, following the hocks rather than the camera.
export class Nacre implements Animal {
  readonly pose: Pose
  headYaw: number
  private readonly gait: Spring
  private readonly heading = new Float64Array(LINKS)
  private readonly ripple = new Float64Array(LINKS)
  private readonly wrist = v3()
  private readonly leftPlant = v3()
  private readonly rightPlant = v3()
  private leftAge = Infinity
  private rightAge = Infinity
  private gaze = 0
  private elevation = 0
  private high = 0
  private clearance = 0
  private brace = 0
  private flare = 0
  private reach = 0
  private haul = 0
  private pull = 0
  private curl = 0
  private kick = 0
  private undertow = 0
  private channel = 0
  private release = 1
  private bearing = 0
  private lead = 1
  private scull = 0
  private fold = 0
  private pulse = 0
  private wound = 0
  private woundAge = 0
  private woundSide = 0
  private flinch = 0
  private twist = 0
  private fling = 0
  private drag = 0

  constructor(rig: Rig, player: PlayerState) {
    this.pose = new Pose(rig)
    this.pose.skin.color = TUNING.nacre.rgb
    this.gait = new Spring(this.pose, player)
    this.heading.fill(player.yaw)
    this.headYaw = player.yaw
    this.animate(player, null)
  }

  get grounded(): boolean {
    return this.gait.grounded
  }

  get supports() {
    return this.gait.supports
  }

  hit(side: number, strength: number): void {
    if (strength > this.wound * (1 - smoothstep(0.13, 0.87, this.woundAge))) {
      this.wound = Math.min(strength, 1)
      this.woundAge = 0
      this.woundSide = side
    }
  }

  step(
    w: World,
    turnRate: number,
    oldSpeed: number,
    stopRate: number,
    stroke: Stroke | null,
  ): void {
    const p = w.player,
      aim = w.aim,
      target = aim.target
    const g = this.gait
    g.advance(w, turnRate, oldSpeed, stopRate, stroke)
    // The new bearing catches the body before the other toe peels away.
    // A low, unseated pad produces neither an impact nor a braking stroke.
    const catchPad = Math.min(1, g.impact) * beat(g.age, 0, 0.08, 0.13, 0.34)
    const support = g.grounded ? lerp(g.load, g.side, catchPad) : 0
    this.bearing = lerp(this.bearing, support, 0.24)
    // The next hand can start winding up before the spent hook has folded.
    // Keep the recovery on the limb, independent of Melee's contact window.
    this.leftAge = stroke?.move === 'left' ? stroke.age : this.leftAge + STEP
    this.rightAge = stroke?.move === 'right' ? stroke.age : this.rightAge + STEP
    // Free orbit never steers the animal. The hooks and bite may take a
    // height from a real pick in front, but still cut across body heading.
    const aiming = p.power === 'charging' || p.power === 'channeling'
    let look = 0,
      elevation = 0,
      clearance = 0,
      high = 0
    if (aiming) {
      const x = target.x - p.mouth.x,
        z = p.mouth.z - target.z
      const range = Math.hypot(x, z)
      look = clamp(angleDelta(p.yaw, Math.atan2(x, z)), -1.08, 1.08)
      elevation = clamp(Math.atan2(target.y - p.mouth.y, range) + 0.29, -0.78, 0.66)
      // Start making room for the near end of the hammerhead on charge,
      // well before the target is close enough to fill the sight.
      clearance = aim.targetFound ? smoothstep(155, 62, range) : 0
    } else if (
      aim.targetFound &&
      (stroke?.move === 'left' || stroke?.move === 'right' || stroke?.move === 'bite')
    ) {
      const x = target.x - p.position.x,
        z = p.position.z - target.z
      const ahead = x * Math.sin(p.yaw) + z * Math.cos(p.yaw)
      if (ahead > 0) high = smoothstep(16, 46, target.y - p.position.y)
    }
    // Pressure stops immediately. Take the weight off the rear pad first,
    // then let the long hooks and finally the crown come off the bearing.
    this.release = aiming ? 0 : Math.min(1, this.release + STEP)
    const unload = aiming ? 1 : smoothstep(0, 0.17, this.release)
    const uncurl = aiming ? 1 : smoothstep(0.025, 0.22, this.release)
    const relax = aiming ? 1 : smoothstep(0.055, 0.26, this.release)
    this.gaze += relax * clamp(0.23 * (look - this.gaze), -0.07, 0.07)
    this.elevation += relax * clamp(0.19 * (elevation - this.elevation), -0.05, 0.05)
    this.clearance = lerp(this.clearance, clearance, 0.13 * relax)
    this.high = lerp(this.high, high, 0.21)
    if (this.wound) {
      // Carry the signed motion between blows. A new impact may reverse a
      // swing, but cannot snap the trailing arm or the crown back to rest.
      const age = (this.woundAge += STEP)
      const force = this.woundSide * this.wound * (1.58 - 0.58 * this.wound)
      this.flinch = lerp(this.flinch, force * beat(age, 0, 0.07, 0.16, 0.41), 0.46)
      this.twist = lerp(this.twist, force * beat(age, 0.025, 0.18, 0.42, 0.99), 0.32)
      this.drag = lerp(this.drag, force * beat(age, 0.11, 0.38, 0.73, 1.27), 0.19)
      this.fling = lerp(
        this.fling,
        force * (beat(age, 0.14, 0.41, 0.68, 1.02) - 0.42 * beat(age, 0.82, 1.05, 1.12, 1.44)),
        0.25,
      )
      if (age > 1.65) this.wound = this.flinch = this.twist = this.drag = this.fling = 0
    }
    this.brace = lerp(this.brace, smoothstep(0, 0.62, p.charge), 0.13 * unload)
    this.flare = lerp(this.flare, smoothstep(0.25, 0.97, p.charge), 0.14 * uncurl)
    this.channel = p.power === 'channeling' ? this.channel + 1 : 0
    // The rear knee yields before the elbow draws back, extends at peak
    // tension and catches the release. Tide bursts on tick 42; the fingers
    // finish turning in after the shoulders have already opened.
    const cycle = ((this.channel - 1) % 60) + 1
    const catchLoad = this.channel
      ? beat(cycle, 1, 18, 26, 43) + 0.65 * beat(cycle, 42, 51, 52, 61)
      : 0
    this.haul = lerp(this.haul, catchLoad, 0.24 * unload)
    this.curl = lerp(this.curl, this.channel ? beat(cycle, 26, 44, 49, 62) : 0, 0.25 * uncurl)
    this.reach = lerp(
      this.reach,
      this.channel ? beat(cycle, 0, 9, 14, 33) : 0,
      this.channel ? 0.38 : 0.16 * unload,
    )
    this.pull = lerp(
      this.pull,
      this.channel ? beat(cycle, 9, 33, 41, 49) : 0,
      this.channel ? 0.3 : 0.16 * unload,
    )
    this.kick = lerp(
      this.kick,
      this.channel ? beat(cycle, 41, 46, 48, 60) : 0,
      this.channel ? 0.38 : 0.16 * unload,
    )
    this.undertow = lerp(this.undertow, this.pull - 0.48 * this.kick, 0.12)

    // Start the draw on the loaded side (rear foot in double support).
    // Latch it through the handover: steering may change the bearing while
    // the opposite hook is still out. Tide takes seven bites six ticks apart.
    if (cycle === 1)
      this.lead = Math.sign(Math.abs(this.bearing) > 0.3 ? this.bearing : -g.split) || -1
    const handover = this.channel ? beat(cycle, 0, 10, 17, 31) - beat(cycle, 19, 34, 42, 56) : 0
    const bite =
      cycle > 0 && cycle <= 42
        ? Math.sin(((cycle - 1) * Math.PI) / 6) * (0.28 + 0.72 * this.pull)
        : 0
    this.scull = lerp(this.scull, this.lead * handover, 0.21 * unload)
    this.fold = lerp(this.fold, this.scull, 0.15)
    this.pulse = lerp(this.pulse, this.lead * bite, 0.54)
    this.animate(p, stroke, w, unload)
  }

  private animate(p: PlayerState, stroke: Stroke | null, w?: World, unload = 1): void {
    const g = this.gait,
      pose = this.pose,
      time = w?.time ?? 0
    const move = stroke?.move,
      t = stroke?.age ?? 0
    const claw = move === 'left' ? -1 : move === 'right' ? 1 : 0
    const draw = claw * beat(t, 0, 0.14, 0.15, 0.31)
    const left = this.leftAge,
      right = this.rightAge
    const rake = beat(right, 0.12, 0.33, 0.41, 0.76) - beat(left, 0.12, 0.33, 0.41, 0.76)
    const carry = beat(right, 0.35, 0.5, 0.53, 0.83) - beat(left, 0.35, 0.5, 0.53, 0.83)
    const chase = beat(right, 0.25, 0.46, 0.54, RECOVER) - beat(left, 0.25, 0.46, 0.54, RECOVER)
    const settle = Math.abs(carry)
    const coil = move === 'bite' ? beat(t, 0, 0.15, 0.16, 0.4) : 0
    const snap = move === 'bite' ? beat(t, 0.12, 0.46, 0.53, 0.96) : 0
    const lunge = move === 'bite' ? beat(t, 0.165, 0.495, 0.57, 1) : 0
    const wrench = move === 'bite' ? beat(t, 0.5, 0.7, 0.71, 1) : 0
    const gape = move === 'bite' ? beat(t, 0.045, 0.25, 0.415, 0.5) : 0
    const rise = move === 'smash' ? beat(t, 0, 0.3, 0.42, 0.67) : 0
    const hammer = move === 'smash' ? beat(t, 0.41, 0.75, 0.96, 1.42) : 0
    const buckle = move === 'smash' ? beat(t, 0.75, 0.86, 0.875, 1.12) : 0
    const stamp = move === 'stomp' ? beat(t, 0, 0.42, 0.62, 0.86) : 0
    const drive = move === 'stomp' ? beat(t, 0.58, 0.85, 0.97, 1.45) : 0
    // Push off the outside pad, drive the pelvis across, then check the
    // shoulders while the long distal links are still passing the midline.
    const lash = move === 'tail' ? beat(t, 0, 0.45, 1.04, 1.55) : 0
    const pivot =
      move === 'tail' ? beat(t, 0, 0.25, 0.35, 0.78) - beat(t, 0.53, 0.93, 1.04, 1.49) : 0
    const turn =
      move === 'tail' ? beat(t, 0.02, 0.31, 0.84, 1.37) * (1 - 2 * sweep(t, 0.29, 0.84)) : 0
    const wind = lash ? lash * (1 - 2 * sweep(t, 0.38, 0.94)) : 0
    const trail = lash ? lash * (1 - 2 * sweep(t, 0.49, 1.06)) : 0
    const inhale = move === 'roar' ? beat(t, 0, 0.19, 0.2, 0.4) : 0
    const call = move === 'roar' ? beat(t, 0.16, 0.4, 1.19, 1.65) : 0
    const breath = p.breath ?? 0
    let knee: number
    if (g.catching) {
      // Continue the descent through contact, then arrest it on both hocks.
      const u = Math.min(1, g.age / 0.21)
      knee = g.impact * u * (1 + u * (1 - u)) * (1 - smoothstep(0.21, 0.35, g.age))
    } else knee = g.impact * beat(g.age, 0, 0.115, 0.13, 0.43)
    const shock = g.impact * beat(g.age, 0.085, 0.215, 0.23, 0.53)
    const brace = this.brace,
      fan = this.flare
    // Keep the mantle responsive under fire, but stabilise the muzzle
    // during a hold and protect the planted hooks and closing bite.
    const contact = Math.max(hammer, snap, Math.abs(rake))
    const twist = this.twist * (1 - 0.8 * contact) * (1 - 0.52 * fan)
    const recoil = Math.abs(twist)
    const fling = this.fling * (1 - 0.85 * Math.max(contact, fan))
    const focus = Math.max(fan, call, contact, lash)
    const force = g.traction
    const free = 1 - Math.max(focus, rise, stamp, drive)
    const bank = force.bank * free
    const clear = this.clearance * (1 - Math.max(contact, lash, call, stamp, rise))
    const strain = this.pull - this.kick
    const split = g.split * (1 - 0.7 * focus)
    // Coil the shell against the hocks, not the world root. Catching a
    // stop on one leg turns that shoulder back and opens the other hook.
    const brake = g.brake * Math.abs(this.bearing)
    const coilLoad = this.bearing * (0.56 * g.travel + 0.73 * g.brake + 0.48 * brace)
    const torque = (coilLoad + 0.78 * this.scull) * (1 - Math.max(contact, lash, stamp, call))
    // Catch the crossing shoulder on the opposite knee. In mid-stride
    // keep the load on the actual stance pad instead of the swinging foot.
    const transfer = carry * (1 - Math.abs(g.load))
    const balance =
      g.load * (1.35 + 0.98 * g.travel) +
      1.64 * bank +
      1.65 * g.check -
      1.6 * stamp +
      0.83 * drive +
      0.78 * draw -
      0.62 * rake -
      1.4 * transfer -
      (0.8 * brace + 0.65 * fan) * (1 - Math.max(0, this.bearing)) -
      0.85 * clear -
      2.15 * twist
    const hips =
      p.yaw +
      0.08 -
      0.19 * split +
      0.1 * g.check +
      (0.49 - 0.1 * Math.abs(g.load)) * turn +
      0.11 * draw -
      0.15 * rake -
      0.16 * stamp -
      0.085 * torque
    const crouch =
      0.36 +
      1.08 * g.travel +
      1.36 * g.run +
      0.63 * g.brake +
      1.17 * brake +
      2.25 * Math.abs(g.check) +
      1.62 * knee -
      0.8 * Math.abs(g.load) +
      1.24 * brace +
      2.26 * fan +
      2.12 * this.haul +
      0.53 * this.pull +
      0.92 * inhale +
      0.77 * Math.abs(rake) +
      2.35 * settle +
      2.1 * snap +
      6.15 * hammer +
      1.14 * buckle +
      2.45 * recoil +
      2.32 * drive +
      0.65 * lash +
      2.78 * pivot * pivot -
      0.13 * breath
    const sway = g.solve(
      p,
      hips,
      -0.14 * g.drive -
        0.15 * hammer -
        0.09 * snap -
        0.08 * drive -
        0.11 * settle -
        0.05 * this.reach +
        0.04 * this.pull,
      0.07 * g.load -
        0.066 * force.across * free -
        0.068 * g.side * knee +
        0.11 * stamp +
        0.04 * brace +
        0.09 * twist +
        0.065 * transfer,
      balance,
      crouch,
      this.haul,
      pivot,
      unload,
    )

    // Counter-roll the spine and collar. Duck the right sail and bow
    // the throat to port, independently of which ankle took the load.
    const counter = Math.max(0, sway) * fan
    const roll =
      -0.084 +
      0.077 * g.load -
      0.068 * torque -
      0.038 * g.turn -
      0.22 * bank -
      0.05 * g.side * shock +
      0.085 * draw +
      0.12 * rake -
      0.28 * chase +
      0.13 * stamp -
      0.37 * twist -
      0.205 * fan -
      0.08 * strain
    const stride = 1 - 0.78 * fan
    const lean =
      -0.05 -
      (0.27 * g.drive + 0.21 * g.run) * stride -
      0.14 * force.lean * free +
      0.065 * g.brake +
      0.16 * brake -
      0.105 * shock +
      0.12 * brace -
      0.19 * fan -
      0.13 * this.reach +
      0.07 * this.pull +
      0.13 * this.kick +
      0.35 * recoil +
      0.16 * coil -
      0.55 * snap +
      0.19 * wrench +
      0.23 * rise -
      0.66 * hammer -
      0.11 * buckle +
      0.15 * stamp -
      0.32 * drive -
      0.14 * lash -
      0.15 * inhale +
      0.1 * call -
      0.19 * Math.abs(rake) -
      0.14 * settle
    const steering = this.gaze * (1 - 0.67 * focus)
    const chest =
      p.yaw +
      0.15 +
      0.21 * split +
      0.27 * steering +
      0.35 * draw -
      0.63 * rake -
      0.43 * wind -
      0.11 * g.check +
      0.24 * stamp -
      0.21 * wrench +
      0.68 * twist +
      0.34 * fan -
      0.09 * this.reach +
      0.18 * strain +
      0.155 * torque
    pose.absolute(
      B.Spine,
      lerp(hips, chest, 0.5),
      0.68 * lean - 0.1 * brace,
      0.58 * roll + 0.45 * fan + 0.4 * twist + 0.055 * strain + 0.18 * clear + 0.055 * counter,
    )
    pose.absolute(B.Chest, chest, lean + 0.025 * breath, roll * (1 - 0.84 * hammer))

    // The neck follows the crossing blade late, but on a bite it leads the
    // jaw. Extend both links rather than translating the skull off its socket.
    const look = this.elevation * (1 - 0.84 * Math.max(snap, call, hammer))
    const arc = -0.29 * chase - 0.08 * carry - 0.49 * wrench - 1.22 * fling + 0.19 * trail
    const thrust = snap * (1 - 0.34 * this.high)
    const bite = lunge * (1 - 0.34 * this.high)
    // The near sail drops and turns away under suction. Uncoil above
    // its rim rather than nodding into it with every step or pressure beat.
    pose.absolute(
      B.Neck,
      p.yaw + 0.14 + 0.51 * steering + 0.52 * arc - 0.12 * fling - 0.08 * fan - 0.1 * clear,
      0.42 * lean +
        0.19 * look -
        0.19 * g.run * stride +
        0.08 * coil -
        0.94 * thrust -
        0.27 * hammer -
        0.15 * buckle -
        0.17 * drive -
        0.2 * fan -
        0.21 * this.reach -
        0.045 * this.pull +
        0.1 * this.kick -
        0.16 * inhale -
        0.17 * call -
        0.21 * Math.abs(chase),
      0.67 * roll -
        0.08 * steering +
        0.36 * fan -
        0.12 * arc +
        0.54 * fling +
        0.24 * clear +
        0.08 * counter,
    )
    pose.absolute(
      B.Nape,
      p.yaw + 0.1 + 0.81 * steering + 0.82 * arc - 0.12 * clear,
      0.14 * lean +
        0.35 * look -
        0.15 * g.drive * stride -
        0.024 * breath +
        0.28 * coil -
        0.94 * bite +
        0.26 * wrench -
        0.36 * hammer -
        0.19 * shock * stride -
        0.12 * settle -
        0.08 * fan -
        0.1 * this.reach -
        0.04 * this.undertow +
        0.1 * this.kick +
        0.15 * recoil -
        0.33 * Math.abs(fling) +
        0.22 * call,
      0.36 * roll - 0.085 * steering + 0.46 * fling + 0.22 * fan + 0.15 * clear + 0.07 * counter,
    )
    // Keep the jaw on the traced pick while the collar takes the blow.
    this.headYaw = p.yaw + (0.1 + arc) * (1 - fan) + this.gaze * (1 - 0.52 * (focus - fan))
    pose.absolute(
      B.Head,
      this.headYaw,
      look +
        0.06 * shock +
        0.14 * coil +
        0.36 * gape -
        0.48 * bite +
        0.32 * wrench -
        0.18 * hammer -
        0.16 * buckle -
        0.12 * drive +
        0.93 * call -
        0.18 * inhale +
        0.34 * recoil -
        0.31 * Math.abs(fling) +
        0.18 * fan +
        0.09 * this.kick -
        0.05 * this.pull,
      0.21 * roll +
        0.21 * chase +
        0.28 * wrench +
        0.51 * fling +
        0.21 * fan +
        0.12 * strain +
        0.045 * call * Math.sin(15 * t),
    )
    // The bind lip slopes down from the hinge. Lift the upper beak as
    // the lower one swings free, then seat both rows on the bite tick.
    const rest = (0.026 + 0.018 * breath) * (1 - snap)
    const opening = Math.max(
      rest + (0.21 * brace + 0.49 * fan + 0.1 * this.pull) * (1 - snap),
      0.82 * gape,
      call * (0.84 + 0.025 * Math.sin(17 * t)),
      (0.41 * recoil + 0.2 * Math.abs(fling)) * (1 - snap),
    )
    pose.local(B.Jaw, 0, -opening)
    pose.point(B.Head, MOUTH, p.mouth)
    this.arm(p, -1, chest, breath, stroke, w)
    this.arm(p, 1, chest, breath, stroke, w)
    this.whip(p, time, lash, t, w)
  }

  private arm(
    p: PlayerState,
    side: number,
    chest: number,
    breath: number,
    stroke: Stroke | null,
    w?: World,
  ): void {
    const g = this.gait,
      pose = this.pose,
      t = stroke?.age ?? 0
    const bone = side < 0 ? B.LeftUpperArm : B.RightUpperArm
    const flinch = Math.max(0, side * this.flinch)
    const drag = Math.max(0, side * this.drag)
    const counter = Math.max(0, -side * this.drag)
    const fan = this.flare,
      swing = -side * g.split * (1 - 0.7 * fan)
    // Show the long outside edge during elbow take-up. Supinate first,
    // then fold the tips in toward the ribs as the elbow changes direction.
    const guard = this.brace + 0.48 * this.kick
    // Retract the bearing hook while the free one reaches. The forearm
    // takes each short tug; the much longer blade follows the slower fold.
    const catchArm = side * (this.scull + this.bearing * (0.48 + 0.43 * g.brake) * (1 - fan))
    const flex = side * this.pulse
    let shoulder =
      0.08 +
      0.39 * swing -
      0.34 * g.run -
      0.14 * guard +
      0.23 * fan +
      0.36 * this.reach -
      (0.73 + 0.08 * side) * this.pull +
      0.18 * this.kick -
      0.29 * catchArm -
      0.78 * flinch -
      0.38 * drag +
      0.61 * counter
    let elbow =
      0.11 +
      0.24 * swing +
      0.49 * g.run +
      0.3 * fan +
      0.15 * this.reach +
      0.63 * this.undertow -
      0.22 * catchArm -
      0.072 * flex -
      0.24 * drag +
      0.45 * counter
    let blade =
      0.035 -
      0.11 * swing +
      0.14 * g.run +
      0.24 * fan +
      0.41 * this.undertow +
      0.24 * this.curl -
      0.19 * side * this.fold +
      0.042 * flex +
      0.26 * flinch -
      0.12 * drag
    let spread =
      0.075 +
      0.035 * breath +
      0.085 * g.travel +
      0.28 * guard +
      0.115 * Math.max(0, catchArm) +
      0.32 * flinch +
      0.15 * drag +
      0.29 * counter
    let upperYaw = lerp(chest, p.yaw, 0.65 * fan),
      foreYaw = lerp(chest, p.yaw, 0.42 + 0.22 * fan) - side * (0.07 * fan + 0.14 * this.pull)
    let cutYaw =
      lerp(foreYaw, p.yaw, 0.3 * fan) +
      side * (-0.11 + 0.22 * fan + 0.3 * this.pull - 0.29 * this.curl)
    let bank = side * (0.04 + 0.14 * guard + 0.18 * counter + 0.085 * catchArm),
      wristRoll =
        side *
          (0.035 +
            0.018 * breath +
            0.12 * fan +
            0.21 * this.pull -
            0.21 * this.curl +
            0.2 * drag +
            0.075 * flex) +
        0.13 * this.fold
    let plant = 0,
      wind = 0
    switch (stroke?.move) {
      case 'left':
      case 'right': {
        if (side === (stroke.move === 'left' ? -1 : 1)) break
        const guard = beat(t, 0, 0.18, 0.45, 0.65)
        shoulder -= 0.48 * guard
        elbow += 0.31 * guard
        spread += 0.22 * guard
        break
      }
      case 'smash': {
        // Scull the short blade forward while the long cuff opens out
        // behind the crown. The recurved points trail the elbows; each
        // edge rolls broadside before it turns down into the strike.
        const long = side > 0
        const delay = long ? 0.058 : 0
        const gather = beat(t, 0, 0.105 + delay, 0.12 + delay, 0.27 + delay)
        const lift = beat(t, 0.04 + delay, 0.31 + delay, 0.45, 0.74)
        const cast = beat(t, 0.085 + delay, 0.345 + delay, 0.47, 0.75)
        const tip = beat(t, 0.13 + delay, 0.395 + delay, 0.51, 0.75)
        const fan = beat(t, 0, 0.32 + delay, 0.425, 0.66)
        const fold = beat(t, 0.43, 0.75, 0.96, 1.42)
        const axis = p.yaw
        shoulder = lerp(lerp(shoulder - 0.39 * gather, 0.53, fold), 2.62, lift)
        elbow = lerp(lerp(elbow + 0.21 * gather, 0.4, fold), 2.35, cast)
        blade = lerp(lerp(blade, 0.19, fold), 2.04, tip)
        shoulder -= (long ? 0.43 : 0.35) * fan
        elbow += (long ? 0.15 : -0.51) * fan
        blade -= (long ? 0.97 : 0.56) * fan * tip
        spread = lerp(lerp(spread, 0.06, fold), 0.33, lift) + (long ? 0.45 : 0.2) * fan
        upperYaw = lerp(upperYaw, axis - side * 0.19, fold) + side * (long ? 0.4 : 0.19) * fan
        foreYaw = lerp(foreYaw, axis - side * 0.28, fold) + side * (long ? 0.49 : 0.24) * fan
        cutYaw = lerp(cutYaw, axis - side * 0.37, fold) + side * (long ? 0.88 : 0.24) * fan
        bank = lerp(bank, -side * 0.15, fold + (1 - fold) * lift) + side * 0.23 * fan
        wristRoll = lerp(wristRoll, -side * 0.115, fold) + side * (long ? 0.55 : 0.32) * fan

        // Keep the full pin while the ribs buckle. As the tip comes
        // free, turn the forearm back first and draw the edge after it.
        plant = long ? beat(t, 0.645, 0.75, 1, 1.26) : beat(t, 0.645, 0.75, 0.93, 1.16)
        const loose = (1 - plant) * beat(t, 0.93, 1.14 + delay, 1.18 + delay, 1.42)
        wind = side * (0.38 * fan - 0.32 * loose)
        spread += 0.22 * loose
        elbow += 0.26 * loose
        cutYaw += side * 0.37 * loose
        wristRoll -= side * 0.22 * loose
        break
      }
      case 'bite': {
        const sweep = beat(t, 0.12, 0.47, 0.58, 1)
        shoulder -= 0.55 * sweep
        elbow += 0.37 * sweep
        spread += 0.28 * sweep
        break
      }
      case 'stomp': {
        const point = beat(t, 0.1, 0.49, 0.67, 0.9)
        const drive = beat(t, 0.6, 0.85, 0.94, 1.45)
        shoulder -= side * 0.51 * point
        elbow += 0.46 * point + 0.08 * drive
        blade = lerp(blade, -0.14, drive)
        spread += 0.21 * point + 0.075 * drive
        break
      }
      case 'tail': {
        const guard = beat(t, 0, 0.46, 1.08, 1.55)
        shoulder += guard * (0.12 + side * 0.5 * (1 - 2 * sweep(t, 0.41, 0.98)))
        elbow += 0.43 * beat(t, 0.045, 0.5, 1.12, 1.55)
        blade += 0.23 * beat(t, 0.1, 0.56, 1.17, 1.55)
        wristRoll -= 0.2 * guard * (1 - 2 * sweep(t, 0.53, 1.09))
        spread += 0.13 * guard
        break
      }
      case 'roar': {
        const open = beat(t, 0.13, 0.43, 1.02, 1.65)
        shoulder -= 0.38 * open
        elbow += 0.17 * open
        spread += 0.57 * open
        bank += side * 0.36 * open
        wristRoll += side * 0.31 * open
        break
      }
    }
    const age = side < 0 ? this.leftAge : this.rightAge
    if (age < RECOVER) {
      // Level the 21 m hook on tick 21. Carry it across as the knees
      // yield, then draw the elbow home before turning the blade down.
      const reach = beat(age, 0, 0.155, 0.48, 0.81)
      const hook = beat(age, 0, 0.18, 0.54, RECOVER)
      const cast = sweep(age, 0.01, 0.33)
      const slash = sweep(age, 0.038, 0.49)
      const cross = sweep(age, 0.118, 0.55)
      const aim = p.yaw
      const high = this.high
      const drop = smoothstep(0.35, 0.69, age) * (1 - 0.45 * high)
      upperYaw = lerp(upperYaw, aim + side * (0.34 - 0.75 * slash), reach)
      foreYaw = lerp(foreYaw, aim + side * (0.46 - slash), reach)
      cutYaw = lerp(cutYaw, aim + side * (0.62 - 1.49 * cross), hook)
      shoulder = lerp(shoulder, -0.12 + 1.68 * cast + 0.2 * high - 0.77 * drop, reach)
      elbow = lerp(
        elbow,
        0.55 + 0.59 * sweep(age, 0.036, 0.327) + 0.18 * high - 0.45 * drop,
        reach,
      )
      blade = lerp(
        blade,
        0.4 + 0.95 * sweep(age, 0.095, 0.361) + 0.25 * high - 1.06 * drop,
        hook,
      )
      spread = lerp(spread, 0.42 - 0.33 * slash, reach)
      bank = lerp(bank, side * (0.22 - 0.43 * slash), reach)
      wristRoll = lerp(wristRoll, side * (0.24 - 0.76 * cross), hook)
    }
    pose.absolute(bone, upperYaw, shoulder, side * spread)
    const tip = side < 0 ? LEFT_TIP : RIGHT_TIP,
      bind = pose.rest[bone + 2]
    if (plant && w) {
      const dy = (bind.y - tip.y) * Math.cos(wristRoll) + (bind.x - tip.x) * Math.sin(wristRoll)
      const dz = bind.z - tip.z,
        length = Math.hypot(dy, dz)
      // Hold the impact patch while the shoulders settle. A single wrist
      // correction would skid the tip forward as the hocks compress.
      const pad = side < 0 ? this.leftPlant : this.rightPlant
      if (t <= 0.75) {
        const axis = p.yaw
        const reach = 27 + side
        pad.x = p.position.x + side * 7 * Math.cos(axis) + reach * Math.sin(axis)
        pad.z = p.position.z + side * 7 * Math.sin(axis) - reach * Math.cos(axis)
      }
      const floor = Math.max(
        w.terrain.height(pad.x, pad.z),
        w.structures.bearingHeight(pad.x, pad.z, p.position.y + 5),
      )
      pad.y = t <= 0.75 ? floor : Math.max(floor, pad.y - 9 * STEP)
      // With the two rolls fixed, the lateral offsets are constant. Yaw
      // that plane at the pad, then solve the two inclined links in it.
      const joint = pose.rest[bone + 1]
      const hinge = pose.point(bone, joint, this.wrist)
      const x = pad.x - hinge.x,
        z = pad.z - hinge.z
      const down = (joint.y - bind.y) * Math.cos(bank) + (joint.x - bind.x) * Math.sin(bank)
      const forward = joint.z - bind.z
      const across =
        (bind.x - joint.x) * Math.cos(bank) +
        (joint.y - bind.y) * Math.sin(bank) +
        (tip.x - bind.x) * Math.cos(wristRoll) +
        (bind.y - tip.y) * Math.sin(wristRoll)
      const ahead = Math.sqrt(Math.max(0, x * x + z * z - across * across))
      const yaw = Math.atan2(x, -z) - Math.atan2(across, ahead)
      // Pull up from the locked patch before swinging the wrist away.
      const lift = t > 0.75 ? 4.2 * (1 - plant) : 0
      const y = hinge.y - pad.y - 0.22 - lift
      const d = Math.max(0.01, Math.hypot(ahead, y))
      const a = Math.hypot(down, forward)
      const direction = Math.atan2(ahead, y)
      const upper = Math.acos(clamp((d * d + a * a - length * length) / (2 * d * a), -1, 1))
      const lower = Math.acos(clamp((d * d + length * length - a * a) / (2 * d * length), -1, 1))
      foreYaw += plant * angleDelta(foreYaw, yaw)
      cutYaw += plant * angleDelta(cutYaw, yaw)
      elbow = lerp(elbow, direction + upper - Math.atan2(forward, down), plant)
      blade = lerp(blade, direction - lower - Math.atan2(dz, dy), plant)
    }
    pose.absolute(bone + 1, foreYaw, elbow, bank)
    if (wind) pose.pronate(bone, wind)
    const claw = bone + 2
    pose.absolute(claw, cutYaw, blade, wristRoll)
    if (w && plant < 1) {
      // The low end can be a street away from either foot. Sample the
      // cutting edge as well: on a lip the point can hang over empty air.
      const edge = side < 0 ? LEFT_EDGE : RIGHT_EDGE
      const raised = Math.max(
        this.clearHook(w, claw, tip, wristRoll, blade, 0.3 - 0.08 * plant),
        this.clearHook(w, claw, edge, wristRoll, blade, 1.4),
      )
      if (raised > blade) pose.absolute(claw, cutYaw, raised, wristRoll)
    }
  }

  private clearHook(
    w: World,
    claw: B,
    point: typeof LEFT_TIP,
    roll: number,
    pitch: number,
    clearance: number,
  ): number {
    const at = this.pose.point(claw, point, this.wrist)
    const floor = Math.max(
      w.terrain.height(at.x, at.z),
      w.structures.bearingHeight(at.x, at.z, Math.min(at.y + 3.4, w.player.position.y + 5)),
    )
    if (at.y >= floor + clearance) return pitch
    const bind = this.pose.rest[claw]
    const down = (bind.y - point.y) * Math.cos(roll) + (bind.x - point.x) * Math.sin(roll)
    const forward = bind.z - point.z
    const gap = this.pose.pivots[claw].y - floor - clearance
    return Math.acos(clamp(gap / Math.hypot(down, forward), -1, 1)) - Math.atan2(forward, down)
  }

  private whip(p: PlayerState, time: number, lash: number, age: number, w?: World): void {
    const g = this.gait,
      pose = this.pose
    let parent = p.yaw
    let ripple =
      0.34 * g.load - 0.24 * g.split + 0.15 * this.pull - 0.22 * this.kick + 0.19 * g.traction.bank
    const sink = p.position.y + pose.rest[B.Pelvis].y - pose.pivots[B.Pelvis].y
    for (let i = 0; i < LINKS; ++i) {
      const bone = B.Tail0 + i,
        u = i / (LINKS - 1)
      // Limit *relative* bend through a sharp turn. Transport the alternating
      // step impulse separately so a straight sprint still undulates.
      const lag = angleDelta(parent, this.heading[i])
      parent = this.heading[i] = parent + clamp(lag * (0.73 + 0.11 * u), -0.16, 0.16)
      ripple = this.ripple[i] = lerp(this.ripple[i], ripple, 0.27 - 0.09 * u)
      const swell = Math.sin(1.76 * time - 5.3 * u)
      const curl = 0.095 + 0.19 * u + 0.41 * g.brake * u * u
      const glide = parent + curl + ripple * (0.69 + u) + 0.17 * u * swell
      // Send the turn down the chain. The root starts recovering before
      // the barb clears the second flank; let the tip trail on the return.
      const phase = age - 0.18 * u
      const stroke = lash ? beat(phase, -0.1 * u, 0.32, 0.95, 1.37) : 0
      const reverse = stroke ? 1 - 2 * sweep(phase, 0.37, 0.85) : 0
      const arc = reverse * (0.87 + 1.04 * smoothstep(-0.05, 0.5, u) + 0.23 * u)
      const overshoot = 0.32 * u * Math.min(0, reverse) ** 2
      const yaw = lerp(glide, p.yaw + arc - overshoot, stroke)
      const wake = g.impact * beat(g.age - 0.62 * u, 0, 0.17, 0.2, 0.51)
      let pitch =
        -0.044 -
        0.026 * sink -
        0.092 * g.run * (1 - lash) +
        (0.077 * Math.sin(2.29 * time - 5.6 * u) * u + 0.061 * wake) * (1 - lash) +
        0.226 * stroke * smoothstep(0.63, 0.95, u)
      if (stroke) {
        // Raise the belly of the curve on the draw, sweep low through
        // contact and let the unloaded tip climb on the way out.
        pitch += stroke * u * (0.07 * beat(phase, 0.31, 0.55, 0.83, 1.06) - 0.04)
      }
      if (w && i >= 5) {
        const hinge = pose.pivots[bone - 1]
        pitch -= 0.24 * smoothstep(5.3, 2.2, hinge.y - w.terrain.height(hinge.x, hinge.z))
      }
      // Read last tick's solved shaft, not the previous muscle command.
      // Once a wall has stopped the barb the extra draw goes into flexion;
      // it cannot be repaid as one enormous swing when the bay gives way.
      let gain = 1
      if (w) {
        const m = pose.skin.matrices,
          z = 16 * bone + 8
        const along =
          (m[z + 2] * Math.cos(yaw) - m[z] * Math.sin(yaw)) * Math.cos(pitch) -
          m[z + 1] * Math.sin(pitch)
        const spring = lerp(0.33 - 0.19 * u, 0.48 - 0.08 * u, stroke)
        // Wind up against the load more slowly than the free return.
        const draw = stroke ? stroke * smoothstep(0.48, 0.28, phase) : 0
        const travel = STEP * (3.8 + 5.9 * u) * (1 - 0.35 * draw)
        gain = spring / Math.sqrt(1 + (2 * (1 - along) * spring * spring) / (travel * travel))
      }
      const roll = -0.24 * ripple + 0.19 * u * swell + 0.17 * stroke * reverse
      pose.follow(bone, yaw, pitch, roll, gain)
    }
  }
}
