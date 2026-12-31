import { clamp, copy, cross, dot, hash32, length, madd, quat, quatMul, rotate, scale, set, sub, v3 } from '../core/math'
import type { Quat, V3 } from '../core/math'
import { BAY, GRAVITY, STEP, STOREY } from '../core/world'
import type { Terrain } from '../core/world'
import type { Compound } from './compound'
import type { RailHull } from './rail-contact'
import { DECK, swayDemand } from './support'
import type { Bay } from './support'

// Crack arrest at a return wall or a tied spandrel. The struck tile itself
// is consumed, not part of the leaf. Walk up its live posts, then sideways
// along ONE connected ribbon. No rectangular selection across old holes.
export const LEAF_SIZE = 6
export function tornLeaf(body: Compound, tooth: Bay, out: Bay[]): boolean {
  out.length = 0
  if (!tooth.faces || body.hinged || body.members.length <= LEAF_SIZE) return false
  const bits = hash32(tooth.index ^ Math.imul(body.grid.spec.id, 719))
  const corner = (tooth.faces & (tooth.faces - 1)) !== 0
  const crown = tooth.floor >= body.grid.spec.floors - 3
  // In a straight run most cracks go right through the spandrel. The
  // continuous roof band and the orthogonal reinforcement at a return
  // spread the reaction considerably farther.
  if (!corner && !crown && (bits & 15) !== 0) return false
  const owner = body.id
  // The cap rail carries the crack sideways before the next vertical
  // joint goes. Lower down keep a double-height return, not a tall shaft.
  const levels = crown ? 1 : 2
  let upper = tooth.above
  while (
    upper?.owner === owner &&
    upper.slab &&
    upper.column &&
    !upper.parted &&
    !upper.bearing &&
    out.length < levels
  ) {
    out.push(upper)
    upper = upper.above
  }
  // Follow one actual course, favouring a continuous ribbon of facing.
  // Each new lower tile has a lateral joint; each tile over it needs its
  // own post. A truncated stack never authorises crossing a vertical cut.
  const height = out.length
  const width = crown || !height ? 3 : 2
  let end = out[0] ?? tooth
  let mask = end.faces
  for (let i = 0; i < width && out.length < LEAF_SIZE; i++) {
    let next: Bay | undefined
    let best = 0
    for (const n of end.sides) {
      if (
        n === tooth ||
        n.owner !== owner ||
        !n.slab ||
        !(n.faces & mask) ||
        n.bearing ||
        out.includes(n)
      )
        continue
      const score = n.slab + (n.walls & mask ? 24 : 0) + (n.glass & mask ? 6 : 0)
      if (score > best || (score === best && bits & 32)) {
        best = score
        next = n
      }
    }
    if (!next) break
    end = next
    mask &= end.faces
    out.push(end)
    for (let j = 1; j < height && out.length < LEAF_SIZE; j++) {
      next = next.above
      if (next?.owner !== owner || !next.slab || !next.column || next.parted) break
      out.push(next)
    }
  }
  return out.length >= 2
}

export function contactMass(body: Compound, point: V3, normal: V3): number {
  const dx = point.x - body.position.x,
    dy = point.y - body.position.y,
    dz = point.z - body.position.z
  const projection = dx * normal.x + dy * normal.y + dz * normal.z
  const leverSq = dx * dx + dy * dy + dz * dz - projection * projection
  return body.mass / (1 + leverSq / body.inertia)
}

type MaterialFrame = Pick<Compound, 'local' | 'world' | 'rotation' | 'inverse' | 'min' | 'max'>

class Block {
  readonly center = v3()
  readonly axes = [v3(), v3(), v3()]
  readonly half = new Float64Array(3)
  private readonly edge = v3()
  private readonly delta = v3()

  span(n: V3): number {
    const { axes: a, half: h } = this
    return h[0] * Math.abs(dot(n, a[0])) + h[1] * Math.abs(dot(n, a[1])) + h[2] * Math.abs(dot(n, a[2]))
  }

  // Clip all twelve edges to the opposite solid. At first contact the
  // surviving intervals lie ON the incident face, including skew edges.
  // Their midpoints stay inside both faces even if no corner is inside.
  collect(other: Block, sum: V3): number {
    const { axes, half, edge, delta } = this
    let count = 0
    for (let i = 0; i < 3; i++) {
      const a = (i + 1) % 3, b = (i + 2) % 3
      for (let k = 0; k < 4; k++) {
        madd(this.center, axes[a], k & 1 ? half[a] : -half[a], edge)
        madd(edge, axes[b], k & 2 ? half[b] : -half[b], edge)
        sub(edge, other.center, delta)
        let lo = -half[i], hi = half[i]
        for (let j = 0; j < 3; j++) {
          const axis = other.axes[j], r = other.half[j] + 1e-8
          const x = dot(delta, axis), v = dot(axes[i], axis)
          if (Math.abs(v) < 1e-12) {
            if (Math.abs(x) > r) hi = -Infinity
          } else {
            const h = v > 0 ? r : -r
            lo = Math.max(lo, (-h - x) / v)
            hi = Math.min(hi, (h - x) / v)
          }
          if (lo > hi) break
        }
        if (lo > hi) continue
        madd(sum, edge, 1, sum)
        madd(sum, axes[i], (lo + hi) / 2, sum)
        count++
      }
    }
    return count
  }
}

// A tank is the union of diametral strips of an inscribed 32-gon. The
// largest radial miss is under 8 mm; unlike a box it cannot catch a beam
// in the empty upper corner. The deck, trucks and walks remain separate.
const barrel = Array.from({ length: 16 }, (_, i) => {
  const a = i * Math.PI / 16
  return v3(Math.cos(a), Math.sin(a), 0)
})
const long = Math.cos(Math.PI / 32), short = Math.sin(Math.PI / 32)

// A single material witness per wagon / carrier pair. Work in the moving
// wagon frame; freeze orientation over one step and include the point
// velocity of the turning member in its backstroke and normal reaction.
export class RailSweep {
  private readonly member = new Block()
  private readonly section = new Block()
  private readonly rotation = quat()
  private readonly relative = v3()
  private readonly start = v3()
  private readonly axis = v3()
  private readonly plane = v3()
  private readonly sample = v3()
  private readonly offset = v3()
  private frame!: MaterialFrame
  private body!: Compound
  private hull!: RailHull
  private pad = 0
  private enter = 0
  private leave = 0
  private depth = 0
  private time = 0
  readonly at = v3()
  readonly normal = v3()
  bay!: Bay
  part = 0
  closing = 0
  penetration = 0

  hit(body: Compound, hull: RailHull, pad: number): boolean {
    this.body = body
    this.hull = hull
    this.pad = pad
    this.time = STEP
    this.closing = 0
    body.meetStock(this)
    return this.closing > 0
  }

  bounds(frame: MaterialFrame, lo: V3, hi: V3): boolean {
    const { car } = this.hull
    const p = frame.local(car.position, this.sample)
    let dx = this.pad, dy = dx, dz = dx
    for (let i = 0; i < 3; i++) {
      const a = rotate(frame.inverse, car.axes[i], this.axis)
      const h = i === 0 ? car.half.x : i === 1 ? car.half.y : car.half.z
      dx += Math.abs(a.x) * h
      dy += Math.abs(a.y) * h
      dz += Math.abs(a.z) * h
    }
    this.frame = frame
    set(lo, p.x - dx, p.y - dy, p.z - dz)
    set(hi, p.x + dx, p.y + dy, p.z + dz)
    return hi.y >= frame.min.y && lo.y <= frame.max.y &&
      hi.x >= frame.min.x && lo.x <= frame.max.x && hi.z >= frame.min.z && lo.z <= frame.max.z
  }

  box(c: Bay, part: number, x: number, y: number, z: number,
    dx: number, dy: number, dz: number, bend?: Quat): void {
    const { frame, member: m, section: b, relative, hull } = this
    const { car } = hull
    const q = bend ? quatMul(frame.rotation, bend, this.rotation) : frame.rotation
    const a = m.axes
    rotate(q, set(a[0], 1, 0, 0), a[0])
    rotate(q, set(a[1], 0, 1, 0), a[1])
    rotate(q, set(a[2], 0, 0, 1), a[2])
    m.half[0] = dx
    m.half[1] = dy
    m.half[2] = dz
    frame.world(set(m.center, x, y, z), m.center)
    sub(this.body.velocityAt(m.center, relative), car.velocity, relative)
    const [u, v, w] = car.axes
    // Most pairs miss the upper works or pass between the bogies.
    // Cull whole sections (including all barrel strips) before the SAT.
    const p = sub(m.center, car.origin, this.offset)
    const cx = dot(p, u), cy = dot(p, v), cz = dot(p, w)
    const hx = m.span(u) + STEP * Math.abs(dot(relative, u))
    const hy = m.span(v) + STEP * Math.abs(dot(relative, v))
    const hz = m.span(w) + STEP * Math.abs(dot(relative, w))
    copy(w, b.axes[2])
    for (const s of hull.parts) {
      if (cy - hy > s.max.y || cy + hy < s.min.y ||
          cz - hz > s.max.z || cz + hz < s.min.z ||
          cx - hx > s.max.x || cx + hx < s.min.x) continue
      car.point(s.center, b.center)
      const radius = s.max.x - s.center.x
      b.half[2] = s.max.z - s.center.z
      if (!s.round) {
        copy(u, b.axes[0])
        copy(v, b.axes[1])
        b.half[0] = radius
        b.half[1] = s.max.y - s.center.y
        this.cast(c, part)
      } else {
        b.half[0] = radius * long
        b.half[1] = radius * short
        for (const d of barrel) {
          madd(scale(u, d.x, b.axes[0]), v, d.y, b.axes[0])
          madd(scale(v, d.x, b.axes[1]), u, -d.y, b.axes[1])
          this.cast(c, part)
        }
      }
    }
  }

  // Intersect time intervals, not swept volumes: the two faces must
  // occupy the same place at the same instant. For an existing overlap
  // keep the nearest separating face, not an old entry behind the train.
  private clip(n: V3): boolean {
    const radius = this.member.span(n) + this.section.span(n)
    const d = dot(this.start, n), v = dot(this.relative, n)
    const depth = radius - Math.abs(d)
    if (depth < 0 && d * v >= 0) return false
    if (this.enter === 0 && depth >= 0 && depth < this.depth) {
      this.depth = depth
      scale(n, d < 0 ? -1 : 1, this.plane)
    }
    if (!v) return true
    const r = v < 0 ? -radius : radius
    const t = (-r - d) / v
    if (t > this.enter) {
      this.enter = t
      this.depth = 0
      scale(n, v > 0 ? -1 : 1, this.plane)
    }
    this.leave = Math.min(this.leave, (r - d) / v)
    return this.enter <= this.leave
  }

  private cast(c: Bay, part: number): void {
    const { member: a, section: b, axis, start, plane, sample, offset } = this
    madd(sub(a.center, b.center, start), this.relative, -STEP, start)
    this.enter = 0
    this.leave = this.time
    this.depth = Infinity
    for (let i = 0; i < 3; i++) {
      if (!this.clip(b.axes[i]) || !this.clip(a.axes[i])) return
    }
    for (const u of a.axes) for (const v of b.axes) {
      cross(u, v, axis)
      const norm = dot(axis, axis)
      if (norm > 1e-16 && !this.clip(scale(axis, 1 / Math.sqrt(norm), axis))) return
    }
    copy(a.center, offset)
    madd(a.center, this.relative, this.enter - STEP, a.center)
    madd(a.center, plane, this.depth, a.center)
    set(sample, 0, 0, 0)
    const count = a.collect(b, sample) + b.collect(a, sample)
    copy(offset, a.center)
    if (!count) return
    scale(sample, 1 / count, sample)
    const speed = dot(this.hull.car.velocity, plane) - dot(this.body.velocityAt(sample, offset), plane)
    if (speed < 1e-6 || (this.enter === this.time && speed <= this.closing)) return
    this.time = this.enter
    this.closing = speed
    this.penetration = this.depth - dot(this.relative, plane) * (STEP - this.enter)
    this.bay = c
    this.part = part
    copy(sample, this.at)
    copy(plane, this.normal)
  }

  // Price the wagon's possible free roll and pitch before paying for
  // concrete fracture. A surviving flange takes that reaction into grade.
  inverseMass(): number {
    const { car } = this.hull
    const h = car.half
    const arm = sub(this.at, car.position, this.offset)
    const torque = cross(arm, this.normal, arm)
    return (1 + 3 * (
      dot(torque, car.axes[0]) ** 2 / (h.y ** 2 + h.z ** 2) +
      dot(torque, car.axes[1]) ** 2 / (h.x ** 2 + h.z ** 2) +
      dot(torque, car.axes[2]) ** 2 / (h.x ** 2 + h.y ** 2)
    )) / car.mass
  }
}

// Two parts of the reaction at the freshly crushed seam: distributed
// compression through the remaining diaphragm, then a local eccentric
// impulse. The latter changes spin, the former cannot. Both oppose closure;
// there is no random kick and no loss of the inherited tangential motion.
export function foldLeaf(body: Compound, point: V3, normal: V3, scratch: V3): number {
  const closing = -dot(body.velocityAt(point, scratch), normal)
  if (closing <= 0) return 0
  const speed = -dot(body.velocity, normal)
  // A glancing hit at the end of a long course loads fewer posts through
  // its centre. More of the stopping reaction then folds the leading end.
  const effective = contactMass(body, point, normal)
  const axial = Math.min(closing * (0.34 + 0.44 * (effective / body.mass)), Math.max(0, speed), 27)
  body.impulse(body.position, scale(normal, body.mass * axial, scratch))
  body.impulse(point, scale(normal, effective * (closing - axial), scratch))
  // Lost kinetic energy (kJ), including work done changing angular velocity.
  return 0.5 * (body.mass * axial * (2 * speed - axial) + effective * (closing - axial) ** 2)
}

class Contact {
  x = 0
  y = 0
  z = 0
  depth = 0
  member!: Bay
  target: Compound | undefined
}

class Reaction {
  rider!: Compound
  target!: Compound
  share = 0
  x = 0
  y = 0
  z = 0
}

class Seat {
  force = 0
  x = 0
  z = 0
  constructor(readonly root: Compound) {}
}

// Reused for all compounds. Keep witnesses until the deepest contact has
// been found: after lifting, a lower floor may no longer carry any weight.
export class Footprint {
  private readonly records: Contact[] = []
  private readonly reactions: Reaction[] = []
  private readonly seats = new Map<Bay, Seat>()
  private reactionCount = 0
  private readonly point = v3()
  private readonly velocity = v3()
  private tick = 0
  private pending = 0
  private count = 0
  private deepest = -Infinity
  private depth = -Infinity
  private readonly best = v3()
  target: Compound | undefined

  reset(tick: number): void {
    this.tick = tick
    this.count = 0
    this.deepest = -Infinity
  }

  // Fuse rotate() and translation into one write of the world witness.
  // Preserve the quaternion sum order: even a miss sets the sweep point.
  private project(q: Quat, origin: V3, x: number, y: number, z: number): V3 {
    const tx = 2 * (q.y * z - q.z * y)
    const ty = 2 * (q.z * x - q.x * z)
    const tz = 2 * (q.x * y - q.y * x)
    return set(
      this.point,
      x + q.w * tx + q.y * tz - q.z * ty + origin.x,
      y + q.w * ty + q.z * tx - q.x * tz + origin.y,
      z + q.w * tz + q.x * ty - q.y * tx + origin.z,
    )
  }

  private probe(body: Compound, c: Bay, p: V3, terrain: Terrain, supports: Compound[]): void {
    let surface = terrain.height(p.x, p.z)
    let target: Compound | undefined
    if (supports.length) {
      // A stack can overlap the footprint of a whole tower but catch only
      // one return. Compute the swept interval only at plausible bearings.
      let ceiling: number | undefined
      for (const other of supports) {
        if (
          other.top < p.y - 0.08 ||
          other.top <= surface ||
          p.x < other.left ||
          p.x > other.right ||
          p.z < other.front ||
          p.z > other.back
        )
          continue
        if (ceiling === undefined) {
          const v = body.velocityAt(p, this.velocity)
          const run = body.fold ? 2 * Math.hypot(v.x, v.z) : 0
          ceiling = p.y + Math.max(0, (run - v.y) * STEP) + 0.06
        }
        // The previous step may have ended inside the receiving deck.
        // Keep the sweep through its thickness, never through a storey.
        const loaded = other.fixed && c.impact === this.tick && c.impactTarget === other.id
        const top = loaded ? ceiling + DECK - 0.06 : ceiling
        if (other.bottom > top) continue
        const y = other.supportHeight(p.x, p.z, top, p.y - 0.08)
        if (y > surface) {
          surface = y
          target = other
        }
      }
    }
    const depth = surface - p.y
    if (depth > this.depth || this.depth === -Infinity) {
      this.depth = depth
      this.target = target
      // Keep penetration for the solver, but transfer a strike at the
      // surface crossed this step, not inside the storey underneath it.
      set(this.best, p.x, target && depth > 0 ? surface : p.y, p.z)
    }
    if (depth >= -0.08) this.record(c, target, p, surface, depth)
  }

  private record(c: Bay, target: Compound | undefined, p: V3, surface: number, depth: number): void {
    const record = (this.records[this.pending] ??= new Contact())
    this.pending++
    record.member = c
    record.target = target
    record.x = p.x
    record.y = surface
    record.z = p.z
    record.depth = depth
  }

  // The post has a known seat under its foot. A ray from inside its own
  // accumulated crush overlap can otherwise miss the now resting plate.
  seated(c: Bay, target: Compound, p: V3, depth: number): void {
    this.pending = this.count
    this.depth = depth
    this.record(c, target, p, p.y, depth)
    this.accept()
  }

  // Only a compact falling section needs its full support polygon. Include
  // the centre so a raised patch can catch a plate between the corners.
  sample(
    body: Compound,
    c: Bay,
    terrain: Terrain,
    supports: Compound[],
    vertical: V3,
    r: number,
    y: number,
    out: V3,
  ): number {
    this.pending = this.count
    this.depth = -Infinity
    // All witnesses share a local height. Select its course once, using
    // the same upper-surface convention as Compound.world at a joint.
    const frame = body.courses?.[Math.ceil(y / STOREY - 1e-9) - 1] ?? body
    const q = frame.rotation,
      origin = frame.origin
    if (body.fold) {
      // The high edge is already constrained; the moving edge sweeps
      // the course below. Keep its probes inside the material boundary.
      const dx = Math.sign(Math.abs(vertical.x) > 1e-6 ? vertical.x : 0)
      const dz = Math.sign(Math.abs(vertical.z) > 1e-6 ? vertical.z : 0)
      for (let i = 0; i < 3; i++) {
        const along = (i === 0 ? 0 : i === 1 ? 1 : -1) * (r - 0.01)
        const p = this.project(q, origin, c.x + dx * r - dz * along, y, c.z + dz * r + dx * along)
        this.probe(body, c, p, terrain, supports)
      }
    } else if (body.members.length <= LEAF_SIZE) {
      for (let i = 0; i < 5; i++) {
        const dx = !i ? 0 : i & 1 ? -r : r
        const dz = !i ? 0 : i < 3 ? -r : r
        const p = this.project(q, origin, c.x + dx, y, c.z + dz)
        this.probe(body, c, p, terrain, supports)
      }
    } else {
      const dx = Math.abs(vertical.x) < 1e-5 ? 0 : Math.sign(vertical.x) * r
      const dz = Math.abs(vertical.z) < 1e-5 ? 0 : Math.sign(vertical.z) * r
      const p = this.project(q, origin, c.x + dx, y, c.z + dz)
      // A centre reading on a level plate may be a narrow post, not a
      // bearing extending to the unprobed corners of the entire slab.
      this.probe(body, c, p, terrain, supports)
    }
    set(out, this.best.x, this.best.y, this.best.z)
    return this.depth
  }

  // A deck meeting broad backing can tear out at the collars instead of
  // punching through its middle. Only recruit neighbours whose undersides
  // are also within a plate thickness of grade. No suspended wings, gaps,
  // surviving legs or torn ties can carry the bearing patch farther.
  landingStrip(body: Compound, tooth: Bay, terrain: Terrain, strip: Bay[], down: V3): boolean {
    if (tooth.column || body.hinged || body.members.length <= LEAF_SIZE) return false
    strip.length = 0
    if (!this.backed(body, tooth, terrain, down)) return false
    strip.push(tooth)
    for (let i = 0; i < strip.length; i++) {
      for (const n of strip[i].sides) {
        if (
          n.owner !== body.id ||
          n.column ||
          !n.slab ||
          strip.includes(n) ||
          !this.backed(body, n, terrain, down)
        )
          continue
        strip.push(n)
        if (strip.length === LEAF_SIZE) return true
      }
    }
    return strip.length >= 2
  }

  private backed(body: Compound, c: Bay, terrain: Terrain, down: V3): boolean {
    const p = body.world(set(this.point, c.x, c.y - DECK, c.z), this.point)
    if (p.y - terrain.height(p.x, p.z) <= DECK) return true
    // On a listing trestle the low end of the cross girder can already
    // bear while its centre is still in air. Use the actual flange, not
    // the empty corner of the grating, to extend the loaded strip.
    if (!c.lattice || down.y >= 0) return false
    const alongX = Math.abs(down.x) > Math.abs(down.z)
    const dx = alongX ? Math.sign(down.x) * (BAY / 2) : 0
    const dz = alongX ? 0 : Math.sign(down.z) * (BAY / 2)
    body.world(set(p, c.x + dx, c.y - DECK, c.z + dz), p)
    return p.y - terrain.height(p.x, p.z) <= DECK
  }

  // Discard the pending witnesses of a pulverised member or a side strike.
  accept(): void {
    this.count = this.pending
    this.deepest = Math.max(this.deepest, this.depth)
  }

  // A support point is a reaction, not an impact. Keep only the final
  // seated witnesses, sharing the rider's weight across the contact area
  // including any points on terrain. The records are reused on each pass.
  capture(body: Compound): void {
    let share = 1
    if (body.fold) {
      const p = body.pivot,
        a = body.axis
      const r = (this.reactions[this.reactionCount++] ??= new Reaction())
      r.rider = body
      r.target = body.fold.root
      // Just inside the bearing, not on the unowned half-open boundary.
      r.x = p.x + a.z * 0.01
      r.y = p.y + DECK
      r.z = p.z - a.x * 0.01
      const toe = this.best
      share = Math.min(1, body.lever(body.position.x, body.position.z) / body.lever(toe.x, toe.z))
      r.share = 1 - share
    }
    let count = 0
    const start = this.reactionCount
    for (let i = 0; i < this.count; i++) {
      const c = this.records[i]
      if (c.depth < this.deepest - 0.075 || c.member.owner !== body.id) continue
      count++
      if (!c.target) continue
      const r = (this.reactions[this.reactionCount++] ??= new Reaction())
      r.rider = body
      r.target = c.target
      r.x = c.x
      r.y = c.y
      r.z = c.z
    }
    for (let i = start; i < this.reactionCount; i++) this.reactions[i].share = share / count
  }

  // Apply weight only to the specific surface that caught the witness.
  // Do not substitute the next storey if the deck has since been cut out.
  bear(target: Compound, x: number, y: number, z: number, tonnes: number): boolean {
    if (!target.fixed) {
      if (!target.asleep) return false
      target.surcharge += tonnes
      return true
    }
    const p = target.local(set(this.point, x, y, z), this.point)
    const c = target.bearingAt(p)
    if (!c) return false
    let seat = this.seats.get(c)
    if (!seat) this.seats.set(c, (seat = new Seat(target)))
    const force = tonnes * GRAVITY
    seat.force += force
    seat.x += force * (p.x - c.x)
    seat.z += force * (p.z - c.z)
    return true
  }

  // Contacts were resolved ground-up. Push stack reactions back down that
  // ordering, then invalidate only diaphragms whose load actually changed.
  transfer(): void {
    for (let i = this.reactionCount - 1; i >= 0; i--) {
      const r = this.reactions[i]
      this.bear(r.target, r.x, r.y, r.z, (r.rider.mass + r.rider.surcharge) * r.share)
    }
    this.reactionCount = 0
    for (const [c, next] of this.seats) {
      const seat = (c.seat ??= { force: 0, x: 0, z: 0 })
      if (next.force !== seat.force || next.x !== seat.x || next.z !== seat.z) {
        seat.force = next.force
        seat.x = next.x
        seat.z = next.z
        if (c.owner === next.root.id) next.root.grid.pending = true
      }
      if (!next.force) this.seats.delete(c)
      else next.force = next.x = next.z = 0
    }
  }
  // The angular span of contacts around the centre tests the actual hull,
  // including a diagonal line. If outside, rotate about its nearest edge
  // rather than locking the island or levelling it on an imaginary plane.
  resolve(body: Compound): Bay | undefined {
    if (this.deepest < -0.002 || body.hinged) {
      body.still = 0
      body.asleep = false
      return
    }
    if (body.fold) {
      for (let i = 0; i < this.count; i++) {
        const r = this.records[i]
        if (r.depth !== this.deepest || r.member.owner !== body.id) continue
        // Two real bearings close the only remaining angular freedom.
        // Renew both each tick, including after a stationary pile is cut.
        if ((body.asleep && r.depth < 0.002) || body.settleFold(r.x, r.y, r.z, r.depth, r.target)) {
          body.asleep = true
          set(this.best, r.x, r.y, r.z)
          return
        }
        break
      }
    }
    const x = body.position.x,
      z = body.position.z
    let supports = 0,
      capacity = 0,
      min = 0,
      max = 0,
      firstX = 0,
      firstZ = 0,
      ax = 0,
      ay = 0,
      az = 0,
      bx = 0,
      by = 0,
      bz = 0,
      centred = false
    let last: Bay | undefined, toe: Bay | undefined
    for (let i = 0; i < this.count; i++) {
      const record = this.records[i]
      if (record.depth < this.deepest - 0.075 || record.member.owner !== body.id) continue
      if (record.depth === this.deepest) toe = record.member
      const dx = record.x - x,
        dz = record.z - z
      if (dx * dx + dz * dz <= 0.075 ** 2) centred = true
      if (!supports) {
        firstX = ax = bx = dx
        ay = by = record.y
        firstZ = az = bz = dz
      } else if (!centred) {
        const a = Math.atan2(firstX * dz - firstZ * dx, firstX * dx + firstZ * dz)
        if (a < min) {
          min = a
          ax = dx
          ay = record.y
          az = dz
        }
        if (a > max) {
          max = a
          bx = dx
          by = record.y
          bz = dz
        }
        centred = max - min >= Math.PI - 1e-6
      }
      if (last !== record.member) {
        const leg = record.member
        // Carry a crushed shoe's actual remaining force through the
        // handoff to rest. A fixed tonnes-per-tile rule can otherwise
        // delete it while the neighbouring shoes are still doing work.
        capacity +=
          leg.column && leg.bow && leg.parted
            ? leg.crushForce * (1 - 0.6 * (leg.shortening / leg.stroke))
            : 160 * GRAVITY
        supports++
        last = leg
      }
    }
    if (!toe) {
      body.still = 0
      body.asleep = false
      return
    }
    // A plumb strip has no lateral brace across its narrow dimension.
    // Several shoes in one line add axial capacity but cannot cure sway.
    // Use actual storeys, not the number of bays along that line.
    const shaft =
      centred &&
      toe.column &&
      (body.max.x - body.min.x === BAY || body.max.z - body.min.z === BAY) &&
      body.position.y > ay + STOREY &&
      swayDemand((body.max.y - body.min.y) / STOREY, toe.width) > 1
    if (shaft || (body.mass + body.surcharge) * GRAVITY > capacity) {
      // Only the loaded toe punches through. A lightly dropped diaphragm
      // on a broad base must not be consumed by an average tower pressure.
      body.still = 0
      body.asleep = false
      return toe
    }
    body.lift(Math.max(0, this.deepest))
    if (!centred) {
      const u = bx - ax,
        v = bz - az
      const t = clamp(-(ax * u + az * v) / (u * u + v * v || 1), 0, 1)
      const dx = ax + u * t,
        dz = az + v * t
      if (dx * dx + dz * dz > 0.075 ** 2) {
        body.still = 0
        body.asleep = false
        const p = set(this.point, x + dx, ay + (by - ay) * t, z + dz)
        const closing = -body.velocityAt(p, this.velocity).y
        if (closing > 0) body.press(p, closing, Infinity)
        return
      }
    }
    if (body.asleep && this.deepest < 0.02) return
    body.asleep = false
    body.velocity.y = Math.max(0, body.velocity.y)
    scale(body.velocity, 0.87, body.velocity)
    scale(body.spin, 0.84, body.spin)
    if (length(body.velocity) + length(body.spin) * body.radius >= 0.08) body.still = 0
    else if (++body.still >= 36) {
      body.asleep = true
      set(body.velocity, 0, 0, 0)
      set(body.spin, 0, 0, 0)
    }
  }
}
