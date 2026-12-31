import { recordHit } from '../core/damage'
import {
  add,
  alignY,
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  length,
  madd,
  normalizeQuat,
  quat,
  quatMul,
  rayAabb,
  rotate,
  scale,
  set,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch } from '../core/scene'
import { BAY, GRAVITY, STEP, STOREY } from '../core/world'
import type { BodyView, DamageCause, Ray, RayHit, Terrain } from '../core/world'
import { civicRail } from './civic'
import { buildingPlan, opening, Opening, stairIndex } from './elevation'
import { turnMat } from './reinforcement'
import { BARRIER, COLUMN, DECK, isFlue, PANE_MASS, SLAB, YIELD_TURN } from './support'
import type { Bay, StructureGrid } from './support'
import type { RailSweep } from './wreckage'

const HALF = BAY / 2
const up = v3(0, 1, 0)
const down = v3(0, -1, 0)

// A split between touching members must not become a hydraulic opening.
export const SECTION_JOIN = 1e-9

// At each elevation the crossing is a segment, centre p + v * height,
// direction d. Intersecting it with a box is equivalent to asking whether
// its centre lies in the box swept by +/- half the segment. That solid's
// face normals are the three box axes and their cross products with d.
class SectionClip {
  readonly center = v3()
  readonly direction = v3()
  readonly vertical = v3()
  readonly normal = v3()
  half = 0
  bottom = 0
  top = 0
  count = 0
  edges: number[] | undefined
  private low = 0
  private high = 0

  // |offset + slope * (y - bottom)| <= radius. Parallel slabs include
  // the segment endpoints, even after an inverse quarter-turn.
  private slab(offset: number, slope: number, radius: number): boolean {
    if (Math.abs(slope) < 1e-14) return Math.abs(offset) <= radius + 1e-12
    const r = slope > 0 ? radius : -radius
    this.low = Math.max(this.low, this.bottom + (-r - offset) / slope)
    this.high = Math.min(this.high, this.bottom + (r - offset) / slope)
    return this.low < this.high
  }

  box(x: number, y: number, z: number, dx: number, dy: number, dz: number): void {
    const p = this.center
    this.project(p.x - x, p.y - y, p.z - z, this.direction, this.vertical, this.normal, dx, dy, dz)
  }

  post(box: FoldBox, radius: number): void {
    const { center, inverse, ray, vertical, normal } = box
    const p = rotate(inverse, sub(this.center, center, ray.origin), ray.origin)
    const d = rotate(inverse, this.direction, ray.direction)
    rotate(inverse, this.vertical, vertical)
    this.project(p.x, p.y, p.z, d, vertical, cross(d, vertical, normal), radius, box.half, radius)
  }

  private project(
    px: number,
    py: number,
    pz: number,
    d: V3,
    v: V3,
    n: V3,
    dx: number,
    dy: number,
    dz: number,
  ): void {
    const half = this.half
    const ax = Math.abs(d.x),
      ay = Math.abs(d.y),
      az = Math.abs(d.z)
    this.low = this.bottom
    this.high = this.top
    if (
      this.slab(px, v.x, dx + half * ax) &&
      this.slab(py, v.y, dy + half * ay) &&
      this.slab(pz, v.z, dz + half * az) &&
      this.slab(d.z * px - d.x * pz, n.y, az * dx + ax * dz) &&
      this.slab(d.y * pz - d.z * py, n.x, ay * dz + az * dy) &&
      this.slab(d.x * py - d.y * px, n.z, ax * dy + ay * dx)
    )
      this.insert(this.edges!, this.low, this.high)
  }

  // Keep the short run sorted as we go. Reuse its storage across surveys;
  // count, not the previous length of the caller's array, bounds this run.
  private insert(edges: number[], low: number, high: number): void {
    const n = this.count
    let i = 0
    while (i < n && edges[i + 1] < low - SECTION_JOIN) i += 2
    let j = i
    while (j < n && edges[j] <= high + SECTION_JOIN) {
      low = Math.min(low, edges[j])
      high = Math.max(high, edges[j + 1])
      j += 2
    }
    if (i === j) {
      for (let k = n - 2; k >= i; k -= 2) {
        edges[k + 2] = edges[k]
        edges[k + 3] = edges[k + 1]
      }
    } else if (j > i + 2) edges.copyWithin(i + 2, j, n)
    edges[i] = low
    edges[i + 1] = high
    this.count = n + 2 - (j - i)
  }
}

// Post-critical bearing stress and viscous resistance per m/s of crush.
const PLATEAU = 0.7
const CRUSH_RATE = 0.36 / Math.sqrt(GRAVITY * DECK)

// Permanent, storey-local plastic set. Grid addresses stay in the
// undeformed frame. Compose from the foot upwards, then cache a single
// world pose per diaphragm for contacts, damage and drawing.
class Course {
  readonly offset = v3()
  readonly bend = quat()
  readonly origin = v3()
  readonly rotation = quat()
  readonly inverse = quat()
  readonly min = v3()
  readonly max = v3()
  angle = 0
  edge = Infinity
  work = 0
  share = 0
  // Moments in the carrier frame, before the next contact impulse.
  mass = 0
  mx = 0
  my = 0
  mz = 0
  polar = 0

  constructor(
    readonly floor: number,
    source?: Course,
  ) {
    if (source) {
      copy(source.offset, this.offset)
      Object.assign(this.bend, source.bend)
      this.angle = source.angle
      this.edge = source.edge
    }
  }

  sync(body: Compound): void {
    add(rotate(body.rotation, this.offset, this.origin), body.origin, this.origin)
    const q = quatMul(body.rotation, this.bend, this.rotation)
    set(this.inverse, -q.x, -q.y, -q.z)
    this.inverse.w = q.w
  }

  world(p: Readonly<V3>, out: V3): V3 {
    return add(rotate(this.rotation, p, out), this.origin, out)
  }

  local(p: Readonly<V3>, out: V3): V3 {
    return rotate(this.inverse, sub(p, this.origin, out), out)
  }

  // The leading line stays seated. A column behind it loses d*tan(turn)
  // of clear height along its own axis, not along world Y.
  compose(lower: Course, axis: V3, point: V3, delta: Quat): void {
    if (!this.angle) {
      copy(lower.offset, this.offset)
      Object.assign(this.bend, lower.bend)
      return
    }
    axisAngle(axis, -this.angle, delta)
    normalizeQuat(quatMul(lower.bend, delta, this.bend), this.bend)
    set(point, axis.z * this.edge, this.floor * STOREY, -axis.x * this.edge)
    rotate(delta, point, this.offset)
    rotate(lower.bend, sub(point, this.offset, this.offset), this.offset)
    add(lower.offset, this.offset, this.offset)
  }
}

// The two carriers meet at the last uncrushed row. The primary mode is
// lower roll minus upper roll. A positive turn closes the posts behind the
// row; unlike an animated pivot the row itself travels with BOTH bodies.
class Knee {
  readonly posts: Bay[] = []
  readonly anchor = v3()
  readonly localAxis = v3()
  readonly axis = v3()
  readonly p = v3()
  readonly s = v3()
  readonly a = v3()
  readonly b = v3()
  readonly v = v3()
  readonly momentum = v3()
  readonly coupling = v3()
  readonly center = v3()
  readonly delta = quat()
  angle = 0
  speed = 0
  private plateau = 0
  private damping = 0
  private tie = 0
  private resistance = 0
  private compression = 0

  constructor(
    readonly upper: Compound,
    readonly lower: Compound,
    seat: Bay,
  ) {
    set(this.anchor, seat.x, seat.y - seat.legHeight, seat.z)
    rotate(lower.inverse, lower.axis, this.localAxis)
    for (const c of upper.members) {
      if (c.floor === seat.floor && this.live(c)) this.posts.push(c)
    }
  }

  live(c: Bay): boolean {
    return !!c.column && !c.parted && c.owner === this.upper.id && c.below?.owner === this.lower.id
  }

  arm(c: Bay): number {
    return (c.x - this.anchor.x) * this.localAxis.z - (c.z - this.anchor.z) * this.localAxis.x
  }

  prepare(): boolean {
    let seated = false,
      braced = false
    let first = Infinity,
      last = -Infinity
    this.plateau = this.damping = this.tie = this.resistance = 0
    for (const c of this.posts) {
      if (!this.live(c)) continue
      const d = this.arm(c)
      seated ||= d < 1e-6
      braced ||= d > c.width
      const along = c.x * this.localAxis.x + c.z * this.localAxis.z
      first = Math.min(first, along)
      last = Math.max(last, along)
      const strength = collar(c)
      const flexure = c.flexure * (c.column / c.legStrength)
      this.resistance += strength
      this.tie += flexure
      this.plateau += strength * d * PLATEAU
      // Rate cost of expelling the crushed core through the cover. Use
      // the actual stroke rate of each fibre, not speed of the whole cap.
      this.damping += CRUSH_RATE * strength * d * d
    }
    if (!seated || !braced) return false
    // Every point along the row has identical closure. Reduce its wrench
    // through the tributary centre within the surviving transverse span,
    // not through whichever corner happened to win the grid traversal.
    const along = clamp(dot(this.upper.centroid, this.localAxis), first, last)
    madd(this.anchor, this.localAxis, along - dot(this.anchor, this.localAxis), this.anchor)
    rotate(this.lower.rotation, this.localAxis, this.axis)
    this.lower.world(this.anchor, this.p)
    if (distanceSq(this.upper.world(this.anchor, this.a), this.p) > DECK * DECK) return false
    sub(this.upper.position, this.p, this.s)
    return true
  }

  // Scalar implicit return. 'drive' is the angular impulse needed to
  // weld the two incoming velocity fields. Spend no more than that;
  // reverse loading can pull the collar out but never uncrush concrete.
  yieldRate(drive: number, inertia: number): boolean {
    if (drive < -this.tie * STEP) return false
    // A post at arm d closes by d * tan(angle). Transform both its
    // speed and its resisting force: the plateau takes one factor of
    // sec²(angle), viscous resistance two. Start with the current tangent.
    const slope = Math.tan(this.angle)
    const tangent = 1 + slope * slope
    const p = this.plateau * STEP,
      c = this.damping * STEP
    let speed = Math.max(0, (drive - p * tangent) / (inertia + c * tangent * tangent))
    // Two Newton corrections use the secant J over this tick so that
    // torque * turn pays for the actual stroke, not a circular arc.
    for (let i = 0; i < 2 && speed * STEP > 1e-8; i++) {
      const turn = speed * STEP
      if (this.angle + turn >= Math.PI / 2) return false
      const t = Math.tan(turn)
      const j = (t / turn) * (tangent / (1 - slope * t))
      const end = 1 + (slope + j * turn) ** 2
      const residual = inertia * speed + (p + c * speed * j) * j - drive
      speed -= residual / (inertia + c * j * (2 * end - j) + (p * (end - j)) / speed)
    }
    this.speed = speed
    return true
  }

  // Reject the constraint, rather than applying an arbitrarily large
  // impulse when an external strike tears out the crossing ties.
  holds(dv: V3, spin: V3, inertia: number): boolean {
    const normal = rotate(this.lower.rotation, up, this.b)
    const axial = dot(dv, normal)
    this.compression = axial / STEP
    const shearSq = Math.max(0, dot(dv, dv) - axial * axial)
    // Subtract the moment of the joint force. The plastic roll impulse
    // was priced above, but an orthogonal blow can still tear the row.
    const torque = cross(this.s, dv, this.b)
    madd(torque, sub(spin, this.upper.spin, this.center), inertia, torque)
    const twistSq = dot(torque, torque) - dot(torque, this.axis) ** 2
    const unit = STEP / this.upper.mass
    return (
      axial >= -0.15 * this.resistance * unit &&
      axial <= 1.5 * this.resistance * unit &&
      shearSq * STOREY * STOREY + twistSq <= (this.tie * unit) ** 2
    )
  }

  // Only a crushing, supported frame can feed the higher joints. Pay
  // first for the shoe's concrete. Confinement and rate work in excess
  // of that price travels along the uninterrupted load path. For posts
  // in series the softer joint takes more travel: weight the tributary's
  // first moment by compliance, not merely its distance above the knee.
  transmit(c: Bay, work: number): number {
    if (!this.lower.hinged || this.compression <= 0 || work <= 0) return 0
    const { id } = this.upper
    let head = c
    while (head.slab && head.above?.owner === id && head.above.column && !head.above.parted)
      head = head.above
    if (head === c) return 0
    let courses = this.upper.courses
    if (!courses) {
      courses = []
      this.upper.courses = courses
      for (const bay of this.upper.members) courses[bay.floor] ??= new Course(bay.floor)
    }
    const top = head.floor
    let load = 0,
      moment = 0,
      total = 0
    while (head !== c) {
      load += head.mass
      moment += load * STOREY
      const row = courses[head.floor]
      row.share = moment / collar(head)
      total += row.share
      head = head.below!
    }
    for (let floor = c.floor + 1; floor <= top; floor++) {
      const row = courses[floor]
      row.work += work * (row.share / total)
    }
    return work
  }

  // A series of rigid diaphragms on yielding post rows. Solve for a
  // nonnegative slope increment from W = M*d + (K/2 + C/dt)*d².
  // M is post crush plus flexure of the ties; compression does work
  // through the changing lever of the supported mass. No elastic clock
  // or prescribed curve: if a stem ends, so does its share of the work.
  settle(): void {
    const body = this.upper,
      courses = body.courses!
    const { cells, stride } = body.grid
    const axis = this.localAxis
    const vertical = rotate(body.inverse, up, this.a)
    const sine = vertical.x * axis.z - vertical.z * axis.x
    let mass = 0,
      moment = 0,
      rise = 0,
      changed = false
    for (let j = courses.length - 1; j > this.posts[0].floor; j--) {
      const row = courses[j]
      if (!row) continue
      const start = j * stride,
        end = start + stride
      let first = Infinity,
        last = -Infinity
      for (let i = start; i < end; i++) {
        const c = cells[i]
        if (c.owner !== body.id) continue
        const x = c.x * axis.z - c.z * axis.x
        const m = c.mass
        mass += m
        moment += m * x
        rise += m * (c.y - DECK / 2)
        if (!c.column || c.parted || c.below?.owner !== body.id) continue
        first = Math.min(first, x)
        last = Math.max(last, x)
      }
      const work = row.work
      row.work = 0
      // A cut cannot keep an imaginary pivot in the vacated row. The
      // remaining connections hold the set until they too shear away.
      if (!work || last - first < DECK || first > row.edge + 1e-7) continue
      if (!row.angle) row.edge = first
      const slope = Math.tan(row.angle)
      let axial = 0,
        lateral = 0,
        stiffness = 0,
        damping = 0,
        limit = Infinity
      for (let i = start; i < end; i++) {
        const c = cells[i]
        if (c.owner !== body.id || !c.column || c.parted || c.below?.owner !== body.id) continue
        const d = Math.max(0, c.x * axis.z - c.z * axis.x - row.edge)
        const force = Math.min(collar(c), c.crushForce)
        const tie = c.collarMoment(c.below)
        axial += PLATEAU * force * d
        lateral += tie
        stiffness += (force * d * d) / STOREY + tie / YIELD_TURN
        damping += CRUSH_RATE * force * d * d
        if (d > 0) limit = Math.min(limit, c.stroke / d - slope)
      }
      if (limit <= 0) continue
      // Resolve the dead-load lever in the rotating frame. Only the
      // measured bearing reaction can unload the post plateau; reserve
      // the cover and tie work even under full axial overload.
      const lever = vertical.y * (moment - mass * row.edge) - sine * (rise - mass * j * STOREY)
      const thrust = Math.min(GRAVITY, this.compression) * lever
      const resistance = axial - Math.min(PLATEAU * axial, thrust) + lateral + stiffness * slope
      const rate = stiffness / 2 + damping / STEP
      const increment = Math.min(
        limit,
        (2 * work) / (resistance + Math.sqrt(resistance ** 2 + 4 * work * rate)),
      )
      const oldAngle = row.angle
      row.angle = Math.atan(slope + increment)
      const mean = slope + increment / 2
      const tieTurn = increment * (1 + mean / YIELD_TURN)
      const confinement = increment * (mean / STOREY + (CRUSH_RATE * increment) / STEP)
      changed = true
      for (let i = start; i < end; i++) {
        const c = cells[i]
        if (c.owner !== body.id || !c.column || c.parted || c.below?.owner !== body.id) continue
        const d = c.x * axis.z - c.z * axis.x - row.edge
        if (d <= 1e-7) continue
        if (!c.bow) {
          c.bow = { x: -axis.z, z: axis.x, work: 0 }
          body.dirty = true
        }
        // The lower half of the elbow turns *against* the diaphragm.
        // At the outer steel the arc opening is half a width times the
        // relative turn. Its plastic part cannot cost more than this
        // post's share of tie and confinement work in the return above.
        const before = c.shortening
        c.shortening = Math.min(c.stroke, d * (slope + increment))
        const paid = c.bow.turn ?? 0
        if (paid < YIELD_TURN) {
          const h = c.legHeight - (c.slab ? DECK : 0)
          const opening =
            Math.acos(1 - c.shortening / h) - Math.acos(1 - before / h) - (row.angle - oldAngle)
          const force = Math.min(collar(c), c.crushForce)
          const available = tieTurn + (confinement * d * d * force) / c.collarMoment(c.below)
          c.bow.turn = Math.min(YIELD_TURN, paid + Math.min(Math.max(0, opening), available))
        }
      }
    }
    if (!changed) return
    for (let j = this.posts[0].floor + 1; j < courses.length; j++) {
      if (courses[j]) courses[j].compose(courses[j - 1], axis, this.b, this.delta)
    }
    body.reweigh = true
  }

  release(): void {
    for (const c of this.posts) if (c.column) c.parted = true
    this.lower.knee = this.upper.knee = undefined
  }

  // Invert the combined spherical inertias plus the parallel-axis term
  // about the pair COM. The rank-one correction leaves roll along R alone.
  private inverse(value: V3, spin: number, reduced: number, out: V3): V3 {
    const r = this.p
    madd(value, r, (reduced * dot(r, value)) / spin, out)
    return scale(out, 1 / (spin + reduced * dot(r, r)), out)
  }

  // Once the toe slips there is no world constraint. Eliminate common
  // translation and rotation, returning equal and opposite impulse at
  // the joint. Gravity acts on the combined COM only, never on the fold.
  free(): boolean {
    const { upper: u, lower: l, axis, p, s, a, b, v, coupling, momentum, center, delta } = this
    const total = l.mass + u.mass
    const share = u.mass / total
    const reduced = l.mass * share
    const il = l.inertia * l.mass,
      iu = u.inertia * u.mass
    sub(u.position, l.position, p)
    sub(u.velocity, l.velocity, v)
    cross(axis, s, b)
    scale(cross(p, v, momentum), reduced, momentum)
    madd(momentum, l.spin, il, momentum)
    madd(momentum, u.spin, iu, momentum)
    scale(cross(p, b, coupling), reduced, coupling)
    madd(coupling, axis, iu, coupling)
    const common = this.inverse(momentum, il + iu, reduced, a)
    const drive = dot(common, coupling) - iu * dot(axis, u.spin) - reduced * dot(v, b)
    const inertia =
      iu + reduced * dot(b, b) - dot(coupling, this.inverse(coupling, il + iu, reduced, a))
    if (!this.yieldRate(drive, inertia)) return false
    this.inverse(madd(momentum, coupling, this.speed, a), il + iu, reduced, a)
    madd(cross(a, p, center), b, -this.speed, center)
    scale(sub(center, v, center), 1 - share, center)
    if (!this.holds(center, a, u.inertia)) return false

    // Advance both centres from the one ballistic trajectory. Integrate
    // common rotation first, then the relative turn about the moving row.
    madd(l.position, p, share, center)
    madd(l.velocity, v, share, v)
    madd(center, v, STEP, center)
    center.y -= 0.5 * GRAVITY * STEP * STEP
    v.y -= GRAVITY * STEP
    axisAngle(a, length(a) * STEP, delta)
    normalizeQuat(quatMul(delta, l.rotation, l.rotation), l.rotation)
    normalizeQuat(quatMul(delta, u.rotation, u.rotation), u.rotation)
    rotate(delta, axis, axis)
    axisAngle(axis, -this.speed * STEP, delta)
    normalizeQuat(quatMul(delta, u.rotation, u.rotation), u.rotation)
    rotate(l.rotation, sub(this.anchor, l.centroid, p), p)
    rotate(u.rotation, sub(u.centroid, this.anchor, s), s)
    add(p, s, p)
    madd(center, p, -share, l.position)
    madd(center, p, 1 - share, u.position)
    // Recompose velocities at the new arms with the same angular momentum.
    cross(axis, s, b)
    scale(cross(p, b, coupling), reduced, coupling)
    madd(coupling, axis, iu, coupling)
    this.inverse(madd(momentum, coupling, this.speed, a), il + iu, reduced, l.spin)
    madd(l.spin, axis, -this.speed, u.spin)
    madd(cross(l.spin, p, a), b, -this.speed, a)
    madd(v, a, -share, l.velocity)
    madd(v, a, 1 - share, u.velocity)
    return true
  }
}

function collar(c: Bay): number {
  return c.capacity * (0.48 + 0.52 * (Math.min(c.slab, c.below!.slab) / 84))
}

export class FoldBox {
  readonly center = v3()
  readonly vertical = v3()
  readonly normal = v3()
  readonly rotation = quat()
  readonly inverse = quat()
  readonly ray = { origin: v3(), direction: v3(), range: 0 }
  half = 0
}

// Sector membership alone doesn't detect motion within a sector. Invalidate
// borrowed plane masks on any new pose, including reweighs and bed lifts.
let boundsRevision = 0

// Same operation order as rotate(), for the one component needed to
// eliminate a distant diaphragm before constructing the full local ray.
function localY(q: Quat, x: number, y: number, z: number): number {
  const tx = 2 * (q.y * z - q.z * y)
  const ty = 2 * (q.z * x - q.x * z)
  const tz = 2 * (q.x * y - q.y * x)
  return y + q.w * ty + q.z * tx - q.x * tz
}

export interface DeckCrease {
  seat: Bay
  lip: Bay
  root: Compound
  paired: boolean
  toeLoss: number // local punching damage outside the high edge anchorage
  turn: number
  lapSlip: number
  throughSlip: number
}

// One contact per surviving web, allocated only when an island parts.
// The cut itself stays in the original deck frame; its moving lip does not.
class SpanContact {
  force = 0
  x = 0
  z = 0
  readonly web: boolean
  constructor(readonly root: Compound, readonly seat: Bay, readonly lip: Bay) {
    this.web = seat.bearing && seat.iz === lip.iz
  }
}

// The grid is immutable in building space. Keep both the centre of mass
// (for dynamics) and the image of the original origin (for cells/instances).
export class Compound implements BodyView {
  static get boundsRevision(): number {
    return boundsRevision
  }

  readonly kind = 'structure'
  readonly position = v3()
  readonly velocity = v3()
  readonly spin = v3()
  readonly rotation = quat()
  readonly inverse = quat()
  readonly origin = v3()
  readonly centroid = v3()
  readonly min = v3()
  readonly max = v3()
  readonly localBatch = new Batch()
  readonly cause = { id: 0, instigator: 0 }
  mass = 0
  surcharge: number
  radius = 0
  inertia = 0
  dirty = true
  topology = false
  reweigh = false
  readonly fixed: boolean
  readonly pivot = v3()
  readonly axis = v3()
  readonly shoes: Bay[] = []
  knee?: Knee
  courses?: Course[]
  private shoe: Bay | null = null
  private bearers?: SpanContact[]
  // A deck crease is distinct from a rolling column shoe. Its high edge
  // stays at the soffit while its free edge can land on a lower course.
  fold?: DeckCrease
  snapped = false
  private rollInertia: number
  private crushingTime: number
  private settlement: number
  private readonly reaction = v3()
  private readonly delta = quat()
  private readonly arm = v3()
  private readonly tmp = v3()
  private readonly tmp2 = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly sweepMin = v3()
  private readonly sweepMax = v3()
  private readonly lo = v3()
  private readonly hi = v3()
  private readonly pickedNormal = v3()
  private clip?: SectionClip
  private stock?: RailSweep
  private folded?: FoldBox
  left = 0
  right = 0
  bottom = 0
  top = 0
  front = 0
  back = 0
  binX = 0
  binZ = 0
  lastX = -1
  lastZ = -1
  query = 0
  postRadius = 0
  decks = 0
  private picked = -1
  private nearest = Infinity
  get hinged(): boolean {
    return this.shoe !== null
  }
  rackBand = 0
  still = 0
  asleep = false

  constructor(
    readonly grid: StructureGrid,
    readonly id: number,
    readonly members: Bay[],
    parent?: Compound,
  ) {
    const spec = grid.spec
    this.fixed = id === spec.id
    // Keep the same field representation on standing and rolling bodies.
    this.rollInertia = this.crushingTime = this.settlement = this.surcharge = 0
    if (parent) {
      copy(parent.origin, this.origin)
      Object.assign(this.rotation, parent.rotation)
      copy(parent.spin, this.spin)
      this.rackBand = parent.rackBand
      this.credit(parent.cause)
      if (parent.courses) {
        // A torn leaf takes its actual attitude with it. Keep the set of
        // a multi-floor return but never share its moving pose cache.
        const first = members[0].floor
        if (members.every((c) => c.floor === first)) {
          const row = parent.courses[first]
          copy(row.origin, this.origin)
          Object.assign(this.rotation, row.rotation)
        } else {
          this.courses = []
          for (const c of members)
            this.courses[c.floor] ??= new Course(c.floor, parent.courses[c.floor])
        }
      }
    } else {
      set(this.origin, spec.x, spec.baseY, spec.z)
      yawQuat(spec.yaw, this.rotation)
    }
    for (const c of members) {
      c.owner = id
      // The old static flood is not a contact on a separated section.
      if (parent) {
        c.bearing = false
        c.load = 0
      }
    }
    this.fit()
    if (parent) {
      parent.velocityAt(this.position, this.velocity)
      if (parent.fixed) this.bearOnLip(parent)
      else if (parent.bearers) {
        // A second cut can leave the heel with the smaller fragment.
        for (const contact of parent.bearers)
          if (contact.lip.owner === id) (this.bearers ??= []).push(contact)
      }
    }
  }

  credit(cause: DamageCause): void {
    this.cause.id = cause.id
    this.cause.instigator = cause.instigator
  }

  world(p: Readonly<V3>, out: V3): V3 {
    const row = this.courses?.[Math.ceil(p.y / STOREY - 1e-9) - 1]
    if (row) return row.world(p, out)
    return add(rotate(this.rotation, p, out), this.origin, out)
  }

  local(p: Readonly<V3>, out: V3): V3 {
    // For an unlabelled point (a burning attachment, for example) prefer
    // the upper surface before the next room's foot. Named ray, contact
    // and damage queries already know the exact frame and use it directly.
    if (this.courses) {
      for (const row of this.courses) {
        if (!row || row.min.x === Infinity) continue
        const q = row.local(p, this.arm)
        if (
          q.y > row.min.y + 1e-9 &&
          q.y <= row.max.y + 1e-9 &&
          q.x >= row.min.x &&
          q.x <= row.max.x &&
          q.z >= row.min.z &&
          q.z <= row.max.z
        )
          return copy(q, out)
      }
    }
    return rotate(this.inverse, sub(p, this.origin, out), out)
  }

  velocityAt(p: Readonly<V3>, out: V3): V3 {
    sub(p, this.position, out)
    return add(cross(this.spin, out, out), this.velocity, out)
  }

  // Use the same signed light plane for casting, fitting and release.
  paneOffset(c: Bay, bit: number): number {
    const r = c.skin?.offset ?? (bit === 8 && c.ix === stairIndex(this.grid.spec) ? 2.74 : HALF - 1.34)
    return bit & 5 ? -r : r
  }

  // Change of mass after shedding must not translate the surviving geometry
  // or reset its momentum to the velocity of the old centre.
  fit(): void {
    const center = this.centroid,
      min = this.min,
      max = this.max
    set(center, 0, 0, 0)
    set(min, Infinity, Infinity, Infinity)
    set(max, -Infinity, -Infinity, -Infinity)
    let mass = 0,
      second = 0
    this.shoes.length = 0
    this.decks = 0
    const bridge = this.grid.spec.style === 'bridge'
    const courses = this.courses
    if (courses) {
      for (const row of courses) {
        if (!row) continue
        set(row.min, Infinity, Infinity, Infinity)
        set(row.max, -Infinity, -Infinity, -Infinity)
        row.mass = row.mx = row.my = row.mz = row.polar = 0
      }
    }
    for (const c of this.members) {
      // Free shear faces between two falling pieces are not seats. Keep
      // folding legs for drawing even after the support has disappeared.
      if (
        c.column &&
        (c.shortening || (c.parted && (c.toe || !c.below || c.below.owner === this.grid.spec.id)))
      )
        this.shoes.push(c)
      const m = c.mass,
        plate = c.slab ? c.deckMass : 0
      if (plate) this.decks++
      // A pane leaves with the velocity of its own centre, not the
      // post's. Include its first and polar moments on both sides of
      // a split so a one-sided release preserves the velocity field.
      let mx = 0, mz = 0, spread = 0, panes = 0
      for (let bits = c.glass & c.walls; bits; bits &= bits - 1) {
        const bit = bits & -bits
        const off = this.paneOffset(c, bit)
        if (bit < 4) mx += off
        else mz += off
        spread += off * off
        panes++
      }
      const paneMass = PANE_MASS * panes
      const core = m - paneMass
      const drop = plate * DECK + (core - plate) * (c.legHeight - c.shortening)
      let x = c.x, y = c.y - drop / (2 * core), z = c.z
      if (panes) {
        const dy = c.paneY - y
        const share = PANE_MASS / m
        x += share * mx
        y += share * panes * dy
        z += share * mz
        spread = PANE_MASS * (spread - share * (mx * mx + mz * mz)) + paneMass * (core / m) * dy * dy
      }
      mass += m
      if (courses) {
        const row = courses[c.floor]
        const p = rotate(row.bend, set(this.tmp, x, y, z), this.tmp)
        add(p, row.offset, p)
        madd(center, p, m, center)
        const polar = m * dot(p, p) + spread
        second += polar
        row.mass += m
        row.mx += m * p.x
        row.my += m * p.y
        row.mz += m * p.z
        row.polar += polar
        row.min.x = Math.min(row.min.x, c.x - HALF)
        row.min.y = c.y - STOREY
        row.min.z = Math.min(row.min.z, c.z - HALF)
        row.max.x = Math.max(row.max.x, c.x + HALF)
        row.max.y = c.y
        row.max.z = Math.max(row.max.z, c.z + HALF)
        continue
      }
      center.x += x * m
      center.y += y * m
      center.z += z * m
      second += m * (x * x + z * z + y * y) + spread
      min.x = Math.min(min.x, c.x - HALF)
      const depth = bridge ? (c.column ? c.legHeight + 0.46 : 0.96) : STOREY
      min.y = Math.min(min.y, c.y - depth)
      min.z = Math.min(min.z, c.z - HALF)
      max.x = Math.max(max.x, c.x + HALF)
      max.y = Math.max(max.y, c.y + (bridge && c.slab ? BARRIER : 0))
      max.z = Math.max(max.z, c.z + HALF)
    }
    if (courses) {
      for (const row of courses) {
        if (!row || row.min.x === Infinity) continue
        for (let i = 0; i < 8; i++) {
          const p = set(
            this.tmp,
            (i & 1 ? row.max : row.min).x,
            (i & 2 ? row.max : row.min).y,
            (i & 4 ? row.max : row.min).z,
          )
          add(rotate(row.bend, p, p), row.offset, p)
          min.x = Math.min(min.x, p.x)
          min.y = Math.min(min.y, p.y)
          min.z = Math.min(min.z, p.z)
          max.x = Math.max(max.x, p.x)
          max.y = Math.max(max.y, p.y)
          max.z = Math.max(max.z, p.z)
        }
      }
    }
    this.reweigh = false
    const refit = this.mass > 0
    this.mass = mass
    if (!mass) {
      this.radius = 0
      return
    }
    scale(center, 1 / mass, center)
    this.inertia = Math.max(1, second / mass - dot(center, center) + (BAY * BAY) / 6)
    if (this.shoe || this.fold || this.knee?.upper === this) this.fitRoll()
    else this.rollInertia = 0
    this.radius = Math.hypot(
      Math.max(center.x - min.x, max.x - center.x),
      Math.max(center.y - min.y, max.y - center.y),
      Math.max(center.z - min.z, max.z - center.z),
    )
    add(rotate(this.rotation, center, this.tmp), this.origin, this.tmp)
    // At separation the parent supplies the point velocity after fitting.
    // Only an existing moving body's change of centroid needs correction.
    if (refit && !this.fixed) copy(this.velocityAt(this.tmp, this.tmp2), this.velocity)
    copy(this.tmp, this.position)
    this.sync()
  }

  private sync(): void {
    boundsRevision++
    const q = this.rotation,
      inv = this.inverse
    inv.x = -q.x
    inv.y = -q.y
    inv.z = -q.z
    inv.w = q.w
    sub(this.position, rotate(q, this.centroid, this.origin), this.origin)
    // Hundreds of chunks may query every settled section. Reject a miss
    // against the projected local bounds before doing a grid ray walk.
    const lo = this.min,
      hi = this.max
    const x = (hi.x - lo.x) * 0.5,
      y = (hi.y - lo.y) * 0.5,
      z = (hi.z - lo.z) * 0.5
    if (this.courses) for (const row of this.courses) row?.sync(this)
    const p = set(this.tmp, lo.x + x, lo.y + y, lo.z + z)
    add(rotate(q, p, p), this.origin, p)
    const a = rotate(q, set(this.tmp2, x, 0, 0), this.tmp2)
    let dx = Math.abs(a.x),
      dy = Math.abs(a.y),
      dz = Math.abs(a.z)
    rotate(q, set(a, 0, y, 0), a)
    dx += Math.abs(a.x)
    dy += Math.abs(a.y)
    dz += Math.abs(a.z)
    rotate(q, set(a, 0, 0, z), a)
    dx += Math.abs(a.x) + 1e-7
    dy += Math.abs(a.y) + 1e-7
    dz += Math.abs(a.z) + 1e-7
    this.left = p.x - dx
    this.right = p.x + dx
    this.bottom = p.y - dy
    this.top = p.y + dy
    this.front = p.z - dz
    this.back = p.z + dz
  }

  // The loaded edge can run between posts. A corner or a stripped
  // shaft still has only one real shoe to rock on.
  private bearOnLip(root: Compound): void {
    let nearest = Infinity
    for (const c of this.shoes) {
      if (!c.toe) continue
      const d = (c.x - this.centroid.x) ** 2 + (c.z - this.centroid.z) ** 2
      if (d < nearest) {
        this.shoe = c
        nearest = d
      }
    }
    const leg = this.shoe
    if (!leg) {
      this.catchEdge(root)
      return
    }
    const sway = this.grid.swayAxis
    if (sway && this.grid.failed?.owner === this.id) {
      // A centred post has no torque about its centreline. After the
      // collar buckles, only the opposing edge still bears. Roll about
      // that line under gravity, including when it spans several shoes.
      const offset = this.centroid[sway] - leg[sway]
      const side = Math.sign(Math.abs(offset) > 1e-8 ? offset : leg[sway]) || 1
      const foot = set(this.tmp, leg.x, leg.y - leg.legHeight, leg.z)
      foot[sway] -= (side * leg.width) / 2
      this.world(foot, this.pivot)
      const axis = set(this.tmp, sway === 'z' ? side : 0, 0, sway === 'x' ? -side : 0)
      rotate(this.rotation, axis, this.axis)
      this.fitRoll()
      return
    }
    const foot = set(this.tmp, leg.x, leg.y - leg.legHeight, leg.z)
    if (this.shoes.length > 1 && this.grid.spec.style !== 'bridge') {
      const toe = this.grid.rollEdge(this.shoes, this.centroid.x, this.centroid.z, foot)
      if (toe) this.shoe = toe
      else set(foot, leg.x, leg.y - leg.legHeight, leg.z)
    }
    this.world(foot, this.pivot)
    const arm = sub(this.position, this.pivot, this.arm)
    const axis = cross(arm, down, this.axis),
      lever = length(axis)
    if (lever < this.shoe!.width / 2) this.shoe = null
    else {
      scale(axis, 1 / lever, axis)
      this.fitRoll()
    }
  }

  // A loaded cut rolls about the compressed line. Mass distributed
  // ALONG that line cannot resist the turn as it does in the spherical
  // approximation for free impacts. Refit when the crown sheds a bay.
  private fitRoll(): void {
    this.rollInertia = this.inertia
    if (this.grid.spec.style === 'bridge') return
    const a = rotate(this.inverse, this.axis, this.tmp)
    let axial = 0
    for (const c of this.members) {
      const arm = (c.x - this.centroid.x) * a.x + (c.z - this.centroid.z) * a.z
      axial += c.mass * arm * arm
      for (let bits = c.glass & c.walls; bits; bits &= bits - 1) {
        const bit = bits & -bits
        const d = this.paneOffset(c, bit) * (bit < 4 ? a.x : a.z)
        axial += PANE_MASS * d * (2 * arm + d)
      }
    }
    this.rollInertia = Math.max(1, this.inertia - axial / this.mass - (BAY * BAY) / 12)
  }

  // The standing load pass remembers the exact newly yielded joint.
  // An older paired scar must not become a convenient second support.
  private catchEdge(root: Compound): void {
    const { cells, failed, spec } = this.grid
    if (spec.style !== 'bridge') {
      if (!failed?.slab || !failed.broken) return
      const seat = this.grid.crease
      if (!seat || failed.owner !== this.id || !seat.bearing || !seat.rooted) return
      const x = (failed.x - seat.x) / BAY,
        z = (failed.z - seat.z) / BAY
      const crossfall = (this.centroid.x - failed.x) * z - (this.centroid.z - failed.z) * x
      if (Math.abs(crossfall) >= HALF || this.mass * GRAVITY > seat.punchForce) return
      for (const c of this.members) {
        if (c.column || (c.x - failed.x) * x + (c.z - failed.z) * z < 0) return
      }
      this.fold = {
        seat, lip: failed, root, paired: true, toeLoss: 0, turn: 0, lapSlip: 0, throughSlip: 0,
      }
      const p = set(
        this.tmp,
        failed.x - HALF * x + z * crossfall,
        failed.y - DECK,
        failed.z - HALF * z - x * crossfall,
      )
      this.world(p, this.pivot)
      rotate(this.rotation, set(this.tmp, z, 0, -x), this.axis)
      this.fitRoll()
      return
    }
    // The last tear can be well out in the channel. Already separated
    // girder ends that were still level with their bents can bear too.
    // Only opposite scars on a surviving longitudinal web qualify.
    for (const lip of this.members) {
      if (!lip.slab || !(lip.broken & 3)) continue
      for (let side = 0; side < 2; side++) {
        if (!(lip.broken & (1 << side))) continue
        const seat = cells[lip.index + (side ? 1 : -1)]
        if (
          !seat || seat.iz !== lip.iz || !seat.bearing || !seat.slab ||
          seat.owner !== spec.id || !(seat.broken & (1 << (side ^ 1)))
        ) continue
        (this.bearers ??= []).push(new SpanContact(root, seat, lip))
      }
    }
    // A bare shear face has no shelf behind it. Only the fresh cut
    // itself can still close there, never a second, older midspan scar.
    if (this.bearers || !failed?.slab || !failed.broken) return
    for (let side = 0; side < 4; side++) {
      if (!(failed.broken & (1 << side))) continue
      const step = side & 1 ? 1 : -1
      const x = failed.ix + (side < 2 ? step : 0)
      const z = failed.iz + (side < 2 ? 0 : step)
      if (x < 0 || z < 0 || x >= spec.baysX || z >= spec.baysZ) continue
      const other = cells[failed.floor * this.grid.stride + z * spec.baysX + x]
      if (!other.slab || !(other.broken & (1 << (side ^ 1))) || failed.sides.includes(other))
        continue
      const lip = failed.owner === this.id ? failed : other
      const seat = lip === failed ? other : failed
      if (lip.owner !== this.id || seat.owner !== spec.id || !seat.rooted) continue
      this.bearers = [new SpanContact(root, seat, lip)]
      return
    }
  }

  // A lap stopped at the collars develops less length than bars running
  // through them. Draw both rows against the LIVE cover on both plates.
  // Reversing the rotation never reinstates a row that has pulled out.
  checkFold(): void {
    const fold = this.fold!
    const { seat, lip } = fold
    if (
      seat.owner === fold.root.id && seat.rooted && seat.bearing && seat.slab &&
      lip.owner === this.id && lip.slab &&
      (this.mass + this.surcharge) * GRAVITY <= seat.punchForce
    ) {
      const cosine = rotate(this.rotation, up, this.tmp).y
      const openingSq = 2 * DECK * DECK * (1 - cosine)
      const cover = (lip.slab + fold.toeLoss) / 84
      const development = YIELD_TURN * cover * (seat.slab / 84) * lip.bond(seat)
      if (openingSq <= (2 * BAY * development) ** 2) {
        if (fold.paired && openingSq > ((2 * BAY - lip.width - seat.width) * development) ** 2) {
          fold.paired = false
          this.snapped = true
        }
        return
      }
    }
    this.releaseFold()
  }

  private releaseFold(): void {
    this.fold = undefined
    this.snapped = true
    this.still = 0
    this.asleep = false
  }

  // Project velocity, normal impulses and penetration onto the same
  // degree of freedom. Correcting a toe by lifting the whole sheet would
  // pull the bearing out of its seat and manufacture a second air gap.
  private foldTurn(angle: number, speed: number): void {
    turnMat(this.fold!, angle)
    axisAngle(this.axis, angle, this.delta)
    sub(this.position, this.pivot, this.arm)
    rotate(this.delta, this.arm, this.arm)
    add(this.pivot, this.arm, this.position)
    normalizeQuat(quatMul(this.delta, this.rotation, this.rotation), this.rotation)
    scale(this.axis, speed, this.spin)
    cross(this.spin, this.arm, this.velocity)
    this.sync()
  }

  lever(x: number, z: number): number {
    return (z - this.pivot.z) * this.axis.x - (x - this.pivot.x) * this.axis.z
  }

  settleFold(x: number, y: number, z: number, depth: number, target?: Compound): boolean {
    const d = this.lever(x, z)
    const arm = this.lever(this.position.x, this.position.z)
    // The low contact must carry the centre. A prop too close to the
    // crease would need tension at the already torn high edge.
    if (d < Math.max(DECK, arm)) {
      this.releaseFold()
      return false
    }
    // Rotate the toe back to the receiver's actual plane. On another
    // sloping sheet both its horizontal run and its height change.
    const normal = target && !target.fixed ? rotate(target.rotation, up, this.tmp) : up
    const slope = normal.z * this.axis.x - normal.x * this.axis.z
    const rise = y - depth - this.pivot.y
    const projection = slope * d + normal.y * rise
    const tangent = normal.y * d - slope * rise
    if (tangent <= 0) {
      this.releaseFold()
      return false
    }
    const radius = Math.hypot(tangent, projection)
    const turn = Math.asin(clamp((projection + normal.y * depth) / radius, -1, 1))
    const speed = target && !target.fixed && !target.asleep ? dot(this.spin, this.axis) : 0
    this.foldTurn(Math.atan2(projection, tangent) - turn, speed)
    return true
  }

  // A shoe slips at the old velocity-step limit. A keyed slab can
  // transmit the punching force over one deck thickness of free closure.
  get rollLimit(): number {
    return this.fold
      ? this.fold.seat.punchForce * Math.sqrt((2 * DECK) / GRAVITY)
      : this.shoe ? this.mass : 0
  }

  foldMass(p: V3, normal: V3): number {
    const d = dot(cross(sub(p, this.pivot, this.arm), normal, this.tmp), this.axis)
    return (this.mass * (this.rollInertia + distanceSq(this.position, this.pivot))) / (d * d)
  }

  // Integrate a compression-only bearing line. A cap can carry its own
  // web, not six metres of roadway. Sliding out of the footprint or
  // crushing through the section is irreversible; uplift alone is not.
  private pressEdges(contacts: SpanContact[]): void {
    const resultant = set(this.reaction, 0, 0, 0)
    const cosine = rotate(this.rotation, up, this.tmp).y
    let force = 0, count = 0
    for (const contact of contacts) {
      const { lip, seat, root, web } = contact
      if (
        lip.owner !== this.id || !lip.slab || seat.owner !== root.id ||
        !seat.rooted || !seat.slab || (web && !seat.bearing)
      ) continue
      const depth = web ? 0.96 : DECK
      const x = (lip.x + seat.x) / 2, z = (lip.z + seat.z) / 2
      const p = this.world(set(this.tmp, x, lip.y - depth, z), this.tmp)
      const local = root.local(p, this.tmp2)
      const drop = lip.y - depth - local.y
      // Half a 1.6 m cap at the keyed heel; across the expansion
      // joint only the torn flange remains. Resolve slip in bent axes.
      const run = web ? (lip.ix > seat.ix ? 0.8 : 0.41) : DECK
      const overlap = (1 - Math.abs(local.x - x) / run) *
        Math.max(0, 1 - Math.abs(local.z - z) / (web ? 0.82 : DECK))
      if (overlap <= 0 || drop > depth || cosine < (web ? 0.82 : 0.96)) {
        if (web) {
          copy(p, this.pivot)
          this.snapped = true
        }
        continue
      }
      contacts[count++] = contact
      contact.force = 0
      if (drop < -1e-7) continue
      contact.x = local.x - seat.x
      contact.z = local.z - seat.z
      const closing = -this.velocityAt(p, this.tmp2).y
      if (closing <= 0) continue
      const area = DECK * (web ? 0.82 : BAY) * (Math.min(lip.slab, seat.slab) / 84)
      const limit = Math.min(4500 * area, web ? seat.capacity : Infinity) * overlap
      contact.force = Math.min(limit, closing * this.mass / STEP)
      madd(resultant, p, contact.force, resultant)
      force += contact.force
    }
    contacts.length = count
    if (!count) this.bearers = undefined
    if (!force) return
    // Stop only the closing speed at the live centre of pressure.
    // Return exactly this impulse and its eccentricity to the stump.
    scale(resultant, 1 / force, resultant)
    const closing = -this.velocityAt(resultant, this.tmp).y
    const share = this.resist(resultant, closing, force * STEP, this.inertia) / (force * STEP)
    for (const c of contacts) {
      if (!c.force) continue
      c.force *= share
      this.grid.pressSpan(c)
    }
  }

  // Bearing after separation is unilateral. A ceiling without its post
  // can spread a shoe load only up to the punching limit of the collar.
  private resistance(c: Bay): number {
    const lower = c.below
    let limit = c.capacity
    if (lower) {
      const collar = 4.8 * GRAVITY * lower.deckMass * (lower.slab / 84)
      limit = Math.min(limit, Math.max(lower.bearing ? lower.capacity : 0, collar))
    }
    return limit
  }

  // A distributed bearing can span a missing post, but the roll axis
  // may not jump to a different row. Losing it leaves v and omega intact.
  checkBearing(terrain: Terrain): void {
    const leg = this.shoe
    if (!leg) return
    let witness: Bay | null = null
    let capacity = 0,
      nearest = Infinity
    const rail = this.grid.spec.style !== 'bridge'
    let first = Infinity,
      last = -Infinity
    if (rail) {
      // Reproject after shedding a wing. Sliding along the existing line
      // changes neither its moment arm nor the velocity of any point.
      const upper = this.knee?.upper
      let shift = dot(sub(this.position, this.pivot, this.tmp), this.axis)
      if (upper) {
        const other = dot(sub(upper.position, this.pivot, this.tmp), this.axis)
        shift += ((other - shift) * upper.mass) / (this.mass + upper.mass)
      }
      if (Math.abs(shift) > 1e-7) madd(this.pivot, this.axis, shift, this.pivot)
    }
    const vertical = rotate(this.inverse, up, this.tmp)
    const tilt = Math.hypot(vertical.x, vertical.z)
    for (const c of this.shoes) {
      c.bearing = false
      c.load = 0
      if (!c.toe) continue
      const lower = c.below
      const p = this.world(set(this.tmp2, c.x, c.y - c.legHeight, c.z), this.tmp2)
      if (lower) {
        if (lower.owner !== this.grid.spec.id || !lower.rooted || !(lower.column || lower.slab))
          continue
      } else if (!c.founded) continue
      const grade = lower ? this.grid.spec.baseY + lower.y : terrain.height(p.x, p.z)
      // Piles can be embedded in a sloping bank, not merely seated on top.
      const separation = p.y + this.settlement - grade
      if ((c.legHeight > STOREY ? separation : Math.abs(separation)) > 0.05 + (tilt * c.width) / 2)
        continue
      c.bearing = true
      capacity += this.resistance(c)
      if (!rail) {
        if (c === leg) witness = c
        continue
      }
      const dx = p.x - this.pivot.x,
        dz = p.z - this.pivot.z
      if (Math.abs(dx * this.axis.z - dz * this.axis.x) > c.width / 2 + 1e-7) continue
      const along = dx * this.axis.x + dz * this.axis.z
      first = Math.min(first, along - c.width / 2)
      last = Math.max(last, along + c.width / 2)
      if (Math.abs(along) < nearest) {
        nearest = Math.abs(along)
        witness = c
      }
    }
    // The compressed toes limit the roll until the overload consumes
    // their cover depth. Capacity isn't a measured reaction: don't also
    // route the accelerating cap's dead weight into the stump. After slip
    // compress() supplies the actual closing impulse.
    const carried = this.mass + (this.knee?.upper.mass ?? 0)
    const excess = Math.max(0, 1 - (3.5 * capacity) / (carried * GRAVITY))
    this.crushingTime += STEP * Math.sqrt(excess)
    // Once a cut removes the other end, a single eccentric post cannot
    // keep providing a reaction out in the void beside it.
    const unseated = rail && (first > 0 || last < 0)
    this.shoe = unseated || 0.5 * GRAVITY * this.crushingTime ** 2 > DECK ? null : witness
  }

  // A vertical reaction at a real contact, limited by material resistance
  // and the impulse that would just stop closing. Friction can take up
  // slip but cannot accelerate a stationary face along the supporting deck.
  press(p: V3, speed: number, limit: number): void {
    this.resist(p, speed, limit, this.inertia)
  }

  private resist(p: V3, speed: number, limit: number, inertia: number): number {
    const dx = p.x - this.position.x,
      dz = p.z - this.position.z
    const effective = this.mass / (1 + (dx * dx + dz * dz) / inertia)
    const j = Math.min(effective * speed, limit)
    this.impulse(p, set(this.tmp2, 0, j, 0))
    // Keep the stopping impulse and its rotation on the same moment
    // of inertia. Free impulses use the scalar approximation as before.
    if (inertia !== this.inertia) {
      const correction = (j / this.mass) * (1 / inertia - 1 / this.inertia)
      this.spin.x -= dz * correction
      this.spin.z += dx * correction
    }
    const slide = this.velocityAt(p, this.tmp2)
    slide.y = 0
    const tangent = length(slide)
    if (tangent) {
      const sticking = this.mass / (1 + distanceSq(p, this.position) / inertia)
      this.impulse(p, scale(slide, -Math.min(sticking, (0.42 * j) / tangent), slide))
    }
    return j
  }

  // Yielding inside the hull is not a hinge. Integrate the unilateral
  // reactions of the closing posts, including the changing centre of
  // pressure as individual legs fold, lift clear, or lose their seat.
  compress(terrain: Terrain): void {
    const resultant = set(this.reaction, 0, 0, 0)
    const { spec } = this.grid
    if (!this.hinged) yawQuat(spec.yaw, this.delta)
    const axis = rotate(this.rotation, up, this.arm)
    let force = 0
    for (const c of this.shoes) {
      if (!c.parted) continue
      if (this.hinged) {
        if (c.bearing) this.shorten(c, this.settlement)
        continue
      }
      c.bearing = false
      c.load = 0
      // After a suspended hinge tears, another shoe still over the
      // stump can crush against it, but can never become a new pivot.
      if ((c.toe && !c.below) || c.shortening >= c.stroke || axis.y < 0.3) continue
      const lower = c.below
      if (lower ? lower.owner !== spec.id || !lower.rooted : !c.founded) continue
      const p = this.world(set(this.tmp, c.x, c.y - c.legHeight + c.shortening, c.z), this.tmp)
      const grade = lower ? spec.baseY + lower.y : terrain.height(p.x, p.z)
      const depth = grade - p.y
      if (depth < -0.003) continue
      // Shortening is along the rotating column, not the vertical. Test
      // the projected foot at the bearing plane before spending stroke.
      const closure = Math.max(0, depth / axis.y)
      madd(p, axis, closure, p)
      if (lower) {
        const anchor = this.tmp2
        rotate(this.delta, set(anchor, c.x, 0, c.z), anchor)
        const reach = lower.slab ? HALF : (lower.width + c.width) / 2
        if ((p.x - spec.x - anchor.x) ** 2 + (p.z - spec.z - anchor.z) ** 2 > reach * reach)
          continue
      }
      this.shorten(c, Math.min(c.stroke, c.shortening + closure))
      if (c.shortening >= c.stroke) continue
      c.bearing = true
      p.y = grade
      if (this.velocityAt(p, this.tmp2).y >= 0) continue
      // A slender run that has already buckled cannot recover its peak
      // Euler load at the first millimetre of post-critical travel.
      const plateau = Math.min(this.resistance(c), c.buckling * 0.58, c.crushForce)
      const resistance = plateau * axis.y * (1 - 0.6 * (c.shortening / c.stroke))
      c.load = resistance
      madd(resultant, p, resistance, resultant)
      force += resistance
    }
    if (!force) return
    scale(resultant, 1 / force, resultant)
    const closing = -this.velocityAt(resultant, this.tmp).y
    // In an axial cut there is no pinned toe. Estimate the roll axis
    // from the first closing reaction on the stump or foundations.
    // Keep applying the force at its live centre as the edge gives way.
    if (!this.rollInertia && spec.style !== 'bridge') {
      const axis = cross(sub(this.position, resultant, this.arm), down, this.axis)
      const lever = length(axis)
      if (lever > DECK) {
        scale(axis, 1 / lever, axis)
        this.fitRoll()
      }
    }
    const impulse = this.resist(resultant, closing, force * STEP, this.rollInertia || this.inertia)
    const share = impulse / (force * STEP)
    for (const c of this.shoes) c.load *= share
  }

  shorten(c: Bay, distance: number): void {
    if (distance <= c.shortening) return
    if (!c.shortening) {
      this.dirty = true
      // Fix the fold on first yield. A subsequent change of roll or a
      // second separation cannot flip the elbow to the opposite side.
      if (!c.bow && c.legHeight === STOREY) {
        const downSlope = rotate(this.courses?.[c.floor].inverse ?? this.inverse, down, this.tmp2)
        const slope = Math.hypot(downSlope.x, downSlope.z)
        c.bow = {
          x: slope ? downSlope.x / slope : Math.sign(c.x) || 1,
          z: slope ? downSlope.z / slope : 0,
          work: 0,
        }
      }
    }
    c.shortening = distance
  }

  // Work on a loaded toe changes only the roll mode. For one kN·s the
  // pivot reaction changes spin by h and centre speed by h*(axis × arm).
  // Use the same pivot and applied inertia as impulse(), including the
  // existing motion of the seat. Do not borrow opposing kinetic energy.
  driveSeat(
    point: V3,
    direction: V3,
    limit: number,
    budget: { energy: number; edgeImpulse: number },
  ): void {
    const moment = dot(cross(sub(point, this.pivot, this.arm), direction, this.tmp), this.axis)
    if (!moment) return
    const h = moment / (this.mass * (this.rollInertia + distanceSq(this.position, this.pivot)))
    const tangent = cross(this.axis, sub(this.position, this.pivot, this.arm), this.tmp)
    const v = Math.max(
      0,
      this.mass * h * (dot(tangent, this.velocity) + this.rollInertia * dot(this.axis, this.spin)),
    )
    const inv = this.mass * h * h * (dot(tangent, tangent) + this.rollInertia)
    const work = budget.energy
    const j = Math.min(limit, (2 * work) / (v + Math.sqrt(v * v + 2 * work * inv)))
    this.impulse(point, scale(direction, j, this.reaction))
    budget.energy = Math.max(0, work - j * (v + (j * inv) / 2))
    budget.edgeImpulse -= j
  }

  impulse(point: Readonly<V3>, j: Readonly<V3>): void {
    if (this.fixed) return
    this.still = 0
    this.asleep = false
    if ((this.fold || this.shoe) && length(j) < this.rollLimit) {
      // A constrained impact can still do work about the loaded edge.
      const torque = dot(cross(sub(point, this.pivot, this.arm), j, this.tmp), this.axis)
      const radial = this.rollInertia + distanceSq(this.position, this.pivot)
      const change = torque / (this.mass * radial)
      madd(this.spin, this.axis, change, this.spin)
      // Transfer only the change about the bearing. Reconstructing the
      // whole velocity here would discard the closing speed of the knee.
      sub(this.position, this.pivot, this.arm)
      madd(this.velocity, cross(this.axis, this.arm, this.tmp), change, this.velocity)
      return
    }
    this.shoe = null
    if (this.fold) this.releaseFold()
    madd(this.velocity, j, 1 / this.mass, this.velocity)
    cross(sub(point, this.position, this.arm), j, this.tmp)
    madd(this.spin, this.tmp, 1 / (this.mass * this.inertia), this.spin)
  }

  // Find an overloaded collar in the transfer depth above a crushing
  // bearing. Project the acceleration of the still-rigid cap onto every
  // tributary, so even mass over a hole counts, but a ballistic cap cannot
  // nucleate a joint. Test both islands before changing a single owner.
  kneeSeat(): Bay | undefined {
    const shoe = this.shoe
    if (!shoe?.bearing || shoe.shortening < DECK / 2 || this.knee) return
    const axis = rotate(this.inverse, this.axis, this.tmp)
    const dx = axis.z,
      dz = -axis.x
    const vertical = rotate(this.inverse, up, this.tmp2)
    const sine = vertical.x * dx + vertical.z * dz,
      cosine = vertical.y
    const pivot = this.local(this.pivot, this.arm)
    const px = pivot.x * dx + pivot.z * dz
    const rx = this.centroid.x * dx + this.centroid.z * dz - px,
      ry = this.centroid.y - pivot.y
    const alpha = (GRAVITY * (ry * sine - rx * cosine)) / (this.rollInertia + rx * rx + ry * ry)
    const turn = dot(this.spin, this.axis) ** 2
    let worst = 1
    let best: Bay | undefined
    for (let floor = shoe.floor + 1; floor * STOREY < this.centroid.y; floor++) {
      if ((floor - shoe.floor - 1) * STOREY >= BAY) break
      let seat: Bay | undefined
      let edge = Infinity
      for (let i = floor * this.grid.stride, end = i + this.grid.stride; i < end; i++) {
        const c = this.grid.cells[i]
        if (c.owner !== this.id || c.below?.owner !== this.id || !c.column || c.parted) continue
        const x = c.x * dx + c.z * dz
        if (x < edge) {
          seat = c
          edge = x
        }
      }
      if (!seat) continue
      let demand = 0,
        capacity = 0,
        upper = 0
      for (const c of this.members) {
        if (c.floor < floor) continue
        upper++
        const x = c.x * dx + c.z * dz - edge
        const y = c.y - DECK / 2 - floor * STOREY
        const ax = x + edge - px,
          ay = y + floor * STOREY - pivot.y
        demand +=
          c.mass *
          (GRAVITY * (x * cosine - y * sine) +
            alpha * (x * ax + y * ay + (BAY * BAY) / 12) +
            turn * (y * ax - x * ay))
        if (c.floor === floor && c.below?.owner === this.id && c.column && !c.parted)
          capacity += collar(c) * x
      }
      // Cover spalling erodes confinement up to the post-yield plateau.
      const reserve = 1 - (1 - PLATEAU) * Math.min(1, shoe.shortening / DECK)
      if (capacity <= 0 || demand <= worst * capacity * reserve) continue
      if (
        this.grid.courseSize(seat, floor) !== upper ||
        this.grid.courseSize(shoe, floor) !== this.members.length - upper
      )
        continue
      worst = demand / (capacity * reserve)
      best = seat
    }
    return best
  }

  // Retain the crown identity. Both fits sample the old point-velocity
  // field, then the original toe and all its irreversible set migrate.
  openKnee(id: number, seat: Bay): Compound {
    const base: Bay[] = []
    let kept = 0
    for (const c of this.members) {
      if (c.floor < seat.floor) base.push(c)
      else this.members[kept++] = c
    }
    this.members.length = kept
    const lower = new Compound(this.grid, id, base, this)
    lower.shoe = this.shoe
    lower.settlement = this.settlement
    lower.crushingTime = this.crushingTime
    copy(this.pivot, lower.pivot)
    copy(this.axis, lower.axis)
    lower.fitRoll()
    this.shoe = null
    this.knee = lower.knee = new Knee(this, lower, seat)
    this.dirty = true
    this.fit()
    return lower
  }

  // Two absolute angular velocities about parallel axes. A, B, C are
  // the entries of J' M J. The off-diagonal term transfers the upper
  // load into the toe; applying two independent pendulums would miss it.
  private rollKnee(k: Knee): boolean {
    const { lower, axis, p, s, a, b, v } = k
    const arm = sub(lower.position, lower.pivot, this.arm)
    sub(p, lower.pivot, p)
    cross(axis, p, a)
    cross(axis, s, b)
    const base = lower.mass * (lower.rollInertia + dot(arm, arm) - dot(arm, axis) ** 2)
    const A = base + this.mass * dot(a, a)
    const B = this.mass * dot(a, b)
    const C = this.mass * (this.rollInertia + dot(b, b))
    const total = A + B + B + C
    const wl = dot(lower.spin, axis),
      wu = dot(this.spin, axis)
    // Carry the last settlement speed; subtract the known centripetal
    // acceleration of each arm before projecting the free velocities.
    sub(this.velocity, lower.velocityAt(lower.pivot, v), v)
    v.y -= GRAVITY * STEP
    madd(v, cross(a, axis, this.tmp), STEP * wl * wl, v)
    madd(v, cross(b, axis, this.tmp), STEP * wu * wu, v)
    const torque = lower.mass * GRAVITY * dot(cross(arm, down, this.tmp), axis)
    const pl = base * wl + STEP * torque + this.mass * dot(a, v)
    const pu = this.mass * (this.rollInertia * wu + dot(b, v))
    const common = (pl + pu) / total
    if (!k.yieldRate((B + C) * common - pu, (A * C - B * B) / total)) return false
    const baseRate = common + ((B + C) / total) * k.speed
    const rate = baseRate - k.speed
    madd(scale(a, baseRate, this.tmp), b, rate, this.tmp)
    if (!k.holds(sub(this.tmp, v, this.tmp), scale(axis, rate, this.tmp2), this.rollInertia))
      return false

    lower.roll(baseRate)
    scale(axis, rate, this.spin)
    axisAngle(axis, rate * STEP, this.delta)
    normalizeQuat(quatMul(this.delta, this.rotation, this.rotation), this.rotation)
    // The cached origin still describes the last tick until both arms
    // sync. Rebuild the seat directly from the newly rolled lower COM.
    rotate(lower.rotation, sub(k.anchor, lower.centroid, p), p)
    add(lower.position, p, p)
    rotate(this.delta, s, s)
    add(p, s, this.position)
    add(lower.velocityAt(p, v), cross(this.spin, s, this.tmp), this.velocity)
    return true
  }

  advanceKnee(): boolean {
    const k = this.knee!
    if (!k.prepare() || !(k.lower.hinged ? this.rollKnee(k) : k.free())) {
      k.release()
      return false
    }
    k.angle += k.speed * STEP
    this.sync()
    k.lower.sync()
    const slope = Math.tan(k.angle)
    let transmitted = 0
    for (const c of k.posts) {
      if (!k.live(c)) {
        if (c.column) c.parted = true
        continue
      }
      // Intersect the upper leg with the lower diaphragm, not a world
      // horizontal plane. The tiny tangential slip is free at the shoe.
      const stroke = Math.min(c.stroke, k.arm(c) * slope)
      const travel = stroke - c.shortening
      if (travel <= 0) continue
      c.bow ??= { x: -k.localAxis.z, z: k.localAxis.x, work: 0 }
      const work = collar(c) * (PLATEAU + CRUSH_RATE * (travel / STEP)) * travel
      const through = k.transmit(c, Math.max(0, work - PLATEAU * c.crushForce * travel))
      c.bow.work += work - through
      transmitted += through
      this.shorten(c, stroke)
      this.reweigh = true
    }
    if (transmitted) {
      k.settle()
      // Refit about the moving seat while it still carries the stack.
      // A free pair integrates only its ballistic COM and frozen set.
      this.fit()
    }
    return true
  }

  private roll(speed: number): void {
    const { position, velocity, spin, rotation, arm, tmp } = this
    sub(position, this.pivot, arm)
    scale(this.axis, speed, spin)
    axisAngle(this.axis, speed * STEP, this.delta)
    rotate(this.delta, arm, arm)
    // Rolling a loaded post over its edge folds its shoe. The shortening
    // is permanent; lifting back off the face cannot restore that work.
    const tilt = rotate(this.delta, rotate(rotation, up, tmp), tmp)
    const sink = Math.max(0, 0.5 * (STOREY - DECK) * Math.hypot(tilt.x, tilt.z) - this.settlement)
    this.settlement += sink
    this.pivot.y -= sink
    add(this.pivot, arm, position)
    cross(spin, arm, velocity)
    velocity.y -= sink / STEP
    normalizeQuat(quatMul(this.delta, rotation, rotation), rotation)
    if (this.shoe && tilt.y < (this.shoe.below ? 0.925 : 0.9)) this.shoe = null
  }

  advance(): void {
    const { position, velocity, spin, rotation, arm, tmp } = this
    if (this.fold) {
      const { seat, lip, paired, toeLoss } = this.fold
      sub(position, this.pivot, arm)
      const drive = dot(cross(arm, down, tmp), this.axis) * GRAVITY
      // Loss of aggregate interlock limits the seat's vertical reaction,
      // not the remaining area of the steel crossing the open crease.
      const depth = DECK * rotate(rotation, up, tmp).y
      const steel = Math.min(lip.slab + toeLoss, seat.slab) * lip.bond(seat)
      const resistance = (depth * seat.sectionForce * steel * (paired ? 1 : 0.5)) / (84 * this.mass)
      const inertia = this.rollInertia + dot(arm, arm)
      const speed = dot(spin, this.axis)
      const free = speed + (STEP * drive) / inertia
      const limit = (STEP * resistance) / inertia
      const next = free - clamp(free, -limit, limit)
      this.foldTurn(0.5 * (speed + next) * STEP, next)
      this.checkFold()
      return
    }
    if (this.hinged) {
      sub(position, this.pivot, arm)
      const moment = dot(cross(arm, down, tmp), this.axis) * GRAVITY
      this.roll(dot(spin, this.axis) + (STEP * moment) / (this.rollInertia + dot(arm, arm)))
    } else {
      madd(position, velocity, STEP, position)
      position.y -= 0.5 * GRAVITY * STEP * STEP
      velocity.y -= GRAVITY * STEP
      axisAngle(spin, length(spin) * STEP, this.delta)
      normalizeQuat(quatMul(this.delta, rotation, rotation), rotation)
    }
    this.sync()
    if (this.bearers) this.pressEdges(this.bearers)
  }

  lift(dy: number): void {
    if (dy) boundsRevision++
    this.position.y += dy
    this.origin.y += dy
    if (this.courses) for (const row of this.courses) if (row) row.origin.y += dy
    this.bottom += dy
    this.top += dy
  }

  // Recover the actual bearing from a standing-frame surface witness.
  // A stripped post can still carry compression, but only on its cap.
  bearingAt(p: V3): Bay | undefined {
    const { grid } = this
    const ix = Math.floor((p.x + grid.halfX) / BAY),
      iz = Math.floor((p.z + grid.halfZ) / BAY)
    if (ix < 0 || ix >= grid.spec.baysX || iz < 0 || iz >= grid.spec.baysZ) return
    const level = Math.round(p.y / STOREY)
    if (level < 1 || level > grid.spec.floors) return
    const c = grid.cells[(level - 1) * grid.stride + iz * grid.spec.baysX + ix]
    if (c.owner !== this.id) return
    if (c.slab && Math.abs(c.y - p.y) <= 0.02) return c
    const cap = grid.spec.style === 'bridge' ? c.y - DECK : c.y
    if (
      c.column &&
      Math.abs(cap - p.y) <= 0.02 &&
      Math.abs(p.x - c.x) <= c.width / 2 &&
      Math.abs(p.z - c.z) <= c.width / 2
    )
      return c
  }

  // For a vertical support query, yaw-only standing geometry needs just one
  // stack. Tilted floors use the same grid traversal as every other ray.
  supportHeight(x: number, z: number, ceiling: number, contactFloor?: number): number {
    if (
      !this.mass ||
      x < this.left ||
      x > this.right ||
      z < this.front ||
      z > this.back ||
      ceiling < this.bottom
    )
      return -Infinity
    const g = this.grid,
      spec = g.spec
    if (this.fixed) {
      // A contact probe needs only the swept interval, usually containing
      // no floor at all. A bare post can catch that probe, but isn't a deck
      // for the general walkable-height query.
      const top = Math.min(this.max.y, ceiling - spec.baseY)
      const bridgeContact = contactFloor !== undefined && spec.style === 'bridge'
      const level = Math.floor((top + (bridgeContact ? DECK : 0) + 1e-8) / STOREY)
      const bottom = (contactFloor ?? -Infinity) - spec.baseY
      if (level < 1 || level * STOREY < bottom) return -Infinity
      // Yaw only. Keep rotate()'s operation order at bay boundaries
      // without writing a temporary point for every vertical probe.
      const q = this.inverse,
        dx = x - this.origin.x,
        dz = z - this.origin.z
      const tx = 2 * q.y * dz,
        tz = -2 * q.y * dx
      const px = dx + q.w * tx + q.y * tz,
        pz = dz + q.w * tz - q.y * tx
      const ix = Math.floor((px + g.halfX) / BAY),
        iz = Math.floor((pz + g.halfZ) / BAY)
      if (ix < 0 || ix >= spec.baysX || iz < 0 || iz >= spec.baysZ) return -Infinity
      for (let floor = level - 1; floor >= 0; floor--) {
        const c = g.cells[ix + iz * spec.baysX + floor * g.stride]
        if (c.y < bottom) break
        if (c.owner !== this.id) continue
        if (c.slab && c.y <= top + 1e-8) return spec.baseY + c.y
        if (
          contactFloor !== undefined &&
          c.column &&
          Math.abs(px - c.x) <= c.width / 2 &&
          Math.abs(pz - c.z) <= c.width / 2
        ) {
          const cap = bridgeContact ? c.y - DECK : c.y
          if (cap >= bottom) return spec.baseY + cap
        }
      }
      return -Infinity
    }
    // Use the projected interval, not the whole enclosing sphere. A
    // contact witness need only visit the thin sweep at the crushed lip;
    // unconstrained queries still see every slab down to the bottom.
    if (!this.decks) return -Infinity
    const y = Math.min(ceiling, this.top)
    const bottom = contactFloor === undefined ? this.bottom : Math.max(this.bottom, contactFloor)
    if (bottom > y) return -Infinity
    this.ray.range = y - bottom
    this.cast(set(this.tmp, x, y, z), down, true)
    return y - this.nearest
  }

  trace(ray: Ray, nearest: RayHit): void {
    const range = Math.min(ray.range, nearest.distance)
    if (
      ray.ignore === this.id ||
      !this.mass ||
      distanceSq(ray.origin, this.position) > (range + this.radius) ** 2
    )
      return
    this.ray.range = range
    this.cast(ray.origin, ray.direction, false)
    if (this.picked < 0) return
    recordHit(
      ray,
      nearest,
      this.nearest,
      this.id,
      'structure',
      this.picked,
      rotate(
        this.courses?.[this.grid.cells[this.picked].floor].rotation ?? this.rotation,
        this.pickedNormal,
        this.tmp,
      ),
      this,
    )
  }

  // Project a vertical rectangle onto world Y, using exactly the same
  // owned members as a ray. Its local bounds select only nearby cells.
  section(origin: Readonly<V3>, east: boolean, range: number, top: number, edges: number[]): void {
    if (!this.mass || top <= origin.y || range < 0) {
      edges.length = 0
      return
    }
    const clip = (this.clip ??= new SectionClip())
    clip.count = 0
    clip.edges = edges
    if (this.courses) {
      for (const row of this.courses)
        if (row && row.min.x !== Infinity) this.clipRow(origin, east, range, top, clip, row)
    } else this.clipRow(origin, east, range, top, clip)
    clip.edges = undefined
    edges.length = clip.count
  }

  private clipRow(
    origin: Readonly<V3>,
    east: boolean,
    range: number,
    top: number,
    clip: SectionClip,
    row?: Course,
  ): void {
    const frame = row ?? this
    const p = frame.local(origin, clip.center)
    const d = clip.direction
    rotate(frame.inverse, set(d, east ? 1 : 0, 0, east ? 0 : 1), d)
    const v = rotate(frame.inverse, up, clip.vertical)
    cross(d, v, clip.normal)
    clip.half = range / 2
    madd(p, d, clip.half, p)
    clip.bottom = origin.y
    clip.top = top

    const height = top - origin.y
    const x = v.x ? v.x * height : 0,
      y = v.y ? v.y * height : 0,
      z = v.z ? v.z * height : 0
    const dx = Math.abs(d.x) * clip.half + SECTION_JOIN,
      dy = Math.abs(d.y) * clip.half + SECTION_JOIN,
      dz = Math.abs(d.z) * clip.half + SECTION_JOIN
    const a = this.sweepMin,
      b = this.sweepMax
    set(a, p.x - dx + Math.min(0, x), p.y - dy + Math.min(0, y), p.z - dz + Math.min(0, z))
    set(b, p.x + dx + Math.max(0, x), p.y + dy + Math.max(0, y), p.z + dz + Math.max(0, z))
    this.scanBounds(row)
  }

  // Use the same ownership, holes, glazing and bent elbows as a shot.
  // Each diaphragm sees just the swept car envelope in its own grid.
  meetStock(sweep: RailSweep): void {
    this.stock = sweep
    if (this.courses) {
      for (const row of this.courses) {
        if (row && row.min.x !== Infinity && sweep.bounds(row, this.sweepMin, this.sweepMax))
          this.scanBounds(row)
      }
    } else if (sweep.bounds(this, this.sweepMin, this.sweepMax)) this.scanBounds()
    this.stock = undefined
  }

  private scanBounds(row?: Course): void {
    const a = this.sweepMin,
      b = this.sweepMax
    const g = this.grid,
      s = g.spec
    const i0 = Math.max(0, Math.floor((a.x + g.halfX) / BAY)),
      i1 = Math.min(s.baysX - 1, Math.floor((b.x + g.halfX) / BAY))
    const k0 = Math.max(0, Math.floor((a.z + g.halfZ) / BAY)),
      k1 = Math.min(s.baysZ - 1, Math.floor((b.z + g.halfZ) / BAY))
    // Bridge feet and parapets both belong to the deck's grid layer.
    const bridge = s.style === 'bridge'
    const j0 = bridge ? 0 : Math.max(row?.floor ?? 0, Math.floor(a.y / STOREY)),
      j1 = bridge ? s.floors - 1 : Math.min(row?.floor ?? s.floors - 1, Math.floor(b.y / STOREY))
    for (let j = j0; j <= j1; j++) {
      for (let k = k0; k <= k1; k++) {
        const row = j * g.stride + k * s.baysX
        for (let i = i0; i <= i1; i++) this.castBay(g.cells[row + i], false)
      }
    }
  }

  private box(
    c: Bay,
    x: number,
    y: number,
    z: number,
    dx: number,
    dy: number,
    dz: number,
    surfaceOnly = false,
    part = SLAB,
  ): void {
    // Most short sweeps enter a room but miss its thin deck, posts and
    // infill. Reject disjoint intervals before solving the exact faces.
    const a = this.sweepMin,
      b = this.sweepMax
    if (
      b.y < y - dy ||
      a.y > y + dy ||
      b.x < x - dx ||
      a.x > x + dx ||
      b.z < z - dz ||
      a.z > z + dz
    )
      return
    if (this.clip?.edges) return this.clip.box(x, y, z, dx, dy, dz)
    if (this.stock) return this.stock.box(c, part, x, y, z, dx, dy, dz)
    set(this.lo, x - dx, y - dy, z - dz)
    set(this.hi, x + dx, y + dy, z + dz)
    this.hitBox(c, this.ray, surfaceOnly)
  }

  // Straight members and both halves of a bent post share the scalar
  // slab test. Only a new closest solid needs a face; repeat the same
  // division (not a reciprocal multiply) to preserve rayBox's X/Y/Z ties.
  private hitBox(c: Bay, ray: Ray, surfaceOnly: boolean, rotation?: Quat): void {
    const { origin: p, direction: d, range } = ray
    const { lo, hi } = this
    const inside =
      p.x >= lo.x && p.x <= hi.x && p.y >= lo.y && p.y <= hi.y && p.z >= lo.z && p.z <= hi.z
    const t = inside ? 0 : rayAabb(p, d, lo, hi, range)
    if (t >= this.nearest) return
    if (surfaceOnly) {
      if (!t && p.x > lo.x && p.x < hi.x && p.y > lo.y && p.y < hi.y && p.z > lo.z && p.z < hi.z)
        return
    } else {
      const n = this.pickedNormal
      if (!t) set(n, -d.x, -d.y, -d.z)
      else if (d.x && ((d.x > 0 ? lo.x : hi.x) - p.x) / d.x === t)
        set(n, d.x > 0 ? -1 : 1, 0, 0)
      else if (d.y && ((d.y > 0 ? lo.y : hi.y) - p.y) / d.y === t)
        set(n, 0, d.y > 0 ? -1 : 1, 0)
      else set(n, 0, 0, d.z > 0 ? -1 : 1)
      if (rotation) rotate(rotation, n, n)
    }
    this.nearest = t
    this.picked = c.index
  }

  private boundSweep(): void {
    const { origin: o, direction: d, range } = this.ray
    // Enclose the whole local segment, not just the entry point. Outward
    // padding keeps closed endpoint contacts through round-off. Parallel
    // axes stay finite even on an unbounded sight ray.
    const ex = d.x ? o.x + d.x * range : o.x,
      ey = d.y ? o.y + d.y * range : o.y,
      ez = d.z ? o.z + d.z * range : o.z
    set(this.sweepMin, Math.min(o.x, ex) - 1e-7, Math.min(o.y, ey) - 1e-7, Math.min(o.z, ez) - 1e-7)
    set(this.sweepMax, Math.max(o.x, ex) + 1e-7, Math.max(o.y, ey) + 1e-7, Math.max(o.z, ez) + 1e-7)
  }

  private cast(origin: Readonly<V3>, direction: Readonly<V3>, decksOnly: boolean): void {
    this.nearest = Infinity
    this.picked = -1
    const ray = this.ray
    rotate(this.inverse, sub(origin, this.origin, ray.origin), ray.origin)
    rotate(this.inverse, direction, ray.direction)
    if (!this.courses) {
      // A collapse can leave dozens of one-bay bodies in the same
      // column. No grid entry or cell stepping is needed for these.
      if (this.members.length === 1) {
        this.boundSweep()
        return this.castBay(this.members[0], decksOnly)
      }
      return this.walk(decksOnly)
    }
    if (!Number.isFinite(rayAabb(ray.origin, ray.direction, this.min, this.max, ray.range))) return
    // Each plate carries its room, including the folded shaft. Clip to
    // that one storey before traversing its unchanged horizontal grid.
    for (const row of this.courses) {
      if (!row || row.min.x === Infinity) continue
      const q = row.inverse,
        p = row.origin
      const y = localY(q, origin.x - p.x, origin.y - p.y, origin.z - p.z)
      if (y < row.min.y || y > row.max.y) {
        const dy = localY(q, direction.x, direction.y, direction.z)
        if (y < row.min.y ? dy <= 0 : dy >= 0) continue
        const entry = ((dy > 0 ? row.min.y : row.max.y) - y) / dy
        if (entry > ray.range || entry >= this.nearest) continue
      }
      row.local(origin, ray.origin)
      rotate(q, direction, ray.direction)
      this.walk(decksOnly, row)
      if (!this.nearest) break
    }
  }

  // Amanatides-Woo traversal of occupied cells; never collide against the
  // building's broad-phase box. Rays can pass through two stripped facades.
  private walk(decksOnly: boolean, row?: Course): void {
    const { origin: o, direction: d, range } = this.ray,
      g = this.grid,
      s = g.spec
    const x = o.x + g.halfX,
      z = o.z + g.halfZ
    const bridge = s.style === 'bridge'
    const frame = row ?? this
    const short = range >= 0 && range < STOREY && !bridge && Number.isFinite(d.x + d.y + d.z)
    if (short) {
      this.boundSweep()
      const a = this.sweepMin,
        b = this.sweepMax
      // Strict containment proves entry at zero. Only bypass the walk if
      // even the padded endpoints clear every face of that first cell.
      if (
        a.x > frame.min.x &&
        b.x < frame.max.x &&
        a.y > frame.min.y &&
        b.y < frame.max.y &&
        a.z > frame.min.z &&
        b.z < frame.max.z
      ) {
        const i = Math.floor(x / BAY),
          j = row?.floor ?? Math.floor(o.y / STOREY),
          k = Math.floor(z / BAY)
        const c = g.cells[i + j * g.stride + k * s.baysX]
        if (
          a.x > c.x - HALF &&
          b.x < c.x + HALF &&
          a.y > j * STOREY &&
          b.y < c.y &&
          a.z > c.z - HALF &&
          b.z < c.z + HALF
        )
          return this.castBay(c, decksOnly)
      }
    }
    const t = rayAabb(o, d, frame.min, frame.max, range)
    if (!Number.isFinite(t) || t >= this.nearest) return
    if (!short) this.boundSweep()
    let i = clamp(Math.floor((x + d.x * t) / BAY), 0, s.baysX - 1)
    let j = row?.floor ?? clamp(Math.floor((o.y + d.y * t) / STOREY), 0, s.floors - 1)
    let k = clamp(Math.floor((z + d.z * t) / BAY), 0, s.baysZ - 1)
    const sx = Math.sign(d.x),
      sy = Math.sign(d.y),
      sz = Math.sign(d.z)
    let tx = sx ? ((i + +(sx > 0)) * BAY - x) / d.x : Infinity
    // Bridge piles and parapets extend below and above the only grid layer.
    let ty = sy && !bridge ? ((j + +(sy > 0)) * STOREY - o.y) / d.y : Infinity
    let tz = sz ? ((k + +(sz > 0)) * BAY - z) / d.z : Infinity
    const dx = Math.abs(BAY / d.x),
      dy = Math.abs(STOREY / d.y),
      dz = Math.abs(BAY / d.z)
    while (i >= 0 && i < s.baysX && j >= 0 && j < s.floors && k >= 0 && k < s.baysZ) {
      this.castBay(g.cells[i + j * g.stride + k * s.baysX], decksOnly)
      const next = Math.min(tx, ty, tz)
      if (next > range || next >= this.nearest) break
      if (next === tx) {
        i += sx
        tx += dx
      }
      if (next === ty) {
        if (row) break
        j += sy
        ty += dy
      }
      if (next === tz) {
        k += sz
        tz += dz
      }
    }
  }

  // Use the same two bent solids for drawing, damage, rays and sills.
  // 'sign' is -1 at the shoe, +1 at the head.
  foldBox(c: Bay, sign: number): FoldBox {
    return this.foldHalf(c, sign, false)!
  }

  private foldHalf(c: Bay, sign: number, checkSweep: boolean): FoldBox | undefined {
    const height = c.legHeight - (c.slab ? DECK : 0)
    const half = (height - c.shortening) / 2
    // A wide boiler shell folds in rings about its axis. The joint still
    // carries two lengths, but not a rod's sideways bow or end spall.
    if (isFlue(this.grid.spec, c.ix, c.iz)) {
      const box = (this.folded ??= new FoldBox())
      box.half = half / 2
      set(box.center, c.x, c.y - c.legHeight + c.shortening + half + sign * box.half, c.z)
      set(box.rotation, 0, 0, 0)
      set(box.inverse, 0, 0, 0)
      box.inverse.w = box.rotation.w = 1
      return box
    }
    const bow = 0.5 * Math.sqrt(c.shortening * (2 * height - c.shortening))
    const x = bow * c.bow!.x,
      z = bow * c.bow!.z
    if (checkSweep) {
      // Both untrimmed halves have one horizontal footprint. Bound the
      // centreline plus the square section's circumradius. A tilted hinge
      // can have a short horizontal projection, so normalize the actual arm.
      const span = Math.max(0.5, (height / 4) / Math.sqrt(x * x + half * half + z * z))
      const r = c.width * Math.SQRT1_2
      const rx = Math.abs(x) * span + r,
        rz = Math.abs(z) * span + r
      const a = this.sweepMin,
        b = this.sweepMax
      if (
        b.x < c.x + x / 2 - rx ||
        a.x > c.x + x / 2 + rx ||
        b.z < c.z + z / 2 - rz ||
        a.z > c.z + z / 2 + rz
      )
        return
    }
    const box = (this.folded ??= new FoldBox())
    // Spall the end that would project through the next diaphragm.
    // The joint stays put and neither box escapes its grid address.
    const cover = sign < 0 ? c.shortening : c.legHeight - height
    const trim = Math.max(0, c.width * (Math.abs(x) + Math.abs(z)) - cover * height) / (2 * half)
    const inset = trim / height
    set(
      box.center,
      c.x + x * (0.5 + inset),
      c.y - c.legHeight + c.shortening + half * (1 + sign * (0.5 - inset)),
      c.z + z * (0.5 + inset),
    )
    box.half = height / 4 - trim / 2
    const q = alignY(-sign * x, half, -sign * z, box.rotation)
    set(box.inverse, -q.x, -q.y, -q.z)
    box.inverse.w = q.w
    return box
  }

  private castBay(c: Bay, decksOnly: boolean): void {
    if (c.owner !== this.id) return
    if (c.slab) this.box(c, c.x, c.y - DECK / 2, c.z, HALF, DECK / 2, HALF, decksOnly)
    // A wave born in solid cover cannot see beyond it. Water sections
    // and rolling stock still need every member, even after a zero hit.
    if (decksOnly || (!this.nearest && !this.clip?.edges && !this.stock)) return
    const s = this.grid.spec,
      bridge = s.style === 'bridge',
      i = c.ix,
      k = c.iz
    if (c.column && c.bow) {
      const r = c.width / 2
      for (let sign = -1; sign <= 1; sign += 2) {
        const box = this.foldHalf(c, sign, sign < 0 && !this.clip?.edges && !this.stock)
        if (!box) break
        if (this.clip?.edges) {
          this.clip.post(box, r)
          continue
        }
        const { center, half, inverse, rotation, ray } = box
        if (this.stock) {
          this.stock.box(c, COLUMN, center.x, center.y, center.z, r, half, r, rotation)
          continue
        }
        rotate(inverse, sub(this.ray.origin, center, ray.origin), ray.origin)
        rotate(inverse, this.ray.direction, ray.direction)
        ray.range = this.ray.range
        set(this.lo, -r, -half, -r)
        set(this.hi, r, half, r)
        this.hitBox(c, ray, false, rotation)
      }
    } else if (c.column) {
      const drop = bridge ? DECK : 0
      const half = (c.legHeight - drop - c.shortening) / 2
      const r = c.width / 2
      this.box(c, c.x, c.y - drop - half, c.z, r, half, r, false, COLUMN)
      if (bridge && !c.shortening) {
        this.box(c, c.x, c.y - c.legHeight - 0.04, c.z, 1.17, 0.42, 1.17, false, COLUMN)
        this.box(c, c.x, c.y - 1.14, c.z, 0.8, 0.22, 2.4, false, COLUMN)
      }
    }
    if (bridge && c.slab) {
      this.box(c, c.x, c.y - 0.62, c.z, HALF, 0.34, 0.41)
      for (let sign = -1; sign <= 1; sign += 2) {
        if (k !== (sign < 0 ? 0 : s.baysZ - 1)) continue
        const edge = c.z + sign * (HALF - 0.22)
        this.box(c, c.x, c.y + BARRIER / 2, edge, HALF, BARRIER / 2, 0.22)
        this.box(c, c.x, c.y - 0.62, edge - sign * 0.22, HALF, 0.17, 0.17)
      }
    }
    for (let walls = c.walls; walls; walls &= walls - 1) {
      const side = 31 - Math.clz32(walls & -walls)
      const sign = side & 1 ? 1 : -1
      const face = -(1 << side)
      const glazed = c.glass & -face
      const skin = c.skin
      if (skin) {
        const x = c.x + (side < 2 ? sign * skin.offset : 0)
        const z = c.z + (side < 2 ? 0 : sign * skin.offset)
        const dx = side < 2 ? skin.half : HALF
        const dz = side < 2 ? HALF : skin.half
        const base = c.y - STOREY
        const lower = glazed ? STOREY : skin.lower
        this.box(c, x, base + lower / 2, z, dx, lower / 2, dz, false, face)
        if (!glazed && skin.upper < STOREY) {
          const h = (STOREY - skin.upper) / 2
          this.box(c, x, c.y - h, z, dx, h, dz, false, face)
        }
        continue
      }
      const stair = side === 3 && c.ix === stairIndex(s)
      const offset = this.paneOffset(c, -face)
      const wx = c.x + (side < 2 ? offset : 0),
        wz = c.z + (side < 2 ? 0 : offset)
      const w = side < 2 ? 0.08 : HALF,
        h = side < 2 ? HALF : 0.08
      // The low arcade is not one wide hole. Sweep the actual jamb lights
      // in facade coordinates, including the reversal on the rear elevation.
      if (s.floors <= 6 && c.floor === 0 && !stair) {
        const kind = opening(s, c.ix, c.floor, c.iz, -face)
        if (kind === Opening.Roller) {
          const drop = 1.98 + ((buildingPlan(s) >>> 6) & 3) * 0.26
          this.box(c, c.x + (side < 2 ? sign * 1.8 : -sign * 0.35), 2.76 - drop / 2,
            c.z + (side < 2 ? sign * 0.35 : sign * 1.8), side < 2 ? 0.08 : 1.71,
            drop / 2, side < 2 ? 1.71 : 0.08, false, face)
        } else if (glazed && (kind === Opening.Door || kind === Opening.Lobby || kind === Opening.Ticket)) {
          const center = kind === Opening.Ticket ? 0 : 0.32
          const half = kind === Opening.Door ? 0.66 : kind === Opening.Lobby ? 1.22 : 1.25
          for (let jamb = -1; jamb <= 1; jamb += 2) {
            const span = (HALF - half - jamb * center) / 2
            const u = sign * jamb * (HALF - span)
            this.box(c, side < 2 ? wx : wx + u, 1.42, side < 2 ? wz - u : wz,
              side < 2 ? 0.08 : span, 1.42, side < 2 ? span : 0.08, false, face)
          }
        } else if (glazed) {
          const shop = kind === Opening.Shop
          const m = shop ? 1.36 : STOREY / 2
          const along = side < 2 ? wz : wx
          const d = Math.abs(along) + HALF === (side < 2 ? this.grid.halfZ : this.grid.halfX)
            ? 0.645 : 0
          const u = Math.sign(along) * d
          this.box(c, side < 2 ? wx : wx - u, m, side < 2 ? wz - u : wz,
            side < 2 ? 0.08 : HALF - d, m, side < 2 ? HALF - d : 0.08, false, face)
        }
      } else if (glazed) {
        this.box(c, wx, c.y - STOREY / 2, wz, w, STOREY / 2, h, false, face)
      } else if (!(c.installed & -face) && c.floor === 2 &&
        opening(s, c.ix, c.floor, c.iz, -face) === Opening.Riser) {
        this.box(c, c.x, c.y - STOREY / 2, c.z - 1.94, HALF, STOREY / 2, 0.34, false, face)
      }
      this.box(c, wx, c.y - 0.36, wz, w, 0.36, h, false, face)
      if (stair) {
        this.box(c, c.x - 2.405, c.y - STOREY / 2, c.z + 2.23, 0.595, STOREY / 2, 0.765, false, face)
        this.box(c, c.x + 2.405, c.y - STOREY / 2, c.z + 2.23, 0.595, STOREY / 2, 0.765, false, face)
      } else if (c.below?.owner === this.id && c.below.walls & (1 << side)) {
        const rail = sign * (s.style ? civicRail(s, c.floor - 1) : HALF - 0.16)
        this.box(
          c,
          c.x + (side < 2 ? rail : 0),
          c.y - STOREY + 0.4,
          c.z + (side < 2 ? 0 : rail),
          side < 2 ? 0.14 : HALF,
          0.4,
          side < 2 ? HALF : 0.14,
          false,
          face,
        )
      }
    }
  }
}
