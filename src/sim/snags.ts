import {
  add,
  clamp,
  cross,
  distanceSq,
  dot,
  length,
  lengthSq,
  madd,
  quat,
  quatMul,
  rotate,
  scale,
  set,
  sub,
  v3,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Bone } from '../core/rig'
import { GRAVITY, STEP, type RayHit } from '../core/world'
import type { Articulation } from './articulation'
import type { Chunk } from './debris'
import type { Pose } from './pose'
import { ScutePatch, scoreScute } from './scute-wear'

interface Bank {
  id: number
  pose: Pose
  rig?: Articulation
  slots: Pin[]
  previous: Float32Array
}

// Local elastic response only. Rubble.impact owns translation, health and
// rooted yaw. Here only the mass beyond the shoulder / neck or the hanging
// trunk takes the short pulse before the rest of the body follows.
function flexure(bone: Bone, mass: number, body: number): number {
  const arm = bone >= Bone.LeftUpperArm && bone <= Bone.RightClaw
  const head = bone >= Bone.Neck && bone <= Bone.Head
  const share = arm ? 0.055 : head ? 0.085 : 0.28
  return mass / body * (1 / share - 1)
}

function inverse(q: Readonly<Quat>, out: Quat): Quat {
  set(out, -q.x, -q.y, -q.z)
  out.w = q.w
  return out
}

// A bent sheet caught behind a plate, not an extra rendering of a sheet.
// One edge can take one load. The same rigid body remains in the sweep,
// water, blast and pair solvers throughout, including the frame it lets go.
export class Pin {
  occupied = false
  private readonly patch = new ScutePatch()
  private readonly contact = v3()
  private radius = 0
  private load = 0
  private readonly lever = v3()
  private readonly socket = quat()
  private readonly arm = v3()
  private readonly goal = v3()
  private readonly bend = v3()
  private readonly axis = v3()
  private readonly drag = v3()
  private readonly turn = quat()
  private readonly temp = quat()
  private capacity = 0
  private tilt = 0
  private stroke = 0
  private wear = 0
  private work = 0
  private tick = 0

  constructor(
    readonly owner: Bank,
    readonly bone: Bone,
  ) {}

  overlaps(site: V3, radius: number): boolean {
    return this.occupied && distanceSq(site, this.patch.site) < (this.radius + radius) ** 2
  }

  attach(a: Chunk, hit: Snags, velocity: V3, closing: number, capacity: number, tick: number, load: number): void {
    const pose = this.owner.pose
    const inv = inverse(pose.attitude(this.bone), this.temp)
    this.patch.adopt(hit.patch)
    this.radius = a.radius
    this.load = load
    quatMul(inv, a.rotation, this.socket)
    const r = sub(hit.at, a.position, this.arm)
    const rel = sub(velocity, a.velocity, this.goal)
    cross(a.spin, r, this.bend)
    rotate(inv, sub(rel, this.bend, this.drag), this.drag)
    rotate(inverse(a.rotation, this.temp), r, this.lever)
    this.capacity = capacity
    this.tilt = 0.035 / ((a.radius + length(r)) * STEP)
    this.stroke = Math.min(0.16, 0.08 + 0.06 * a.radius)
    this.wear = this.work = 0
    this.tick = tick
    this.occupied = true
    a.snag = this
    scoreScute(pose, this.patch.site, this.patch.normal, this.drag, a.radius, 0.5 * a.mass * closing ** 2, tick * STEP)
    set(this.drag, 0, 0, 0)

    // The hook stops the struck corner, not the centre. Some angular
    // momentum about that corner survives the inelastic folding of steel.
    const inertia = 0.23 * a.radius ** 2
    const swing = cross(r, rel, this.bend)
    madd(swing, a.spin, inertia, swing)
    scale(swing, 0.32 / (inertia + lengthSq(r)), a.spin)
    cross(a.spin, r, this.bend)
    sub(velocity, this.bend, a.velocity)
    this.owner.rig?.load(hit.at, sub(rel, this.bend, rel), -load, this.bone, false)
  }

  release(a: Chunk): void {
    if (this.work > 0) {
      scoreScute(this.owner.pose, this.patch.site, this.patch.normal, this.drag, a.radius, this.work, this.tick * STEP, true)
    }
    a.snag = undefined
    this.occupied = false
  }

  drive(a: Chunk): void {
    this.tick++
    if (a.immersed) {
      this.release(a)
      return
    }
    const pose = this.owner.pose
    const frame = pose.attitude(this.bone)
    // A torsion spring straightens the fold. Use the short arc even when
    // the bone's quaternion changes sign across the yaw seam.
    const q = quatMul(frame, this.socket, this.turn)
    quatMul(q, inverse(a.rotation, this.temp), q)
    const s = length(q)
    const k = s > 1e-8 ? (2 * Math.atan2(s, Math.abs(q.w))) / (s * STEP) : 2 / STEP
    scale(q, q.w < 0 ? -k : k, q)
    const dw = scale(sub(q, a.spin, q), 0.31, this.temp)

    // Constrain the actual material point on each body. Rubble integrates
    // v*dt - g*dt²/2 after this solve. A force at r turns the free end:
    // the parallel-axis term accounts for the translation that turn saves.
    const r = rotate(a.rotation, this.lever, this.arm)
    const point = this.patch.point(pose.rig, pose.skin.matrices, this.contact, this.bend)
    const dv = add(point, rotate(frame, this.drag, this.goal), this.goal)
    sub(dv, a.position, dv)
    scale(sub(dv, r, dv), 1 / STEP, dv)
    dv.y += 0.5 * GRAVITY * STEP
    sub(dv, a.velocity, dv)
    const b = add(a.spin, dw, this.bend)
    sub(dv, cross(b, r, b), dv)
    const inertia = 0.23 * a.radius ** 2
    scale(cross(r, dv, b), 0.72 / (inertia + lengthSq(r)), b)
    add(dw, b, dw)
    sub(dv, cross(b, r, b), dv)

    // Once a second edge bears on the plate the hinge can still twist,
    // but must not swing the far corner through the hide. Bound tilt by
    // the remaining 35 mm contact band at the longest possible lever.
    const n = rotate(frame, this.patch.normal, this.axis)
    sub(q, dw, q)
    madd(q, n, -dot(q, n), q)
    const tilt = lengthSq(q)
    if (tilt > this.tilt ** 2) {
      scale(q, 1 - this.tilt / Math.sqrt(tilt), q)
      add(dw, q, dw)
      sub(dv, cross(q, r, b), dv)
    }

    // Steel yields at finite force. Unmet travel draws out the bent tongue
    // and shortens the remaining bearing surface; steady transport costs no
    // stroke. A breaking shock leaves the incoming momentum untouched.
    const demand = Math.sqrt(lengthSq(dv) + inertia * lengthSq(dw))
    const limit = this.capacity * STEP * (1 - (0.5 * this.wear) / this.stroke)
    let traction = 0.72 * limit
    if (demand > traction) {
      // Tangential traction gives before the lip pulls out normally. Carry
      // the plastic part of that slide into the next target in the skin's
      // frame: the edge can cut along the plate, not tunnel into it.
      add(dv, cross(dw, r, b), b)
      const normal = dot(n, b)
      traction += 0.28 * limit * Math.min(1, (normal / demand) ** 2)
      madd(b, n, -normal, b)
    }
    let fraction = 1
    if (demand > traction) {
      const spent = Math.min((demand - traction) * STEP, this.stroke - this.wear)
      rotate(inverse(frame, this.turn), b, b)
      madd(this.drag, b, -spent / Math.max(demand, length(b)), this.drag)
      const work = (traction * spent) / STEP
      this.work += a.mass * work
      this.wear += spent
      a.crush(work)
      if (demand > 1.8 * limit) {
        this.release(a)
        return
      }
      // On a progressive tear the remaining tongue bears only until the
      // last millimetre of stroke. Keep that fraction of the moment, not
      // the full bone correction or an abrupt zero-torque departure.
      fraction = (traction / demand) * Math.min(1, spent / ((demand - traction) * STEP))
    }
    madd(a.velocity, dv, fraction, a.velocity)
    madd(a.spin, dw, fraction, a.spin)
    this.owner.rig?.load(point, dv, -this.load * fraction, this.bone, false)
    if (this.wear >= this.stroke) this.release(a)
  }
}

export class Snags {
  private readonly banks = new Map<number, Bank>()
  private readonly offset = v3()
  private readonly relative = v3()
  private readonly velocity = v3()
  private readonly rest = v3()
  private readonly unturn = quat()
  private readonly tangent = v3()
  private readonly impulse = v3()
  readonly patch = new ScutePatch()
  readonly at = v3()
  readonly normal = v3()

  armour(id: number, pose: Pose, rig?: Articulation): void {
    this.banks.set(id, { id, pose, rig, slots: [], previous: pose.skin.matrices.slice() })
  }

  remember(): void {
    for (const bank of this.banks.values()) bank.previous.set(bank.pose.skin.matrices)
  }

  private motion(owner: Bank, bone: Bone, point: V3): V3 {
    const r = owner.pose.unpoint(bone, point, this.rest)
    const m = owner.previous
    const i = 16 * bone
    const v = this.velocity
    set(
      v,
      m[i] * r.x + m[i + 4] * r.y + m[i + 8] * r.z + m[i + 12],
      m[i + 1] * r.x + m[i + 5] * r.y + m[i + 9] * r.z + m[i + 13],
      m[i + 2] * r.x + m[i + 6] * r.y + m[i + 10] * r.z + m[i + 14],
    )
    return scale(sub(point, v, v), 1 / STEP, v)
  }

  // Solve the edge's normal effective mass, then shear in the plane that
  // preserves zero normal speed at that same point. Grazes below the work
  // threshold still deflect but cannot gouge the plate or arrest a slide.
  private deflect(a: Chunk, owner: Bank, bone: Bone, closing: number, load: number, tick: number): number {
    const { offset: r, normal: n, relative: rel, tangent, impulse, rest, patch } = this
    const inertia = 0.23 * a.radius ** 2
    const rn = dot(r, n)
    const kn = 1 + lengthSq(cross(r, n, rest)) / inertia
    const change = closing / kn
    scale(n, change, impulse)
    let work = 0.5 * change * closing
    if (closing >= 2 && a.mass * work >= 4) {
      const factor = change * rn / inertia
      madd(rel, n, -closing - rn * factor, tangent)
      madd(tangent, r, factor, tangent)
      const speed = length(tangent)
      if (speed > 0.01) {
        scale(tangent, 1 / speed, tangent)
        const coupling = -rn * dot(r, tangent) / inertia
        const kt = 1 + lengthSq(cross(r, tangent, rest)) / inertia - coupling ** 2 / kn
        const mu = a.material === 'steel' ? 0.26 : 0.39
        const scrape = Math.min(speed / kt, mu * change / (1 + mu * coupling / kn))
        madd(tangent, n, -coupling / kn, tangent)
        madd(impulse, tangent, scrape, impulse)
        work += scrape * (speed - 0.5 * kt * scrape)
      }
      // A shattering slab spends most of its work in the slab. Its crush
      // record also carries the original shear into the landing breakup.
      const share = a.material === 'steel' ? 0.44 : a.material === 'concrete' ? 0.21 : 0.09
      const drag = rotate(inverse(owner.pose.attitude(bone), this.unturn), rel, rest)
      scoreScute(owner.pose, patch.site, patch.normal, drag, a.radius, share * a.mass * work, tick * STEP)
      owner.rig?.load(this.at, impulse, -load, bone, false)
    }
    a.crush(work)
    madd(a.velocity, impulse, 1, a.velocity)
    madd(a.spin, cross(r, impulse, rest), 1 / inertia, a.spin)
    // Rubble computes its receipt using the whole chunk's mass. Return
    // only the transferred normal impulse per tonne, not the tip speed.
    return dot(impulse, n)
  }

  catch(a: Chunk, h: RayHit, tick: number): number {
    if (
      a.snag ||
      a.immersed ||
      a.snagAfter > tick ||
      a.cooldown ||
      a.material === 'asphalt' ||
      a.mass > 40 ||
      a.radius < 0.44 ||
      a.radius > 5 ||
      a.position.y <= a.extent.y + 0.4
    )
      return 0
    const owner = this.banks.get(h.id)
    const bone = h.part
    if (!owner || bone < 0 || bone > Bone.Paddle || bone === Bone.Jaw) return 0
    const thin = Math.min(a.size.x, a.size.y, a.size.z)
    if (thin > 1 || a.radius < thin * 1.6) return 0
    // Pressure sphere centres miss the outer tip speed in fast rotations.
    // Use the relative speed at *this* material point on the actual link.
    const rel = sub(this.motion(owner, bone, a.position), a.velocity, this.relative)
    const speedSq = lengthSq(rel)
    const incident = speedSq + 0.23 * a.radius ** 2 * lengthSq(a.spin)
    const tumbling = speedSq < 2.2 ** 2
    if (incident > 65 ** 2 || (tumbling && (incident < 2.2 ** 2 || a.mass * incident < 8))) return 0
    // A miss is not a rebound. Re-test the pressure overlap before a
    // narrow edge has time to travel through the whole scute.
    a.snagAfter = tick + 2
    set(this.normal, rel.x, rel.y, rel.z)
    // A zero-distance ray only proves overlap with the coarse pressure
    // sphere. Require an actual normally closing, visible mesh contact.
    if (!this.patch.strike(owner.pose, bone, a, this.at, this.normal)) return 0
    const local = sub(this.at, a.position, this.offset)
    const v = this.patch.point(owner.pose.rig, owner.previous, this.velocity, this.rest)
    scale(sub(this.at, v, v), 1 / STEP, v)
    sub(v, a.velocity, rel)
    sub(rel, cross(a.spin, local, this.rest), rel)
    const closing = dot(rel, this.normal)
    if (closing <= 0 || closing > 65 || (tumbling && closing < 2)) return 0
    a.snagAfter = tick + 5
    const load = flexure(bone, a.mass, h.mass)
    // No limb-wide immunity when a tooth is occupied. Two separated folds
    // can carry steel; a third hit still reacts, without stacking sockets.
    const first = bone * 2
    const slot = owner.slots[first]?.occupied ? first + 1 : first
    if (
      a.material !== 'steel' ||
      a.mass > 3.6 ||
      thin > 0.56 ||
      incident > 39 ** 2 ||
      tumbling ||
      closing < 2 ||
      closing ** 2 < 0.19 * lengthSq(rel) ||
      a.mass * closing ** 2 < 0.7 ||
      a.reach(this.normal) + dot(local, this.normal) > Math.min(0.66, 0.18 + 0.68 * a.radius) ||
      owner.slots[slot]?.occupied ||
      owner.slots[first]?.overlaps(this.patch.site, a.radius) ||
      owner.slots[first + 1]?.overlaps(this.patch.site, a.radius)
    ) return this.deflect(a, owner, bone, closing, load, tick)
    const h3 = a.half
    // Close only the numerical contact band and only along the axes in
    // separation. Long rails must not teleport sideways to meet the hand.
    for (let j = 0; j < 3; j++) {
      const axis = a.axes[j]
      const half = j === 0 ? h3.x : j === 1 ? h3.y : h3.z
      const delta = dot(local, axis)
      madd(a.position, axis, delta - clamp(delta, -half, half), a.position)
    }
    const pin = (owner.slots[slot] ??= new Pin(owner, bone))
    const tooth = clamp(closing / 9, 0.5, 1) * (1 - 0.48 * incident / 39 ** 2)
    pin.attach(a, this, v, closing, (346 * tooth) / Math.sqrt(0.24 + a.mass), tick, load)
    // A broken tongue doesn't immediately engage a second time.
    a.snagAfter = Infinity
    return closing
  }
}
