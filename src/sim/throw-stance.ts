import { clamp, scale, smoothstep, v3, type V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { GRAVITY, STEP, type World } from '../core/world'
import type { Clinch } from './clinch'
import { TUNING, type Animal } from './combat'
import { Flight } from './flight'
import type { Hurl } from './hurl'

// The low reach and lap already have their own squat. Gather only what
// the actual hooked patch has lifted above the hips, measured against
// standing height so lowering the pelvis cannot load the knees further.
export function gather(w: World, animal: Animal, grip: Hurl | undefined, turn: number, at: V3): number {
  const { pose, supports } = animal
  const { player: p } = w
  const grounded = animal.grounded && !p.launched
  let bend = 0, balance = 0, lead = 0
  if (grip?.curl && grounded) {
    const hind = supports[supports.length - 2].bearingWeight + supports[supports.length - 1].bearingWeight
    pose.point(grip.claw, grip.hook, at)
    const height = (at.y - p.position.y) / pose.rest[B.Pelvis].y
    const across = (at.x - p.position.x) * Math.cos(p.yaw) + (at.z - p.position.z) * Math.sin(p.yaw)
    const lever = clamp(across / (supports.length === 4 ? 34 : 28), -1, 1)
    // Same effective limb mass as Hurl.speed. A short return only loads
    // the fraction of the stroke it has had time to draw.
    const weight = Math.min(1, grip.mass / (0.0025 * TUNING[w.options.titan].mass))
    const load = weight * grip.curl * grip.load * Math.min(1, hind) * smoothstep(0.8, 1.4, height)
    // The driving leg extends first. Transfer a share of draw to cast
    // only at the hips, with zero lead at both ends of the hand stroke.
    const remaining = 1 - grip.extension
    const folded = remaining * remaining * remaining
    lead = (grip.claw === B.LeftClaw ? -1 : 1) * load * (remaining - folded)
    bend = load * folded * (0.6 + 0.4 * Math.abs(lever))
    balance = load * (lever * (1.6 * folded - 0.6) + 0.22 * clamp(turn, -1, 1))
    // Sit under moving freight and throw the tail against its sweep.
    // This is balance over the planted pads, not a second motor impulse.
    if (grip.compression) {
      const pressure = load * grip.compression * remaining
      bend += 0.76 * pressure
      balance += 0.48 * pressure * grip.sweep
    }
  }
  // Yield over the planted ankles; a broken hold only relaxes, never
  // drives the stance through a fictitious release.
  pose.gatherDepth += (bend - pose.gatherDepth) * 0.32
  pose.counterweight += (balance - pose.counterweight) * 0.2
  if (!bend && pose.gatherDepth < 0.001) pose.gatherDepth = 0
  if (!balance && Math.abs(pose.counterweight) < 0.001) pose.counterweight = 0
  // A change of support can leave both heels clear for a tick. Let a
  // loaded knee unfold at the same rate as the pressure decays.
  if (grounded || (grip?.compression && !p.launched)) pose.kneeYield += 1.7 * pose.gatherDepth
  return lead
}

// A grip can suspend part of the weight before the feet leave the ground.
// Use the same pre-IK channels as a landing. The gait still decides which
// pads are in contact; Flight owns the free rotation, arrest and touchdown.
export class ThrowStance extends Flight {
  private grip?: Clinch
  private captive = false
  private support = 0
  private kneeLoad = 0
  private lever = 0
  private wound = 0
  private carry = 0
  private crossed = -Infinity
  private readonly drive = v3()
  private torque = 0
  private follow = 0
  private sweep = 0
  private free = 0
  private solved = 0
  private readonly tuck = [0, 0]

  constructor(private readonly scene: World, private readonly body: Animal) {
    super(scene, body)
  }

  engage(grip: Clinch, captive: boolean): void {
    this.grip = grip
    this.captive = captive
    this.support = this.kneeLoad = this.pressure()
    this.wound = this.lever = this.carry = this.torque = this.free = 0
    this.drive.x = this.drive.y = this.drive.z = 0
    this.tuck[0] = this.tuck[1] = 0
  }

  override launch(at: V3, j: V3, share: number): void {
    super.launch(at, j, share)
    if (!this.grip?.active) return
    const { player: p } = this.scene
    const v = scale(j, share, this.drive)
    v.y = p.velocity.y
    // The four-pad gait takes its airborne start from the solved marker,
    // so the departing step is already present in its ankle target.
    if (this.body.supports.length === 4) this.tuck[0] = this.tuck[1] = 0
    // A planted leg trails. With two equal bearings, the roll moment
    // about the hips decides which ankle lifts first.
    const pin = this.pressure()
    const hip = this.body.pose.pivots[B.Pelvis]
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
    const across = (at.x - hip.x) * c + (at.z - hip.z) * s
    const moment = across * v.y - (at.y - hip.y) * (v.x * c + v.z * s)
    this.free = (1 - Math.abs(pin)) * clamp(moment / 120, -1, 1) - pin
  }

  private pressure(): number {
    const pads = this.body.supports
    const l = pads[pads.length - 2].bearingWeight, r = pads[pads.length - 1].bearingWeight
    return (r - l) / Math.max(1, r + l)
  }

  depart(j: V3, share: number, at: V3): void {
    // The thorax, not the whole animal, rotates over the driving print.
    const goal = this.grip!.goal
    const v = scale(j, share, this.drive)
    const moment = (goal.z - at.z) * v.x - (goal.x - at.x) * v.z
    this.torque = clamp(moment / (this.body.supports.length === 4 ? 205 : 133), -2.9, 2.9)
  }

  // The hip gets over the new bearing first. Propagate the measured
  // release velocity through a critically damped trunk, not a second
  // recoil impulse on the motor. A failed grip has no outgoing velocity.
  advance(): boolean {
    const g = this.grip
    if (!g) return false
    const { tick, player: p } = this.scene
    const big = this.body.supports.length === 4
    this.follow = this.sweep = this.solved = 0
    if (g.active) {
      const hip = this.body.pose.pivots[B.Pelvis]
      const across = (g.goal.x - hip.x) * Math.cos(p.yaw) + (g.goal.z - hip.z) * Math.sin(p.yaw)
      this.lever += (clamp(across / (big ? 18 : 10), -1, 1) - this.lever) * 0.2
      this.carry = this.wound = g.curl * g.load
      // The print can change sides in one tick, but the pelvis cannot.
      this.kneeLoad += 0.22 * (this.pressure() - this.kneeLoad)
      this.support += 0.18 * (this.kneeLoad - this.support)
    } else {
      const released = g.throwTick >= g.since
      const t = (tick - (released ? g.throwTick : g.brokenTick)) * STEP
      const air = this.captive && p.launched
      if (t >= 1.3 && !air) {
        this.carry = 0
        this.grip = undefined
        return false
      }
      const rate = !released || this.captive ? 13 : big ? 5.8 : 6.7
      const ease = 1 - smoothstep(0.8, 1.3, t)
      this.carry = this.wound * (1 + rate * t) * Math.exp(-rate * t) * ease
      if (released && !this.captive) this.follow = t * Math.exp(-rate * 0.62 * t) * ease
      if (air && this.drive.y > 0) {
        const time = Math.min(0.29, this.drive.y / GRAVITY * 0.5)
        this.sweep = t * Math.exp(-t / time) * smoothstep(-0.83, 0, p.velocity.y / this.drive.y)
      }
    }
    return true
  }

  override hipRoll(yaw: number, pelvis: V3): number {
    const base = super.hipRoll(yaw, pelvis)
    if (!this.grip) return base
    const { player: p, tick } = this.scene
    if (this.crossed !== tick) {
      this.crossed = tick
      const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
      const weight = this.support * this.carry
      const shift = (this.captive ? 1.35 : 2.1) * weight
      const step = this.carry * (this.captive ? -0.35 : 1.35)
      pelvis.x += shift * c + step * s + this.follow * this.drive.x
      pelvis.z += shift * s - step * c + this.follow * this.drive.z
      pelvis.y -= this.follow * Math.hypot(this.drive.x, this.drive.z)
    }
    return base - (this.captive ? 0.1 : 0.15) * this.support * this.carry
  }

  override knee(side: number): number {
    return super.knee(side) + this.carry * (0.19 * side - 0.23 * this.support)
  }

  override leg(thigh: B, target: V3, yaw: number): void {
    if (!this.grip) return super.leg(thigh, target, yaw)
    const i = thigh === B.LeftThigh ? 0 : 1
    // A second hock solve seats the *already posed* ball on a grade.
    if (this.solved & (1 << i)) return
    this.solved |= 1 << i
    const y = target.y
    super.leg(thigh, target, yaw)
    const { player: p, terrain, structures } = this.scene
    const { supports, pose } = this.body
    const side = i ? 1 : -1
    if (!p.launched) {
      // Shape only a real swing. A pinned ball, including one on a
      // departing toe, stays where the gait measured the bearing.
      const pad = supports[supports.length - 2 + i]
      this.tuck[i] = pad.bearingWeight ? 0 : smoothstep(0.08, 3.2, pad.at.y - p.position.y)
    }
    const fold = this.tuck[i] * this.carry
    const time = p.launched ? this.sweep : 0
    if (!fold && !time) return
    // Preserve the previous step through liftoff. Repartition Flight's
    // gather about the last support, rather than picking a second leading
    // leg from the impact side. The unloaded ankle lags the moving pelvis.
    const bias = side * this.free
    const slip = time * (0.48 + 0.32 * bias)
    const rise = time * (0.92 + 0.76 * bias) * Math.hypot(this.drive.x, this.drive.z)
    const ahead = fold * (this.captive ? -1.6 : 3.9)
    const spread = side * (1.55 * fold + 0.28 * rise)
    const c = Math.cos(yaw), s = Math.sin(yaw)
    const x = target.x - slip * this.drive.x + ahead * s + spread * c
    const z = target.z - slip * this.drive.z - ahead * c + spread * s
    const up = 2.35 * fold + rise + 0.49 * bias * (target.y - y)
    const sole = target.y + up - pose.rest[thigh + 2].y
    const bed = Math.max(terrain.height(x, z), structures.bearingHeight(x, z, sole + 5))
    if (bed >= sole) return
    target.x = x
    target.z = z
    target.y += up
  }

  override trunk(axis: V3): number {
    const g = this.grip
    if (!g) return super.trunk(axis)
    const { carry, lever, follow, drive } = this
    const { yaw } = this.scene.player
    const c = Math.cos(yaw), s = Math.sin(yaw)
    const across = drive.x * c + drive.z * s
    const ahead = drive.x * s - drive.z * c
    const bank = carry * (this.captive ? 0.12 * lever : 0.13 * this.support) - 0.21 * across * follow
    // A low, long forequarter has to bring the chin up to get under
    // the load. An upright thrower can instead fold over the planted toe.
    const bow = this.captive ? -0.03 : this.body.supports.length === 4 ? 0.035 : -0.085
    const pitch = bow * carry - clamp((0.31 * ahead + 0.14 * Math.abs(across)) * follow, -0.15, 0.19)
    axis.x += pitch * c - bank * s
    axis.z += pitch * s + bank * c
    axis.y += carry * (this.captive ? -0.1 * lever : 0.17 * g.steer - 0.2 * lever) + this.torque * follow
    const reach = this.captive ? 0.085 : 0.1 - 0.06 * Math.max(0, lever * g.steer)
    return super.trunk(axis) + reach * carry + 0.035 * Math.abs(across) * follow
  }
}
