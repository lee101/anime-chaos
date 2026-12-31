import {
  add, clamp, copy, cross, distance, distanceSq, dot, length, lengthSq, madd, rotate,
  scale, set, smoothstep, sub, v3,
} from '../core/math'
import { Bone } from '../core/rig'
import { Action, GRAVITY, PLAYER_ID, STEP, type World } from '../core/world'
import { TUNING } from './combat'
import type { Chunk } from './debris'
import type { Hurl } from './hurl'
import type { Pilot } from './pilot'
import { Rake } from './rake'
import { ScutePatch, scoreScute } from './scute-wear'

type Spill = 'released' | 'interrupted' | 'blocked' | 'crossed' | 'angle' | 'slipped' | 'footing'

// A catch is two separate events. The hand can reach the flight lane but
// fail to keep the same material patch on the turning slab as the elbow
// yields. Only a completed arrest can start a new throw.
export class Counter {
  readonly grip = new Rake()
  readonly hook = v3()
  readonly socket = v3()
  readonly normal = v3()
  readonly goal = v3()
  readonly point = v3()
  readonly patch = new ScutePatch()
  private readonly arm = v3()
  private readonly relative = v3()
  private readonly previous = v3()
  private readonly delta = v3()
  private readonly meet = v3()
  private readonly mass: number
  private readonly broad: boolean
  private shot?: Chunk
  private id = 0
  private start = 0
  private stop = 0
  private work = 0
  private room = 0
  private purchase = 0
  private reach = 0
  private closing = 0
  private flexion = 0
  private bias = 0
  private touched = false
  claw = Bone.LeftClaw
  touchTick = -Infinity
  catchTick = -Infinity
  spillTick = -Infinity
  spillBrake?: number
  spillReason?: Spill

  constructor(
    private readonly w: World,
    private readonly pilot: Pilot,
    private readonly source: Hurl,
  ) {
    this.mass = TUNING[w.options.titan].mass
    this.broad = w.options.titan === 'caldera'
  }

  get engaged(): boolean { return !!this.shot }
  get load(): Chunk | undefined { return this.touched ? this.shot : undefined }
  get closure(): number {
    return this.touched ? smoothstep(this.touchTick, this.stop - 2, this.w.tick) : 0
  }

  // Only work stored during the last braking stroke can be returned. A
  // shearing grip stores less than a square catch on a planted leg.
  get elastic(): number {
    return 0.5 * this.closing ** 2 * this.purchase * (this.broad ? 0.36 : 0.56)
  }
  get left(): boolean { return this.claw === Bone.LeftClaw }

  // The warning belongs to the incoming object, not the shooter's next
  // move. Project relative to the moving receiver, including a late dodge.
  get threat(): boolean {
    const a = this.source.flying
    if (!a || this.touched || this.w.run.phase !== 'playing') return false
    const { player: p } = this.w
    const x = a.position.x - p.position.x, z = a.position.z - p.position.z
    const u = a.velocity.x - p.velocity.x, v = a.velocity.z - p.velocity.z
    const t = -(x * u + z * v) / Math.max(1, u * u + v * v)
    if (t <= 0 || t > 2.6) return false
    const y = a.position.y - p.position.y + (a.velocity.y - 0.5 * GRAVITY * t) * t
    return y > -a.radius && y < 68 &&
      (x + u * t) ** 2 + (z + v * t) ** 2 < (a.radius + (this.broad ? 35 : 26)) ** 2
  }

  private get available(): boolean {
    const { arsenal, poise } = this.pilot
    return !arsenal.active && !poise?.staggered && !this.w.player.launched &&
      arsenal.fraction(Action.Clinch) === 1
  }

  // The forward cast has committed but there is no ballistic path yet.
  // A held press can prepare for it. Don't take a close grapple away, or
  // invite a catch behind the back or against an excessively heavy slab.
  get windup(): boolean {
    if (!this.source.winding || !this.available || !this.pilot.arsenal.raking) return false
    const a = this.source.body
    if (!a || a.mass > this.mass * 0.0034) return false
    const p = this.w.player
    const x = a.position.x - p.position.x, z = a.position.z - p.position.z
    return x * Math.sin(p.yaw) - z * Math.cos(p.yaw) > Math.hypot(x, z) * 0.65
  }

  get incoming(): boolean {
    return this.threat && this.available &&
      this.plan(this.source.flying!, true, false) >= (this.broad ? 20 : 12) * STEP
  }

  // Intersect the arc with the working shell of either arm. Only the
  // forward cap is usable. Aim the hand; never steer the projectile.
  private plan(a: Chunk, select: boolean, commit = true): number {
    const { player: p } = this.w
    const { pose } = this.pilot.rig
    const s = Math.sin(p.yaw), c = Math.cos(p.yaw)
    const v = sub(a.velocity, p.velocity, this.relative)
    const speed = v.z * c - v.x * s
    if (speed < 12 || a.mass > this.mass * 0.0034) return -1
    let best = -Infinity, time = -1
    for (let i = 0; i < 2; i++) {
      const bone = i ? Bone.RightClaw : Bone.LeftClaw
      if (!select && bone !== this.claw) continue
      const q = pose.pivots[bone - 2]
      const span = distance(pose.rest[bone - 2], pose.rest[bone - 1]) +
        distance(pose.rest[bone - 1], pose.rest[bone])
      const shell = (this.broad ? 0.87 : 0.83) * span +
        distance(this.pilot.rig.pad(bone), pose.rest[bone])
      const dx = a.position.x - q.x, dz = a.position.z - q.z
      const front = dx * s - dz * c
      if (front < span * 0.28) continue
      // A crossing shot can move farther sideways than forward. Iterating
      // on depth alone alternates between the front and back of the arm.
      // Intersect the path with the shoulder sphere instead. First solve
      // on the horizontal plane, then restore the height of the arc at
      // entry. Each tilted chord is tangent to the trajectory at t.
      const planar = v.x * v.x + v.z * v.z
      const approach = -(dx * v.x + dz * v.z)
      const offset = dx * v.z - dz * v.x
      const chord = planar * shell * shell - offset * offset
      if (chord < 0) continue
      let t = (approach - Math.sqrt(chord)) / planar
      if (t > 2) continue
      const dy = a.position.y - q.y
      for (let j = 0; j < 2; j++) {
        const y = dy + 0.5 * GRAVITY * t * t
        const vy = v.y - GRAVITY * t
        const u = approach - y * vy, vv = planar + vy * vy
        const h = dx * dx + dz * dz + y * y - shell * shell
        t = (u - Math.sqrt(Math.max(0, u * u - vv * h))) / vv
      }
      if (t > 2 || t < -0.28) continue
      const side = (dx + v.x * t) * c + (dz + v.z * t) * s
      const h = dy + (v.y - 0.5 * GRAVITY * t) * t
      const miss = side * side + h * h
      const depth = front - speed * t
      if (depth < 0.4 * shell || miss + depth * depth > shell * shell + 0.01) continue
      const score = -miss - 0.08 * (t * speed) ** 2
      if (score <= best) continue
      best = score
      if (commit) {
        this.claw = bone
        this.reach = span
      }
      time = t
    }
    if (commit && time > -1) {
      const t = Math.max(0, time)
      madd(a.position, v, t, this.meet)
      this.meet.y -= 0.5 * GRAVITY * t * t
    }
    return time
  }

  open(): boolean {
    const a = this.source.flying
    if (!a || !this.threat || this.plan(a, true) < 0) return false
    this.shot = a
    this.id = a.id
    this.start = this.w.tick
    this.touched = false
    this.work = this.room = this.purchase = this.closing = 0
    this.grip.coil = 0
    this.pilot.rig.pose.point(this.claw, this.pilot.rig.pad(this.claw), this.previous)
    return true
  }

  // During the reach, the pressure sphere is only a broad phase for this
  // one claw and this one projectile. The actual skinned triangles below
  // own the contact. All other limbs, buildings and rubble are still solid.
  probing(a: Chunk, id: number, part: number): boolean {
    return a === this.shot && a.id === this.id && id === PLAYER_ID &&
      part === this.claw && !this.touched
  }

  // The grip has opened. The arm still occupies space, but its
  // motor is returning to rest, not driving a second blow into this slab.
  withdrawing(a: Chunk): boolean {
    return a.id === this.id && this.spillTick >= this.start &&
      this.spillBrake !== undefined && this.pilot.arsenal.releasing
  }

  get brace(): number {
    if (!this.shot) return 0
    if (this.touched) return 0.16 + (this.broad ? 0.43 : 0.68) * this.work * this.closure
    return 0.16 * smoothstep(0, 18, this.w.tick - this.start)
  }

  guide(): void {
    const a = this.shot!
    const { rig } = this.pilot
    const { pose } = rig
    if (this.touched) {
      add(a.position, rotate(a.rotation, this.socket, this.arm), this.goal)
      this.grip.place(pose, this.claw, this.hook, this.goal)
    } else {
      this.plan(a, false)
      const age = this.w.tick - this.start
      const reach = smoothstep(0, this.broad ? 26 : 19, age)
      this.grip.place(pose, this.claw, rig.pad(this.claw), this.meet, reach)
    }
  }

  private spill(reason: Spill): undefined {
    const a = this.shot!
    this.spillReason = reason
    this.spillBrake = undefined
    if (this.touched && a.id === this.id) {
      // Measure now, before the dropped piece can hit a body or the road.
      // Lost closing speed is not the same as avoided damage.
      const speed = distance(this.w.player.velocity, a.velocity)
      this.spillBrake = Math.floor(100 * Math.max(0, 1 - speed / this.closing))
      a.carriedUntil = this.w.tick
      this.w.effects.sound('scrape', a.position, 0.48 + this.work * 0.51, 0.78)
    }
    this.shot = undefined
    this.touched = false
    this.spillTick = this.w.tick
    this.pilot.arsenal.letGo()
  }

  private touch(a: Chunk): boolean {
    const { w, pilot, claw, point, arm, normal, previous, patch, relative } = this
    const { pose } = pilot.rig
    pose.point(claw, pilot.rig.pad(claw), point)
    scale(sub(point, previous, relative), 1 / STEP, relative)
    copy(point, previous)
    if (distanceSq(a.position, point) > (a.radius + 6) ** 2) return false
    sub(relative, a.velocity, normal)
    if (!patch.strike(pose, claw, a, point, normal)) return false
    sub(point, a.position, arm)
    const speed = length(sub(w.player.velocity, a.velocity, relative))
    if (speed < 12) return false
    const approach = dot(relative, normal)
    const facing = approach / speed
    const closing = approach - dot(cross(a.spin, arm, this.delta), normal)
    if (closing < 4 || facing < 0.21) return false
    const weight = pilot.poise!.bearing
    const extension = distance(point, pose.pivots[claw - 2]) / this.reach
    const stroke = this.reach * clamp(extension - 0.62, 0.08, this.broad ? 0.24 : 0.38)
    // The long lever buys room to brake. Off-axis contact spends that
    // room skidding and twisting instead of folding the forearm.
    const alignment = 1 - 0.42 * lengthSq(cross(arm, relative, this.delta)) /
      (a.radius ** 2 * speed ** 2)
    this.closing = speed
    this.touchTick = w.tick
    this.stop = w.tick + Math.round(clamp(2 * stroke / (speed * STEP), 5, 22))
    this.work = Math.min(1, Math.sqrt(0.5 * a.mass * speed ** 2 / 88000))
    this.touched = true
    this.room = stroke * 1.18
    this.purchase = (0.45 + 0.55 * weight) * alignment * (0.58 + 0.42 * facing)
    // A long scythe yields first and progressively loads its tendons.
    // A knuckle-walker arrests sooner through the short, planted strut.
    this.flexion = (this.broad ? 0.29 : 0.54) * (0.58 + 0.42 * this.purchase)
    this.bias = this.broad ? -0.31 * weight : clamp(0.29 - 0.25 * extension, 0.04, 0.23)
    this.grip.coil = 0
    set(this.socket, dot(arm, a.axes[0]), dot(arm, a.axes[1]), dot(arm, a.axes[2]))
    pose.unpoint(claw, point, this.hook)
    copy(point, this.goal)
    a.carrier = PLAYER_ID
    a.parting = 0
    w.effects.sound('chitin', point, 0.88 + 0.81 * this.work, 0.89 - 0.23 * this.work)
    w.effects.burst(a.material === 'steel' ? 'sparks' : 'chips', point, this.work, normal)
    w.effects.shake(point, 0.84 * this.work)
    return true
  }

  // Remaining integral of the force curve 1 + c(6u(1-u)-1) + b(2u-1).
  // Spend a fraction of *remaining relative velocity*. If the force cap
  // clips the requested impulse, we carry that deficit to the next tick.
  private residual(u: number): number {
    return (1 - u) * (1 + u * (this.bias + this.flexion * (1 - 2 * u)))
  }

  // Called once immediately before integration. Fold over a finite stroke,
  // sharing equal and opposite momentum. A shock can peel the joint or
  // exhaust the available braking distance. Never assign a world pose.
  couple(): Chunk | undefined {
    const { w, pilot, shot: a, delta, arm, claw, point } = this
    if (!a) return
    const { player: p, tick } = w
    if (a !== this.source.flying || a.id !== this.id || a.immersed || a.snag)
      return this.spill('blocked')
    if (!p.hp || p.launched || pilot.poise!.staggered || w.run.phase !== 'playing' ||
        !pilot.rig.opponent!.world.player.hp) return this.spill('interrupted')
    if (!(w.input.held & Action.Clinch)) return this.spill('released')
    if (!this.touched && !this.touch(a)) {
      if (this.plan(a, false) === -1) {
        const d = sub(a.position, pilot.rig.pose.pivots[claw - 2], delta)
        const v = sub(a.velocity, p.velocity, this.relative)
        this.spill(dot(d, v) >= 0 ? 'crossed' : 'angle')
      }
      return
    }
    const pose = pilot.rig.pose
    this.patch.point(pose.rig, pose.skin.matrices, point, this.relative)
    pose.unpoint(claw, point, this.hook)
    add(a.position, rotate(a.rotation, this.socket, arm), this.goal)
    const slip = distance(point, this.goal)
    if (slip > 0.46 + this.purchase || this.room < -0.32) return this.spill('slipped')
    const ratio = a.mass / this.mass
    const speed = length(sub(p.velocity, a.velocity, delta))
    if (tick >= this.stop) {
      if (!pilot.poise!.bearing) return this.spill('footing')
      if (speed > 3.2 || slip > 0.38) return this.spill('slipped')
      this.catchTick = tick
      this.source.relinquish()
      this.touched = false
      this.shot = undefined
      return a
    }
    const cap = GRAVITY * 0.054 * this.purchase * STEP / ratio
    const span = this.stop - this.touchTick
    const elapsed = tick - this.touchTick
    const demand = 1 - this.residual((elapsed + 1) / span) / this.residual(elapsed / span)
    const fraction = Math.min(cap / speed, demand / (1 + ratio))
    scale(delta, fraction, delta)
    delta.y += GRAVITY * STEP
    madd(p.velocity, delta, -ratio, p.velocity)
    pilot.rig.load(point, delta, -ratio, claw)
    add(a.velocity, delta, a.velocity)
    // Tangential work spins the far end away from a poorly seated patch.
    const torque = cross(arm, delta, this.relative)
    madd(a.spin, torque, 0.12 / (1 + a.radius ** 2), a.spin)
    scale(a.spin, Math.exp(-STEP * 15 * this.purchase), a.spin)
    this.room -= STEP * speed * (1 - 0.5 * fraction)
    a.carriedUntil = tick + 2
    if (tick === this.touchTick && this.work > 0.25) {
      scoreScute(pose, this.patch.site, this.patch.normal, this.socket, a.radius,
        0.025 * a.mass * this.closing ** 2, w.time)
    }
    return
  }
}
