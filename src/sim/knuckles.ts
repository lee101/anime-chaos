import {
  angleDelta,
  clamp,
  copy,
  cross,
  distance,
  dot,
  length,
  lerp,
  lerp3,
  madd,
  normalize,
  normalizeQuat,
  quat,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { GRAVITY, STEP } from '../core/world'
import type { PlayerState, World } from '../core/world'
import { TUNING } from './combat'
import type { Stroke } from './combat'
import { footfall } from './footfall'
import type { Pose } from './pose'
import { BearingPair, Traction } from './traction'

function offset(out: V3, origin: V3, x: number, z: number, yaw: number): void {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  set(out, origin.x + x * c - z * s, origin.y, origin.z + x * s + z * c)
}

// Require a second bearing under the pad. A post through one corner is not a
// stair; conversely punching a hole under one digit does not drop the animal.
function bearing(w: World, at: V3, yaw: number, ceiling: number, fore: boolean): number {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  let high = -Infinity,
    next = -Infinity
  for (let i = 0; i < 5; ++i) {
    const across = i === 4 ? 0 : i & 1 ? 3.25 : -3.25
    // The hind heel trails the toe pad, whereas the fore claws project
    // almost eight metres ahead of the knuckle.
    const along = i === 4 ? 0 : i < 2 ? (fore ? -5.6 : -3.2) : fore ? 3 : 5.6
    const x = at.x + across * c - along * s
    const z = at.z + across * s + along * c
    const top = Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, ceiling))
    if (top >= high) {
      next = high
      high = top
    } else if (top > next) next = top
  }
  return next
}

class Pad {
  readonly at = v3()
  readonly start = v3()
  readonly goal = v3()
  readonly target = v3()
  readonly pole = v3()
  check = 0
  readonly upper: number
  readonly lower: number
  readonly fore: boolean
  readonly reachDown: number
  yaw: number
  pitch = 0
  roll = 0
  splay = 0
  flex = 0
  grip = 0
  tension = 0
  give = 0
  startYaw = 0
  startPitch = 0
  startRoll = 0
  freeRoll = 0
  wind = 0
  elbowRoll = 0
  goalYaw = 0
  support: number
  phase = 1
  duration = 0
  clearance = 0
  flight = 0
  landing = false
  seated = true
  press = 0
  tuck = 0
  extended = false
  impact = 0
  age = 1

  constructor(
    readonly bone: B.LeftUpperArm | B.RightUpperArm | B.LeftThigh | B.RightThigh,
    readonly side: number,
    readonly marker: V3,
    pose: Pose,
    p: PlayerState,
  ) {
    this.fore = bone === B.LeftUpperArm || bone === B.RightUpperArm
    this.reachDown = this.fore ? 4.1 : 2
    this.upper = distance(pose.rest[bone], pose.rest[bone + 1])
    this.lower = distance(pose.rest[bone + 1], pose.rest[bone + 2])
    this.yaw = p.yaw
    this.support = p.position.y
    offset(this.at, p.position, marker.x, marker.z, p.yaw)
    this.placeTarget(pose)
  }

  // Front targets are wrists; Pose.leg expects the vertical projection of
  // the ankle instead. Neither is the actual pressure centre of the foot.
  placeTarget(pose: Pose): void {
    const pivot = pose.rest[this.bone + 2]
    const dx = pivot.x - this.marker.x,
      dz = pivot.z - this.marker.z
    if (!this.fore) {
      offset(this.target, this.at, dx, dz, this.yaw)
      this.target.y -= this.marker.y
      return
    }
    // Carry the high wrist around the digit in Pose's Z, X, -Y order.
    // Rotation after IK would drag the print and miss the seating test.
    const dy = pivot.y - this.marker.y
    const c = Math.cos(this.roll),
      s = Math.sin(this.roll)
    const up = dx * s + dy * c
    const pitch = this.pitch + this.flex
    const cp = Math.cos(pitch),
      sp = Math.sin(pitch)
    offset(this.target, this.at, dx * c - dy * s, dz * cp + up * sp, this.yaw + this.splay)
    this.target.y += up * cp - dz * sp
  }

  begin(duration: number, delay: number, clearance: number): void {
    this.duration = duration
    this.phase = -delay / duration
    this.clearance = clearance
    copy(this.at, this.start)
    this.startYaw = this.yaw
    this.startPitch = this.pitch
    this.startRoll = this.roll
    this.landing = false
    this.press = 0
  }

  get bearingWeight(): number {
    return this.grip
  }

  load(delay: number): number {
    const age = this.age - delay
    // A fist arresting the forequarter stays loaded past the first elbow
    // fold. The pulse starts only after the solved print has seated.
    const peak = this.fore ? 0.13 : 0.115
    const release = this.fore ? 0.46 : 0.41
    return this.impact * smoothstep(0, peak, age) * (1 - smoothstep(peak, release, age))
  }
}

// One gait clock per pair, four independent world pins. At a walk a diagonal
// follows the leading hand. At speed both forearms gather and throw together,
// opening a long reach while the hind pair is still driving off its pins.
export class Knuckles {
  grounded = true
  foreLift = 0
  hindLift = 0
  readonly traction: Traction
  readonly hands = new BearingPair()
  readonly haunches = new BearingPair()
  incline = 0
  private foreBias = 0
  stride = 0
  foreLoad = 0
  hindLoad = 0
  shock = 0
  roll = 0
  check = 0
  checkSide = 0
  private readonly pads: Pad[]

  get supports(): readonly Pad[] {
    return this.pads
  }
  private readonly aim = v3()
  private readonly shoulder = v3()
  private readonly shoulderRadius: number
  private readonly axis = v3()
  private readonly elbow = v3()
  private readonly bind = v3()
  private readonly link = v3()
  private readonly turn = quat()
  private brace = 0
  private lean = 0
  private shoulderRoll = 0
  private takeoff = 0
  private next = 1

  constructor(
    private readonly pose: Pose,
    p: PlayerState,
  ) {
    this.traction = new Traction(p, pose.rest[B.Pelvis].y)
    this.shoulderRadius = distance(pose.rest[B.Chest], pose.rest[B.RightUpperArm])
    this.pads = [
      new Pad(B.LeftUpperArm, -1, v3(-17.7, 0, -19), pose, p),
      new Pad(B.RightUpperArm, 1, v3(17.6, 0.27, -19.5), pose, p),
      new Pad(B.LeftThigh, -1, v3(-13.2, 0.31, 19.2), pose, p),
      new Pad(B.RightThigh, 1, v3(13.8, 0.38, 14.5), pose, p),
    ]
  }

  // The same pivot drives the pelvis now and the next hind print at
  // touchdown. Never rotate a supporting foot along with the hips.
  pivot(age: number): number {
    return (
      -0.56 * smoothstep(0, 0.3, age) +
      1.15 * smoothstep(0.315, 0.785, age) -
      0.59 * smoothstep(0.91, 1.55, age)
    )
  }

  private anchor(p: PlayerState, f: Pad, yaw: number, tail: number): number {
    const pivot = !f.fore && tail >= 0 ? this.pivot(tail) : 0
    // The near palm steps in and back first to catch the turning ribs.
    // Plant the far palm wide and ahead. Only a swing can move either pin.
    const spread = f.fore ? this.brace : 0
    const tuck = f.fore && f.phase === 1 ? 3.4 * f.check : f.tuck
    const x = f.marker.x - (7.6 + 0.45 * f.side) * spread - f.side * tuck
    if (pivot) {
      const hip = this.pose.rest[B.Pelvis].z
      offset(this.aim, p.position, 0, hip, yaw)
      offset(this.aim, this.aim, x, f.marker.z - hip, yaw + pivot)
    } else offset(this.aim, p.position, x, f.marker.z + f.side * 3.6 * spread, yaw)
    return yaw + pivot
  }

  // A low roof just behind the wrist can foul the forearm even when the
  // palm itself is clear. Step out past the lip rather than perpetually
  // asking the wall solver to fold a planted arm back up onto the roof.
  private foreTrack(w: World, f: Pad, yaw: number, choose: boolean): void {
    if (choose) {
      const y = w.player.position.y
      offset(this.link, this.aim, f.side * 3.8, 9, yaw)
      f.extended = false
      if (w.structures.bearingHeight(this.link.x, this.link.z, y + 18) <= y + 5) return
      offset(this.link, this.aim, -f.side * 2.5, -7.5, yaw)
      if (w.structures.bearingHeight(this.link.x, this.link.z, y + 18) > y + 4.1) return
      f.extended = true
    }
    if (f.extended) offset(this.aim, this.aim, -f.side * 2.5, -7.5, yaw)
  }

  private plan(
    w: World,
    speed: number,
    turn: number,
    stop: number,
    run: number,
    stroke: Stroke | null,
  ): void {
    const p = w.player
    let worst = 2.35,
      leader = -1,
      reserved = false
    const braking = stop > 0 && speed / stop < 1.05
    const lead = braking ? (0.5 * speed) / stop : 0
    const tail = stroke?.move === 'tail' ? stroke.age + 0.16 : -1
    const brace =
      (stroke?.move === 'stomp' && stroke.age < 1.12) ||
      (stroke?.move === 'smash' && stroke.age < 1.05) ||
      stroke?.move === 'left' ||
      stroke?.move === 'right'
    let available = 0
    for (let i = 0; i < 4; ++i) {
      const f = this.pads[i]
      if (f.phase < 1 && f.clearance > 0) return
      if (f.phase < 1) reserved = true
      if (f.phase < 1 || f.age < 0.16) continue
      const yaw = this.anchor(p, f, p.yaw, tail)
      if (f.fore) {
        const solved = this.pose.point(f.bone + 2, f.marker, this.link)
        // A nearby wall alone must not launch an idle, correctly seated paw.
        this.foreTrack(w, f, yaw, distance(solved, f.at) > 0.35)
      }
      const error =
        Math.hypot(
          f.at.x - this.aim.x - p.velocity.x * lead,
          f.at.z - this.aim.z - p.velocity.z * lead,
          Math.max(0, f.at.y - p.position.y - 4.1),
        ) +
        3 * Math.abs(angleDelta(f.yaw, yaw))
      // The opposite paw catches the rake. Don't lift that last front
      // support to tidy the stance, but let it escape a wall or overrun.
      if (brace && f.fore && (f.press > 1 || (error < 8 && f.check < 0.35))) continue
      available |= 1 << i
      if (error > worst) {
        worst = error
        leader = i
      }
    }
    const pivot = Math.abs(turn)
    const gathering = (speed < 1.4 || braking) && pivot < 0.21
    const bound = run > 0.48 && pivot < 0.6 && !reserved
    // A fresh stride requires displacement at a real pin. Crossing a
    // speed threshold alone must not throw an arm forward from rest.
    if (leader < 0) return
    if (!gathering && worst < 9 && available & (1 << this.next)) leader = this.next
    const mate = bound ? leader ^ 1 : 3 - leader
    // Finish both short placements in succession before the throat opens.
    const period = gathering ? (tail >= 0 ? 0.34 : this.brace ? 0.38 : 0.43) : 0.56 - 0.045 * run
    const duration = Math.max(0.23, Math.min(period, 8.6 / Math.max(1, speed + 22 * pivot)))
    const delay = duration * (bound ? 0.085 : 0.26)
    // Do not lift the last bearing over a void until the body has actually
    // moved away from it. Unloaded feet may go looking for a new bearing.
    let bearings = 0
    for (const f of this.pads) if (f.phase === 1 && f.support !== -Infinity) ++bearings
    for (let j = 0; j < 2; ++j) {
      const index = j ? mate : leader
      if (!(available & (1 << index))) continue
      const f = this.pads[index]
      if (gathering && j) {
        this.anchor(p, f, p.yaw, tail)
        if (f.fore) this.foreTrack(w, f, p.yaw, false)
        if (Math.hypot(f.at.x - this.aim.x, f.at.z - this.aim.z) < 2.35) continue
      }
      if (f.support !== -Infinity) {
        if (bearings <= 1 && worst < 6) continue
        --bearings
      }
      const lift =
        1.85 + Math.min(1, speed / TUNING.caldera.cruise) * 2 + run * (f.fore ? 5.8 : 3.6)
      f.begin(duration, j ? delay : 0, lift * Math.min(1, duration / 0.48))
    }
    this.next = bound ? (leader < 2 ? 2 : 1) : leader === 0 || leader === 3 ? 1 : 0
  }

  private swing(
    w: World,
    f: Pad,
    speed: number,
    turn: number,
    stop: number,
    run: number,
    tail: number,
  ): void {
    const p = w.player
    f.duration = Math.min(
      f.duration,
      Math.max(0.23, 8.6 / Math.max(1, speed + 22 * Math.abs(turn))),
    )
    const inc = STEP / f.duration
    const t = f.phase + 1.5 * inc >= 1 ? 1 : f.phase + inc
    if (t <= 0) {
      f.phase = t
      return
    }
    if (f.phase <= 0) copy(f.at, f.start)
    const follow = f.phase <= 0 ? 1 : 0.27 * (1 - smoothstep(0.57, 0.84, t))
    if (follow) {
      let lead = (1 - t + 0.54) * f.duration
      const heading = p.yaw + clamp(turn * lead, -0.58, 0.58)
      if (stop && speed) {
        lead = Math.min(speed / stop, lead)
        lead *= 1 - (0.5 * lead * stop) / speed
      }
      const pivot = tail < 0 ? -1 : tail + (1 - t) * f.duration
      // If a wall turned the wrist in on the previous support, plant the
      // next hand inside the lip. Keep the new track fixed through descent.
      if (f.phase <= 0) f.tuck = f.fore ? 3.4 * f.check : 0
      const yaw = this.anchor(p, f, heading, pivot)
      this.aim.x += p.velocity.x * lead
      this.aim.z += p.velocity.z * lead
      if (f.fore) this.foreTrack(w, f, yaw, f.phase <= 0)
      // The hand chains have their own wall projection. Pick a narrower
      // hind track when the outer hock would otherwise enter a standing
      // facade but the inside track is clear. Never move a loaded heel.
      if (!f.fore && !f.tuck && t < 0.48) {
        const cap = p.position.y + 12
        const edge = f.side * 5.2
        offset(this.link, this.aim, edge, 1.5, yaw)
        if (
          w.structures.bearingHeight(this.link.x, this.link.z, cap) > p.position.y + 4.1 &&
          w.structures.bearingHeight(this.aim.x, this.aim.z, cap) <= p.position.y + 4.1
        ) {
          f.tuck = 5.2
          offset(this.aim, this.aim, -edge, 0, heading)
        }
      }
      f.goalYaw += follow * angleDelta(f.goalYaw, yaw)
      f.goal.x = lerp(f.goal.x, this.aim.x, follow)
      f.goal.z = lerp(f.goal.z, this.aim.z, follow)
      f.goal.y = lerp(f.goal.y, this.landingHeight(w, f), follow)
    }
    const reach = smoothstep(0.065, 0.94, t)
    const drop = Math.max(0, (t - 0.43) / 0.57)
    const rise = smoothstep(0, 0.43, t)
    f.flight = rise * (1 - drop * drop)
    lerp3(f.start, f.goal, reach, f.at)
    // Clear the higher lip before carrying the sole over it. On descent
    // the pin stops translating before any part of the pad takes weight.
    const apex = Math.max(f.start.y, f.goal.y) + f.clearance
    f.at.y = lerp(lerp(f.start.y, apex, rise), f.goal.y, drop * drop)
    f.yaw = f.startYaw + angleDelta(f.startYaw, f.goalYaw) * reach
    const trail = smoothstep(0, 0.29, t) * (1 - smoothstep(0.29, 0.65, t))
    const lead = smoothstep(0.36, 0.69, t) * (1 - smoothstep(0.69, 1, t))
    if (f.fore) {
      // Flare the elbow out, drag the nails, then throw the wrist past the
      // shoulder. Retreat into the pin before accepting the body load.
      const fan = f.side * rise * (1 - smoothstep(0.45, 0.91, t)) * (1.35 + 2.8 * run)
      offset(f.at, f.at, fan * (1 - f.check), run * (1.3 * trail - 2.2 * lead), p.yaw)
      // A short placement barely opens the fist. On a long throw the
      // outside digits peel first, then turn down as the nails fan out.
      const travel = smoothstep(1, 10, Math.hypot(f.goal.x - f.start.x, f.goal.z - f.start.z))
      const open = travel * lead
      f.roll = f.side * ((0.15 + 0.19 * travel) * trail - 0.18 * open)
      f.splay = f.side * (0.27 * open - 0.12 * travel * trail)
      const room = Math.max(0, f.flight * f.clearance - 3.25 * Math.abs(f.roll))
      const curl = Math.min((0.28 + 0.32 * run) * trail, room / 8.5)
      f.pitch = -curl + (0.16 + 0.21 * travel + 0.15 * run) * lead
    } else f.pitch = -0.28 * trail + 0.17 * lead
    f.phase = t
    if (t === 1) f.landing = true
  }

  private landingHeight(w: World, f: Pad): number {
    const y = w.player.position.y
    const top = bearing(w, f.goal, f.goalYaw, y + 4.1, f.fore)
    return clamp(top, y - f.reachDown, y + 4.1)
  }

  // Pick up the actual skin after contact projections, not a goal that
  // may still lie behind a wall. Preserve both the pin and the elbow plane.
  private release(f: Pad): void {
    const bone = f.bone + 2
    const m = this.pose.skin.matrices,
      i = bone * 16
    this.pose.point(bone, f.marker, f.at)
    f.yaw = Math.atan2(-m[i + 8], m[i + 10])
    f.pitch = -Math.asin(clamp(m[i + 9], -1, 1))
    if (!f.fore) return
    f.roll = Math.atan2(m[i + 1], m[i + 5])
    const joints = this.pose.pivots
    sub(joints[bone - 1], joints[f.bone], f.pole)
    const axis = normalize(sub(joints[bone], joints[f.bone], this.axis), this.axis)
    madd(f.pole, axis, -dot(f.pole, axis), f.pole)
    f.splay = f.flex = f.freeRoll = f.wind = 0
    this.pose.adoptArm(f.bone)
  }

  // A commanded hand takes over from its exact swing position. Smash and
  // stomp land on their damage ticks, then become ordinary world pins. The
  // returning rake touches down only after it has crossed the strike plane.
  private strike(w: World, f: Pad, stroke: Stroke, high: number): void {
    const p = w.player,
      a = stroke.age
    const smash = stroke.move === 'smash',
      stomp = stroke.move === 'stomp'
    const end = (smash ? 45 : stomp ? 51 : 37) * STEP
    // A throw may have released this hand since the command began. Never
    // resume a strike from the body-relative start of an airborne gather.
    if (a >= end + STEP * 0.5 || (a > 0 && !f.press)) return
    if (a === 0) {
      this.release(f)
      f.begin(end, 0, 0)
      f.press = smash ? 1.25 : stomp ? 1.7 : 0.65
    }
    const t = a + 0.5 * STEP >= end ? 1 : a / end
    const heavy = smash || stomp
    const lead = end * (1 - t)
    const across = smash ? 12.5 : stomp ? 15.5 : 17.5
    const z = smash ? -34 : stomp ? -29 : -20
    const commit = smoothstep(0, heavy ? 0.73 : 0.87, t)
    // Aim ahead, then commit in world space. Turning late cannot drag the
    // column of the stamp sideways just before it seats.
    const follow = 1 - (heavy ? smoothstep(0.42, 0.56, t) : smoothstep(0.73, 0.88, t))
    if (follow) {
      offset(this.aim, p.position, f.side * across, z, p.yaw)
      f.goal.x = lerp(f.goal.x, this.aim.x + p.velocity.x * lead, follow)
      f.goal.z = lerp(f.goal.z, this.aim.z + p.velocity.z * lead, follow)
      f.goalYaw += follow * angleDelta(f.goalYaw, p.yaw)
    }
    const previous = f.at.y
    if (!heavy) {
      const bed = this.landingHeight(w, f)
      f.goal.y = a === 0 ? bed : lerp(f.goal.y, bed, 0.24)
    }
    lerp3(f.start, f.goal, commit, f.at)
    f.yaw = f.startYaw + angleDelta(f.startYaw, f.goalYaw) * commit
    f.pitch = f.startPitch * (1 - commit)
    f.roll = f.startRoll * (1 - commit)
    if (heavy) {
      const peak = p.position.y + (smash ? 35 : 25)
      // The port hand goes first. Cock the other wide and back over its
      // socket, not between the tusks. Both paths finish on the same tick.
      const trailing = f.side > 0
      const release = smash ? (trailing ? 0.51 : 0.435) : 0.52
      const rise = smoothstep(0, smash ? release : 0.46, t)
      const drop = Math.max(0, (t - release) / (1 - release))
      const gather = rise * (1 - smoothstep(release, smash ? 0.93 : 0.82, t))
      // Drive to the actual first deck under the loaded knuckle, not a
      // street point behind it. The last downward velocity is nonzero.
      f.at.y = lerp(f.start.y, peak, rise)
      if (drop > 0) {
        const { x, z } = f.goal
        const bed = Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, peak))
        const seat = Math.max(p.position.y - f.reachDown, bed)
        const drive = lerp(peak, seat, drop * drop * (1.65 - 0.65 * drop))
        // If a roof gives way during the drop, continue down under the
        // same stroke speed limit rather than skipping to the next deck.
        f.at.y = Math.max(previous - (smash ? 210 : 108) * STEP, drive)
      }
      if (smash) {
        // A heavy hand leaves the bed nails-last. Pull the trailing
        // wrist up over the folded digits while the leading pad opens
        // ahead. Unwind into the same committed descent, never rotate
        // an already loaded print to fake the sag.
        const hang =
          smoothstep(0.065, trailing ? 0.45 : 0.34, t) *
          (1 - smoothstep(trailing ? 0.49 : 0.34, trailing ? 0.86 : 0.69, t))
        offset(
          f.at,
          f.at,
          f.side * ((trailing ? 14 : 10) * gather - (trailing ? 2.8 : 1.2) * hang),
          (trailing ? 18 : 10) * gather + (trailing ? 1.6 : -2.4) * hang,
          f.goalYaw,
        )
        f.pitch += (trailing ? 0.38 : 0.65) * gather - (trailing ? 0.94 : 0.69) * hang
        f.roll += f.side * ((trailing ? 0.33 : 0.22) * gather + 0.13 * hang)
        f.yaw += f.side * (0.42 * hang - 0.28 * gather)
        f.wind = f.side * (trailing ? 0.34 : 0.23) * hang
      } else {
        f.pitch -= 0.24 * gather
        f.yaw += 0.12 * gather
      }
    } else {
      // A single climbing arc instead of stacking a high pick on a
      // separate windup. Turn the nails inward before the elbow crosses;
      // the hand is still falling when the pad catches the next stride.
      const out = smoothstep(0, 0.17, a) * (1 - smoothstep(0.17, 0.395, a))
      const reach = smoothstep(0.055, 0.352, a) * (1 - smoothstep(0.352, end, a))
      const sweep = smoothstep(0.19, 0.414, a) * (1 - smoothstep(0.414, end, a))
      const turn = smoothstep(0.11, 0.34, a) * (1 - smoothstep(0.38, end, a))
      const drop = Math.max(0, (a - 0.315) / (end - 0.315))
      const lift = smoothstep(0, 0.315, a) * (1 - drop * drop * (2.4 - 1.4 * drop))
      f.at.y += (15.5 + 19.5 * high) * lift
      offset(f.at, f.at, f.side * (7.8 * out - 12.5 * sweep), -21.5 * reach, f.goalYaw)
      f.pitch += -0.27 * out + (0.39 + 0.21 * high) * turn
      f.yaw += f.side * (0.18 * out - 0.59 * turn)
    }
    // Rakes and the single stamp still roll about their *free wrist*
    // through the paid sweep. Take over from the solved rotation only once.
    f.freeRoll = smash ? 0 : f.side * 0.132 * commit * smoothstep(0.12, 0.51, Math.abs(f.pitch))
    f.phase = t
    f.flight *= 1 - smoothstep(0, 0.16, a)
    if (t === 1) {
      f.age = 0
      f.landing = true
      f.impact = 0
    }
  }

  private plant(w: World, f: Pad): void {
    const p = w.player
    if (!this.grounded) {
      offset(this.aim, p.position, f.marker.x, f.marker.z, p.yaw)
      f.at.x = lerp(f.at.x + p.velocity.x * STEP, this.aim.x, 0.05)
      f.at.z = lerp(f.at.z + p.velocity.z * STEP, this.aim.z, 0.05)
      f.yaw += 0.05 * angleDelta(f.yaw, p.yaw)
    }
    const ceiling = f.at.y + 0.5
    const { x, z } = f.at
    const floor =
      f.press > 1
        ? Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, ceiling))
        : bearing(w, f.at, f.yaw, ceiling, f.fore)
    const bottom = p.position.y - f.reachDown
    const y = Math.max(floor, bottom)
    f.at.y += clamp(y - f.at.y, Math.min(-21, p.velocity.y) * STEP, 10 * STEP)
    f.seated = Math.abs(f.at.y - floor) <= 0.01
    if (!f.landing && f.age > 0.36 && f.at.y <= p.position.y + 4.1) f.press = 0
    // A bed below a dangling leg is a landing prospect, not a bearing.
    // A high hand may brace against a parapet without climbing onto it.
    f.support = f.seated && floor >= bottom && floor <= p.position.y + 4.1 ? floor : -Infinity
  }

  // Last tick's wall-constrained print must still meet this tick's bed.
  // A scheduled landing, a loaded elbow against a wall or a missing deck
  // cannot wind the tendon. Stored strain can still unwind after release.
  private weigh(p: PlayerState): void {
    const force = this.traction
    force.step(p, this.grounded)
    for (const f of this.pads) {
      f.grip = 0
      if (!this.grounded || !f.seated || f.landing || f.support === -Infinity) continue
      const pin = this.pose.point(f.bone + 2, f.marker, this.link)
      f.grip = 1 - smoothstep(0.04, 0.42, distance(pin, f.at))
    }
    const [l, r, a, b] = this.pads
    this.hands.step(force, l.at, r.at, l.grip, r.grip)
    this.haunches.step(force, a.at, b.at, a.grip, b.grip)
    const front = l.grip + r.grip
    const rear = a.grip + b.grip
    let grade = 0,
      bias = 0
    if (front && rear) {
      // A diagonal and a square stance have different lever arms. Resolve
      // the braking moment between the actual two centres of pressure.
      const hand = r.grip / front,
        foot = b.grip / rear
      const dx = lerp(l.at.x, r.at.x, hand) - lerp(a.at.x, b.at.x, foot)
      const dy = lerp(l.at.y, r.at.y, hand) - lerp(a.at.y, b.at.y, foot)
      const dz = lerp(l.at.z, r.at.z, hand) - lerp(a.at.z, b.at.z, foot)
      const span = Math.max(1, Math.hypot(dx, dz))
      grade = clamp(dy / span, -0.18, 0.18)
      bias = clamp(force.bias(dx, dz, span) - grade, -0.5, 0.5)
    }
    this.incline = lerp(this.incline, grade, force.follow)
    this.foreBias = lerp(this.foreBias, bias, 2 * force.follow)
  }

  private tendon(f: Pad, p: PlayerState, speed: number): void {
    const striking = !f.clearance && f.phase < 1
    const planted = !striking && (f.phase === 1 || f.phase <= 0)
    // Passing the shoulder over a stationary hand strains it further.
    // Measure in the planted heading, not a newly requested turn.
    let drive = 0
    if (f.grip && speed && !f.press) {
      const ahead =
        (f.at.x - p.position.x) * Math.sin(f.yaw) -
        (f.at.z - p.position.z) * Math.cos(f.yaw) +
        f.marker.z
      drive = smoothstep(0, TUNING.caldera.cruise, speed) * (1 - smoothstep(-5, 3, ahead))
    }
    // A planted outside palm spreads and folds under the extra load;
    // catching a stop strains both wrists, even after translation ends.
    const pressure = f.press ? 0 : Math.max(0, this.foreBias + 0.48 * f.side * this.hands.load)
    const load = f.grip * Math.min(1.5, f.load(0) + 0.74 * drive + 0.62 * pressure)
    const stiff = f.side < 0
    f.tension = lerp(f.tension, load, stiff ? 0.43 : 0.31)
    f.give = lerp(f.give, f.tension, stiff ? 0.24 : 0.16)
    if (striking || p.launched) return

    // The wrist folds first; the elbow takes the weight a beat later.
    // Reverse the bank as the elbow rebounds. Keep swing and loaded
    // angles separate so a delayed diagonal cannot accumulate twist.
    const strain = f.tension - f.give
    f.flex = 0.048 * f.tension + 0.095 * strain
    // Load the outer digits first, then roll medially as the body passes.
    const bank = f.side * (0.046 * f.give - 0.21 * strain)
    const fan = f.side * (stiff ? 0.15 : 0.21) * f.tension
    if (planted) {
      f.roll = bank
      f.splay = fan
    } else {
      f.roll += bank
      f.splay += fan
    }
  }

  // A throw removes all four bearings at once. Pilot already moved in XZ;
  // keep the release pose relative to that moving root, gather the feet on
  // the way up and reach down again before returning to street level.
  private airborne(w: World): void {
    const { position: p, velocity: v } = w.player
    if (!this.takeoff) {
      this.takeoff = v.y
      this.grounded = false
      for (const f of this.pads) {
        this.release(f)
        f.begin(this.takeoff / GRAVITY, 0, 0)
        f.start.x -= p.x - v.x * STEP
        f.start.y -= p.y
        f.start.z -= p.z - v.z * STEP
        f.impact = f.tuck = 0
        f.extended = f.seated = false
        f.support = -Infinity
      }
    }
    v.y -= GRAVITY * STEP
    p.y += v.y * STEP
    const t = 1 - v.y / this.takeoff
    const open = smoothstep(0, 1, t)
    const gather = open * (1 - smoothstep(1, 1.8, t))
    let lift = -Infinity
    for (const f of this.pads) {
      const previous = f.at.y
      f.phase = Math.min(1, t)
      f.flight = gather
      f.yaw = f.startYaw + angleDelta(f.startYaw, w.player.yaw) * open
      f.pitch = f.startPitch * (1 - open)
      f.roll = f.startRoll * (1 - open)
      offset(this.aim, p, f.marker.x, f.marker.z + (f.fore ? 2 : -1.5) * gather, w.player.yaw)
      f.at.x = lerp(p.x + f.start.x, this.aim.x, open)
      f.at.z = lerp(p.z + f.start.z, this.aim.z, open)
      f.at.y = p.y + f.start.y * (1 - open) + (f.fore ? 1.4 : 1) * gather
      if (v.y >= 0) continue
      // A wall may still be carrying the wrist away from this track.
      // As in weigh(), the missed print cannot take a vertical load.
      if (f.fore && distance(f.target, this.pose.pivots[f.bone + 2]) > 0.42) continue
      // Only a bearing crossed by this moving sole can catch the mass.
      // Query below the previous height so a thin roof cannot be skipped.
      const bed = bearing(w, f.at, f.yaw, previous, f.fore)
      if (bed >= f.at.y) {
        f.support = bed
        lift = Math.max(lift, bed - f.at.y)
      }
    }
    if (lift === -Infinity) return
    p.y += lift
    v.y = 0
    this.grounded = true
    w.player.launched = false
    for (const f of this.pads) {
      f.at.y += lift
      f.flight = 0
      if (f.at.y - f.support > 0.01) f.support = -Infinity
      else f.landing = f.seated = true
    }
  }

  private support(p: PlayerState): void {
    let stance = this.pads[0]
    let count = 0,
      sum = 0,
      low = Infinity,
      limit = Infinity
    for (const f of this.pads) {
      if (f.support === -Infinity) continue
      if (f.support > stance.support) stance = f
      low = Math.min(low, f.support)
      limit = Math.min(limit, f.support + f.reachDown)
      sum += f.support
      ++count
    }
    const high = stance.support
    if (!count || !this.grounded) {
      // Once in flight a reaching toe cannot brake the fall. Catch the
      // first real bearing as the weight passes onto it.
      if (p.position.y > high) {
        p.velocity.y -= GRAVITY * STEP
        p.position.y += p.velocity.y * STEP
        if (p.position.y > high) {
          this.grounded = false
          return
        }
        p.position.y = high
      }
      if (p.velocity.y < -4) stance.landing = true
    } else {
      // With three or four pins, trim the extremes: a lone raised wrist
      // folds at the elbow, and a single low print cannot sink the pelvis.
      // On a split pair keep the load between its bearings until a third
      // settles the slope. A last pin can catch weight but not lever it up.
      const bed =
        count > 2
          ? (sum - low - high) / (count - 2)
          : count === 2
            ? clamp(p.position.y, low, high)
            : Math.min(p.position.y, high)
      const gap = Math.min(limit, bed) - p.position.y
      p.position.y += clamp(0.2 * gap, -4 * STEP, 6 * STEP)
    }
    this.grounded = true
    p.velocity.y = 0
  }

  step(
    w: World,
    turn: number,
    speed: number,
    stop: number,
    run: number,
    stroke: Stroke | null,
    high: number,
  ): void {
    const p = w.player
    // Let the elbows unwind on release instead of snapping both loaded
    // forearms sideways on the first tick without power.
    this.brace = Math.max(this.brace - 5 * STEP, smoothstep(0, 0.42, p.charge))
    // Only a live draw can turn the hump aside. Ease farther into the
    // trailing hand for near cover, without asking for a second placement.
    const aiming = p.power === 'charging' || p.power === 'channeling'
    const close = aiming ? 1 - smoothstep(12, 46, w.aim.hit.distance) : 0
    const load = aiming ? smoothstep(0.24, 0.87, p.charge) * (1 + 0.38 * close) : 0
    this.lean += clamp(load - this.lean, -(stroke ? 4 : 2.3) * STEP, 2.7 * STEP)
    // Reserve the striking limb before scheduling its diagonal partner.
    for (const f of this.pads) {
      f.age += STEP
      if (!f.fore) continue
      // Compare like with like: last tick's reachable wrist before and
      // after collision, not the distance to an unreachable ground goal.
      const blocked =
        this.grounded && !p.launched && (!f.press || f.phase === 1) && f.at.y < p.position.y + 4.1
          ? smoothstep(0.35, 6, distance(f.target, this.pose.pivots[f.bone + 2]))
          : 0
      f.check = lerp(f.check, blocked, blocked > f.check ? 0.18 : 0.09)
      if (!stroke || p.launched) continue
      const move = stroke.move
      if (move === 'smash' || (f.side < 0 ? move === 'left' : move === 'right' || move === 'stomp'))
        this.strike(w, f, stroke, high)
    }
    if (p.launched) this.airborne(w)
    else {
      if (this.grounded) this.plan(w, speed, turn, stop, run, stroke)
      const tail = stroke?.move === 'tail' ? stroke.age : -1
      for (const f of this.pads) {
        if (f.phase < 1 && f.clearance > 0) this.swing(w, f, speed, turn, stop, run, tail)
        if (f.phase === 1 || (f.phase <= 0 && f.clearance > 0)) this.plant(w, f)
        else f.support = -Infinity
      }
      this.support(p)
    }
    this.weigh(p)
    for (const f of this.pads) {
      if (f.fore) this.tendon(f, p, speed)
      f.placeTarget(this.pose)
    }
    const [left, right, port, starboard] = this.pads
    this.check = Math.max(left.check, right.check)
    this.checkSide = right.check - left.check
    this.foreLift = lerp(this.foreLift, 0.5 * (left.flight + right.flight), 0.26)
    this.hindLift = lerp(this.hindLift, 0.5 * (port.flight + starboard.flight), 0.28)
    const leftLoad = port.load(0),
      rightLoad = starboard.load(0)
    const lead =
      (right.at.x - left.at.x) * Math.sin(p.yaw) - (right.at.z - left.at.z) * Math.cos(p.yaw)
    const walking = left.press === 0 && right.press === 0
    this.stride = lerp(this.stride, walking ? clamp((lead - 0.5) / 8, -1, 1) : 0, 0.15)
    // The ribs and rump take the force after the wrists and hocks.
    this.foreLoad = lerp(this.foreLoad, left.tension + right.tension, 0.27)
    this.hindLoad = lerp(this.hindLoad, leftLoad + rightLoad + Math.max(0, -this.foreBias), 0.32)
    this.shock = left.give + right.give + 0.5 * (port.load(0.12) + starboard.load(0.12))
    this.roll = left.give - right.give
  }

  // Lower the common suspension rather than shortening a bone or sliding a
  // pinned digit when the trunk is reaching the end of its stance interval.
  compression(y: number, load: number): number {
    let need = 0
    for (const f of this.pads) {
      if (f.at.y < y - f.reachDown - 0.05) continue
      if (f.phase > 0 && f.phase < 1 && f.at.y > y + 4.1) continue
      if (f.bone === B.LeftThigh || f.bone === B.RightThigh) {
        need = Math.max(need, this.pose.compression(f.bone, f.target, f.yaw, f.pitch))
      } else {
        const hip = this.pose.point(B.Chest, this.pose.rest[f.bone], this.shoulder)
        const across = (hip.x - f.target.x) ** 2 + (hip.z - f.target.z) ** 2
        // Reserve bend under the driving shoulder and room for its bank.
        // The palm stays on its pin while the chest takes the recoil.
        const flex = (1 - f.flight) * (0.93 * load + (f.side > 0 ? 1.32 * this.lean : 0))
        const reach = f.upper + f.lower - 0.12 - flex
        need = Math.max(need, hip.y - f.target.y - Math.sqrt(Math.max(0, reach * reach - across)))
      }
    }
    return need
  }

  // Shortest swing from each slanted bind link in heading space, then express
  // it in Pose's -Y / X / Z convention. No wrist twist at a straight elbow.
  private align(bone: B, from: V3, to: V3, yaw: number): void {
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const a = sub(this.pose.rest[bone + 1], this.pose.rest[bone], this.bind)
    const dx = to.x - from.x,
      dz = to.z - from.z
    const b = set(this.link, dx * c + dz * s, to.y - from.y, dz * c - dx * s)
    const q = this.turn
    cross(a, b, q)
    q.w = length(a) * length(b) + dot(a, b)
    normalizeQuat(q, q)
    const { x, y, z, w } = q
    this.pose.absolute(
      bone,
      yaw - Math.atan2(2 * (x * z + y * w), 1 - 2 * (x * x + y * y)),
      Math.asin(clamp(2 * (w * x - y * z), -1, 1)),
      Math.atan2(2 * (x * y + w * z), 1 - 2 * (x * x + z * z)),
    )
  }

  private arm(f: Pad, yaw: number, flare: number): void {
    const shoulder = this.pose.point(B.Chest, this.pose.rest[f.bone], this.shoulder)
    const axis = normalize(sub(f.target, shoulder, this.axis), this.axis)
    const a = f.upper,
      b = f.lower
    const d = clamp(distance(shoulder, f.target), Math.abs(a - b) + 0.01, a + b - 0.015)
    // Retain the reachable endpoint for the next wall check. placeTarget
    // rebuilds the requested wrist from the pad before the next solve.
    const wrist = madd(shoulder, axis, d, f.target)
    const along = (a * a - b * b + d * d) / (2 * d)
    const bend = Math.sqrt(Math.max(0, a * a - along * along))
    const heading = yaw + 0.32 * angleDelta(yaw, f.yaw)
    // Elbow points aft, unlike the hind knee. As a hand reaches horizontal
    // carry the pole underneath the shoulder so it cannot flip over the back.
    // Bring the elbows outside the falling fists before loading them.
    // Folding aft under this much compression puts the forearm behind
    // the strike, where a parapet can lever the entire hand off its pin.
    const drive =
      f.press > 1
        ? smoothstep(0.56, 0.91, f.phase) * (f.phase < 1 ? 1 : 1 - smoothstep(0.18, 0.36, f.age))
        : 0
    // Fold the trailing elbow under the ribs; let the leading one take the
    // lateral load outside its pin. Never translate the wrist for recoil.
    const outward =
      f.side * (0.43 + 0.32 * f.flight + flare + 0.73 * drive + 0.38 * f.give - 0.6 * f.check) -
      0.33 * this.brace -
      (f.side > 0 ? 0.71 : 0.27) * this.lean
    // A seated blow takes up the extensor before the elbow comes back.
    // No bearing means no catch; the slower pad carries its twist longer.
    const catchLoad =
      f.phase === 1 && f.press > 1
        ? f.give *
          smoothstep(0.075, f.side < 0 ? 0.16 : 0.22, f.age) *
          (1 - smoothstep(0.23, 0.36, f.age))
        : 0
    const aft = 1 - 1.64 * drive + 0.83 * catchLoad
    const c = Math.cos(heading),
      s = Math.sin(heading)
    const elbow = set(
      this.elbow,
      outward * c - aft * s,
      -smoothstep(-0.83, -0.12, axis.y),
      outward * s + aft * c,
    )
    madd(elbow, axis, -dot(elbow, axis), elbow)
    normalize(elbow, elbow)
    if ((f.press || this.takeoff) && f.phase * f.duration < 0.16) {
      const pole = madd(f.pole, axis, -dot(f.pole, axis), this.link)
      normalize(pole, pole)
      lerp3(pole, elbow, smoothstep(0, 0.16, f.phase * f.duration), elbow)
      normalize(elbow, elbow)
    }
    // The hind knee and elbow close towards each other. As the jet folds
    // both pairs of limbs, use the free rotation about shoulder–wrist to
    // clear the loaded thigh. Don't flare the opposite elbow into a wall.
    const jet = this.pose.jet
    if (jet) {
      const thigh = f.side < 0 ? B.LeftThigh : B.RightThigh
      const hip = this.pose.pivots[thigh]
      const leg = sub(this.pose.pivots[thigh + 1], hip, this.bind)
      const center = madd(shoulder, axis, along, this.aim)
      const point = madd(center, elbow, bend, this.link)
      const delta = sub(point, hip, point)
      const u = clamp(dot(leg, delta) / dot(leg, leg), 0, 1)
      madd(delta, leg, -u, delta)
      // 6.8 m elbow, 6.6–8.6 m thigh, offsets from the bone axes and
      // space for the knee to advance while the elbow rolls out.
      const room = 19.5
      const gap2 = dot(delta, delta)
      const tangent = cross(elbow, axis, leg)
      let roll = 0
      if (gap2 < room * room) {
        // Intersect the elbow circle with a sphere at the nearest point
        // on the thigh. Take the outside arc, fading with load on release.
        const aft = bend - dot(delta, elbow)
        const out = -f.side * dot(delta, tangent)
        const limit = aft + (gap2 - room * room) / (2 * bend)
        const angle = Math.atan2(out, aft) + Math.acos(clamp(limit / Math.hypot(aft, out), -1, 1))
        roll = Math.min(angle, 1.2, 1.25 * jet.drop + Math.abs(jet.ribs), (room - Math.sqrt(gap2)) * 0.4)
      }
      // Reserve motor arc for normal wrist travel, or the post-IK slew
      // limit will pull a seated knuckle off the street.
      f.elbowRoll += clamp(roll - f.elbowRoll, -2.8 * STEP, 2.8 * STEP)
      if (f.elbowRoll) {
        madd(elbow, tangent, f.side * Math.tan(f.elbowRoll), elbow)
        normalize(elbow, elbow)
      }
    } else f.elbowRoll = 0
    madd(shoulder, elbow, bend, elbow)
    madd(elbow, axis, along, elbow)
    this.align(f.bone, shoulder, elbow, heading)
    this.align(f.bone + 1, elbow, wrist, heading)
    const twist = f.wind - f.side * 0.31 * catchLoad
    if (twist) this.pose.pronate(f.bone, twist)
    this.pose.absolute(f.bone + 2, f.yaw + f.splay, f.pitch + f.flex, f.roll + f.freeRoll)
  }

  // Twist about the line between actual hinges, not local Z: these links
  // slope uphill. Recover pitch and yaw for the same outgoing vector with
  // the new roll, so neither the neck pivot nor the muzzle follows the vents.
  private bank(bone: B.Spine | B.Chest, angle: number): number {
    const pose = this.pose,
      base = pose.rest[bone],
      tip = pose.rest[bone + 1]
    const rise = tip.y - base.y,
      run = base.z - tip.z
    const m = pose.skin.matrices,
      i = bone * 16
    const dx = rise * m[i + 4] - run * m[i + 8]
    const dy = rise * m[i + 5] - run * m[i + 9]
    const dz = rise * m[i + 6] - run * m[i + 10]
    const roll = Math.atan2(m[i + 1], m[i + 5]) + angle
    const up = rise * Math.cos(roll)
    const ahead = Math.sqrt(Math.max(0, run * run + up * up - dy * dy))
    const pitch = Math.atan2(dy, ahead) - Math.atan2(up, run)
    const yaw = Math.atan2(dx, -dz) + Math.atan2(rise * Math.sin(roll), ahead)
    pose.absolute(bone, yaw, pitch, roll)
    return yaw
  }

  solve(hips: number, chest: number, flare: number): void {
    if (this.lean) {
      // Only spend slack remaining after suspension. The outer socket's
      // arc length bounds its travel; a straight arm blocks further roll.
      const arm = this.pads[1]
      const socket = this.pose.point(B.Chest, this.pose.rest[arm.bone], this.shoulder)
      const slack = arm.upper + arm.lower - 0.08 - 0.68 * this.lean - distance(socket, arm.target)
      const limit = Math.min(0.19 * this.lean, this.shoulderRoll + 0.57 * STEP)
      this.shoulderRoll = clamp(slack / this.shoulderRadius, 0, limit)
      this.bank(B.Spine, 0.245 * this.lean)
      if (this.shoulderRoll) chest = this.bank(B.Chest, this.shoulderRoll)
    } else this.shoulderRoll = 0
    // Solve both knees before choosing the elbow planes.
    for (let i = 0; i < this.pads.length; i++) {
      const f = this.pads[this.pose.jet ? (i + 2) % 4 : i]
      if (f.bone === B.LeftThigh || f.bone === B.RightThigh)
        this.pose.leg(f.bone, f.target, hips, f.yaw, f.pitch, f.grip)
      else this.arm(f, chest, flare)
    }
  }

  // Emit after solving: a planned touchdown over a vanished deck or beyond
  // the leg's reach has not yet transferred any momentum into the street.
  land(w: World, weight: number): void {
    if (!this.grounded) return
    let sounded = false
    for (const f of this.pads) {
      if (!f.landing || !f.seated) continue
      const at = this.pose.point(f.bone + 2, f.marker, this.aim)
      if (distance(at, f.at) > 0.04) continue
      f.landing = false
      f.age = 0
      f.impact = f.press || weight * (f.fore ? 1.06 : 0.94)
      // Melee owns the one hit and sound of a commanded arm. It shares
      // only its real load response with the locomotion solver.
      // A thrown body can seat all four pads together. Load each tendon
      // separately but don't spend the same landing four times.
      if (!f.press && (!this.takeoff || !sounded)) {
        footfall(w, at, f.side, f.impact)
        sounded = true
      }
    }
    this.takeoff = 0
  }
}
