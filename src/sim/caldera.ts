import { angleDelta, clamp, lerp, lerp3, set, smoothstep, v3, type V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import type { Rig } from '../core/rig'
import { GRAVITY, STEP } from '../core/world'
import type { PlayerState, World } from '../core/world'
import { TUNING } from './combat'
import type { Animal, Stroke } from './combat'
import { Knuckles } from './knuckles'
import { Pose } from './pose'

const MOUTH = v3(0, 31.1, -42.1)
const LINKS = B.Paddle - B.Tail0 + 1
const { cruise, sprint } = TUNING.caldera

function pulse(age: number, start: number, peak: number, end: number): number {
  return smoothstep(start, peak, age) * (1 - smoothstep(peak, end, age))
}

// Integral of a trapezoidal speed profile. Keep the mace moving through the
// entire contact window, rather than reaching peak speed on a single frame.
function traverse(age: number): number {
  const duration = 0.62,
    ramp = 0.115
  const t = clamp(age - 0.545, 0, duration)
  if (t < ramp) return (t * t) / (2 * ramp * (duration - ramp))
  if (t > duration - ramp) return 1 - (duration - t) ** 2 / (2 * ramp * (duration - ramp))
  return (t - ramp * 0.5) / (duration - ramp)
}

// Knuckles establishes the bearing under the ball, not a plane through the
// whole ten-metre pad. Fit the two halves of the sole to raised edges without
// moving that pressure point or promoting a lone high corner to a foothold.
class Hock {
  private readonly pin = v3()
  private readonly sole = v3()
  private roll = 0
  private toeRoll = 0
  private heel = 0
  private toe = 0

  constructor(
    private readonly thigh: B.LeftThigh | B.RightThigh,
    private readonly marker: V3,
  ) {}

  private rim(w: World, c: number, s: number, across: number, along: number): number {
    const x = this.pin.x + across * c - along * s,
      z = this.pin.z + across * s + along * c
    const y = Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, this.pin.y + 1.4))
    return clamp(y - this.pin.y - 0.1, 0, 1.3)
  }

  seat(w: World, pose: Pose, hips: number, grounded: boolean): void {
    const foot = this.thigh + 2
    const m = pose.skin.matrices,
      i = foot * 16
    const flex = -Math.asin(clamp(m[i + 9], -1, 1))
    if ((!grounded || flex) && !this.roll && !this.toeRoll && !this.heel && !this.toe) return
    const pin = pose.point(foot, this.marker, this.pin)
    const yaw = Math.atan2(-m[i + 8], m[i + 10])
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    let roll = 0,
      toeRoll = 0,
      heel = 0,
      toe = 0
    if (grounded && !flex) {
      // The low outer digits fan out beside the ball, not at the tip.
      // Their roll breaks at the toe hinge; don't drive the opposite
      // corner of the much narrower heel down through the pavement.
      const port = this.thigh === B.LeftThigh
      const left = port ? 7.77 : 5,
        right = port ? 5 : 7.25
      const ball = pose.rest[foot + 1]
      const dz = ball.z - this.marker.z
      const leftEdge = this.rim(w, c, s, -left, dz)
      const rightEdge = this.rim(w, c, s, right, dz)
      const a = this.rim(w, c, s, -5, -3.2)
      const b = this.rim(w, c, s, 5, -3.2)
      const d = this.rim(w, c, s, -4.4, 4.9)
      const e = this.rim(w, c, s, 4.4, 4.9)
      const length = port ? 8.1 : 9
      const back = this.rim(w, c, s, 0, length)
      const fan = clamp(rightEdge / right - leftEdge / left, -0.17, 0.17)
      roll = clamp((e - d) / 8.8 + 0.22 * fan, -0.15, 0.15)
      toeRoll = clamp(fan + (b - a) / 10, -0.17, 0.17)
      const rear = Math.max(d + 4.4 * roll, e - 4.4 * roll)
      heel = -Math.min(0.17, Math.max(rear / 4.9, back / length))
      const hinge = (ball.x - this.marker.x) * (roll - toeRoll) - dz * heel
      const front = Math.max(a + 5 * toeRoll, b - 5 * toeRoll)
      toe = clamp((front - hinge) / (3.2 + dz), 0, 0.21)
    }
    this.roll += clamp(roll - this.roll, -0.024, 0.024)
    this.toeRoll += clamp(toeRoll - this.toeRoll, -0.024, 0.024)
    this.heel += clamp(heel - this.heel, -0.031, 0.031)
    this.toe += clamp(toe - this.toe, -0.038, 0.038)
    if (!this.roll && !this.toeRoll && !this.heel && !this.toe) return

    // Carry the high ankle around the *solved* pin in bind space. The
    // right ankle is inboard of its marker; the left one isn't. Re-solve
    // both links, then let the toes break independently at the ball.
    const ankle = pose.rest[foot]
    const x = ankle.x - this.marker.x,
      y = ankle.y - this.marker.y,
      z = ankle.z - this.marker.z
    const pitch = flex + this.heel
    const across = x * Math.cos(this.roll) - y * Math.sin(this.roll)
    const up = x * Math.sin(this.roll) + y * Math.cos(this.roll)
    const along = z * Math.cos(pitch) + up * Math.sin(pitch)
    set(
      this.sole,
      pin.x + across * c - along * s,
      pin.y + up * Math.cos(pitch) - z * Math.sin(pitch) - ankle.y,
      pin.z + across * s + along * c,
    )
    pose.leg(this.thigh, this.sole, hips, yaw, 0)
    pose.absolute(foot, yaw, pitch, this.roll)
    pose.absolute(foot + 1, yaw, Math.max(0, 0.35 * flex) + this.toe, this.toeRoll)
  }
}

export class Caldera implements Animal {
  readonly pose: Pose
  headYaw: number
  private readonly stance: Knuckles
  private readonly port = new Hock(B.LeftThigh, v3(-13.2, 0.31, 19.2))
  private readonly starboard = new Hock(B.RightThigh, v3(13.8, 0.38, 14.5))
  private readonly lowerLip = v3()
  private readonly heading = new Float64Array(LINKS)
  private readonly wave = new Float64Array(LINKS)
  private carry = 0
  private run = 0
  private turn = 0
  private drive = 0
  private launch = 0
  private brake = 0
  private settle = 0
  private thrust = 0
  private scapula = 0
  private pressure = 0
  private exhaust = 0
  private sink = 0
  private bound = 0
  private bearing = 0
  private gaze = 0
  private elevation = 0
  private high = 0
  private inhale = 0
  private arch = 0
  private throat = 0
  private fire = 0
  private channeling = false
  private ignition = 1
  private injury = 0
  private wound = 0
  private flinch = 0
  private recoil = 0
  private buckle = 0
  private twistBack = 0
  private lag = 0

  constructor(rig: Rig, player: PlayerState) {
    this.pose = new Pose(rig)
    this.stance = new Knuckles(this.pose, player)
    this.headYaw = player.yaw
    this.heading.fill(player.yaw)
    this.animate(player, 0, null)
  }

  get grounded(): boolean {
    return this.stance.grounded
  }

  get supports() {
    return this.stance.supports
  }

  hit(side: number, strength: number): void {
    if (strength > this.injury) {
      this.injury = Math.min(1, strength)
      this.wound = side
    }
  }

  step(w: World, turn: number, oldSpeed: number, stop: number, stroke: Stroke | null): void {
    const p = w.player,
      v = p.velocity
    const speed = Math.hypot(v.x, v.z)
    // The lateral speed of a thrown body isn't a running stride.
    const pace = p.launched ? 0 : speed
    this.carry = lerp(this.carry, smoothstep(0, cruise, pace), 0.1)
    this.run = lerp(this.run, smoothstep(cruise, sprint, pace), 0.09)
    const s = Math.sin(p.yaw),
      c = Math.cos(p.yaw)
    this.drive = lerp(this.drive, p.launched ? 0 : (v.x * s - v.z * c) / sprint, 0.1)
    this.turn = lerp(this.turn, turn, 0.12)
    this.launch = lerp(this.launch, clamp((pace - oldSpeed) / (0.5 * cruise * STEP), 0, 1), 0.09)
    // The load runs into the hands before the haunches sit back. Carry
    // the second response past zero speed, not the player's translation.
    const decel = clamp((oldSpeed - speed) / (GRAVITY * STEP), 0, 1)
    this.brake = lerp(this.brake, decel, 0.13)
    this.settle = lerp(this.settle, this.brake, 0.058)
    const aiming = p.power === 'charging' || p.power === 'channeling'
    const target = w.aim.target
    let bearing = 0,
      look = 0,
      tilt = 0
    if (aiming) {
      // The rib cage follows the turn; only the skull solves from the
      // moving jaw to the pick. A free orbit supplies neither rotation.
      const dx = target.x - p.mouth.x,
        dz = target.z - p.mouth.z
      bearing = clamp(angleDelta(p.yaw, w.aim.yaw), -0.24, 0.24)
      look = clamp(angleDelta(p.yaw, Math.atan2(dx, -dz)), -0.95, 0.95)
      tilt = clamp(Math.atan2(target.y - p.mouth.y, Math.hypot(dx, dz)) + 0.16, -0.68, 0.74)
    }
    this.bearing = lerp(this.bearing, bearing, 0.14)
    this.gaze += clamp((look - this.gaze) * 0.18, -0.058, 0.058)
    this.elevation += clamp((tilt - this.elevation) * 0.19, -0.04, 0.04)
    const rake = stroke?.move === 'left' || stroke?.move === 'right' || stroke?.move === 'bite'
    const high =
      aiming || (rake && (target.x - p.position.x) * s - (target.z - p.position.z) * c > 0)
        ? smoothstep(16, 46, target.y - p.position.y)
        : 0
    // Commit the height before the wrist passes the shoulder. A pick that
    // drops from a roof to the street mid-cut must not yank the paw down.
    const trackHeight =
      stroke?.move === 'left' || stroke?.move === 'right' ? 1 - smoothstep(0.1, 0.235, stroke.age) : 1
    this.high = lerp(this.high, high, 0.23 * trackHeight)
    this.inhale = lerp(this.inhale, smoothstep(0, 0.72, p.charge), p.charge ? 0.16 : 0.08)
    // Gather over the haunches before the throat extends. A cancelled draw
    // can settle at the same rate as a full draw, never in a single tick.
    this.arch = Math.max(this.arch - 4 * STEP, pulse(p.charge, 0.06, 0.46, 0.87))
    // The chin crests after the hump. Finish the downward stroke at
    // ignition without snapping to rest on a cancel or immediate re-press.
    this.throat = Math.max(this.throat - 5 * STEP, pulse(p.charge, 0.23, 0.68, 1))
    this.fire = lerp(this.fire, smoothstep(0.56, 1, p.charge), p.charge ? 0.19 : 0.11)
    if (p.power === 'channeling' && !this.channeling) this.ignition = 0
    this.channeling = p.power === 'channeling'
    this.ignition += STEP
    // A long burn needs successive bellows strokes. Build against the
    // planted arms, vent through the collar a beat later, coast on release.
    const pump = this.channeling
      ? smoothstep(0.14, 0.54, this.ignition) * (0.5 - 0.5 * Math.cos(4.2 * this.ignition))
      : 0
    this.pressure = lerp(this.pressure, pump, 0.17)
    this.exhaust = lerp(this.exhaust, this.pressure, 0.09)
    // Propagate the signed deflection as well as the load. A second hit
    // from the other side can't reverse the whole spine in a single tick.
    this.flinch = lerp(this.flinch, this.injury, 0.35)
    this.recoil = lerp(this.recoil, this.flinch, 0.115)
    this.buckle = lerp(this.buckle, this.wound * this.injury, 0.35)
    this.twistBack = lerp(this.twistBack, this.buckle, 0.115)
    this.lag = lerp(this.lag, this.twistBack, 0.089)
    this.injury *= 0.942
    const fall = Math.max(0, -v.y)
    this.stance.step(w, turn, speed, stop, this.run, stroke, this.high)
    const gait = this.stance
    const grip = gait.grounded ? Math.max(0, 1 - 1.6 * gait.hindLift) : 0
    this.thrust = lerp(this.thrust, grip * gait.foreLift * this.drive, 0.19)
    this.animate(p, w.time, stroke, w)
    this.stance.land(w, Math.min(1.85, 0.57 + 0.53 * this.carry + 0.22 * this.run + 0.085 * fall))
  }

  private animate(p: PlayerState, time: number, stroke: Stroke | null, w?: World): void {
    const pose = this.pose,
      gait = this.stance
    const move = stroke?.move,
      t = stroke?.age ?? 0
    const side = move === 'left' ? -1 : move === 'right' ? 1 : 0
    const cock = side * pulse(t, 0, 0.16, 0.365)
    const cut = side * pulse(t, 0.125, 0.4, 0.65)
    const weight = side ? pulse(t, 0, 0.155, 0.41) : 0
    const lunge = side ? pulse(t, 0.17, 0.436, 0.65) : 0
    // Hips turn back downhill before the ribs crest. The chin rides
    // through the catch; the actual shoulders load from the two prints.
    const smash = move === 'smash' ? t : 0
    const rear = pulse(smash, 0, 0.29, 0.66)
    const hoist = pulse(smash, 0.035, 0.375, 0.755)
    // Spread the elbows before the sternum crests, then let the mass
    // pass between the forearms rather than lifting both fists in lockstep.
    const flare = pulse(smash, 0, 0.285, 0.67)
    const hammer = pulse(smash, 0.335, 0.78, 1.37)
    const rack = pulse(smash, 0.055, 0.395, 0.74)
    const uncoil = pulse(smash, 0.73, 1.04, 1.38)
    const chin = pulse(smash, 0.11, 0.485, 0.865)
    const raise = move === 'stomp' ? smoothstep(0, 0.38, t) * (1 - smoothstep(0.48, 0.85, t)) : 0
    const stamp = move === 'stomp' ? pulse(t, 0.61, 0.94, 1.41) : 0
    const draw = move === 'bite' ? pulse(t, 0, 0.24, 0.46) : 0
    const bite = move === 'bite' ? pulse(t, 0.21, 0.5, 0.91) : 0
    const wrench = move === 'bite' ? pulse(t, 0.49, 0.695, 1) : 0
    const voice = move === 'roar' ? t : 0
    const puff = pulse(voice, 0, 0.17, 0.39)
    // Tusks break upward on the counter beat. Keep lifting through the
    // sternum as the throat pulses, then let the jaw close last.
    const roar = smoothstep(0.14, 0.4, voice) * (1 - smoothstep(1.23, 1.64, voice))
    const swell = smoothstep(0.15, 0.57, voice) * (1 - smoothstep(1.1, 1.55, voice))
    const catchBreath = pulse(voice, 0.48, 0.75, 1.02)
    const bellow = pulse(voice, 0.76, 1.08, 1.43)
    const call = smoothstep(0.21, 0.4, voice) * (1 - smoothstep(1.32, 1.65, voice))
    const tail = move === 'tail' ? t : 0
    const pivot = gait.pivot(tail)
    // Sit on the supporting heel, drive the rump through while the club
    // is still out to the right, then catch the return over the hands.
    const coil = pulse(tail, 0, 0.26, 0.58)
    const thrust = pulse(tail, 0.34, 0.73, 1.12)
    const catchTurn = pulse(tail, 0.94, 1.18, 1.55)
    const follow = pulse(tail, 0.06, 0.45, 0.83) - pulse(tail, 0.62, 0.97, 1.48)
    const breath = p.breath ?? 0
    const kick = pulse(this.ignition, 0, 0.098, 0.41)
    const pressure = this.pressure,
      exhaust = this.exhaust
    const brace = smoothstep(0, 1, this.inhale),
      fire = this.fire
    const track = this.bearing * brace
    const extend = fire * smoothstep(0.12, 0.66, this.elevation)
    const catchLoad = pulse(this.ignition, 0.04, 0.19, 0.51)
    // At a walk the hip travels over its loaded heel while the ribs cross
    // back over the opposing knuckle. At speed the pairs drive together.
    const walk = (1 - 0.68 * this.run) * (1 - 0.64 * brace)
    const force = gait.traction
    const free = 1 - Math.max(brace, rear, hammer, raise, bite, Math.abs(cut), Math.abs(pivot))
    const corner = force.bank * free
    const sway = gait.hands.load * walk,
      haunch = gait.haunches.load * walk
    const diagonal = 0.5 * (sway - haunch)
    const fly = gait.foreLift * this.run,
      recover = gait.hindLift * this.run
    const push = this.thrust
    // The back pitches up on the hind push. The muzzle follows after the
    // shoulder is already dropping, then dips through the forefoot catch.
    this.bound = lerp(this.bound, fly - recover, 0.16)
    const reach = gait.stride * walk
    // The hips lead a change of diagonal. Let the shoulder blade glide
    // over the ribs, then check the loaded side against a blocked palm.
    this.scapula = lerp(this.scapula, reach, 0.23)
    const check = gait.check
    const twist = gait.checkSide
    const impact = this.twistBack
    const duck = this.buckle
    // Wind left over the advanced knuckle, then turn the collar back out
    // of the bend. The hind pins, not a sideways root move, carry the turn.
    const hips =
      p.yaw +
      0.126 * reach +
      pivot -
      0.1 * coil +
      0.083 * thrust -
      0.105 * catchTurn +
      0.107 * cut -
      0.058 * cock -
      0.06 * this.turn -
      0.31 * brace
    const shift =
      2.04 * haunch +
      0.32 * sway +
      1.55 * corner -
      0.86 * rack +
      1.04 * uncoil -
      3.3 * raise +
      1.64 * stamp -
      1.28 * cock +
      0.86 * cut -
      0.95 * twist -
      5.6 * impact -
      4.25 * brace -
      1.8 * pivot +
      1.36 * haunch * (coil + thrust)
    const forward =
      1.12 * this.drive +
      1.4 * (force.lean - force.ahead) * free +
      1.12 * fly +
      1.16 * push -
      1.1 * weight +
      1.88 * lunge -
      1.56 * check -
      3.45 * rear +
      4.75 * hammer +
      2.35 * stamp +
      4.6 * bite -
      2.1 * draw -
      2.35 * coil +
      2.04 * thrust -
      1.34 * catchTurn -
      1.95 * puff -
      1.1 * swell +
      1.45 * bellow -
      1.8 * brace -
      3.15 * this.arch +
      5.35 * fire -
      1.9 * kick -
      1.35 * pressure +
      0.34 * breath +
      1.42 * this.brake -
      2.47 * this.settle -
      4.3 * this.recoil
    const squat =
      0.26 +
      pose.kneeYield +
      1.17 * this.carry +
      1.03 * this.run +
      0.88 * this.launch +
      1.02 * gait.hindLoad +
      0.54 * gait.foreLoad +
      0.96 * weight +
      0.86 * check +
      1.32 * this.settle +
      0.95 * pressure +
      1.8 * brace +
      1.85 * rear +
      0.95 * hammer +
      0.78 * stamp +
      0.86 * bite +
      1.65 * Math.abs(pivot) +
      1.95 * coil +
      1.12 * thrust +
      1.43 * catchTurn +
      2.29 * puff +
      1.28 * swell +
      3.6 * this.recoil
    const pelvis = pose.pivots[B.Pelvis]
    // The ground pivot is underneath the hump. The actual hip hinge is
    // eighteen metres behind it, not above the player's position as in a biped.
    const z = pose.rest[B.Pelvis].z - forward
    const c = Math.cos(p.yaw),
      s = Math.sin(p.yaw)
    set(
      pelvis,
      p.position.x + shift * c - z * s,
      p.position.y + pose.rest[B.Pelvis].y - squat + 0.26 * breath + 1.42 * recover + 0.93 * push,
      p.position.z + shift * s + z * c,
    )
    const pitch =
      0.77 * gait.incline +
      0.34 * rear -
      0.045 * hammer +
      0.024 * weight -
      0.024 * lunge +
      0.03 * raise -
      0.028 * stamp +
      0.122 * fly +
      0.058 * push -
      0.085 * recover -
      0.026 * this.brake -
      0.029 * pressure -
      0.028 * this.drive +
      0.018 * brace +
      0.046 * this.arch -
      0.061 * coil +
      0.053 * thrust +
      0.048 * swell
    const bank =
      0.78 * gait.haunches.grade -
      0.11 * haunch -
      0.079 * force.across * free +
      0.045 * rack -
      0.042 * uncoil +
      0.085 * raise -
      0.14 * pivot -
      0.043 * coil +
      0.081 * catchTurn -
      0.038 * this.turn -
      0.1 * impact
    const spine =
      p.yaw +
      0.054 * this.gaze -
      0.056 * reach +
      0.246 * diagonal +
      0.62 * pivot -
      0.12 * coil -
      0.055 * cut -
      0.46 * brace +
      0.52 * track +
      0.055 * catchLoad +
      0.14 * impact
    const chest =
      p.yaw +
      0.13 * this.gaze -
      0.196 * this.scapula +
      0.11 * twist -
      0.3 * pivot -
      0.58 * follow +
      0.086 * rack -
      0.077 * uncoil +
      0.125 * cock -
      0.24 * cut +
      0.38 * duck +
      0.12 * wrench +
      0.064 * fire +
      0.78 * track -
      0.087 * kick +
      0.115 * swell -
      0.1 * bellow
    const roll =
      0.84 * gait.hands.grade -
      0.16 * sway -
      0.185 * corner +
      0.114 * gait.roll +
      0.131 * rack -
      0.102 * uncoil -
      0.063 * pressure -
      0.056 * this.turn +
      0.23 * raise -
      0.084 * stamp +
      0.122 * cock -
      0.064 * cut -
      0.098 * twist -
      0.388 * duck -
      0.152 * impact +
      0.16 * brace -
      0.087 * this.arch -
      0.053 * fire -
      0.093 * catchLoad -
      0.145 * follow +
      0.092 * catchTurn
    const lift =
      0.81 * gait.incline +
      0.488 * hoist -
      0.065 * hammer +
      0.03 * weight -
      0.038 * lunge -
      0.052 * check +
      0.06 * raise -
      0.05 * stamp +
      0.06 * draw -
      0.113 * bite +
      0.122 * swell -
      0.082 * puff -
      0.036 * catchBreath +
      0.079 * this.arch -
      0.081 * coil +
      0.05 * thrust -
      0.07 * catchTurn +
      0.129 * fly +
      0.049 * push -
      0.083 * recover -
      0.046 * gait.foreLoad -
      0.039 * gait.shock -
      0.046 * this.drive -
      0.052 * this.launch -
      0.075 * this.brake +
      0.034 * this.settle -
      0.045 * pressure +
      0.075 * brace -
      0.062 * fire +
      0.053 * kick +
      0.028 * breath -
      0.15 * this.recoil
    // Raise the sternum over the planted hands. The charge arc is already
    // spent when the jaw takes the firing angle, even on a low ground pick.
    const collar =
      lift * 1.12 +
      0.218 * this.arch +
      0.091 * this.throat +
      0.144 * swell +
      0.088 * bellow +
      0.115 * fire +
      0.113 * extend +
      0.083 * exhaust -
      0.028 * gait.foreLoad
    pose.absolute(B.Pelvis, hips, pitch, bank)
    pose.absolute(B.Spine, spine, lift, roll * 0.49)
    pose.absolute(B.Chest, chest, collar, roll)
    // Unload gradually after a long reach; all four IK chains share the same
    // correction, including a single hand taking the weight during the stomp.
    const load = Math.max(brace, coil, thrust, catchTurn, puff, swell, this.brake, uncoil)
    this.sink = clamp(Math.max(gait.compression(p.position.y, load), this.sink - 8 * STEP), 0, 6.5)
    if (this.sink) {
      pelvis.y -= this.sink
      pose.absolute(B.Pelvis, hips, pitch, bank)
      pose.absolute(B.Spine, spine, lift, roll * 0.49)
      pose.absolute(B.Chest, chest, collar, roll)
    }
    gait.solve(
      hips,
      chest,
      0.56 * brace +
        0.24 * kick -
        0.18 * catchLoad +
        0.72 * flare +
        0.36 * uncoil +
        0.28 * this.brake +
        0.41 * pressure +
        0.46 * this.flinch +
        0.37 * (puff + coil + catchTurn) +
        0.21 * swell,
    )

    if (w) {
      this.port.seat(w, pose, hips, gait.grounded)
      this.starboard.seat(w, pose, hips, gait.grounded)
    }

    const aim = this.elevation * (0.42 + 0.58 * fire) * (1 - 0.72 * this.throat) * (1 - roar)
    const nod =
      0.415 * chin -
      0.14 * pulse(smash, 0.615, 0.93, 1.38) +
      0.078 * raise -
      0.096 * stamp +
      0.29 * draw -
      (0.33 - 0.57 * this.high) * bite +
      0.18 * wrench +
      0.71 * roar -
      0.306 * puff -
      0.117 * catchBreath +
      0.126 * bellow +
      0.12 * this.arch +
      0.41 * this.throat -
      0.093 * gait.shock +
      0.108 * this.bound +
      0.038 * breath -
      0.051 * (this.settle - this.brake) -
      0.046 * fly +
      0.24 * brace -
      0.074 * fire -
      0.207 * this.recoil
    // Clear the incoming raised rake with the cheek, not by shortening the
    // arm. In the firing stance unwind the neck above the trailing wrist;
    // only the skull takes the full aim correction between the tusks.
    const highCut = this.high * cut
    const lead =
      this.gaze * (1 - 0.66 * roar - 0.45 * Math.abs(highCut)) -
      0.19 * cut -
      0.31 * highCut +
      0.36 * wrench -
      0.066 * draw +
      0.19 * chin
    pose.absolute(
      B.Neck,
      chest + 0.27 * lead + 0.117 * fire - 0.26 * impact,
      0.5 * aim +
        0.74 * nod +
        0.21 * lift +
        0.53 * fire +
        0.16 * extend +
        0.104 * swell +
        0.08 * exhaust,
      roll * 0.7,
    )
    pose.absolute(
      B.Nape,
      p.yaw + 0.74 * lead - 0.47 * impact + 0.204 * fire - 0.3 * follow,
      0.79 * aim + nod + 0.33 * fire + 0.127 * extend,
      roll * 0.42 + 0.11 * wrench,
    )
    this.headYaw =
      p.yaw + lead + (0.13 * duck - 0.75 * this.lag) * (1 - 0.55 * fire) - 0.28 * follow
    pose.absolute(
      B.Head,
      this.headYaw,
      aim +
        nod +
        0.24 * roar +
        0.139 * this.throat +
        (0.26 + 0.1 * this.high) * fire +
        0.29 * this.flinch -
        0.089 * kick,
      0.26 * roll + 0.42 * this.lag - 0.19 * wrench + 0.145 * fire,
    )
    const snap = move === 'bite' ? smoothstep(0, 0.265, t) * (1 - smoothstep(0.405, 0.5, t)) : 0
    const clampBite = move === 'bite' ? smoothstep(0.405, 0.5, t) * (1 - smoothstep(0.73, 1, t)) : 0
    const gape =
      0.026 +
      0.018 * breath +
      0.19 * brace +
      0.21 * this.throat +
      0.58 * fire +
      0.82 * call -
      0.148 * catchBreath +
      0.81 * snap +
      0.18 * chin +
      0.096 * this.flinch +
      0.074 * Math.abs(cut) +
      0.062 * exhaust
    pose.local(B.Jaw, 0, -Math.min(0.85, gape) * (1 - clampBite))
    // The split palate and lower tusks separate at the baked hinge.
    // Trace through their moving aperture, not from the raised upper lip.
    pose.point(B.Head, MOUTH, p.mouth)
    pose.point(B.Jaw, MOUTH, this.lowerLip)
    lerp3(p.mouth, this.lowerLip, 0.45, p.mouth)
    this.trail(p, time, tail, pitch, !w)
  }

  private trail(
    p: PlayerState,
    time: number,
    age: number,
    hipPitch: number,
    initial: boolean,
  ): void {
    const gait = this.stance
    let parent = p.yaw
    let swing =
      -0.14 * gait.haunches.load +
      0.18 * gait.traction.bank -
      0.106 * gait.stride +
      0.175 * this.lag +
      0.26 * (this.brake - this.settle) -
      0.12 * this.exhaust
    const height = this.pose.pivots[B.Pelvis].y - 8 * Math.sin(hipPitch) - p.position.y - 32.5
    for (let i = 0; i < LINKS; ++i) {
      const u = i / (LINKS - 1)
      const lag = angleDelta(parent, this.heading[i])
      this.heading[i] = parent = parent + clamp(lag * (0.7 + 0.135 * u), -0.112, 0.112)
      swing = this.wave[i] = lerp(this.wave[i], swing, 0.27 - 0.135 * u)
      const pulse = Math.sin(1.49 * time - 3.2 * u)
      const fan = this.settle * 0.31 * u + this.fire * 0.15 * Math.sin(2.12 * time - 2.7 * u)
      const idle =
        angleDelta(p.yaw, parent) + 0.16 * u + (0.64 + u) * swing + (0.055 * pulse + fan) * u
      // The proximal links reverse before the heavy end. Counter the baked
      // starboard curve so the club crosses the centreline rather than only
      // the last joint spinning in place. Blend offsets before wrapping yaw.
      // Collect the weight from root to club. All links are wound before
      // contact; the distal armour stays out as the hips start back.
      const wind = age
        ? smoothstep(0.035 + 0.145 * u, 0.46 + 0.06 * u, age) *
          (1 - smoothstep(1.16 + 0.095 * u, 1.55, age))
        : 0
      const travel = 2 * traverse(age + 0.11 * (1 - u) - 0.043 * u) - 1
      const sweep =
        travel * (1.31 + 0.66 * smoothstep(0, 0.86, u)) + 0.47 * smoothstep(0.32, 0.92, u)
      const yaw = p.yaw + lerp(idle, sweep, wind)
      const wake =
        0.041 * Math.sin(2.18 * time - 4.7 * u) * u -
        0.085 * this.run -
        0.052 * this.settle -
        0.044 * this.fire +
        0.046 * gait.hindLoad
      const pitch = height / 45 + lerp(wake, 0.073, wind)
      const bone = B.Tail0 + i
      let gain = 1
      if (!initial) {
        // Read the previous collision-solved +Z axis. A trapped mace must
        // wind back out under torque, not make up the whole arc on release.
        const m = this.pose.skin.matrices,
          j = 16 * bone
        const cosine =
          Math.cos(pitch) * (Math.cos(yaw) * m[j + 10] - Math.sin(yaw) * m[j + 8]) -
          Math.sin(pitch) * m[j + 9]
        const chord = Math.sqrt(Math.max(0, 2 - 2 * cosine))
        gain = Math.min(
          lerp(0.29 - 0.15 * u, 0.65, wind),
          (0.047 + 0.12 * wind) / Math.max(chord, 0.001),
        )
      }
      this.pose.follow(
        bone,
        yaw,
        pitch,
        -0.115 * swing + u * (0.09 * pulse + 0.17 * wind * travel),
        gain,
      )
    }
  }
}
