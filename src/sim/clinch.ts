import {
  clamp,
  copy,
  cross,
  distance,
  distanceSq,
  dot,
  length,
  lerp3,
  madd,
  normalize,
  scale,
  set,
  smoothstep,
  sub,
  v3,
  type V3,
} from '../core/math'
import { Bone as B } from '../core/rig'
import { Action, GRAVITY, RayHit, STEP } from '../core/world'
import type { Body, Exchange } from './exchange'
import type { Volume } from './hulls'
import type { Contact } from './strikes'

const LOAD = 39
const SLIP = 53
const CLOSE = 12
type Miss = 'miss' | 'counter' | 'brace' | 'angle'

export interface ThrowEstimate {
  bearing: number
  metres: number
  at: V3
}

function launchSpeed(up: number, work: number): number {
  return up > 3 && work > 0 ? Math.min(12, up) : 0
}

// Two material points coupled by the loaded claw. The supports, the two
// live poses and the changing distance between them determine whether a
// hold survives. Neither player is teleported or made invulnerable.
export class Clinch {
  readonly hook = v3()
  readonly goal = v3()
  private readonly skin = v3()
  private readonly entry = v3()
  private seat!: Volume
  private patch!: Volume
  private readonly predicted = v3()
  private readonly tip = v3()
  private readonly rim = v3()
  private readonly bearing = v3()
  private readonly tangent = v3()
  private readonly tooth = v3()
  private sweeping = false
  private glance = 0
  private slide = 0
  readonly normal = v3()
  readonly travel = v3()
  private planted = -Infinity
  private failure?: Miss
  private failedAt = -Infinity
  private readonly palm = v3()
  private readonly axis = v3()
  private readonly drive = v3()
  private readonly ray = { origin: this.palm, direction: v3(), range: 0, ignore: 0 }
  private readonly wall = new RayHit()
  private hp = 0
  private shock = 0
  private span = 0
  private stance = 0
  private lost = 0
  private readonly reduced: number
  claw = B.LeftClaw
  curl = 0
  steer = 0
  load = 0
  since = -Infinity
  throwTick = -Infinity
  brokenTick = -Infinity

  constructor(
    private readonly a: Body,
    private readonly b: Body,
    private readonly pair: Exchange,
  ) {
    this.reduced = 1 / (1 / a.mass + 1 / b.mass)
  }

  get active(): boolean {
    return this.a.pilot.rig.grasp === this
  }

  // Reserve a running grab until even the last live sample would fall
  // short. Use both roots and the advancing collar, not the camera pick:
  // a near wall, a brace or a turn mustn't convert a grab to a floor rip.
  get distant(): boolean {
    const { a, b } = this
    const p = a.world.player, q = b.world.player
    const dx = q.position.x - p.position.x, dz = q.position.z - p.position.z
    const x = b.chest.x - p.position.x, z = b.chest.z - p.position.z
    const vx = (q.velocity.x - p.velocity.x) * (27 * STEP)
    const vz = (q.velocity.z - p.velocity.z) * (27 * STEP)
    return Math.min(dx * dx + dz * dz, x * x + z * z,
      (dx + vx) ** 2 + (dz + vz) ** 2, (x + vx) ** 2 + (z + vz) ** 2) > 68 ** 2
  }

  get age(): number {
    return this.a.world.tick - this.since
  }

  get remaining(): number {
    return this.active ? Math.max(0, SLIP - this.age) : 0
  }

  // A captive neck can lever a live jet off its victim. The wielder
  // continues aiming against it; a shoulder or arm grip has no such leverage.
  get wrench(): number {
    if (!this.active || this.patch.bone < B.Neck || this.patch.bone > B.Jaw) return 0
    const hand = this.claw === B.LeftClaw ? -1 : 1
    // Rolling a jaw into the wrist shortens the lever. At the outside
    // stop the neck has to turn with the body, not through the forearm.
    const turn = 0.32 + 0.81 * hand * this.steer
    const lever = turn > 0 ? turn / (1 + 5 * turn) : turn
    return this.stance * smoothstep(0, 15, this.age) * hand * lever
  }

  get miss(): Miss | undefined {
    return this.a.world.tick - this.failedAt < 39 ? this.failure : undefined
  }

  private deny(why: Miss): false {
    this.failure = why
    this.failedAt = this.a.world.tick
    return false
  }

  private guarded(): boolean {
    const { pilot, world } = this.b
    const { input, player } = world
    const poise = pilot.poise!
    if (
      poise.guard <= 0.57 || poise.staggered || pilot.arsenal.active ||
      !(input.held & Action.Sprint) || input.moveForward || input.moveRight
    ) return false
    const p = this.a.world.player.position
    const x = p.x - player.position.x, z = p.z - player.position.z
    const front = x * Math.sin(player.yaw) - z * Math.cos(player.yaw)
    return front > 0.47 * Math.hypot(x, z) && poise.bearing > 0
  }

  // A reach hint is not a hit test. The ordinary moving claw must still
  // cross the actual skin, before any scenery in front of it.
  inReach(): boolean {
    const { a, b } = this
    const { player, tick, aim } = a.world
    if (a.pilot.arsenal.active || a.pilot.poise!.staggered || player.launched || b.world.player.launched ||
        a.pilot.arsenal.fraction(Action.Clinch) < 1 || tick - this.brokenTick < 24) return false
    const p = player.position
    const dx = b.chest.x - p.x, dz = b.chest.z - p.z
    const range = Math.hypot(dx, dz)
    if (range > 64 || dx * Math.sin(player.yaw) - dz * Math.cos(player.yaw) < 0.62 * range) return false
    if (this.guarded()) return false
    const { pose } = a.pilot.rig
    // Melee chooses the hand from the sight, which can be on the opposite
    // side of a turning neck from the centre of the ribcage.
    const side =
      (aim.target.x - p.x) * Math.cos(player.yaw) + (aim.target.z - p.z) * Math.sin(player.yaw)
    const shoulder = side > 2 ? B.RightUpperArm : B.LeftUpperArm
    const q = pose.pivots[shoulder]
    const reach = distance(pose.rest[shoulder], pose.rest[shoulder + 1]) +
      distance(pose.rest[shoulder + 1], pose.rest[shoulder + 2]) + 7
    let target, gap = reach
    for (const v of b.pilot.volumes) {
      // A tooth or a passing fist alone is not a useful invitation.
      if (!v.braced || v.bone >= B.LeftThigh) continue
      const d = distance(q, v.center) - v.radius
      if (d < gap) {
        gap = d
        target = v
      }
    }
    if (!target) return false
    copy(q, this.palm)
    normalize(sub(target.center, q, this.ray.direction), this.ray.direction)
    this.ray.range = Math.max(0, gap)
    return !a.world.raycast(this.ray, this.wall, 'architecture')
  }

  private reach(): void {
    const { a, b } = this
    const { arsenal, rig, poise } = a.pilot
    const { tick, input, player: p } = a.world
    const stroke = arsenal.active!
    const offset = arsenal.contactOffset
    if (!stroke.age) {
      this.failure = undefined
      // Commit the step on the current heading. The shoulder can still
      // track a crossing target, but the planted push cannot home in.
      set(this.axis, Math.sin(p.yaw), 0, -Math.cos(p.yaw))
    }
    if (this.failure) return
    if (poise!.staggered) {
      this.deny('counter')
      return
    }
    const bearing = poise!.bearing
    if (bearing) this.planted = tick
    if (offset < 0) {
      // Just the weight transfer into the sweep, never a free dash on
      // top of a sprint. A retreat or sidestep keeps full stick authority.
      if (!bearing || input.moveRight || input.moveForward < 0 || offset < -16) return
      const v = p.velocity
      const speed = dot(v, this.axis)
      if (speed < 0 || speed >= 4) return
      const push = Math.min(4 - speed, 1.6 * GRAVITY * STEP * bearing)
      madd(v, this.axis, push, v)
      const shoulder = stroke.move === 'left' ? B.LeftUpperArm : B.RightUpperArm
      rig.load(rig.pose.pivots[shoulder], this.axis, push, shoulder, false)
    } else if (!arsenal.driving) {
      // Damage dispatch follows the pair solve. Don't declare a whiff
      // until even the last live sample has had a chance to latch.
      const dx = b.chest.x - p.position.x, dz = b.chest.z - p.position.z
      const front = dx * Math.sin(p.yaw) - dz * Math.cos(p.yaw)
      this.deny(front < 0.62 * Math.hypot(dx, dz) ? 'angle' : 'miss')
      // Check the unspent swing in the shoulder, not with a shove at
      // either root. A guarded or intercepted wrist already exchanged J.
      const claw = stroke.move === 'left' ? B.LeftClaw : B.RightClaw
      for (const v of a.pilot.volumes) {
        if (v.bone !== claw) continue
        const speed = length(v.velocity)
        if (speed > 1) rig.load(v.center, v.velocity, Math.min(0.025, 1.7 / speed), claw, false)
        break
      }
    }
  }

  // The open hand can sweep more than a pad diameter in a single step.
  // Arrest that inward stroke before the compliant edge pass: otherwise
  // the leading finger can cross the collar and be pushed out the far side.
  // Only take back commanded travel; the ordinary solver still owns the
  // pad thickness, walls and motion of the other body.
  resistReach(): void {
    const { pilot } = this.a
    const { pose, opponent } = pilot.rig
    const claw = pilot.arsenal.active!.move === 'left' ? B.LeftClaw : B.RightClaw
    const { palm, normal, drive, ray } = this
    let blocked = 0
    for (const h of pilot.volumes) {
      if (h.bone !== claw) continue
      pose.surface(claw, h.rest, palm)
      if (distanceSq(h.previous, palm) <= 4 * h.radius * h.radius) continue
      sub(h.previous, palm, ray.direction)
      for (const v of opponent!.surface) {
        const d2 = distanceSq(palm, v.center)
        if (d2 >= v.radius * v.radius) continue
        normalize(sub(h.previous, v.center, normal), normal)
        const stop = Math.min(dot(ray.direction, normal), v.radius - Math.sqrt(d2))
        if (stop <= blocked) continue
        scale(normal, stop, drive)
        blocked = stop
      }
    }
    if (blocked) pose.reachArm(claw - 2, madd(pose.pivots[claw], drive, 1, palm))
  }

  private obstructed(gap: number): boolean {
    if (gap <= 0.01) return false
    const { goal, palm, ray } = this
    scale(sub(goal, palm, ray.direction), 1 / gap, ray.direction)
    ray.range = gap
    return this.a.world.raycast(ray, this.wall, 'architecture')
  }

  // The swept edge reports the FIRST crossing, often the inside of the
  // forearm. By dispatch both poses have advanced and the wrist can already
  // be wrapped around that neck. Require a real overlap of the solved hand
  // with the struck patch, not a radius of forgiveness around an elbow hit.
  private purchase(c: Contact, claw: B): boolean {
    const { a, b, goal, palm } = this
    const { pose } = a.pilot.rig
    const forearm = distance(pose.rest[claw - 1], pose.rest[claw])
    let hand: Volume | undefined, body: Volume | undefined
    let best = Infinity
    for (const h of a.pilot.volumes) {
      if (h.bone !== claw) continue
      const gap = distance(h.center, c.at) - h.radius
      if (gap > 0.7 * forearm || gap >= best) continue
      for (const v of b.pilot.volumes) {
        if (v.bone >= B.LeftThigh || distanceSq(h.center, v.center) > (h.radius + v.radius) ** 2)
          continue
        // A wrist can seat on the contiguous collar just under a jaw.
        // Never switch to a remote limb because it also grazed the rake.
        const edge = Math.abs(distance(v.center, c.at) - v.radius)
        if (edge > h.radius + 1) continue
        const score = gap + edge + (v.bone === c.part ? 0 : h.radius)
        if (score >= best) continue
        hand = h
        body = v
        best = score
      }
    }
    if (!hand || !body) return this.deny('angle')
    // The swept hit is at an earlier time than the two final skins. Seat
    // on the surface of the occupied volume, not inside its old position.
    if (distanceSq(c.at, body.center) < 1e-8) copy(c.normal, this.normal)
    else normalize(sub(c.at, body.center, this.normal), this.normal)
    // Move towards the closing wrist only within the footprint of the
    // contact. This keeps the load off the far edge of a rounded plate.
    normalize(sub(pose.pivots[claw], body.center, palm), palm)
    const arc = distance(palm, this.normal) * body.radius
    const slide = Math.min(0.34, (hand.radius * 0.5) / Math.max(0.01, arc))
    normalize(lerp3(this.normal, palm, slide, this.normal), this.normal)
    madd(body.center, this.normal, body.radius, goal)
    copy(hand.center, palm)
    if (this.obstructed(distance(palm, goal))) return this.deny('miss')
    const first = hand
    // Find the supporting pad of the *whole* claw against this tangent.
    // Pinning the heel to a collar lets a long tine bury its entire length
    // in the neck. Roll out of the swept pose over the closing interval.
    let depth = -Infinity
    for (const h of a.pilot.volumes) {
      if (h.bone !== claw) continue
      // A point already beyond the far side no longer overlaps this
      // sphere. It still has to clear the tangent on the way back out.
      const d = dot(sub(goal, h.center, palm), this.normal) + h.radius
      if (d > depth) {
        depth = d
        hand = h
      }
    }
    if (hand !== first) {
      copy(hand.center, palm)
      if (this.obstructed(distance(palm, goal))) return this.deny('miss')
    }
    this.claw = claw
    this.seat = hand
    this.patch = body
    // The long scythe can roll over the bearing if the hips keep
    // moving across it while the fingers close. Discount the transverse
    // momentum taken up by friction in a more nearly square impact.
    this.sweeping = false
    this.glance = this.slide = 0
    const left = claw === B.LeftClaw
    if (pose.rig.id === 'vesper' && pose.contactBone(claw, hand.rest) === B.Paddle + (left ? 2 : 6)) {
      const v = sub(a.world.player.velocity, b.world.player.velocity, this.drive)
      const across = Math.abs(v.x * this.normal.z - v.z * this.normal.x)
      const closing = Math.max(0, -dot(v, this.normal))
      const stroke = CLOSE * STEP / hand.radius
      this.sweeping = across * stroke > 0.5
      if (this.sweeping) {
        this.glance = smoothstep(0.25, 1.25, (across - 0.75 * closing) * stroke)
        // Bind-space landmarks on the point and raised rear margin.
        set(this.tip, left ? -12.26 : 12.36, 12.9, -8.42)
        set(this.rim, left ? -16.1 : 16.1, 16.47, -12.11)
        this.sense()
      }
    }
    // Unload the inward component of the caught stroke while curling
    // tangentially. A tine already wrapped onto the far hemisphere must
    // roll out with the wrist, not snap back through the entire collar.
    const relief = depth > 0 && depth < body.radius + hand.radius ? depth : 0
    madd(goal, this.normal, -relief, palm)
    pose.unpoint(claw, palm, this.entry)
    b.pilot.rig.pose.unpoint(body.bone, goal, this.skin)
    this.curl = smoothstep(0, CLOSE, 1)
    set(this.travel, 0, 0, 0)
    this.align()
    return true
  }

  // The same digit rolls against the same skin point. Pin its centre one
  // radius out along the live normal; a contact offset frozen in the digit
  // frame would turn through the collar as the wrist banks under it.
  private get padOffset(): number {
    return this.seat.radius * this.curl
  }

  align(): void {
    const { pose } = this.a.pilot.rig
    // A loaded rake must prioritise elbow swing over upper-arm twist
    // as soon as the fingers start bearing, not only at the final stop.
    if (this.curl === 1 || (this.sweeping && this.curl > 0.1)) pose.clinched = this.claw
    pose.surface(this.claw, this.seat.rest, this.palm)
    pose.unpoint(this.claw, this.palm, this.hook)
    lerp3(this.entry, this.hook, this.curl, this.hook)
  }

  private sense(): void {
    const { pose } = this.a.pilot.rig
    const { claw, seat, normal, bearing } = this
    const bone = pose.contactBone(claw, seat.rest)
    pose.unpoint(bone, madd(seat.center, normal, 1, bearing), bearing)
    sub(bearing, seat.rest, bearing)
  }

  // The loaded wrist has already been rebuilt for this step. Take
  // the last actual bearing in the moving digit's frame, not that free
  // pose. Let the distal joint take up play or yield at the same stop
  // as the wrist; its usual angular motor and limits still apply.
  flex(goal: number, angle: number, hinge: V3): number {
    if (!this.glance) return goal
    const { seat, bearing, tooth, tip, tangent } = this
    sub(tip, seat.rest, tooth)
    const slope = dot(cross(hinge, tooth, tangent), bearing)
    const depth = -dot(tooth, bearing) - seat.radius - 0.16
    const error = depth - (goal - angle) * slope
    return goal + this.glance * error * slope / (0.12 + slope * slope)
  }

  // The terminal scythe projects beyond its pressure pad. Roll it down
  // the curved flank instead of driving its point along the skin normal.
  // Rotate toward the shoulder, leaving the elbow room to take up load.
  bank(turn: V3): number {
    if (!this.sweeping) return 0
    const { pose, opponent } = this.a.pilot.rig
    const { claw, goal, normal, tangent, tooth, palm, seat } = this
    pose.surface(claw, seat.rest, palm)
    if (!this.glance) {
      // A pinched blade can't swing across a projecting shoulder.
      // Let the back of the hook bear against it about the same pad.
      sub(pose.surface(claw, this.rim, tooth), palm, tooth)
      madd(goal, normal, seat.radius, palm)
      madd(palm, tooth, 1, palm)
      let pressure = 0
      for (const v of opponent!.surface) {
        const d2 = distanceSq(palm, v.center)
        if (d2 >= v.radius * v.radius) continue
        const depth = v.radius - Math.sqrt(d2)
        if (depth <= pressure) continue
        pressure = depth
        normalize(sub(palm, v.center, tangent), tangent)
      }
      if (!pressure) return 0
      const slope = length(cross(tooth, tangent, turn))
      return Math.min(0.44, pressure * slope / (1 + slope * slope))
    }
    sub(pose.pivots[claw - 2], goal, tangent)
    madd(tangent, normal, -dot(normal, tangent), tangent)
    if (length(tangent) < 1) return 0
    normalize(tangent, tangent)
    sub(palm, pose.surface(claw, this.tip, tooth), tooth)
    const along = dot(tooth, normal)
    // Allow for curvature beyond the bearing. The longer the projecting
    // edge, the more its own contact moment steers the wrist turn.
    const limit = seat.radius + 0.16
    if (along <= limit) return 0
    madd(tooth, normal, -along, palm)
    normalize(madd(tangent, palm, 1 / length(tooth), tangent), tangent)
    const across = dot(tooth, tangent)
    cross(normal, tangent, turn)
    const arc = Math.acos(limit / Math.hypot(along, across)) - Math.atan2(across, along)
    // On a deep rake the leading point is still coming round the far
    // side. Don't spend its return stroke twisting across the collar.
    const gap = distance(seat.center, goal) - seat.radius
    return this.glance * Math.min(0.65, arc) * (1 - smoothstep(0, this.patch.radius, gap))
  }

  // The elbow can still swivel around the shoulder-wrist chord with
  // both links fixed. Don't use a forearm contact to pry up the pad.
  clearance(chord: V3): number {
    if (!this.glance) return 0
    const { pose, opponent } = this.a.pilot.rig
    const { palm, tooth, tangent, drive, claw } = this
    const shoulder = pose.pivots[claw - 2]
    normalize(chord, chord)
    let angle = 0
    for (const arm of this.a.pilot.volumes) {
      if (arm.bone !== claw - 1) continue
      pose.surface(arm.bone, arm.rest, palm)
      sub(palm, shoulder, tooth)
      madd(tooth, chord, -dot(chord, tooth), tooth)
      cross(chord, tooth, tangent)
      for (const v of opponent!.surface) {
        const r = arm.radius + v.radius + 0.18
        const depth = r * r - distanceSq(palm, v.center)
        if (depth <= 0) continue
        sub(v.center, shoulder, drive)
        const a = dot(tooth, drive), b = -dot(tangent, drive)
        const span = Math.hypot(a, b)
        if (span < 0.01) continue
        const arc = Math.acos(Math.max(-1, (a - 0.5 * depth) / span)) - Math.atan2(Math.abs(b), a)
        if (arc > Math.abs(angle)) angle = Math.sign(b) * arc
      }
    }
    // The collar is an obstacle regardless of the wrist roll. Limit
    // the swivel only after selecting the tightest clearance.
    return clamp(angle, -0.72, 0.72)
  }

  // When adjacent plates close on the bearing, let it roll along the
  // occupied patch. Stop at one pad radius: a squeeze cannot tow a loose
  // hand to another link or buy unlimited travel across the neck.
  private roll(): void {
    const { seat, patch, goal, normal, tangent, tooth, drive } = this
    const stroke = seat.radius - this.slide
    if (stroke <= 0) return
    madd(goal, normal, seat.radius, tooth)
    let pressure = 0
    for (const v of this.a.pilot.rig.opponent!.surface) {
      if (v === patch) continue
      const r = v.radius + seat.radius
      const d2 = distanceSq(v.center, tooth)
      if (d2 >= r * r) continue
      const depth = r - Math.sqrt(d2)
      if (depth <= pressure) continue
      normalize(sub(tooth, v.center, drive), drive)
      madd(drive, normal, -dot(normal, drive), drive)
      if (length(drive) < 0.1) continue
      pressure = depth
      copy(drive, tangent)
    }
    if (!pressure) return
    const slope = length(tangent)
    const slip = Math.min(stroke, 6 * STEP, pressure * slope / (0.045 + slope * slope))
    this.slide += slip
    madd(normal, tangent, slip / (slope * patch.radius), normal)
    normalize(normal, normal)
    madd(patch.center, normal, patch.radius, goal)
    this.b.pilot.rig.pose.unpoint(patch.bone, goal, this.skin)
  }

  // Lead the patch and pad by the same step, or contact pressure will
  // reject the reaching fingers against the previous pose of the skin.
  leadPad(target: V3, lead: number): void {
    madd(this.patch.center, this.travel, lead, this.predicted)
    madd(target, this.normal, this.padOffset, target)
  }

  surfaceCenter(v: Volume) {
    return v === this.patch ? this.predicted : v.center
  }

  catch(c: Contact): boolean {
    const { a, b } = this
    const { player, tick, effects } = a.world
    const victim = b.world.player
    if (this.failure || c.kind !== 'player' || (c.move !== 'left' && c.move !== 'right') ||
        !player.hp || !victim.hp) return false
    if (a.pilot.poise!.staggered || player.launched) return this.deny('counter')
    // A running step may briefly unload both feet. It can close the
    // fingers on momentum but supplies no drive until the next plant.
    if (victim.launched || tick - this.planted > 3) return this.deny('miss')
    if (c.part >= B.LeftThigh) return this.deny('angle')
    if (this.guarded()) {
      effects.sound('scrape', c.at, 0.86, 0.82)
      return this.deny('brace')
    }
    const claw = c.move === 'left' ? B.LeftClaw : B.RightClaw
    if (!this.purchase(c, claw)) return false
    this.span = Math.hypot(player.position.x - victim.position.x, player.position.z - victim.position.z)
    this.since = tick
    this.hp = player.hp
    this.steer = this.load = this.lost = this.shock = 0
    this.stance = a.pilot.poise!.bearing
    a.pilot.arsenal.latch()
    a.pilot.rig.grasp = this
    a.pilot.poise!.engage(this, false)
    b.pilot.poise!.engage(this, true)
    const n = scale(c.normal, -1, this.axis)
    const j = this.pair.resolve(a, b, claw, c.part, c.at, n, c.closing, 0.032, c.relative)
    b.pilot.injure(c.at, Math.min(31, 0.13 * j * c.closing / b.mass))
    effects.sound('chitin', c.at, 1.12, 0.73)
    effects.shake(c.at, 0.52)
    return true
  }

  // Solve after both pilots. The targeting arm follows this point on the
  // next pose, not an extrapolated root or a frozen shoulder in world space.
  step(): void {
    const { arsenal, poise } = this.a.pilot
    if (arsenal.reaching) {
      if (!arsenal.rake) return this.reach()
      if (!arsenal.active!.age) this.failure = undefined
      if (poise!.staggered) {
        this.deny('counter')
        arsenal.letGo()
      }
      return
    }
    if (!this.active) return
    const { a, b, drive: j, goal, axis: n } = this
    const { tick, input, player: p } = a.world
    const q = b.world.player
    copy(goal, this.travel)
    b.pilot.rig.pose.point(this.patch.bone, this.skin, goal)
    normalize(sub(goal, this.patch.center, this.normal), this.normal)
    const stance = a.pilot.poise!.bearing
    if (this.sweeping) {
      const grip = smoothstep(0.8, 1, this.curl)
      if (grip) {
        this.roll()
        copy(this.patch.center, this.predicted)
        a.pilot.pressGrip(this.seat, goal, this.normal, Math.min(stance, this.stance) * grip)
      }
      this.sense()
    }
    sub(goal, this.travel, this.travel)
    a.pilot.rig.pose.point(this.claw, this.hook, this.palm)
    madd(this.palm, this.normal, -this.padOffset, this.palm)
    const stretch = distance(this.palm, goal)
    const release = this.remaining === 0 || (this.age >= CLOSE - 1 && !(input.held & Action.Clinch))
    // The elbow cannot take over from an open palm. Allow brief solver
    // separation while replanting, but not a launch through open air.
    const loose = this.age >= CLOSE - 1 &&
      distanceSq(this.seat.center, goal) > (this.seat.radius + 1.5) ** 2
    const slip = loose || stretch > 6 || stance === 0
    this.lost = slip ? this.lost + 1 : 0
    // A sharp counter can tear the grip loose; slow heat still drains
    // both health and footing, without counting as a single hammer blow.
    this.shock = Math.max(0, this.shock - 72 * STEP) + Math.max(0, this.hp - p.hp)
    this.hp = p.hp
    if (!p.hp || !q.hp || this.shock > 43 || a.pilot.poise!.staggered ||
        this.lost > 5 || stretch > 11 || (release && slip) || this.obstructed(stretch)) {
      this.brokenTick = tick
      this.release()
      return
    }
    this.stance += (stance - this.stance) * 0.12
    this.load = smoothstep(0, LOAD, this.age)
    this.steer += clamp(input.moveRight - this.steer, -0.084, 0.084)
    const dx = q.position.x - p.position.x, dz = q.position.z - p.position.z
    const range = Math.hypot(dx, dz)
    if (range < 0.1) set(n, Math.sin(p.yaw), 0, -Math.cos(p.yaw))
    else set(n, dx / range, 0, dz / range)
    if (release) {
      this.throw(n.x, n.z, stretch)
      this.release()
      return
    }
    // A compliant distance joint with tangential drive from the hips.
    // Bound force by loaded body weight, not the number of contact points.
    const vx = q.velocity.x - p.velocity.x, vz = q.velocity.z - p.velocity.z
    const radial = vx * n.x + vz * n.z
    const slipSpeed = vz * n.x - vx * n.z
    const force = (this.span - 3.5 * this.load - range) * 44 - 12 * radial
    const turn = (this.steer * this.load * 11 - slipSpeed) * 6
    // Once seated, the actual miss of the two skins also loads the joint.
    // The forearm draws back a slipping patch; a trapped wrist cannot
    // exert more force just because the pose solver ran out of travel.
    const pull = this.curl * 38
    set(
      j,
      force * n.x - turn * n.z + pull * (this.palm.x - goal.x),
      pull * (this.palm.y - goal.y),
      force * n.z + turn * n.x + pull * (this.palm.z - goal.z),
    )
    const cap = a.mass * GRAVITY * (0.48 + 1.24 * stance)
    scale(j, STEP * Math.min(this.reduced, cap / Math.max(0.01, length(j))), j)
    this.pair.couple(a, b, this.claw, this.patch.bone, this.palm, goal, j)
    if (this.age < CLOSE) this.curl = smoothstep(0, CLOSE, this.age + 1)
  }

  private impulse(nx: number, nz: number, stretch: number, j: V3): number {
    const { a, b, load, stance, goal } = this
    const { player } = a.world
    const angle = this.steer * (0.66 + 0.54 * load)
    const c = Math.cos(angle), s = Math.sin(angle)
    // The outside foot supplies part of the reaction. Compute J from
    // available positive work and reduced mass, including the unbraced
    // recoil. A light animal cannot launch a heavier one as far.
    const lever = clamp((goal.y - player.position.y) / 37, 0.61, 1.14)
    // Take up the residual play in the wrist under a rising load. Split
    // that lost travel between bodies according to their inverse masses.
    const slack = 0.5 * stretch * load * (this.reduced / a.mass)
    const arc = (4.6 + 17.5 * load) * (0.43 + 0.57 * stance) * lever - slack
    const purchase = Math.min(stance, a.pilot.poise!.bearing)
    const friction = a.mass * GRAVITY * (0.32 + Math.min(LOAD, this.age) * STEP) * purchase
    const support = Math.min(0.74 * purchase, friction / Math.sqrt(2 * a.mass * GRAVITY * arc * b.mass))
    const reduced = 1 / (1 / b.mass + (1 - support) ** 2 / a.mass)
    const work = a.mass * GRAVITY * arc
    const impulse = Math.sqrt(2 * work * reduced)
    const lift = load * (0.24 + 0.25 * stance) * (1 - 0.24 * Math.abs(this.steer))
    set(j, nx * c - nz * s, lift, nz * c + nx * s)
    scale(j, impulse / length(j), j)
    return support
  }

  // Show a bearing as soon as the wrist can release, but no landing
  // distance for a grounded shove. Do not aim through a slip or guard.
  forecast(out: ThrowEstimate): ThrowEstimate | undefined {
    const { b } = this
    const { player, terrain, structures } = b.world
    const { position: p, velocity: v } = player
    let vx = v.x, vy = v.y, vz = v.z
    if (this.active) {
      if (this.age < CLOSE - 1 || this.lost || b.pilot.poise!.guard > 0) return
      const j = out.at
      this.impulse(this.axis.x, this.axis.z, distance(this.palm, this.goal), j)
      const k = 1 / b.mass
      vx += k * j.x
      vz += k * j.z
      vy = launchSpeed(k * j.y, j.x * vx + j.y * v.y + j.z * vz)
    } else if (!player.launched || b.pilot.poise!.wallTick >= this.throwTick) return
    if (vx * vx + vz * vz < 0.01) return
    out.bearing = Math.atan2(vx, -vz)
    out.metres = 0
    if (!vy && !player.launched) return out

    // Semi-implicit gravity: y(n) = y0 + n·dt·(vy − (n+1)·g·dt/2).
    // Refine the level-ground intercept against the street/roof below
    // the descending arc. Once released, use live velocity after contacts.
    const up = vy - GRAVITY * STEP * 0.5
    const top = p.y + Math.max(0, up) ** 2 / (2 * GRAVITY)
    let y = Math.max(terrain.height(p.x, p.z), structures.bearingHeight(p.x, p.z, top))
    for (let i = 0; i < 3; i++) {
      const d = up * up + 2 * GRAVITY * (p.y - y)
      if (d < 0) break
      const time = Math.ceil((up + Math.sqrt(d)) / (GRAVITY * STEP)) * STEP
      if (time <= 0) break
      const x = p.x + vx * time, z = p.z + vz * time
      const bed = Math.max(terrain.height(x, z), structures.bearingHeight(x, z, top))
      if (Math.abs(bed - y) < 0.1) {
        set(out.at, x, bed, z)
        out.metres = Math.hypot(vx, vz) * time
        break
      }
      y = bed
    }
    return out
  }

  private throw(nx: number, nz: number, stretch: number): void {
    const { a, b, load, goal, drive: j } = this
    const { player, tick, effects } = a.world
    const victim = b.world.player
    const support = this.impulse(nx, nz, stretch, j)
    this.pair.couple(a, b, this.claw, this.patch.bone, this.palm, goal, j)
    a.pilot.poise!.pushOff(j, support / a.mass, 'grip')
    const caught = b.pilot.poise!.hit(goal, this.patch.bone, j, 1 / b.mass, player.position)
    const share = (1 - caught) / b.mass
    const up = launchSpeed(j.y * share, dot(j, victim.velocity))
    if (up) {
      victim.launched = true
      victim.velocity.y = up
      b.pilot.poise!.flight.launch(goal, j, share)
    }
    a.pilot.rig.followThrough(this, j, share)
    this.throwTick = tick
    effects.sound('scrape', this.palm, 0.86, 0.71)
    effects.sound('chitin', goal, 0.93 + 0.28 * load, 0.61)
    effects.shake(goal, 0.65 + 0.96 * load)
  }

  release(): void {
    this.a.pilot.rig.pose.clinched = undefined
    this.a.pilot.rig.grasp = undefined
    this.a.pilot.arsenal.letGo()
  }
}
