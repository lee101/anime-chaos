import {
  add,
  angleDelta,
  clamp,
  copy,
  cross,
  distance,
  distanceSq,
  dot,
  forward,
  hash32,
  length,
  lerp3,
  madd,
  normalize,
  quat,
  rotate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone } from '../core/rig'
import { ParticleKind, type ParticleQueue } from '../core/scene'
import { Action, GRAVITY, PLAYER_ID, RayHit, STEP, type World } from '../core/world'
import { TUNING } from './combat'
import type { Chunk, Rubble } from './debris'
import type { Pilot } from './pilot'
import { contactScute, ScutePatch } from './scute-wear'

const CLOSE = 10
const LIFT = 46
const RETURN = 17
const SPRING = 13
// Rebound can start before the elbow finishes folding. The stored
// tension drives the reversal; the rest of the hand path is continuous.
const REVERSE = 9
const ROLL_OFF = 5
const LIMIT = 144
const CAST = 20
const LIP = 17
// A heavy pickup can spend the early part of the stroke finishing
// the lift, but must be at the normal wrist target before roll-off.
const TAKEUP = CAST - ROLL_OFF
const YIELD = 0.7 // shell depths of give under a fully loaded claw
const GRIP = 0.24 // maximum load in body weights

// With the same peak acceleration, travel time scales as sqrt(distance).
// First sink through YIELD, then recover the full 1 + YIELD to the shoulder.
const RESET = 1 + Math.sqrt((1 + YIELD) / YIELD)

// Low ballistic solution, including a target below the wrist. The short
// root written as a quotient stays well conditioned for near-level throws.
// Out of range, use the best reach at the chosen elevation; never speed up
// to hit a distant pick or steer the projectile after it leaves the hand.
function pitch(w: World, start: V3, speed: number, out: V3, mark?: V3): V3 {
  const { aim, player } = w
  const d = sub(mark ?? aim.target, start, out)
  const range = Math.hypot(d.x, d.z)
  let yaw = aim.yaw
  let elevation = -aim.pitch
  if ((mark || aim.targetFound) && range > 0.2) {
    yaw = Math.atan2(d.x, -d.z)
    const vv = speed * speed
    const k = vv - GRAVITY * d.y
    const r2 = range * range + d.y * d.y
    const discriminant = k * k - GRAVITY * GRAVITY * r2
    if (discriminant >= 0 && k > 0) {
      const t2 = 2 * r2 / (k + Math.sqrt(discriminant))
      elevation = Math.atan2(d.y + 0.5 * GRAVITY * t2, range)
    } else elevation = Math.atan2(speed, Math.sqrt(Math.max(0, vv - 2 * GRAVITY * d.y)))
  }
  yaw = player.yaw + clamp(angleDelta(player.yaw, yaw), -1.04, 1.04)
  return scale(forward(yaw, -clamp(elevation, -1.05, 1.12), out), speed, out)
}

// The two sockets are a vertex of the posed claw and a material point of
// the actual freed body. Neither the beam pick nor an enclosing sphere can
// establish a hold. The rock stays in the ordinary sweep and pair solvers.
export class Hurl {
  readonly hook = v3()
  readonly goal = v3()
  readonly travel = v3()
  readonly normal = v3()
  private readonly from = v3()
  private readonly palmStart = v3()
  private readonly command = v3()
  private span = 0
  private readonly terminal = v3()
  private readonly launch = v3()
  private readonly mark = v3()
  private locked = false
  private bearing = 0
  private readonly shoulderHeight: number
  private strain = 0
  private brake = 0
  private parent = 0
  private hp = 0
  private shock = 0
  private readonly corner = v3()
  private readonly surface = v3()
  private grit = 0
  private loose = 0
  private spill = 0
  private readonly withdraw = v3()
  private readonly socket = v3()
  private readonly seat = { axes: [v3(), v3(), v3()], half: v3() }
  private readonly probe = new ScutePatch()
  private readonly pin = new ScutePatch()
  private recovered = 0
  private readonly inverse = quat()
  private readonly arm = v3()
  private readonly palm = v3()
  private readonly point = v3()
  private readonly delta = v3()
  private readonly direction = v3()
  private readonly ray = { origin: this.palm, direction: this.direction, range: 0 }
  private readonly hit = new RayHit()
  private last?: Chunk
  private serial = 0
  private best = 0
  private closing = 0
  private latched = -Infinity
  private drive = -Infinity
  private caught = false
  private released = false
  private tracking = false
  readonly landing = v3()
  impactTick = -Infinity
  impactEnergy = 0
  impactTarget = 0
  rivalId?: number
  missTick = -Infinity
  throwTick = -Infinity
  brokenTick = -Infinity
  claw = Bone.LeftClaw
  steer = 0
  load = 0
  curl = 0
  extension = 0
  compression = 0
  sweep = 0

  constructor(
    private readonly w: World,
    private readonly pilot: Pilot,
    private readonly rubble: Rubble,
    private readonly particles: ParticleQueue,
    private readonly owner = PLAYER_ID,
  ) {
    this.shoulderHeight = w.options.titan === 'caldera' ? 38 : 43
  }

  get threat(): boolean { return this.pilot.arsenal.counter?.threat ?? false }
  get incoming(): boolean { return this.pilot.arsenal.counter?.incoming ?? false }
  get receiving(): boolean { return this.pilot.arsenal.counter?.engaged ?? false }
  get touchTick(): number { return this.pilot.arsenal.counter?.touchTick ?? -Infinity }
  get catchTick(): number { return this.pilot.arsenal.counter?.catchTick ?? -Infinity }
  get spillTick(): number { return this.pilot.arsenal.counter?.spillTick ?? -Infinity }
  get flying(): Chunk | undefined { return this.tracking ? this.body : undefined }
  get active(): boolean { return this.pilot.rig.grasp === this }
  get winding(): boolean { return this.active && this.drive > -Infinity }
  get returning(): boolean { return this.latched > -Infinity && this.latched === this.catchTick }
  get snapReady(): boolean {
    return this.active && this.returning && !this.released && this.w.tick - this.latched < SPRING
  }
  get snapping(): boolean { return this.recovered > 0 }
  get body(): Chunk | undefined {
    const a = this.last
    return a?.id === this.serial && a.mass > 0 ? a : undefined
  }
  // Keep the identity even if impact recycled the body before next tick's
  // damage dispatch. A torn or dropped piece is still ordinary collateral.
  get projectile(): number | undefined {
    if (this.serial && this.throwTick > this.brokenTick && !this.active) return this.serial
  }
  get mass(): number { return this.body?.mass ?? 0 }
  get material(): Chunk['material'] | '' { return this.body?.material ?? '' }
  get remaining(): number {
    return !this.active ? 0 : this.caught ? Math.max(0, LIMIT + this.latched - this.w.tick) : LIMIT
  }

  private readonly offer = (a: Chunk): void => {
    if (a.sleeping || a.snag || a.immersed || a.radius < 1 || a.radius > 7 ||
        a.mass < 1 || a.mass > TUNING[this.w.options.titan].mass * 0.0034 ||
        a.material === 'glass' || a.material === 'asphalt' || a.cause.instigator !== this.owner) return
    const c = this.pilot.arsenal.contact(a.cause.id)
    if (!c || (c.move !== 'left' && c.move !== 'right')) return
    // A derailment releases trucks and a deck on the same damage receipt.
    // Only the parted cargo can take a grip, and only from a direct strike.
    if (!!a.lading !== (c.kind === 'train')) return
    if (this.pilot.poise && !a.lading && c.kind !== 'structure') return
    const { palm, point, direction, delta } = this
    const { pose } = this.pilot.rig
    const bone = c.move === 'left' ? Bone.LeftClaw : Bone.RightClaw
    const q = pose.attitude(bone)
    const inv = this.inverse
    scale(q, -1, inv)
    inv.w = q.w
    this.seat.half = a.half
    for (let j = 0; j < 3; j++) rotate(inv, a.axes[j], this.seat.axes[j])
    copy(a.position, palm)
    normalize(sub(palm, pose.pivots[bone], direction), direction)
    if (!contactScute(pose, bone, palm, direction, this.seat, this.probe)) {
      // A lip just beyond the skin can still be reached during closure.
      copy(a.position, palm)
      normalize(sub(palm, pose.pivots[bone], direction), direction)
      if (!contactScute(pose, bone, palm, direction, undefined, this.probe)) return
    }
    // Closest occupied patch of the oriented slab, not the centre of an
    // adjacent floor freed by the same rake. Do not catch across a wall.
    sub(palm, a.position, delta)
    const h = a.half, axes = a.axes
    let x = dot(delta, axes[0]), y = dot(delta, axes[1])
    if (a.lading === 'tank') {
      const r = Math.hypot(x, y)
      if (r > h.x) {
        x *= h.x / r
        y *= h.x / r
      }
    } else {
      x = clamp(x, -h.x, h.x)
      y = clamp(y, -h.y, h.y)
    }
    const z = clamp(dot(delta, axes[2]), -h.z, h.z)
    madd(a.position, axes[0], x, point)
    madd(point, axes[1], y, point)
    madd(point, axes[2], z, point)
    const gap = distance(palm, point)
    if (gap > (a.lading ? 0.38 : 2.2) || distanceSq(c.at, point) > 7.2 ** 2) return
    const score = Math.sqrt(a.mass) / (1 + 0.86 * gap)
    if (score <= this.best) return
    if (gap > 0.22) {
      this.ray.range = gap - 0.12
      scale(sub(point, palm, direction), 1 / gap, direction)
      if (this.w.raycast(this.ray, this.hit, 'architecture')) return
    }
    this.best = score
    this.last = a
    this.serial = a.id
    this.parent = a.cause.id
    this.claw = bone
    this.pin.adopt(this.probe)
    pose.unpoint(bone, palm, this.hook)
    set(this.socket, x, y, z)
    copy(c.normal, this.normal)
    copy(point, this.goal)
  }

  // The receiver has paid the full braking impulse. It now owns the same
  // body; the original launch must not record its return as a second hit.
  relinquish(): void {
    if (this.last) this.last.launch = undefined
    this.tracking = false
    this.last = undefined
    this.serial = 0
  }

  private latch(): void {
    this.tracking = this.released = this.caught = this.locked = false
    this.hp = this.w.player.hp
    this.shock = this.impactTarget = this.impactEnergy = 0
    this.impactTick = -Infinity
    this.load = this.curl = this.steer = this.bearing = this.recovered = this.extension = 0
    this.strain = this.compression = this.sweep = 0
    this.closing = this.w.tick
    this.latched = this.drive = -Infinity
    set(this.travel, 0, 0, 0)
    this.pilot.arsenal.latch()
    this.pilot.rig.grasp = this
  }

  private take(): void {
    const { arsenal } = this.pilot
    const hit = arsenal.impact
    if (hit) {
      this.best = 0
      this.rubble.nearby(hit.at, 8, this.offer)
      if (this.best > 0) return this.latch()
    }
    if (arsenal.contactOffset === 7) this.missTick = this.w.tick
  }

  // Shoulder work accelerates the slab and the striking portion of the
  // forelimb. The same speed determines the cast tangent and free flight.
  private speed(a: Chunk): number {
    const mass = TUNING[this.w.options.titan].mass
    const work = mass * GRAVITY * (0.22 + 0.61 * this.load)
    return Math.sqrt(2 * (work + this.recovered) / (a.mass + 0.0025 * mass))
  }

  // Freeze the intercept as the shoulder commits, not at release. The
  // thrower's motion is inherited by the projectile, so lead only by the
  // relative velocity during flight. Neither lock can follow a late dodge.
  private intercept(a: Chunk, start: V3): void {
    const foe = this.pilot.rig.opponent!
    const velocity = foe.world.player.velocity
    const relative = sub(velocity, this.w.player.velocity, this.delta)
    const target = madd(foe.chest, velocity, CAST * STEP, this.direction)
    if (this.snapping) {
      // A spring return has to commit early. Lead the broad lower ribs,
      // not the swaying shoulder or an outstretched intercepting arm.
      const low = foe.core.find(v => v.bone === Bone.Spine)
      if (low) madd(target, sub(low.center, foe.chest, this.arm), 0.52, target)
    }
    const speed = this.speed(a)
    copy(target, this.mark)
    for (let i = 0; i < 3; i++) {
      const d = sub(this.mark, start, this.arm)
      const k = speed * speed - GRAVITY * d.y
      const r2 = dot(d, d)
      const t = Math.sqrt(2 * r2 / Math.max(1, k + Math.sqrt(Math.max(0, k * k - GRAVITY ** 2 * r2))))
      madd(target, relative, Math.min(t, 3), this.mark)
    }
    this.locked = true
  }

  // Called after the orbit has picked and before the next arm solve. Turn
  // the whole bearing towards the requested aim while the elbow draws back.
  prepare(lock = false): void {
    if (!this.active) return
    const { w, goal, travel, point } = this
    const a = this.body
    if (!a || a.sleeping || a.immersed || !w.player.hp || this.pilot.poise?.staggered ||
        (w.run.phase !== 'playing' && w.run.phase !== 'roam')) return this.drop()
    if (!this.released && !(w.input.held & Action.Clinch)) {
      if (this.returning && w.tick - this.latched <= SPRING) {
        // Reverse while the strained tendons are still loaded. Waiting
        // lets them relax, but gives time to aim and use a full draw.
        const elapsed = w.tick - this.latched
        this.recovered = a.mass * this.pilot.arsenal.counter!.elastic * Math.exp(-elapsed * STEP * 3.5)
      }
      this.released = true
    }
    if (!this.caught) {
      add(a.position, rotate(a.rotation, this.socket, this.arm), goal)
      if (w.tick - this.closing > CLOSE) this.drop()
      return
    }
    const age = w.tick - this.latched
    // A received slab has already folded the forearm at shoulder height.
    // It can be pushed back on a compact stroke or drawn out for power.
    // Do not make it travel down to a roof and repeat the initial lift.
    const returning = this.returning
    const draw = returning ? RETURN : LIFT
    const { player: p, aim } = w
    const shift = this.claw === Bone.LeftClaw ? -1 : 1
    const broad = w.options.titan === 'caldera'
    // Taking over a profile camera can put the sight a radian to one
    // side in one tick. The loaded shoulder must turn through that arc,
    // not teleport the socket and wrench the slab out of its own claw.
    const desired = clamp(angleDelta(p.yaw, aim.yaw), -0.69, 0.69)
    const speed = this.speed(a)
    const slew = STEP * 0.46 * speed / (0.55 * (broad ? 38 : 32))
    this.bearing += clamp(desired - this.bearing, -slew, slew)
    if (!this.winding) {
      this.load = returning ? 0.4 + 0.6 * smoothstep(0, 67, age) : smoothstep(0, 74, age)
      if (this.remaining === 0 || (this.released && age >= (this.snapping ? REVERSE : draw))) this.drive = w.tick
    }
    this.curl = returning ? 1 : smoothstep(0, 9, age)
    const crest = draw + this.strain * TAKEUP
    const lift = smoothstep(0, crest, age)
    const cast = this.winding ? (w.tick - this.drive) / CAST : 0
    this.extension = smoothstep(0, 1, cast)
    let steer = lift * (shift * (0.6 - this.extension) - 0.5 * this.bearing)
    if (!lock && this.pilot.rig.opponent) {
      // Pilot normally follows the foe while gripping. Work the free-aim
      // bearing through the same planted hip turn as a steered grapple.
      const q = this.pilot.rig.opponent.world.player.position
      const bearing = Math.atan2(q.x - p.position.x, p.position.z - q.z)
      steer = lift * clamp(angleDelta(bearing, aim.yaw) / 0.48, -1, 1)
    }
    this.steer += clamp(steer - this.steer, -5 * STEP, 5 * STEP)
    const yaw = p.yaw + this.bearing * 0.55
    const short = returning ? 1 - smoothstep(0.48, 1, this.load) : 0
    const across = shift * ((broad ? 31 : 25) + 3 * this.load - 8 * short)
    const ahead = (broad ? 24 : 17) - 4 * this.load + (broad ? 6 : 1) * short
    const height = this.shoulderHeight + 4 * this.load
    const c = Math.cos(yaw), s = Math.sin(yaw)
    set(point, p.position.x + across * c + ahead * s,
      p.position.y + height, p.position.z + across * s - ahead * c)
    if (this.winding) {
      // Hermite stroke: start at rest and finish in the actual direction
      // of launch. A downward throw first brings the elbow up and over.
      const end = this.terminal
      set(end, point.x - shift * 9 * c + 14 * s, point.y - 5,
        point.z - shift * 9 * s - 14 * c)
      if (!cast && lock) this.intercept(a, end)
      if (!lock) this.locked = false
      if (cast) {
        pitch(w, end, this.speed(a), this.direction, this.locked ? this.mark : undefined)
        lerp3(point, end, this.extension, point)
        madd(point, this.direction, CAST * STEP * cast * cast * (cast - 1), point)
      }
    }
    if (this.strain && age < crest + this.brake * RESET) {
      // Receive a shell below the shoulder, yield under its momentum,
      // then stand into the draw. An early cast takes up the remaining
      // travel continuously, without queuing the throw behind the catch.
      const t = age - crest
      const sag = YIELD * smoothstep(0, this.brake, t)
      const folded = 1 - smoothstep(this.brake, this.brake * RESET, t)
      const hold = 1 - smoothstep(0, TAKEUP / CAST, cast)
      point.y -= a.size.y * this.strain * (1 + sag) * folded * hold
    }
    copy(goal, travel)
    lerp3(this.from, point, lift, goal)
    // Clear the lip in the direction from which the claw entered.
    if (!returning) madd(goal, this.withdraw, LIP * lift * (1 - lift), goal)
    if (a.lading && !returning) {
      this.carry(a, lift, speed)
      sub(goal, travel, travel)
      return
    }
    const roll = this.rollOff()
    if (roll) {
      // The outgoing tangent belongs to the centre, not the wrist. In
      // the last handspan let the fingers travel with that moving edge,
      // including its tangential speed about the centre of mass.
      const v = this.departure(a, this.direction)
      const arm = rotate(a.rotation, this.socket, this.arm)
      add(a.position, arm, point)
      add(v, cross(a.spin, arm, this.delta), v)
      // On the long drive the hand accompanies the load for a full step.
      // The short return has already absorbed part of the stroke in flexion.
      madd(point, v, returning ? 0.6 * STEP : STEP, point)
      lerp3(goal, point, roll, goal)
    }
    sub(goal, travel, travel)
  }

  // A long load can overrun the elbow even when the pin is in reach.
  // Keep the actual two-link workspace soft, then follow the command's
  // velocity rather than adding a whole turning arc to a forward cast.
  private carry(a: Chunk, lift: number, speed: number): void {
    const { goal, palmStart, command, direction, delta, point, arm, claw } = this
    const { pose } = this.pilot.rig
    const draw = smoothstep(0.42, 0.95, lift)
    if (!draw) {
      copy(goal, command)
      return
    }
    const { player } = this.w
    // Momentum relative to a full stroke of this load. Pressure lags
    // the moving shell, so the wrist stays flexed through a reversal.
    const motion = length(sub(a.velocity, player.velocity, delta))
    this.compression += 0.18 * (Math.min(1, motion / speed) - this.compression)
    this.sweep = (delta.x * Math.cos(player.yaw) + delta.z * Math.sin(player.yaw)) / Math.max(1, motion)
    // Project the *wrist*, not the hooked tooth, back into the
    // shoulder's workspace. Keep some elbow travel for the load.
    const shoulder = pose.pivots[claw - 2]
    sub(pose.pivots[claw], palmStart, delta)
    const d = length(sub(add(goal, delta, point), shoulder, point))
    // A scythe wrapped back along the forearm needs room between the
    // elbow and the rear of the load. Spend that reserve on clearance.
    const inside = smoothstep(0.45, 0.95, dot(point, delta) / Math.max(1, d * length(delta)))
    const excess = Math.max(0, d - (0.77 - 0.19 * this.compression * (1 - inside)) * this.span)
    if (excess) madd(goal, point, -draw * excess * excess / ((excess + 0.12 * this.span) * d), goal)
    // One step in metres: follow the moving command with a fraction of
    // the outstanding stretch. Trade that step for the outgoing edge
    // tangent throughout the stroke, not just the last few frames.
    sub(goal, command, direction)
    madd(direction, sub(command, palmStart, delta), 0.22, direction)
    copy(goal, command)
    const edge = rotate(a.rotation, this.socket, arm)
    const spin = cross(a.spin, edge, point)
    if (this.extension) {
      const tangent = this.departure(a, delta)
      scale(add(tangent, spin, tangent), STEP, tangent)
      lerp3(direction, tangent, this.extension, direction)
    }
    const v = scale(add(a.velocity, spin, delta), STEP, delta)
    const change = sub(direction, v, point)
    const gain = 0.46 + 0.54 * this.extension
    // Leave part of the grip for twist, contact and the final correction.
    // No impulse here: couple() still charges the actual skin motion once.
    const reserve = TUNING[this.w.options.titan].mass / a.mass *
      GRAVITY * (GRIP - 0.09 + 0.04 * this.extension) * STEP * STEP
    madd(v, change, gain / Math.sqrt(1 + dot(change, change) * (gain / reserve) ** 2), direction)
    lerp3(goal, add(palmStart, direction, direction), draw, goal)
  }

  private departure(a: Chunk, out: V3): V3 {
    pitch(this.w, a.position, this.speed(a), out, this.locked ? this.mark : undefined)
    return add(out, this.w.player.velocity, out)
  }

  private rollOff(): number {
    if (!this.winding) return 0
    const span = this.returning ? ROLL_OFF + 1 : ROLL_OFF
    const remaining = CAST - (this.w.tick - this.drive)
    return remaining < span ? smoothstep(0, span, span - remaining) : 0
  }

  // Roll the plate on its real grasp point. Gravity hangs the free end
  // below the claw; the forearm turns the long face out for the cast.
  private roll(a: Chunk, arm: V3, release: boolean): void {
    const { spin, axes, size } = a
    const k = STEP / (1 + a.radius ** 2 / 3 + dot(arm, arm))
    spin.x -= arm.z * GRAVITY * k
    spin.z += arm.x * GRAVITY * k
    if (release || size.y * 2 > Math.min(size.x, size.z)) return
    const shift = this.claw === Bone.LeftClaw ? -1 : 1
    const age = this.w.tick - this.latched
    const turn = this.winding ? (this.w.tick - this.drive) / CAST : 0
    const roll = 1.14 * smoothstep(6, this.returning ? RETURN : LIFT, age) - 1.32 * turn * turn
    const yaw = this.w.player.yaw + 0.38 * shift
    set(this.surface, Math.sin(roll) * Math.sin(yaw), Math.cos(roll), -Math.sin(roll) * Math.cos(yaw))
    const torque = cross(axes[1], this.surface, this.point)
    madd(spin, torque, STEP * 47 * this.curl, spin)
    // A spring return keeps the loaded pads closed through the forward
    // stroke. Friction arrests twist before the edge rolls off the claw.
    if (this.snapping && this.winding) {
      const grip = smoothstep(0, 0.65, turn)
      scale(spin, Math.exp(-36 * STEP * grip), spin)
    }
  }

  // A finite charge of skim coat shakes off the broken corner. Chips
  // inherit the local velocity (including the plate's rotation); powder
  // is entrained in the existing wind field rather than a drawn arc.
  private shed(a: Chunk, load: number): void {
    const airborne = this.tracking
    const available = airborne ? this.grit : this.grit - this.loose
    if (available <= 0 || load < 0.05 || this.w.tick < this.spill) return
    const { corner, surface, point, direction, particles, w } = this
    const seed = hash32(a.id ^ (w.tick * 67))
    const h = a.half
    set(corner, h.x * (seed & 1 ? 0.88 : -0.88), -h.y, h.z * ((seed >>> 16) / 32768 - 1))
    rotate(a.rotation, corner, surface)
    add(a.position, surface, point)
    add(a.velocity, cross(a.spin, surface, direction), direction)
    // Some of the broken lip stays seated against the palm until release.
    // The crumbs retain the edge velocity; fines rapidly lose it to air.
    // At speed this leaves intermittent puffs on the actual tumble, not
    // a straight tracer or a second predicted trajectory.
    const count = Math.min(available, 1 + Math.floor((airborne ? 2 : 4) * load))
    this.grit -= count
    this.spill = w.tick + 3 + ((seed >>> 2) & (airborne ? 7 : 3))
    particles.spawn(w.time, ParticleKind.Debris, point, direction, count, seed,
      airborne ? 0.24 : 0.16, 3.1, 3.2, 0.32, 1, 0xccbdac)
    scale(direction, airborne ? 0.23 : 0.33, direction)
    // Only the skim coat is in flight. Divide that finite charge between
    // the two wakes; away from the bed both faces dilute into clean air.
    // A low pass confines the wake, but never picks up pavement powder.
    const gap = point.y - w.terrain.height(point.x, point.z)
    const open = smoothstep(0, 2 * a.radius, gap)
    const coat = airborne ? count / 3 : 1
    const spread = airborne ? 2.65 - 0.66 * open : 2.1
    particles.spawn(w.time, ParticleKind.Dust, point, direction, airborne ? 2 : 1, seed ^ 0x9b149,
      1.48 + spread * load, (0.61 + 0.46 * load) * (1 - 0.32 * open), 2, 0.51,
      (0.32 + 0.32 * load) * coat * (1 - 0.33 * open), 0xe8ddce)
  }

  // The structure has dispatched its actual fracture; Rubble has not yet
  // integrated this tick. A hand can miss the freshly exposed edge or be
  // peeled off later by a collision. No position or orientation is assigned.
  couple(): void {
    const { w, pilot, palm, arm, point, delta, direction } = this
    const counter = pilot.arsenal.counter
    if (counter?.engaged) {
      const caught = counter.couple()
      if (!caught) return
      this.last = caught
      this.serial = caught.id
      this.parent = caught.cause.id
      this.claw = counter.claw
      this.pin.adopt(counter.patch)
      copy(counter.hook, this.hook)
      copy(counter.socket, this.socket)
      copy(counter.normal, this.normal)
      copy(counter.goal, this.goal)
      this.latch()
    }
    const reaching = pilot.arsenal.reaching && pilot.arsenal.rake
    if (!this.active && !reaching) return
    if (!w.player.hp || w.player.launched || pilot.poise?.staggered ||
        pilot.rig.opponent?.world.player.hp === 0) {
      if (this.active) this.drop()
      else pilot.arsenal.letGo()
      return
    }
    if (reaching) this.take()
    if (!this.active) return
    if (pilot.poise) {
      this.shock = Math.max(0, this.shock - 72 * STEP) + Math.max(0, this.hp - w.player.hp)
      this.hp = w.player.hp
    }
    const a = this.body
    if (!a || a.snag || a.sleeping || a.immersed || this.shock > 43) return this.drop()
    // The next IK pass follows this same moving tooth. Its actual
    // velocity, including finger flexion, drives the carried fragment.
    const pose = pilot.rig.pose
    this.pin.point(pose.rig, pose.skin.matrices, palm, delta)
    pose.unpoint(this.claw, palm, this.hook)
    rotate(a.rotation, this.socket, arm)
    add(a.position, arm, point)
    const slip = length(sub(palm, point, delta))
    const mass = TUNING[w.options.titan].mass
    const capacity = (mass / a.mass) * GRAVITY * GRIP * STEP
    if (!this.caught) {
      if (slip > 0.38) return
      this.caught = true
      this.latched = w.tick
      a.carriedUntil = Infinity
      a.carrier = this.owner
      copy(palm, this.goal)
      copy(palm, this.from)
      copy(palm, this.palmStart)
      copy(this.normal, this.withdraw)
      // The underside normal points at the floor. Pull a hooked lip
      // outward toward the elbow before lifting, never into that floor.
      if (this.withdraw.y < 0) {
        sub(pilot.rig.pose.pivots[this.claw - 1], palm, this.withdraw)
        this.withdraw.y = 0
        normalize(this.withdraw, this.withdraw)
      }
      if (a.lading && !this.returning) {
        const elbow = pose.rest[this.claw - 1]
        this.span = distance(pose.rest[this.claw - 2], elbow) + distance(elbow, pose.rest[this.claw])
        // Smoothstep starts at 6D/T². Include the curved pull off the
        // deck in D; once that costs half the available impulse we need
        // the full brace. Plan once so moving the sight cannot skip time.
        const rise = w.player.position.y + this.shoulderHeight - palm.y
        const demand = 6 * (rise + LIP * this.withdraw.y) / (LIFT * LIFT * STEP)
        this.strain = smoothstep(0.2, 0.5, demand / capacity)
        // Leave a third of the grip for twist and lateral steering.
        this.brake = Math.sqrt(6 * YIELD * a.size.y / (STEP * capacity * (2 / 3)))
      }
      const effort = Math.min(1, Math.sqrt(a.mass / 36))
      this.grit = a.material === 'concrete' ? Math.ceil((this.returning ? 49 : 66) * effort) : 0
      this.loose = Math.ceil(0.46 * this.grit)
      this.spill = w.tick
      if (this.returning) {
        // The closing edge seats against the keratin after the distinct,
        // lower-frequency initial blow. A spill never plays this pair.
        w.effects.sound('claw', palm, 1.05 + 0.61 * effort, 1.32 - 0.19 * effort)
        w.effects.sound(a.material === 'steel' ? 'rebar' : 'slab', point, 0.7 + 0.54 * effort, 0.8)
        w.effects.shake(palm, 0.34 * effort)
        this.load = 0.4
        this.curl = 1
      } else w.effects.sound(a.material === 'steel' ? 'rebar' : 'stress', point, 0.46 + 0.56 * effort, 0.95 - 0.27 * effort)
      w.effects.burst(a.material === 'steel' ? 'sparks' : 'chips', point, effort, this.normal)
    }
    if (slip > 3.6) return this.drop()
    const release = this.winding && w.tick - this.drive >= CAST
    if (release) {
      this.departure(a, direction)
    } else {
      // Match hand velocity, correct residual stretch with damping, then
      // remove socket rotation and pay the same half-step as Rubble.
      sub(palm, this.palmStart, direction)
      copy(palm, this.palmStart)
      lerp3(direction, delta, 0.62, direction)
      scale(direction, 1 / STEP, direction)
      sub(direction, cross(a.spin, arm, point), direction)
      direction.y += 0.5 * GRAVITY * STEP
      const roll = a.lading && !this.returning ? 0 : this.rollOff()
      if (roll) lerp3(direction, this.departure(a, point), roll, direction)
    }
    const dv = sub(direction, a.velocity, delta)
    const required = length(dv)
    // A last-instant aim change cannot exceed the fingers' remaining
    // impulse budget, even on the tick that opens the hand.
    if (required > capacity) scale(dv, capacity / required, dv)
    add(a.velocity, dv, a.velocity)
    const recoil = -a.mass / mass
    madd(w.player.velocity, dv, recoil, w.player.velocity)
    pilot.rig.load(palm, dv, recoil, this.claw)
    // The unsupported edge can rotate about the fulcrum. Resist torsion
    // while wrapping it; retain the tangential impulse on release.
    const torque = cross(arm, dv, point)
    madd(a.spin, torque, (release ? 0.18 : 0.055) / (1 + a.radius ** 2), a.spin)
    this.roll(a, arm, release)
    const rate = length(a.spin)
    scale(a.spin, Math.min(release ? 1 : 0.89, 4.8 / Math.max(0.01, rate)), a.spin)
    if (!release) return this.shed(a, Math.min(1, required / 27 + rate * 0.12))
    // An intervening hit may have kicked the load and changed its cause.
    // The final drive is a fresh impulse, not another contact from the lip.
    a.cause.id = this.parent
    a.cause.instigator = this.owner
    a.launch = copy(a.velocity, this.launch)
    a.parting = this.claw
    a.cooldown = 0
    this.throwTick = w.tick
    this.tracking = true
    this.spill = w.tick
    this.shed(a, 1)
    pilot.rig.followThrough(this, a.velocity, 0.65)
    w.effects.sound('claw', palm, 0.74 + 0.46 * this.load, 0.96 - 0.32 * this.load)
    if (this.snapping) {
      const strength = Math.min(1, Math.sqrt(this.recovered / (a.mass * 780)))
      w.effects.sound('snap', palm, 0.72 + 0.68 * strength, 0.89 + 0.20 * strength)
    }
    w.effects.shake(palm, 0.18 + Math.min(0.82, a.mass * length(a.velocity) / 2400))
    this.free()
  }

  private free(): void {
    const a = this.body
    if (a && this.caught) a.carriedUntil = this.w.tick
    this.pilot.arsenal.letGo()
    this.pilot.rig.grasp = undefined
  }

  private drop(): void {
    this.brokenTick = this.w.tick
    this.free()
  }

  observe(): void {
    if (!this.tracking) return
    const a = this.body
    const hit = this.rubble.impactBy(this.serial)
    if (hit || a?.immersed || a?.sleeping) {
      copy(hit ? hit.point : a!.position, this.landing)
      this.impactTick = this.w.tick
      this.tracking = false
      if (hit) {
        this.impactEnergy = hit.energy / 1000
        this.impactTarget = hit.target
        const load = Math.sqrt(this.impactEnergy / (this.impactEnergy + 8))
        const creature = hit.target === PLAYER_ID || hit.target === this.rivalId || hit.target === this.owner
        const cue = creature ? 'landing' : hit.material === 'steel' ? 'girder'
          : hit.material === 'wood' ? 'stress' : 'slab'
        const effects = this.w.effects
        effects.sound(cue, hit.point, (creature && this.returning ? 2.05 : 1.55) * load, 1.05 - 0.29 * load)
        // Feedback applies listener distance. Creature injury supplies its
        // own jolt when the queued impact is received on the next tick.
        if (!creature) effects.shake(hit.point, 2.6 * load)
      }
    } else if (!a || this.w.tick - this.throwTick > 300) this.tracking = false
    else if (this.grit) this.shed(a, Math.min(1, length(a.velocity) / 72))
    if (!this.tracking && a) a.launch = undefined
  }

  snapshot() {
    const a = this.body
    return {
      active: this.active, winding: this.winding, load: this.load, remaining: this.remaining,
      snapReady: this.snapReady, recovered: this.recovered,
      threat: this.threat, incoming: this.incoming, receiving: this.receiving,
      touchTick: this.touchTick, catchTick: this.catchTick, spillTick: this.spillTick,
      spillReason: this.pilot.arsenal.counter?.spillReason,
      throwTick: this.throwTick, brokenTick: this.brokenTick, missTick: this.missTick,
      impactTick: this.impactTick, impactEnergy: this.impactEnergy, impactTarget: this.impactTarget,
      claw: this.claw,
      payload: a && { id: a.id, mass: a.mass, material: a.material, position: copy(a.position), velocity: copy(a.velocity) },
    }
  }
}
