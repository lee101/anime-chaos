import { crossings as freightCrossings, railX } from '../city/freight-line'
import { damageWeight, rayBox, raySphere, recordHit, segmentT } from '../core/damage'
import {
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  hash32,
  lengthSq,
  lerp3,
  madd,
  normalize,
  normalizeQuat,
  quat,
  quatMul,
  rng,
  rotate,
  scale,
  set,
  sub,
  TAU,
  v3,
  yawQuat,
} from '../core/math'
import type { V3 } from '../core/math'
import type { OperatorState } from '../core/reportage'
import { Bone as B } from '../core/rig'
import { FEED_SIDE, FEED_STEP, ParticleKind } from '../core/scene'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { sampleSpout, type Spout } from '../core/squall'
import { GRAVITY, PLAYER_ID, RayHit, STEP, STOREY, wetSample } from '../core/world'
import type {
  BodyView,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  Hydraulics,
  Ray,
  RaySource,
  World,
} from '../core/world'
import { RHO } from './basin'
import { interceptedImpulse, VEHICLE_KICK } from './blast'
import { Cars, paints, specs, Vehicle } from './cars'
import type { CarPose } from './cars'
import { Compound } from './compound'
import { CraterField } from './crater'
import type { Volume } from './hulls'
import type { Pilot } from './pilot'

interface Road {
  a: V3
  b: V3
  width: number
}

// A preview cursor follows the same bends and return arcs as the driver
// without modifying its segment hint, steering basis or speed limit.
interface Course {
  part: number
  rate: number
  corner: number
  readonly forward: V3
}

interface Crossing {
  at: number
  half: number
  phase: number
  across: Street
  station: number
  // A vehicle entering on amber keeps the opposing approach closed until
  // its rear bumper clears, even when it slows in the middle of the junction.
  signal: { owner: Street; until: number; feed: number }
}

class Segment {
  readonly dx: number
  readonly dz: number
  readonly yaw: number
  readonly length: number
  start = 0
  cut = 0
  bend = 0
  radius = 0
  end = 0

  constructor(
    readonly a: V3,
    readonly b: V3,
    readonly width: number,
  ) {
    const x = b.x - a.x,
      z = b.z - a.z
    this.length = Math.hypot(x, z)
    this.dx = x / this.length
    this.dz = z / this.length
    this.yaw = Math.atan2(this.dx, -this.dz)
  }

  project(d: number, lateral: number, p: V3): void {
    p.x = this.a.x + this.dx * (d - this.start) - this.dz * lateral
    p.z = this.a.z + this.dz * (d - this.start) + this.dx * lateral
  }
}

// Join consecutive survey lines once, not at every driver's next decision.
// Fillet each vertex with a tangent arc. Its signed radius offsets both
// carriageways continuously, including at a reversed input segment.
class Street {
  readonly crossings: Crossing[] = []
  readonly lanes: Lane[] = []
  readonly noParking: { at: number; half: number }[] = []
  readonly width: number
  readonly length: number
  readonly ring: boolean
  readonly joinError: number
  readonly tightest: number
  start: number
  end: number

  constructor(readonly parts: Segment[]) {
    const first = parts[0],
      last = parts[parts.length - 1]
    this.ring = distanceSq(first.a, last.b) < 0.01 && first.dx * last.dx + first.dz * last.dz > 0.5
    if (this.ring) {
      // Put the seam on a straight so the corner at the old join gets a fillet too.
      const m = lerp3(first.a, first.b, 0.5)
      parts[0] = new Segment(m, first.b, first.width)
      parts.push(new Segment(first.a, m, first.width))
    }
    let distance = 0,
      cut = 0,
      width = Infinity,
      joinError = 0,
      tightest = Infinity
    for (let i = 0; i < parts.length; i++) {
      const r = parts[i],
        next = parts[i + 1]
      width = Math.min(width, r.width)
      r.start = distance - cut
      cut = 0
      if (next) {
        const det = r.dx * next.dz - r.dz * next.dx
        if (Math.abs(det) > 0.0001) {
          const angle = Math.atan2(det, r.dx * next.dx + r.dz * next.dz)
          const tangent = Math.tan(angle * 0.5)
          cut = Math.min(0.44 * Math.min(r.length, next.length), 32 * Math.abs(tangent))
          r.radius = cut / tangent
          r.cut = cut
          r.bend = angle * r.radius
          tightest = Math.min(tightest, Math.abs(r.radius))
        }
        joinError += Math.sqrt(distanceSq(r.b, next.a))
      }
      r.end = distance = r.start + r.length - cut + r.bend
    }
    this.length = distance
    this.joinError = joinError
    this.tightest = tightest
    this.width = width
    this.start = this.ring ? 0 : width * 0.5 + 1
    this.end = distance - this.start
  }

  // Finish a dead-end arm before a cross street. A through street needn't
  // give a red phase to a side road whose traffic turns short of its kerb.
  through(at: number, half: number): boolean {
    if (this.ring) return true
    const turn = this.width * 0.5 + 2
    if (at - half < turn + 4) {
      this.start = Math.max(this.start, at + half + turn)
      return false
    }
    if (at + half > this.length - turn - 4) {
      this.end = Math.min(this.end, at - half - turn)
      return false
    }
    return true
  }

  sample(d: number, lateral: number, p: V3, car: Course): number {
    // A connecting turn can hand a cursor to a shorter survey.
    let i = Math.min(car.part, this.parts.length - 1)
    while (i > 0 && this.parts[i - 1].end >= d) i--
    while (i + 1 < this.parts.length && this.parts[i].end < d) i++
    car.part = i
    const r = this.parts[i]
    const arc = d - (r.end - r.bend)
    if (arc > 0 && r.bend) {
      const yaw = r.yaw + arc / r.radius
      const radius = r.radius - lateral
      // s measures the survey line. Convert metres at the tyres to metres
      // there, so the outside carriageway doesn't surge through the bend.
      car.rate = r.radius / radius
      car.corner = Math.sqrt(4.8 * Math.abs(radius))
      set(car.forward, Math.sin(yaw), 0, -Math.cos(yaw))
      p.x = r.b.x - r.dx * r.cut - r.dz * r.radius + car.forward.z * radius
      p.z = r.b.z - r.dz * r.cut + r.dx * r.radius - car.forward.x * radius
      return yaw
    }
    car.rate = 1
    car.corner = Infinity
    set(car.forward, r.dx, 0, r.dz)
    r.project(d, lateral, p)
    return r.yaw
  }
}

function routes(roads: readonly Road[], decks: Segment[], terrain: World['terrain']): Street[] {
  const pending: Segment[] = [],
    streets: Street[] = []
  for (const { a, b, width } of roads) {
    if (a.x === b.x && a.z === b.z) continue
    const r = new Segment(a, b, width)
    pending.push(r)
    if (a.y > 0 || b.y > 0) decks.push(r)
  }
  // Only the lab has a raised, non-structural causeway. Keep its flat
  // landing beyond the ramp, but never infer support from a wet midpoint.
  if (decks.length) {
    for (const r of pending) {
      if (r.a.y || r.b.y) continue
      const x = (r.a.x + r.b.x) * 0.5,
        z = (r.a.z + r.b.z) * 0.5
      if (terrain.water(x, z) <= terrain.height(x, z)) continue
      if (
        decks.some(
          (d) =>
            (d.a.y || d.b.y) &&
            d.width === r.width &&
            Math.abs(r.dx * d.dz - r.dz * d.dx) < 0.001 &&
            (distanceSq(r.a, d.b) < 0.01 || distanceSq(r.b, d.a) < 0.01),
        )
      )
        decks.push(r)
    }
  }
  while (pending.length) {
    const parts = [pending.shift()!]
    for (const back of [false, true]) {
      for (;;) {
        const end = back ? parts[0] : parts[parts.length - 1]
        const join = back ? end.a : end.b
        let best = -1,
          alignment = 0.5,
          reverse = false
        for (let i = 0; i < pending.length; i++) {
          const r = pending[i]
          const reversed = distanceSq(join, back ? r.a : r.b) < 0.01
          if (!reversed && distanceSq(join, back ? r.b : r.a) >= 0.01) continue
          const score = (r.dx * end.dx + r.dz * end.dz) * (reversed ? -1 : 1)
          // Allow for the inside lane plus tyre clearance. If the tangent
          // would fold back on itself these are separate turning pockets.
          const radius = Math.min(r.width, end.width) * 0.5 + 1
          const cut = Math.min(r.length, end.length) * 0.44
          if (score > alignment && cut * cut * (1 + score) >= radius * radius * (1 - score)) {
            alignment = score
            best = i
            reverse = reversed
          }
        }
        if (best < 0) break
        const r = pending.splice(best, 1)[0]
        const next = reverse ? new Segment(r.b, r.a, r.width) : r
        if (back) parts.unshift(next)
        else parts.push(next)
      }
    }
    streets.push(new Street(parts))
  }
  for (let i = 0; i < streets.length; i++) {
    const a = streets[i]
    for (let j = i + 1; j < streets.length; j++) {
      const b = streets[j]
      for (const m of a.parts)
        for (const n of b.parts) {
          const det = m.dx * n.dz - m.dz * n.dx
          if (Math.abs(det) < 0.1) continue
          const x = n.a.x - m.a.x,
            z = n.a.z - m.a.z
          const u = (x * n.dz - z * n.dx) / det,
            v = (x * m.dz - z * m.dx) / det
          if (u < -0.1 || v < -0.1 || u > m.length + 0.1 || v > n.length + 0.1) continue
          const at = u + m.start,
            bt = v + n.start
          const cosine = Math.abs(m.dx * n.dx + m.dz * n.dz)
          const ah = (n.width + m.width * cosine) / (2 * Math.abs(det))
          const bh = (m.width + n.width * cosine) / (2 * Math.abs(det))
          a.noParking.push({ at, half: ah })
          b.noParking.push({ at: bt, half: bh })
          const aThrough = a.through(at, ah),
            bThrough = b.through(bt, bh)
          if (
            !aThrough ||
            !bThrough ||
            a.crossings.some(
              (c) => Math.abs(c.at - at) < 2 && b.crossings.some((d) => d.signal === c.signal),
            )
          )
            continue
          const phase = hash32(i * 637 + j) % 1080
          // Both approaches read the same cabinet, not the driver's current block.
          const ix = Math.floor((m.a.x + m.dx * u) / FEED_STEP + FEED_SIDE / 2)
          const iz = Math.floor((m.a.z + m.dz * u) / FEED_STEP + FEED_SIDE / 2)
          const feed =
            ix >= 0 && ix < FEED_SIDE && iz >= 0 && iz < FEED_SIDE ? ix + iz * FEED_SIDE : -1
          const signal = { owner: a, until: -1, feed }
          a.crossings.push({ at, half: ah, phase, signal, across: b, station: bt })
          b.crossings.push({ at: bt, half: bh, phase: phase + 540, signal, across: a, station: at })
        }
    }
  }
  return streets
}

// The road gates span the carriageway at fixed X, even where the track
// curves through the apron. Stations below increase in *driving* order.
const GATE = 6.8
const STOP_BAR = 9.7
interface RailGate {
  index: number
  entry: number
  exit: number
  skew: number
  setback: number
}

// A lane includes its return carriageway. Tangent half turns keep the same
// vehicle in view and preserve queue order across the ends of the district.
class Lane {
  readonly gates: RailGate[] = []
  readonly run: number
  readonly half: number
  readonly maxRate: number
  readonly stretch: number
  constructor(
    readonly road: Street,
    readonly offset: number,
  ) {
    this.run = road.end - road.start
    this.half = this.run + (road.ring ? 0 : Math.PI * offset)
    const curve = offset / road.tightest
    this.maxRate = 1 / Math.max(0, 1 - curve)
    this.stretch = 1 + curve
  }

  // Intersect the actual offset carriageways, including their fillets.
  // A centreline extrapolation from a distant driver can miss a bend or
  // put the queue on an unrelated street. Only one survey at load time.
  survey(
    crossings: readonly { x?: number; z: number; half: number }[],
    p: V3,
    cursor: Course,
  ): void {
    for (let index = 0; index < crossings.length; index++) {
      const cross = crossings[index]
      const x = cross.x ?? railX(cross.z)
      for (let dir = 0; dir < 2; dir++) {
        const start = dir * this.half
        const end = start + this.run
        this.sample(start, p, cursor)
        let side = 0,
          entry = 0,
          skew = 0,
          through = false
        for (let s = start; s < end; s += 2) {
          const a = p.x - x,
            z = p.z
          const step = Math.min(2, end - s)
          this.sample(s + step, p, cursor)
          const b = p.x - x
          if (a === b) continue
          const sign = b > a ? 1 : -1
          if (sign * a <= -GATE && sign * b > -GATE) {
            side = sign
            entry = s + (step * (-side * GATE - a)) / (b - a)
            skew = Math.abs((p.z - z) / (b - a))
            through = false
          }
          if (side !== sign) continue
          if (side * a <= 0 && side * b > 0) {
            const part = this.road.parts[cursor.part]
            const at = z - (a * (p.z - z)) / (b - a)
            through = !part.a.y && !part.b.y && Math.abs(at - cross.z) <= cross.half
          }
          if (through && side * b >= GATE) {
            const exit = s + (step * (side * GATE - a)) / (b - a)
            const setback = (STOP_BAR - GATE) * Math.sqrt(1 + skew * skew)
            this.gates.push({ index, entry, exit, skew, setback })
            side = 0
          }
        }
      }
    }
  }

  // Include the short return just before a crossing, but not the
  // opposite carriageway of a closed ring.
  ahead(g: RailGate, s: number): number {
    if (this.road.ring && (s < this.half) !== (g.entry < this.half)) return Infinity
    let d = g.entry - s
    if (s > g.exit + REACH) d += this.road.ring ? this.half : 2 * this.half
    return d
  }

  crossing(s: number, range: number): RailGate | null {
    let next = null
    for (const g of this.gates) {
      const d = this.ahead(g, s)
      if (d > range) continue
      next = g
      range = d
    }
    return next
  }

  sample(s: number, p: V3, car: Course): number {
    const r = this.road,
      sign = s < this.half ? 1 : -1
    if (sign < 0) s -= this.half
    let lateral = sign * this.offset,
      angle = 0
    if (s > this.run) {
      angle = (s - this.run) / this.offset
      lateral *= Math.cos(angle)
      s = this.run + Math.sin(angle) * this.offset
    }
    const d = sign > 0 ? r.start + s : r.end - s
    const yaw = r.sample(d, lateral, p, car) - angle + (sign < 0 ? Math.PI : 0)
    if (angle) set(car.forward, Math.sin(yaw), 0, -Math.cos(yaw))
    else if (sign < 0) scale(car.forward, -1, car.forward)
    return yaw
  }
}

// One component of a symmetric quintic corner. Both end tangents have
// zero curvature. The tyre path bows *away* from the kerb by up to 6.1%
// of the tangent setback; its peak curvature is 1.23 / setback.
function bend(t: number): number {
  return t * t * t * (3.6 + t * (1.2 * t - 3.8))
}

function tangent(t: number): number {
  return t * t * (10.8 + t * (6 * t - 15.2))
}

function bendRate(t: number): number {
  return t * (21.6 + t * (24 * t - 45.6))
}

// A surveyed connector, either a junction turn or a same-direction merge.
// Convert tyre travel to parameter distance just as for the survey bends.
class Turn {
  lane: Lane | null = null
  start = 0
  end = 0
  exit = 0
  radius = 0
  shift = 0
  readonly axis = v3()
  readonly origin = v3()

  speed(s: number, grip: number): number {
    if (this.shift)
      return (this.end - this.start) * Math.sqrt((3.5 * grip) / (5.78 * Math.abs(this.shift)))
    const through = 3.15 * Math.abs(this.radius)
    // Slow along the approach, not in one pedal movement on deciding.
    const room = Math.max(0, this.start - s - 0.5 * Math.sqrt(through))
    return Math.sqrt((through + 6 * room) * grip)
  }

  curvature(s: number): number {
    const t = (s - this.start) / (this.end - this.start)
    if (this.shift) {
      const length = this.end - this.start
      const slope = (30 * this.shift * t * t * (1 - t) ** 2) / length
      const rate = (60 * this.shift * t * (1 - t) * (1 - 2 * t)) / (length * length)
      return rate / (1 + slope * slope) ** 1.5
    }
    const x = tangent(t),
      z = tangent(1 - t)
    return (bendRate(t) * z + bendRate(1 - t) * x) / (this.radius * (x * x + z * z) ** 1.5)
  }

  sample(s: number, p: V3, cursor: Course): number {
    if (s >= this.end) return this.lane!.sample(this.exit + s - this.end, p, cursor)
    const t = (s - this.start) / (this.end - this.start)
    const f = this.axis
    let x: number, z: number
    if (this.shift) {
      const offset = this.shift * t * t * t * (10 + t * (6 * t - 15))
      p.x = this.origin.x + (s - this.start) * f.x - offset * f.z
      p.z = this.origin.z + (s - this.start) * f.z + offset * f.x
      x = (30 * this.shift * t * t * (1 - t) ** 2) / (this.end - this.start)
      z = 1
      cursor.corner = Infinity
    } else {
      const side = this.radius * (1 - bend(t))
      const along = Math.abs(this.radius) * (1 - bend(1 - t))
      p.x = this.origin.x + f.z * side + f.x * along
      p.z = this.origin.z - f.x * side + f.z * along
      x = Math.sign(this.radius) * tangent(t)
      z = tangent(1 - t)
      cursor.corner = Math.sqrt(3.15 * Math.abs(this.radius))
    }
    const inv = 1 / Math.sqrt(x * x + z * z)
    cursor.rate = (this.shift ? 1 : 1.6) * inv
    const d = set(cursor.forward, (f.x * z - f.z * x) * inv, 0, (f.z * z + f.x * x) * inv)
    return Math.atan2(d.x, -d.z)
  }
}

// Short-lived observations, not a second damage field. A fresh thermal
// pulse renews an engine fire; cold wrecks are ordinary physical obstacles.
interface Incident extends V3 {
  radius: number
  until: number
}

enum Mode {
  Driving,
  Parked,
  Loose,
  Resting,
}

const X = v3(1),
  Y = v3(0, 1),
  Z = v3(0, 0, 1)
const SIDE = 32
const BUCKETS = SIDE * SIDE
const REACH = Math.max(
  ...specs.map((s) => Math.hypot(s.width / 2 + 0.18, s.length / 2, s.height / 2)),
)
// The nine-cell driver neighbourhood must include two end-to-end
// tankers and their braking headway, even across a cell boundary.
const HEADWAY = 24
// The last open junction may be a block upstream of the first brake lights.
const SIGHTLINE = 82
// Direct damage and nearby collapse alarms persist longer than a sighting.
const SIGHT_ALARM = 118
const GRID = Math.ceil(HEADWAY + 2 * REACH)
// Each endpoint can travel this far from the broad-phase snapshot.
const SKIN = 4

function bucket(x: number, z: number): number {
  return (x & (SIDE - 1)) * SIDE + (z & (SIDE - 1))
}

function flatPosts(field: CraterField, x0: number, z0: number, x1: number, z1: number): boolean {
  const g = field.grid
  if (x0 < 0 || z0 < 0 || x1 >= g.cols || z1 >= g.rows) return false
  const h = g.heights
  for (let z = z0; z <= z1; z++) {
    const end = z * g.cols + x1
    let i = z * g.cols + x0
    for (; i + 3 <= end; i += 4) if (h[i] || h[i + 1] || h[i + 2] || h[i + 3]) return false
    for (; i <= end; i++) if (h[i]) return false
  }
  return true
}

// A bend or return arc can't reuse a straight sightline. Certify individual
// footprints there instead, padding every tile for all axles at any yaw.
// This is a terrain proof only, never a clearance or a driving decision.
const TILE = 8
class FlatTiles {
  private readonly cols: number
  private readonly rows: number
  private readonly pad: number
  private readonly revisions: Float64Array
  private readonly level: Uint8Array
  private readonly lo = v3()
  private readonly hi = v3()

  constructor(private readonly field: CraterField) {
    const g = field.grid
    this.cols = Math.ceil(g.cols / TILE)
    this.rows = Math.ceil(g.rows / TILE)
    this.pad = Math.ceil(REACH / g.step) + 1
    this.revisions = new Float64Array(this.cols * this.rows).fill(-1)
    this.level = new Uint8Array(this.revisions.length)
  }

  covers(x: number, z: number): boolean {
    const field = this.field,
      g = field.grid
    const col = Math.floor((x - g.x) / (g.step * TILE)),
      row = Math.floor((z - g.z) / (g.step * TILE))
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return false
    const i = row * this.cols + col
    const since = this.revisions[i]
    if (since !== field.bedRevision) {
      const x0 = col * TILE - this.pad,
        z0 = row * TILE - this.pad,
        x1 = (col + 1) * TILE + this.pad,
        z1 = (row + 1) * TILE + this.pad
      const lo = set(this.lo, g.x + x0 * g.step, 0, g.z + z0 * g.step)
      const hi = set(this.hi, g.x + x1 * g.step, 0, g.z + z1 * g.step)
      if (since < 0 || field.bedChanged(since, lo, hi))
        this.level[i] = flatPosts(field, x0, z0, x1, z1) ? 1 : 0
      this.revisions[i] = field.bedRevision
    }
    return this.level[i] !== 0
  }
}

class Car implements BodyView, CarPose {
  readonly kind = 'car'
  readonly position = v3()
  readonly velocity = v3()
  readonly rotation = quat()
  readonly axes = [v3(), v3(), v3()]
  readonly spin = v3()
  readonly forward = v3()
  readonly turn = new Turn()
  readonly caution: number
  readonly reaction: number
  entered: Crossing | null = null
  gate: Crossing | null = null
  railHold: RailGate | null = null
  invite: Car | null = null
  waiting: Crossing | null = null
  arrived = 0
  lastStop = -1
  part = 0
  private flatYaw = NaN
  rate = 1
  corner = Infinity
  readonly cause = { id: 0, instigator: 0 }
  readonly ignition = { id: 0, instigator: 0 }
  readonly mass: number
  readonly radius: number
  readonly hw: number
  readonly hl: number
  readonly tires: number
  readonly front: number
  readonly rear: number
  readonly durability: number
  readonly parked: boolean
  height: number
  mode: Mode
  speed: number
  pedal = 0
  brakedAt = -Infinity
  movedAt = -Infinity
  resumeAt = 0
  tail = Infinity
  following = Infinity
  boxed = false
  flatArc = 0
  arcRevision = -1
  sightAt = 0
  sightUntil = -1
  sightSpeed = Infinity
  walker = Infinity
  yieldAt = 0
  seenUntil = -1
  hornAt = 0
  dipper = 0
  lookAt = 0
  look = 0
  glance = 0
  limit = Infinity
  offset = 0
  steer = 0
  bypass = 0
  obstacle: Car | null = null
  blocked = Infinity
  barrier = 0
  rubble = false
  breach = false
  bedEdited = false
  nextLook = 0
  nextScan = 0
  danger = Infinity
  corridor = Infinity
  approachSpeed = Infinity
  reactAt = 0
  clearAt = 0
  facing = false
  reverse = 0
  retreat = 0
  mirror = 0
  backingRoom = 0
  queue = Infinity
  column = Infinity
  warning = Infinity
  relay = Infinity
  flash = 0
  clearRoad = 0
  cruising = false
  roadRevision = 0
  wheel = 0
  brake = false
  panic = 0
  skid = 0
  nextSkid = 0
  dive = 0
  pitchRate = 0
  dust = 0
  wear = 0
  stage = 0
  buckle = 0
  struckSide = 0
  heat = 0
  exposure = 0
  scorch = 0
  burn = 0
  fuse = 0
  spent = false
  wet = false
  axleDepth = 0
  bellyDepth = 0
  contactY = 0
  waterImpulse = 0
  grip = 1
  quiet = 0
  seated = true
  onSpan = false
  bed = 0
  buried = false
  contact = 0
  lastPartner = 0
  touching = false
  pinned = false
  shock = 0
  revision = 0
  next = -1
  cellX = 0
  cellZ = 0
  anchorX = 0
  anchorZ = 0
  readonly earlier: Car[] = []
  straightAhead = false

  constructor(
    readonly id: number,
    readonly type: Vehicle,
    readonly paint: number,
    public lane: Lane,
    public s: number,
    readonly cruise: number,
  ) {
    const model = specs[type]
    const driver = hash32(id)
    this.caution = (driver & 255) / 255
    this.reaction = 30 + ((driver >>> 16) % 46)
    this.hw = model.width * 0.5
    this.hl = model.length * 0.5
    this.height = model.height
    this.mass = model.mass
    this.tires = model.tire
    this.front = -model.axles[0]
    this.rear = model.axles[model.axles.length - 1]
    this.durability =
      type === Vehicle.Sedan ? 19 : type === Vehicle.Van ? 26 : type === Vehicle.Bus ? 40 : 48
    this.radius = Math.hypot(this.hw + 0.18, this.hl, this.height * 0.5)
    this.parked = !cruise
    this.mode = this.parked ? Mode.Parked : Mode.Driving
    this.speed = Math.min(cruise, 6.2)
    this.cause.instigator = id
    this.face(lane.sample(s, this.position, this))
    scale(this.axes[2], -this.speed, this.velocity)
  }

  outsideSkin(): boolean {
    const x = this.position.x - this.anchorX,
      z = this.position.z - this.anchorZ
    return x * x + z * z > SKIN * SKIN
  }

  get level(): boolean {
    return !Number.isNaN(this.flatYaw)
  }

  // Read only when a steering axle is resolved. Use the occupied lane's
  // signed radius, not the survey centreline or the next driver's preview.
  get curvature(): number {
    if (this.mode !== Mode.Driving) return 0
    const { lane, s, turn } = this
    if (turn.lane && s >= turn.start) return turn.curvature(s)
    const reverse = s >= lane.half
    if ((reverse ? s - lane.half : s) > lane.run) return -1 / lane.offset
    if (this.corner < Infinity) {
      const radius = lane.road.parts[this.part].radius
      return 1 / ((reverse ? -radius : radius) - lane.offset)
    }
    // The bypass controller aims along an offset heading. Only its
    // *change* relative to the body calls for lock, not the full offset.
    const target = clamp((this.bypass - this.offset) * 0.44, -0.36, 0.36)
    return (target - this.steer) / (this.rear + this.front)
  }

  // The same space under the shell admits a crest, tread or shallow sheet.
  get clearance(): number {
    return Math.min(0.15, this.height * 0.125)
  }

  // Translation still invalidates the retained body, even on a long straight.
  face(yaw: number): void {
    if (yaw === this.flatYaw) {
      this.revision++
      return
    }
    yawQuat(yaw, this.rotation)
    this.updateAxes()
    this.flatYaw = yaw
  }

  updateAxes(): void {
    this.flatYaw = NaN
    rotate(this.rotation, X, this.axes[0])
    rotate(this.rotation, Y, this.axes[1])
    rotate(this.rotation, Z, this.axes[2])
    this.revision++
  }

  // Include the low deck over the engine and boot when locating the
  // witness on a sedan. A neighbouring truck may have a much higher centre.
  project(point: V3, out: V3): V3 {
    const [x, y, z] = this.axes
    const d = sub(point, this.position, out)
    const arm = clamp(dot(d, z), -this.hl, this.hl)
    const top = this.type === Vehicle.Sedan && (arm < -1.15 || arm > 1.35) ? 0.105 : 0.5
    const side = clamp(dot(d, x), -this.hw, this.hw)
    const up = clamp(dot(d, y), -0.5 * this.height, top * this.height)
    madd(this.position, x, side, out)
    madd(out, y, up, out)
    return madd(out, z, arm, out)
  }

  extent(n: V3): number {
    return (
      Math.abs(dot(n, this.axes[0])) * this.hw +
      Math.abs(dot(n, this.axes[1])) * this.height * 0.5 +
      Math.abs(dot(n, this.axes[2])) * this.hl
    )
  }
}

// Observe the increase in pace, not the stick or the gait's private goal.
// Allow another second of push, then coast to the end of the lookahead.
// A collision, a throw or one noisy step must not extrapolate unboundedly.
const LOOKAHEAD = 2.1
class Stride {
  private previous = -1
  private push = 0
  readonly velocity = v3()

  observe({ player }: World): void {
    const v = player.velocity
    const speed = Math.sqrt(v.x * v.x + v.z * v.z)
    const gain = this.previous < 0 ? 0 : clamp((speed - this.previous) / STEP, -10, 6)
    this.previous = speed
    this.push = player.launched ? 0 : Math.max(0, this.push + (gain - this.push) * 0.12)
    const extra = (this.push * (LOOKAHEAD - 0.5)) / LOOKAHEAD
    scale(v, speed ? 1 + Math.min(0.85, extra / speed) : 1, this.velocity)
  }
}

// Clip against the lane only during the interval in which the descending
// footprint can reach the vehicle. A throw can start behind the driver;
// its low point, not the overhead transit, is the obstacle.
function sweptGap(
  p: V3,
  f: V3,
  car: Car,
  center: V3,
  velocity: V3,
  reach: number,
  start: number,
  end: number,
  arc: number,
): number {
  const x = center.x - p.x + velocity.x * start,
    z = center.z - p.z + velocity.z * start
  if (arc) {
    // The full quarter turn fits inside the disk on its end-to-end
    // chord. Keep the rear corner out, even with the threat behind the
    // exit tangent. Never assume a stopped car will clear it in time.
    const speed2 = velocity.x * velocity.x + velocity.z * velocity.z
    const t = speed2 ? clamp(-(x * velocity.x + z * velocity.z) / speed2, 0, end - start) : 0
    const r = reach + arc + car.radius
    return (x + velocity.x * t) ** 2 + (z + velocity.z * t) ** 2 <= r * r ? 0 : Infinity
  }
  const radius = reach + car.hw
  const ahead = x * f.x + z * f.z
  if (ahead <= 0) return Infinity
  const side = z * f.x - x * f.z
  const drift = velocity.z * f.x - velocity.x * f.z
  const last = side + drift * (end - start)
  if (Math.min(side, last) > radius || Math.max(side, last) < -radius) return Infinity
  const along = velocity.x * f.x + velocity.z * f.z
  const entry = Math.abs(side) > radius ? (Math.abs(side) - radius) / Math.abs(drift) : 0
  // Only count distance the rear bumper can actually clear. A prospective
  // turn or a look in the mirror doesn't start at our current road speed.
  if (ahead + along * entry + radius + car.hl < dot(f, car.velocity) * (start + entry))
    return Infinity
  const exit =
    Math.abs(last) > radius ? end - start - (Math.abs(last) - radius) / Math.abs(drift) : end - start
  return ahead + along * (along < 0 ? exit : entry) - radius
}

// A vehicle on a flyover or behind a facade gets no priority. A visible
// patrol cutting across our lane can interrupt even a working green light.
class CrossingWatch {
  private driver!: Car
  private far = 0
  private yielding = false
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()

  constructor(private readonly world: World) {}

  private visible(b: BodyView): boolean {
    const { ray, hit } = this
    const d = sub(b.position, ray.origin, ray.direction)
    ray.range = Math.sqrt(lengthSq(d))
    if (!ray.range) return true
    scale(d, 1 / ray.range, d)
    return !this.world.raycast(ray, hit) || hit.id === b.id
  }

  // Project onto our lane, allowing for the tail still crossing it. A
  // parked patrol, or one heading down a parallel street, isn't a siren lane.
  private crossing(b: BodyView, seconds: number): boolean {
    const c = this.driver,
      f = c.forward,
      v = b.velocity
    const lateral = v.z * f.x - v.x * f.z
    if (Math.abs(lateral) < 0.8) return false
    const x = b.position.x - c.position.x,
      z = b.position.z - c.position.z
    const t = (x * f.z - z * f.x) / lateral
    const tail = (c.hw + b.radius) / Math.abs(lateral)
    if (t < -tail || t > seconds + tail) return false
    const along = x * f.x + z * f.z + t * (v.x * f.x + v.z * f.z)
    return along > c.hl && along < this.far && this.visible(b)
  }

  private readonly response = (b: BodyView) => {
    if (this.yielding || (b.kind !== 'police' && b.kind !== 'tank')) return
    if (Math.abs(b.position.y - this.ray.origin.y) < 2.2) this.yielding = this.crossing(b, 2.7)
  }

  clear(c: Car, far: number, cars?: Car[], cross?: Crossing): boolean {
    this.driver = c
    this.far = far
    const p = c.position
    set(this.ray.origin, p.x, c.bed + c.height * 0.81, p.z)
    this.ray.ignore = c.id
    const scene: World & { readonly response?: Pick<World, 'nearby'> | null } = this.world
    if (cars && cross) {
      for (const b of cars) {
        if (b === c || b.mode !== Mode.Driving || Math.abs(b.position.y - p.y) > 2.2) continue
        if (
          b.waiting?.signal === cross.signal &&
          b.lastStop >= this.world.tick - 1 &&
          !b.speed &&
          (b.arrived < c.arrived || (b.arrived === c.arrived && b.id < c.id)) &&
          this.visible(b)
        )
          return false
        if (b.lane.road === cross.across && this.crossing(b, 1.3)) return false
      }
    }
    this.yielding = false
    if (scene.response) scene.response.nearby(p, far + 56, this.response)
    else this.world.nearby(p, far + 56, this.response, 'wayside')
    return !this.yielding
  }
}

// The same two boxes as the weapon trace. Advance the sphere to the tangent
// plane at the nearest shell point, refining on rounded edges and corners.
// Freezing the car axes for one tick still allows both centres to move.
class SoleSweep {
  readonly normal = v3()
  readonly arm = v3()
  private readonly start = v3()
  private readonly travel = v3()
  private pad: Volume | null = null
  depth = 0

  contact(c: Car, previous: V3 | null, soles: readonly Volume[]): Volume | null {
    this.depth = 0
    this.pad = null
    for (const pad of soles) this.offer(c, previous, pad)
    return this.pad
  }

  private offer(c: Car, previous: V3 | null, pad: Volume): void {
    const start = this.start,
      travel = this.travel
    if (previous) {
      madd(pad.center, pad.velocity, -STEP, start)
      sub(start, previous, start)
      sub(pad.center, c.position, travel)
      sub(travel, start, travel)
    } else {
      sub(pad.center, c.position, start)
      set(travel, 0, 0, 0)
    }
    const reach = c.radius + pad.radius
    if (lengthSq(start) > (reach + Math.sqrt(lengthSq(travel))) ** 2) return
    const [x, y, z] = c.axes
    set(start, dot(start, x), dot(start, y), dot(start, z))
    set(travel, dot(travel, x), dot(travel, y), dot(travel, z))
    const h = c.height * 0.5
    const split = c.type === Vehicle.Sedan ? 0.21 * h : h
    this.box(c, pad, c.hw, -h, split, -c.hl, c.hl)
    if (split < h) this.box(c, pad, 0.804, split, h, -1.15, 1.35)
  }

  private box(
    c: Car,
    pad: Volume,
    width: number,
    bottom: number,
    top: number,
    front: number,
    rear: number,
  ): void {
    const p = this.start,
      d = this.travel
    let t = 0
    for (let i = 0; i < 6; i++) {
      const x = p.x + t * d.x,
        y = p.y + t * d.y,
        z = p.z + t * d.z
      let ax = clamp(x, -width, width),
        ay = clamp(y, bottom, top),
        az = clamp(z, front, rear)
      let nx = ax - x,
        ny = ay - y,
        nz = az - z
      let gap = Math.sqrt(nx * nx + ny * ny + nz * nz)
      if (gap > 0) {
        nx /= gap
        ny /= gap
        nz /= gap
      } else {
        // Already enclosed (e.g. a chassis squeezed by a second car).
        // Separate through the nearest face, never through the far side.
        const side = width - Math.abs(x),
          up = Math.min(y - bottom, top - y),
          end = Math.min(z - front, rear - z)
        gap = -Math.min(side, up, end)
        if (up <= side && up <= end) {
          ny = y - bottom < top - y ? 1 : -1
          ay += ny * gap
        } else if (side < end) {
          nx = x < 0 ? 1 : -1
          ax += nx * gap
        } else {
          nz = z - front < rear - z ? 1 : -1
          az += nz * gap
        }
      }
      const closing = nx * d.x + ny * d.y + nz * d.z
      gap -= pad.radius
      if (gap > 0.0001) {
        if (closing <= 0) return
        t += gap / closing
        if (t > 1) return
        continue
      }
      const depth = (1 - t) * closing - gap
      if (depth <= this.depth) return
      this.depth = depth
      this.pad = pad
      const [u, v, w] = c.axes
      const n = scale(u, nx, this.normal)
      madd(madd(n, v, ny, n), w, nz, n)
      const arm = scale(u, ax, this.arm)
      madd(madd(arm, v, ay, arm), w, az, arm)
      return
    }
  }
}

class Bearing {
  readonly arm = v3()
  readonly normal = v3()
  readonly velocity = v3()
  depth = -Infinity
  rolling = false
  fixed = false
  load = 0
}

// Traffic integrates before structures. Test each tyre in the moving plate's
// frame, backtracking one step so the contact and car refer to the same time.
// Keep the highest surface *at each tread*, not one averaged velocity across
// the joint. A slab moving away cannot tow even one axle down.
class SpanContact {
  private readonly point = v3()
  private readonly speed = v3()
  private readonly up = v3()
  // Buildings.nearby enumerates the entire structural fleet. Select live
  // bridge sections once per traffic step, even for queues on different
  // spans. Keep their solver order and test each car's own reach below.
  private readonly nearby: Compound[] = []
  private tick = -1
  private readonly collect = (body: BodyView): void => {
    if (body instanceof Compound && body.decks && body.grid.spec.style === 'bridge')
      this.nearby.push(body)
  }
  // Two tracks per axle, eight shell corners, the sill, and sedan roof rails.
  readonly points = Array.from(
    { length: 2 * Math.max(...specs.map((s) => s.axles.length)) + 13 },
    () => new Bearing(),
  )
  count = 0
  deepest!: Bearing
  depth = -Infinity
  fixedTyres = 0
  private stroke = 0
  private car!: Car

  sample(world: World, car: Car): void {
    this.car = car
    this.depth = -Infinity
    this.count = this.fixedTyres = 0
    const range = car.radius + 0.8
    if (this.tick !== world.tick) {
      this.nearby.length = 0
      const structures: World['structures'] & Partial<Pick<World, 'nearby'>> = world.structures
      if (structures.nearby) {
        this.tick = world.tick
        structures.nearby(car.position, Infinity, this.collect)
      } else world.nearby(car.position, range, this.collect, 'solids')
    }
    for (const body of this.nearby) {
      if (distanceSq(body.position, car.position) > (body.radius + range) ** 2) continue
      if (!this.count) this.footprint(car)
      this.offer(body)
    }
  }

  private footprint(car: Car): void {
    this.stroke = 0.1 + STEP * car.radius * Math.sqrt(lengthSq(car.spin))
    const track = car.hw - car.tires * 0.25,
      half = car.height * 0.5
    for (const axle of specs[car.type].axles) {
      this.add(-track, -half, axle, true)
      this.add(track, -half, axle, true)
    }
    const sill = -half + car.clearance
    this.add(0, sill, 0)
    for (let i = 0; i < 4; i++) {
      const a = i & 1 ? car.hw : -car.hw,
        d = i & 2 ? car.hl : -car.hl
      this.add(a, sill, d)
      if (car.type === Vehicle.Sedan) {
        this.add(a, half * 0.21, d)
        this.add(i & 1 ? 0.804 : -0.804, half, i & 2 ? 1.35 : -1.15)
      } else this.add(a, half, d)
    }
  }

  private add(a: number, b: number, d: number, rolling = false): void {
    const pt = this.points[this.count++],
      [x, y, z] = this.car.axes
    set(
      pt.arm,
      a * x.x + b * y.x + d * z.x,
      a * x.y + b * y.y + d * z.y,
      a * x.z + b * y.z + d * z.z,
    )
    pt.depth = -Infinity
    pt.fixed = false
    pt.rolling = rolling
    pt.load = 0
  }

  private offer(body: Compound): void {
    const c = this.car,
      n = rotate(body.rotation, Y, this.up)
    if (n.y < 0.3) return
    const upright = dot(n, c.axes[1]) > 0.45
    const fixed = body.fixed || body.asleep
    const fall = fixed || body.hinged ? 0 : GRAVITY * STEP
    const origin = body.origin,
      speed = dot(c.velocity, n)
    for (let i = 0; i < this.count; i++) {
      const pt = this.points[i]
      if (pt.rolling ? !upright : dot(pt.arm, n) > 0) continue
      const at = madd(c.position, pt.arm, 1, this.point)
      const v = this.speed
      if (fixed) set(v, 0, 0, 0)
      else {
        body.velocityAt(at, v)
        madd(at, v, -STEP, at)
        at.y += fall * STEP * 0.5
        v.y -= fall
      }
      const depth =
        STOREY - ((at.x - origin.x) * n.x + (at.y - origin.y) * n.y + (at.z - origin.z) * n.z)
      // Only a top face crossed within this wheel's stroke is a bearing.
      // In particular a rising wall, a pier or a deck above the roof isn't.
      if (depth < -0.008) continue
      if (depth > this.stroke + STEP * Math.max(0, dot(v, n) - speed)) {
        // An axle can arrive from the side of an intact lip, not through
        // its top. Recover the tread only while the chassis is still above
        // the road. Never pull an inverted car or a missed span out of water.
        if (
          !body.fixed ||
          !pt.rolling ||
          !c.onSpan ||
          c.position.y <= origin.y + STOREY ||
          ((c.wet || c.axes[1].y < 0.72 || depth > 2 * c.tires + this.stroke) &&
            body.supportHeight(c.position.x, c.position.z, c.position.y) <
              origin.y + STOREY - 0.001)
        )
          continue
      }
      const rise = depth / n.y
      if (rise <= pt.depth) continue
      const surface = at.y + rise
      if (Math.abs(body.supportHeight(at.x, at.z, surface + 0.02) - surface) > 0.001) continue
      if (pt.rolling && pt.fixed !== fixed) this.fixedTyres += fixed ? 1 : -1
      pt.fixed = fixed
      pt.depth = rise
      copy(n, pt.normal)
      copy(v, pt.velocity)
      if (rise > this.depth) {
        this.deepest = pt
        this.depth = rise
      }
    }
  }
}

function byId(a: Car, b: Car): number {
  return a.id - b.id
}

// A single exchange, not the sum across a vehicle's many wetted stations.
class FloodPoint {
  id = 0
  tick = -1
  kind: 'axle' | 'belly' = 'axle'
  station = 0
  x = 0
  y = 0
  z = 0
  depth = 0
  supportY = 0
  datum: number | null = null
  belowDatum = false
  overtopping: 'land' | 'deck' | null = null
  grounded = false
  source = 0
  instigator = 0
  impulse = 0
  deltaVX = 0
  deltaVZ = 0
}

class FloodReading {
  contactY = 0
  axleDepth = 0
  bellyDepth = 0
  impulse = 0
  deltaVX = 0
  deltaVZ = 0
  readonly point = new FloodPoint()
}

class FloodAccount {
  impulse = 0
  deltaVX = 0
  deltaVZ = 0
  readonly active = new FloodReading()
  readonly peak = new FloodReading()
}

function stronger(a: FloodReading, b: FloodReading): boolean {
  return (
    a.impulse > b.impulse ||
    (a.impulse === b.impulse &&
      Math.max(a.axleDepth, a.bellyDepth) > Math.max(b.axleDepth, b.bellyDepth))
  )
}

export class Traffic implements DamageReceiver, RaySource {
  private readonly fleet: Car[] = []
  private readonly models = new Cars()
  private readonly decks: Segment[] = []
  private readonly tiles: FlatTiles | null
  private readonly pumped: CraterField | null
  private readonly district: boolean
  private readonly heads = new Int32Array(BUCKETS)
  private readonly changed = new Uint8Array(BUCKETS).fill(1)
  private readonly incidents: (Incident | undefined)[] = new Array(BUCKETS * 4)
  private lastIncident = -1
  private lastWarning = -1
  private readonly fracture = v3()
  private fractureUntil = -1
  private fractureWork = 0
  private readonly sight = {
    origin: v3(),
    direction: v3(),
    range: 0,
    ignore: -1,
    ignoreDebris: true,
  }
  private readonly candidates: Car[] = []
  private readonly watch: CrossingWatch
  private operator?: OperatorState
  // A radiant line-of-sight test re-enters trace during damage delivery.
  private readonly exposed: Car[] = []
  private readonly visitors: Car[][] = [[]]
  private visiting = 0
  private separated = false
  private readonly q = quat()
  private readonly local = { origin: v3(), direction: v3(), range: 0 }
  private readonly min = v3()
  private readonly max = v3()
  private readonly normal = v3()
  private readonly goal = v3()
  private readonly impact = v3()
  private readonly burner = v3()
  private readonly water = wetSample()
  private readonly accounts: FloodAccount[]
  private readonly point = new FloodPoint()
  private readonly deepest = new FloodPoint()
  private readonly peakOvertopping = new FloodPoint()
  private readonly impulse = v3()
  private readonly diff = v3()
  private readonly travel = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly chord = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly beyond = { origin: v3(), direction: this.travel.direction, range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private readonly edge = new RayHit()
  private readonly soles: Volume[] = []
  private readonly opposingPads: Volume[] = []
  private readonly stride = new Stride()
  private readonly opposingStride = new Stride()
  private opponent?: World
  private readonly sweep = new SoleSweep()
  private readonly span = new SpanContact()
  private readonly bridges: boolean
  private readonly previous = v3()
  private readonly cursor: Course = { part: 0, rate: 1, corner: Infinity, forward: v3() }
  private readonly preview = v3()
  private readonly lever = v3()
  private readonly torque = v3()
  private readonly turnA = v3()
  private readonly air = v3()
  private readonly force = v3()
  private readonly moment = v3()
  private bedRevision = 0

  constructor(
    private readonly world: World,
    roads: readonly Road[],
  ) {
    this.watch = new CrossingWatch(world)
    const random = rng(world.options.seed, 0x43415253)
    const streets = routes(roads, this.decks, world.terrain)
    this.pumped =
      world.terrain instanceof CraterField && world.terrain.grid.dry ? world.terrain : null
    this.tiles =
      !this.decks.length && world.terrain instanceof CraterField
        ? new FlatTiles(world.terrain)
        : null
    this.bridges = world.structures.buildings.some((b) => b.style === 'bridge')
    const { scene, district } = world.options
    this.district =
      scene === 'play' ||
      scene === 'jet' ||
      scene === 'stomp' ||
      scene === 'peak' ||
      (scene === 'view' && !!world.options.districtView)
    const works = district === 'sable',
      sound = district === 'crown'
    const tracks = world.railway?.crossings ?? (works && scene === 'play' ? freightCrossings : null)
    // Budget by driveable lane-metres, not authored segment count. Intersections
    // consume part of each run; compact districts can afford shorter headways.
    let metres = 0
    for (const street of streets) {
      metres += Math.max(0, street.end - street.start) * (street.width >= 10 ? 4 : 2)
    }
    const spacing = this.district ? Math.max(27, metres / 310) : 0
    // Keep the initial lane clear under the actual stance, including
    // Caldera's foreknuckles. The empty viewer and unpiloted tower have no feet.
    const clearance =
      scene === 'tower' || scene === 'view' ? 0 : world.options.titan === 'caldera' ? 34 : 13
    let large = 0
    for (const street of streets) {
      const w = street.width
      // A short narrowing at the end of a freight run must not turn the
      // entire avenue into a car park. Keep both streams inside its neck.
      const arterial = w >= 12 && street.parts.some((r) => r.width >= 14)
      const divided = w >= 18 && street.parts.some((r) => r.width >= 19)
      const offsets = divided ? [3.3, 7.5] : w >= 14 ? [1.8, 5.4] : [Math.min(2.07, w * 0.16)]
      if (w >= 10 && w < 14) offsets.push(w * 0.5 - 1.32)
      const curb =
        !arterial || (this.district && street.parts.every((r) => r.width < 17) && random() < 0.3)
      for (const offset of offsets) {
        const lane = new Lane(street, offset)
        const parking = curb && offset > 3
        if (lane.run < 7) continue
        if (tracks) lane.survey(tracks, this.preview, this.cursor)
        if (!parking) street.lanes.push(lane)
        const trunk = !parking && offset === offsets[offsets.length - 1] && arterial
        const pitch = this.district
          ? spacing * (parking ? 0.85 : w >= 19 ? 0.78 : 1)
          : parking
            ? 15
            : trunk
              ? 25
              : 21
        const slots = Math.max(1, Math.floor(lane.run / pitch))
        for (let dir = 0; dir < 2; dir++) {
          for (let j = 0; j < slots; j++) {
            const distance = ((j + 0.34 + random() * 0.32) * lane.run) / slots
            const along = dir ? street.end - distance : street.start + distance
            const cuts = parking ? street.noParking : street.crossings
            if (cuts.some((c) => Math.abs(c.at - along) < c.half + 4)) continue
            let type = Vehicle.Sedan
            if (
              trunk &&
              lane.run > 25 &&
              !street.crossings.some((c) => Math.abs(c.at - along) < c.half + 8.5)
            ) {
              const slot = large++ % (works ? 6 : sound ? 12 : 9)
              if (slot === 0 || (works && slot === 3)) type = Vehicle.Tanker
              else if (slot === (works ? 5 : 3) || (sound && (slot === 6 || slot === 9)))
                type = Vehicle.Bus
            }
            if (
              this.district &&
              type === Vehicle.Sedan &&
              lane.run > 12 &&
              random() < (works ? 0.31 : sound ? 0.09 : 0.15)
            )
              type = Vehicle.Van
            const paint =
              type === Vehicle.Sedan
                ? this.district && !parking && random() < (sound ? 0.28 : works ? 0.03 : 0.13)
                  ? 0xca9141
                  : paints[Math.floor(random() * paints.length)]
                : type === Vehicle.Van
                  ? random() < 0.7
                    ? 0xe3e1db
                    : 0x8d989d
                  : type === Vehicle.Bus
                    ? sound
                      ? 0xbfcbd5
                      : works
                        ? 0xe4b273
                        : 0xede8d9
                    : random() < 0.5
                      ? 0xc8c2b7
                      : 0x873c2d
            const speed = parking ? 0 : (type === Vehicle.Sedan ? 8.2 : 6.4) + random() * 3.4
            // Keep the slot's model, ID and random stream. Move a would-be
            // occupant off the tracks before seating it, never during play.
            const id = world.allocateId()
            let station = dir * lane.half + distance
            for (const g of lane.gates) {
              const model = specs[type]
              const extent = (model.length + g.skew * model.width) * 0.5
              const near = g.entry - extent - g.setback - (parking ? 1 : 5.6)
              const far = g.exit + extent + (parking ? g.setback + 1 : 1.5)
              if (station <= near || station >= far) continue
              const base = dir * lane.half
              const at = dir ? street.end - (near - base) : street.start + near
              const room = near >= base && !cuts.some((c) => Math.abs(c.at - at) < c.half + extent + 2)
              station = far > base + lane.run || (room && station - near < far - station) ? near : far
            }
            const c = new Car(id, type, paint, lane, station, speed)
            const p = c.position
            if (clearance && distanceSq(world.player.position, p) < (clearance + c.hl) ** 2)
              continue
            c.bed = this.ground(p.x, p.z, Infinity)
            if (c.bed < this.level(p.x, p.z)) continue
            p.y = c.bed + c.height * 0.5
            this.grade(c, p, Math.atan2(c.forward.x, -c.forward.z))
            if (c.mode !== Mode.Loose) this.fleet.push(c)
          }
        }
      }
    }
    this.accounts = world.hydraulics ? this.fleet.map(() => new FloodAccount()) : []
    this.neighbors(false)
  }

  get count(): number {
    return this.fleet.length
  }

  floodSnapshot() {
    const vehicles = [],
      totals = []
    let impulse = 0,
      activeImpulse = 0
    let peak: (FloodReading & { id: number }) | null = null
    for (let i = 0; i < this.accounts.length; i++) {
      const account = this.accounts[i]
      if (account.peak.point.tick < 0) continue
      const c = this.fleet[i]
      const best = { id: c.id, ...account.peak, point: { ...account.peak.point } }
      if (!peak || stronger(best, peak)) peak = best
      impulse += account.impulse
      totals.push({
        id: c.id,
        parked: c.parked,
        impulse: account.impulse,
        deltaVX: account.deltaVX,
        deltaVZ: account.deltaVZ,
        peak: best,
      })
      if (!c.axleDepth && !c.bellyDepth) continue
      const active = account.active
      activeImpulse += active.impulse
      vehicles.push({
        id: c.id,
        parked: c.parked,
        ...active,
        point: { ...active.point },
      })
    }
    vehicles.sort((a, b) => b.impulse - a.impulse || b.axleDepth - a.axleDepth || a.id - b.id)
    // Like Backwash.impulse, the fleet receipt spans the whole run. Only
    // the active leaderboard is truncated, never the per-ID ledger.
    return {
      wet: vehicles.length,
      activeImpulse,
      vehicles: vehicles.slice(0, 6),
      impulse,
      totals,
      peak,
      deepest: this.deepest.tick < 0 ? null : { ...this.deepest },
      peakOvertopping: this.peakOvertopping.tick < 0 ? null : { ...this.peakOvertopping },
    }
  }

  // Debris sweeps are usually shorter than a metre. Clip to occupied streets
  // rather than testing every vehicle on the far side of a long route.
  private query(
    a: Readonly<V3>,
    bx: number,
    bz: number,
    radius: number,
    out: Car[],
    sphere = false,
  ): Car[] {
    const r = radius + REACH
    const x0 = Math.floor((Math.min(a.x, bx) - r) / GRID)
    const z0 = Math.floor((Math.min(a.z, bz) - r) / GRID)
    const x1 = Math.floor((Math.max(a.x, bx) + r) / GRID)
    const z1 = Math.floor((Math.max(a.z, bz) + r) / GRID)
    if ((x1 - x0 + 1) * (z1 - z0 + 1) >= this.fleet.length) return this.fleet
    let count = 0
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        for (let i = this.heads[bucket(x, z)]; i >= 0; i = this.fleet[i].next) {
          const c = this.fleet[i]
          if (c.cellX !== x || c.cellZ !== z) continue
          if (!sphere || distanceSq(a, c.position) <= (radius + c.radius) ** 2) out[count++] = c
        }
      }
    }
    out.length = count
    return out
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    // The city-wide pedestrian survey already wants every car in fleet
    // order. It borrows no candidate list, even if a visitor re-enters.
    if (radius === Infinity) {
      for (let i = 0; i < this.fleet.length; i++) visit(this.fleet[i])
      return
    }
    // Damage and fire callbacks can request another neighbourhood before
    // returning. Keep each level local without clobbering its caller's order.
    const scratch = (this.visitors[this.visiting] ??= [])
    const list = this.query(center, center.x, center.z, radius, scratch, true)
    if (!list.length) return
    if (list !== this.fleet && list.length > 1) {
      if (list.length > 16) list.sort(byId)
      else {
        // Most local visitors see only two or three neighbours. Keep the
        // stable body order without a sort workspace on each sweep.
        for (let i = 1; i < list.length; i++) {
          const c = list[i]
          let j = i
          while (j && list[j - 1].id > c.id) {
            list[j] = list[j - 1]
            j--
          }
          list[j] = c
        }
      }
    }
    this.visiting++
    try {
      for (const c of list) {
        if (list !== this.fleet || distanceSq(center, c.position) <= (radius + c.radius) ** 2)
          visit(c)
      }
    } finally {
      this.visiting--
    }
  }

  trace(ray: Ray, nearest: RayHit): void {
    // A hot debris sweep usually touches zero or one vehicles. Traverse
    // directly, without gathering and truncating a candidate array per ray.
    const range = Math.min(ray.range, nearest.distance)
    const ax = ray.origin.x,
      az = ray.origin.z,
      bx = ax + ray.direction.x * range,
      bz = az + ray.direction.z * range
    const x0 = Math.floor((Math.min(ax, bx) - REACH) / GRID),
      z0 = Math.floor((Math.min(az, bz) - REACH) / GRID),
      x1 = Math.floor((Math.max(ax, bx) + REACH) / GRID),
      z1 = Math.floor((Math.max(az, bz) + REACH) / GRID)
    if (!Number.isFinite(range) || (x1 - x0 + 1) * (z1 - z0 + 1) >= this.fleet.length) {
      for (const c of this.fleet) this.traceCar(ray, nearest, c)
      return
    }
    for (let x = x0; x <= x1; x++)
      for (let z = z0; z <= z1; z++)
        for (let i = this.heads[bucket(x, z)]; i >= 0; i = this.fleet[i].next) {
          const c = this.fleet[i]
          if (c.cellX === x && c.cellZ === z) this.traceCar(ray, nearest, c)
        }
  }

  private traceCar(ray: Ray, nearest: RayHit, c: Car): void {
    if (ray.ignore === c.id) return
    const entry = raySphere(ray, c.position, c.radius)
    if (entry === Infinity || entry > nearest.distance) return
    const local = this.local,
      n = this.normal,
      [x, y, z] = c.axes
    const d = sub(ray.origin, c.position, this.diff)
    set(local.origin, dot(x, d), dot(y, d), dot(z, d))
    set(local.direction, dot(x, ray.direction), dot(y, ray.direction), dot(z, ray.direction))
    local.range = Math.min(ray.range, nearest.distance)
    const h = c.height * 0.5
    const split = c.type === Vehicle.Sedan ? 0.21 * h : h
    set(this.min, -c.hw, -h, -c.hl)
    set(this.max, c.hw, split, c.hl)
    const t = rayBox(local, this.min, this.max, n)
    if (t !== Infinity) recordHit(ray, nearest, t, c.id, 'car', 0, rotate(c.rotation, n, n), c)
    if (c.type === Vehicle.Sedan) {
      set(this.min, -0.804, split, -1.15)
      set(this.max, 0.804, h, 1.35)
      const top = rayBox(local, this.min, this.max, n)
      if (top !== Infinity)
        recordHit(ray, nearest, top, c.id, 'car', 1, rotate(c.rotation, n, n), c)
    }
  }

  // Four finer cells per vehicle bucket. The low bits wrap like the
  // traffic grid; exact positions still decide whether a threat is visible.
  private warn(p: Readonly<V3>, radius: number, ticks: number): void {
    const key = ((Math.floor(p.x / 16) & 63) << 6) | (Math.floor(p.z / 16) & 63)
    const until = this.world.tick + ticks
    const site = (this.incidents[key] ??= { x: 0, y: 0, z: 0, radius: 0, until: -1 })
    if (site.until > this.world.tick && site.radius > radius && site.until > until) return
    copy(p, site)
    site.radius = radius
    site.until = until
    this.lastIncident = Math.max(this.lastIncident, until)
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    const { kind, impulse, source } = event
    if (!event.amount && !impulse) return
    const end = event.to ?? event.from
    const alarm = kind === 'blast' || kind === 'roar' || event.amount > 65 ? 29 : 0
    const radius = Math.max(event.radius, event.endRadius)
    // Keep one high-energy slab strike visible over the traffic, just
    // through the next scan. Not a second blast or a road closure.
    const work = event.bearingWork ?? 0
    if (
      work > 6000 &&
      kind === 'kinetic' &&
      (this.world.tick > this.fractureUntil || work > this.fractureWork)
    ) {
      copy(event.from, this.fracture)
      this.fractureWork = work
      this.fractureUntil = this.world.tick + 20
    }
    // Dust can outlive a low collapse impact without widening its damage
    // field. The alarm query already visits this neighbourhood.
    const cloud =
      alarm && kind === 'kinetic' && !event.to && event.from.y < 10
        ? Math.min(28, Math.sqrt(event.amount) * 1.75)
        : 0
    // A flash can blister paint beyond its damaging core. Keep this separate
    // from fuel dose, injury and impulse, and don't widen long swept attacks.
    const radiant =
      !event.to && (kind === 'blast' || kind === 'thermal') && event.amount > 0
        ? Math.min(11, 2.5 * Math.sqrt(event.amount))
        : 0
    if (event.from.y < 12) {
      if (kind === 'thermal' || kind === 'blast')
        this.warn(event.from, clamp(radius + 4, 7, 13), kind === 'blast' ? 178 : 76)
      else if (kind === 'kinetic' && event.amount > 110 && impulse > 60)
        this.warn(event.from, clamp(radius + 4, 7, 13), 76)
    }
    const list = this.query(
      event.from,
      end.x,
      end.z,
      radius + Math.max(alarm, radiant),
      this.exposed,
    )
    for (const c of list) {
      if (source === c.id) continue
      const d2 = event.to ? 0 : distanceSq(event.from, c.position)
      if (cloud && !c.wet && !c.buried && !c.scorch && c.dust < 2 && d2 < (radius + cloud) ** 2) {
        const deposit = d2 < (radius + cloud * 0.57) ** 2 ? 2 : 1
        if (deposit > c.dust) {
          c.dust = deposit
          c.revision++
          if (c.seated && !c.stage) {
            const along = dot(sub(event.from, c.position, this.diff), c.axes[2])
            c.pitchRate += clamp(along * 0.04, -0.19, 0.19)
          }
        }
      }
      if (
        alarm &&
        c.mode === Mode.Driving &&
        (event.to ? damageWeight(event, c.position, alarm) : d2 < (radius + alarm) ** 2)
      ) {
        if (!c.panic) c.nextLook = c.nextScan = 0
        c.panic = 250
      }
      if (
        event.to
          ? !damageWeight(event, c.position, c.radius)
          : d2 > (radius + c.radius + radiant) ** 2
      )
        continue
      // Project the strike onto the shell, including the roof and truck ends.
      // A narrow beam on a corner must not disappear between sphere samples.
      const point = copy(c.position, this.goal)
      for (let i = 0; i < (event.to ? 2 : 1); i++) {
        const t = event.to ? segmentT(event.from, end, point) : 0
        c.project(lerp3(event.from, end, t, this.diff), point)
      }
      const weight = damageWeight(event, point, 0, this.impulse)
      if (radiant && weight < 0.4 && c.scorch < 2 && !c.wet && !c.buried) {
        // Blend continuously at the edge; dent already accounts for the
        // direct dose. Only the outer halo needs its own occlusion test.
        const distance = Math.sqrt(distanceSq(event.from, point))
        const flux = 1 - Math.max(0, distance - radius) / radiant
        const extra = Math.min(9, event.amount * 0.4) * flux * flux - weight * event.amount
        if (flux > 0 && extra > 0) {
          if (weight) this.scorch(c, extra)
          else {
            const ray = this.sight
            copy(event.from, ray.origin)
            scale(sub(point, event.from, ray.direction), 1 / distance, ray.direction)
            ray.range = Math.max(0, distance - 0.04)
            ray.ignore = source
            if (!this.world.raycast(ray, this.hit) || this.hit.id === c.id) this.scorch(c, extra)
          }
        }
      }
      if (!weight) continue
      const witness = sub(point, c.position, this.lever)
      const arm = dot(witness, c.axes[2])
      const side = dot(witness, c.axes[0])
      if (impulse && !event.direction && !lengthSq(this.impulse)) {
        const d = sub(this.diff, c.position, this.diff)
        const len = Math.sqrt(lengthSq(d))
        if (len) scale(d, (-impulse * weight) / len, this.impulse)
      }
      const energy = weight * event.amount
      const thermal = kind === 'thermal' || kind === 'beam' || kind === 'blast'
      let load = Math.abs(impulse) * weight
      if (load && kind === 'blast' && !event.to) {
        const projected = interceptedImpulse(this.impulse, c.axes, c.hw, c.height / 2, c.hl)
        if (projected < load) {
          scale(this.impulse, projected / load, this.impulse)
          load = projected
        }
      }
      const kick = load / c.mass
      if (kick > 0.25 || energy > 0.8 || (thermal && energy > 0)) {
        c.cause.id = event.id
        c.cause.instigator = event.instigator
      }
      if (c.mode === Mode.Driving) c.panic = 250
      const crush =
        kind === 'kinetic' &&
        c.seated &&
        (impulse ? this.impulse.y < -0.55 * kick * c.mass : (event.direction?.y ?? 0) < -0.55)
      if (kind === 'kinetic' && c.seated && energy > 1 && !c.stage) {
        c.pitchRate = clamp(c.pitchRate + (arm / c.hl) * energy * 0.04, -0.65, 0.65)
        if (!c.dust && !c.wet && !c.scorch) {
          c.dust = 1
          c.revision++
        }
      }
      if (energy > 0 && kind !== 'roar') this.dent(c, energy, thermal, arm, crush, side)
      if (kick < 0.35 || c.buried) continue
      c.mode = Mode.Loose
      c.quiet = 0
      c.brake = false
      // The road takes the normal load of a downward crush; the crushed
      // chassis cannot bank its full downward momentum as a later rebound.
      const secondary = kind === 'kinetic' && event.parentId !== 0
      const limit = secondary
        ? Math.min(crush ? 6 : 12, Math.max(0, 12 - c.shock))
        : crush
          ? 6
          : VEHICLE_KICK
      const dv = scale(this.impulse, Math.min(1, limit / kick) / c.mass, this.impulse)
      if (crush) dv.y = 0
      if (secondary) c.shock += Math.sqrt(lengthSq(dv))
      if (
        impulse > 0 &&
        !event.direction &&
        c.seated &&
        dv.y >= -0.5 &&
        (kind === 'blast' || (kind === 'kinetic' && source === PLAYER_ID))
      ) {
        dv.y = Math.max(dv.y, Math.min(7.5, kick * 0.34))
      }
      // The pressure ring can hop a neighbouring car, not lift a wreck
      // through the foot that's still carrying its weight.
      if (c.pinned) dv.y = 0
      if (dv.y > 0.1) c.seated = false
      const v = c.velocity
      v.x += dv.x
      v.y += dv.y
      v.z += dv.z
      if (lengthSq(v) > 38 ** 2) scale(v, 38 / Math.sqrt(lengthSq(v)), v)
      const lateral = dot(dv, c.axes[0]),
        along = dot(dv, c.axes[2])
      const roll = (lateral * 0.25 + dv.y * side * 0.32) / c.hw
      const pitch = (-arm * dv.y * 0.56 - along * 0.42) / (c.hl * c.hl)
      madd(c.spin, c.axes[2], roll, c.spin)
      madd(c.spin, c.axes[0], pitch, c.spin)
      const yaw = (arm * lateral - side * along) / (c.hl * c.hl + c.hw * c.hw)
      madd(c.spin, c.axes[1], yaw, c.spin)
      if (lengthSq(c.spin) > 36) scale(c.spin, 6 / Math.sqrt(lengthSq(c.spin)), c.spin)
    }
  }

  private scorch(c: Car, dose: number): void {
    if (c.scorch === 2) return
    c.exposure += dose
    const level = c.exposure >= 5 ? 2 : c.exposure >= 0.85 ? 1 : 0
    if (level !== c.scorch) {
      c.scorch = level
      c.revision++
    }
  }

  private dent(c: Car, amount: number, hot: boolean, arm: number, crush = false, side = 0): void {
    c.wear += amount / c.durability
    if (hot) {
      c.heat += amount
      this.scorch(c, amount)
    }
    if (c.wear < 0.45 && c.heat < 12) return
    const stage = c.wear >= 1.7 || (crush && c.wear > 0.82) ? 2 : 1
    // A folded engine bay leaves headroom over the cabin. A subsequent
    // direct roof strike can still spend that remaining crush travel.
    const cabin =
      c.type === Vehicle.Sedan ? arm >= -1.15 && arm <= 1.35 : Math.abs(arm) <= c.hl * 0.5
    const end = cabin ? 0 : Math.sign(arm)
    if (stage > c.stage || (crush && !end && c.buckle && stage === c.stage)) {
      if (!c.stage) {
        this.world.effects.burst('glass', c.position, c.type === Vehicle.Sedan ? 0.32 : 0.68)
        this.world.effects.sound('glass', c.position, 0.4)
      }
      c.stage = stage
      c.buckle = end
      c.struckSide = Math.abs(side) > c.hw * 0.22 ? Math.sign(side) : 0
      const height = specs[c.type].height * (stage === 2 ? (end ? 0.67 : 0.49) : end ? 0.9 : 0.79)
      if (c.seated) c.position.y -= 0.5 * (c.height - height) * Math.abs(c.axes[1].y)
      c.height = height
      c.revision++
      c.brake = false
      c.mode = Mode.Loose
      c.quiet = 0
    }
    if (
      c.spent ||
      c.burn ||
      c.buried ||
      (hot ? c.heat < 12 : c.wear < (c.type === Vehicle.Tanker ? 1 : 2.15))
    )
      return
    const hood = this.hood(c)
    if (hood.y <= this.level(hood.x, hood.z)) {
      c.heat = 0
      return
    }
    c.ignition.id = c.cause.id
    c.ignition.instigator = c.cause.instigator
    c.burn = c.type === Vehicle.Tanker ? 1050 : 480 + (c.id % 201)
    // A ruptured bulk tank flashes much sooner than a spreading engine fire.
    c.fuse = c.type === Vehicle.Tanker ? (hot ? 22 : 47) + (c.id % 19) : 146 + (c.id % 107)
    this.world.effects.sound('fire', c.position, 0.6)
  }

  private level(x: number, z: number): number {
    return this.world.hydraulics?.level(x, z) ?? this.world.terrain.water(x, z)
  }

  // Use the same chassis-space fuel seat for ignition, the fuse and the
  // thermal pulses tracked by Fires. A wet axle cannot quench a dry hood.
  private hood(c: Car): V3 {
    const along =
      c.type === Vehicle.Tanker ? 1.5 : c.type === Vehicle.Bus ? c.hl * 0.79 : -c.hl * 0.61
    const hood = madd(c.position, c.axes[2], along, this.burner)
    return madd(hood, c.axes[1], c.height * 0.18, hood)
  }

  private fire(c: Car): void {
    const { effects, damage } = this.world
    const p = c.position
    const burner = this.hood(c)
    const level = this.level(burner.x, burner.z)
    if (burner.y <= level || c.buried) {
      if (burner.y <= level) {
        burner.y = level
        effects.burst('steam', burner, 0.66)
      }
      c.heat = c.burn = c.fuse = 0
      if (c.buried) c.spent = true
      return
    }
    if (c.fuse && --c.fuse === 0) {
      c.spent = true
      const bulk = c.type === Vehicle.Tanker
      const tank = madd(p, c.axes[2], bulk ? 1.46 : c.rear * 0.76, this.impact)
      this.dent(c, c.durability * (bulk ? 2 : 0.36), true, dot(sub(tank, p, this.diff), c.axes[2]))
      effects.burst('blast', tank, bulk ? 3.6 : 0.51)
      effects.flash(tank, 0xffce81, bulk ? 38 : 7, bulk ? 13 : 4, bulk ? 0.24 : 0.12)
      effects.shake(tank, bulk ? 2.2 : 0.18)
      effects.sound('blast', tank, bulk ? 1.45 : 0.46, bulk ? 0.82 : 1.26)
      damage.enqueue(
        {
          kind: 'blast',
          source: c.id,
          from: tank,
          radius: bulk ? 20 : 4.2,
          amount: bulk ? 109 : 13,
          impulse: bulk ? 61 : 5.1,
          groundCoupling: bulk ? 0.08 : 0,
        },
        c.ignition,
      )
    }
    const strength = (c.type === Vehicle.Tanker ? 1.04 : 0.41) * Math.min(1, c.burn / 96)
    if (c.burn % 8 === 0) {
      const hood = this.hood(c)
      this.scorch(c, strength)
      this.warn(hood, c.type === Vehicle.Tanker ? 13 : c.hl + 7, 76)
      effects.burst('fire', hood, strength)
      if (c.burn % 24 === 0) effects.burst('smoke', hood, strength)
      if (c.burn % 48 === 0) {
        damage.enqueue(
          { kind: 'thermal', source: c.id, from: hood, radius: 3 + 3 * strength, amount: 6 },
          c.ignition,
        )
      }
    }
    if (--c.burn === 0) c.spent = true
  }

  private deck(x: number, z: number, ceiling: number): number {
    for (const r of this.decks) {
      const u = x - r.a.x,
        v = z - r.a.z
      if (Math.abs(u * r.dz - v * r.dx) > r.width * 0.5) continue
      const s = u * r.dx + v * r.dz
      if (s < 0 || s > r.length) continue
      const y = r.a.y + ((r.b.y - r.a.y) * s) / r.length
      if (y <= ceiling) return y
    }
    return -Infinity
  }

  private ground(
    x: number,
    z: number,
    ceiling: number,
    floor = this.world.terrain.height(x, z),
  ): number {
    if (this.decks.length) floor = Math.max(floor, this.deck(x, z, ceiling))
    // At a skew abutment a wheel passes over dry fill before open water.
    // Probe up to the suspension's reach, not a fixed sea-level ceiling.
    // Flat streets still need no structural lookup.
    if (ceiling >= floor && (floor < 0 || ceiling > 0.85))
      floor = Math.max(floor, this.world.structures.bearingHeight(x, z, ceiling))
    return floor
  }

  // Below zero does not necessarily mean a missing bridge or a crater.
  // Measure lost pavement from the immutable survey at this tyre, not from
  // the crest of the ramp or the temporarily displaced free surface.
  private breached(x: number, z: number, y: number): boolean {
    return y < -0.16 && y < (this.pumped?.surveyHeight(x, z) ?? 0) - 0.16
  }

  // A driver can see a deep sheet ahead. Unlike a missing bearing it
  // cannot release the suspension: only the wet stations can unload it.
  private unsafe(x: number, z: number, y: number, floor: number): boolean {
    const survey = this.pumped?.surveyHeight(x, z) ?? 0
    return (
      y < survey - 0.16 ||
      (y < 0 && this.level(x, z) > y + 0.16) ||
      (y > survey + 0.3 && y === floor && this.world.terrain.surface(x, z) === 'rubble')
    )
  }

  // Sample four actual wheel tracks. At a bridge joint the midpoint of an
  // asymmetric wheelbase isn't the centre of the vehicle.
  private grade(c: Car, g: V3, yaw: number, floor?: number): void {
    const sx = Math.sin(yaw),
      cz = Math.cos(yaw)
    const track = c.hw - c.tires * 0.25
    const ceiling = c.bed + 0.85
    const fx = g.x + sx * c.front,
      fz = g.z - cz * c.front
    const rx = g.x - sx * c.rear,
      rz = g.z + cz * c.rear
    const dx = cz * track,
      dz = sx * track
    const fl = this.ground(fx - dx, fz - dz, ceiling)
    const fr = this.ground(fx + dx, fz + dz, ceiling)
    const rl = this.ground(rx - dx, rz - dz, ceiling)
    const rr = this.ground(rx + dx, rz + dz, ceiling)
    const span = c.front + c.rear
    const rise = (fl + fr - rl - rr) * 0.5
    const bank = (fr + rr - fl - rl) * 0.5
    floor ??= this.world.terrain.height(g.x, g.z)
    const base = this.ground(g.x, g.z, ceiling, floor)
    const axle = (rl + rr) * 0.5 + (rise * c.rear) / span
    // Compare against continuing on the old plane. Climbing the causeway
    // isn't a kick; a wheel rising with a shearing plate is. Don't convert
    // the sudden change of grade to a prescribed chassis velocity.
    const up = c.axes[1]
    // The centre can clear a crest on the sill while the wheels straddle
    // it. Measure changes in the same bearing plane we actually seated on.
    // There is no previous plane at spawn.
    const bed = Math.max(base - c.clearance, axle)
    const stroke =
      g === c.position
        ? 0
        : bed - c.bed + ((g.x - c.position.x) * up.x + (g.z - c.position.z) * up.z) / up.y
    // An articulated-length vehicle can straddle a missing interior bay
    // while both outside axles still have road under them.
    let split = false
    if (g !== c.position && (c.onSpan || base > floor)) {
      const wheels = specs[c.type].axles
      for (let i = 1; i < wheels.length - 1; i++) {
        const d = wheels[i],
          wx = g.x - sx * d,
          wz = g.z + cz * d,
          t = (d + c.front) / span
        if (
          Math.abs(this.ground(wx - dx, wz - dz, ceiling) - (fl + (rl - fl) * t)) > 0.24 ||
          Math.abs(this.ground(wx + dx, wz + dz, ceiling) - (fr + (rr - fr) * t)) > 0.24
        ) {
          split = true
          break
        }
      }
    }
    if (
      split ||
      this.breached(g.x, g.z, base) ||
      Math.abs(stroke) > (c.bedEdited ? 0.038 : 0.084) ||
      base > axle + 0.21 ||
      axle > base + 0.3 ||
      Math.abs(rise) > 0.22 * span ||
      Math.abs(bank) > 0.37 ||
      Math.abs(fl - fr - rl + rr) > 0.43 ||
      (c.breach &&
        (this.breached(fx - dx, fz - dz, fl) ||
          this.breached(fx + dx, fz + dz, fr) ||
          this.breached(rx - dx, rz - dz, rl) ||
          this.breached(rx + dx, rz + dz, rr)))
    ) {
      // At a skew landfall the first tyre can lose its bearing while the
      // centre still sits on dry fill. Only inspect those suspect tracks.
      if (this.bridges && !c.onSpan) {
        const structures = this.world.structures
        c.onSpan =
          structures.supportHeight(fx - dx, fz - dz, ceiling) > fl ||
          structures.supportHeight(fx + dx, fz + dz, ceiling) > fr ||
          structures.supportHeight(rx - dx, rz - dz, ceiling) > rl ||
          structures.supportHeight(rx + dx, rz + dz, ceiling) > rr
      }
      // Hand off the measured turning rate. Leave the incoming linear
      // velocity alone: there is no road to prescribe the next position.
      const back = c.axes[2]
      c.spin.y = clamp(-(back.x * cz + back.z * sx) / STEP, -1.6, 1.6)
      c.mode = Mode.Loose
      if (!c.onSpan) c.brake = false
      return
    }
    c.onSpan = this.bridges && base > floor
    c.bed = bed
    const pitch = Math.atan(rise / span)
    if (g !== c.position) {
      // The wheel follows the joint immediately. The sprung body lags the
      // change of grade, then rebounds again when the rear axle crosses.
      const step = pitch + c.axes[2].y
      if (Math.abs(step) > 0.002) c.dive = clamp(c.dive - 0.72 * step, -0.16 / c.hl, 0.16 / c.hl)
    }
    this.seat(c, g, yaw, pitch, Math.atan(bank / (2 * track)))
    if (g === c.position && pitch) c.velocity.y = (c.speed * rise) / span
  }

  private suspension(c: Car, accel = 0): void {
    // Pitch of the body relative to the loaded axle plane. Heavy vehicles
    // have longer spring travel but a correspondingly longer wheelbase.
    const heavy = c.mass > 6
    const load =
      Math.abs(accel) > 0.15 ? (accel * (heavy ? 0.026 : 0.014)) / (c.front + c.rear) : 0
    if (!load && !c.dive && !c.pitchRate) return
    const rate = heavy ? 9 : 13
    c.pitchRate += ((load - c.dive) * rate - c.pitchRate * 1.06) * rate * STEP
    c.dive += c.pitchRate * STEP
    if (!load && Math.abs(c.dive) < 0.0005 && Math.abs(c.pitchRate) < 0.006)
      c.dive = c.pitchRate = 0
    c.revision++
  }

  private seat(c: Car, g: V3, yaw: number, pitch: number, roll: number): void {
    const half = c.height * 0.5
    const y = c.bed + (pitch || roll ? half / (Math.cos(pitch) * Math.cos(roll)) : half)
    const p = c.position
    if (p !== g) set(c.velocity, (g.x - p.x) / STEP, (y - p.y) / STEP, (g.z - p.z) / STEP)
    set(p, g.x, y, g.z)
    if (!pitch && !roll) c.face(yaw)
    else {
      quatMul(yawQuat(yaw, c.rotation), axisAngle(X, pitch, this.q), c.rotation)
      if (roll) quatMul(c.rotation, axisAngle(Z, roll, this.q), c.rotation)
      c.updateAxes()
    }
  }

  private incident(p: V3, f: V3, width: number, range: number): Incident | undefined {
    const tick = this.world.tick
    if (tick > this.lastIncident) return
    const x = p.x + f.x * range,
      z = p.z + f.z * range
    const x0 = Math.floor((Math.min(p.x, x) - 15) / 16),
      x1 = Math.floor((Math.max(p.x, x) + 15) / 16),
      z0 = Math.floor((Math.min(p.z, z) - 15) / 16),
      z1 = Math.floor((Math.max(p.z, z) + 15) / 16)
    let nearest: Incident | undefined
    let distance = Infinity
    for (let i = x0; i <= x1; i++)
      for (let j = z0; j <= z1; j++) {
        const a = this.incidents[((i & 63) << 6) | (j & 63)]
        if (!a || a.until < tick || Math.abs(a.y - p.y) > 1 + a.radius * 0.38) continue
        const dx = a.x - p.x,
          dz = a.z - p.z
        const ahead = dx * f.x + dz * f.z
        if (ahead <= 0 || ahead > range || Math.abs(dz * f.x - dx * f.z) > a.radius + width)
          continue
        if (ahead - a.radius < distance) {
          distance = ahead - a.radius
          nearest = a
        }
      }
    return nearest
  }

  private approach(
    c: Car,
    p: V3,
    f: V3,
    fighter: World,
    pads: readonly Volume[],
    stride: Stride,
    arc: number,
    observe: boolean,
  ): number {
    const { position, velocity, launched } = fighter.player
    if (distanceSq(position, p) > 116 ** 2) return Infinity
    const radius = fighter.options.titan === 'caldera' ? 21 : 12
    let gap: number
    if (launched) {
      // Match the gait's kick-then-drift gravity. Project the spread of
      // the feet with the body, not the airborne leg's folding velocity.
      const vy = velocity.y - 0.5 * GRAVITY * STEP
      const square = vy * vy + 2 * GRAVITY * (position.y - c.bed)
      if (square < 0) return Infinity
      const land = (vy + Math.sqrt(square)) / GRAVITY
      if (land < 0 || land > 2.8) return Infinity
      gap = sweptGap(p, f, c, position, velocity, radius, land, land, arc)
      for (const pad of pads)
        gap = Math.min(
          gap,
          sweptGap(p, f, c, pad.center, velocity, pad.radius + 1, land, land, arc),
        )
    } else {
      gap = sweptGap(p, f, c, position, stride.velocity, radius, 0, LOOKAHEAD, arc)
      for (const pad of pads) {
        if (pad.center.y + pad.radius < c.bed) continue
        const drop = pad.center.y - pad.radius - c.bed - c.height - 0.4
        // A lifted foot can cross several lanes before coming down.
        // Don't extend a fast mid-swing velocity through a planted heel.
        const vy = pad.velocity.y
        if (drop > 0 && (vy >= 0 || drop + 0.48 * vy > 0)) continue
        const low = drop > 0 ? -drop / vy : 0
        const reach = pad.radius + 1
        gap = Math.min(
          gap,
          sweptGap(p, f, c, pad.center, pad.velocity, reach, low, Math.max(low, 0.3), arc),
        )
      }
    }
    if (gap > SIGHTLINE) return Infinity
    // See over brake lights, not through a block of buildings. Even for
    // a prospective exit, look from the driver's current eye position.
    const ray = this.sight
    ray.ignore = c.id
    set(ray.origin, c.position.x, c.bed + c.height * 0.81, c.position.z)
    const d = sub(position, ray.origin, ray.direction)
    d.y += 24
    ray.range = Math.sqrt(lengthSq(d))
    scale(d, 1 / ray.range, d)
    if (this.world.raycast(ray, this.hit, 'architecture')) return Infinity
    gap -= c.hl
    if (observe && c.corridor === Infinity && !c.look && c.walker === Infinity) {
      c.look = Math.round(31 * clamp(dot(d, c.axes[0]) * 1.6, -1, 1))
      c.lookAt = this.world.tick + Math.round(0.2 * c.reaction)
    }
    if (observe && !launched) {
      // Shed the extra closing speed of an oncoming charge early. Keep
      // enough speed to take an escape turn; the closer stop envelope
      // still takes priority. Don't brake for a surveyed alternate route.
      const closing = -dot(f, stride.velocity)
      if (closing > 0) {
        const pace = Math.max(4.8, c.cruise - closing, gap / (6 + 3 * c.caution))
        c.approachSpeed = Math.min(c.approachSpeed, pace)
      }
    }
    return gap
  }

  private corridor(c: Car, p: V3, f: V3, arc = 0, observe = false): number {
    if (!this.soles.length) return Infinity
    const near = this.approach(c, p, f, this.world, this.soles, this.stride, arc, observe)
    if (!this.opponent || (arc && near < Infinity)) return near
    const other = this.approach(c, p, f, this.opponent, this.opposingPads, this.opposingStride, arc, observe)
    return Math.min(near, other)
  }

  // An exposed discharge or a heavy facade strike makes a driver shed
  // speed even a block before it can close the road. Look at the source,
  // not the aim cursor; a visible flash doesn't imply a blocked lane.
  private visibleAlarm(c: Car, source: V3, pace: number, channel = false): number {
    const f = c.forward,
      p = c.position
    const x = source.x - p.x,
      z = source.z - p.z
    const ahead = x * f.x + z * f.z
    const side = z * f.x - x * f.z
    // A live discharge can fill the side of the windscreen even when
    // the glowing jaw alone was outside the driver's attention cone.
    const peripheral = Math.abs(side) > 5 + 0.32 * ahead
    if (ahead < 0 || ahead > 245 ||
        (peripheral && (!channel || Math.abs(side) > ahead || x * x + z * z > 190 ** 2)))
      return pace
    const distance = peripheral ? Math.sqrt(x * x + z * z) : ahead
    const speed = (1.8 + 0.014 * distance) * (1.1 - c.caution * 0.32)
    if (speed >= pace) return pace
    const ray = this.sight
    ray.ignore = c.id
    set(ray.origin, p.x, c.bed + 0.81 * c.height, p.z)
    const d = sub(source, ray.origin, ray.direction)
    const range = Math.sqrt(lengthSq(d))
    if (range > 1) {
      scale(d, 1 / range, d)
      ray.range = range - 1
      if (this.world.raycast(ray, this.hit, 'architecture')) return pace
    }
    if (this.world.tick > c.sightUntil && c.walker === Infinity)
      c.look = Math.round(31 * clamp(side / Math.max(1, ahead), -1, 1))
    return speed
  }

  // Look beyond the far crosswalk even when crawling up to a light.
  // Use driver eye height: the smoke over a sedan can be seen, but a
  // building between streets shields the driver. Only cast at a candidate.
  private scan(c: Car): void {
    const { tick, player } = this.world
    const p = c.position,
      f = c.forward
    c.danger = Infinity
    c.approachSpeed = Infinity
    const turn = c.turn
    let gap: number
    if (turn.lane) {
      // The old straight may still be blocked: look along the intended
      // exit, not through the kerb on the instantaneous steering tangent.
      // A new threat on the connector itself still demands a stop.
      const exit = this.preview
      const remaining = turn.end - c.s
      turn.lane.sample(turn.exit, exit, this.cursor)
      exit.y = p.y
      gap = remaining + this.corridor(c, exit, this.cursor.forward)
      const lead = turn.shift ? remaining : turn.start - c.s
      if (lead > 0) {
        const near = this.corridor(c, p, turn.axis)
        if (near < lead) gap = Math.min(gap, near)
      }
      if (!turn.shift) {
        // Use the same chord disk as the original commitment. Extending
        // the approach tangent by the arc length sees through the far kerb.
        // Once turning, discard the part already behind the driver.
        const x = (lead > 0 ? p.x + turn.axis.x * lead : p.x) - exit.x
        const z = (lead > 0 ? p.z + turn.axis.z * lead : p.z) - exit.z
        const middle = set(this.goal, exit.x + x * 0.5, p.y, exit.z + z * 0.5)
        if (this.corridor(c, middle, f, Math.sqrt(x * x + z * z) * 0.5) < Infinity)
          gap = Math.min(gap, lead)
      }
    } else gap = this.corridor(c, p, f, 0, true)
    if (gap < Infinity) {
      // A fresh sighting costs perception and pedal time. Keep a brief
      // memory through a planting foot, a passing pier or a change of gait.
      if (c.corridor === Infinity) {
        // A cautious driver lifts earlier. A second sighting during an
        // existing alarm needs less time to find the brake pedal.
        const delay = 16 + ((hash32(c.id) >>> 8) & 15) - 5 * c.caution
        c.reactAt = tick + Math.round(c.panic ? 0.72 * delay : delay)
      }
      c.corridor = gap
      c.clearAt = tick + 24 + Math.round(18 * c.caution)
    } else if (tick >= c.clearAt) {
      c.corridor = Infinity
      c.retreat = 0
    }
    if (this.soles.length) {
      const alarm = (player.power === 'channeling' ? 98 : 62) + c.caution * 18
      const close = distanceSq(player.position, p) < alarm * alarm
      const rival = this.opponent?.player
      const other = rival && distanceSq(rival.position, p) < alarm * alarm
      c.facing =
        (close && dot(f, sub(player.position, p, this.diff)) > 0) ||
        !!(other && dot(f, sub(rival.position, p, this.diff)) > 0)
      if (close || other || (gap < 40 && tick >= c.reactAt)) {
        if (!c.panic && c.id % 4 === 0)
          this.world.effects.sound('traffic', p, 0.31, 0.94 + (c.id % 7) * 0.03)
        c.panic = Math.max(c.panic, SIGHT_ALARM)
      }
    }
    if (turn.lane) {
      c.nextScan = tick + 9
      return
    }
    const rival = this.opponent?.player
    let pace = tick <= this.fractureUntil ? this.visibleAlarm(c, this.fracture, Infinity) : Infinity
    // A sustained discharge doesn't need another long sight ray every
    // local hazard scan. Still check each new strike on its own merits.
    if (tick + c.reaction + 24 >= c.sightUntil) {
      if (player.charge > 0.2)
        pace = this.visibleAlarm(c, player.mouth, pace, player.power === 'channeling')
      if (rival && rival.charge > 0.2)
        pace = this.visibleAlarm(c, rival.mouth, pace, rival.power === 'channeling')
    }
    if (pace < Infinity) {
      if (tick > c.sightUntil) {
        c.sightAt = tick + Math.round(c.reaction * 0.7)
        c.lookAt = c.sightAt - 14
      }
      c.sightSpeed = pace
      c.sightUntil = tick + c.reaction + 52
    }
    if (tick > this.lastIncident && !c.panic && c.corridor === Infinity) {
      c.nextScan = tick + 12 - ((tick + c.id) % 12)
      return
    }
    c.nextScan = tick + (c.corridor < 40 ? 8 : 10 + Math.floor(10 * c.caution))
    const sight = this.sight
    sight.ignore = c.id
    set(sight.origin, p.x, c.bed + c.height * 0.81, p.z)
    const nearest = this.incident(p, f, c.hw + 2.5, 68)
    if (nearest) {
      const d = sub(nearest, sight.origin, sight.direction)
      const distance = dot(d, f) - nearest.radius - c.hl
      d.y += 3
      const len = Math.sqrt(lengthSq(d))
      sight.range = Math.max(0, len - nearest.radius)
      if (sight.range) scale(d, 1 / len, d)
      // A queue hides the source at eye height, not the plume above it.
      if (!sight.range || !this.world.raycast(sight, this.hit) || this.hit.kind === 'car')
        c.danger = distance
    }
    // A tower leaning over an otherwise intact exit is visible well
    // before the first floor hits the road. Don't stop for a static span.
    if (c.panic && c.danger === Infinity && c.corridor > 24) {
      normalize(set(sight.direction, f.x, 0.48, f.z), sight.direction)
      sight.range = 62
      const hit = this.hit
      if (
        this.world.raycast(sight, hit) &&
        hit.kind === 'structure' &&
        (hit.velocity.y < -0.7 || lengthSq(hit.velocity) > 4)
      )
        c.danger = hit.distance * 0.9 - c.hl - 6
    }
    if (c.danger < Infinity) c.panic = Math.max(c.panic, 95)
  }

  // Certify a corridor only when every post of every covered triangle is
  // at datum. A patch edit revokes the certificate before it can be reused.
  // Only flat district streets qualify: no ramps, deck or corner shortcuts.
  private levelRoad(c: Car, range: number): boolean {
    const terrain = this.world.terrain
    if (!this.tiles || !(terrain instanceof CraterField)) return false
    const part = c.lane.road.parts[c.part]
    const outward = c.s < c.lane.half
    const s = outward ? c.s : c.s - c.lane.half
    const along = outward ? c.lane.road.start + s : c.lane.road.end - s
    const room = outward ? part.end - part.bend - along : along - part.start
    const run = Math.min(room, c.lane.run - s)
    if (run < range + c.hl + 2 || c.corner !== Infinity) {
      // Stations advance fastest on the inside of a fillet, while the
      // outside covers the most ground per station. Enclose the whole
      // interval (not just this tick's samples) in overlapping padded
      // tiles. Leave room for the actual shell and survey join errors.
      const lane = c.lane
      const span = (2 * (REACH - c.radius - 2 * lane.road.joinError)) / lane.stretch
      if (span < 2 || lane.maxRate > span) return false
      const travel = Math.ceil(range + c.hl - c.front) * lane.maxRate
      if (travel >= lane.run) return false
      if (c.arcRevision === terrain.bedRevision && c.flatArc >= travel) return true
      const cursor = this.cursor,
        p = this.preview
      cursor.part = c.part
      const end = Math.min(lane.run, Math.ceil(travel / span) * span)
      for (let d = 0; d < end; d += span) {
        let station = c.s + d + Math.min(span, end - d) * 0.5
        if (lane.road.ring) {
          if (station >= (outward ? lane.run : 2 * lane.run)) station -= lane.run
        } else if (station >= 2 * lane.half) station -= 2 * lane.half
        lane.sample(station, p, cursor)
        if (!this.tiles.covers(p.x, p.z)) return false
      }
      c.flatArc = end
      c.arcRevision = terrain.bedRevision
      return true
    }
    if (c.clearRoad >= range && c.roadRevision === terrain.bedRevision) return true
    const length = Math.min(run, Math.max(c.clearRoad + 2, range + 20) + c.hl)
    const p = c.position,
      dx = c.forward.x * length,
      dz = c.forward.z * length
    // Include the rear axle. The same proof supplies the suspension
    // samples on a flat stretch, even for a driver braking in alarm.
    const backX = -c.forward.x * c.hl,
      backZ = -c.forward.z * c.hl
    const lo = set(this.min, p.x + Math.min(backX, dx) - 2, 0, p.z + Math.min(backZ, dz) - 2)
    const hi = set(this.max, p.x + Math.max(backX, dx) + 2, 0, p.z + Math.max(backZ, dz) + 2)
    c.clearRoad = 0
    const g = terrain.grid
    const x0 = Math.floor((lo.x - g.x) / g.step),
      x1 = Math.ceil((hi.x - g.x) / g.step),
      z0 = Math.floor((lo.z - g.z) / g.step),
      z1 = Math.ceil((hi.z - g.z) / g.step)
    if (!flatPosts(terrain, x0, z0, x1, z1)) return false
    c.clearRoad = length - c.hl - 2
    c.roadRevision = terrain.bedRevision
    return true
  }

  // A horizontal ray clears a missing deck. Walk the front wheels along
  // the actual lane instead, measuring crossfall and each track separately.
  // Return distance from the bumper to the near end of the failing interval.
  private roadBreak(c: Car, range: number, target: number): number {
    const lane = c.lane,
      cursor = this.cursor,
      p = this.preview,
      f = cursor.forward
    cursor.part = c.part
    const track = c.hw - c.tires * 0.25
    const overhang = c.hl - c.front
    const turnPath = c.turn
    if (!turnPath.lane && !c.steer && !c.offset && !target && !c.bed && this.levelRoad(c, range))
      return Infinity
    let station = c.s,
      offset = c.offset,
      steer = c.steer,
      left = c.bed,
      right = c.bed
    const turn = 0.017 / (STEP * Math.max(3, c.speed))
    const terrain = this.world.terrain
    for (let d = 0; d < range + overhang + 1; d++) {
      if (d && (steer || offset !== target)) {
        const wish = clamp((target - offset) * 0.44, -0.36, 0.36)
        steer += clamp(wish - steer, -turn, turn)
        offset += Math.sin(steer)
      }
      if (turnPath.lane && station >= turnPath.start) turnPath.sample(station, p, cursor)
      else lane.sample(station, p, cursor)
      const cs = steer ? Math.cos(steer) : 1
      station += cursor.rate * cs
      if (!turnPath.lane) {
        if (lane.road.ring) {
          if (station >= (c.s < lane.half ? lane.run : 2 * lane.run)) station -= lane.run
        } else if (station >= 2 * lane.half) station -= 2 * lane.half
      }
      // Test the tile at the *offset* chassis centre. Its padding covers
      // both axles even under lock. The pump survey can differ from a
      // level bed, so keep its off-line tracks on the measured path.
      const adjusting = steer !== 0 || offset !== target
      if (
        !left && !right &&
        (!this.pumped || (!adjusting && !offset)) &&
        this.tiles?.covers(p.x - f.z * offset, p.z + f.x * offset)
      )
        continue
      const sn = steer ? Math.sin(steer) : 0
      const fx = f.x * cs - f.z * sn,
        fz = f.z * cs + f.x * sn
      const x = p.x - f.z * offset + fx * c.front,
        z = p.z + f.x * offset + fz * c.front
      const lx = x + fz * track,
        lz = z - fx * track,
        rx = x - fz * track,
        rz = z + fx * track
      const lf = terrain.height(lx, lz),
        rf = terrain.height(rx, rz)
      const l = this.ground(lx, lz, left + 0.85, lf),
        r = this.ground(rx, rz, right + 0.85, rf)
      const step = d ? 0.21 : 0.21 * c.front + 0.08
      if (
        Math.abs(l - left) > step ||
        Math.abs(r - right) > step ||
        Math.abs(l - r) > 0.31 ||
        this.unsafe(lx, lz, l, lf) ||
        this.unsafe(rx, rz, r, rf)
      )
        return Math.max(0, d - 1 - overhang)
      // During a turn or a lane change the rear tyres cut inside the
      // front tracks. Don't commit to an escape over a missing inside bay.
      if (turnPath.lane || adjusting) {
        const span = c.front + c.rear
        const ax = lx - fx * span,
          az = lz - fz * span,
          bx = rx - fx * span,
          bz = rz - fz * span
        const af = terrain.height(ax, az),
          bf = terrain.height(bx, bz)
        const a = this.ground(ax, az, l + 0.85, af),
          b = this.ground(bx, bz, r + 0.85, bf)
        if (
          Math.abs(a - b) > 0.31 ||
          Math.abs(l + r - a - b) > 0.44 * span ||
          this.unsafe(ax, az, a, af) ||
          this.unsafe(bx, bz, b, bf)
        )
          return Math.max(0, d - 1 - overhang)
      }
      left = l
      right = r
    }
    return Infinity
  }

  private grit(c: Car, hit: RayHit): boolean {
    return (
      hit.kind === 'debris' &&
      hit.mass <= 0.065 &&
      hit.center.y <= c.bed + 0.4 &&
      lengthSq(hit.velocity) <= 0.25
    )
  }

  // A horizontal clearance ray ends in the uphill pavement and sails over
  // a downhill wreck. Follow short chords of the original road, never the
  // deposited rubble. Preserve the actual bumper sweep for this tick.
  private pathHit(c: Car, hit: RayHit, bumper = false): boolean {
    const ray = this.travel,
      survey = this.pumped
    if (!survey || c.onSpan || (bumper && c.clearRoad >= ray.range))
      return this.cast(c, ray, hit, bumper)
    const { origin: p, direction: f, range } = ray
    if (
      c.bed >= 0 &&
      !survey.surveyHeight(p.x, p.z) &&
      !survey.surveyHeight(p.x + f.x * range, p.z + f.z * range)
    )
      return this.cast(c, ray, hit, bumper)
    const chord = this.chord
    chord.ignore = ray.ignore
    const clearance = bumper ? 0.36 : p.y - c.bed
    let d = 0
    if (bumper) {
      d = Math.min(range, 0.16 + c.speed * STEP)
      ray.range = d
      const contact = this.cast(c, ray, hit, true)
      ray.range = range
      if (contact || d === range) return contact
      madd(p, f, d, chord.origin)
    } else set(chord.origin, p.x, survey.surveyHeight(p.x, p.z) + clearance, p.z)
    while (d < range) {
      const next = Math.min(range, d + 6)
      const x = p.x + f.x * next,
        z = p.z + f.z * next,
        y = survey.surveyHeight(x, z) + clearance
      const a = chord.origin
      const axis = set(chord.direction, x - a.x, y - a.y, z - a.z)
      chord.range = Math.sqrt(lengthSq(axis))
      scale(axis, 1 / chord.range, axis)
      if (this.cast(c, chord, hit, false)) {
        hit.distance = d + (hit.distance * (next - d)) / chord.range
        return true
      }
      set(a, x, y, z)
      d = next
    }
    return false
  }

  // A small, settled piece of trim isn't a road closure. Keep the actual
  // bumper contact and look beyond it for a heavier obstruction. The second
  // trace starts at the fragment, outside the car, and ignores just that ID.
  private cast(c: Car, ray: typeof this.travel, hit: RayHit, bumper: boolean): boolean {
    if (!this.world.raycast(ray, hit)) return false
    if (!this.grit(c, hit) || (bumper && hit.distance <= 0.16 + c.speed * STEP)) return true
    const beyond = this.beyond
    const distance = hit.distance
    copy(hit.point, beyond.origin)
    beyond.direction = ray.direction
    beyond.range = ray.range - distance
    beyond.ignore = hit.id
    if (!this.world.raycast(beyond, hit)) return false
    hit.distance += distance
    return !this.grit(c, hit)
  }

  private sameLevel(c: Car, b: Car): boolean {
    // Compare occupied heights, not roof heights or enclosing radii. A
    // rolled truck can still foul the lane; a car under the span cannot.
    const half = b.level ? b.height * 0.5 : b.extent(Y)
    const room = c.height * 0.5 + half + 0.35
    const rise = b.position.y - c.position.y
    if (Math.abs(rise) <= room) return true
    // Approaching drivers on opposite ends of a grade can differ by more
    // than a roof height without being on different decks.
    if (!this.pumped || c.onSpan || b.onSpan || (c.bed >= 0 && b.bed >= 0)) return false
    const a = this.pumped.surveyHeight(c.position.x, c.position.z)
    const end = this.pumped.surveyHeight(b.position.x, b.position.z)
    return Math.abs(rise - (end - a)) <= room
  }

  // Check a swept strip before leaving a blocked lane. On a narrow street
  // that strip can borrow the centre line, but not from oncoming traffic.
  private clearStrip(c: Car, target: number, end: number, zipper = false): boolean {
    const r = c.forward
    const p = c.position
    const forward = end + c.hl
    const sight = forward + (target + c.lane.offset < 0 ? 36 : 0)
    const list = this.query(p, p.x + r.x * sight, p.z + r.z * sight, 14, this.candidates)
    let invite: Car | null = null
    let departing = false
    for (const b of list) {
      if (b === c || (!zipper && b === c.obstacle) || b.buried || !this.sameLevel(c, b)) continue
      const dx = b.position.x - p.x,
        dz = b.position.z - p.z
      const side = dz * r.x - dx * r.z + c.offset
      const half = zipper
        ? b.extent(c.axes[0])
        : Math.abs(b.axes[2].z * r.x - b.axes[2].x * r.z) * b.hl + b.hw
      const ahead = dx * r.x + dz * r.z
      const speed = dot(b.velocity, r)
      // A car already queuing behind cannot catch our front bumper.
      // Still test the sides of a turning or drifting follower.
      if (
        zipper && b.lane === c.lane && b.mode === Mode.Driving && !b.turn.lane &&
        !b.steer && !b.offset && dot(b.forward, r) > 0.99 && ahead < -c.hl - b.hl - 0.4
      )
        continue
      const rear = c.turn.lane
        ? 0.33 * speed + 1.8 * Math.max(0, speed - c.speed)
        : (speed - c.speed) * 1.6
      if (
        ahead <= -c.hl - b.hl - Math.max(2, rear) ||
        ahead >= forward + b.hl + Math.max(0, -speed * 2.5)
      )
        continue
      // Include a car merging into the same opening and the gap swept
      // before our own rear wheels reach the new lane.
      const drift = (b.velocity.z * r.x - b.velocity.x * r.z) * 1.15
      const margin = half + c.hw + 0.32
      const start = ahead < c.hl + b.hl + (c.turn.lane ? 0.5 * end : 5) ? c.offset : target
      if (
        Math.min(side, side + drift) < Math.max(start, target) + margin &&
        Math.max(side, side + drift) > Math.min(start, target) - margin
      ) {
        if (
          !zipper || b.mode !== Mode.Driving || b.lane !== c.turn.lane ||
          b.turn.lane || b.bypass || b.invite || dot(b.forward, r) < 0.99
        )
          return false
        // A driver ahead is leaving this opening. Ask the next one
        // behind to make room, but wait for the actual tail to clear.
        if (ahead > c.hl && ahead + 2.4 * speed > forward + b.hl) {
          departing = true
          continue
        }
        if (invite || -ahead - b.hl - c.hl < 2.5 + speed * (0.22 + speed / 9)) return false
        invite = b
      }
    }
    if (departing) {
      c.invite = invite
      return false
    }
    // A free lane in the vehicle grid may have lost its pavement or
    // acquired a slab. Check both wheel paths before committing or merging.
    const ray = this.travel
    ray.ignore = c.id
    ray.range = forward
    copy(r, ray.direction)
    for (let side = -1; side <= 1; side += 2) {
      const offset = target - c.offset + side * (c.hw - 0.12)
      const x = p.x - r.z * offset,
        z = p.z + r.x * offset
      set(ray.origin, x, c.bed + 0.36, z)
      if (this.pathHit(c, this.hit)) return false
    }
    // A connector already includes the lateral motion; an ordinary
    // rubble pass instead needs the offset controller in the preview.
    if (this.roadBreak(c, end, c.turn.lane ? 0 : target) !== Infinity) return false
    if (zipper) {
      // Check both front corners through the lane divider as well as
      // along the destination. A narrow post can split two clear lanes.
      const turn = c.turn, q = this.preview, axis = this.cursor.forward
      for (let side = -1; side <= 1; side += 2) {
        madd(p, r, c.hl, ray.origin)
        madd(ray.origin, c.axes[0], side * c.hw, ray.origin)
        ray.origin.y = c.bed + 0.48
        for (let i = 1; i <= 4; i++) {
          turn.sample(turn.start + (turn.end - turn.start) * i * 0.25, q, this.cursor)
          const x = q.x + axis.x * c.hl - axis.z * side * c.hw
          const z = q.z + axis.z * c.hl + axis.x * side * c.hw
          const d = set(ray.direction, x - ray.origin.x, 0, z - ray.origin.z)
          ray.range = Math.sqrt(lengthSq(d))
          scale(d, 1 / ray.range, d)
          if (this.pathHit(c, this.hit)) return false
          set(ray.origin, x, ray.origin.y, z)
        }
      }
      c.invite = invite
    }
    return !invite
  }

  private detour(c: Car, left: number, along: number, grip: number): void {
    const obstacle = c.obstacle
    const rubble = c.rubble && c.barrier < c.blocked
    const look = (this.world.tick + c.id) % 9 === 0
    if (!obstacle && !rubble && c.tail === Infinity) {
      c.invite = null
      if (c.bypass && look && this.clearStrip(c, 0, 12)) c.bypass = 0
      return
    }
    // A stranded driver may hide the actual obstruction. Reserve one
    // pull-out behind that driver, not behind every brake lamp in line.
    const gap = Math.min(c.tail, rubble ? c.barrier : c.blocked)
    const road = c.lane.road
    const adjacent = road.lanes[road.lanes[0] === c.lane ? 1 : 0]
    const bias = adjacent ? adjacent.offset - c.lane.offset : -2.58
    // On a divided approach keep enough pavement to pull out from rest.
    // Join the open stream for good instead of weaving back into the tail
    // of the obstruction. Keep warning the original lane while waiting.
    if (
      adjacent &&
      !c.boxed &&
      !c.bypass &&
      !c.steer &&
      !c.offset &&
      !c.entered &&
      c.hl < 3 &&
      c.corner === Infinity &&
      left > gap + 8 &&
      grip > 0.6 &&
      gap > 1 &&
      (gap - 1) ** 2 >= 5.78 * Math.abs(bias) * 2 * c.hl
    ) {
      if (look) {
        c.invite = null
        if (this.merge(c, along, left, grip, true)) return
      }
      const room = Math.max(0, gap - 15.8 - c.speed * 0.23)
      c.limit = Math.min(c.limit, Math.sqrt(10 * grip * room), room * 1.7)
      return
    }
    c.invite = null
    if (gap === c.tail) return
    const span = rubble ? 9 : 2 * obstacle!.hl
    const canPass = !c.boxed && left > gap + span + 12 && (!!adjacent || road.width < 14)
    if (!c.bypass && look && gap > 6 && gap < 22 && canPass) {
      const room = c.hw + (rubble ? c.hw : obstacle!.hw) + 0.42
      const run = gap + span + 3
      // Include the run needed to wind on steering, not just lane width.
      if (
        Math.abs(bias) >= room &&
        gap > room / 0.36 + c.speed * 0.18 &&
        this.clearStrip(c, bias, run)
      ) {
        c.bypass = bias
        c.nextLook = c.clearRoad = 0
      }
    }
    if (c.bypass) c.limit = Math.min(c.limit, c.panic ? 7.8 : 6.1)
    // Never hold two empty car lengths for a failed attempt to borrow
    // the opposing lane. Brake at the obstruction, just as for debris.
    else if (!rubble)
      c.limit = Math.min(c.limit, Math.sqrt(11 * Math.max(0, gap - 1.55 - 0.28 * c.speed)))
  }

  // A green holds the cross street, not the parallel and opposing lanes.
  // Don't turn across another driver's approach, even if the arc is empty
  // at this instant. A stalled car beyond the conflict point doesn't count.
  private conflict(c: Car, cross: Crossing, run: number, sign: number): boolean {
    const f = c.forward,
      p = c.position
    const radius = Math.abs(c.turn.radius)
    const end = run + radius + c.hw
    const reach = end + (sign < 0 ? 38 : 0)
    const list = this.query(p, p.x + f.x * reach, p.z + f.z * reach, 15, this.candidates)
    for (const b of list) {
      if (b === c || b.mode !== Mode.Driving || !this.sameLevel(c, b)) continue
      if (b.turn.lane && b.entered?.signal === cross.signal) return true
      if (b.lane.road !== c.lane.road) continue
      const dx = b.position.x - p.x,
        dz = b.position.z - p.z
      const side = sign * (dz * f.x - dx * f.z)
      if (side < -b.hw || side > radius + b.hw + c.hl) continue
      const along = dx * f.x + dz * f.z
      const speed = dot(b.velocity, f)
      if (along < -b.hl - c.hl - (side > c.hw ? Math.max(0, speed * 1.6) : 0)) continue
      if (along < end + b.hl + Math.max(0, -speed * 3.2)) return true
    }
    return false
  }

  // Test the two swept edges in short chords. A diagonal across the inside
  // of a bend misses wrecks at the apex and can cut through a parked car.
  private clearTurn(c: Car, exit: V3, out: V3): boolean {
    const turn = c.turn,
      f = c.forward,
      ray = this.travel
    const size = Math.abs(turn.radius)
    // An open arc isn't enough: leave room for the whole car and for a
    // vehicle already entering the receiving lane from behind the tangent.
    const right = set(this.normal, -out.z, 0, out.x)
    const list = this.query(exit, exit.x + out.x * 14, exit.z + out.z * 14, 8, this.candidates)
    for (const b of list) {
      if (b === c || b.buried || !this.sameLevel(c, b)) continue
      const dx = b.position.x - exit.x,
        dz = b.position.z - exit.z
      if (Math.abs(dx * right.x + dz * right.z) > c.hw + b.extent(right) + 0.18) continue
      const ahead = dx * out.x + dz * out.z
      const extent = b.extent(out)
      if (ahead > 14 + extent) continue
      if (ahead + extent + Math.max(0, dot(b.velocity, out) * 1.6) > -c.hl) return false
    }
    ray.ignore = c.id
    for (let edge = -1; edge <= 1; edge += 2) {
      const width = edge * c.hw
      const r = turn.radius + width
      set(ray.origin, turn.origin.x + f.z * r, c.bed + 0.46, turn.origin.z - f.x * r)
      for (let i = 1; i <= 4; i++) {
        const t = i * 0.25
        const a = tangent(t),
          b = tangent(1 - t)
        const scale = width / Math.sqrt(a * a + b * b)
        const along = size * (1 - bend(1 - t)),
          side = turn.radius * (1 - bend(t))
        const x = turn.origin.x + f.z * side + f.x * along + (f.z * b + out.z * a) * scale
        const z = turn.origin.z - f.x * side + f.z * along - (f.x * b + out.x * a) * scale
        const d = set(ray.direction, x - ray.origin.x, 0, z - ray.origin.z)
        ray.range = Math.sqrt(lengthSq(d))
        normalize(d, d)
        if (this.pathHit(c, this.hit)) return false
        set(ray.origin, x, ray.origin.y, z)
      }
      copy(out, ray.direction)
      ray.range = 14
      if (this.pathHit(c, this.hit)) return false
    }
    return true
  }

  // Prefer the near turn. On undivided roads the inside lane can also
  // cross an empty opposing stream. Both tangents must land on actual
  // through lanes, never a parking strip, median or return arc.
  private escape(c: Car, cross: Crossing, delta: number, grip: number): boolean {
    const turn = c.turn,
      f = c.forward,
      p = this.preview,
      cursor = this.cursor
    if (c.hl > 3 || c.bypass || c.steer || c.offset || c.corner !== Infinity) return false
    const approach = cross.half + 2.2
    const run = delta - approach
    if (run < 0 || run > 12 || Math.min(c.barrier, c.blocked, c.queue, c.corridor) < run + 0.8)
      return false
    turn.start = c.s + run
    if (turn.start >= (c.s < c.lane.half ? 0 : c.lane.half) + c.lane.run) return false
    cursor.part = c.part
    c.lane.sample(turn.start, turn.origin, cursor)
    copy(f, turn.axis)
    turn.shift = 0
    if (dot(cursor.forward, f) < 0.999999 || cursor.corner !== Infinity) return false
    const startX = turn.origin.x,
      startZ = turn.origin.z
    const street = cross.across,
      road = c.lane.road
    street.sample(cross.station, 0, p, cursor)
    const side = f.x * cursor.forward.z - f.z * cursor.forward.x
    if (Math.abs(side) < 0.999999) return false
    for (let sign = 1; sign >= -1; sign -= 2) {
      if (sign < 0 && (road.width >= 18 || street.width >= 18 || road.lanes[0] !== c.lane)) break
      const outward = side * sign > 0
      const along = outward ? cross.station - street.start : street.end - cross.station
      for (let i = sign > 0 ? street.lanes.length - 1 : 0; i >= 0; i--) {
        const lane = street.lanes[i]
        const radius = sign * approach - lane.offset
        const size = Math.abs(radius)
        if (size < (c.type === Vehicle.Van ? 6 : 5)) continue
        // Have room to unload the brakes before applying steering lock.
        if (c.speed ** 2 > grip * (3.15 * size + 8 * Math.max(0, run - 0.24 * c.speed)))
          continue
        const exit = along + sign * c.lane.offset + size
        if (exit < 0 || exit + 14 > lane.run) continue
        turn.exit = (outward ? 0 : lane.half) + exit
        if (lane.gates.length && lane.crossing(turn.exit, 14)) continue
        lane.sample(turn.exit, p, cursor)
        const x = startX - f.z * radius,
          z = startZ + f.x * radius
        if (
          cursor.corner !== Infinity ||
          Math.abs(p.x - x - f.x * size) > 0.001 ||
          Math.abs(p.z - z - f.z * size) > 0.001 ||
          sign * (f.x * cursor.forward.z - f.z * cursor.forward.x) < 0.999999
        )
          continue
        turn.radius = radius
        turn.end = turn.start + size * 1.6
        set(turn.origin, x, 0, z)
        p.y = c.bed + 0.46
        // A strike on the far crosswalk may leave the near corner open.
        // Test the arc and the receiving lane, not the whole junction.
        const middle = set(this.goal, (startX + p.x) * 0.5, p.y, (startZ + p.z) * 0.5)
        if (
          this.conflict(c, cross, run, sign) ||
          this.corridor(c, middle, f, size * Math.SQRT1_2) < Infinity ||
          this.corridor(c, p, cursor.forward) < 24 ||
          this.incident(p, cursor.forward, c.hw, 24) ||
          !this.clearTurn(c, p, cursor.forward)
        )
          continue
        turn.lane = lane
        if (this.roadBreak(c, turn.end - c.s + 13, 0) !== Infinity) {
          turn.lane = null
          continue
        }
        c.clearRoad = c.nextLook = 0
        c.panic = Math.max(c.panic, 165)
        c.corridor = c.danger = c.barrier = c.queue = c.column = c.relay = Infinity
        c.retreat = 0
        c.breach = c.rubble = false
        return true
      }
    }
    return false
  }

  // A glancing approach can close just one lane. Never borrow an opposing
  // lane or the footway to escape it. Finish on a parallel straight, with
  // braking room before the next stop line and the whole shift clear of
  // the predicted strike even if the driver has to stop halfway.
  private merge(c: Car, along: number, left: number, grip: number, zipper = false): boolean {
    const { lane, turn, position: p, forward: f } = c
    const road = lane.road
    const adjacent = road.lanes[0] === lane ? road.lanes[1] : road.lanes[0]
    if (
      !adjacent || c.hl > 3 || (!zipper && c.speed < 3) || c.bypass || c.steer || c.offset || c.entered
    )
      return false
    const shift = adjacent.offset - lane.offset
    // Peak second derivative of the normalised lateral profile is 5.78.
    // At crawling speed limit the curvature too: the driver cannot turn
    // tighter than a car length, even pulling out from a full stop.
    const curvature = 5.78 * Math.abs(shift)
    const run = Math.max(
      zipper ? Math.sqrt(curvature * 2 * c.hl) : 16,
      c.speed * Math.sqrt(curvature / (3.5 * grip)),
    )
    const sweep = run + (zipper ? 1 : 2)
    const sight = run + c.hl + 4 + c.speed ** 2 / (9 * grip)
    if (lane.gates.length && lane.crossing(c.s, sight)) return false
    const outward = c.s < lane.half
    const part = road.parts[c.part]
    if (
      Math.min(left, outward ? part.end - part.bend - along : along - part.start) < sight ||
      Math.min(c.corridor, c.danger, c.barrier, c.blocked, c.queue, c.tail) < sweep ||
      c.corner !== Infinity
    )
      return false
    for (const cross of road.crossings) {
      const delta = outward ? cross.at - along : along - cross.at
      if (delta > -cross.half - c.hl && delta < sight + cross.half) return false
    }
    // Check the inboard edge as well, rather than threading a mirror
    // through a barely clear centreline. Keep the driver's real sightline.
    const edge = shift - Math.sign(shift) * 1.4
    const q = set(this.goal, p.x - f.z * edge, p.y, p.z + f.x * edge)
    if (
      this.corridor(c, q, f) < Math.max(sight + 12, c.corridor + 12) ||
      this.incident(q, f, c.hw + 1.4, sight)
    )
      return false
    turn.start = c.s
    turn.end = c.s + run
    turn.exit = turn.end + (outward ? 0 : adjacent.half - lane.half)
    turn.shift = shift
    turn.radius = 0
    turn.lane = adjacent
    copy(p, turn.origin)
    copy(f, turn.axis)
    if (!this.clearStrip(c, shift, sweep, zipper)) {
      turn.lane = null
      return false
    }
    c.clearRoad = c.nextLook = 0
    c.corridor = c.warning = c.relay = c.column = Infinity
    return true
  }

  // Momentum exchanged with a moving object is limited by reduced mass.
  // A light piece of trim can take a kick without stopping a bus.
  private strike(c: Car, hit: RayHit): number {
    const closing = dot(hit.velocity, hit.normal) - dot(c.velocity, hit.normal)
    if (closing <= 0) return 0
    const change = closing / (1 + c.mass / hit.mass)
    this.crash(c, hit.point, closing, this.travel.direction, change * c.mass)
    return change
  }

  private blocksLane(hit: RayHit): boolean {
    return (
      hit.kind === 'debris' ||
      hit.kind === 'structure' ||
      hit.kind === 'player' ||
      hit.kind === 'police' ||
      hit.kind === 'tank' ||
      hit.kind === 'prop' ||
      (hit.kind === 'terrain' && this.world.terrain.surface(hit.point.x, hit.point.z) === 'rubble')
    )
  }

  // Keep ordinary red-light queues local. Further down the same straight,
  // look for a driver broadcasting a real obstruction, not just a red lamp.
  // Never feed this distant observation back into the braking chain.
  private queueTail(c: Car, range: number, gate: RailGate | null): number {
    const p = c.position,
      f = c.forward
    const view = this.lastWarning >= this.world.tick - 1 ? SIGHTLINE : range
    const list = this.query(p, p.x + f.x * view, p.z + f.z * view, c.hw, this.candidates)
    let tail = Infinity
    for (const b of list) {
      if (b === c || b.buried) continue
      // See a slow or stopping leader beyond a curved crossing even
      // when the tangent from this bumper would run past its flank.
      if (
        gate &&
        b.mode === Mode.Driving &&
        b.lane === c.lane &&
        !b.turn.lane &&
        b.s > c.s &&
        b.s - c.s < range + b.hl &&
        (b.speed <= 1.1 || b.pedal < -1)
      ) {
        const travel = b.speed <= 1.1 ? 0 : (b.speed * b.speed) / (-2 * b.pedal)
        tail = Math.min(tail, b.s - c.s - c.hl - b.hl + travel)
      }
      const dx = b.position.x - p.x,
        dz = b.position.z - p.z
      const ahead = dx * f.x + dz * f.z
      if (ahead <= 0 || ahead > view + b.radius) continue
      const side = Math.abs(dx * f.z - dz * f.x)
      if (
        side > b.radius + c.hw ||
        side > b.extent(c.axes[0]) + c.hw + 0.15 ||
        !this.sameLevel(c, b)
      )
        continue
      const gap = ahead - b.extent(f) - c.hl
      if (b.mode === Mode.Driving) {
        if (dot(b.forward, f) < 0.8 || b.turn.lane) continue
        if (
          b.warning < Infinity &&
          (b.brake || b.flash || b.speed < 2) &&
          b.lane === c.lane &&
          b.part === c.part &&
          gap < c.column
        )
          c.column = gap
        if (b.speed > 1.1) continue
      }
      if (ahead <= range + b.radius) tail = Math.min(tail, gap)
    }
    return tail
  }

  // Survey an extra 2.5 m on a certified clear straight to amortize the
  // next look without spending any braking reserve. A turn or alarm
  // restores frequent looks; sweep every moving tick inside 3 m.
  private probe(c: Car, gate: RailGate | null): void {
    const tick = this.world.tick
    const calm = !c.panic && !c.turn.lane
    const period = calm ? 24 : 9
    if (c.speed === 0) {
      if (tick < c.nextLook) return
    } else if (c.barrier > 3 && tick < c.nextLook) {
      if (calm && c.barrier === Infinity && !c.steer && c.corner === Infinity) return
      if ((tick + c.id) % period !== 0) return
    }
    // Stagger the initial renewal, not the first contact test.
    const renew = calm && c.nextLook && c.speed && !c.rubble
    c.nextLook = tick + period - ((tick + c.id) % period)
    const ray = this.travel
    let hit = this.hit
    const back = c.axes[2]
    madd(c.position, back, 0.16 - c.hl, ray.origin)
    madd(ray.origin, c.axes[1], 0.36 - c.height * 0.5, ray.origin)
    scale(back, -1, ray.direction)
    const stopping =
      6 + c.speed * (0.38 + c.speed / (this.world.options.light === 'storm' ? 8 : 11))
    ray.range = c.turn.lane && !c.turn.shift ? 3.6 : Math.max(18, stopping)
    ray.ignore = c.id
    // The surface check sees through a queue to the far side of a crossing.
    // Keep physical rays local: they test actual bumper contacts, not fires.
    let range = c.turn.lane ? 8 : ray.range
    // A level, unobstructed run gets at most 7 m before the next look.
    // Reserve an additional full stop from maximum calm cruise on wet
    // asphalt. Even a change of light cannot affect this stretch sooner.
    c.cruising = calm && !c.entered && !c.bypass && !c.offset && !c.steer && !c.skid
    c.queue = c.column = Infinity
    const yielding = c.gate
    c.gate = null
    if (!c.turn.lane && c.lane.road.crossings.length) {
      const lane = c.lane,
        road = lane.road
      const outward = c.s < lane.half
      const along = outward ? road.start + c.s : road.end - (c.s - lane.half)
      for (const cross of road.crossings) {
        let delta = outward ? cross.at - along : along - cross.at
        if (road.ring && delta < -cross.half) delta += lane.run
        if (delta >= 0 && delta - cross.half - c.hl < 30) c.cruising = false
        if (delta > 0 && delta - cross.half - c.hl < stopping + 9) {
          const far = delta + cross.half + c.hl + 2
          range = Math.max(range, Math.min(64, far + c.hl + 8))
          const stop = delta - cross.half - c.hl - 2
          const scene: World & { readonly response?: unknown } = this.world
          if (
            scene.response &&
            c.entered !== cross &&
            (tick + cross.phase) % 1080 < 440 &&
            (yielding === cross || stop >= c.speed * (0.22 + c.speed / 10) - 0.3) &&
            !this.watch.clear(c, far)
          ) {
            c.gate = cross
            c.nextLook = Math.min(c.nextLook, tick + 7)
          }
        }
      }
    }
    // Don't enter an open crossing without a place for the whole vehicle
    // on the far side. Survey the queue, lost pavement and solid barriers
    // on the same cadence as at a junction, not once per car per step.
    let exit = 0
    if (gate) {
      c.cruising = false
      const d = c.lane.ahead(gate, c.s)
      if (d > c.hl && d - c.hl < stopping + 10) {
        exit = d + gate.exit - gate.entry + c.hl + 4
        range = Math.max(range, exit)
      }
    }
    if (exit || (!c.turn.lane && range > ray.range)) {
      c.queue = this.queueTail(c, range, gate)
      if (c.panic) ray.range = range
      else if (c.corner === Infinity) ray.range = Math.max(ray.range, exit)
    }
    // Leave one pull-out length beyond a normal service stop. Don't
    // extend a survey into an intersection, where a shift isn't possible.
    if (c.cruising && c.hl < 3 && c.lane.road.lanes.length > 1) {
      ray.range = Math.max(24, stopping + 12)
      range = Math.max(range, ray.range)
    }
    if (renew && c.cruising && c.clearRoad >= range + 2.5) {
      ray.range += 2.5
      range = Math.max(range, ray.range)
    } else c.cruising = false
    const gap = this.roadBreak(c, range, c.bypass)
    // Nothing past the nearer breach can set the stopping line. Still
    // sweep the full bumper travel for a physical impact on this tick.
    ray.range = Math.min(ray.range, Math.max(gap, c.speed * STEP) + 0.16)
    let found = this.pathHit(c, hit, true) && this.blocksLane(hit)
    // A cracked slab can stand across just one tyre. Widen sight only
    // near an incident, during a pass or while waiting for a pile to shift.
    const incident = c.panic > SIGHT_ALARM || tick <= this.lastIncident || c.danger < Infinity
    if (c.bypass || c.rubble || (c.panic && (incident || c.corridor < 24))) {
      const track = c.hw - 0.12
      for (let side = -1; side <= 1; side += 2) {
        madd(ray.origin, c.axes[0], side < 0 ? -track : 2 * track, ray.origin)
        if (found) ray.range = hit.distance
        const edge = hit === this.hit ? this.edge : this.hit
        if (this.pathHit(c, edge, true) && this.blocksLane(edge)) {
          hit = edge
          found = true
        }
      }
    }
    // Only the closest actual impact can exchange momentum. A tap on
    // trim doesn't request a stop or propagate a closure to other drivers.
    const obstruction = found && !this.grit(c, hit)
    c.barrier = obstruction ? hit.distance - 0.16 : Infinity
    c.breach = gap < c.barrier
    if (c.breach) {
      c.barrier = gap
      // Recheck a failing edge sooner than a clear stretch of tarmac.
      c.nextLook = Math.min(c.nextLook, tick + 5 + (c.id % 4))
    }
    c.rubble = c.breach || (obstruction && (hit.kind === 'debris' || hit.kind === 'terrain'))
    c.cruising &&=
      !c.bed &&
      !c.onSpan &&
      c.level &&
      c.barrier === Infinity &&
      c.queue === Infinity &&
      c.column === Infinity
    if (renew) {
      const speed = Math.max(c.speed, Math.min(c.cruise, c.speed + 2.55 * 0.8))
      const interval = Math.min(48, Math.floor((c.cruising ? 7 : 4.5) / (speed * STEP)))
      c.nextLook = c.breach || c.gate ? Math.min(c.nextLook, tick + interval) : tick + interval
    }
    if (!found || hit.distance - 0.16 > c.speed * STEP) return
    // The continuous shell sweep below also handles parked vehicles.
    if (hit.id === PLAYER_ID && this.isSole(hit.part)) return
    if (c.speed < 0.3) return
    const change = this.strike(c, hit)
    if (change > 2.5 || c.stage) {
      c.mode = Mode.Loose
      c.brake = false
      madd(c.velocity, hit.normal, change, c.velocity)
    } else c.speed = Math.max(0, c.speed - change)
  }

  private allStop(c: Car, cross: Crossing, stop: number, closed: boolean): boolean {
    // Keep the amber decision and the rear-bumper interlock through a trip.
    if (c.entered === cross) return true
    if (c.speed || stop > 0.3) return false
    const tick = this.world.tick
    if (tick > c.lastStop + 1) c.arrived = tick
    c.lastStop = tick
    // A blocked exit loses its place but can still take a surveyed escape.
    // Recheck on the same stagger as escape, never every tick of a queue.
    c.waiting = !closed && c.limit > 0 ? cross : null
    if (
      !c.limit ||
      tick <= cross.signal.until ||
      tick - c.arrived < 22 + 19 * c.caution ||
      (tick + c.id) % 11
    )
      return false
    const far = stop + 2 * cross.half + c.hl + 2
    const p = c.position
    const cars = this.query(p, p.x + c.forward.x * far, p.z + c.forward.z * far, 24, this.candidates)
    return this.watch.clear(c, far, cars, cross)
  }

  // Back only along a straight, intact run, never into a junction or
  // across a bridge joint. Reserve the follower's reaction and braking
  // travel as well as our own. A clear rear bumper alone isn't enough.
  private mirror(c: Car, s: number): number {
    const p = c.position,
      f = c.forward,
      lane = c.lane,
      road = lane.road
    const outward = c.s < lane.half
    const along = outward ? road.start + s : road.end - s
    const part = road.parts[c.part]
    let room = Math.min(10, s, outward ? along - part.start : part.end - part.bend - along)
    for (const cross of road.crossings) {
      const behind = outward ? along - cross.at : cross.at - along
      if (behind > -cross.half) room = Math.min(room, behind - cross.half - 2)
    }
    for (const g of lane.gates) {
      if (c.s >= g.entry - c.hl) room = Math.min(room, c.s - g.exit - 2)
    }
    room -= c.hl
    if (room < 1) return 0
    const back = c.axes[2],
      right = c.axes[0]
    room = Math.min(room, this.corridor(c, p, back) - 3)
    const op = this.operator
    if (op && Math.abs(op.position.y - c.bed) < 1.1)
      room = Math.min(room, sweptGap(p, back, c, op.position, op.velocity, 0.46, 0, 1.3, 0) - c.hl - 0.7)
    if (room < 1 || this.incident(p, back, c.hw, room + c.hl)) return 0
    const list = this.query(p, p.x - 42 * f.x, p.z - 42 * f.z, 9, this.candidates)
    for (const b of list) {
      if (b === c || b.buried || !this.sameLevel(c, b)) continue
      const x = b.position.x - p.x,
        z = b.position.z - p.z
      const behind = -(x * f.x + z * f.z)
      if (behind < 0) continue
      const side = x * right.x + z * right.z
      const drift = dot(b.velocity, right) * 1.2
      const width = c.hw + b.extent(right) + 0.4
      if (Math.min(side, side + drift) > width || Math.max(side, side + drift) < -width) continue
      const speed = Math.max(0, dot(b.velocity, f))
      const reserve = 3 + speed * (0.75 + speed / 8)
      room = Math.min(room, behind - c.hl - b.extent(f) - reserve)
      if (room < 1) return 0
    }
    for (let d = 0; d <= Math.ceil(room); d++)
      if (!this.tiles?.covers(p.x - d * f.x, p.z - d * f.z)) return 0
    const ray = this.travel
    ray.ignore = c.id
    copy(back, ray.direction)
    for (let i = -1; i <= 1; i++) {
      madd(p, back, c.hl - 0.1, ray.origin)
      madd(ray.origin, right, i * (c.hw - 0.1), ray.origin)
      ray.origin.y = c.bed + 0.38
      ray.range = room + 1
      if (this.world.raycast(ray, this.hit)) room = Math.min(room, this.hit.distance - 1)
      if (room < 1) return 0
    }
    return room
  }

  // Sweep the nose along the occupied carriageway, including an escape
  // connector or a steering correction. A running pedestrian can cut in
  // from outside the lane, but can also be clear by the time we get there.
  // Beyond a short prediction trust the last observed course, not an
  // extrapolation across the rest of the district.
  private crossingGap(c: Car, op: OperatorState, range: number): number {
    const lane = c.lane, turn = c.turn, p = this.preview, cursor = this.cursor
    const speed = Math.max(3, c.speed)
    const stride = 1.5
    const wind = (0.017 * stride) / (STEP * speed)
    const width = c.hw + 0.48
    let station = c.s, steer = c.steer, offset = c.offset
    cursor.part = c.part
    for (let d = 0; d <= range; d += stride) {
      if (turn.lane && station >= turn.start) turn.sample(station, p, cursor)
      else lane.sample(station, p, cursor)
      const f = cursor.forward
      const cs = steer ? Math.cos(steer) : 1, sn = steer ? Math.sin(steer) : 0
      const fx = f.x * cs - f.z * sn, fz = f.z * cs + f.x * sn
      const x = op.position.x - p.x + f.z * offset, z = op.position.z - p.z - f.x * offset
      const ahead = x * fx + z * fz - c.hl
      const v = op.velocity
      const closing = Math.min(0, v.x * fx + v.z * fz)
      const time = clamp((d + ahead) / (speed - closing), 0, 1.8)
      const nose = ahead + time * closing
      if (nose >= -0.5 && nose < stride + 0.5) {
        const side = z * fx - x * fz, drift = v.z * fx - v.x * fz
        const first = side + drift * (c.speed < 2 ? 0 : Math.max(0, time - 0.42))
        const last = side + drift * Math.min(1.8, time + (2 * c.hl) / speed)
        if (Math.min(first, last) <= width && Math.max(first, last) >= -width) {
          // Compare the sole with the road here, not with the height of
          // a driver still down the ramp. No priority on another deck.
          const floor = this.ground(p.x - f.z * offset + fx * c.hl,
            p.z + f.x * offset + fz * c.hl, c.bed + 0.8 + 0.21 * (c.hl + d))
          if (Math.abs(op.position.y - floor) < 1.05) return Math.max(0, d + nose)
        }
      }
      station += cursor.rate * stride * cs
      if (!turn.lane) {
        if (lane.road.ring) {
          if (station >= (c.s < lane.half ? lane.run : 2 * lane.run)) station -= lane.run
        } else if (station >= 2 * lane.half) station -= 2 * lane.half
      }
      if (steer || offset !== c.bypass) {
        steer += clamp(clamp((c.bypass - offset) * 0.44, -0.36, 0.36) - steer, -wind, wind)
        offset += stride * Math.sin(steer)
      }
    }
    return Infinity
  }

  private footway(c: Car, op: OperatorState): void {
    const { tick, options } = this.world
    const sample = (c.speed > 0 && c.walker < 5) || (tick + c.id) % 4 === 0
    if (!sample && c.walker === Infinity && !c.glance) return
    const p = c.position
    const dx = op.position.x - p.x, dz = op.position.z - p.z
    // At rest still see the far end of a crossing before pulling out.
    const service = options.light === 'storm' ? 5.4 : 7.6
    const range = Math.max(c.lane.gates.length ? 32 : 16,
      Math.min(54, 12 + c.speed * (0.56 + c.speed / service)))
    const reach = range + c.hl + 11
    if (sample && dx * dx + dz * dz <= reach * reach && op.depth < op.eyeHeight) {
      const gap = this.crossingGap(c, op, Math.min(range, c.following, c.barrier, c.blocked))
      if (gap < Infinity) {
        // A wall, train or another vehicle hides a person, even on a
        // clear survey. Sight from the actual cab, not the trailer centre.
        const ray = this.travel
        ray.ignore = c.id
        madd(p, c.axes[2], c.type === Vehicle.Sedan ? -0.27 : 1.03 - c.hl, ray.origin)
        madd(ray.origin, c.axes[0], c.type === Vehicle.Sedan ? -0.38 : -0.53, ray.origin)
        ray.origin.y += 0.3 * c.height
        const dir = sub(op.position, ray.origin, ray.direction)
        dir.y += op.eyeHeight
        ray.range = Math.sqrt(lengthSq(dir))
        if (ray.range) scale(dir, 1 / ray.range, dir)
        if (dot(dir, c.axes[2]) < 0.2 && (!ray.range || !this.world.raycast(ray, this.hit))) {
          if (c.walker === Infinity) c.yieldAt = tick + Math.round(8 + 0.2 * c.reaction)
          c.walker = gap
          c.seenUntil = tick + 11
          c.look = Math.round(31 * clamp(dot(dir, c.axes[0]) * 1.6, -1, 1))
          // One short pull on the headlamp stalk at the grille warning,
          // independent of the hazard relay that runs once stopped.
          if (
            tick >= c.hornAt && tick >= c.yieldAt - 6 &&
            c.speed > 3 && gap < c.speed * 1.65 + 1.2
          ) {
            const grille = madd(p, c.axes[2], -c.hl, this.goal)
            grille.y = c.bed + 0.68
            this.world.effects.sound('traffic', grille, 0.51, (c.mass > 6 ? 0.78 : 1) + 0.1 * c.caution)
            c.hornAt = tick + 210
            c.dipper = 17
          }
        }
      }
    }
    if (c.walker < Infinity && tick > c.seenUntil) {
      c.walker = Infinity
      c.look = 0
    }
  }

  private drive(c: Car, voltage: Uint8Array | undefined, windGrip: number): void {
    const tick = this.world.tick
    if (c.panic) c.panic--
    if (tick >= c.nextScan) this.scan(c)
    if (c.resumeAt === tick) c.nextLook = 0
    const gate =
      c.lane.gates.length && !c.turn.lane && this.world.railway ? c.lane.crossing(c.s, 62) : null
    if (!c.reverse) this.probe(c, gate)
    if (c.mode !== Mode.Driving) return
    if (this.operator) this.footway(c, this.operator)
    // Find the threat before transferring to the brake, then get eyes
    // back on the road. Someone in the crossing takes precedence.
    if ((c.glance || c.look) && (c.walker < Infinity || tick >= c.lookAt)) {
      if (c.walker === Infinity && tick > c.lookAt + 34) c.look = 0
      if (c.glance !== c.look) {
        c.glance += clamp(c.look - c.glance, -2, 2)
        c.revision++
      }
    }
    // Keep motion, wheels, local following and the entire contact pass at
    // 60 Hz. Only skip decisions already settled by the last road survey.
    if (
      c.cruising &&
      !gate &&
      c.walker === Infinity &&
      !c.panic &&
      c.limit >= c.cruise &&
      !c.obstacle &&
      c.tail === Infinity &&
      c.warning === Infinity &&
      c.relay === Infinity &&
      c.corridor === Infinity &&
      tick > c.sightUntil &&
      c.grip === 1 &&
      windGrip === 1 &&
      c.speed <= c.cruise &&
      !c.dive &&
      !c.pitchRate &&
      !c.brake
    ) {
      c.pedal = Math.min(2.55, (c.cruise - c.speed) * 3)
      c.speed += c.pedal * STEP
      const distance = c.speed * STEP
      c.s += distance
      c.clearRoad -= distance
      c.flatArc = 0
      c.wheel = (c.wheel + distance / c.tires) % TAU
      scale(c.forward, c.speed, c.velocity)
      madd(c.position, c.velocity, STEP, c.position)
      c.revision++
      return
    }
    c.cruising = false
    this.maneuver(c, voltage, windGrip, gate)
  }

  private maneuver(
    c: Car,
    voltage: Uint8Array | undefined,
    windGrip: number,
    gate: RailGate | null,
  ): void {
    const lane = c.lane,
      p = c.position,
      road = lane.road
    const back = c.axes[2]
    const turn = c.turn
    const { tick, options } = this.world
    const outward = c.s < lane.half,
      s = outward ? c.s : c.s - lane.half
    const left = road.ring ? Infinity : lane.run - s
    // A pass needs room to rejoin before the intersection. Otherwise leave
    // the steering straight so the driver can use a surveyed turn instead.
    const traction = (options.light === 'storm' ? 0.71 : 1) * c.grip * windGrip
    const along = outward ? road.start + s : road.end - s
    const approach = gate ? lane.ahead(gate, c.s) : Infinity
    let passRoom = Math.min(left, approach)
    if (
      !turn.lane && !c.reverse &&
      (c.obstacle || c.bypass || c.rubble || c.invite || c.tail < Infinity)
    ) {
      for (const cross of road.crossings) {
        let delta = outward ? cross.at - along : along - cross.at
        if (road.ring && delta < -cross.half) delta += lane.run
        if (delta > -cross.half - c.hl) passRoom = Math.min(passRoom, delta - cross.half)
      }
      this.detour(c, passRoom, along, traction)
    }
    let conflict = tick >= c.reactAt ? c.corridor : Infinity
    if (
      conflict < 45 &&
      conflict > 18 &&
      traction > 0.6 &&
      !turn.lane &&
      (tick + c.id) % 15 === 0 &&
      this.merge(c, along, left, traction)
    )
      conflict = Infinity
    const rush =
      c.panic && !c.facing && c.corridor === Infinity ? 1.27 + 0.32 * (1 - c.caution) : 1
    let target = Math.min(c.limit, c.corner, c.cruise * rush)
    if (tick >= c.sightAt && tick <= c.sightUntil)
      target = Math.min(target, Math.max(c.sightSpeed, c.speed - 0.87 - 0.66 * c.caution))
    if (left < 0.7 + target * target * 0.1)
      target = Math.min(target, Math.sqrt(3.8 * lane.offset + 10 * Math.max(0, left - 0.7)))
    if (turn.lane) {
      target = Math.min(target, turn.speed(c.s, traction), c.cruise)
      if (!turn.shift) {
        const signal = c.entered!.signal
        signal.owner = road
        signal.until = tick + 1
      }
    }
    // Stop for the warning, not just for the train's body. Never try to
    // regain a line already passed. On a late warning with the arm still
    // raised, clear the box if a full-grip stop would finish inside it.
    const braking = (c.mass > 6 ? 7.1 : 8.1 + c.caution * 1.1) * traction
    const walker = tick >= c.yieldAt ? c.walker : Infinity
    if (c.walker < Infinity && tick < c.yieldAt && tick >= c.yieldAt - 6)
      target = Math.min(target, c.speed)
    let railStop = Infinity
    const yielding = c.railHold
    c.railHold = null
    if (gate && !turn.lane) {
      const signal = this.world.railway!.crossings[gate.index]
      const gap = approach / c.rate - c.hl - c.hw * gate.skew
      const exit = approach + gate.exit - gate.entry + c.hl + 2.5
      const blocked = Math.min(c.queue, c.blocked, c.barrier, c.danger, conflict, walker) < exit
      const committed =
        yielding !== gate &&
        !signal.arm &&
        signal.distance > 0 &&
        gap < c.speed * (0.1 + c.speed / (2 * braking))
      if (gap >= 0 && (blocked || signal.occupied || (signal.active && !committed))) {
        railStop = gap - gate.setback - 0.24 - 0.65 * c.caution
        c.railHold = gate
      }
    }
    let priority = Infinity
    for (const cross of road.crossings) {
      if (turn.lane) break
      let delta = outward ? cross.at - along : along - cross.at
      const margin = cross.half + c.hl + 2
      if (road.ring) {
        if (delta < -margin) delta += lane.run
        else if (delta > lane.run - margin) delta -= lane.run
      }
      if (delta < -margin || delta > margin + 42) {
        if (c.entered === cross) c.entered = null
        continue
      }
      if (delta < 0 && c.entered !== cross) continue
      const stop = delta - margin
      const signal = cross.signal
      const clear = tick > signal.until || signal.owner === road
      const hazard = Math.min(c.danger, c.barrier, c.blocked, c.relay, conflict)
      const backedUp = Math.min(c.queue, railStop, walker) < delta + cross.half + c.hl + 2.5
      if (c.gate === cross) priority = stop
      const closed = backedUp || hazard < delta + margin + 13 || c.column < delta + margin + 60
      let green: boolean
      if (voltage && voltage[signal.feed] < 48) {
        green = this.allStop(c, cross, stop, closed)
        // Hold the pedal through the observation interval. Residual centimetres
        // to the line must not restart a stopped car or reset its arrival.
        if (!green && c.lastStop === tick) target = 0
      } else green = c.gate !== cross && (tick + cross.phase) % 1080 < 440
      // Look for a way out *before* joining the back of the dead lane.
      // A distant danger may justify turning but not holding up the box.
      if (
        (closed || conflict < delta + margin + 32) &&
        walker === Infinity &&
        !c.reverse &&
        green &&
        clear &&
        stop <= 10 &&
        (tick + c.id) % 11 === 0 &&
        this.escape(c, cross, delta, traction)
      ) {
        c.entered = cross
        signal.owner = road
        signal.until = tick + 1
        conflict = Infinity
        target = Math.min(target, turn.speed(c.s, traction))
        break
      }
      if (stop >= -0.5 && closed) {
        const room = Math.max(0, stop - c.speed * (0.42 + c.caution * 0.28))
        if (c.entered === cross) c.entered = null
        target = Math.min(target, Math.sqrt(10 * room), 2 * room)
        continue
      }
      // Decide on amber only once. Reconsidering the stopping distance
      // mid-brake can send a yielding car surging through a red light.
      if (clear && (c.entered === cross || (green && stop <= (c.speed * c.speed) / 14 + 0.3))) {
        c.entered = cross
        signal.owner = road
        signal.until = tick + 1
      } else if (!green || !clear) {
        const room = Math.max(0, stop - c.speed * 0.33)
        target = Math.min(target, Math.sqrt(11 * room), 2 * room)
      }
    }
    if (c.danger < Infinity) {
      const room = Math.max(0, c.danger - 4 - c.caution * 5 - c.speed * 0.52)
      target = Math.min(target, Math.sqrt(10 * room), 1.6 * room)
    }
    const standoff = 6 + 5 * c.caution
    let demand = Infinity
    if (conflict < Infinity) {
      // Once inside the stopping envelope, feed forward the deceleration
      // needed at the tyres. A speed servo alone crawls for several seconds
      // over the last metre. Retreat doesn't buy permission to creep back.
      const room = conflict - standoff - c.retreat
      target = Math.min(target, Math.max(c.approachSpeed, c.speed - 1.2))
      const safe = (7 + 1.5 * c.caution) * traction * Math.max(0, room - 0.21 * c.speed)
      if (room < 0.12) target = 0
      else target = Math.min(target, Math.sqrt(safe))
      if (c.speed && c.speed ** 2 >= safe)
        demand = -(c.speed ** 2) / (2 * Math.max(0.01, room - 0.05))
    } else if (c.corridor < 33 && tick >= c.reactAt - 6) {
      // Lift before transferring to the brake.
      target = Math.min(target, c.speed)
    }
    const stopAt = Math.min(turn.lane ? Infinity : railStop, walker - 1.45 - 0.8 * c.caution)
    if (stopAt < Infinity) {
      // Service braking follows the available road grip. Keep the actual
      // tyre and pedal limits below even if a late closure demands more.
      const safe = (7.2 - 1.6 * c.caution) * traction * Math.max(0, stopAt - 0.23 * c.speed)
      target = stopAt < 0.12 ? 0 : Math.min(target, Math.sqrt(safe))
      if (c.speed && c.speed ** 2 >= safe)
        demand = Math.min(demand, -(c.speed ** 2) / (2 * Math.max(0.01, stopAt - 0.05)))
    }
    if (c.barrier !== Infinity) {
      // Keep a reserve for actuator lag. If the edge opens under a moving
      // bumper, tyre grip still limits the stop; never clamp displacement.
      const reserve = c.breach ? 1.8 + c.caution : 0.88 + 0.72 * c.caution
      const room = c.barrier - reserve
      const safe = (8 + 2 * c.caution) * traction * Math.max(0, room - c.speed * 0.24)
      if (room < 0.12) target = 0
      else target = Math.min(target, Math.sqrt(safe))
      if (c.speed && c.speed ** 2 >= safe)
        demand = Math.min(demand, -(c.speed ** 2) / (2 * Math.max(0.01, room - 0.05)))
    }
    // Publish only firsthand trouble or a bounded same-lane relay. A light
    // phase or distant column alone cannot keep a warning circulating.
    c.warning =
      turn.lane || c.bypass
        ? Infinity
        : Math.min(c.barrier, c.danger, c.blocked, c.relay, conflict, priority, walker)
    if (c.warning < Infinity) this.lastWarning = tick
    // Reacquire the opening before leaving a physical stop. A single
    // clear ray through moving wreckage isn't permission to launch. The
    // following cars react to actual movement, not this driver's timer.
    if (!c.speed && !c.reverse && !turn.lane) {
      if (!target && (c.barrier < Infinity || c.obstacle || c.gate || stopAt < Infinity))
        c.resumeAt = tick + Math.round(0.55 * c.reaction)
      else if (tick < c.resumeAt) target = 0
    }
    let reverse = 0
    if (
      !c.speed &&
      !target &&
      conflict < standoff &&
      c.retreat < 9 &&
      s < lane.run &&
      !c.entered &&
      !turn.lane &&
      !c.offset &&
      !c.steer &&
      !c.bypass &&
      !c.bed &&
      c.level &&
      !c.onSpan &&
      c.corner === Infinity &&
      traction > 0.6
    ) {
      if (tick >= c.mirror) {
        c.backingRoom = this.mirror(c, s)
        c.mirror = tick + (c.backingRoom ? 7 : 18)
      }
      if (c.flash > 15 || c.reverse) {
        const room = Math.min(9 - c.retreat, c.backingRoom - 0.8)
        reverse = Math.min(4.8 - 1.2 * c.caution, Math.sqrt(2 * braking * Math.max(0, room)))
      }
    } else c.mirror = c.backingRoom = 0
    let accel: number
    if (reverse || c.reverse) {
      const old = c.reverse
      const drive = clamp(18 * STEP - c.pedal, 0, 3 * traction)
      c.reverse += clamp((reverse - old) / STEP, -braking, drive) * STEP
      if (old <= braking * STEP && reverse < 0.04) c.reverse = 0
      accel = (old - c.reverse) / STEP
      c.retreat += c.reverse * STEP
      c.backingRoom -= c.reverse * STEP
      c.nextLook = c.clearRoad = 0
    } else {
      // Keep pressure on the pedal through a panic stop. The ordinary
      // cruise servo can take over a second to coast the last 2 m/s,
      // stranding the driver in neutral under the descending foot.
      const old = c.speed
      const drive = (c.panic && c.corridor === Infinity ? 4.9 - c.caution : 2.55) * c.grip * windGrip
      if (!c.limit && (c.relay < Infinity || c.railHold) && old < 1.2)
        demand = Math.min(demand, -Math.min(2.6, old / STEP))
      const requested = Math.min(
        demand,
        !target && conflict < standoff ? -old / STEP : (target - old) * 3,
      )
      // Hydraulic pressure rises over several steps, faster for a sudden
      // obstruction. Releasing the brake is quicker than taking up drive.
      const apply = requested < -6 ? 52 + 14 * c.caution : 24
      const release = c.pedal < 0 ? 36 : 14
      accel = clamp(clamp(requested, c.pedal - apply * STEP, c.pedal + release * STEP), -braking, drive)
      c.speed = Math.max(0, old + accel * STEP)
      if (!c.speed || (c.speed < 0.04 && target < 0.04 && old <= braking * STEP)) {
        c.speed = 0
        accel = -old / STEP
      } else if (!old) c.movedAt = tick
    }
    c.pedal = c.speed || c.reverse ? accel : 0
    // Pulse the paired rear lamps from the moment this driver comes to
    // rest. The brake remains applied through the dark half of the cycle.
    if (c.speed < 1 && target < 0.7 && Math.min(c.warning, c.column) < Infinity) c.flash++
    else c.flash = 0
    const brake = c.flash ? c.flash % 42 < 24 : accel < -1.08 || target < 0.7
    if (brake || c.flash) {
      if (c.brakedAt === -Infinity) c.brakedAt = tick
    } else c.brakedAt = -Infinity
    if (c.brake !== brake) {
      c.brake = brake
      c.revision++
    }
    if (accel < -braking * 0.88 && c.speed > 5) {
      if (!c.skid) {
        const at = madd(p, back, c.rear, this.goal)
        madd(at, c.axes[1], 0.055 - c.height * 0.5, at)
        const surface = this.world.terrain.surface(at.x, at.z)
        const grit =
          !c.onSpan && (surface === 'earth' || surface === 'rubble' || surface === 'sand')
        if (tick >= c.nextSkid) {
          const speed = clamp((c.speed - 5) / 11, 0, 1)
          this.world.effects.sound(
            'skid',
            at,
            (0.26 + 0.46 * speed) * (grit ? 0.52 : 1),
            (c.mass > 6 ? 0.73 : 0.91) + speed * 0.25,
          )
          c.nextSkid = tick + 108
        }
        // On wet pavement the rear treads shed water at their own
        // contacts. A skid can still pick up grit on loose ground.
        if (!c.axleDepth && (grit || this.world.options.light !== 'storm')) {
          this.world.effects.burst('dust', at, grit ? 0.32 : 0.13, back)
          if (grit) this.world.effects.burst('chips', at, 0.14, back)
        }
      }
      c.skid = 15
    } else if (c.skid) c.skid--
    this.suspension(c, accel)
    if (
      !c.bedEdited &&
      !c.onSpan &&
      c.speed === 0 &&
      !c.reverse &&
      !c.skid &&
      !lengthSq(c.velocity) &&
      (tick + c.id) % 5 !== 0
    )
      return
    this.advance(c, s)
  }

  private advance(c: Car, s: number): void {
    const lane = c.lane,
      turn = c.turn
    const distance = (c.speed - c.reverse) * STEP
    let advance = distance
    if (c.steer || c.offset || c.bypass) {
      const steer = clamp((c.bypass - c.offset) * 0.44, -0.36, 0.36)
      c.steer += clamp(steer - c.steer, -0.017, 0.017)
      if (c.steer) {
        c.offset += distance * Math.sin(c.steer)
        advance *= Math.cos(c.steer)
      }
      // Proportional steering approaches centre asymptotically. Once the
      // remaining correction is sub-millimetre, release the turn interlock.
      if (!c.bypass && Math.abs(c.offset) < 0.0005 && Math.abs(c.steer) < 0.0005)
        c.steer = c.offset = 0
    }
    const travel = advance * c.rate
    if (c.flatArc) c.flatArc = turn.lane || travel < 0 ? 0 : Math.max(0, c.flatArc - travel)
    c.s += travel
    if (turn.lane) {
      if (c.s >= turn.end) {
        c.lane = turn.lane
        c.s = turn.exit + c.s - turn.end
        turn.lane = null
        c.entered = null
        c.nextLook = c.nextScan = 0
      }
    } else if (lane.road.ring) {
      if (s + travel >= lane.run) c.s -= lane.run
    } else if (c.s >= 2 * lane.half) c.s -= 2 * lane.half
    c.barrier -= advance
    c.walker -= advance
    c.danger -= advance
    c.corridor -= advance
    c.queue -= advance
    c.column -= advance
    c.warning -= advance
    c.clearRoad =
      c.steer || c.offset || turn.lane || c.reverse ? 0 : Math.max(0, c.clearRoad - advance)
    c.wheel = (c.wheel + distance / c.tires) % TAU
    const g = this.goal
    // The certified run ends short of the first bend, segment boundary
    // or return. Retain the driver's basis, but project the new station
    // from the survey (not accumulated velocity) for identical wheel paths.
    if (c.clearRoad > 0 && !c.bed && !c.onSpan && c.level) {
      const road = lane.road
      const outward = c.s < lane.half
      const along = outward ? road.start + c.s : road.end - (c.s - lane.half)
      const part = road.parts[c.part]
      part.project(along, outward ? lane.offset : -lane.offset, g)
      this.seat(c, g, outward ? part.yaw : part.yaw + Math.PI, 0, 0)
      return
    }
    const yaw = turn.lane && c.s >= turn.start ? turn.sample(c.s, g, c) : c.lane.sample(c.s, g, c)
    if (c.offset) {
      g.x -= c.offset * c.forward.z
      g.z += c.offset * c.forward.x
    }
    const heading = yaw + c.steer
    // On unbroken district asphalt, stagger the four outboard suspension
    // samples. A change under the centre, including sea, is never skipped.
    const certified =
      c.bed === 0 && !c.onSpan && (c.clearRoad > 0 || (c.level && this.tiles?.covers(g.x, g.z)))
    const floor = certified ? 0 : this.world.terrain.height(g.x, g.z)
    if (
      certified ||
      (this.district &&
        !this.pumped &&
        !c.bedEdited &&
        !c.breach &&
        c.bed === 0 &&
        !c.panic &&
        (this.world.tick + c.id) % 5 !== 0 &&
        floor === 0)
    )
      this.seat(c, g, heading, 0, 0)
    else this.grade(c, g, heading, floor)
  }

  // Run one closing impact through the common queue. Resting wheels and
  // sequential contact corrections never generate secondary damage waves.
  private crash(c: Car, at: V3, speed: number, direction: V3, impulse = 0, other?: Car): void {
    // A foot can throw a car into another vehicle inside the original
    // contact cooldown. Suppress re-solving that pair, not the new strike.
    if (speed < 4.1 || (c.contact && (!other || c.lastPartner === other.id))) return
    c.contact = 15
    c.lastPartner = other?.id ?? 0
    if (other) {
      other.contact = 15
      other.lastPartner = c.id
    }
    const heavy = Math.sqrt(c.mass)
    const work = other
      ? (speed * speed * 2 * other.mass) / (c.mass + other.mass)
      : impulse
        ? (speed * impulse) / c.mass
        : speed * speed
    const strength = Math.min(1.25, 0.049 * Math.sqrt(work * heavy))
    this.world.effects.burst('sparks', at, strength)
    this.world.effects.sound('crash', at, strength, c.type === Vehicle.Sedan ? 1.08 : 0.84)
    this.world.damage.enqueue(
      {
        kind: 'kinetic',
        source: c.id,
        from: at,
        direction,
        radius: 1.34,
        amount: Math.min(52, work * (other ? 0.105 * c.mass : 0.082 * heavy)),
        groundCoupling: 0,
        impulse,
      },
      c.cause,
    )
    const absorbed = Math.sqrt(work)
    if (absorbed > 3) {
      const arm = sub(at, c.position, this.goal)
      const roof = dot(arm, c.axes[1]) > c.height * 0.25 && dot(direction, c.axes[1]) > 0.5
      const atZ = dot(arm, c.axes[2])
      // Contacts at the exact ends of a rail can project a few ulps
      // beyond the cabin after rotation back into local coordinates.
      const station = roof && c.type === Vehicle.Sedan ? clamp(atZ, -1.15, 1.35) : atZ
      this.dent(c, (absorbed - 3) * 2.05, false, station, roof, dot(arm, c.axes[0]))
    }
  }

  // The contact velocity includes the spin acquired at earlier stations.
  // Charge translation AND rotation for the proposed impulse. exchange
  // can reject part or all of it if the local faces have already unloaded.
  private current(c: Car, flow: Hydraulics, arm: V3, depth: number, tread: boolean): number {
    const water = this.water
    const slip = cross(c.spin, arm, this.diff)
    const vx = slip.x + c.velocity.x,
      vz = slip.z + c.velocity.z
    set(slip, water.vx - vx, 0, water.vz - vz)
    const speed2 = lengthSq(slip)
    const point = this.point
    point.impulse = point.deltaVX = point.deltaVZ = 0
    if (!speed2) return 0
    const speed = Math.sqrt(speed2)
    scale(slip, 1 / speed, slip)
    // Project the tread or its share of the shell normal to the flow.
    // The five shell stations together represent one hull, not five.
    const [right, up, back] = c.axes
    const width = tread ? 0.8 * c.tires : 2 * c.hw
    const length = tread ? 2 * c.tires : 2 * c.hl
    const face =
      Math.abs(dot(slip, right)) * length +
      Math.abs(dot(slip, back)) * width +
      Math.abs(dot(slip, up)) * length
    const column = (RHO * depth) / (tread ? 1 : 5)
    const fluid = column * width * length
    const body = c.mass * this.effectiveMass(c, arm, slip)
    const j = Math.min(
      0.55 * column * face * speed2 * STEP,
      (speed * body * fluid) / (body + fluid),
    )
    const work = j * (slip.x * vx + slip.z * vz + (0.5 * j) / body)
    const share = flow.exchange(
      c.position.x + arm.x,
      c.position.z + arm.z,
      j * slip.x,
      j * slip.z,
      work,
    )
    if (!share) return 0
    const accepted = j * share
    const dv = accepted / c.mass
    point.impulse = accepted
    point.deltaVX = slip.x * dv
    point.deltaVZ = slip.z * dv
    c.waterImpulse += accepted
    c.velocity.x += point.deltaVX
    c.velocity.z += point.deltaVZ
    madd(c.spin, this.impulse, dv, c.spin)
    // A car braking in a pool retains the cause of its flight. Only
    // current doing positive work on the car can own a subsequent crash.
    return accepted * (slip.x * vx + slip.z * vz + (0.5 * accepted) / body)
  }

  // Probe before the route solver and the parked/resting shortcuts. Each
  // tyre carries only the strip below the sill. Above it, integrate the
  // centre and four ends of the shell, with the same rails as support().
  private flood(c: Car, flow: Hydraulics, account: FloodAccount, half: number): boolean {
    const p = c.position,
      [right, up, back] = c.axes
    const axles = specs[c.type].axles
    const wheels = axles.length * 2
    const track = c.hw - c.tires * 0.25
    const clearance = c.clearance
    const roof = up.y < 0
    const rail = roof && c.type === Vehicle.Sedan
    const tail = c.type === Vehicle.Tanker ? 0.48 : 0.31
    const along = dot(c.velocity, back)
    const top = p.y + half
    const water = this.water
    const active = account.active
    const point = this.point
    const terrain = this.world.terrain
    const vx = c.velocity.x,
      vz = c.velocity.z
    let submerged = true,
      strongest = 0,
      unload = 0
    for (let i = -wheels; i < 5; i++) {
      const tread = i < 0
      const side = i ? (i & 1 ? -1 : 1) * (tread ? track : rail ? 0.804 : c.hw) : 0
      let end = 0
      if (tread) end = axles[(i + wheels) >> 1]
      else if (i) end = i <= 2 ? (rail ? -1.15 : -c.hl) : rail ? 1.35 : c.hl
      const height = tread
        ? (roof ? clearance : 0) - c.height * 0.5
        : roof
          ? c.height * 0.5
          : clearance - c.height * 0.5
      const y = p.y + side * right.y + height * up.y + end * back.y
      if (y >= flow.high) {
        submerged = false
        continue
      }
      const dx = side * right.x + height * up.x + end * back.x,
        dz = side * right.z + height * up.z + end * back.z
      const x = p.x + dx,
        z = p.z + dz
      if (!flow.sample(x, z, water) || water.level <= y || !water.depth) {
        submerged = false
        continue
      }
      if (water.level < top) submerged = false
      // Intersect the actual strip with the liquid above its local support.
      // A compressed tread cannot exchange through a deck, nor can a strip
      // buried in new fill be translated up to ride on top of the fill.
      const bed = water.level - water.depth
      let deck = this.world.structures.supportHeight(x, z, y + 0.1)
      if (this.decks.length) deck = Math.max(deck, this.deck(x, z, y + 0.1))
      const support = Math.max(bed, deck)
      const bottom = Math.max(y, support)
      const layer =
        Math.min(water.level, top, y + (tread ? clearance : c.height - clearance)) - bottom
      if (layer <= 0) {
        submerged = false
        continue
      }
      const depth = water.level - bottom
      const first = !c.axleDepth && !c.bellyDepth
      if (depth > Math.max(c.axleDepth, c.bellyDepth)) c.contactY = bottom
      if (tread) c.axleDepth = Math.max(c.axleDepth, depth)
      else c.bellyDepth = Math.max(c.bellyDepth, depth)
      const fill = layer / (c.height * (tread ? wheels : 5))
      const arm = set(this.lever, dx, bottom + layer * 0.5 - p.y, dz)
      const gain = this.current(c, flow, arm, layer, tread)
      // A falling wreck can receive a large impulse in the original sea.
      // Classify the bearing, not a high corner of the wreck. The pumped
      // carriageway has no resting sea even where it lies below chart zero.
      const datum = terrain instanceof CraterField ? terrain.waterCeiling : terrain.water(x, z)
      point.id = c.id
      point.tick = this.world.tick
      point.kind = tread ? 'axle' : 'belly'
      point.station = tread ? i + wheels : i
      point.x = x
      point.y = bottom
      point.z = z
      point.depth = depth
      point.supportY = support
      point.datum = datum === -Infinity ? null : datum
      point.belowDatum = bottom < datum
      point.grounded = c.seated
      const sea = support < datum && (!this.pumped || terrain.water(x, z) !== -Infinity)
      point.overtopping = sea ? null : deck > bed ? 'deck' : 'land'
      point.source = water.source
      point.instigator = water.instigator
      if (
        first ||
        point.impulse > active.point.impulse ||
        (point.impulse === active.point.impulse && depth > active.point.depth)
      )
        Object.assign(active.point, point)
      if (depth > this.deepest.depth) Object.assign(this.deepest, point)
      if (
        point.grounded &&
        point.overtopping &&
        (point.impulse > this.peakOvertopping.impulse ||
          (point.impulse === this.peakOvertopping.impulse && depth > this.peakOvertopping.depth))
      )
        Object.assign(this.peakOvertopping, point)
      if (gain > strongest && water.instigator) {
        strongest = gain
        c.cause.id = 0
        c.cause.instigator = water.instigator
      }
      // Hydrostatic support cannot float a flooded car. Full submersion
      // displaces 0.57 of its weight, biased towards the lighter tail.
      const lift = (0.57 + Math.sign(end) * tail) * fill
      unload += lift
      this.effectiveMass(c, arm, Y)
      const descent = -c.velocity.y - dot(c.spin, this.torque)
      const dv = lift * GRAVITY * STEP + descent * 0.033 * fill
      c.velocity.y += dv
      madd(c.spin, this.impulse, dv, c.spin)
      // The rolling tyre cuts the free surface before the body gets wet.
      // Use one real tread per spray pulse; film and buried wheels cannot
      // throw a wake. A wash over the panels removes fines, never damage.
      if (
        first &&
        tread &&
        c.mode === Mode.Driving &&
        c.speed > 2 &&
        depth < c.tires &&
        (this.world.tick + c.id) % 8 === 0
      ) {
        const at = set(this.impact, x, water.level, z)
        this.world.effects.burst('splash', at, Math.min(0.36, c.speed * layer * 0.42), back)
      }
      if (!tread && c.dust && layer > c.height * 0.5) {
        c.dust = 0
        c.revision++
      }
      if (!tread && !c.wet) {
        c.wet = true
        const at = set(this.impact, p.x + dx, water.level, p.z + dz)
        const speed = Math.max(0, descent + water.rise)
        if (speed > 0.5) {
          this.world.effects.burst('splash', at, clamp(0.085 * speed, 0.12, 2.1))
          this.world.effects.sound('splash', at, Math.min(0.85, speed * 0.14))
        }
      }
    }
    if (!c.axleDepth && !c.bellyDepth) return false
    // Signed m/s from accepted current alone, before tyres, steering or
    // collisions react. Scalar kN·s sums magnitudes, not the net vector.
    active.contactY = c.contactY
    active.axleDepth = c.axleDepth
    active.bellyDepth = c.bellyDepth
    active.impulse = c.waterImpulse
    active.deltaVX = c.velocity.x - vx
    active.deltaVZ = c.velocity.z - vz
    account.impulse += active.impulse
    account.deltaVX += active.deltaVX
    account.deltaVZ += active.deltaVZ
    const peak = account.peak
    if (stronger(active, peak)) {
      peak.contactY = active.contactY
      peak.axleDepth = active.axleDepth
      peak.bellyDepth = active.bellyDepth
      peak.impulse = active.impulse
      peak.deltaVX = active.deltaVX
      peak.deltaVZ = active.deltaVZ
      Object.assign(peak.point, active.point)
    }
    c.wet = c.bellyDepth > 0
    // Brake and side grip fall as the tread floods. Loose contacts also
    // lose normal load directly from the lift above, including on a deck.
    c.grip = 1 - 0.52 * Math.min(1, c.axleDepth / c.tires)
    if (
      c.mode === Mode.Driving &&
      c.axleDepth < c.tires &&
      c.bellyDepth < c.tires &&
      c.waterImpulse < c.mass * GRAVITY * STEP * (1 - unload) * 0.57 * c.grip
    ) {
      // The road can still react the side load. Retain longitudinal drag
      // in the driveline; don't abandon a route for a thin passing sheet.
      const push = along - dot(c.velocity, back)
      if (c.reverse) c.reverse = Math.max(0, c.reverse - push)
      else c.speed = Math.max(0, c.speed + push)
      c.grip *= 1 - unload
      set(c.spin, 0, 0, 0)
    } else {
      if (c.mode !== Mode.Loose) c.quiet = 0
      c.mode = Mode.Loose
    }
    return submerged
  }

  // Quiet water keeps the original end response. Never apply a second,
  // uncharged drag at a disturbed column missed by the physical contacts.
  private immerse(c: Car): boolean {
    const p = c.position,
      [x, y, z] = c.axes,
      v = c.velocity,
      w = c.spin
    let wet = false,
      damping = 0,
      submerged = true
    for (let end = -1; end <= 1; end += 2) {
      const along = end * c.hl * 0.73
      const a = madd(p, z, along, this.impact)
      const water = this.level(a.x, a.z)
      const depth = water - a.y + Math.abs(y.y) * c.height * 0.5 + Math.abs(x.y) * c.hw
      if (depth < c.height) submerged = false
      if (depth <= 0) continue
      const hydraulics = this.world.hydraulics
      if (hydraulics?.active && hydraulics.sample(a.x, a.z, this.water)) {
        submerged = false
        continue
      }
      // Preserve the quiet-sea splash and lamp threshold, not a step
      // change in resistance at that depth.
      if (!wet && depth >= 0.18) {
        wet = true
        if (!c.wet) {
          a.y = water
          this.world.effects.burst('splash', a, clamp(Math.sqrt(lengthSq(v)) * 0.085, 0.42, 2.1))
          this.world.effects.sound('splash', a, 0.85)
        }
      }
      const fill = Math.min(1, depth / c.height)
      const tail = c.type === Vehicle.Tanker ? 0.48 : 0.31
      const lift = (0.57 + end * tail) * GRAVITY * STEP * fill * 0.5
      const drag = 0.006 * Math.min(1, depth / 0.18) + fill * 0.0105
      const arm = scale(z, along, this.lever)
      arm.y -= 0.5 * c.height * (1 - fill)
      const flow = cross(w, arm, this.diff)
      const dv = set(
        this.impulse,
        -(flow.x + v.x) * drag,
        lift - (flow.y + v.y) * drag,
        -(flow.z + v.z) * drag,
      )
      madd(v, dv, 1, v)
      const pitch = dot(cross(arm, dv, this.torque), x)
      madd(w, x, (3 * pitch) / (c.hl * c.hl + 0.25 * c.height * c.height), w)
      damping += 0.0145 * fill
    }
    c.wet = wet
    if (wet) scale(w, 1 - damping, w)
    return submerged
  }

  // Load the front and back independently. A wall ending halfway along a
  // van can turn it out into the street; it doesn't shelter the whole lane.
  // Return the fraction of tyre grip still available for driving/braking.
  private wind(c: Car, s: Readonly<Spout>): number {
    const air = this.air
    if (!sampleSpout(s, c.position, air) || lengthSq(air) < 8 ** 2) return 1
    const [right, up, back] = c.axes
    const force = set(this.force, 0, 0, 0)
    const moment = set(this.moment, 0, 0, 0)
    const ray = this.local
    const sedan = c.type === Vehicle.Sedan
    // Cd times projected square metres per half. The sedan's boot and
    // bonnet only intercept part of the broadside; the tank is rounded.
    const side = c.hl * c.height * (sedan ? 0.89 : c.type === Vehicle.Tanker ? 0.74 : 1.14)
    const end = c.hw * c.height * (sedan ? 0.32 : 0.68)
    const plan = 2 * c.hw * c.hl
    const camber = sedan ? 0.48 : c.type === Vehicle.Tanker ? 0.12 : 0.26
    for (let i = -1; i <= 1; i += 2) {
      const arm = scale(back, i * c.hl * 0.5, this.lever)
      const at = madd(c.position, arm, 1, ray.origin)
      // Sample the stream separating at the upper shoulder. Its resultant
      // acts closer to the belt line than the high lip of the roof.
      madd(at, up, up.y * c.height * 0.36, at)
      if (!sampleSpout(s, at, air) || at.y <= this.level(at.x, at.z)) continue
      // Trace the incoming boundary layer, not a line to the eye or down
      // into the road. Re-open the wake as soon as a real bay gives way.
      const horizontal = air.x * air.x + air.z * air.z
      if (horizontal > 1) {
        const k = -1 / Math.sqrt(horizontal)
        set(ray.direction, air.x * k, 0, air.z * k)
        ray.range = 22
        if (this.world.raycast(ray, this.hit, 'architecture')) {
          const t = this.hit.distance / ray.range
          scale(air, 0.18 + 0.82 * t * t, air)
        }
      }
      // Suction peaks at the windward roof edge. Evaluate the relative
      // air velocity at that lever, including the rotation of a tumbling car.
      const edge = (-0.08 * c.hw * dot(air, right)) / Math.sqrt(1 + lengthSq(air))
      madd(arm, up, c.height * 0.06, arm)
      madd(arm, right, edge, arm)
      sub(air, c.velocity, air)
      sub(air, cross(c.spin, arm, this.diff), air)
      const x = dot(air, right),
        y = dot(air, up),
        z = dot(air, back)
      const speed = Math.sqrt(lengthSq(air))
      // Bluff-body pressure on the three faces plus camber lift normal
      // to the flow. Crushed roofs lose lift but still catch the updraft.
      const lift = (plan * (camber * x * x + 0.06 * z * z)) / ((1 + speed * speed) * (1 + c.stage))
      const f = scale(right, x * (side * Math.abs(x) - lift * y), this.diff)
      madd(f, up, 1.1 * plan * y * speed + lift * (x * x + z * z), f)
      madd(f, back, z * (end * speed - lift * y), f)
      scale(f, 0.5 * 0.001225, f) // air density in tonnes/m³; force in kN
      madd(force, f, 1, force)
      madd(moment, cross(arm, f, this.torque), 1, moment)
    }
    if (!lengthSq(force)) return 1
    if (c.mode !== Mode.Loose) {
      const weight = c.mass * GRAVITY
      const normal = Math.max(0, weight - force.y)
      const grip = 0.63 * c.grip * normal
      const roll = dot(moment, back) - 0.5 * c.height * dot(force, right)
      const track = c.hw - c.tires * 0.25
      if (
        force.x * force.x + force.z * force.z < grip * grip &&
        Math.abs(roll) < normal * track
      ) {
        if (c.mode !== Mode.Driving) return 1
        // The tyre patch can still react the lateral load. Retain the
        // longitudinal acceleration and let the driver brake into the skid.
        const share = Math.abs(dot(force, right)) / grip
        c.limit = Math.min(c.limit, c.cruise * Math.max(0, 1.6 - 2 * share))
        const push = (dot(force, back) * STEP) / c.mass
        if (c.reverse) c.reverse = Math.max(0, c.reverse + push)
        else if (c.speed) c.speed = Math.max(0, c.speed - push)
        c.pitchRate += (3 * dot(moment, right) * STEP) / (c.mass * (c.hl ** 2 + c.height ** 2 / 4))
        return Math.min(1, normal / weight) * Math.sqrt(Math.max(0, 1 - share * share))
      }
      // A new wind-driven collision isn't credited to a long-ago attacker.
      c.cause.id = 0
      c.cause.instigator = c.id
      c.brake = c.mode === Mode.Driving
      c.mode = Mode.Loose
      c.quiet = 0
    }
    madd(c.velocity, force, STEP / c.mass, c.velocity)
    madd(c.spin, this.inverseInertia(c, moment), STEP / c.mass, c.spin)
    return 0
  }

  private loose(c: Car, submerged: boolean, windDriven: boolean): void {
    const p = c.position,
      v = c.velocity,
      w = c.spin
    v.y -= 0.5 * GRAVITY * STEP
    const speed2 = lengthSq(v)
    if (speed2 > (windDriven ? 0.01 ** 2 : 4 ** 2) && !submerged) {
      const ray = this.travel,
        hit = this.hit
      const speed = Math.sqrt(speed2)
      scale(v, 1 / speed, ray.direction)
      // Sustained pressure can push even a crawling car through thin
      // glass. A rotating leading edge can already overhang it, so sweep
      // from the centre while loaded, not just the last 5 cm of the nose.
      const reach = c.extent(ray.direction)
      const skin = windDriven ? reach : 0.05
      madd(p, ray.direction, reach - skin, ray.origin)
      ray.ignore = c.id
      ray.range = speed * STEP + skin
      if (
        this.world.raycast(ray, hit) &&
        hit.distance > 0 &&
        ((hit.kind === 'structure' && !(c.onSpan && hit.normal.y > 0.3)) ||
          hit.kind === 'debris' ||
          (hit.kind === 'player' && !this.isSole(hit.part)) ||
          hit.kind === 'prop')
      ) {
        const change = this.strike(c, hit)
        madd(v, hit.normal, 1.04 * change, v)
        w.y += (ray.direction.z * hit.normal.x - ray.direction.x * hit.normal.z) * change * 0.07
      }
    }
    madd(p, v, STEP, p)
    v.y -= 0.5 * GRAVITY * STEP
    c.wheel = (c.wheel - (dot(v, c.axes[2]) * STEP) / c.tires) % TAU
    const spin2 = lengthSq(w)
    if (spin2 > 0.001 ** 2) {
      axisAngle(w, Math.sqrt(spin2) * STEP, this.q)
      normalizeQuat(quatMul(this.q, c.rotation, c.rotation), c.rotation)
      c.updateAxes()
    } else c.revision++
    this.support(c)
  }

  // Mass-factored inverse inertia at a contact. Leave the angular response
  // per unit change of linear speed in impulse, and the moment arm in torque.
  private effectiveMass(c: Car, arm: V3, n: V3): number {
    const torque = cross(arm, n, this.torque)
    return 1 / (1 + dot(torque, this.inverseInertia(c, torque)))
  }

  private inverseInertia(c: Car, torque: V3): V3 {
    const [x, y, z] = c.axes
    const h2 = c.height * c.height * 0.25,
      w2 = c.hw * c.hw,
      l2 = c.hl * c.hl
    const turn = scale(x, (3 * dot(torque, x)) / (h2 + l2), this.impulse)
    madd(turn, y, (3 * dot(torque, y)) / (w2 + l2), turn)
    return madd(turn, z, (3 * dot(torque, z)) / (w2 + h2), turn)
  }

  // Solve the unilateral loads at their individual moment arms. Revisit
  // the opposite axle after each transfer; no tyre can pull on its plate.
  private ride(c: Car, span: SpanContact): void {
    const v = c.velocity,
      w = c.spin
    c.onSpan = true
    const planted = span.fixedTyres === specs[c.type].axles.length * 2 && span.depth < 0.025
    if (c.mode !== Mode.Loose && planted) return
    c.mode = Mode.Loose
    const deepest = span.deepest
    // Take up a deep edge strike over the suspension stroke rather than
    // lifting the whole car by the missing axle's penetration in one tick.
    const lift = deepest.fixed && deepest.rolling ? Math.min(span.depth, 0.075) : span.depth
    if (lift > 0) {
      madd(c.position, deepest.normal, lift * deepest.normal.y, c.position)
      c.revision++
    }
    c.bed = c.position.y + deepest.arm.y + span.depth - lift
    if (planted && !c.parked) c.brake = true
    let fastest = 0,
      strike = deepest
    for (let pass = 0; pass < 4; pass++) {
      for (let j = 0; j < span.count; j++) {
        const pt = span.points[pass & 1 ? span.count - 1 - j : j]
        if (pt.depth < span.depth - 0.026) continue
        const n = pt.normal
        const mass = this.effectiveMass(c, pt.arm, n)
        const approach = dot(pt.velocity, n) - dot(v, n) - dot(w, this.torque)
        if (!pass && approach > fastest) {
          fastest = approach
          strike = pt
        }
        const recovery = pt.fixed ? Math.min(1.4, Math.max(0, pt.depth - lift) * 6) : 0
        const delta = Math.max(-pt.load, (approach + recovery) * mass)
        pt.load += delta
        madd(v, n, delta, v)
        madd(w, this.impulse, delta, w)
      }
    }
    if (fastest > 0.9 && strike.rolling && !c.stage) {
      const station = dot(strike.arm, c.axes[2])
      c.pitchRate = clamp(c.pitchRate + (station * fastest * 0.11) / c.hl, -0.58, 0.58)
    }
    if (!c.wet && fastest > 4.1)
      this.crash(
        c,
        madd(c.position, strike.arm, 1, this.impact),
        fastest,
        scale(strike.normal, -1, this.diff),
      )
    c.seated = false
    for (let i = 0; i < span.count; i++) {
      const pt = span.points[i]
      if (pt.load <= 0) continue
      c.seated = true
      const slip = cross(w, pt.arm, this.diff)
      madd(slip, v, 1, slip)
      sub(slip, pt.velocity, slip)
      madd(slip, pt.normal, -dot(slip, pt.normal), slip)
      // Free-running tyres roll along the axle's heading but still grip
      // laterally. Brakes, bent wheels and metal on asphalt slide instead.
      const grip = pt.load * c.grip
      if (pt.rolling && !c.stage && !c.brake && !(c.parked && c.axleDepth)) {
        const back = c.axes[2]
        const rolling = dot(slip, back)
        madd(v, back, -clamp(rolling, -grip * 0.024, grip * 0.024), v)
        madd(slip, back, -rolling, slip)
        madd(slip, pt.normal, -dot(slip, pt.normal), slip)
      }
      const slide = Math.sqrt(lengthSq(slip))
      if (slide < 0.001) continue
      scale(slip, 1 / slide, slip)
      const change = -Math.min(slide * this.effectiveMass(c, pt.arm, slip), grip * 0.57)
      madd(v, slip, change, v)
      madd(w, this.impulse, change, w)
    }
    this.settle(c, planted)
  }

  private settle(c: Car, stable: boolean): void {
    const v = c.velocity,
      w = c.spin
    if (stable && lengthSq(v) + lengthSq(w) * c.radius ** 2 < 0.16 ** 2) {
      if (++c.quiet >= 18) {
        set(v, 0, 0, 0)
        set(w, 0, 0, 0)
        c.mode = Mode.Resting
      }
    } else c.quiet = 0
  }

  private support(c: Car): void {
    const p = c.position,
      v = c.velocity,
      w = c.spin
    const [x, y, z] = c.axes
    const low = p.y - c.extent(Y)
    const ceiling = Math.max(low, low - v.y * STEP) + 0.45
    // Fines arriving *after* a stationary car cover its shell. A moving car
    // arriving later rides that same bed; excavation releases either one.
    const floor = this.world.terrain.height(p.x, p.z)
    const grade = this.ground(p.x, p.z, ceiling, floor)
    const still = c.seated && lengthSq(v) < 1
    const covered =
      still && grade > c.bed + 0.02 && this.world.terrain.surface(p.x, p.z) === 'rubble'
    c.buried = covered && grade > p.y + 0.75 * c.extent(Y)
    if (covered && grade > p.y && c.stage !== 2) this.dent(c, c.durability, false, 0, true)
    let center = covered ? c.bed : grade
    // A stationary car buried in new fines still rests on the old slab.
    // Otherwise ground() already checked elevated and submerged bearings.
    if ((covered || (ceiling <= 0.85 && floor >= 0)) && c.mode !== Mode.Parked)
      center = Math.max(center, this.world.structures.bearingHeight(p.x, p.z, ceiling))
    // On a bearing deck the bumpers overhang the actual wheel contacts.
    // Resolve those first: when they carry the chassis the generic box
    // corners cannot contribute, even across a joint between two plates.
    const terrain = this.world.terrain
    const span = this.span
    const bridge = this.bridges && (c.onSpan || (floor < 0 && floor < this.level(p.x, p.z)))
    const clearance = grade > floor && y.y > 0.45 ? c.clearance : 0
    if (bridge) {
      span.sample(this.world, c)
      if (span.fixedTyres > 0 && clearance > 0 && grade <= p.y && !covered) {
        this.ride(c, span)
        return
      }
    }
    // The lowest corner isn't the bottom at the centre of a tilted hull.
    // Average near-coplanar contacts so flat landings have no spurious torque.
    const middle = Math.min(
      c.hw / Math.abs(x.y),
      (c.height * 0.5) / Math.abs(y.y),
      c.hl / Math.abs(z.y),
    )
    let penetration = center + middle - p.y,
      rx = 0,
      ry = -middle,
      rz = 0,
      contacts = 1
    const sedan = c.type === Vehicle.Sedan
    for (let i = 0; i < (sedan && y.y < 0.8 ? 12 : 8); i++) {
      // An inverted hood is below the roof rails. Test both, not the
      // empty corners of a full-height box above the engine and boot.
      const rail = i >= 8
      const a = (i & 1 ? 1 : -1) * (rail ? 0.804 : c.hw),
        b = (rail ? 0.5 : i & 2 ? (sedan ? 0.105 : 0.5) : -0.5) * c.height,
        d = rail ? (i & 2 ? 1.35 : -1.15) : i & 4 ? c.hl : -c.hl
      const dy = a * x.y + b * y.y + d * z.y
      if (dy > 0 && p.y > center) continue
      const dx = a * x.x + b * y.x + d * z.x,
        dz = a * x.z + b * y.z + d * z.z
      let corner = this.ground(p.x + dx, p.z + dz, ceiling + 0.32)
      if (
        still &&
        corner > c.bed + 0.02 &&
        this.world.terrain.surface(p.x + dx, p.z + dz) === 'rubble'
      )
        corner = c.bed
      const depth = corner - p.y - dy
      if (depth > penetration + 0.026) {
        penetration = depth
        rx = dx
        ry = dy
        rz = dz
        contacts = 1
      } else if (depth > penetration - 0.026) {
        penetration = Math.max(penetration, depth)
        contacts++
        rx += (dx - rx) / contacts
        ry += (dy - ry) / contacts
        rz += (dz - rz) / contacts
      }
    }
    // Released wheels can still load a rotating slab until they roll off.
    if (bridge && span.depth > -Infinity && span.depth >= penetration - clearance - 0.008) {
      this.ride(c, span)
      return
    }
    if (penetration < -0.008) {
      c.quiet = 0
      c.seated = false
      c.mode = Mode.Loose
      return
    }
    // Follow the face at the actual low corner, not the ground beneath
    // the centre. A structural deck or a buried shell has its own bearing;
    // never use the slope of the seabed or fresh fill for that contact.
    const ax = p.x + rx,
      az = p.z + rz,
      bed = p.y + ry + penetration
    const n = set(this.normal, 0, 1, 0)
    const soil = !covered && Math.abs(terrain.height(ax, az) - bed) < 0.04
    if (soil && (Math.abs(bed) > 0.005 || c.bedEdited || c.mode === Mode.Loose)) {
      const r = c.tires
      const nx = terrain.height(ax - r, az) - terrain.height(ax + r, az)
      const nz = terrain.height(ax, az - r) - terrain.height(ax, az + r)
      normalize(set(n, nx, 2 * r, nz), n)
    }
    const loaded = c.seated
    c.seated = true
    if (!covered) c.bed = grade
    // A centre point over a broken lip is a pivot, not a flat contact
    // patch. Don't put a pitched car to sleep balanced on that one point.
    const stable = rx * rx + rz * rz < 0.18 && n.y > 0.87 && (contacts > 1 || !c.onSpan)
    if (soil && stable && grade === floor) c.onSpan = false
    if (c.mode !== Mode.Loose) {
      if (penetration < 0.025 && stable) return
      c.mode = Mode.Loose
      c.quiet = 0
    }
    if (penetration > 0) {
      madd(p, n, penetration * n.y, p)
      c.revision++
    }
    const mass = this.effectiveMass(c, set(this.lever, rx, ry, rz), n)
    const closing = -dot(v, n) - dot(w, this.torque)
    // Only the unexplained normal stroke of a freshly moving pavement
    // pushes a seated tyre. A static slope, an airborne wreck landing and
    // fines burying a parked car cannot generate a second launch.
    let lift = 0
    if (
      c.bedEdited &&
      loaded &&
      soil &&
      !c.touching &&
      !c.wet &&
      bed > (this.pumped?.surveyHeight(ax, az) ?? 0) &&
      penetration > 0.025 &&
      terrain.surface(ax, az) !== 'rubble'
    ) {
      const rise = ((penetration - 0.02) * n.y) / STEP - Math.max(0, closing)
      lift = clamp(rise * 0.78, 0, 6.5)
    }
    const approach = closing + lift
    if (approach > 0) {
      const at = set(this.impact, ax, bed, az)
      if (!c.wet) this.crash(c, at, approach, scale(n, -1, this.diff))
      const delta = approach * mass * (approach > 3 && !c.stage ? 1.08 : 1)
      madd(v, n, delta, v)
      madd(w, this.impulse, delta, w)
      if (lift > 0.5) c.seated = false
      // Friction opposes slip in the contact plane. Uphill motion spends
      // momentum at the lip; gravity can still slide a wreck down a face.
      const tangent = madd(v, n, -dot(v, n), this.diff)
      const slide = Math.sqrt(lengthSq(tangent))
      if (slide > 0) {
        const drag = -Math.min(1, (delta * 0.57 * c.grip) / slide)
        const twist = dot(cross(this.lever, tangent, this.torque), n)
        madd(w, n, (drag * twist) / (c.hl * c.hl + c.hw * c.hw), w)
        madd(v, tangent, drag, v)
      }
    }
    // A broad footprint arrests rocking quickly, but a glancing strike
    // can still spin the wreck across the lane as its tyres scrub speed.
    const damp = stable ? 0.7 : lengthSq(w) > 1 ? 0.97 : 0.91
    const yaw = dot(w, n)
    scale(w, damp, w)
    madd(w, n, yaw * (0.966 - damp), w)
    this.settle(c, stable)
  }

  // With no lane commitment, invitation, flashing queue or lateral drift,
  // a different lane can only matter through the forward strip in follow().
  // Keep this directional: an oncoming pair may see each other, or neither.
  private inStrip(a: Car, b: Car, dx: number, dy: number, dz: number): boolean {
    const back = a.axes[2]
    if (dx * back.x + dy * back.y + dz * back.z >= 0) return false
    const right = a.axes[0]
    const side = Math.abs(dx * right.x + dy * right.y + dz * right.z)
    return side <= a.hw + b.radius + 0.18 && side <= a.hw + b.extent(right) + 0.18
  }

  private follow(a: Car, b: Car, dx: number, dy: number, dz: number): void {
    let gap: number, lead: number
    let column = false
    // Yield to a driver committing to this lane before the panels
    // overlap. Measure the gap on the receiving carriageway throughout.
    const joining = b.turn.lane === a.lane && b.turn.shift !== 0
    if (b.invite === a && b.mode === Mode.Driving && !a.turn.lane) {
      // Meter this gap from the receiving car's own tyres. Until it has
      // really opened, the joining driver keeps holding the blocked lane.
      const room = dx * a.forward.x + dz * a.forward.z - a.hl - b.hl - 3 - 0.35 * a.speed
      a.limit = Math.min(a.limit, Math.sqrt(5.5 * Math.max(0, room)))
    }
    if (
      (joining || (a.lane === b.lane && !b.turn.lane)) &&
      !a.turn.lane &&
      b.mode === Mode.Driving &&
      Math.abs(a.offset - b.offset) < 2.8
    ) {
      const ring = a.lane.road.ring
      const station = joining ? b.turn.exit - (b.turn.end - b.s) : b.s
      if (ring && a.s < a.lane.half !== station < a.lane.half) return
      gap = station - a.s
      if (gap < 0) gap += (ring ? 1 : 2) * a.lane.half
      gap -= a.hl + b.hl
      if (gap > HEADWAY) return
      const braking = b.brake || b.flash > 0
      lead = b.speed
      const tick = this.world.tick
      if (gap < a.following) {
        a.following = gap
        a.tail =
          !joining && braking && b.rubble && b.barrier < 10 && b.speed < 4.8 &&
          !b.reverse && !b.invite && a.lane.road.lanes.length > 1 &&
          tick - b.brakedAt >= 0.55 * a.reaction && dot(a.forward, b.forward) > 0.98
            ? gap
            : Infinity
      }
      if (!joining && braking && tick - b.brakedAt < a.reaction && a.speed > 0.3) {
        // Delay copying the pedal, never the emergency stop. Compare both
        // stopping distances at current grip and reserve actuator travel.
        const wet = this.world.options.light === 'storm' ? 0.71 : 1
        const room = gap - 1.35 - 0.26 * a.speed + lead * lead / (18.4 * wet)
        const safe = (a.mass > 6 ? 12 : 14) * wet * a.grip * Math.max(0, room)
        a.limit = Math.min(a.limit, Math.sqrt(safe))
        if (safe > a.speed * a.speed) return
      }
      if (joining) {
        lead = Math.min(lead, b.speed * b.rate)
        gap -= 0.34 * a.speed
      }
      if (
        braking &&
        b.warning < Infinity &&
        dot(a.forward, b.forward) > 0.8 &&
        dx * a.forward.x + dz * a.forward.z > 0 &&
        this.sameLevel(a, b)
      ) {
        // One hop per fixed step, never dependent on pair iteration order.
        // Estimate the speed after reaction time, not the last cruise speed.
        const obstruction = gap + 2 * b.hl + Math.max(0, b.warning)
        if (obstruction < SIGHTLINE) {
          a.relay = Math.min(a.relay, obstruction)
          column = a.lane === b.lane
        }
        lead = Math.max(0, b.speed + Math.min(0, b.pedal) * 0.52)
        if (a.warning === Infinity && a.nextLook > this.world.tick + 3)
          a.nextLook = this.world.tick + 3
      }
      if (
        !joining && !a.speed && gap < 3.4 &&
        (!b.speed || tick - b.movedAt < 0.56 * a.reaction)
      ) {
        a.limit = 0
        return
      }
    } else {
      // If the other centre already lies in our padded height interval,
      // both its sphere and its projected shell overlap, even when rolled.
      const rise = Math.abs(dy),
        half = a.height * 0.5
      if (rise > half + 0.35 && !this.sameLevel(a, b)) return
      const reach = a.hw + b.radius + 0.18
      // A sliding wreck is a crossing hazard, not a stationary obstruction
      // to steer around. Track its projected lateral motion below.
      if (
        !a.turn.lane &&
        b.mode !== Mode.Driving &&
        (b.mode !== Mode.Loose || lengthSq(b.velocity) < 1)
      ) {
        const r = a.forward
        const side = Math.abs(dz * r.x - dx * r.z + a.offset)
        if (
          side < reach &&
          a.s % a.lane.half < a.lane.run &&
          side < a.hw + b.extent(set(this.normal, -r.z, 0, r.x)) + 0.18
        ) {
          const ahead = dx * r.x + dz * r.z
          const extent = a.hl + b.extent(r)
          const dist = ahead - extent
          if (dist < 25 && dist < a.blocked && ahead > (a.bypass ? -extent - 2 : 0)) {
            a.blocked = dist
            a.obstacle = b
          }
          return
        }
      }
      const back = a.axes[2],
        right = a.axes[0]
      const ahead = -(dx * back.x + dy * back.y + dz * back.z)
      // Ease past a stranded queue, but don't propagate its warning as
      // our own. If that lane is blocked too, close up rather than
      // holding an empty pull-out pocket on both sides of the divider.
      if (
        b.mode === Mode.Driving && b.flash && b.warning < Infinity && b.corridor === Infinity &&
        a.lane.road === b.lane.road && a.lane !== b.lane &&
        !a.turn.lane && !b.turn.lane && dot(a.forward, b.forward) > 0.98 &&
        Math.abs(dx * right.x + dz * right.z) < 5
      ) {
        const bumper = ahead - a.hl - b.hl
        if (b.rubble && ahead + b.barrier > -b.hl) a.boxed = true
        if (ahead > -a.hl - b.hl) {
          const pace = 5.6 - 2.4 * a.caution
          a.limit = Math.min(a.limit, Math.sqrt(pace * pace + 5 * Math.max(0, bumper)))
        }
      }
      if (ahead <= 0) return
      const offset = dx * right.x + dy * right.y + dz * right.z
      let side = Math.abs(offset)
      if ((a.steer || b.steer || b.mode === Mode.Loose) && ahead < 18) {
        const drift = dot(b.velocity, right) - dot(a.velocity, right)
        if (drift * offset < 0) side = Math.max(0, side - Math.abs(drift) * 0.65)
      }
      if (side > reach || side > a.hw + b.extent(right) + 0.18) return
      gap = ahead - a.hl - b.extent(a.axes[2])
      if (gap > HEADWAY) return
      lead = Math.max(0, -dot(a.axes[2], b.velocity))
      if (b.mode === Mode.Driving && a.lane.road !== b.lane.road) {
        // Mid-turn the tangent points into the opposing red-light queue.
        // If its lane lies beyond even the nose's outer sweep, the two
        // drivers can pass. Never waive a car entering or cutting the arc.
        const turn = a.turn
        if (
          turn.lane?.road === b.lane.road &&
          !b.turn.lane &&
          !b.steer &&
          b.corner === Infinity &&
          b.s < b.lane.half !== turn.exit < turn.lane.half
        ) {
          const lateral = dot(sub(b.position, turn.origin, this.diff), b.axes[0])
          // At any heading the remaining forward travel is at least
          // that on a circle of minimum radius ending on the same tangent.
          // Bound the nose swept about that circle, not the diagonal's
          // maximum radial bulge projected all the way to the exit.
          const size = Math.abs(turn.radius)
          const tight = size / 1.23
          const edge = Math.abs(lateral) - size + tight - b.hw - 0.2
          if (edge > 0 && edge * edge > (tight + a.hw) ** 2 + a.hl ** 2) return
        }
        // A vehicle already crossing has right of way. A stopped driver at
        // the far stop line is not an obstacle in this lane.
        if (gap > 12 || gap < -0.4) return
        if (b.speed > 0.2 && gap / Math.max(0.5, a.speed) > (b.hl + a.hw + 1) / b.speed) return
      }
    }
    const turning = a.lane === b.lane && !a.lane.road.ring && a.s % a.lane.half > a.lane.run - 8
    // Leave a reversing pocket only for the first car under a stride.
    // Farther back, or behind stationary rubble, pack into a city queue.
    const retreat = column && (b.reverse || b.corridor < 6 + 5 * b.caution)
    let reserve = 1.75
    if (retreat) reserve = 7 + a.caution
    else if (turning) reserve = 3.2
    else if (column) reserve = 1.1 + 0.85 * a.caution
    else if (a.panic) reserve = 0.7 + 1.3 * a.caution
    // Set the brake instead of nudging the queue a few centimetres
    // each second. Leave the handoff to drive until the leader pulls off.
    if ((column || b.railHold) && !b.speed && gap < reserve + 0.7) {
      a.limit = 0
      return
    }
    const wet = this.world.options.light === 'storm'
    const closing = Math.max(0, a.speed - lead)
    const reaction = closing * (wet ? 0.56 : 0.35) + (b.brake || b.flash ? 0.23 * a.speed : 0)
    const free = Math.max(0, gap - reserve - reaction)
    // After seeing an emergency stop propagate, take up the slack
    // earlier at service pressure. Keep full tyre grip in reserve.
    const approach = (wet ? 7 : 10) * (column ? 0.6 : 1)
    a.limit = Math.min(
      a.limit,
      Math.sqrt(lead * lead + approach * free),
      lead + free * (column ? 1.65 : 0.89),
    )
  }

  private collide(a: Car, b: Car): void {
    const d = sub(b.position, a.position, this.diff)
    const n = this.normal
    let overlap = Infinity
    const axes = a.axes[1].y === 1 && b.axes[1].y === 1 ? 6 : 15
    for (let i = 0; i < axes; i++) {
      let axis: V3
      if (i < 6) axis = i < 3 ? a.axes[i] : b.axes[i - 3]
      else {
        // The face normals alone miss a separating edge when a wreck rolls.
        axis = cross(a.axes[Math.floor((i - 6) / 3)], b.axes[i % 3], this.torque)
        const len2 = lengthSq(axis)
        if (len2 < 1e-10) continue
        scale(axis, 1 / Math.sqrt(len2), axis)
      }
      const sep = dot(d, axis)
      const depth = a.extent(axis) + b.extent(axis) - Math.abs(sep)
      if (depth <= 0) return
      if (depth < overlap) {
        scale(axis, sep < 0 ? -1 : 1, n)
        overlap = depth
      }
    }
    // Alternate projections put the impulse on the overlap of the two
    // faces, not halfway along the wrong door in an offset collision.
    const at = b.project(a.position, this.impact)
    a.project(at, at)
    b.project(at, at)
    const armA = sub(at, a.position, this.lever)
    const armB = sub(at, b.position, this.goal)
    const va = dot(a.velocity, n) + dot(a.spin, cross(armA, n, this.torque))
    const vb = dot(b.velocity, n) + dot(b.spin, cross(armB, n, this.torque))
    const closing = va - vb
    if (closing <= 0 && overlap < 0.03) return
    // A slow bumper touch does not disable two working engines. Let the
    // yielding driver wait while the lead car clears the swept turn.
    if (closing < 2.4 && a.mode === Mode.Driving && b.mode === Mode.Driving && overlap < 0.05) {
      const yieldCar = va > -vb ? a : b
      yieldCar.speed = yieldCar.limit = 0
      set(yieldCar.velocity, 0, 0, 0)
      return
    }
    if (a.pinned && b.pinned) return
    const wa = a.pinned ? 0 : b.pinned ? 1 : b.mass / (a.mass + b.mass),
      wb = 1 - wa
    this.separated = true
    a.mode = b.mode = Mode.Loose
    a.quiet = b.quiet = 0
    a.brake = b.brake = false
    madd(a.position, n, -overlap * wa, a.position)
    madd(b.position, n, overlap * wb, b.position)
    a.revision++
    b.revision++
    if (closing > 0) {
      const inverseA = a.pinned ? 0 : 1 / (a.mass * this.effectiveMass(a, armA, n))
      copy(this.impulse, this.turnA)
      const inverseB = b.pinned ? 0 : 1 / (b.mass * this.effectiveMass(b, armB, n))
      const impulse = (closing * 1.07) / (inverseA + inverseB)
      if (!a.pinned) {
        madd(a.velocity, n, -impulse / a.mass, a.velocity)
        madd(a.spin, this.turnA, -impulse / a.mass, a.spin)
      }
      if (!b.pinned) {
        madd(b.velocity, n, impulse / b.mass, b.velocity)
        madd(b.spin, this.impulse, impulse / b.mass, b.spin)
      }
    }
    if (closing > 4.1) {
      const striker = va > -vb ? a : b,
        other = striker === a ? b : a
      if (striker === b) scale(n, -1, n)
      other.project(at, at)
      other.cause.id = striker.cause.id
      other.cause.instigator = striker.cause.instigator
      // The FIFO delivers crush at the receiving panel. Momentum has
      // already been exchanged here, so do not send a second impulse.
      this.crash(striker, at, closing, n, 0, other)
    }
    // The pair solve can push a bumper back under an already swept pad.
    // Recheck just the final pose; don't play the foot's travel twice.
    if (this.soles.length) {
      if (wa) this.meetFoot(a, true)
      if (wb) this.meetFoot(b, true)
    }
  }

  // Preserve the grid order of earlier fleet entries. A crossing invalidates
  // the following cars around both cells before any can reuse their lists.
  private invalidate(cx: number, cz: number): void {
    for (let x = cx - 1; x <= cx + 1; x++)
      for (let z = cz - 1; z <= cz + 1; z++) this.changed[bucket(x, z)] = 1
  }

  private cell(c: Car): number {
    const x = Math.floor(c.position.x / GRID),
      z = Math.floor(c.position.z / GRID)
    if (x !== c.cellX || z !== c.cellZ) {
      this.invalidate(c.cellX, c.cellZ)
      this.invalidate(x, z)
      c.cellX = x
      c.cellZ = z
    }
    return bucket(x, z)
  }

  private collect(c: Car, full: boolean): void {
    let count = 0
    for (let x = c.cellX - 1; x <= c.cellX + 1; x++) {
      for (let z = c.cellZ - 1; z <= c.cellZ + 1; z++) {
        for (let j = this.heads[bucket(x, z)]; j >= 0; j = this.fleet[j].next) {
          const b = this.fleet[j]
          if (b.cellX !== x || b.cellZ !== z) continue
          if (!full) {
            // Test against the shared snapshot even on a cell change.
            // Allow both endpoints their full travel plus roundoff.
            const dx = b.anchorX - c.anchorX,
              dz = b.anchorZ - c.anchorZ
            const bound = HEADWAY + c.radius + b.radius + 2 * SKIN + 0.01
            if (dx * dx + dz * dz > bound * bound) continue
          }
          c.earlier[count++] = b
        }
      }
    }
    c.earlier.length = count
  }

  private neighbors(contacts: boolean, refresh = true): void {
    this.separated = false
    this.heads.fill(-1)
    let expanded = false
    for (let i = 0; i < this.fleet.length; i++) {
      const c = this.fleet[i]
      c.limit = c.blocked = c.relay = c.tail = c.following = Infinity
      c.boxed = false
      c.obstacle = null
      if (refresh) {
        c.anchorX = c.position.x
        c.anchorZ = c.position.z
      }
      const index = this.cell(c)
      let full = false
      if (refresh || this.changed[index]) {
        full = expanded
        this.collect(c, full)
      }
      if (!c.buried) {
        c.straightAhead = !c.turn.lane && !c.steer && !c.invite && !c.flash
        const earlier = c.earlier
        for (let j = 0; j < earlier.length; j++) {
          const b = earlier[j]
          if (b.buried) continue
          const driver = c.mode === Mode.Driving,
            other = b.mode === Mode.Driving
          const driving = driver || other
          if (!driving && c.mode !== Mode.Loose && b.mode !== Mode.Loose) continue
          const dx = b.position.x - c.position.x,
            dy = b.position.y - c.position.y,
            dz = b.position.z - c.position.z
          const reach = c.radius + b.radius
          const look = driving ? HEADWAY + reach : reach
          if (Math.abs(dx) > look || Math.abs(dz) > look) continue
          const d2 = dx * dx + dy * dy + dz * dz
          if (driving && d2 <= look * look) {
            const strips = driver && other && c.straightAhead && b.straightAhead && c.lane !== b.lane
            if (driver && (!strips || this.inStrip(c, b, dx, dy, dz)))
              this.follow(c, b, dx, dy, dz)
            if (other && (!strips || this.inStrip(b, c, -dx, -dy, -dz)))
              this.follow(b, c, -dx, -dy, -dz)
          }
          if (contacts && d2 <= reach * reach) {
            this.collide(c, b)
            if (!this.separated) continue
            // Sequential corrections may exhaust the skin inside this pass.
            // Reopen the remaining grid suffix without replaying any pair.
            if (b.outsideSkin()) {
              this.invalidate(b.cellX, b.cellZ)
              expanded = true
            }
            if (c.outsideSkin()) {
              this.invalidate(c.cellX, c.cellZ)
              expanded = true
              if (!full) {
                full = true
                this.collect(c, true)
                j = earlier.indexOf(b)
              }
            }
          }
        }
      }
      c.next = this.heads[index]
      this.heads[index] = i
    }
    this.changed.fill(0)
    // Separation can move either member of a pair across a cell boundary.
    // Reindex only if needed, without running a second contact or driver pass.
    if (!this.separated) return
    for (const c of this.fleet) {
      if (
        c.cellX === Math.floor(c.position.x / GRID) &&
        c.cellZ === Math.floor(c.position.z / GRID)
      )
        continue
      this.heads.fill(-1)
      for (let i = 0; i < this.fleet.length; i++) {
        const b = this.fleet[i]
        const index = this.cell(b)
        b.next = this.heads[index]
        this.heads[index] = i
      }
      break
    }
  }

  private isSole(bone: B, fighter = this.world): boolean {
    return (
      bone === B.LeftFoot ||
      bone === B.LeftToes ||
      bone === B.RightFoot ||
      bone === B.RightToes ||
      (fighter.options.titan === 'caldera' && (bone === B.LeftClaw || bone === B.RightClaw))
    )
  }

  private meetFoot(c: Car, endpoint = false): void {
    const sweep = this.sweep
    const pad = sweep.contact(c, endpoint ? null : this.previous, this.soles)
    const first = !c.touching
    if (!pad) {
      if (!endpoint) c.touching = false
      return
    }
    c.touching = true
    const n = sweep.normal,
      arm = sweep.arm,
      v = c.velocity
    const delta = sub(pad.velocity, v, this.diff)
    const pin = c.seated && n.y < -0.6
    c.pinned = pin
    let depth = sweep.depth
    if (c.seated && !pin && n.y < 0) {
      // The road reacts the vertical load, leaving a sliding contact.
      const side = Math.sqrt(1 - n.y * n.y)
      n.y = 0
      scale(n, 1 / side, n)
      depth /= side
    }
    const closing = dot(delta, n)
    if (first && (dot(pad.velocity, n) > 0.1 || pin)) {
      c.cause.instigator = PLAYER_ID
      c.cause.id = 0
    }
    const at = madd(c.position, arm, 1, this.impact)
    if (first && closing > 4.1) this.crash(c, at, closing, scale(n, -1, this.normal))
    if (pin) {
      // Load can arrive very slowly during a replant. Spend the remaining
      // roof travel once, not a fresh damage event on each stance tick.
      if (c.stage < 2 && (depth > 0.035 || closing > 1)) {
        this.dent(
          c,
          c.durability * Math.max(0, 1 - c.wear),
          false,
          dot(arm, c.axes[2]),
          true,
          dot(arm, c.axes[0]),
        )
      }
      if (c.stage === 2) {
        set(c.spin, 0, 0, 0)
        set(v, 0, 0, 0)
      }
      return
    }
    if (depth < 0.001 && closing <= 0) return
    c.mode = Mode.Loose
    c.quiet = 0
    c.brake = false
    madd(c.position, n, depth, c.position)
    c.revision++
    // A bumper or roof corner has less effective mass than the middle
    // of a door. Resolve at that lever, including its current spin.
    const mass = this.effectiveMass(c, arm, n)
    const approach = closing - dot(this.torque, c.spin)
    if (approach > 0) {
      const kick = Math.min(25, approach * mass)
      madd(v, n, kick, v)
      madd(c.spin, this.impulse, kick, c.spin)
      if (lengthSq(c.spin) > 36) scale(c.spin, 6 / Math.sqrt(lengthSq(c.spin)), c.spin)
      if (lengthSq(v) > 38 ** 2) scale(v, 38 / Math.sqrt(lengthSq(v)), v)
      if (v.y > 0.1) c.seated = false
    }
    if (n.y < 0) this.support(c)
  }

  // A rain film feeds two thin fans behind the last axle. Deep water
  // owns its own splash and drag; don't charge a second wake to it.
  private tread(c: Car, queue: ParticleQueue, phase: number): void {
    const [right, up, back] = c.axes
    const side = phase & 2 ? 1 : -1
    const speed = Math.min(c.speed, -dot(c.velocity, back))
    if (speed < 2.2) return
    const track = side * (c.hw - 0.25 * c.tires)
    const p = madd(c.position, back, c.rear, this.impact)
    madd(p, right, track, p)
    madd(p, up, -0.5 * c.height, p)
    const terrain = this.world.terrain
    if (!c.onSpan) {
      const surface = terrain.surface(p.x, p.z)
      if (surface !== 'road' && surface !== 'concrete') return
    }
    const y = this.ground(p.x, p.z, p.y + 0.12)
    if (Math.abs(p.y - y) > 0.09 || this.level(p.x, p.z) > y) return
    p.y = y + 0.034
    // Flow scales with the wetted track width and belt speed. Each
    // record carries four ticks of one wheel; jitter is the signed
    // interval, so the outside jet follows the bend on either track.
    const load = Math.min(1.6, (speed - 2.2) * 0.17) * (1 + 0.025 * c.skid)
    queue.spawn(
      this.world.time, ParticleKind.Tread, p, scale(back, -speed, this.force),
      1, hash32(Math.imul(this.world.tick, 65537) ^ c.id),
      0.76 * c.tires, Math.min(0.55, 0.16 + speed * 0.029), side * 4 * STEP, 0, load, 0xf0f7ff,
    )
  }

  step(spray?: ParticleQueue): void {
    // The scene constructs traffic before the pilot. Borrow its stable
    // collision shapes once; a viewer or an unpiloted tower has none.
    const scene: World & {
      readonly pilot?: Pilot | null
      readonly dispatch?: { operator: OperatorState }
    } = this.world
    this.operator = scene.dispatch?.operator
    if (!this.soles.length && scene.pilot) {
      for (const part of scene.pilot.volumes) if (this.isSole(part.bone)) this.soles.push(part)
      const other = scene.pilot.rig.opponent
      if (other) {
        this.opponent = other.world
        for (const part of other.surface)
          if (this.isSole(part.bone, other.world)) this.opposingPads.push(part)
      }
    }
    if (this.soles.length) this.stride.observe(this.world)
    if (this.opponent) this.opposingStride.observe(this.opponent)
    // Pilot has already advanced and saved the new pose. Recover the start
    // of each sweep from its measured velocity, not the player's root speed.
    let x0 = Infinity,
      z0 = Infinity,
      x1 = -Infinity,
      z1 = -Infinity
    for (const pad of this.soles) {
      const p = pad.center,
        r = pad.radius + 38 * STEP
      const x = p.x - pad.velocity.x * STEP,
        z = p.z - pad.velocity.z * STEP
      x0 = Math.min(x0, Math.min(x, p.x) - r)
      x1 = Math.max(x1, Math.max(x, p.x) + r)
      z0 = Math.min(z0, Math.min(z, p.z) - r)
      z1 = Math.max(z1, Math.max(z, p.z) + r)
    }
    const terrain = this.world.terrain
    const field = terrain instanceof CraterField ? terrain : null
    const edited = field && field.bedRevision !== this.bedRevision
    const flow = this.world.hydraulics
    const voltage = this.world.feeders?.voltage
    const spout = this.world.spout
    let refresh = false
    for (let i = 0; i < this.fleet.length; i++) {
      const c = this.fleet[i]
      c.shock = 0
      c.pinned = false
      const p = c.position
      c.bedEdited = false
      if (edited) {
        const r = c.radius + 38 * STEP
        const lo = set(this.min, p.x - r, 0, p.z - r),
          hi = set(this.max, p.x + r, 0, p.z + r)
        if (c.clearRoad && c.mode === Mode.Driving) {
          const ahead = c.clearRoad + c.hl + 2,
            x = ahead * c.forward.x,
            z = ahead * c.forward.z
          lo.x += Math.min(0, x) - field.grid.step
          lo.z += Math.min(0, z) - field.grid.step
          hi.x += Math.max(0, x) + field.grid.step
          hi.z += Math.max(0, z) + field.grid.step
          if (field.bedChanged(c.roadRevision, lo, hi)) {
            c.nextLook = c.clearRoad = 0
            set(lo, p.x - r, 0, p.z - r)
            set(hi, p.x + r, 0, p.z + r)
            c.bedEdited = field.bedChanged(this.bedRevision, lo, hi)
          } else c.roadRevision = field.bedRevision
        } else c.bedEdited = field.bedChanged(this.bedRevision, lo, hi)
      }
      const near =
        !c.buried &&
        p.x >= x0 - c.radius &&
        p.x <= x1 + c.radius &&
        p.z >= z0 - c.radius &&
        p.z <= z1 + c.radius
      if (near) copy(p, this.previous)
      else c.touching = false
      if (c.contact) c.contact--
      if (c.dipper) c.dipper--
      const wasFlooded = c.axleDepth > 0 || c.bellyDepth > 0
      if (wasFlooded) {
        c.axleDepth = c.bellyDepth = c.contactY = c.waterImpulse = 0
        c.grip = 1
      }
      let submerged = false
      if (!c.buried && flow?.active) {
        const half = c.level ? c.height * 0.5 : c.extent(Y)
        if (p.y - half < flow.high) submerged = this.flood(c, flow, this.accounts[i], half)
      }
      const flooded = c.axleDepth > 0 || c.bellyDepth > 0
      if (wasFlooded && !flooded && c.mode !== Mode.Loose) c.wet = false
      const windGrip = spout?.speed && !c.buried && !submerged ? this.wind(c, spout) : 1
      if (c.mode !== Mode.Driving && (c.pitchRate || c.dive)) this.suspension(c)
      if (c.mode === Mode.Driving) this.drive(c, voltage, windGrip)
      if (c.mode === Mode.Loose) {
        this.loose(c, flooded ? submerged : this.immerse(c), windGrip === 0)
      } else if (
        c.mode !== Mode.Driving &&
        // A parked vehicle on grade can't lose its road without an edit.
        // Wrecks and elevated vehicles may depend on structural bearings.
        (c.bedEdited ||
          c.onSpan ||
          ((!field || c.mode === Mode.Resting || c.bed > 0) && (this.world.tick + c.id) % 5 === 0))
      )
        this.support(c)
      if (near && !c.buried) this.meetFoot(c)
      if (c.burn) this.fire(c)
      if (!refresh && c.outsideSkin()) {
        // One tumbling car can cover a skin in a handful of ticks. Only
        // its old and new neighbourhoods need a fresh pair list.
        if (c.mode === Mode.Loose) {
          this.invalidate(c.cellX, c.cellZ)
          c.anchorX = p.x
          c.anchorZ = p.z
        } else refresh = true
      }
    }
    if (field) this.bedRevision = field.bedRevision
    this.neighbors(true, refresh)
    if (spray) {
      // Sample after resolving contacts. A vehicle lifted in this tick
      // must not trail water from an imaginary road hanging in the air.
      const tick = this.world.tick
      for (let i = tick & 1; i < this.fleet.length; i += 2) {
        const c = this.fleet[i]
        if (c.mode === Mode.Driving && c.speed > 2.2 && !c.axleDepth && !c.wet && !c.buried)
          this.tread(c, spray, tick + i)
      }
    }
  }

  draw(frame: DrawFrame): void {
    this.models.draw(frame, this.fleet)
  }
}
