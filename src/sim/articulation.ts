import {
  angleDelta,
  axisAngle,
  clamp,
  copy,
  cross,
  distance,
  dot,
  length,
  lerp3,
  madd,
  quat,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { GRAVITY, STEP } from '../core/world'
import type { PlayerState, Titan, World } from '../core/world'
import type { Clinch } from './clinch'
import { TUNING, type Animal, type Move } from './combat'
import type { Volume } from './hulls'
import type { Hurl } from './hurl'
import type { Melee } from './melee'
import type { Pose } from './pose'
import { Talons } from './talons'
import { gather } from './throw-stance'

export interface Opponent {
  readonly world: World
  readonly core: readonly Volume[]
  readonly surface: readonly Volume[]
  readonly chest: Readonly<V3>
}

// A grounded angular mode. Impulses add velocity rather than overwriting
// pose, so opposing blows can cancel and recovery survives a change of move.
class Yield {
  private readonly velocity = v3()
  readonly angle = v3()
  private moving = false

  kick(moment: V3, gain: number): void {
    const u = madd(this.velocity, moment, gain, this.velocity)
    const rate = length(u)
    if (rate > 3.2) scale(u, 3.2 / rate, u)
    this.moving = true
  }

  step(frequency: number): void {
    if (!this.moving) return
    const { angle: q, velocity: u } = this
    madd(u, q, -frequency * frequency * STEP, u)
    scale(u, 1 - 1.32 * frequency * STEP, u)
    madd(q, u, STEP, q)
    if (dot(q, q) + dot(u, u) < 1e-7) {
      set(q, 0, 0, 0)
      set(u, 0, 0, 0)
      this.moving = false
    }
  }
}

// Meet the useful portion of the cutting edge, not the root of the hand.
// The end of the hull is the extreme tip, which would shorten every rake.
function blade(parts: Volume[]): Volume {
  const tip = parts[parts.length - 1]
  for (let i = parts.length - 2; i >= 0; --i) {
    const v = parts[i]
    if (v.bone !== tip.bone) break
    if (distance(v.rest, tip.rest) > 4) return v
  }
  return tip
}

// Applies after the gait and before contact sweeps. Both skinning and all
// queries (including the mouth trace) see these same corrected bone frames.
export class Articulation {
  opponent?: Opponent
  grasp?: Clinch | Hurl
  readonly brush = { at: v3(), normal: v3(), speed: 0, bone: B.Pelvis, part: B.Pelvis }
  readonly impact = { at: v3(), velocity: v3(), speed: 0 }
  private readonly ribs = new Yield()
  private readonly flexure = v3()
  private readonly neck = new Yield()
  private readonly left = new Yield()
  private readonly right = new Yield()
  private readonly port: Volume
  private readonly starboard: Volume
  private readonly club: Volume
  private readonly rate: number
  private readonly target = v3()
  private readonly delta = v3()
  private readonly point = v3()
  private readonly axis = v3()
  private readonly turn = quat()
  private tracking = false
  private acquired = 0
  private gaze = 0
  private yawSpeed = 0
  private spin = 0
  private release?: Clinch
  private readonly departure = v3()
  private readonly exit = v3()
  private draw = 0
  private cast = 0
  private pull = 0
  private shoulder = 0
  private hinge = 0
  private lap = 0
  private casting?: Hurl
  private through = 0
  private recoilAt = -Infinity
  private recoilWork = 0
  private nearArm = B.LeftUpperArm
  private readonly recoil = v3()
  private readonly muzzle = v3()
  private readonly talons: Talons

  constructor(
    private readonly titan: Titan,
    readonly pose: Pose,
    left: Volume[],
    right: Volume[],
    tail: Volume[],
  ) {
    this.talons = new Talons(pose)
    this.port = blade(left)
    this.starboard = blade(right)
    this.club = tail[tail.length - 1]
    // Characteristic time scales as sqrt(length); mass scales as length³.
    this.rate = (TUNING.vesper.mass / TUNING[titan].mass) ** (1 / 6)
  }

  pad(claw: B): V3 {
    return claw === B.LeftClaw ? this.port.rest : this.starboard.rest
  }

  // A direct impact drives the coupled plates before the whole animal can
  // yield. The body impulse has already been exchanged; these are local
  // angular modes and a reactive squat, never extra root displacement.
  recoilFrom(w: World, at: V3, direction: V3, work: number, part: B): void {
    const chest = this.pose.pivots[B.Chest]
    const p = w.player
    const side = (at.x - chest.x) * Math.cos(p.yaw) + (at.z - chest.z) * Math.sin(p.yaw)
    this.nearArm = side < 0 ? B.LeftUpperArm : B.RightUpperArm
    const moment = cross(sub(at, chest, this.point), direction, this.axis)
    const twist = clamp(moment.y / 10, -1, 1)
    const height = clamp((at.y - p.position.y) / 42, 0.28, 1.35)
    set(this.recoil, direction.z * height, twist * 0.78, -direction.x * height)
    this.recoilAt = w.tick
    this.recoilWork = Math.min(1, Math.sqrt(work / (TUNING[this.titan].mass * 1.42))) *
      (part >= B.Tail0 ? 0.36 : 1)
  }

  compression(tick: number): number {
    const age = tick - this.recoilAt
    if (age < 3 || age >= 55) return 0
    return this.recoilWork * 0.73 * smoothstep(3, 19, age) * (1 - smoothstep(20, 55, age))
  }

  // A stamp comes from the offset right pad, not the midline. Turn the
  // supporting hips before descent; the planted leg IK still owns the heel.
  bearing(p: PlayerState, face: number, arsenal: Melee): number {
    if (!this.tracking || arsenal.active?.move !== 'stomp' || arsenal.contactOffset >= -20)
      return face
    const dx = this.target.x - p.position.x,
      dz = this.target.z - p.position.z
    const offset = this.titan === 'caldera' ? 16 : 7
    const aim =
      Math.atan2(dx, -dz) - Math.asin(Math.min(0.78, offset / Math.max(1, Math.hypot(dx, dz))))
    return face + clamp(angleDelta(face, aim), -0.42, 0.42)
  }

  steer(error: number, limit: number, grounded: boolean): number {
    // A foot can supply torque only while loaded. Keep angular momentum
    // through a drop, and begin arresting rotation before crossing the mark.
    if (grounded) {
      const accel = 6.8 * this.rate * limit
      const stop = Math.sqrt(2 * accel * Math.abs(error))
      const goal = clamp(error * 5.3, -Math.min(limit, stop), Math.min(limit, stop))
      if (error === 0 && this.yawSpeed) {
        // Releasing aim plants the feet on the last commanded bearing.
        // The unspent rotation follows through in the shoulders, not WASD.
        this.ribs.kick(set(this.axis, 0, -this.yawSpeed, 0), 0.66)
        this.yawSpeed = 0
      } else this.yawSpeed += clamp(goal - this.yawSpeed, -accel * STEP, accel * STEP)
      this.spin *= 1 - 4.5 * STEP
    }
    return this.yawSpeed + this.spin
  }

  // k is signed change of speed along direction (m/s). Convert r × Δv
  // to angular velocity at each loaded joint, not one generic hit pose.
  load(at: V3, direction: V3, k: number, bone: B, rooted = true): void {
    const p = this.pose.pivots
    const r = sub(at, p[B.Spine], this.delta)
    const m = cross(r, direction, this.axis)
    const broad = this.titan === 'caldera'
    const inertia = broad ? 470 : 285
    // A shaft scraping a building can flex the trunk hard without turning
    // the planted pelvis. Only impulses on the motor change its heading.
    if (rooted) this.spin = clamp(this.spin - (k * m.y) / inertia, -0.84, 0.84)
    // Sample the downward reaction actually paid by the gripping claw.
    // The impulse is already on the motor; only the stance reads this.
    const grip = this.grasp
    if (rooted && k < 0 && grip?.claw === bone && 'winding' in grip &&
        !grip.winding && !grip.returning && grip.body?.lading)
      this.pull = Math.max(0, -k * direction.y / (GRAVITY * STEP))
    // Only the incoming side of a rooted exchange can break stance.
    // Retain its strongest patch until Poise has applied the guard.
    if (rooted && k > 0) {
      const speed = length(direction) * k
      if (speed > this.impact.speed) {
        copy(at, this.impact.at)
        scale(direction, k, this.impact.velocity)
        this.impact.speed = speed
      }
    }
    // Even a centred hit bends a standing body over its planted feet.
    r.y += 12
    cross(r, direction, m)
    this.ribs.kick(m, (1.65 * k) / inertia)
    if (bone >= B.Neck && bone <= B.Jaw) {
      cross(sub(at, p[B.Neck], r), direction, m)
      this.neck.kick(m, k / (broad ? 125 : 65))
    } else if (bone >= B.LeftUpperArm && bone <= B.RightClaw) {
      const left = bone < B.RightUpperArm
      cross(sub(at, p[left ? B.LeftUpperArm : B.RightUpperArm], r), direction, m)
      const arm = left ? this.left : this.right
      arm.kick(m, k / (broad ? 110 : 68))
    }
  }

  // Keep only the strongest *incoming* passive patch. Do not let the second
  // IK pass or the uncoiling of a loaded limb become a new impact.
  touch(bone: B, other: Volume, at: V3, normal: V3, speed: number): void {
    if (this.pose.flight) speed = this.pose.flight.approach(speed, normal)
    const closing = speed + dot(other.velocity, normal)
    const b = this.brush
    if (closing <= Math.max(3, b.speed)) return
    b.speed = closing
    b.bone = bone
    b.part = other.bone
    copy(at, b.at)
    copy(normal, b.normal)
  }

  private follow(w: World, move: Move, offset: number): void {
    const { player: p, aim } = w
    const hind = move === 'tail'
    const low = hind || move === 'smash' || move === 'stomp'
    const facing = p.yaw + (hind ? Math.PI : 0)
    const rival = this.opponent
    const goal = this.point
    if (rival) {
      const lead = Math.min(0.45, -offset * STEP)
      // Pick a reachable anatomical target. A low swing favours the near
      // thigh, a closing bite the shoulder/neck, not a point at ground zero.
      const origin = this.pose.pivots[hind ? B.Tail0 : B.Chest]
      const height = low ? p.position.y + (hind ? 12 : 19) : origin.y + (move === 'bite' ? 3 : -3)
      let best = Infinity
      for (const v of rival.core) {
        const dx = v.center.x - origin.x,
          dz = v.center.z - origin.z
        const score = Math.hypot(dx, (v.center.y - height) * 1.7, dz) - v.radius
        if (score >= best) continue
        best = score
        madd(v.center, rival.world.player.velocity, lead, goal)
        goal.y = v.center.y + clamp(height - v.center.y, -v.radius * 0.6, v.radius * 0.6)
      }
    } else {
      if (hind || aim.hit.kind === 'miss' || aim.hit.kind === 'water' || aim.hit.kind === 'terrain')
        return
      copy(aim.hit.point, goal)
    }
    const dx = goal.x - p.position.x,
      dz = goal.z - p.position.z
    const reach = hind ? 79 : this.titan === 'caldera' ? 61 : 48
    if (dx * dx + dz * dz > reach * reach) return
    if (Math.abs(angleDelta(facing, Math.atan2(dx, -dz))) > (hind ? 1.46 : 0.95)) return
    if (this.tracking) lerp3(this.target, goal, 0.21, this.target)
    else {
      this.acquired = w.tick
      copy(goal, this.target)
    }
    this.tracking = true
  }

  private guideArm(hand: Volume, weight: number, drop: boolean, yaw: number): void {
    const { pose, target, point, delta } = this
    const claw = hand.bone
    const upper = claw - 2
    pose.point(claw, hand.rest, point)
    sub(target, point, delta)
    if (drop) {
      // Two different landing sites. Let the downward stroke, not a target
      // on a moving shoulder, decide when the fist meets a bearing surface.
      const spread = claw === B.LeftClaw ? -5 : 5
      delta.x += spread * Math.cos(yaw)
      delta.z += spread * Math.sin(yaw)
      delta.y = 0
    }
    const d = length(delta)
    if (d < 0.01) return
    const amount = Math.min(d * 0.66, drop ? 6 : 8) * weight
    scale(delta, 1 / d, delta)
    const wrist = pose.pivots[claw]
    pose.reachArm(upper, madd(wrist, delta, amount, point))
    if (!drop) {
      // At full extension the elbow cannot provide the final adjustment.
      // Share the remaining error with the wrist, under one angular limit.
      pose.point(claw, hand.rest, point)
      const gap = length(sub(target, point, delta))
      if (gap > 0.05)
        pose.bend(upper, claw, claw, point, scale(delta, 1 / gap, delta), gap, 0.18 * weight)
    }
  }

  // Take up slack at the shoulder. As the load reaches the thighs the
  // knees bend again underneath it and the trunk opens for the second pull.
  // Measure against standing height: using the crouched hip would make the
  // bend advance its own recovery. A balked lift stays low with its load.
  private hoist(p: PlayerState, animal: Animal, grip?: Hurl): void {
    let dip = 0, seat = 0
    const body = grip?.body
    const grounded = animal.grounded && !p.launched
    if (grip && body?.lading) {
      const side = grip.claw === B.LeftClaw ? -1 : 1
      const height = (body.position.y - p.position.y) / this.pose.rest[B.Pelvis].y
      // Payload relative to the striking mass of the forelimb (as in
      // Hurl), plus the accelerating component in whole body weights.
      const weight = Math.min(1, body.mass / (0.0025 * TUNING[this.titan].mass))
      const effort = Math.min(1, 0.68 * weight + 4 * this.pull)
      const loaded = side * grip.curl
      dip = loaded * effort * (1 - smoothstep(0.36, 0.97, height))
      if (grounded) {
        const pads = animal.supports
        const hind = pads[pads.length - 2].bearingWeight + pads[pads.length - 1].bearingWeight
        const fold = smoothstep(0.46, 0.95, height) * (1 - smoothstep(1, 1.36, height))
        seat = loaded * Math.min(1, hind) * fold * (0.7 * weight + 0.3 * effort)
      }
    }
    this.pull = 0
    this.shoulder += (dip - this.shoulder) * 0.31 * this.rate
    this.lap += (seat - this.lap) * 0.27 * this.rate
    const pitch = 0.21 * Math.abs(this.lap) - 0.13 * Math.abs(this.shoulder)
    this.hinge += (pitch - this.hinge) * 0.2 * this.rate
    if (!dip && !seat && Math.abs(this.shoulder) + Math.abs(this.hinge) + Math.abs(this.lap) < 0.001)
      this.shoulder = this.hinge = this.lap = 0
    // Pilot restores the persistent yield after the gait has seated both
    // feet. Do not stack a second full squat on the low reaching stroke.
    if (grounded) this.pose.kneeYield = Math.max(this.pose.kneeYield, 2.8 * Math.abs(this.lap))
  }

  // Free aim can steer either way as the elbow extends. Drive the
  // shoulders from the hand stroke, not a change in sight bearing.
  brace(w: World, animal: Animal, arsenal: Melee, turn: number, speed: number): void {
    const { player: p } = w
    const grip = this.grasp
    const cargo = grip && 'winding' in grip ? grip : undefined
    const stroke = arsenal.active
    let draw = 0, cast = 0
    let lifting: Hurl | undefined
    const counter = arsenal.counter
    if (counter?.load) {
      // Brace the hind foot on the receiving side. The suspension shifts
      // the hip before the collar reaches its maximum deflection.
      draw = (counter.left ? -1 : 1) * counter.brace * (this.titan === 'caldera' ? 0.39 : 0.62)
    } else if (cargo) {
      this.casting = undefined
      this.through = 0
      if (!cargo.winding && cargo.curl && !cargo.returning) lifting = cargo
      const load = cargo.claw === B.LeftClaw ? -cargo.load : cargo.load
      cast = load * cargo.extension
      draw = load - cast
    } else if (this.casting) {
      const age = (w.tick - this.casting.throwTick) * STEP
      const follow = 1 - smoothstep(0.32, 1.18, age)
      if (!follow || grip || (stroke && !arsenal.releasing) || p.power !== 'idle' || p.launched) {
        this.casting = undefined
      } else {
        this.through = smoothstep(0, 0.31, age)
        cast = follow * this.casting.load * (this.casting.claw === B.LeftClaw ? -1 : 1)
      }
    }
    // Keep the direction of the last twist as a new command takes the
    // wrist. Interrupting a cast must not snap the chest to the launch pose.
    this.draw += (draw - this.draw) * 0.23
    this.cast += (cast - this.cast) * (cast ? 0.23 : 0.16)
    const free = stroke ? 1 - smoothstep(0, 0.19, stroke.age) : 1 - 0.9 * p.charge
    if (lifting || this.shoulder || this.lap || this.hinge || this.pull) this.hoist(p, animal, lifting)
    const { suspension, gatherDepth, counterweight } = this.pose
    const lead = cargo || gatherDepth || counterweight ? gather(w, animal, cargo, turn, this.point) : 0
    const wind = this.draw + 0.27 * this.lap - lead
    suspension.step(p, animal, turn, speed, free, this.ribs.angle, wind, this.cast + lead)
    if (this.shoulder || this.hinge) {
      suspension.roll -= 0.17 * this.shoulder
      suspension.twist += 0.1 * this.shoulder
      suspension.pitch += this.hinge
    }
  }

  // Remember the actual solved arm, including any wall deflection. Its
  // wrist continues in the direction of transfer as the grip opens.
  followThrough(grasp: Clinch | Hurl, j: V3, share: number): void {
    if ('winding' in grasp) {
      this.casting = grasp
      copy(this.pose.pivots[grasp.claw], this.departure)
      // The outgoing velocity already includes the final drive. Adding
      // the drive again sends the forearm through the departing load.
      scale(j, share, this.exit)
      if (grasp.compression) {
        // Keep bending away from the trailing end as the fingers open.
        // This folds the spent arm, never accelerates the payload again.
        const pull = sub(this.pose.pivots[grasp.claw - 2], this.departure, this.delta)
        const speed = grasp.compression * length(this.exit)
        madd(this.exit, pull, 0.52 * speed / Math.max(1, length(pull)), this.exit)
        const body = grasp.body!
        const roof = body.axes[1]
        const pad = this.pose.point(grasp.claw, grasp.hook, this.point)
        // A lengthwise departure needs the blade to ride up off the
        // roof. Across the shell the short jaw must clear underneath.
        const rise = 0.47 * grasp.compression * share * Math.abs(dot(j, body.axes[2]))
        madd(this.exit, roof, rise * Math.sign(dot(roof, sub(pad, body.position, pad))), this.exit)
      }
    } else {
      // Unload the straightened lever against the departing patch. A
      // folded elbow already has room for the head to pass. Only the
      // transverse motion can turn the upper arm about its socket.
      const { claw } = grasp
      const p = this.pose.pivots
      const lever = sub(p[claw], p[claw - 2], this.delta)
      const reach = distance(p[claw - 2], p[claw - 1]) + distance(p[claw - 1], p[claw])
      const taut = grasp.load * smoothstep(0.8 * reach, reach, length(lever))
      const speed = scale(j, share, this.point)
      madd(speed, grasp.travel, 1 / (3 * STEP), speed)
      cross(speed, lever, this.exit)
      scale(this.exit, 12 * this.rate * taut / Math.max(0.28 * reach * reach, length(this.exit)), this.exit)
    }
  }

  // Once a slab has left the palm, the wrist continues down its tangent,
  // then arcs inboard as the elbow folds. A knuckle walker must get its
  // hand back under the shoulder sooner to reacquire the front print.
  private finishCast(grip: Hurl, age: number, yaw: number): void {
    const broad = this.titan === 'caldera'
    const carry = 1 - smoothstep(0.12, broad ? 0.54 : 1.05, age)
    if (!carry) return
    const { claw } = grip
    // Keep the releasing palm banked until its last finger has cleared.
    // The free hand then rolls back under the usual angular speed limit.
    if (grip.flying?.parting) this.pose.braceArm(claw - 2)
    const wrist = this.pose.pivots[claw]
    const across = (claw === B.LeftClaw ? 1 : -1) * grip.load * smoothstep(0, 0.57, age)
    const reach = Math.min(age, 0.34)
    const goal = madd(this.departure, this.exit, reach * (1 - reach / 0.68), this.point)
    goal.x += 14 * across * Math.cos(yaw)
    goal.z += 14 * across * Math.sin(yaw)
    goal.y -= (broad ? 24 : 13) * smoothstep(0, 0.65, age)
    this.pose.reachArm(claw - 2, lerp3(wrist, goal, carry, goal))
  }

  private closeHand(grasp: Clinch | Hurl): void {
    const { pose, point, delta, axis } = this
    const { claw, goal, hook, normal, travel } = grasp
    const arm = claw - 2
    const wrist = pose.pivots[claw]
    // Bank the hooked wrist as the patch rolls.
    pose.point(claw, hook, point)
    sub(wrist, point, delta)
    const weight = grasp.curl
    // Bring the bearing under the grip to get lift, rather than pressing
    // straight through a projecting jaw. A low contact already banked up
    // under the ribs needs less additional wrist flexion.
    copy(normal, axis)
    axis.y -= (0.23 + 0.28 * grasp.load) * (1 - smoothstep(0.1, 0.6, Math.abs(normal.y)))
    const k = weight / Math.max(1, length(delta) * length(axis))
    this.swing(claw, claw, scale(cross(delta, axis, axis), k, axis), 0.64 * weight)
    if (!('winding' in grasp)) {
      const roll = grasp.bank(axis)
      if (roll) pose.turn(claw, claw, axisAngle(axis, roll * weight, this.turn))
    }
    // Both pilots sample in order. Lead by one measured skin step only,
    // without moving the material point used for the force or slip tests.
    const lead = Math.min(0.75, 0.65 / Math.max(0.01, length(travel)))
    madd(goal, travel, lead, axis)
    if (!('winding' in grasp)) grasp.leadPad(axis, lead)
    pose.point(claw, hook, point)
    sub(wrist, point, delta)
    const shoulder = pose.pivots[arm]
    const reach = distance(shoulder, pose.pivots[arm + 1]) + distance(pose.pivots[arm + 1], wrist)
    const span = distance(shoulder, madd(axis, delta, 1, point))
    if (span > 0.86 * reach) {
      // At the edge of the two-link workspace, pivot about the pad to
      // bring the wrist inboard before trying to straighten the elbow.
      const turn = cross(delta, sub(shoulder, axis, point), point)
      const limit = (span / reach - 0.86) * 1.4
      this.swing(claw, claw, turn, Math.min(0.56, limit))
      pose.point(claw, hook, point)
      sub(wrist, point, delta)
    }
    pose.reachArm(arm, madd(axis, delta, 1, point))
    pose.point(claw, hook, point)
    const gap = length(sub(axis, point, delta))
    if (gap > 0.02)
      pose.bend(arm, claw, claw, point, scale(delta, 1 / gap, delta), gap, 0.54)
    // Swivel the elbow out of the captive's path around the loaded
    // chain. The wrist stays put while the throwing shoulder winds up.
    const side = claw === B.LeftClaw ? -1 : 1
    const roll = -weight * (0.3 * side + 0.34 * grasp.load * grasp.steer)
    pose.turn(arm, claw - 1, axisAngle(sub(wrist, shoulder, axis), roll, this.turn))
    if (!('winding' in grasp)) {
      const arc = grasp.clearance(axis)
      if (arc) pose.turn(arm, claw - 1, axisAngle(axis, arc * weight, this.turn))
    }
    pose.adoptArm(arm)
  }

  private swing(first: B, last: B, axis: V3, cap: number, mouth?: V3): boolean {
    const angle = Math.min(cap, length(axis))
    if (angle < 0.0001) return false
    this.pose.turn(first, last, axisAngle(axis, angle, this.turn), mouth)
    return true
  }

  private guardArm(upper: B, side: number, yaw: number, weight: number): void {
    const { pose, point } = this
    const chest = pose.pivots[B.Chest]
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const wide = this.titan === 'nacre' ? 10.4 : 8.8
    const ahead = this.titan === 'nacre' ? 13.5 : 12
    set(
      point,
      chest.x + s * ahead + side * wide * c,
      chest.y + 3.8,
      chest.z - c * ahead + side * wide * s,
    )
    const wrist = pose.pivots[upper + 2]
    pose.reachArm(upper, lerp3(wrist, point, weight, point))
  }

  solve(w: World, animal: Animal, arsenal: Melee, guard = 0): number {
    const { player: p } = w
    const { pose, axis, delta, opponent } = this
    this.brush.speed = 0
    const stroke = arsenal.active
    const move = stroke?.move
    const offset = arsenal.contactOffset
    const broad = this.titan === 'caldera'
    const channel = p.power === 'charging' || p.power === 'channeling'
    const live = opponent && opponent.world.player.hp > 0 && w.run.phase === 'playing'
    if (!stroke || stroke.age === 0 || (opponent && !live)) this.tracking = false
    // A telegraph is a commitment. Freeze the predicted world point before
    // release; a late sidestep can beat the swipe, even during a combo.
    const rake = arsenal.reaching && arsenal.rake?.found ? arsenal.rake : undefined
    const counter = arsenal.counter?.engaged ? arsenal.counter : undefined
    if (counter) this.tracking = false
    else if (rake) {
      if (!this.tracking) this.acquired = w.tick
      copy(rake.edge, this.target)
      this.tracking = true
    } else if (move && offset <= -7 && (!opponent || live)) this.follow(w, move, offset)
    const tail = move === 'tail'
    const reach =
      this.tracking && stroke && !this.grasp && !this.release && !arsenal.releasing
        ? smoothstep(0, 5, w.tick - this.acquired + 1) *
          smoothstep(0, 0.27, stroke.age) *
          smoothstep(-20, -1, offset) *
          (1 - smoothstep(tail ? 22 : 4, tail ? 35 : 15, offset))
        : 0
    let error = 0
    if (reach) {
      sub(this.target, p.position, delta)
      error = angleDelta(p.yaw + (tail ? Math.PI : 0), Math.atan2(delta.x, -delta.z))
    }
    this.ribs.step(7.4 * this.rate)
    this.neck.step(10.3 * this.rate)
    this.left.step(9.6 * this.rate)
    this.right.step(9.6 * this.rate)
    copy(this.ribs.angle, axis)
    if (channel) scale(axis, 0.36, axis)
    const transfer = pose.flight?.transfer() ?? 1
    if (transfer < 1) lerp3(this.flexure, axis, transfer, axis)
    copy(axis, this.flexure)
    const age = w.tick - this.recoilAt
    const flinch = age < 49 ? this.recoilWork * smoothstep(0, 9, age) *
      (1 - smoothstep(10, 49, age)) : 0
    if (flinch) madd(axis, this.recoil, 0.17 * flinch, axis)
    if (counter) {
      const fold = counter.brace * 0.17
      axis.x += fold * Math.cos(p.yaw)
      axis.z += fold * Math.sin(p.yaw)
      axis.y += (counter.left ? 1 : -1) * fold
    }
    if (guard) {
      axis.x -= 0.22 * guard * Math.cos(p.yaw)
      axis.z -= 0.22 * guard * Math.sin(p.yaw)
    }
    const aimTwist = clamp(error, -0.56, 0.56) * reach * (tail ? -0.18 : 0.45)
    if (rake) rake.coil = aimTwist
    if (arsenal.rake && this.grasp) {
      arsenal.rake.coil *= 0.92
      axis.y -= arsenal.rake.coil
    } else axis.y -= aimTwist
    // A counter frees the arm immediately, but the stored lean still
    // has to come out of the shoulders. Only an actual throw drives on.
    if (this.grasp) this.release = 'winding' in this.grasp ? undefined : this.grasp
    const release = this.grasp ? undefined : this.release
    const broken = release && release.brokenTick > release.throwTick
    const elapsed = release ? (w.tick - Math.max(release.throwTick, release.brokenTick)) * STEP : 0
    const start = broken ? 0 : 0.055, end = broken ? 0.2 : 0.32
    const unwind = release ? 1 - smoothstep(start, end, elapsed) : 1
    if (release && !unwind) this.release = undefined
    if (this.release) {
      const grip = this.release
      const load = grip.load * unwind
      const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
      const dx = grip.goal.x - p.position.x, dz = grip.goal.z - p.position.z
      const lever = clamp((dx * c + dz * s) / 18, -1, 1)
      const heave = release && !broken ? smoothstep(0, 0.18, elapsed) : 0
      const dip = clamp((pose.pivots[B.Chest].y - grip.goal.y) / 52, 0.11, 0.22)
      const flex = load * (dip - 0.27 * heave)
      const bank = load * (0.085 * grip.steer * (1 - 2 * heave) + 0.14 * lever)
      axis.x -= flex * c + bank * s
      axis.z += bank * c - flex * s
      axis.y += load * ((0.29 - 0.64 * heave) * grip.steer + 0.12 * lever)
    }
    const suspension = pose.suspension
    const { through, draw, cast } = this
    const bank = suspension.roll + 0.19 * draw - (0.08 + 0.13 * through) * cast
    const pitch = suspension.pitch - 0.11 * Math.abs(draw) - (0.065 + 0.18 * through) * Math.abs(cast)
    const c = Math.cos(p.yaw), s = Math.sin(p.yaw)
    axis.x += pitch * c - bank * s
    axis.z += pitch * s + bank * c
    axis.y += suspension.twist - 0.29 * draw + (0.21 + 0.31 * through) * cast
    const extension = Math.abs(cast) * 0.34
    const suspended = pose.flight?.trunk(axis) ?? 0
    const planted = broad || move === 'smash'
    const last = planted ? B.Jaw : B.RightClaw
    const share = 0.43 + Math.min(0.35, suspended)
    const lumbar = 0.12 + suspended + 0.43 * extension
    const thoracic = 0.18 + 0.4 * suspended + 0.57 * extension
    const rotated = this.swing(B.Spine, last, scale(axis, share, delta), lumbar, p.mouth)
    if (rotated) {
      this.swing(B.Chest, last, scale(axis, 1 - share, delta), thoracic, p.mouth)
      if (planted) {
        pose.reachArm(B.LeftUpperArm, pose.pivots[B.LeftClaw])
        pose.reachArm(B.RightUpperArm, pose.pivots[B.RightClaw])
      }
    }

    // Open the leading arm into the shove and sweep the trailing elbow
    // back to balance it. Measure the shoulder stagger after the impact
    // turns; Caldera's arms have already folded against pinned wrists.
    if (pose.jet && !broad) {
      const { ribs, drop } = pose.jet
      const span = sub(pose.pivots[B.LeftUpperArm], pose.pivots[B.RightUpperArm], delta)
      const width = pose.rest[B.RightUpperArm].x - pose.rest[B.LeftUpperArm].x
      const pull = 0.55 * ribs * (span.x * s - span.z * c) / width
      // Clearance follows knee compression, not the sign of the pitch.
      // A late plant can reverse the pitch with the knees still flexed.
      const trail = 0.017 * drop
      const flare = 0.044 * drop
      set(axis, (pull - trail) * c + flare * s, 0, (pull - trail) * s - flare * c)
      this.swing(B.LeftUpperArm, B.LeftClaw, axis, 0.46)
      set(axis, -(pull + trail) * c - flare * s, 0, -(pull + trail) * s + flare * c)
      this.swing(B.RightUpperArm, B.RightClaw, axis, 0.46)
    }

    // The knuckle walker's front bearings stay on the street. The two
    // bipeds instead close their free claws across the upper ribcage.
    if (guard && !broad) {
      this.guardArm(B.LeftUpperArm, -1, p.yaw, guard)
      this.guardArm(B.RightUpperArm, 1, p.yaw, guard)
    }

    let focus = 0
    if (live && !channel && !tail) {
      sub(opponent.chest, p.mouth, delta)
      const heading = Math.atan2(delta.x, -delta.z)
      const offset = angleDelta(p.yaw, heading)
      if (Math.abs(offset) < 1.28)
        focus = clamp(angleDelta(pose.headYaw, heading), -0.48, 0.48) * (move ? 0.38 : 0.64)
    }
    this.gaze += clamp((focus - this.gaze) * 0.16, -0.025, 0.025)
    copy(this.neck.angle, axis)
    axis.y -= this.gaze * (channel ? 0 : transfer)
    if (pose.flight && !channel && !move) pose.flight.balance(axis)
    if (reach && (move === 'bite' || move === 'roar')) {
      // Swing the jaw about the base of the neck; never translate the
      // aperture independent of the teeth or close the authored bite early.
      const neck = pose.pivots[B.Neck]
      const a = sub(p.mouth, neck, this.point)
      const b = sub(this.target, neck, delta)
      const q = cross(a, b, this.point)
      const k = reach * (move === 'bite' ? 0.77 : 0.37)
      madd(axis, q, k / Math.max(1, length(q), distance(neck, p.mouth) * length(b)), axis)
    }
    // The neck follows the ribs late, then restores aim before the legs
    // finish recovering. The emitted ray, not the camera, follows the kick.
    const head = age < 35 ? this.recoilWork * smoothstep(2, 11, age) *
      (1 - smoothstep(12, 35, age)) : 0
    if (head) {
      madd(axis, this.recoil, 0.13 * head, axis)
      p.deflection = scale(this.recoil, 0.24 * head, this.muzzle)
    } else if (p.deflection) p.deflection = undefined
    this.swing(B.Neck, B.Jaw, axis, move === 'bite' ? 0.38 : 0.27, p.mouth)
    if (!broad || move === 'left' || move === 'smash')
      this.swing(B.LeftUpperArm, B.LeftClaw, this.left.angle, 0.18)
    if (!broad || move === 'right' || move === 'smash' || move === 'stomp')
      this.swing(B.RightUpperArm, B.RightClaw, this.right.angle, 0.18)
    if (rake) {
      const hand = move === 'left' ? this.port : this.starboard
      rake.approach(pose, hand.bone, hand.rest, offset)
    } else if (reach) {
      if (move === 'left' || move === 'smash')
        this.guideArm(this.port, reach, move === 'smash', p.yaw)
      if (move === 'right' || move === 'smash' || (broad && move === 'stomp'))
        this.guideArm(this.starboard, reach, move !== 'right', p.yaw)
      if (tail) {
        const tip = pose.point(B.Paddle, this.club.rest, this.point)
        const d = length(sub(this.target, tip, delta))
        // The tail follows last tick's solved orientation. Limit *change*
        // rather than adding a fresh absolute swing every simulation tick.
        if (d > 0.1 && d < 46)
          pose.bend(
            B.Tail3,
            B.Paddle,
            B.Paddle,
            tip,
            scale(delta, 1 / d, delta),
            d,
            1.5 * STEP * reach,
          )
      }
    }
    if (pose.flight && move !== 'smash') {
      if (move !== 'left') pose.flight.arm(B.LeftUpperArm, -1)
      if (move !== 'right' && !(broad && move === 'stomp')) pose.flight.arm(B.RightUpperArm, 1)
    }
    if (flinch && !broad) {
      const arm = this.nearArm
      this.swing(arm, arm + 2, scale(this.recoil, -0.27 * flinch, axis), 0.32)
      this.swing(arm + 1, arm + 2, scale(this.recoil, 0.46 * flinch, axis), 0.54)
    }
    const grip = this.grasp ?? this.release
    const clinch = this.grasp && !('winding' in this.grasp) ? this.grasp : undefined
    if (clinch) {
      this.talons.drive(w, animal, arsenal, clinch, guard)
      clinch.align()
    }
    if (counter) {
      counter.guide()
    } else if (this.casting) {
      this.finishCast(this.casting, (w.tick - this.casting.throwTick) * STEP, p.yaw)
    } else if (grip && !broken) {
      if (release) {
        // The open hand no longer chases a point on the escaping load.
        // Spend only this step's share of the remaining arm deflection.
        const previous = 1 - smoothstep(start, end, elapsed - STEP)
        const dt = STEP * Math.exp(-14 * this.rate * (elapsed - 0.5 * STEP))
        pose.unloadArm(grip.claw - 2, this.exit, dt, unwind / previous)
      } else if (arsenal.rake) arsenal.rake.place(pose, grip.claw, grip.hook, grip.goal)
      else this.closeHand(grip)
    }
    if (!clinch) this.talons.drive(w, animal, arsenal, this.grasp, guard, this.casting)
    return rotated || suspended || guard || this.tracking || this.gaze || length(this.neck.angle) || length(this.ribs.angle)
      ? pose.headYaw
      : animal.headYaw
  }
}
