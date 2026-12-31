import {
  add,
  angleDelta,
  axisAngle,
  clamp,
  copy,
  cross,
  distance,
  dot,
  forward,
  length,
  madd,
  normalize,
  normalizeQuat,
  quat,
  quatMul,
  rigid,
  rotate,
  scale,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { PARENTS, Bone as B } from '../core/rig'
import type { Rig } from '../core/rig'
import type { SkinPose } from '../core/scene'
import type { Animal } from './combat'
import type { Flight } from './flight'
import type { JetStance } from './jet-stance'
import { Suspension } from './traction'

const X = v3(1, 0, 0)
const Z = v3(0, 0, 1)

// Bone frames here are rotations relative to the bind orientation, with origins
// at the moving hinges. Only the palette includes the inverse bind translation.
export class Pose {
  readonly skin: SkinPose
  readonly suspension = new Suspension()
  kneeYield = 0
  gatherDepth = 0
  counterweight = 0
  jet?: JetStance
  flight?: Flight
  clinched?: B
  readonly rest: V3[] = []
  readonly pivots: V3[] = []
  private readonly rotations: Quat[] = []
  private readonly parents: Int8Array
  private readonly tendon: Quat[] = []
  private readonly knuckle = quat()
  private readonly offsets: V3[] = []
  private readonly lengths: number[] = []
  private readonly temp = quat()
  private readonly rotation = quat()
  private readonly translation = v3()
  private readonly target = v3()
  private readonly axis = v3()
  private readonly soles = [
    { y: 0, lift: 0, seat: 0, swivel: 0 },
    { y: 0, lift: 0, seat: 0, swivel: 0 },
  ]
  private readonly knee = v3()
  private readonly bind = v3()
  private readonly posed = v3()
  private readonly solved = Array.from({ length: B.Paddle + 1 }, () => quat())
  private readonly arms = Array.from({ length: B.RightClaw - B.LeftUpperArm + 1 }, () => ({
    inverse: quat(),
    offset: quat(),
  }))

  constructor(readonly rig: Rig) {
    this.skin = {
      id: rig.id,
      matrices: new Float32Array(16 * rig.boneCount),
      color: 0xff1811,
      charge: 0,
      emissive: 0,
    }
    this.parents = rig.parents ?? PARENTS
    const p = rig.pivots
    for (let i = 0; i < rig.boneCount; ++i) {
      const r = v3(p[i * 3], p[i * 3 + 1], p[i * 3 + 2])
      this.rest.push(r)
      const offset = i ? sub(r, this.rest[this.parents[i]]) : v3()
      if (i > B.Paddle) this.tendon.push(quat())
      this.offsets.push(offset)
      this.lengths.push(length(offset))
      this.pivots.push(v3())
      this.rotations.push(quat())
    }
  }

  private angles(yaw: number, pitchUp: number, roll: number): Quat {
    const q = yawQuat(yaw, this.rotation)
    if (pitchUp) quatMul(q, axisAngle(X, pitchUp, this.temp), q)
    if (roll) quatMul(q, axisAngle(Z, roll, this.temp), q)
    return q
  }

  // The glove follows every pass of the elbow/hand solve, including a
  // late wall deflection. Relative turns survive all wrist corrections.
  flex(bone: number, axis: V3, angle: number): void {
    const turn = axisAngle(axis, angle, this.tendon[bone - B.Paddle - 1])
    this.place(bone, quatMul(this.rotations[this.parents[bone]], turn, this.knuckle))
  }

  private place(bone: B, q: Quat): void {
    const parent = this.parents[bone]
    const pivot = this.pivots[bone]
    if (parent >= 0) {
      rotate(this.rotations[parent], this.offsets[bone], pivot)
      add(this.pivots[parent], pivot, pivot)
    }
    const rotation = normalizeQuat(q, this.rotations[bone])
    const offset = rotate(rotation, this.rest[bone], this.translation)
    rigid(sub(pivot, offset, offset), rotation, this.skin.matrices, 16 * bone)
    if ((bone === B.LeftClaw || bone === B.RightClaw) && this.tendon.length) {
      const start = bone === B.LeftClaw ? 0 : 4
      for (let j = start; j < start + 4; j++) {
        const i = B.Paddle + 1 + j
        this.place(i, quatMul(this.rotations[this.parents[i]], this.tendon[j], this.knuckle))
      }
    }
  }

  // The caller places the pelvis pivot first. Absolute rotations keep the head,
  // tail and planted feet stabilised while still inheriting all hinge positions.
  absolute(bone: B, yaw: number, pitchUp = 0, roll = 0): void {
    if (this.jet && bone <= B.Neck) {
      pitchUp += this.jet.bend(bone, this.pivots[bone])
      // Counter-rotate the belt and shoulder line around the loaded print.
      // The long quadruped trunk rolls instead of sweeping the forefeet.
      const broad = this.rig.id === 'caldera'
      const turn = this.jet.twist
      if (bone === B.Pelvis) {
        yaw -= (broad ? 0.018 : 0.12) * turn
        roll -= 0.095 * turn
      } else if (bone === B.Chest) {
        yaw += (broad ? 0.046 : 0.18) * turn
        roll += 0.14 * turn
      }
    }
    if (bone === B.Pelvis) {
      this.suspension.seat(this.pivots[bone])
      yaw += this.suspension.pivot
      roll += this.suspension.bank
      if (this.flight) roll += this.flight.hipRoll(yaw, this.pivots[bone])
    }
    this.place(bone, this.angles(yaw, pitchUp, roll))
  }

  // Relax the *solved* world orientation towards the muscle target. A blocked
  // link keeps its bend between ticks; it doesn't snap back through the wall.
  follow(bone: B, yaw: number, pitch: number, roll: number, gain: number): void {
    const old = this.rotations[bone]
    const wave = bone >= B.Tail0 ? this.flight?.trail(bone) : undefined
    // Bias the muscle target at the heavy end, before the normal lag,
    // slew limit and wall solve. The free tip trails the hip reversal.
    if (this.counterweight && bone >= B.Tail0)
      yaw += this.counterweight * (0.32 - 0.024 * (bone - B.Tail0))
    if (wave) {
      pitch += wave.x
      yaw += wave.y
      roll += wave.z
    }
    const q = this.angles(yaw, pitch, roll)
    const keep = (1 - gain) * (dot(old, q) + old.w * q.w < 0 ? -1 : 1)
    q.x = old.x * keep + q.x * gain
    q.y = old.y * keep + q.y * gain
    q.z = old.z * keep + q.z * gain
    q.w = old.w * keep + q.w * gain
    this.place(bone, q)
  }

  // Wind the radius around the elbow-to-wrist line before setting the
  // independent hand frame. The bind link slopes in all three axes, so
  // this is a signed post-rotation, not an extra world yaw or local roll.
  pronate(first: B, angle: number): void {
    const forearm = first + 1
    const turn = axisAngle(this.offsets[forearm + 1], angle, this.temp)
    this.place(forearm, quatMul(this.rotations[forearm], turn, this.rotation))
  }

  // A target taken from the solved hand already includes its deflection.
  // Consume only that offset; carryArm still records the new IK baseline.
  adoptArm(first: B): void {
    for (let i = first; i <= first + 2; i++) {
      const { offset } = this.arms[i - B.LeftUpperArm]
      offset.x = offset.y = offset.z = 0
      offset.w = 1
    }
  }

  // Compare the next muscle command to the skin the player actually saw.
  // Only the free chains need a second set of frames. Stance IK still owns
  // the load-bearing leg links, and the tail has its own travelling drive.
  saveChains(): void {
    for (let i = B.LeftUpperArm; i <= B.Paddle; i++) {
      if (i === B.LeftThigh) i = B.Tail0
      const q = this.rotations[i]
      const to = this.solved[i]
      to.x = q.x
      to.y = q.y
      to.z = q.z
      to.w = q.w
    }
  }

  // Lift from the last loaded elbow plane, not the free swipe that the
  // gait rebuilt this tick. Preserve twist and let the new shoulder move.
  braceArm(first: B): void {
    for (let i = first; i <= first + 2; i++) this.place(i, this.solved[i])
    this.adoptArm(first)
  }

  // Start on the last pressure-corrected arm, including its twist. The
  // humerus yields first, the ulna trails and the palm keeps its bank as
  // the fingers open. Return each link to gait in rotation space: a wrist
  // target passing close to the shoulder can otherwise reverse the pole.
  unloadArm(first: B, spin: V3, dt: number, retain: number): void {
    for (let i = first; i <= first + 2; i++) {
      const goal = this.rotations[i]
      let q = this.solved[i]
      if (i !== first + 2) {
        // Quaternion half-step; the ulna takes a third of the swing.
        scale(spin, i === first ? 0.5 * dt : dt / 6, this.temp)
        this.temp.w = 1
        q = quatMul(this.temp, q, this.rotation)
      }
      // Roll the empty palm back before the elbow finishes its return,
      // so the two long arcs don't add their peak speed at the tip.
      const keep = i === first + 2 ? retain * retain : retain
      const k = dot(goal, q) + goal.w * q.w < 0 ? -keep : keep
      goal.x = goal.x * (1 - keep) + q.x * k
      goal.y = goal.y * (1 - keep) + q.y * k
      goal.z = goal.z * (1 - keep) + q.z * k
      goal.w = goal.w * (1 - keep) + q.w * k
      this.place(i, goal)
    }
    this.adoptArm(first)
  }

  // Integrate a finite arc on the unit sphere. A switch of elbow pole or
  // release of a loaded joint can't carry the edge through a whole building
  // in one tick. Rebuild the distal pivots, never interpolate matrix columns.
  private drive(i: B, arc: number): boolean {
    const previous = this.solved[i]
    const goal = this.rotations[i]
    let cosine = dot(previous, goal) + previous.w * goal.w
    let c = Math.abs(cosine)
    if (1 - c <= arc * arc * 0.125) return false
    if (this.clinched === i + 2) {
      // Folding a loaded elbow can ask for almost a half turn of upper
      // arm twist while the elbow itself travels only centimetres. Spend
      // the same arc on swing first. A post-turn around the bind link
      // changes only the skin's roll, never the elbow or the hooked pad.
      const roll = this.temp
      scale(this.offsets[i + 1], 1 / this.lengths[i + 1], roll)
      roll.w = 0
      quatMul(goal, roll, roll)
      const b = dot(previous, roll) + previous.w * roll.w
      const peak = Math.sqrt(c * c + b * b)
      if (peak > c) {
        // Along that family of poses the absolute dot rises from c to
        // peak. Stop at the first admissible roll, or the closest one
        // when the swing alone still needs the ordinary slew limit.
        const half = Math.atan2(Math.abs(b), c) - Math.acos(Math.min(1, Math.cos(0.5 * arc) / peak))
        const u = Math.cos(half), v = Math.sin(half) * (cosine * b < 0 ? -1 : 1)
        goal.x = goal.x * u + roll.x * v
        goal.y = goal.y * u + roll.y * v
        goal.z = goal.z * u + roll.z * v
        goal.w = goal.w * u + roll.w * v
        cosine = dot(previous, goal) + previous.w * goal.w
        c = Math.abs(cosine)
        if (1 - c <= arc * arc * 0.125) {
          this.place(i, goal)
          return true
        }
      }
    }
    const step = Math.sin(0.5 * arc) / Math.sqrt(1 - c * c)
    const keep = Math.cos(0.5 * arc) - c * step
    const s = cosine < 0 ? -step : step
    goal.x = previous.x * keep + goal.x * s
    goal.y = previous.y * keep + goal.y * s
    goal.z = previous.z * keep + goal.z * s
    goal.w = previous.w * keep + goal.w * s
    this.place(i, goal)
    return true
  }

  driveTail(arc: number): void {
    let displaced = false
    for (let i = B.Tail0; i <= B.Paddle; i++) {
      // Short, light links at the tip can overtake a loaded root.
      if (this.drive(i, arc * (1 + 0.105 * (i - B.Tail0)))) displaced = true
      else if (displaced) this.place(i, this.rotations[i])
    }
  }

  // The gait rebuilds each arm from scratch. Carry the previous constraint in
  // the link's own frame: a change of heading or a commanded swing transports
  // the loaded arm too. Only the return from deflection has a slew limit.
  carryArm(first: B, release: number, arc: number): void {
    // Limit a free swing, never the elbow fold required to hold a loaded
    // palm still as the chest drops. Keep real contact deflection below.
    const pinned = this.flight?.seated(first)
    let displaced = false
    for (let i = first; i <= first + 2; i++) {
      const { inverse, offset } = this.arms[i - B.LeftUpperArm]
      const q = this.rotations[i]
      scale(q, -1, inverse)
      inverse.w = q.w
      const half = Math.acos(Math.min(1, Math.abs(offset.w))) - release * 0.5
      if (half > 0) {
        axisAngle(offset, offset.w < 0 ? -2 * half : 2 * half, this.temp)
        this.place(i, quatMul(q, this.temp, this.rotation))
        displaced = true
      } else if (displaced) this.place(i, q)
      if (!pinned && this.drive(i, arc * (1 + 0.26 * (i - first)))) {
        // Motor lag is not a new wall constraint. Transport only the
        // residual elastic offset into the post-contact measurement.
        scale(q, -1, inverse)
        inverse.w = q.w
        if (half > 0) quatMul(this.temp, inverse, inverse)
        displaced = true
      }
    }
    if (displaced && !pinned) this.flight?.clearPalm(first)
  }

  retainArm(first: B): void {
    for (let i = first; i <= first + 2; i++) {
      const { inverse, offset } = this.arms[i - B.LeftUpperArm]
      quatMul(inverse, this.rotations[i], offset)
    }
  }

  // Add a world-space swing to an already posed branch. Carry the aperture
  // with the jaw: on Caldera the emitter lies between two different bones.
  turn(first: B, last: B, turn: Quat, mouth?: V3): void {
    if (mouth) {
      const pivot = this.pivots[first]
      sub(mouth, pivot, this.translation)
      add(pivot, rotate(turn, this.translation, this.translation), mouth)
    }
    for (let b = first; b <= last; b++)
      this.place(b, quatMul(turn, this.rotations[b], this.rotation))
  }

  get headYaw(): number {
    const m = this.skin.matrices
    return Math.atan2(-m[16 * B.Head + 8], m[16 * B.Head + 10])
  }

  // Rotate only the swing component. Rebuilding a forearm from world yaw
  // here would undo pronation and flip the back of a hook through the wrist.
  private redirect(bone: B, target: V3): void {
    const link = this.offsets[bone + 1]
    const a = rotate(this.rotations[bone], link, this.bind)
    const b = sub(target, this.pivots[bone], this.posed)
    const q = this.temp
    cross(a, b, q)
    q.w = this.lengths[bone + 1] * length(b) + dot(a, b)
    this.place(bone, quatMul(normalizeQuat(q, q), this.rotations[bone], this.rotation))
  }

  // Pin or guide a wrist without stretching either link. Transport the
  // authored elbow plane, not a global pole that switches sides mid-swing.
  // The goal can be the old wrist itself after a shoulder has been moved.
  reachArm(upper: B, goal: V3): void {
    const elbow = upper + 1,
      wrist = upper + 2
    const target = copy(goal, this.target)
    const a = this.lengths[elbow],
      b = this.lengths[wrist]
    const shoulder = this.pivots[upper]
    const arm = sub(this.pivots[elbow], shoulder, this.bind)
    const fore = sub(this.pivots[wrist], this.pivots[elbow], this.posed)
    const pole = cross(arm, fore, this.knee)
    this.place(upper, this.rotations[upper])
    const axis = sub(target, shoulder, this.axis)
    const d = clamp(length(axis), Math.abs(b - a) + 0.01, a + b - 0.015)
    normalize(axis, axis)
    madd(shoulder, axis, d, target)
    if (length(pole) < 0.01) cross(rotate(this.rotations[upper], Z, arm), axis, pole)
    cross(axis, pole, pole)
    const along = (d * d + a * a - b * b) / (2 * d)
    const bend = Math.sqrt(Math.max(0, a * a - along * along))
    scale(normalize(pole, pole), bend, pole)
    add(shoulder, madd(pole, axis, along, pole), pole)
    this.redirect(upper, pole)
    this.place(elbow, this.rotations[elbow])
    this.redirect(elbow, target)
    this.place(wrist, this.rotations[wrist])
  }

  // The normal Jacobian of a hinge is r × n. Spend one finite allowance
  // across all hinges and contacts, not a full inverse-Jacobian step on
  // every nearly axial sample. Summed hinge turns bound the rotation of
  // every downstream link. Unbudgeted callers need only the projection.
  bend(
    first: B,
    last: B,
    bone: B,
    point: V3,
    normal: V3,
    depth: number,
    allowance = Infinity,
  ): number {
    const lever = this.target,
      axis = this.axis
    // point may itself be a pivot in the suffix being rebuilt.
    const contact = copy(point, this.posed)
    // A lateral check on the shaft can otherwise roll its underside into
    // the very deck which carries it. Slide round verticals in yaw; the
    // ground and roof normals still get the full lifting Jacobian.
    const slide = first >= B.Tail0 && !normal.y
    let leverage = 0,
      reach = 0
    for (let i = first; i <= bone; i++) {
      cross(sub(contact, this.pivots[i], lever), normal, axis)
      if (slide) axis.x = axis.z = 0
      const square = dot(axis, axis)
      leverage += square
      if (allowance !== Infinity) reach += Math.sqrt(square)
    }
    if (!leverage || !allowance) return 0
    const requested = depth / (leverage + 0.15)
    const gain = 0.5 * (requested * reach > allowance ? allowance / reach : requested)
    const turn = this.temp
    turn.x = turn.y = turn.z = 0
    turn.w = 1
    for (let i = first; i <= last; i++) {
      if (i <= bone) {
        cross(sub(contact, this.pivots[i], lever), normal, axis)
        if (slide) axis.x = axis.z = 0
        madd(turn, axis, gain, turn)
      }
      this.place(i, quatMul(turn, this.rotations[i], this.rotation))
    }
    return Math.min(allowance, requested * reach)
  }

  local(bone: B, yaw: number, pitchUp: number, roll = 0): void {
    const q = this.angles(yaw, pitchUp, roll)
    this.place(bone, quatMul(this.rotations[this.parents[bone]], q, q))
  }

  attitude(bone: B): Readonly<Quat> {
    return this.rotations[bone]
  }

  // A contact belongs to a material point of this link, not to a fixed
  // offset from the root. The inverse of the rigid palette uses Rᵀ.
  unpoint(bone: B, world: Readonly<V3>, out: V3): V3 {
    const m = this.skin.matrices
    const i = bone * 16
    const x = world.x - m[i + 12]
    const y = world.y - m[i + 13]
    const z = world.z - m[i + 14]
    out.x = m[i] * x + m[i + 1] * y + m[i + 2] * z
    out.y = m[i + 4] * x + m[i + 5] * y + m[i + 6] * z
    out.z = m[i + 8] * x + m[i + 9] * y + m[i + 10] * z
    return out
  }

  point(bone: B, rest: Readonly<V3>, out: V3): V3 {
    const m = this.skin.matrices,
      i = bone * 16
    const { x, y, z } = rest
    out.x = m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12]
    out.y = m[i + 1] * x + m[i + 5] * y + m[i + 9] * z + m[i + 13]
    out.z = m[i + 2] * x + m[i + 6] * y + m[i + 10] * z + m[i + 14]
    return out
  }

  // Pressure and attack samples use the articulated link along the
  // cutting edge. Keep their public part ID at the wrist: impulses go up
  // the arm, not through the unrelated leg/tail slots in palette order.
  contactBone(bone: B, rest: Readonly<V3>): B {
    if ((bone === B.LeftClaw || bone === B.RightClaw) && this.tendon.length) {
      const root = B.Paddle + (bone === B.LeftClaw ? 1 : 5)
      if (this.rig.id === 'caldera') {
        const wrist = this.rest[bone]
        const reach = wrist.z - rest.z
        if (reach > 5.7) {
          const span = (rest.x - wrist.x) * (bone === B.LeftClaw ? -1 : 1)
          bone = root + (span > 0.41 * reach ? 2 : span < -0.35 * reach ? 0 : 1)
        }
      } else if (rest.y < this.rest[root].y) {
        bone = rest.y < this.rest[root + 1].y ? root + 1 : root
      }
    }
    return bone
  }

  surface(bone: B, rest: Readonly<V3>, out: V3): V3 {
    return this.point(this.contactBone(bone, rest), rest, out)
  }

  // Rotate the actual slanted bind link onto the solved segment. Keep its twist
  // in the animal's heading rather than rebuilding a basis near a straight knee.
  private swing(bone: B, from: V3, to: V3, yaw: number): void {
    const heading = yawQuat(yaw, this.rotation)
    const a = rotate(heading, this.offsets[bone + 1], this.bind)
    const b = sub(to, from, this.posed)
    const q = this.temp
    cross(a, b, q)
    q.w = this.lengths[bone + 1] * length(b) + dot(a, b)
    this.place(bone, quatMul(normalizeQuat(q, q), heading, q))
  }

  // Measure descent on the solved pad, not at the hip or a future step
  // goal. The long digits trail the heel on approach and settle under load.
  // Nacre has the opposite linkage: the ball catches first and the hock
  // rolls down around it. No extra footprint or strike accompanies either.
  settleFeet(supports: Animal['supports'], stamping: boolean): void {
    const ball = this.rig.id === 'nacre'
    const broad = this.rig.id === 'caldera'
    for (let i = 0; i < 2; i++) {
      const foot = i ? B.RightFoot : B.LeftFoot
      const state = this.soles[i]
      const y = this.pivots[ball ? foot + 1 : foot].y
      const descent = state.y - y
      const driven = stamping && i === 1 && !broad
      const weight = supports[supports.length - 2 + i].bearingWeight
      // Peel from the last seated digit, not the ankle (which can rise
      // over a still-pinned ball). Never curl through the departing print.
      const height = this.pivots[foot + 1].y
      if (weight || !state.y || driven) state.seat = height
      state.y = y
      if (!weight && !driven && !this.flight && descent < 0 && height > state.seat) {
        const curl = Math.min(0.26, -1.1 * descent, 0.092 * (height - state.seat))
        const toes = foot + 1
        this.place(toes, quatMul(this.rotations[toes], axisAngle(X, -curl, this.temp), this.rotation))
      }
      if (!state.lift && (driven || descent < 0.02)) continue
      const goal = driven || weight ? 0 : clamp((descent - 0.02) * 1.4, 0, broad ? 0.2 : 0.15)
      state.lift += clamp(goal - state.lift, -0.016 - 0.006 * weight, 0.034)
      if (!state.lift) continue
      if (!ball) {
        const toes = foot + 1
        const curl = axisAngle(X, state.lift, this.temp)
        this.place(toes, quatMul(this.rotations[toes], curl, this.rotation))
      } else {
        // Preserve the full terrain fit and pressure point. Shift the
        // ankle by the difference between the old and new ball vectors,
        // then fit both links using the already-solved knee plane.
        const curl = axisAngle(X, -0.61 * state.lift, this.temp)
        this.place(foot, quatMul(this.rotations[foot], curl, this.rotation))
        const span = rotate(this.rotations[foot], this.offsets[foot + 1], this.target)
        this.reachArm(foot - 2, sub(this.pivots[foot + 1], span, span))
        this.place(foot + 1, this.rotations[foot + 1])
      }
    }
  }

  // The toe hinge sits above the street. Roll about that hinge at push-off
  // (toes stay flat), but about the heel's ground contact at touchdown.
  private ankleTarget(ankle: B, sole: V3, yaw: number, flex: number): V3 {
    const target = this.target
    const rest = this.rest[ankle]
    target.x = sole.x
    target.y = sole.y + rest.y
    target.z = sole.z
    if (flex) {
      const ball = this.rest[ankle + 1]
      const z = flex < 0 ? ball.z - rest.z : 1.7
      const height = flex < 0 ? rest.y - ball.y : rest.y
      const sin = Math.sin(flex),
        drop = 1 - Math.cos(flex)
      const along = z * drop + height * sin
      target.x -= along * Math.sin(yaw)
      target.z += along * Math.cos(yaw)
      target.y += z * sin - height * drop
    }
    return target
  }

  // Solve pelvic compression and knee bend against the same ankle: using
  // the flat sole here lets the IK pull a rolling heel off its world pin.
  compression(thigh: B.LeftThigh | B.RightThigh, sole: V3, yaw: number, flex: number): number {
    const hip = this.point(B.Pelvis, this.rest[thigh], this.pivots[thigh])
    const target = this.ankleTarget(thigh + 2, sole, yaw, flex)
    const reach = this.lengths[thigh + 1] + this.lengths[thigh + 2] - 0.12
    const across = (target.x - hip.x) ** 2 + (target.z - hip.z) ** 2
    return hip.y - target.y - Math.sqrt(Math.max(0, reach ** 2 - across))
  }

  // Caldera can turn the rump so far over one print that the bent shin
  // runs into the belly. Swivel the knee around the hip–ankle line, not
  // the shin around its own shaft: neither the sole nor its twist moves.
  private clearHaunch(hip: V3, side: number, along: number, bend: number, grip?: number): void {
    const state = this.soles[side < 0 ? 0 : 1]
    if (!grip && !state.swivel) return
    const { axis, knee, pivots } = this
    const tangent = cross(axis, knee, this.translation)
    // A second IK pass seating the same hock on a grade reuses the turn.
    if (grip !== undefined) {
      let target = 0
      if (grip) {
        // Soft belly envelope along the two hinges. Allow for the deeper
        // flank under the spine and about five metres of padded shin.
        const trunk = sub(pivots[B.Spine], pivots[B.Pelvis], this.bind)
        const radial = sub(hip, pivots[B.Pelvis], this.posed)
        madd(radial, axis, along, radial)
        add(radial, knee, radial)
        const t = clamp(dot(radial, trunk) / dot(trunk, trunk), 0, 1)
        madd(radial, trunk, -t, radial)
        const gap = length(radial)
        const depth = 18.3 + 2.8 * t - gap
        if (depth > 0) {
          // Metres of clearance per radian. A straight knee or a turn
          // that would drive it farther in cannot supply the reaction.
          const lever = side * dot(tangent, radial) / gap
          if (lever > 0)
            target = grip * Math.min(0.38, 2.8 / bend, depth * lever / (lever * lever + 2.25))
        }
      }
      const delta = target - state.swivel
      state.swivel += clamp(delta * (delta > 0 ? 0.4 : 0.18), -0.02, 0.04)
      if (!target && state.swivel < 0.0001) state.swivel = 0
    }
    if (state.swivel) {
      scale(knee, Math.cos(state.swivel), knee)
      madd(knee, tangent, side * Math.sin(state.swivel), knee)
    }
  }

  leg(
    thigh: B.LeftThigh | B.RightThigh,
    sole: V3,
    bodyYaw: number,
    footYaw: number,
    flex: number,
    grip?: number,
  ): void {
    const shin = thigh + 1,
      ankle = thigh + 2
    const hip = this.point(B.Pelvis, this.rest[thigh], this.pivots[thigh])
    const target = this.ankleTarget(ankle, sole, footYaw, flex)
    this.flight?.leg(thigh, target, footYaw)
    const axis = normalize(sub(target, hip, this.axis), this.axis)
    const a = this.lengths[shin],
      b = this.lengths[ankle]
    const d = clamp(distance(hip, target), Math.abs(b - a) + 0.01, a + b - 0.015)
    // An ankle dangling over a ledge cannot reach the low ground. Solve
    // both links against the same reachable endpoint, preserving bone length.
    madd(hip, axis, d, target)
    const along = (d * d + a * a - b * b) / (2 * d)
    const bend = Math.sqrt(Math.max(0, a * a - along * along))
    const side = thigh === B.LeftThigh ? -1 : 1
    const yaw = bodyYaw + 0.4 * angleDelta(bodyYaw, footYaw) + 0.6 * this.suspension.pivot
    // Open the knees around the sinking belly. Only turn the pole;
    // compression and the actual ankle target still determine the bend.
    // Leave a lane outside the hocks for the knuckle walker's elbows.
    const spread = (0.13 + 0.1 * this.gatherDepth +
      (this.jet ? (this.rig.id === 'caldera' ? -0.025 : 0.063) * this.jet.drop : 0)) * side
    const knee = forward(yaw + spread + (this.flight?.knee(side) ?? 0), 0, this.knee)
    madd(knee, axis, -dot(knee, axis), knee)
    scale(normalize(knee, knee), bend, knee)
    if (this.rig.id === 'caldera') this.clearHaunch(hip, side, along, bend, grip)
    madd(knee, axis, along, knee)
    add(knee, hip, knee)
    this.swing(thigh, hip, knee, yaw)
    this.swing(shin, knee, target, yaw)
    this.absolute(ankle, footYaw, flex)
    this.local(ankle + 1, 0, flex < 0 ? -flex : -0.65 * flex)
  }
}
