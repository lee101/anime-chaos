import { Planting } from '../city/canopy'
import type { Fixture } from '../city/dressing'
import { fairleads } from '../city/marina'
import { damageWeight, rayBox, recordHit, segmentDistanceSq, segmentT } from '../core/damage'
import {
  add,
  alignY,
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  hash32,
  length,
  lerp3,
  madd,
  normalize,
  normalizeQuat,
  quat,
  quatMul,
  rotationAxes,
  rayAabb,
  rotate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { V3 } from '../core/math'
import { INSTANCE_WORDS, Material, Shape } from '../core/scene'
import { Batch, type IndexedMesh } from '../core/scene'
import { sampleSpout } from '../core/squall'
import { BAY, GRAVITY, PLAYER_ID, RayHit, STEP, TERRAIN_ID, waterLevel, wetSample } from '../core/world'
import type {
  BodyView,
  DamageCause,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  Hydraulics,
  Ray,
  RaySource,
  WetSample,
  World,
} from '../core/world'
import { Backwash } from './backwash'
import { Compound } from './compound'
import { CraterField } from './crater'
import { Chunk } from './debris'
import { ShipWake, shipWakes } from './ship-wake'
import { TankTear } from './tank-tear'
import { Ground } from './terrain'
import { TreeFall } from './tree-fall'

const CELL = 12
const TILE = CELL / 2
const BED_CELL = 3 * CELL
const PROPANE = 0.00051 // tonnes per litre of liquid
const PLATE = 0.008 // steel shell gauge, m
const STILL = v3()
const MAX_HEAVE = 1.65
const MAX_SLOPE = 0.46
const SEAWATER = 1.025
const WATER_DENSITY = SEAWATER * 0.78 // seawater × submerged block coefficient
const AIR = 0.001225 // tonnes/m³
const LINE_LIMIT = 0.18 * GRAVITY // breaking load per rated tonne, kN
const BRAID_STIFFNESS = 14.7 // kN per rated tonne at unit strain
const ROOT_TICKS = 6
const UNSUPPORTED = { id: 0, instigator: TERRAIN_ID }
// Effective densities in t/m³: planter boxes, lamp columns and hulls are hollow.
const density = { wood: 0.54, steel: 0.92, concrete: 0.68, glass: 1.6 }
const strength = { wood: 3, steel: 5, concrete: 6, glass: 1.2 }

// Closed vessels are plate, not a solid cylinder of metal. Use the same
// section cap for a fitting both at registration and when it comes loose.
function steelMass(x: number, y: number, z: number, round: boolean, leaf = false): number {
  const area = round ? Math.PI * 0.5 * (x * z + y * (x + z)) : 2 * (x * z + y * (x + z))
  return Math.min(x * y * z * density.steel * (leaf ? 0.001 : 1), area * PLATE * 7.85)
}

class Bounds {
  readonly lo = v3(Infinity, Infinity, Infinity)
  readonly hi = v3(-Infinity, -Infinity, -Infinity)

  include(p: V3, x = 0, y = 0, z = 0): void {
    const { lo, hi } = this
    lo.x = Math.min(lo.x, p.x - x)
    lo.y = Math.min(lo.y, p.y - y)
    lo.z = Math.min(lo.z, p.z - z)
    hi.x = Math.max(hi.x, p.x + x)
    hi.y = Math.max(hi.y, p.y + y)
    hi.z = Math.max(hi.z, p.z + z)
  }

  extend(lo: V3, hi: V3): void {
    this.lo.x = Math.min(this.lo.x, lo.x)
    this.lo.y = Math.min(this.lo.y, lo.y)
    this.lo.z = Math.min(this.lo.z, lo.z)
    this.hi.x = Math.max(this.hi.x, hi.x)
    this.hi.y = Math.max(this.hi.y, hi.y)
    this.hi.z = Math.max(this.hi.z, hi.z)
  }

  span(a: Readonly<V3>, b: Readonly<V3>, x: number, y: number, z: number): void {
    set(this.lo, Math.min(a.x, b.x) - x, Math.min(a.y, b.y) - y, Math.min(a.z, b.z) - z)
    set(this.hi, Math.max(a.x, b.x) + x, Math.max(a.y, b.y) + y, Math.max(a.z, b.z) + z)
  }

  gapSq({ lo, hi }: { lo: V3; hi: V3 }): number {
    const x = Math.max(0, this.lo.x - hi.x, lo.x - this.hi.x)
    const y = Math.max(0, this.lo.y - hi.y, lo.y - this.hi.y)
    const z = Math.max(0, this.lo.z - hi.z, lo.z - this.hi.z)
    return x * x + y * y + z * z
  }

  intersects({ lo, hi }: { lo: V3; hi: V3 }): boolean {
    return (
      this.lo.y <= hi.y &&
      this.hi.y >= lo.y &&
      this.lo.x <= hi.x &&
      this.hi.x >= lo.x &&
      this.lo.z <= hi.z &&
      this.hi.z >= lo.z
    )
  }
}

class Tile extends Bounds {
  readonly props: Prop[] = []

  touches(
    left: number,
    bottom: number,
    front: number,
    right: number,
    top: number,
    back: number,
  ): boolean {
    const { lo, hi } = this
    return (
      bottom <= hi.y &&
      top >= lo.y &&
      left <= hi.x &&
      right >= lo.x &&
      front <= hi.z &&
      back >= lo.z
    )
  }

  remove(prop: Prop, sight: boolean): void {
    // Retire the old silhouette as well as its collider. Hundreds of pieces
    // can cross the same cleared kerb every tick during a collapse.
    set(this.lo, Infinity, Infinity, Infinity)
    set(this.hi, -Infinity, -Infinity, -Infinity)
    let n = 0
    for (const p of this.props) {
      if (p === prop) continue
      this.props[n++] = p
      const bounds = p.envelope ?? (sight ? p.visible : p.bearing)
      this.extend(bounds.lo, bounds.hi)
    }
    this.props.length = n
  }
}

// A sphere crossing the left edge of a query belongs to that first cell.
// All the others start farther right. Pack those starts in column order so
// even a wide solids search visits only two contiguous runs per occupied row.
class Strip {
  readonly crossing: (Prop[] | undefined)[] = []
  readonly starts: Prop[] = []
  readonly offset: number[] = [0]

  index(cols: number): void {
    this.starts.length = 0
    this.offset.length = 1
    for (let x = 0; x < cols; x++) {
      const list = this.crossing[x]
      if (list) for (const p of list) if (p.column === x) this.starts.push(p)
      this.offset.push(this.starts.length)
    }
  }
}

class Cell {
  readonly props: Prop[] = []
  readonly feet = new Bounds()
}

export interface Prop extends BodyView {
  readonly fixture: Fixture
  readonly position: V3
  readonly velocity: V3
  readonly angular: V3
  travel: number
  column: number
  hull?: Hull
  envelope?: Bounds
  readonly anchor: V3
  readonly feet: V3[]
  readonly footprint: Bounds
  readonly visible: Bounds
  readonly bearing: Bounds
  readonly members: Member[]
  readonly solids: Solid[]
  visited: number
  readonly afloat: boolean
  mass: number
  dryMass: number
  member: Batch
  offset: number
  second: number
  integrity: number
  live: boolean
}

// Bounds are for the full visible part, including the soft skin of hedges.
// Keep the original batch index and part ID even when skipping flat decals.
interface Member {
  batch: Batch
  offset: number
  part: number
  round: boolean
  lo: V3
  hi: V3
}

// A bearing face is the same member picked by rays. Only its physical
// half-spans (e.g. a hedge's dense core) and bearing axes are additional.
interface Solid extends Member {
  half: V3
  axes: V3[]
  socketDamage?: number
}

function reach({ half, axes }: Solid, n: V3): number {
  return Math.abs(dot(axes[0], n)) * half.x +
    Math.abs(dot(axes[1], n)) * half.y + Math.abs(dot(axes[2], n)) * half.z
}

// Contact across a weld or a shallow mounting clip. Test in both members'
// frames: the world boxes of a swept arm and the pole can overlap for metres.
function joined(a: Solid, b: Solid, delta: V3, scratch: V3): boolean {
  sub(centerOf(a, delta), centerOf(b, scratch), delta)
  for (let i = 0; i < 6; i++) {
    const n = i < 3 ? a.axes[i] : b.axes[i - 3]
    if (Math.abs(dot(delta, n)) > reach(a, n) + reach(b, n) + 0.035) return false
  }
  return true
}

// The batch already holds the exact float32 centre, even after a hull
// moves. Read it only for narrow contacts, not a second copy per fitting.
export function centerOf({ batch, offset }: Member, out: V3): V3 {
  const d = batch.data
  return set(out, d[offset], d[offset + 1], d[offset + 2])
}

// A berth can have independently destructible bulkheads. Keep adjacent
// waterline boxes together until the intervening section actually fails.
class Hull {
  readonly keelCenter: V3
  readonly along: V3
  readonly across: V3
  readonly aft: V3
  readonly length: number
  readonly beam: number
  readonly draft: number
  readonly freeboard: number
  readonly rest: Float32Array
  readonly indexed: V3
  readonly nextToPrior: boolean
  berth!: Passage
  service?: Passage
  springs?: Spring[]
  wash = false
  // Local surface slopes and elevation at this section's aft end. Storing
  // each end lets a severed bow continue with the parent's pose and rates.
  readonly attitude = v3()
  readonly rate = v3()
  readonly tie = v3()
  yawLimit = 0
  yaw = 0
  yawRate = 0
  moving = false
  loaded = false
  // Bind-space underside quadrature: longitudinal, transverse, area (m²).
  readonly patches: number[] = []
  readonly area: number
  readonly rear: number
  readonly front: number
  readonly width: number
  readonly top: number
  rock = 0
  raised = false
  shoal = -Infinity
  sounded = -1
  // Closed rectangle of flood posts supporting the surveyed keel strips.
  firstPost = -1
  lastPost = -1
  postWidth = 0
  displacement = 0
  depth: number
  impulse = 0
  totalImpulse = 0
  lastExchange = -1
  source = 0
  instigator = 0

  constructor(
    readonly prop: Prop,
    readonly keel: Solid,
    level: number,
    prior: Hull | undefined,
  ) {
    const { half, axes } = keel
    this.keelCenter = centerOf(keel, v3())
    this.indexed = copy(prop.position)
    this.along = copy(axes[0])
    this.across = copy(axes[2])
    this.aft = madd(this.keelCenter, this.along, -half.x)
    this.aft.y = level
    this.beam = 2 * half.z
    this.draft = level - keel.lo.y
    this.freeboard = keel.hi.y - level
    // Equivalent waterplane includes the narrowing bow wedges.
    this.length = prop.mass / (WATER_DENSITY * this.draft * this.beam)
    this.nextToPrior =
      !!prior &&
      prior.keel.batch === keel.batch &&
      Math.abs(this.beam - prior.beam) < 0.01 &&
      Math.abs(this.draft - prior.draft) < 0.01 &&
      dot(this.along, prior.along) > 0.99999 &&
      distanceSq(this.aft, madd(prior.aft, prior.along, prior.length)) < 0.06 ** 2

    // Cache the bind envelope so a break can refit the surviving runs even
    // after their world-space members have crossed half the harbour.
    let rear = 0,
      front = 0,
      width = 0,
      nose = 0
    const arm = v3()
    const box = 2 * half.x
    for (const s of prop.solids) {
      const [a, b, c] = s.axes,
        h = s.half
      sub(centerOf(s, arm), this.aft, arm)
      const u = dot(arm, this.along)
      const du =
        Math.abs(dot(a, this.along)) * h.x +
        Math.abs(dot(b, this.along)) * h.y +
        Math.abs(dot(c, this.along)) * h.z
      const dv =
        Math.abs(dot(a, this.across)) * h.x +
        Math.abs(dot(b, this.across)) * h.y +
        Math.abs(dot(c, this.across)) * h.z
      rear = Math.min(rear, u - du)
      front = Math.max(front, u + du)
      width = Math.max(width, Math.abs(dot(arm, this.across)) + dv)
      const { batch, offset, lo, hi } = s
      if (lo.y < level && hi.y > level && batch.words[offset + 7] >>> 28 === Shape.Wedge)
        nose = Math.max(nose, u + du - box)
    }
    this.rear = rear
    this.front = front
    this.width = width
    this.top = prop.bearing.hi.y
    this.depth = this.draft
    this.area = (box + nose * 0.5) * this.beam
    // The two opposed stem wedges make one taper. Use each strip's area
    // centroid, not a rectangular continuation into air beside the bow.
    for (let tip = 0; tip <= 1; tip++) {
      const run = tip ? nose : box
      const count = Math.ceil(run / 2.6)
      for (let i = 0; i < count; i++) {
        const du = run / count
        const w0 = tip ? this.beam * (1 - i / count) : this.beam
        const w1 = tip ? this.beam * (1 - (i + 1) / count) : this.beam
        const fraction = (w0 + 2 * w1) / (3 * (w0 + w1))
        const u = (tip ? half.x : -half.x) + du * (i + fraction)
        const width = w0 + fraction * (w1 - w0)
        const n = Math.max(2, Math.ceil(width / 2.6))
        // Match the waterplane's second moment even with just two samples
        // across a launch. Midpoints alone lose a quarter of the roll arm.
        const spacing = width / Math.sqrt(n * n - 1)
        for (let j = 0; j < n; j++)
          this.patches.push(u, spacing * (j + 0.5 - n * 0.5), (du * (w0 + w1)) / (2 * n))
      }
    }

    // Most berths only stream bind heights. Follow those with one wash
    // flag per record, then the horizontal centres and quaternions.
    let n = 0
    for (const part of prop.fixture.parts) n += part.count
    const bind = (this.rest = new Float32Array(n * 8))
    let j = 0, pose = 2 * n
    for (const { batch, first, count } of prop.fixture.parts) {
      const d = batch.data
      for (let k = first; k < first + count; k++, j++) {
        const i = k * INSTANCE_WORDS
        bind[j] = d[i + 1]
        bind[pose++] = d[i]
        bind[pose++] = d[i + 2]
        for (let a = 8; a < 12; a++) bind[pose++] = d[i + a]
        if (batch.words[i + 7] >>> 28 === Shape.Triangle && Math.abs(d[i + 1] - level) < 0.1) {
          // The authored stern sheets locate the engine room. Keep the
          // range stable but let the water, not the hull, carry its wash.
          this.wash = true
          bind[n + j] = d[i + 6]
          d[i + 6] = 0
          batch.touch()
        }
      }
    }
  }

  // Calm-water translation already moved the keel, broad phase and every
  // instance. Refit the fittings only for a narrow query, directly from the
  // live pose so the number of render/pick queries cannot affect the solve.
  refit(): void {
    if (!this.raised) return
    this.raised = false
    for (const s of this.prop.solids) {
      const { batch, offset, lo, hi } = s
      const y = batch.data[offset + 1]
      const a = s.axes,
        h = s.half
      const dy = Math.abs(a[0].y) * h.x + Math.abs(a[1].y) * h.y + Math.abs(a[2].y) * h.z + 1e-7
      lo.y = y - dy
      hi.y = y + dy
    }
  }
}

// One helm per connected vessel, not one per damage receiver. Home is the
// bind-pose flotation centre. Keep it even when a bulkhead is subsequently lost.
class Passage {
  readonly at: V3
  readonly home: V3
  readonly heading: number
  readonly half: number
  readonly width: number
  readonly offset: number
  readonly reach: number
  readonly top: number
  readonly mass: number
  readonly invRoll: number
  readonly rollRelief: number
  readonly cruise: number
  readonly hazard = v3()
  readonly drift = v3()
  dangerUntil = -1
  surveyed = 0
  heel = 0
  hornAt = 0
  checkAt = 0
  closing = false
  inbound = false
  departed = false
  disabled = false
  distance = 0
  nextWake = 0.3
  speed = 0
  throttle = 0
  rudder = 0
  helmRate = 0
  lines = 3 // stern and bow, respectively; parted lines cannot reattach
  alongside = 0 // subset carried by live pontoon bitts, not shore pendants
  tension = 0

  constructor(
    boats: Hull[],
    readonly first: number,
    readonly end: number,
    readonly span: number,
    departure?: number,
  ) {
    const { along, aft } = boats[first]
    this.heading = Math.atan2(along.z, along.x)
    this.home = madd(aft, along, span * 0.5)
    this.at = copy(this.home)
    let rear = 0,
      bow = 0,
      width = 0,
      mass = 0,
      top = aft.y,
      fuel = 0
    const arm = v3()
    for (let i = first; i < end; i++) {
      const section = boats[i]
      section.berth = this
      const p = section.prop
      mass += p.mass
      fuel += p.fixture.fuel ?? 0
      top = Math.max(top, section.top)
      const u = dot(sub(section.aft, this.home, arm), along)
      rear = Math.min(rear, u + section.rear)
      bow = Math.max(bow, u + section.front)
      width = Math.max(width, section.width)
    }
    this.half = (bow - rear) / 2
    this.offset = (bow + rear) / 2
    this.width = width
    this.reach = Math.hypot(this.half + Math.abs(this.offset), width)
    this.top = top
    this.mass = mass
    // Roll radius includes the depth of the loaded shell and entrained
    // water. A high rig raises G above B, reducing GM = Iwp/V - BG.
    const { beam, draft, freeboard } = boats[first]
    const bg = draft * 0.5 + Math.min(0.3 * draft, (top - aft.y) * 0.06)
    this.invRoll = 1 / (mass * (0.105 * beam ** 2 + (draft + freeboard) ** 2 / 12))
    this.rollRelief = Math.min(0.6, (12 * bg * draft) / (beam * beam))
    this.cruise = clamp(7.4 - 0.14 * this.half, 3.6, 6.3)
    // A launch is single hulled. A pontoon has no engine; a feeder under
    // the loader has no running stern. Only dispatch the working fleet.
    if (departure !== undefined && end > first + 1 && fuel && boats[first].wash) {
      for (let i = first; i < end; i++) boats[i].service = this
      this.checkAt = departure
    }
  }
}

// A spring follows its two *sections*, not the original centres of the
// vessels. A cut through the middle of a finger leaves both ends usable.
class Eye {
  readonly at = v3()
  readonly bend = v3()
  readonly tip = v3()
  private readonly priorBend = v3()
  private readonly priorTip = v3()
  paid = 0

  constructor(
    readonly hull: Hull,
    readonly u: number,
    readonly height: number,
    readonly v: number,
  ) {
    this.follow()
  }

  follow(): void {
    const { keel, keelCenter, draft } = this.hull
    const [a, n, t] = keel.axes
    const { u, v, at } = this
    const y = this.height + draft - keel.half.y
    at.y = keelCenter.y + a.y * u + n.y * y + t.y * v
    // Heave leaves the horizontal coordinates of every fitting intact.
    if (this.hull.raised) return
    at.x = keelCenter.x + a.x * u + n.x * y + t.x * v
    at.z = keelCenter.z + a.z * u + n.z * y + t.z * v
  }

  loose(paid: number, cut: V3, recoil: number): void {
    if (!this.hull.prop.live || !paid) return
    this.paid = paid
    if (cut !== this.tip) {
      copy(cut, this.tip)
      lerp3(this.at, cut, 0.5, this.bend)
    }
    // A line under strain recoils towards its own fitting. Carry the
    // fitting's translation into the first free interval, not a world pin.
    const v = this.hull.prop.velocity
    lerp3(this.at, this.tip, 1 + recoil, this.priorTip)
    lerp3(this.at, this.bend, 1 + recoil, this.priorBend)
    madd(this.priorTip, v, -STEP, this.priorTip)
    madd(this.priorBend, v, -STEP, this.priorBend)
  }

  // Two inextensible links. Water drags only the immersed part of the
  // fall; motion of the pontoon alone can pull it back out of a current.
  fall(water: Hydraulics, wet: WetSample): void {
    this.follow()
    const length = this.paid * 0.5
    const side = this.hull.keel.axes[2]
    const sign = Math.sign(this.v)
    const edge = Math.min(length * 0.8, Math.max(0.09, this.hull.beam / 2 - Math.abs(this.v) + 0.09))
    for (let j = 0; j < 2; j++) {
      const a = j ? this.bend : this.at
      const p = j ? this.tip : this.bend
      const old = j ? this.priorTip : this.priorBend
      const flow = water.active && water.sample(p.x, p.z, wet)
      const level = flow ? wet.level : this.hull.aft.y
      const immersion = clamp((level - p.y) * 5, 0, 1)
      const drag = immersion * 0.23
      const retain = 1 - 1.3 * STEP - drag
      const dx = (p.x - old.x) * retain + (flow ? drag * wet.vx * STEP : 0)
      const dz = (p.z - old.z) * retain + (flow ? drag * wet.vz * STEP : 0)
      const dy = (p.y - old.y) * retain + (flow ? drag * wet.rise * STEP : 0)
      copy(p, old)
      set(p, p.x + dx, p.y + dy + (1.18 * immersion - 1) * GRAVITY * STEP ** 2, p.z + dz)
      // The loose end runs down the outside of the rubbing strake.
      const out =
        sign *
        ((p.x - this.at.x) * side.x + (p.y - this.at.y) * side.y + (p.z - this.at.z) * side.z)
      if (out < edge) madd(p, side, sign * (edge - out), p)
      const span = distanceSq(a, p)
      if (span) lerp3(a, p, length / Math.sqrt(span), p)
    }
  }
}

class Spring extends Bounds {
  readonly length: number
  readonly scale: number
  readonly radius: number
  readonly batch: Batch
  readonly first: number
  private readonly rotation = quat()
  private readonly drop = v3()
  private readonly points: V3[]
  fast = true
  private haul = false

  constructor(
    readonly rail: Eye,
    readonly bitt: Eye,
    readonly bit: number,
  ) {
    super()
    const { hull } = rail
    hull.berth.alongside |= bit
    for (const h of [hull, bitt.hull]) {
      h.springs ??= []
      h.springs.push(this)
    }
    const chord = Math.sqrt(distanceSq(rail.at, bitt.at))
    this.length = chord + Math.max(0.1, chord * 0.045)
    // Rate the braid for the lighter partner, not a ferry's displacement
    // applied to a single floating finger. Keep that rating through a cut.
    this.scale = Math.min(hull.berth.mass, bitt.hull.berth.mass)
    this.radius = clamp(0.011 * Math.sqrt(this.scale), 0.027, 0.052)
    this.points = [rail.at, rail.bend, rail.tip, bitt.bend, bitt.at]
    // Soft rope spans two independent ranges. Append after all solid ranges
    // are sealed, never to either set of ray or contact members.
    const batch = (this.batch = hull.keel.batch)
    this.first = batch.count * INSTANCE_WORDS
    const d = 2 * this.radius
    for (let i = 0; i < 4; i++)
      batch.shape(Shape.Cylinder, 0, 0, 0, d, 0, d, i & 1 ? 0xf0d39c : 0xc29156, Material.Wood)
    this.hang()
    this.publish()
  }

  private strand(i: number, a: V3, b: V3): void {
    const d = this.batch.data
    const x = b.x - a.x,
      y = b.y - a.y,
      z = b.z - a.z
    const q = alignY(x, y, z, this.rotation)
    d[i] = a.x + x * 0.5
    d[i + 1] = a.y + y * 0.5
    d[i + 2] = a.z + z * 0.5
    d[i + 5] = Math.sqrt(x * x + y * y + z * z)
    d[i + 8] = q.x
    d[i + 9] = q.y
    d[i + 10] = q.z
    d[i + 11] = q.w
  }

  private hang(): void {
    const { rail, bitt, drop, radius } = this
    rail.follow()
    bitt.follow()
    const a = rail.at,
      b = bitt.at
    const d2 = distanceSq(a, b)
    const l2 = this.length ** 2
    // Four chords on a parabola normal to the span: the two pairs have
    // lengths sqrt(d²+9s²)/4 and sqrt(d²+s²)/4. Solve their sum for sag
    // rather than stretching the rope whenever the two decks draw closer.
    if (d2 < l2) {
      const s = Math.sqrt((2 * (l2 - d2)) / (5 + Math.sqrt(9 + 16 * d2 / l2)))
      const dx = b.x - a.x,
        dy = b.y - a.y,
        dz = b.z - a.z
      set(drop, dx * dy, -dx * dx - dz * dz, dz * dy)
      scale(normalize(drop, drop), s, drop)
    } else set(drop, 0, 0, 0)
    madd(lerp3(a, b, 0.25, rail.bend), drop, 0.75, rail.bend)
    madd(lerp3(a, b, 0.75, bitt.bend), drop, 0.75, bitt.bend)
    madd(lerp3(a, b, 0.5, rail.tip), drop, 1, rail.tip)
    copy(rail.tip, bitt.tip)
    const u = rail.bend, v = rail.tip, w = bitt.bend
    set(
      this.lo,
      Math.min(a.x, u.x, v.x, w.x, b.x) - radius,
      Math.min(a.y, u.y, v.y, w.y, b.y) - radius,
      Math.min(a.z, u.z, v.z, w.z, b.z) - radius,
    )
    set(
      this.hi,
      Math.max(a.x, u.x, v.x, w.x, b.x) + radius,
      Math.max(a.y, u.y, v.y, w.y, b.y) + radius,
      Math.max(a.z, u.z, v.z, w.z, b.z) + radius,
    )
  }

  // A beam can sever a bight without hitting a deck. Test the actual four
  // spans against the finite sweep; the rope itself is not hard cover.
  cutBy(e: DamageEvent, axis: V3, at: V3, arm: V3, edge: V3): boolean {
    const { from, to } = e
    const d2 = to ? dot(axis, axis) : 0
    for (let j = 0; j < 4; j++) {
      const a = this.points[j],
        b = this.points[j + 1]
      if (to && d2) {
        sub(a, from, arm)
        sub(b, a, edge)
        const u = dot(edge, edge),
          v = dot(edge, axis),
          w = dot(arm, axis)
        const det = d2 * u - v * v
        const t = det > 0 ? clamp((v * w - d2 * dot(arm, edge)) / det, 0, 1) : 0
        madd(from, axis, clamp((w + t * v) / d2, 0, 1), at)
      } else copy(from, at)
      lerp3(a, b, segmentT(a, b, at), at)
      if (damageWeight(e, at, this.radius) * e.amount > 0.2) return true
    }
    return false
  }

  part(cut?: V3): void {
    if (!this.fast) return
    this.fast = false
    const { rail, bitt } = this
    const d = Math.sqrt(distanceSq(rail.at, bitt.at))
    const recoil = Math.max(0, 1 - this.length / d)
    if (cut) {
      const a = Math.sqrt(distanceSq(rail.at, cut))
      const b = Math.sqrt(distanceSq(bitt.at, cut))
      const paid = this.length * (a / (a + b))
      rail.loose(paid, cut, recoil)
      bitt.loose(this.length - paid, cut, recoil)
    } else {
      rail.loose(this.length / 2, rail.tip, recoil)
      bitt.loose(this.length / 2, bitt.tip, recoil)
    }
  }

  private publish(): boolean {
    const { batch, first, fast } = this
    let visible = false
    for (let j = 0; j < 2; j++) {
      const eye = j ? this.bitt : this.rail
      const i = first + 2 * j * INSTANCE_WORDS
      if (!fast && (!eye.hull.prop.live || !eye.paid)) {
        const d = batch.data
        const k = i + INSTANCE_WORDS
        d[i + 4] = d[i + 5] = d[i + 6] = d[k + 4] = d[k + 5] = d[k + 6] = 0
        continue
      }
      visible = true
      this.strand(i, eye.at, eye.bend)
      this.strand(i + INSTANCE_WORDS, eye.bend, eye.tip)
    }
    batch.touch()
    return visible
  }

  lost(h: Hull): void {
    this.part(h === this.rail.hull ? this.rail.at : this.bitt.at)
    this.publish()
  }

  advance(water: Hydraulics, wet: WetSample): boolean {
    const { rail, bitt } = this
    if (this.fast && !(rail.hull.berth.lines & this.bit)) {
      // A deliberate departure slips the whole eye off the bitt. Haul
      // aboard, rather than leaving two broken ends at every departure.
      this.part(bitt.at)
      this.haul = true
    }
    if (this.fast) this.hang()
    else {
      if (this.haul) rail.paid = Math.max(0, rail.paid - 2.7 * STEP)
      if (rail.paid && rail.hull.prop.live) rail.fall(water, wet)
      if (bitt.paid && bitt.hull.prop.live) bitt.fall(water, wet)
    }
    return this.publish()
  }
}

// The horizontal shadow of a tilted box can have six edges. Store the
// three projected half-edges, never a borrowed body or its enclosing AABB.
class Obstacle {
  x = 0
  z = 0
  ux = 0
  uz = 0
  vx = 0
  vz = 0
  wx = 0
  wz = 0

  blocks(x: number, z: number, c: number, s: number, half: number, width: number): boolean {
    const dx = x - this.x,
      dz = z - this.z
    const { ux, uz, vx, vz, wx, wz } = this
    // First the ship's normals, then the perpendicular to each nonzero
    // projected edge. No normalisation needed on nearly vertical edges.
    const u = ux * c + uz * s,
      v = vx * c + vz * s,
      w = wx * c + wz * s
    if (Math.abs(dx * c + dz * s) > half + Math.abs(u) + Math.abs(v) + Math.abs(w)) return false
    const a = uz * c - ux * s,
      b = vz * c - vx * s,
      d = wz * c - wx * s
    if (Math.abs(dz * c - dx * s) > width + Math.abs(a) + Math.abs(b) + Math.abs(d)) return false
    const uv = Math.abs(ux * vz - uz * vx)
    const uw = Math.abs(ux * wz - uz * wx)
    const vw = Math.abs(vx * wz - vz * wx)
    return (
      Math.abs(dz * ux - dx * uz) <= uv + uw + half * Math.abs(a) + width * Math.abs(u) &&
      Math.abs(dz * vx - dx * vz) <= uv + vw + half * Math.abs(b) + width * Math.abs(v) &&
      Math.abs(dz * wx - dx * wz) <= uw + vw + half * Math.abs(d) + width * Math.abs(w)
    )
  }
}

const HELMS = [0, 0.42, -0.42, 1, -1]

// Same travelling packet as waterShocks, reduced once per tick, not per
// hull sample. Ground owns the slots; keep provenance separately for the
// delayed collision when a crest tears through a mooring.
class Swell {
  x = 0
  z = 0
  birth = -Infinity
  amplitude = 0
  radius = 0
  width = 0
  height = 0
  speed = 0
  id = 0
  instigator = PLAYER_ID

  observe(slots: Float32Array, i: number, cause?: DamageCause): void {
    if (this.birth === slots[i + 2] && this.amplitude === slots[i + 3]) return
    this.x = slots[i]
    this.z = slots[i + 1]
    this.birth = slots[i + 2]
    this.amplitude = slots[i + 3]
    this.id = cause?.id ?? 0
    this.instigator = cause?.instigator ?? PLAYER_ID
  }

  advance(time: number): boolean {
    const age = time - this.birth
    if (!this.amplitude || age < 0 || age >= 5.5) return false
    this.speed = 8.3 + 1.6 * this.amplitude
    this.radius = this.amplitude + this.speed * age
    this.width = 1.05 + 0.83 * this.amplitude + 0.36 * age
    this.height =
      (this.amplitude * (1 - smoothstep(3, 5.5, age))) / Math.sqrt(1 + 0.19 * this.radius)
    return true
  }
}

class Contact {
  prop!: Prop
  solid!: Solid
  striker?: Chunk
  radius = 0
  readonly cause = { id: 0, instigator: 0 }
  readonly point = v3()
  readonly kick = v3()
}

// Spilled fuel stays at the breach, not on an arbitrary flying piece of
// casing. Only ruptured vessels enter the active list. Queue slots and their
// vectors are borrowed, so retain the two numbers of the cause, never a slot.
class Spill {
  readonly at = v3()
  readonly cause = { id: 0, instigator: 0 }
  readonly blast = {
    kind: 'blast' as const,
    source: 0,
    from: this.at,
    radius: 0,
    amount: 0,
    impulse: 0,
    groundCoupling: 0,
  }
  readonly heat = { kind: 'thermal' as const, source: 0, from: this.at, radius: 0, amount: 0 }
  scale = 0
  age = 0
  fuse = 0
  duration = 0

  ignite(p: Prop, litres: number, cause: DamageCause, hot: boolean): void {
    copy(p.position, this.at)
    this.cause.id = cause.id
    this.cause.instigator = cause.instigator
    // Similar pressure fronts scale with the cube root of the charge.
    const k = (this.scale = Math.cbrt(litres / 1000))
    this.age = hot ? -3 : -12
    this.fuse = 15 + (hash32(p.id) & 15)
    this.duration = this.fuse + Math.round(180 + 175 * k)
    const { blast, heat } = this
    blast.source = heat.source = p.id
    blast.radius = 2 + 8.5 * k
    blast.amount = 48 * k
    blast.impulse = 27 * k
    blast.groundCoupling = 0.09 + 0.035 * k
    heat.radius = 2 + 2.4 * k
    heat.amount = 5 + 2 * k
  }

  step({ terrain, damage, effects, hydraulics }: World): boolean {
    const t = ++this.age
    if (t <= 0) return true
    const { at, scale: k, fuse, duration } = this
    if (t === fuse || t % 10 === 1) {
      // A fuel slick rides the surface; on land it settles into the crater.
      const sea = hydraulics ? hydraulics.level(at.x, at.z) : terrain.water(at.x, at.z)
      at.y = Math.max(terrain.height(at.x, at.z), sea) + 0.27
      if (t === fuse) {
        // The blast plume owns ignition light, sound and camera response.
        effects.burst('blast', at, Math.min(5, 1.45 * k))
        this.cause.id = damage.enqueue(this.blast, this.cause)
      }
      if (t % 10 === 1) {
        if (t === 1) effects.sound('fire', at, Math.min(1.3, 0.52 * k))
        const strength = (0.35 + 0.44 * k) * Math.min(1, (duration - t) / 100)
        effects.burst('fire', at, strength)
        if (t > fuse && t % 40 === 1) damage.enqueue(this.heat, this.cause)
      }
    }
    return t < duration
  }
}

const UP = v3(0, 1, 0)
const CARDINAL = [v3(1, 0, 0), UP, v3(0, 0, 1)]

// The two heel pins constrain the same skinned body that takes external
// collisions. A torn trestle cannot constrain it, nor can a pin keep pulling
// after the lower chord lands on the machinery deck.
class Heel {
  readonly pin = v3()
  readonly axis: V3
  readonly inertia: number
  readonly radius: number

  constructor(readonly owner: Prop, chord: Solid, axis: V3, center: V3, size: V3) {
    this.axis = copy(axis)
    madd(centerOf(chord, this.pin), chord.axes[1], -chord.half.y, this.pin)
    madd(this.pin, axis, dot(center, axis) - dot(this.pin, axis), this.pin)
    this.radius = Math.sqrt(distanceSq(center, this.pin))
    this.inertia = (size.x ** 2 + size.y ** 2) / 12
  }
}

// A winch line is tension-only; it cannot become a rigid spear between
// the sheave and the falling hook. Lump the slack rope into the end fitting.
// Only the struck fabrication receives impulse. A lost support releases
// its dependants from rest, with the locks still carrying any secured box.
class Hoist {
  private readonly position = v3()
  private readonly size = v3()
  private readonly spin = v3()
  private readonly velocity = v3()
  private readonly rotation = quat()
  private readonly inverse = quat()
  private readonly point = v3()
  private readonly axes = [v3(), v3(), v3()]
  private readonly pins = new WeakMap<Batch, Heel>()

  // Project the incoming angular momentum about the bearing, including
  // the orbital part. Solve the next chord of the arc for Rubble's exact
  // ballistic advance. Gravity acts once, in Rubble; there is no pose write.
  private hold(heel: Heel, p: V3, v: V3, spin: V3, mass: number): boolean {
    const { pin, axis, inertia, radius } = heel
    const { point: r, axes: [tangent, delta, twist], inverse } = this
    sub(p, pin, r)
    cross(axis, r, tangent)
    const total = inertia + radius ** 2
    const rate = (inertia * dot(axis, spin) + dot(tangent, v) - 0.5 * STEP * GRAVITY * tangent.y) / total
    scale(axis, rate, twist)
    sub(twist, spin, twist)
    madd(r, axis, -dot(axis, r), delta)
    rotate(axisAngle(axis, rate * STEP, inverse), scale(delta, radius / length(delta), delta), delta)
    scale(sub(delta, r, delta), 1 / STEP, delta)
    delta.y += 0.5 * GRAVITY * STEP
    sub(delta, v, delta)
    // Two 80 mm pins in double shear, tau_y ~ 0.58 Fy (235 MPa).
    const limit = 4 * Math.PI * 0.04 ** 2 * 0.58 * 235000 * STEP
    if (mass ** 2 * (dot(delta, delta) + inertia * dot(twist, twist)) > limit ** 2) return false
    add(v, delta, v)
    add(spin, twist, spin)
    return true
  }

  support(body: Chunk, skin: Batch): Prop | undefined {
    const heel = this.pins.get(skin)
    if (!heel) return
    if (heel.owner.live && body.axes[1].y > 0 &&
      this.hold(heel, body.position, body.velocity, body.spin, body.mass)) return heel.owner
    this.pins.delete(skin)
  }

  // An edge can shear the line without ever crossing the slab's centre
  // ray. Cap that transfer by the remaining closing speed at the actual
  // contact, and debit the same impulse and couple from the striker.
  private exchange(a: Chunk, at: V3, mass: number): void {
    const { position, velocity, spin, point: r, axes: [torque, response] } = this
    const ratio = mass / a.mass
    cross(sub(at, a.position, r), velocity, torque)
    set(response, 0, 0, 0)
    const { x, y, z } = a.size
    for (let i = 0; i < 3; i++) {
      const n = a.axes[i]
      const d = i === 0 ? y * y + z * z : i === 1 ? x * x + z * z : x * x + y * y
      madd(response, n, 12 * dot(n, torque) / d, response)
    }
    const speed = dot(a.velocity, velocity) + dot(a.spin, torque)
    const change = dot(velocity, velocity) * (1 + ratio) + ratio * dot(torque, response)
      + dot(spin, cross(sub(at, position, r), velocity, r))
    const transfer = clamp(speed / change, 0, 1)
    madd(a.velocity, velocity, -transfer * ratio, a.velocity)
    madd(a.spin, response, -transfer * ratio, a.spin)
    scale(velocity, transfer, velocity)
    scale(spin, transfer, spin)
  }

  drop(
    world: World, p: Prop, first: number, rigid: number, end: number,
    cause: DamageCause, at: V3, kick: V3, striker?: Chunk,
  ): void {
    const { batch, first: base } = p.fixture.parts[0]
    end = Math.min(end, base + p.solids.length)
    if (first >= end) return
    const { position, rotation, inverse, point, size, spin, velocity, axes } = this
    const core = p.solids[rigid - base]
    const d = batch.data, k = core.offset
    set(rotation, d[k + 8], d[k + 9], d[k + 10])
    rotation.w = d[k + 11]
    const jib = rigid === p.fixture.hoist!.chord
    if (jib) {
      // Keep local Z across the lattice for every slew and luff angle.
      const n = core.axes[1]
      yawQuat(Math.atan2(n.z, n.x), rotation)
      quatMul(rotation, axisAngle(CARDINAL[2], -Math.acos(clamp(n.y, -1, 1)), inverse), rotation)
    }
    normalizeQuat(rotation, rotation)
    rotationAxes(rotation, axes[0], axes[1], axes[2])
    scale(rotation, -1, inverse)
    inverse.w = rotation.w
    let mass = 0
    set(position, 0, 0, 0)
    for (let i = first; i < end; i++) {
      const s = p.solids[i - base]
      const { x, y, z } = s.half
      const m = steelMass(2 * x, 2 * y, 2 * z, s.round)
      mass += m
      madd(position, centerOf(i < rigid ? core : s, point), m, position)
    }
    scale(position, 1 / mass, position)
    // The long lattice needs its head-heavy mass centre for the hinge.
    // Model the lifted block or locked freight as a uniform contact box
    // instead: its top and bottom faces must both stack on the apron.
    for (let i = 0; i < 3; i++) {
      const axis = axes[i]
      let hi = -Infinity, lo = Infinity
      for (let j = rigid; j < end; j++) {
        const s = p.solids[j - base]
        const offset = dot(sub(centerOf(s, point), position, point), axis)
        const half = reach(s, axis)
        lo = Math.min(lo, offset - half)
        hi = Math.max(hi, offset + half)
      }
      if (!jib) madd(position, axis, 0.5 * (hi + lo), position)
      size[i === 0 ? 'x' : i === 1 ? 'y' : 'z'] = (jib ? 2 * Math.min(-lo, hi) : hi - lo) - 0.02
    }
    const skin = new Batch(end - rigid)
    scale(rotate(inverse, position, point), -1, point)
    skin.appendTransformed(batch, point, inverse, rigid, end - rigid)
    for (let i = 0; i < skin.count; i++) skin.data[i * INSTANCE_WORDS + 3] = 0
    // I^-1 (r × J), in the actual contact box's principal axes. Limit
    // translation and rotation together: a long lever cannot multiply
    // the available work, even for an impulse on a thin fall.
    scale(kick, 0.25 / mass, velocity)
    rotate(inverse, cross(sub(at, position, point), velocity, point), point)
    const { x, y, z } = size
    set(spin, 12 * point.x / (y * y + z * z), 12 * point.y / (x * x + z * z), 12 * point.z / (x * x + y * y))
    const v2 = dot(velocity, velocity)
    if (v2) {
      const energy = v2 + dot(spin, point)
      const factor = Math.min(1, 13 / Math.sqrt(v2), 2.6 / length(spin), Math.sqrt(16 * v2 / energy))
      scale(velocity, factor, velocity)
      scale(rotate(rotation, spin, spin), factor, spin)
      if (striker) this.exchange(striker, at, mass)
    }
    if (jib && p.live) {
      const heel = new Heel(p, core, axes[2], position, size)
      if (this.hold(heel, position, velocity, spin, mass)) this.pins.set(skin, heel)
    }
    world.spawnDebris({ material: 'steel', skin, position, rotation, size, mass, velocity, spin, cause })
    p.dryMass -= mass
    p.mass = p.dryMass
  }
}

// A uniform set of grid posts certifies both triangles of every cell
// beneath the fixture. On a kerb, bank or grid edge use individual grades.
function levelFooting(field: CraterField, { lo, hi }: Bounds, bed: number): boolean {
  const { x, z, step, cols, rows, heights } = field.grid
  const left = Math.floor((lo.x - x) / step)
  const right = Math.ceil((hi.x - x) / step)
  const front = Math.floor((lo.z - z) / step)
  const back = Math.ceil((hi.z - z) / step)
  if (left < 0 || front < 0 || right >= cols || back >= rows) return false
  for (let j = front; j <= back; j++) {
    for (let k = j * cols + left, end = j * cols + right; k <= end; k++)
      if (heights[k] !== bed) return false
  }
  return true
}

const meshExtents = new WeakMap<IndexedMesh, V3>()

function extent(mesh: IndexedMesh): V3 {
  let h = meshExtents.get(mesh)
  if (!h) {
    h = v3()
    for (let i = 0; i < mesh.count * mesh.stride; i += mesh.stride) {
      h.x = Math.max(h.x, Math.abs(mesh.data[i]))
      h.y = Math.max(h.y, Math.abs(mesh.data[i + 1]))
      h.z = Math.max(h.z, Math.abs(mesh.data[i + 2]))
    }
    meshExtents.set(mesh, h)
  }
  return h
}

// Fronds are sparse custom meshes. Their bounding boxes alone would make a
// roof of invisible cover. Test only candidate crowns, in unscaled mesh space.
function meshHit(mesh: IndexedMesh, ray: Ray, size: V3, normal: V3): number {
  const { data: d, indices, stride } = mesh
  const o = ray.origin,
    v = ray.direction
  const x = o.x / size.x,
    y = o.y / size.y,
    z = o.z / size.z
  const dx = v.x / size.x,
    dy = v.y / size.y,
    dz = v.z / size.z
  let best = Infinity
  for (let j = 0; j < mesh.indexCount; j += 3) {
    const a = indices[j] * stride,
      b = indices[j + 1] * stride,
      c = indices[j + 2] * stride
    const ux = d[b] - d[a],
      uy = d[b + 1] - d[a + 1],
      uz = d[b + 2] - d[a + 2]
    const vx = d[c] - d[a],
      vy = d[c + 1] - d[a + 1],
      vz = d[c + 2] - d[a + 2]
    const px = dy * vz - dz * vy,
      py = dz * vx - dx * vz,
      pz = dx * vy - dy * vx
    const det = ux * px + uy * py + uz * pz
    if (Math.abs(det) < 1e-10) continue
    const tx = x - d[a],
      ty = y - d[a + 1],
      tz = z - d[a + 2]
    const u = (tx * px + ty * py + tz * pz) / det
    if (u < 0 || u > 1) continue
    const qx = ty * uz - tz * uy,
      qy = tz * ux - tx * uz,
      qz = tx * uy - ty * ux
    const w = (dx * qx + dy * qy + dz * qz) / det
    if (w < 0 || u + w > 1) continue
    const t = (vx * qx + vy * qy + vz * qz) / det
    if (t < 0 || t > ray.range || t >= best) continue
    best = t
    set(
      normal,
      (uy * vz - uz * vy) / size.x,
      (uz * vx - ux * vz) / size.y,
      (ux * vy - uy * vx) / size.z,
    )
    if (det < 0) scale(normal, -1, normal)
  }
  if (best < Infinity) normalize(normal, normal)
  return best
}

export class Fixtures implements DamageReceiver, RaySource {
  private readonly strips: (Strip | undefined)[]
  private readonly grounded: Cell[] = []
  private readonly moored: Hull[] = []
  private readonly springs: Spring[] = []
  private readonly wet = wetSample()
  private readonly wake?: ShipWake
  private readonly obstacles: Obstacle[] = []
  private obstacleCount = 0
  private survey = 0
  private vessel!: Passage
  private bottom = 0
  private overhead = 0
  private readonly swells: Swell[] = []
  private readonly fronts: Swell[] = []
  private readonly incidentFronts: Swell[] = []
  private frontCount = 0
  private readonly pivot = v3()
  private readonly ride = v3()
  private readonly drift = v3()
  private readonly turn = quat()
  private readonly tilt = quat()
  private readonly omega = v3()
  private readonly slam = {
    kind: 'kinetic' as const,
    source: TERRAIN_ID,
    from: v3(),
    direction: v3(),
    radius: 0.12,
    amount: 0,
    impulse: 0,
    groundCoupling: 0,
  }
  private tank?: TankTear
  private hoist?: Hoist
  private pinned?: Prop
  private treeFall?: TreeFall
  private readonly spills: Spill[] = []
  private burning = 0
  private bedRevision = 0
  private readonly sight: (Tile | undefined)[]
  private readonly contactTiles: (Tile | undefined)[]
  private readonly volume = new Bounds()
  private readonly impact = new Bounds()
  private reachSq = 0
  private readonly sweep = v3()
  private sightCeiling = -Infinity
  private queryId = 0
  private readonly cols: number
  private readonly rows: number
  private readonly left: number
  private readonly top: number
  private live = 0
  private readonly end = v3()
  private readonly local = { origin: v3(), direction: v3(), range: 0 }
  private readonly center = v3()
  private readonly size = v3()
  private readonly min = v3()
  private readonly max = v3()
  private readonly rotation = quat()
  private readonly inverse = quat()
  private readonly point = v3()
  private readonly contact = v3()
  private readonly force = v3()
  private readonly impulse = v3()
  private readonly velocity = v3()
  private readonly spin = v3()
  private readonly offset = v3()
  private readonly hit = new RayHit()
  private readonly start = v3()
  private readonly travel = v3()
  private readonly edge = v3()
  private readonly normal = v3()
  private entry = 0
  private exit = 0
  private depth = 0
  private readonly pending: Contact[] = []
  private readonly branch: Solid[] = []
  private cord?: Solid
  private contacts = 0
  private initial = true
  private ceiling = -Infinity

  constructor(
    private readonly world: World,
    fixtures: readonly Fixture[],
  ) {
    // Bound fixed props while they're hot. Hull travel is known only once
    // contiguous sections have been surveyed below. Snap the union once.
    const bounds = this.volume
    const props = new Array<Prop>(fixtures.length)
    const softAxes = [v3(), v3(), v3()]
    for (let i = 0; i < fixtures.length; i++) {
      const p = (props[i] = this.prepare(fixtures[i], softAxes))
      if (!p.hull) bounds.include(p.position, p.radius, 0, p.radius)
    }
    // Reserve the full heel envelope once. Exact bounds and axes follow
    // only the boats in motion; no grid rebuild or city-wide batch edits.
    const boats = this.moored
    if (boats.length && !world.hydraulics && world.terrain instanceof Ground) {
      for (let i = 0; i < world.terrain.ripples.length; i += 4) {
        const w = new Swell()
        this.swells.push(w)
        this.fronts.push(w)
        this.incidentFronts.push(w)
      }
    }
    let departure = 3 / STEP
    let margin = 0
    for (let i = 0; i < boats.length;) {
      let end = i + 1
      while (end < boats.length && boats[end].nextToPrior) end++
      const first = boats[i],
        last = boats[end - 1]
      const bow = madd(last.aft, last.along, last.length, this.point)
      // The stern line takes up first. Keep its station through a break so
      // neither surviving end jumps sideways when its flotation centre moves.
      const span = dot(sub(bow, first.aft, this.edge), first.along)
      const slack = Math.min(1.65, 0.52 * first.beam)
      const berth = new Passage(boats, i, end, span, departure)
      // Allow the preceding vessel to clear one length before opening
      // the next slot. A blocked berth waits for a navigable departure.
      if (first.service) departure += Math.ceil((span / berth.cruise + 2) / STEP)
      for (; i < end; i++) {
        const section = boats[i]
        madd(first.aft, first.along, span * 0.3, section.tie)
        section.yawLimit = Math.min(0.22, slack / (span * 0.7))
        const p = section.prop
        const arm = Math.sqrt(
          Math.max(distanceSq(first.aft, p.position), distanceSq(bow, p.position)),
        )
        p.travel = MAX_SLOPE * (arm + p.radius)
        const r = p.radius + p.travel
        bounds.include(p.position, r, 0, r)
        margin = Math.max(margin, p.radius + TILE)
      }
    }
    if (boats.length && world.hydraulics instanceof Backwash) {
      const { basin } = world.hydraulics
      this.wake = shipWakes.get(basin) ?? new ShipWake(basin)
    }
    if (world.hydraulics && boats.length) {
      const docks = boats.filter((h) => fairleads.get(h.prop.fixture)?.kind === 'bitt')
      if (docks.length)
        for (let i = 0; i < boats.length; i = boats[i].berth.end)
          this.makeFast(boats[i].berth, docks)
    }
    if (margin && world.terrain instanceof Ground) {
      const g = world.terrain.grid
      bounds.lo.x = Math.min(bounds.lo.x, g.x - margin)
      bounds.lo.z = Math.min(bounds.lo.z, g.z - margin)
      bounds.hi.x = Math.max(bounds.hi.x, g.x + g.step * (g.cols - 1) + margin)
      bounds.hi.z = Math.max(bounds.hi.z, g.z + g.step * (g.rows - 1) + margin)
    }
    const left = (this.left = Math.floor(bounds.lo.x / CELL))
    const top = (this.top = Math.floor(bounds.lo.z / CELL))
    const right = Math.floor(bounds.hi.x / CELL)
    const bottom = Math.floor(bounds.hi.z / CELL)
    this.cols = props.length ? right - left + 1 : 0
    this.rows = props.length ? bottom - top + 1 : 0
    const slots = 4 * this.cols * this.rows
    this.strips = new Array(2 * this.rows)
    this.sight = new Array(slots)
    this.contactTiles = new Array(slots)
    const beds: (Cell | undefined)[] = []
    const across = Math.ceil((this.cols * CELL) / BED_CELL)
    for (const prop of props) {
      const { x, z } = prop.position
      this.indexSphere(prop, true, false)
      if (!prop.afloat) {
        const i = Math.floor((x - left * CELL) / BED_CELL)
        const j = Math.floor((z - top * CELL) / BED_CELL)
        const cell = (beds[i + j * across] ??= new Cell())
        if (!cell.props.length) this.grounded.push(cell)
        cell.props.push(prop)
        cell.feet.extend(prop.footprint.lo, prop.footprint.hi)
      }
      if (prop.travel) {
        const pad = prop.travel
        const envelope = (prop.envelope = new Bounds())
        envelope.span(prop.visible.lo, prop.visible.hi, pad, pad + MAX_HEAVE, pad)
        this.sightCeiling = Math.max(this.sightCeiling, envelope.hi.y)
        this.ceiling = Math.max(this.ceiling, envelope.hi.y)
        this.cover(this.sight, prop, envelope)
        this.cover(this.contactTiles, prop, envelope)
      } else {
        this.cover(this.sight, prop, prop.visible)
        this.cover(this.contactTiles, prop, prop.bearing)
      }
    }
    for (const strip of this.strips) strip?.index(this.cols)
    this.live = props.length
    if (world.terrain instanceof CraterField) this.bedRevision = world.terrain.bedRevision
  }

  private indexSphere(p: Prop, insert: boolean, refresh: boolean): void {
    const { x, z } = p.hull?.indexed ?? p.position
    const r = p.radius + p.travel
    const x0 = Math.floor((x - r) / CELL) - this.left
    const z0 = Math.floor((z - r) / CELL) - this.top
    const x1 = Math.floor((x + r) / CELL) - this.left
    const z1 = Math.floor((z + r) / CELL) - this.top
    p.column = x0
    for (let j = z0; j <= z1; j++) {
      for (let k = 2 * j; k <= 2 * j + +(j === z0); k++) {
        const row = (this.strips[k] ??= new Strip())
        for (let i = x0; i <= x1; i++) {
          const list = (row.crossing[i] ??= [])
          if (insert) list.push(p)
          else {
            const index = list.indexOf(p)
            for (let a = index + 1; a < list.length; a++) list[a - 1] = list[a]
            list.pop()
          }
        }
        if (refresh) row.index(this.cols)
      }
    }
  }

  // Refit loose pages only when a moving section leaves its reserve.
  // Both the sphere strips and the exact ray/contact tiles change together.
  private relocate(h: Hull): void {
    const { prop: p, indexed } = h
    const e = p.envelope!,
      { lo, hi } = p.visible
    if (
      Math.abs(indexed.x - p.position.x) <= p.travel &&
      Math.abs(indexed.z - p.position.z) <= p.travel &&
      lo.x >= e.lo.x &&
      lo.y >= e.lo.y &&
      lo.z >= e.lo.z &&
      hi.x <= e.hi.x &&
      hi.y <= e.hi.y &&
      hi.z <= e.hi.z
    )
      return
    this.cover(this.sight, p, e, true)
    this.cover(this.contactTiles, p, e, true)
    this.indexSphere(p, false, true)
    copy(p.position, indexed)
    p.travel = TILE * 0.65
    this.indexSphere(p, true, true)
    e.span(lo, hi, p.travel, MAX_HEAVE + 1, p.travel)
    this.sightCeiling = Math.max(this.sightCeiling, e.hi.y)
    this.ceiling = Math.max(this.ceiling, e.hi.y)
    this.cover(this.sight, p, e)
    this.cover(this.contactTiles, p, e)
  }

  // Short traces and moving rubble look up only the tiles their paths cross.
  // A palm's canopy casts rays but must not fill the street with solid trunk.
  private cover(tiles: (Tile | undefined)[], p: Prop, { lo, hi }: Bounds, remove = !p.live): void {
    const x0 = Math.floor(lo.x / TILE) - this.left * 2
    const x1 = Math.floor(hi.x / TILE) - this.left * 2
    const z0 = Math.floor(lo.z / TILE) - this.top * 2
    const z1 = Math.floor(hi.z / TILE) - this.top * 2
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        const k = z * this.cols * 2 + x
        if (remove) {
          const tile = tiles[k]!
          tile.remove(p, tiles === this.sight)
          if (!p.live && !tile.props.length) tiles[k] = undefined
          continue
        }
        const tile = (tiles[k] ??= new Tile())
        tile.props.push(p)
        tile.extend(lo, hi)
      }
    }
  }

  private prepare(fixture: Fixture, softAxes: V3[]): Prop {
    const { parts, material, at, fuel = 0 } = fixture
    const { terrain } = this.world
    const water = fixture.afloat ? terrain.water(at.x, at.z) : -Infinity
    const anchor = v3(0, Infinity, 0)
    const visible = new Bounds()
    let bearing = visible
    let upright = CARDINAL
    let yaw = 0,
      w = 1
    // Only wooden foliage can be visible without bearing load.
    const solids: Solid[] = []
    const members: Member[] = material === 'wood' ? [] : solids
    let keel: Solid | undefined
    let member = parts[0].batch,
      offset = parts[0].first * INSTANCE_WORDS
    let largest = -1,
      runnerUp = -1,
      second = -1,
      dry = 0,
      displacement = 0,
      r2 = fixture.radius ** 2,
      part = 0
    for (const { batch, first, count } of parts) {
      const words = batch.words
      for (let k = first; k < first + count; k++, part++) {
        const i = k * INSTANCE_WORDS
        const tag = words[i + 7]
        const shape = tag >>> 28
        // Flat pennants and water wakes follow the owner but bear no load.
        if (shape === Shape.Triangle) continue
        this.load(batch, i)
        const { inverse, center, max, size, point } = this
        // Enclose even an off-centre mast or branch, not just the main trunk.
        rotate(inverse, sub(at, center, point), point)
        r2 = Math.max(
          r2,
          (Math.abs(point.x) + max.x) ** 2 +
            (Math.abs(point.y) + max.y) ** 2 +
            (Math.abs(point.z) + max.z) ** 2,
        )
        const leaf = ((tag >>> 24) & 15) === Material.Leaf
        const soft = leaf && material === 'wood'
        const round = shape === Shape.Cylinder
        const { x, y, z } = size
        const bulk = x * y * z
        dry +=
          material === 'steel'
            ? steelMass(x, y, z, round, leaf)
            : bulk * density[material] * (leaf ? 0.001 : 1)
        // A moving frame belongs to one rigid section only. Share it
        // across adjacent fittings with bit-identical bind rotations,
        // never across a pennant, batch boundary or breakable joint.
        const q = this.rotation
        const prev = i - INSTANCE_WORDS
        let axes: V3[]
        if (soft) {
          // Fronds need the projected bounds, not a persistent rigid frame.
          axes = softAxes
          for (let j = 0; j < 3; j++) rotate(q, CARDINAL[j], axes[j])
        } else if (
          fixture.afloat && k > first && solids[solids.length - 1]?.part === part - 1 &&
          words[i + 8] === words[prev + 8] && words[i + 9] === words[prev + 9] &&
          words[i + 10] === words[prev + 10] && words[i + 11] === words[prev + 11]
        ) {
          axes = solids[solids.length - 1].axes
        } else if (!fixture.afloat && !q.x && !q.z) {
          if (!q.y) axes = CARDINAL
          else {
            if (q.y !== yaw || q.w !== w) {
              yaw = q.y
              w = q.w
              const cos = 1 - 2 * yaw * yaw,
                sin = 2 * yaw * w
              upright = [v3(cos, 0, -sin), UP, v3(sin, 0, cos)]
            }
            axes = upright
          }
        } else {
          axes = [rotate(q, CARDINAL[0]), rotate(q, UP), rotate(q, CARDINAL[2])]
        }
        const a = axes[0],
          b = axes[1],
          c = axes[2]
        // Project the same normalized instance transform used by the exact
        // tests. Keep closed faces on either side of a tile boundary.
        const dx = Math.abs(a.x) * max.x + Math.abs(b.x) * max.y + Math.abs(c.x) * max.z + 1e-7
        const dy = Math.abs(a.y) * max.x + Math.abs(b.y) * max.y + Math.abs(c.y) * max.z + 1e-7
        const dz = Math.abs(a.z) * max.x + Math.abs(b.z) * max.y + Math.abs(c.z) * max.z + 1e-7
        // Most fixtures have no soft skin. Separate the bearing envelope
        // only at the first leaf, before extending the visible bounds.
        if (leaf && bearing === visible) {
          bearing = new Bounds()
          bearing.extend(visible.lo, visible.hi)
        }
        const lo = v3(center.x - dx, center.y - dy, center.z - dz)
        const hi = v3(center.x + dx, center.y + dy, center.z + dz)
        visible.extend(lo, hi)
        if (fixture.afloat && center.y - dy < water) {
          const immersed = Math.min(1, (water - center.y + dy) / (2 * dy))
          displacement += bulk * immersed * (shape === Shape.Wedge ? 0.5 : 1)
        }
        // Trees have real trunks and branches; loose fronds are not load
        // paths. For a hedge, include the dense core above the stone trough.
        if (soft) {
          members.push({ batch, offset: i, part, round, lo, hi })
          continue
        }
        if (leaf) {
          bearing.include(center, dx * 0.52, dy * 0.52, dz * 0.52)
          scale(max, 0.52, max)
        } else if (bearing !== visible) bearing.extend(lo, hi)
        const solid = { batch, offset: i, part, round, lo, hi, half: copy(max), axes }
        solids.push(solid)
        if (members !== solids) members.push(solid)
        // A long deckhouse can outweigh the waterline box in the fracture
        // ranking. Its roof or mast must never set the flotation frame.
        if (
          fixture.afloat &&
          shape === Shape.Box &&
          lo.y < water &&
          hi.y > water &&
          b.y > 0.999 &&
          (!keel || max.x * max.z > keel.half.x * keel.half.z)
        )
          keel = solid
        if (leaf) continue
        // Long stems and arms matter more than a bulky lamp head. Keep two
        // substantial lengths where the trunk bends or a post has a crossbar.
        const score = bulk * (material === 'steel' || material === 'wood' ? Math.max(x, y, z) : 1)
        if (score > largest) {
          second = batch === member ? offset : -1
          runnerUp = largest
          largest = score
          member = batch
          offset = i
        } else if (score > runnerUp && batch === member) {
          runnerUp = score
          second = i
        }
        // Use the lowest bearing face, not the middle of an overhanging
        // signal arm or a bent tree. Store the terrain datum under that foot.
        if (lo.y >= anchor.y) continue
        const axis = Math.abs(a.y) > 0.707 ? a : Math.abs(c.y) > 0.707 ? c : b
        const down = -Math.sign(axis.y) * (axis === a ? max.x : axis === c ? max.z : max.y)
        if (center.y + down * axis.y < anchor.y) madd(center, axis, down, anchor)
      }
    }
    // On a light standard the outboard luminaire is much shorter than
    // the shaft, but can still come free as a substantial second body.
    const mast =
      !fixture.afloat &&
      material === 'steel' &&
      member.data[offset + 5] > 4 &&
      Math.max(member.data[offset + 4], member.data[offset + 6]) < 0.4
    if (runnerUp < largest * (mast ? 0.05 : 0.18) || (material !== 'steel' && material !== 'wood'))
      second = -1
    if (anchor.y === Infinity) copy(at, anchor)
    // A submerged foundation is still keyed to the bed. Only infer a
    // float for unmarked craft spanning the waterline clear of the bottom.
    const bed = terrain.height(anchor.x, anchor.z)
    const surface =
      fixture.afloat || bearing.lo.y > bed ? terrain.water(anchor.x, anchor.z) : -Infinity
    const afloat =
      fixture.afloat ?? (bearing.lo.y > bed && bearing.lo.y < surface && bearing.hi.y > surface)
    anchor.y = afloat ? Math.max(bed, surface) : bed
    const feet: V3[] = []
    if (!afloat) {
      // Sample the ends of a trough and the separate legs of a shelter. A
      // rising wedge under one end can overturn it without lifting its centre.
      const level = terrain instanceof CraterField && levelFooting(terrain, bearing, bed)
      const ceiling = level ? bed : terrain instanceof CraterField ? terrain.groundCeiling : Infinity
      for (const solid of solids) {
        if (solid.lo.y > ceiling + 0.1) continue
        const { axes, half, round } = solid
        const center = centerOf(solid, this.center)
        const x = round ? half.x * Math.SQRT1_2 : half.x
        const y = half.y
        const z = round ? half.z * Math.SQRT1_2 : half.z
        for (let j = 0; j < 8; j++) {
          if (axes[1] === UP && (j & 2) && center.y + y > ceiling + 0.1) continue
          const pt = madd(center, axes[0], j & 1 ? x : -x, this.point)
          madd(pt, axes[1], j & 2 ? y : -y, pt)
          madd(pt, axes[2], j & 4 ? z : -z, pt)
          if (pt.y > ceiling + 0.1 || distanceSq(pt, anchor) < 0.25) continue
          // Compare each step of a bank against its own grade. Require
          // bearing inboard of the shared lip between adjacent footings.
          const px = pt.x + (center.x - pt.x) * 0.2
          const pz = pt.z + (center.z - pt.z) * 0.2
          const grade = level ? bed : terrain.height(px, pz)
          if (pt.y <= grade + 0.1) feet.push(v3(px, grade, pz))
        }
      }
      // A tree's root plate is wider than its stem. Store the original grade
      // at each sample, never the new surface after a pile has flowed in.
      const tree = material === 'wood' && at.y - anchor.y > 2
      if (tree || (mast && !feet.length)) {
        // Anchor bolts bear on the concrete socket, not on the top of
        // the wider service door. Probe outside the narrow metal tube.
        const r = tree ? clamp((at.y - anchor.y) * 0.24, 0.65, 1.6) : 0.29
        for (let sign = -1; sign <= 1; sign += 2) {
          const x = anchor.x + sign * r,
            z = anchor.z + sign * r
          feet.push(v3(x, terrain.height(x, anchor.z), anchor.z))
          feet.push(v3(anchor.x, terrain.height(anchor.x, z), z))
        }
      }
    }
    this.ceiling = Math.max(this.ceiling, bearing.hi.y)
    this.sightCeiling = Math.max(this.sightCeiling, visible.hi.y)
    const footprint = new Bounds()
    footprint.include(anchor)
    for (const foot of feet) footprint.include(foot)
    // A loaded hull displaces its own mass in seawater. The block coefficient
    // accounts for the narrowing below the boot stripe. Fuel leaves with the
    // spill, never also as steel debris.
    const charge = fuel * PROPANE
    const dryMass = Math.max(
      0.025,
      displacement ? WATER_DENSITY * displacement - charge : dry * (afloat ? 0.1 : 1),
    )
    const mass = dryMass + charge
    const prop: Prop = {
      id: this.world.allocateId(),
      kind: 'prop',
      position: keel ? copy(at) : at,
      velocity: keel ? v3() : STILL,
      angular: keel ? v3() : STILL,
      travel: 0,
      column: 0,
      mass,
      dryMass,
      radius: Math.sqrt(r2) + 1e-6,
      fixture,
      member,
      offset,
      second,
      anchor,
      feet,
      footprint,
      visible,
      bearing,
      members,
      visited: 0,
      solids,
      afloat,
      live: true,
      integrity: strength[material] * clamp(Math.sqrt(mass), 0.65, 1.6),
    }
    if (keel) {
      prop.hull = new Hull(prop, keel, water, this.moored[this.moored.length - 1])
      this.moored.push(prop.hull)
    }
    return prop
  }

  get count(): number {
    return this.live
  }

  ships() {
    return this.moored.map((h) => {
      const { prop: p, berth: b } = h
      return {
        id: p.id,
        live: p.live,
        position: copy(p.position),
        velocity: copy(p.velocity),
        angular: copy(p.angular),
        attitude: copy(h.attitude),
        yaw: h.yaw,
        speed: b.speed,
        distance: b.distance,
        service: !!h.service,
        departed: b.departed,
        disabled: b.disabled,
        tie: copy(h.tie),
        lines: b.lines,
        tension: b.tension,
        loaded: h.loaded,
        displacement: h.displacement,
        depth: h.depth,
        impulse: h.lastExchange === this.world.tick ? h.impulse : 0,
        totalImpulse: h.totalImpulse,
        lastExchange: h.lastExchange,
        source: h.source,
        instigator: h.instigator,
      }
    })
  }

  // Only the first shared cell owns a sphere. On the first column/row we
  // accept spheres starting earlier too. No visit stamps: nearby can nest.
  private scan(
    a: Readonly<V3>,
    b: Readonly<V3>,
    pad: number,
    target: ((body: BodyView) => void) | DamageEvent | Compound,
  ): void {
    if (!this.live) return
    const x0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - pad) / CELL) - this.left)
    const x1 = Math.min(this.cols - 1, Math.floor((Math.max(a.x, b.x) + pad) / CELL) - this.left)
    const z0 = Math.max(0, Math.floor((Math.min(a.z, b.z) - pad) / CELL) - this.top)
    const z1 = Math.min(this.rows - 1, Math.floor((Math.max(a.z, b.z) + pad) / CELL) - this.top)
    if (x0 > x1) return
    for (let z = z0; z <= z1; z++) {
      const row = this.strips[2 * z + (z === z0 ? 0 : 1)]
      if (!row) continue
      const first = row.crossing[x0]
      if (first) this.visit(first, 0, first.length, a, pad, target)
      const start = row.offset[x0 + 1],
        end = row.offset[x1 + 1]
      if (start < end) this.visit(row.starts, start, end, a, pad, target)
    }
  }

  private visit(
    list: Prop[],
    i: number,
    end: number,
    a: Readonly<V3>,
    pad: number,
    target: ((body: BodyView) => void) | DamageEvent | Compound,
  ): void {
    if (typeof target === 'function') {
      for (; i < end; i++) {
        const p = list[i]
        if (p.live && (pad === Infinity || distanceSq(a, p.position) <= (pad + p.radius) ** 2))
          target(p)
      }
    } else if (target instanceof Compound) {
      for (; i < end; i++) {
        const p = list[i]
        if (!p.live) continue
        if (p.hull?.springs) this.foul(p.hull.springs, target)
        if (this.volume.intersects(p.bearing)) this.crush(p, target, a)
      }
    } else {
      const field = this.world.terrain
      const changed = !(field instanceof CraterField) || field.bedRevision !== this.bedRevision
      const owner = target.bearingId
      const direct = owner === undefined || owner < 0
      for (; i < end; i++) {
        const p = list[i]
        if (!p.live || target.source === p.id) continue
        // The sphere strips include the two-metre apron where the ground
        // can be undermined; only enter the member solve inside the skin.
        if (direct && target.kind === 'beam' && p.hull?.springs) {
          for (const line of p.hull.springs) {
            if (!line.fast || this.impact.gapSq(line) > this.reachSq) continue
            if (!line.cutBy(target, this.sweep, this.point, this.edge, this.force)) continue
            line.part(this.point)
            this.part(line.rail.hull, line.bit, this.point)
          }
        }
        if ((direct || owner === p.id) && this.impact.gapSq(p.visible) <= this.reachSq)
          this.strike(p, target)
        // Test the changed bed even on a near miss, but don't attribute
        // unrelated cuts in a neighbouring patch to this damage event.
        if (!changed || !p.live || p.afloat) continue
        if (
          (!(field instanceof CraterField) ||
            field.bedChanged(this.bedRevision, p.footprint.lo, p.footprint.hi)) &&
          damageWeight(target, p.position, p.radius + 2)
        )
          this.support(p, target)
      }
    }
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    this.scan(center, center, radius, visit)
  }

  // A drifting section remains an obstruction even after it grounds or
  // loses its engine. Once severed, only its detached debris owns the mass.
  moving(visit: (body: BodyView) => void): void {
    for (let i = 0; i < this.moored.length; i++) {
      const p = this.moored[i].prop
      if (p.live) visit(p)
    }
  }

  private load(batch: Batch, i: number): void {
    const d = batch.data,
      q = this.rotation,
      inv = this.inverse
    set(this.center, d[i], d[i + 1], d[i + 2])
    set(this.size, d[i + 4], d[i + 5], d[i + 6])
    if (batch.mesh && batch.words[i + 7] >>> 28 === Shape.Mesh) {
      const h = extent(batch.mesh)
      set(this.max, h.x * this.size.x, h.y * this.size.y, h.z * this.size.z)
    } else scale(this.size, 0.5, this.max)
    set(q, d[i + 8], d[i + 9], d[i + 10])
    q.w = d[i + 11]
    normalizeQuat(q, q)
    scale(q, -1, inv)
    inv.w = q.w
  }

  trace(ray: Ray, nearest: RayHit): void {
    if (!this.live) return
    const t = Math.min(ray.range, nearest.distance)
    const range = Number.isFinite(t) ? t : Number.MAX_VALUE
    const { origin: a, direction: d } = ray
    const y = a.y + d.y * range
    const bottom = Math.min(a.y, y)
    if (bottom > this.sightCeiling) return
    const x = a.x + d.x * range,
      z = a.z + d.z * range
    this.query(
      this.sight,
      ray,
      nearest,
      Math.min(a.x, x),
      bottom,
      Math.min(a.z, z),
      Math.max(a.x, x),
      Math.max(a.y, y),
      Math.max(a.z, z),
    )
  }

  private query(
    tiles: (Tile | undefined)[],
    source: Chunk | Ray,
    nearest: RayHit,
    left: number,
    bottom: number,
    front: number,
    right: number,
    top: number,
    back: number,
  ): void {
    const cols = this.cols * 2,
      rows = this.rows * 2
    let x0 = Math.floor(left / TILE) - this.left * 2
    let z0 = Math.floor(front / TILE) - this.top * 2
    let x1 = left === right ? x0 : Math.floor(right / TILE) - this.left * 2
    let z1 = front === back ? z0 : Math.floor(back / TILE) - this.top * 2
    if (x0 >= cols || z0 >= rows || x1 < 0 || z1 < 0) return

    // Upright probes and compact sweeps inside one tile need neither row
    // clipping nor visit stamps. Don't write scratch on a tile miss.
    if (x0 === x1 && z0 === z1) {
      const tile = tiles[z0 * cols + x0]
      if (!tile || !tile.touches(left, bottom, front, right, top, back)) return
      set(this.volume.lo, left, bottom, front)
      set(this.volume.hi, right, top, back)
      this.probe(tile, source, nearest, 0)
      return
    }

    x0 = Math.max(0, x0)
    x1 = Math.min(cols - 1, x1)
    z0 = Math.max(0, z0)
    z1 = Math.min(rows - 1, z1)
    let id = 0
    // Long diagonal sight lines cross a strip, not a rectangle. Clip X to
    // each closed row; keep the entire swept rectangle for rotating chunks.
    const ray = z1 > z0 + 1 && x1 > x0 + 1 && !(source instanceof Chunk) ? source : null
    const slope = ray ? ray.direction.x / ray.direction.z : 0
    for (let z = z0; z <= z1; z++) {
      let first = x0,
        last = x1
      if (ray && slope) {
        const a = ray.origin
        const dz = (z + this.top * 2) * TILE - a.z
        const u = a.x + dz * slope
        const v = a.x + (dz + TILE) * slope
        first = Math.max(first, Math.floor((Math.min(u, v) - 1e-7) / TILE) - this.left * 2)
        last = Math.min(last, Math.floor((Math.max(u, v) + 1e-7) / TILE) - this.left * 2)
      }
      for (let x = first; x <= last; x++) {
        const tile = tiles[z * cols + x]
        if (!tile || !tile.touches(left, bottom, front, right, top, back)) continue
        if (!id) {
          id = ++this.queryId
          set(this.volume.lo, left, bottom, front)
          set(this.volume.hi, right, top, back)
        }
        this.probe(tile, source, nearest, id)
      }
    }
  }

  private probe(tile: Tile, source: Chunk | Ray, nearest: RayHit, id: number): void {
    const props = tile.props
    const moving = source instanceof Chunk
    for (let j = 0; j < props.length; j++) {
      const p = props[j]
      if (!p.live) continue
      if (id) {
        if (p.visited === id) continue
        p.visited = id
      }
      if (moving && p.hull?.springs) this.foul(p.hull.springs, source)
      // A lone static prop is exactly the tested tile box. Hull tiles hold
      // the whole mooring envelope, so always test their current pose.
      if (
        (props.length > 1 || p.envelope) &&
        !this.volume.intersects(moving ? p.bearing : p.visible)
      )
        continue
      if (moving) this.crush(p, source, source.previous)
      else this.offer(p, source, nearest)
    }
  }

  private offer(p: Prop, ray: Ray, nearest: RayHit): void {
    if (ray.ignore === p.id) return
    const { origin, direction } = ray
    const local = this.local,
      n = this.point
    local.range = Math.min(ray.range, nearest.distance)
    if (
      p.members.length > 1 &&
      rayAabb(origin, direction, p.visible.lo, p.visible.hi, local.range) === Infinity
    )
      return
    p.hull?.refit()
    // A bumper passes below the crown and an upright probe reaches only
    // one side of the fixture. Reject whole fittings before slab divisions.
    const low = this.volume.lo, high = this.volume.hi
    for (let j = 0; j < p.members.length; j++) {
      const { batch, offset, part, round, lo, hi } = p.members[j]
      if (p.members.length > 1 && (
        hi.y < low.y - 1e-7 || lo.y > high.y + 1e-7 ||
        hi.x < low.x - 1e-7 || lo.x > high.x + 1e-7 ||
        hi.z < low.z - 1e-7 || lo.z > high.z + 1e-7
      )) continue
      if (rayAabb(origin, direction, lo, hi, local.range) === Infinity) continue
      this.load(batch, offset)
      rotate(this.inverse, sub(origin, this.center, local.origin), local.origin)
      rotate(this.inverse, direction, local.direction)
      let d = this.intersection(round, n)
      if (d === Infinity) continue
      if (batch.mesh && batch.words[offset + 7] >>> 28 === Shape.Mesh)
        d = meshHit(batch.mesh, local, this.size, n)
      if (d === Infinity) continue
      recordHit(ray, nearest, d, p.id, 'prop', part, rotate(this.rotation, n, n), p)
      if (p.travel && nearest.id === p.id && nearest.part === part)
        this.velocityAt(p, madd(origin, direction, d, this.contact), nearest.velocity)
      local.range = Math.min(ray.range, nearest.distance)
    }
  }

  // The tank's square bounding corners aren't cover. Clip the box interval
  // against the curved wall, retaining cap normals and inside starts.
  private intersection(round: boolean, normal?: V3): number {
    const { local, min, max } = this
    scale(max, -1, min)
    const entry = normal
      ? rayBox(local, min, max, normal)
      : rayAabb(local.origin, local.direction, min, max, local.range)
    if (!round || entry === Infinity) return entry
    const { origin: o, direction: d } = local
    const x = o.x / max.x,
      z = o.z / max.z,
      dx = d.x / max.x,
      dz = d.z / max.z
    if ((x + dx * entry) ** 2 + (z + dz * entry) ** 2 <= 1) return entry
    const a = dx * dx + dz * dz,
      b = dx * x + dz * z,
      disc = b * b - a * (x * x + z * z - 1)
    if (!a || disc < 0) return Infinity
    const t = (-b - Math.sqrt(disc)) / a
    if (t < entry || t > local.range || Math.abs(o.y + t * d.y) > max.y) return Infinity
    if (normal) normalize(set(normal, (x + t * dx) / max.x, 0, (z + t * dz) / max.z), normal)
    return t
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    if (!event.amount && !event.impulse) return
    // Ground receives the same FIFO event immediately before Fixtures.
    const field = this.world.terrain
    if (!this.world.hydraulics && this.swells.length && field instanceof Ground)
      for (let i = 0; i < this.swells.length; i++)
        this.swells[i].observe(field.ripples, 4 * i, event)
    const pad = Math.max(event.radius, event.endRadius)
    const end = event.to ?? event.from
    if (event.to) {
      sub(end, event.from, this.sweep)
      this.local.range = 1
    }
    this.impact.span(event.from, end, 0, 0, 0)
    this.reachSq = pad * pad
    this.scan(event.from, end, pad + 2, event)
  }

  private strike(p: Prop, e: DamageEvent): void {
    p.hull?.refit()
    const a = this.local.origin,
      d = this.local.direction,
      point = this.point
    // A uniform, unobstructed sweep ranks contacts by squared distance.
    // Resolve falloff, direction and the impulse once at the winning face.
    const uniform = !e.exposure && e.radius === e.endRadius
    let nearest = Infinity,
      peak = 0,
      struck = -1
    for (let i = 0; i < p.members.length; i++) {
      const member = p.members[i]
      // Distance to the axis bounds is a lower bound, including at the
      // corners of the cap. Distant fittings can't beat the closest hit.
      const gap = this.impact.gapSq(member)
      if (gap > this.reachSq || gap >= nearest) continue
      const { batch, offset, round } = member
      this.load(batch, offset)
      rotate(this.inverse, sub(e.from, this.center, a), a)
      if (e.to) {
        rotate(this.inverse, this.sweep, d)
        // A segment entering a thin post may miss every centre sample.
        // For passes outside it, project alternately onto the box and axis.
        const entry = gap ? Infinity : this.intersection(round)
        if (entry !== Infinity) madd(a, d, entry, point)
        else {
          const norm = dot(d, d)
          const start = -dot(a, d)
          let t = norm ? clamp(start / norm, 0, 1) : 0
          for (let j = 0; ; j++) {
            this.clampPoint(madd(a, d, t, point), round)
            if (j === 2 || !norm) break
            const next = clamp((start + dot(d, point)) / norm, 0, 1)
            if (next === t) break
            t = next
          }
        }
      } else this.clampPoint(copy(a, point), round)
      add(this.center, rotate(this.rotation, point, point), point)
      if (uniform) {
        const d2 = e.to ? segmentDistanceSq(e.from, e.to, point) : distanceSq(e.from, point)
        if (d2 >= nearest || d2 > e.radius ** 2) continue
        nearest = d2
        struck = i
        copy(point, this.contact)
        if (!d2 || e.falloff === 'flat') break
      } else {
        const weight = damageWeight(e, point, 0, this.force)
        if (weight <= peak) continue
        peak = weight
        struck = i
        copy(point, this.contact)
        copy(this.force, this.impulse)
        if (peak === 1) break
      }
    }
    if (nearest < Infinity) peak = damageWeight(e, this.contact, 0, this.impulse)
    if (peak) {
      const heat = e.kind === 'beam' || e.kind === 'thermal'
      const damage = e.kind === 'roar' ? 0 : peak * e.amount * (heat ? 3 : 1)
      // Resolve a radial push about the whole object when the struck member
      // straddles the source axis. Keep the sign of a suction impulse.
      if (!e.direction && e.impulse && (peak > 0.99999 || !dot(this.impulse, this.impulse))) {
        sub(p.position, e.from, point)
        if (e.to) madd(point, this.sweep, -segmentT(e.from, e.to, p.position), point)
        scale(normalize(point, point), e.impulse * peak, this.impulse)
      }
      if (p.fixture.material === 'steel' &&
        this.breakArm(p, p.solids[struck], e, this.contact, this.impulse, damage)) return
      p.integrity -= damage
      const hull = p.hull
      if (hull?.service && !hull.berth.disabled) {
        const b = hull.berth
        copy(e.from, b.hazard)
        b.dangerUntil = this.world.tick + 6 / STEP
        b.checkAt = this.world.tick
      }
      if (
        p.integrity <= 0 ||
        Math.abs(e.impulse) * peak >= 3 + p.mass * 6 ||
        (e.impulse && this.overturns(p, this.contact, this.impulse))
      ) {
        let radius = e.radius
        if (p.fixture.fuel && e.to && e.endRadius !== radius)
          radius += (e.endRadius - radius) * segmentT(e.from, e.to, this.contact)
        this.release(p, e, this.contact, this.impulse, heat || e.kind === 'blast', radius)
        return
      }
      // A broken section already took the impulse into its fragments.
      // Otherwise share it across the live run and let the lines take up.
      if (hull && e.impulse) {
        const b = hull.berth,
          kick = this.impulse
        if (this.world.hydraulics) this.react(b, this.contact, kick, 1)
        else if (!b.disabled && (b.departed || kick.x ** 2 + kick.z ** 2 > (0.7 * b.mass) ** 2)) {
          if (!b.departed) this.castOff(hull)
          b.drift.x += kick.x / b.mass
          b.drift.z += kick.z / b.mass
        }
      }
    }
  }

  // A failure disconnects a suffix of one local support chain, not an
  // arbitrary spatial cluster (the luffed tip can stand over the cab).
  private unreeve(p: Prop, first: number, cause: DamageCause, at: V3, kick: V3, striker?: Chunk): void {
    const { batch, first: base } = p.fixture.parts[0]
    const { jib, chord, falls, block, sling, spreader, cargo } = p.fixture.hoist!
    const hoist = (this.hoist ??= new Hoist())
    const end = base + p.solids.length
    if (first === jib) hoist.drop(this.world, p, jib, chord, falls, cause, at, kick, striker)
    if (first <= falls)
      hoist.drop(this.world, p, falls, block, sling, cause, at, first === falls ? kick : STILL, striker)
    if (first <= sling)
      hoist.drop(this.world, p, sling, spreader, end, cause, at, first === sling ? kick : STILL, striker)
    else hoist.drop(this.world, p, cargo, cargo, end, cause, at, kick, striker)
    for (let i = first * INSTANCE_WORDS; i < end * INSTANCE_WORDS; i += INSTANCE_WORDS)
      batch.data.fill(0, i + 3, i + 7)
    batch.touch()
    p.solids.length = first - base
  }

  private breakHoist(
    p: Prop, hit: Solid, cause: DamageCause, at: V3, kick: V3, damage?: number, striker?: Chunk,
  ): boolean {
    const { jib, falls, sling, cargo } = p.fixture.hoist!
    const k = hit.offset / INSTANCE_WORDS
    if (k < jib) return false
    const first = k < falls ? jib : k < sling ? falls : k < cargo ? sling : cargo
    // Repeated cuts wear this connection, not the trestle or a different
    // attachment. The two falls share a reeved line; the bridle is separate.
    const joint = p.solids[first - p.fixture.parts[0].first]
    const wear = (joint.socketDamage ?? 0) + (damage ?? p.integrity)
    if (wear < p.integrity && length(kick) < 3 + p.mass * 6 && !this.overturns(p, at, kick)) {
      joint.socketDamage = wear
      return true
    }
    this.cover(this.sight, p, p.visible, true)
    this.cover(this.contactTiles, p, p.bearing, true)
    p.live = true
    this.unreeve(p, first, cause, at, kick, striker)
    set(p.visible.lo, Infinity, Infinity, Infinity)
    set(p.visible.hi, -Infinity, -Infinity, -Infinity)
    for (const s of p.solids) p.visible.extend(s.lo, s.hi)
    this.cover(this.sight, p, p.visible)
    this.cover(this.contactTiles, p, p.bearing)
    this.world.effects.burst('sparks', at, 0.8)
    this.world.effects.sound(first === jib ? 'girder' : 'snap', at, 0.8)
    return true
  }

  // Follow the struck fitting through its arm and any knee brace, stopping
  // at the planted shaft. A second head bolted lower down is not on this
  // load path. Build the component only on contact, never for idle streets.
  private breakArm(
    p: Prop,
    hit: Solid,
    cause: DamageCause,
    at: V3,
    kick: V3,
    damage?: number,
    striker?: Chunk,
  ): boolean {
    if (p.fixture.hoist) return this.breakHoist(p, hit, cause, at, kick, damage, striker)
    if (p.afloat || p.fixture.fuel || at.y < p.anchor.y + 3 ||
      p.solids.length < 2 || p.visible !== p.bearing) return false
    const { solids, anchor } = p
    let post: Solid | undefined
    for (const s of solids) {
      if (s.lo.y > anchor.y + 0.2 || s.hi.y < anchor.y + 3 ||
        s.axes[1].y < 0.999 || s.half.y < 6 * Math.max(s.half.x, s.half.z)) continue
      if (post || s === hit) return false
      post = s
    }
    // A sweep through the post itself, or a blast spanning the whole mast,
    // still goes through the ordinary shaft fracture / socket overturn solve.
    if (!post || (damage !== undefined && this.impact.gapSq(post) <= this.reachSq)) return false
    const { branch, point, edge, start: pivot, center, spin, velocity } = this
    branch.length = 0
    branch.push(hit)
    let root: Solid | undefined
    let section = 0, mass = 0, inertia = 0, jointHeight = 0
    centerOf(post, pivot)
    set(center, 0, 0, 0)
    for (let i = 0; i < branch.length; i++) {
      const s = branch[i]
      if (s.lo.y < anchor.y + 2 || s.batch.words[s.offset + 7] >>> 28 === Shape.Mesh) return false
      for (const b of solids)
        if (b !== post && !branch.includes(b) && joined(s, b, point, edge)) branch.push(b)
      const { x, y, z } = s.half
      const m = steelMass(2 * x, 2 * y, 2 * z, s.round)
      mass += m
      madd(center, centerOf(s, point), m, center)
      inertia += m * (distanceSq(point, pivot) + dot(s.half, s.half) / 3)
      if (!joined(post, s, point, edge)) continue
      // Section modulus of a thin steel tube scales as wall × diameter².
      // A diagonal stay contributes a second attachment below the main arm.
      const along = x > y && x > z ? 0 : y > z ? 1 : 2
      const axis = s.axes[along]
      const half = Math.max(x, y, z)
      if (Math.abs(axis.y) > 0.8 || half < 0.4) return false
      const d2 = 4 * x * y * z / half
      // The shaft must meet an end, not pass through a centred crossbar.
      const projection = point.x * axis.x + point.z * axis.z
      if (Math.abs(projection) < 0.5 * half * (1 - axis.y ** 2)) return false
      jointHeight += d2 * (edge.y + Math.sign(projection) * half * axis.y)
      section += d2
      if (!root || s.part < root.part) root = s
    }
    if (!root) return false
    scale(center, 1 / mass, center)
    // Shift the parallel-axis sum from the post centre to the joint. Keep
    // the concentrated lens mass out at the tip, not spread along the arm.
    jointHeight /= section
    inertia += mass * (jointHeight - pivot.y) * (jointHeight + pivot.y - 2 * center.y)
    pivot.y = jointHeight
    sub(center, pivot, edge)
    const axis = normalize(set(this.normal, edge.x, 0, edge.z), this.normal)
    const span = dot(edge, axis) - reach(post, axis) - 0.035
    if (span <= 0) return false
    cross(sub(at, pivot, edge), kick, spin)
    const energy = dot(spin, spin) / (2 * inertia)
    // Same 235 MPa, 4 mm wall as the wind solve, with a short plastic
    // rotation (0.05 rad) at the weld. Axial impulses do no bending work.
    // A queued crushing contact has already exceeded its work threshold.
    const wear = (root.socketDamage ?? 0) + (damage ?? p.integrity)
    const work = 740 * section * 0.05 * Math.max(0, 1 - wear / p.integrity)
    if (energy < work) {
      if (damage) root.socketDamage = wear
      if (this.overturns(p, at, kick)) this.release(p, cause, at, kick)
      return true
    }

    // At separation the socket is still the instantaneous centre. Transfer
    // the remaining rotation and its COM velocity, not another full kick.
    sub(center, pivot, edge)
    const speed = Math.sqrt(2 * (energy - work) / inertia)
    scale(normalize(spin, spin), Math.min(speed, 2.6, 13 / length(edge)), spin)
    cross(spin, edge, velocity)
    this.dropArm(cause, axis, span, mass)
    this.world.effects.burst('sparks', pivot, clamp(Math.sqrt(mass), 0.2, 1))

    // The steel member and bearing lists share storage. Keep the broad
    // enclosing sphere and stable part IDs; refit both exact tile covers.
    this.cover(this.sight, p, p.visible, true)
    this.cover(this.contactTiles, p, p.bearing, true)
    set(p.visible.lo, Infinity, Infinity, Infinity)
    set(p.visible.hi, -Infinity, -Infinity, -Infinity)
    let kept = 0
    for (const s of solids) {
      if (branch.includes(s)) continue
      solids[kept++] = s
      p.visible.extend(s.lo, s.hi)
    }
    solids.length = kept
    p.member = post.batch
    p.offset = post.offset
    p.second = -1
    p.dryMass -= mass
    p.integrity *= clamp(Math.sqrt(p.dryMass), 0.65, 1.6) / clamp(Math.sqrt(p.mass), 0.65, 1.6)
    p.mass = p.dryMass
    p.live = true
    this.cover(this.sight, p, p.visible)
    this.cover(this.contactTiles, p, p.bearing)
    return true
  }
  // One loose bearing, not one damaging body per lens. Rebase the original
  // shapes about their mass centre and extinguish the disconnected lamps.
  private dropArm(cause: DamageCause, axis: V3, span: number, mass: number): void {
    const { branch, point, center, spin, velocity, rotation, inverse } = this
    const side = cross(axis, UP, this.travel)
    yawQuat(Math.atan2(axis.z, axis.x), rotation)
    scale(rotation, -1, inverse)
    inverse.w = rotation.w
    const skin = new Batch(branch.length)
    const q = quat()
    let height = 0, width = 0, tip = 0
    let touched: Batch | undefined
    for (const s of branch) {
      const { batch, offset: k } = s
      const d = batch.data, tag = batch.words[k + 7]
      sub(centerOf(s, point), center, point)
      tip = Math.max(tip, dot(point, axis) + reach(s, axis))
      height = Math.max(height, Math.abs(point.y) + reach(s, UP))
      width = Math.max(width, Math.abs(dot(point, side)) + reach(s, side))
      rotate(inverse, point, point)
      set(q, d[k + 8], d[k + 9], d[k + 10])
      q.w = d[k + 11]
      skin.shape(
        tag >>> 28, point.x, point.y, point.z, d[k + 4], d[k + 5], d[k + 6],
        tag & 0xffffff, (tag >>> 24) & 15, quatMul(inverse, q, q),
      )
      d[k + 3] = d[k + 4] = d[k + 5] = d[k + 6] = 0
      if (batch !== touched) batch.touch()
      touched = batch
    }
    // The light socket end can overhang the bearing, but the box must
    // neither penetrate the post at birth nor project past the heavy tip.
    const size = set(this.size, 2 * Math.min(tip, span), 2 * height, 2 * width)
    this.world.spawnDebris({
      material: 'steel', skin, cause, mass, position: center, rotation, size, velocity, spin,
    })
  }

  // Compare the work of bending a tall stem about its foot to the remaining
  // fracture work. I = m h² / 3. This is an alternative failure criterion,
  // not a second pressure impulse; an axial blow has no overturning moment.
  private overturns(p: Prop, at: V3, impulse: V3): boolean {
    if (p.afloat) return false
    const height = p.bearing.hi.y - p.anchor.y
    if (height < 2.5) return false
    // A wide signal arm is a lever, not a second post at the kerb. Use
    // the supporting feet for the span, and measure about their midpoint.
    const { lo, hi } = p.footprint
    if (height < 2 * Math.max(hi.x - lo.x, hi.z - lo.z)) return false
    const arm = set(
      this.edge,
      at.x - (lo.x + hi.x) / 2,
      at.y - p.anchor.y,
      at.z - (lo.z + hi.z) / 2,
    )
    const moment = cross(arm, impulse, arm)
    return 1.5 * (moment.x ** 2 + moment.z ** 2) >= p.integrity * p.mass * height ** 2
  }

  private clampPoint(point: V3, round: boolean): void {
    point.y = clamp(point.y, -this.max.y, this.max.y)
    if (round) {
      const r2 = (point.x / this.max.x) ** 2 + (point.z / this.max.z) ** 2
      if (r2 > 1) {
        const k = 1 / Math.sqrt(r2)
        point.x *= k
        point.z *= k
      }
    } else {
      point.x = clamp(point.x, -this.max.x, this.max.x)
      point.z = clamp(point.z, -this.max.z, this.max.z)
    }
  }

  private support(p: Prop, cause: DamageCause): void {
    if (p.afloat) return
    const { x, y, z } = p.anchor
    const change = this.world.terrain.height(x, z) - y
    const loose = change < -0.48 || change > 0.32
    let loaded = p.anchor,
      slope = 0
    for (const foot of p.feet) {
      const rise = this.world.terrain.height(foot.x, foot.z) - foot.y
      // A root plate tips into an excavated pocket or away from a wedge of
      // runout. Uniform burial should impart no lateral impulse.
      // A seat can lose the other pair of bolts even when its first
      // bracket remains exactly on grade.
      if (!loose && rise <= 0.4 && rise >= -0.65) continue
      const tilt = rise - change
      if (Math.abs(tilt) > Math.abs(slope)) {
        loaded = foot
        slope = tilt
      }
    }
    if (slope) {
      const kick = set(this.impulse, x - loaded.x, 0, z - loaded.z)
      normalize(kick, kick)
      this.release(p, cause, loaded, scale(kick, p.mass * clamp(slope * 5, -6, 6), kick))
    } else if (loose) this.release(p, cause, p.anchor, STILL)
  }

  private velocityAt(p: Prop, at: V3, out: V3): V3 {
    sub(at, p.position, out)
    return add(cross(p.angular, out, out), p.velocity, out)
  }

  // Trace the horizontal fetch at the centre of pressure. Following the
  // updraft backwards would put even an exposed roof in the lee of the road.
  private windExposure(): number {
    const { local, contact, hit, world } = this
    if (!sampleSpout(world.spout!, contact, local.direction)) return 0
    const d = local.direction
    d.y = 0
    if (!d.x && !d.z) return 1
    scale(d, -1 / length(d), d)
    copy(contact, local.origin)
    local.range = 18
    return world.raycast(local, hit, 'architecture') ? 0.03 + 0.97 * (hit.distance / local.range) ** 2 : 1
  }

  // The sphere is only a lookup key. Resolve normal pressure on the actual
  // rotated members, including soft crowns that cannot bear a collision.
  // Static supports integrate staggered 100 ms loads; afloat sections must
  // present a continuous force to the spring and righting solves.
  private readonly windLoad = (body: BodyView): void => {
    const p = body as Prop
    const { world, center, rotation, force, point, contact, impulse, start } = this
    const { hull, fixture, anchor, footprint, bearing } = p
    if (p.afloat) {
      // Only the charted harbour has live lines, drift and a clearance sweep.
      if (!hull || !world.hydraulics) return
    } else if (
      (p.id + world.tick) % ROOT_TICKS ||
      fixture.material === 'concrete' ||
      fixture.fuel
    )
      return
    const s = world.spout!
    if (!sampleSpout(s, p.position, point) || dot(point, point) < 16 ** 2) return
    const level = waterLevel(world, p.position.x, p.position.z)
    const base = hull ? level : Math.max(level, anchor.y)
    const grade = anchor.y
    const section = grade + 0.35 * (bearing.hi.y - grade)
    add(footprint.lo, footprint.hi, start)
    scale(start, 0.5, start)
    start.y = grade
    set(contact, 0, 0, 0)
    set(impulse, 0, 0, 0)
    let total = 0,
      mx = 0,
      mz = 0,
      posts = 0
    hull?.refit()
    for (let i = 0; i < p.members.length; i++) {
      const { batch, offset, round, lo, hi } = p.members[i]
      if (hi.y <= base) continue
      this.load(batch, offset)
      const { x, y, z } = this.max
      const tag = batch.words[offset + 7]
      const shape = tag >>> 28
      const leaf = ((tag >>> 24) & 15) === Material.Leaf
      const upright = rotation.x ** 2 + rotation.z ** 2 < 0.05
      if (
        !hull && !leaf && upright && lo.y < grade + 0.2 && hi.y > section &&
        y > 2.5 * Math.max(x, z)
      ) {
        // Section modulus × bending stress: green wood (~16 MPa) or a
        // hollow steel post (~235 MPa, 4 mm wall). Don't count the plinth.
        const d = x + z
        posts += fixture.material === 'wood' ? 1570 * d ** 3 : 740 * d ** 2
      }
      const dry = lo.y < base ? (hi.y - base) / (hi.y - lo.y) : 1
      if (dry < 1) center.y = (base + hi.y) * 0.5
      if (!sampleSpout(s, center, point)) continue
      if (hull) {
        sub(point, this.velocityAt(p, center, this.velocity), point)
        point.y = 0
      }
      rotate(this.inverse, point, force)
      const { x: u, y: v, z: w } = force
      // Four converts half-spans to face area. Porous overlapping sprays
      // furl under load; round poles see crossflow independent of their yaw.
      const cd = leaf ? 0.13 : round ? 0.85 : shape === Shape.Wedge ? 0.56 : 1.15
      const q = 2 * AIR * cd * dry
      const crossflow = round ? Math.sqrt(u * u + w * w) : 0
      force.x = q * y * z * u * (round ? crossflow : Math.abs(u))
      force.y = q * x * z * v * Math.abs(v)
      force.z = q * x * y * w * (round ? crossflow : Math.abs(w))
      // Positive pressure underneath an elevated thin canopy adds to
      // suction over its top, even before air turns upwards at the eyewall.
      if (
        !hull && !leaf && upright && lo.y > grade + 0.6 &&
        (shape === Shape.Cone || Math.min(x, z) > 4 * y)
      )
        force.y += 0.72 * q * x * z * (u * u + w * w)
      rotate(rotation, force, force)
      if (hull) force.y = 0
      const load = length(force)
      total += load
      madd(contact, center, load, contact)
      add(impulse, force, impulse)
      mx += (center.y - grade) * force.z - (center.z - start.z) * force.y
      mz += (center.x - start.x) * force.y - (center.y - grade) * force.x
    }
    if (!total) return
    scale(contact, 1 / total, contact)
    const developed = smoothstep(30, 48, s.speed)
    if (hull) {
      // Deckhouses mask part of the next section. Apply leeway and heel at
      // the exposed height, never as a water receipt or a scripted cast-off.
      this.react(hull.berth, contact, impulse, STEP * 0.58 * developed * this.windExposure())
      return
    }
    // At incipient tipping the downwind foot carries the remaining weight.
    // Use the actual projected root plate, not the breadth of a sign above it.
    const moment = Math.sqrt(mx * mx + mz * mz)
    let arm = 0.12
    if (moment)
      for (const foot of p.feet)
        arm = Math.max(arm, ((foot.z - start.z) * mx - (foot.x - start.x) * mz) / moment)
    const load = p.mass * GRAVITY
    const joint = Math.max(posts, 1.15 * p.integrity)
    const lateral = Math.sqrt(impulse.x ** 2 + impulse.z ** 2)
    const stress = developed * Math.max(
      (moment + impulse.y * arm) / (load * arm + joint),
      impulse.y / (load + 2 * joint),
      (lateral + 0.6 * impulse.y) / (0.6 * load + joint),
    )
    if (stress <= 1) return
    const exposure = this.windExposure()
    const excess = stress * exposure - 1
    if (excess <= 0) return
    // Only plastic overload consumes fracture work. Transfer the final
    // interval's impulse once; the loose pieces take subsequent air loads.
    const dt = ROOT_TICKS * STEP
    p.integrity -= dt * 2 * strength[fixture.material] * excess
    if (p.integrity <= 0)
      this.release(p, UNSUPPORTED, contact, scale(impulse, dt * developed * exposure, impulse))
  }

  // On a sectional vessel take the outboard lip of a real bulwark at
  // this station, or a standing bitt on an open stern. Never attach to a
  // guessed waterplane corner, the flying bridge or a passing service.
  private shipEye(h: Hull, u: number, side: number): Eye | undefined {
    let post: Solid | undefined
    for (const s of h.prop.solids) {
      const height = s.hi.y - h.aft.y
      if (height < h.freeboard + 0.25 || height > h.freeboard + 1.25) continue
      const r = sub(centerOf(s, this.point), h.keelCenter, this.point)
      const v = side * dot(r, h.across)
      if (v < h.beam * 0.38) continue
      const gap = Math.abs(dot(r, h.along) - u)
      if (s.round && s.axes[1].y > 0.99 && gap < 1 && s.half.y >= 0.14) post = s
      if (s.round || gap > s.half.x || s.half.x < 0.8 || s.half.z > 0.25) continue
      if (dot(s.axes[0], h.along) < 0.999 || s.axes[1].y < 0.999) continue
      return new Eye(h, u, height - 0.03, side * (v + s.half.z))
    }
    if (!post) return
    const r = sub(centerOf(post, this.point), h.keelCenter, this.point)
    return new Eye(h, dot(r, h.along), post.hi.y - h.aft.y - 0.1, dot(r, h.across))
  }

  private makeFast(b: Passage, docks: Hull[]): void {
    const first = this.moored[b.first]
    const rail = fairleads.get(first.prop.fixture)
    const single = b.end === b.first + 1
    if (rail?.kind === 'bitt' || (single && !rail)) return
    // A long ship may span two fingers. Keep both leads on the same
    // broadside, and reject across-channel and end-on approaches.
    let stern: Hull | undefined, broadside = 0
    for (let bit = 1; bit <= 2; bit++) {
      const hull = bit === 1 ? first : this.moored[b.end - 1]
      const u = (bit === 1 ? -0.83 : single ? 0.97 : 0.42) * hull.keel.half.x
      const base = madd(hull.keelCenter, hull.along, u, this.point)
      let best = Infinity,
        dock: Hull | undefined,
        side = 0,
        hand = 0
      for (const h of docks) {
        if (h === stern || (single && stern && h.berth !== stern.berth)) continue
        const bitt = fairleads.get(h.prop.fixture)
        if (bitt?.kind !== 'bitt' || Math.abs(dot(hull.along, h.along)) < 0.96) continue
        const r = sub(h.keelCenter, base, this.edge)
        const sign = -Math.sign(dot(r, h.across))
        madd(r, h.along, sign * bitt.station, r)
        madd(r, h.across, sign * bitt.edge, r)
        const across = dot(r, hull.across)
        if (broadside && across * broadside <= 0) continue
        const gap = Math.abs(across) - (rail?.edge ?? hull.beam / 2)
        if (gap < 0.5 || gap > (single ? 5.1 : 6.5)) continue
        const along = dot(r, hull.along)
        const d2 = gap * gap + along * along
        if (Math.abs(along) > (single ? 4.7 : 5.8) || d2 >= best) continue
        best = d2
        dock = h
        side = Math.sign(across)
        hand = sign * bitt.station
      }
      if (!dock) continue
      const eye = rail ? new Eye(hull, u, rail.height, side * rail.edge) : this.shipEye(hull, u, side)
      if (!eye) continue
      broadside = side
      stern = dock
      const bitt = fairleads.get(dock.prop.fixture)!
      this.springs.push(
        new Spring(eye, new Eye(dock, hand, bitt.height, Math.sign(hand) * bitt.edge), bit),
      )
    }
    if (b.alongside) b.lines = b.alongside
  }

  private castOff(hull: Hull, at = hull.tie): void {
    const b = hull.berth
    const { tie, yaw } = hull
    if (!this.world.hydraulics) {
      rotate(yawQuat(yaw, this.turn), sub(b.home, tie, b.at), b.at)
      add(tie, b.at, b.at)
    }
    b.lines = 0
    b.departed = true
    this.world.effects.sound('chain', at, 0.64, clamp(1.17 - b.half * 0.012, 0.86, 1.1))
  }

  private horn(b: Passage): void {
    if (this.world.tick < b.hornAt) return
    b.hornAt = this.world.tick + 24 / STEP
    this.world.effects.sound('foghorn', b.at, 0.57, b.half > 12 ? 0.93 : 1.09)
  }

  private obstacle(x: number, z: number, half: number, width: number, c = 1, s = 0): void {
    const o = (this.obstacles[this.obstacleCount++] ??= new Obstacle())
    o.x = x
    o.z = z
    o.ux = c * half
    o.uz = s * half
    o.vx = -s * width
    o.vz = c * width
    o.wx = o.wz = 0
  }

  private project(center: V3, half: V3, a: V3, b: V3, c: V3): void {
    const o = (this.obstacles[this.obstacleCount++] ??= new Obstacle())
    o.x = center.x
    o.z = center.z
    o.ux = a.x * half.x
    o.uz = a.z * half.x
    o.vx = c.x * half.z
    o.vz = c.z * half.z
    o.wx = b.x * half.y
    o.wz = b.z * half.y
  }

  private readonly soundings = (body: BodyView): void => {
    const boat = this.vessel
    if (body instanceof Compound) {
      if (body.top < this.bottom || body.bottom > this.overhead) return
      // The deck may have gone, leaving only the bents in the fairway.
      if (body.fixed && body.grid.spec.style === 'bridge') {
        const { yaw } = body.grid.spec
        const c = Math.cos(yaw),
          s = Math.sin(yaw)
        for (const bay of body.members) {
          if (!bay.slab && !bay.column) continue
          const h = bay.slab ? BAY / 2 : bay.width / 2
          const p = body.world(bay, this.point)
          this.obstacle(p.x, p.z, h, h, c, s)
        }
      } else {
        // Keep the whole surviving warehouse envelope, but rotate it
        // about its actual local midpoint, not its shifting centre of mass.
        const { min, max, rotation } = body
        const half = scale(sub(max, min, this.size), 0.5, this.size)
        const center = body.world(add(min, half, this.center), this.point)
        const a = rotate(rotation, set(this.edge, 1, 0, 0), this.edge)
        const b = rotate(rotation, UP, this.offset)
        const c = rotate(rotation, set(this.end, 0, 0, 1), this.end)
        this.project(center, half, a, b, c)
      }
    } else if (body instanceof Chunk) {
      const p = body.position,
        r = body.extent
      if (p.y + r.y < this.bottom || p.y - r.y > this.overhead) return
      this.project(p, body.half, body.axes[0], body.axes[1], body.axes[2])
    } else if (body.clearanceBox) {
      // While seated, the leaf rocks about Z, so its fitted X and Z
      // spans already describe the projection. On release only Chunk owns it.
      const p = body.position,
        r = body.clearanceBox
      if (p.y + r.y >= this.bottom && p.y - r.y <= this.overhead) this.obstacle(p.x, p.z, r.x, r.z)
    } else if (body.kind === 'prop') {
      // Supplied only by this fixture index. Don't borrow references
      // beyond the query or let a bow see its own engine compartment.
      const p = body as Prop,
        hull = p.hull
      if (hull?.berth === boat) return
      const { lo, hi } = p.bearing
      if (hi.y < this.bottom || lo.y > this.overhead) return
      if (hull && !hull.berth.disabled) {
        const other = hull.berth
        if (other.surveyed === this.survey) return
        other.surveyed = this.survey
        const a = other.heading + hull.yaw,
          c = Math.cos(a),
          s = Math.sin(a)
        this.obstacle(
          other.at.x + other.offset * c,
          other.at.z + other.offset * s,
          other.half + other.heel,
          other.width + other.heel,
          c,
          s,
        )
      } else {
        // Project the individual members: don't fill the entire empty
        // space under a suspended boom with its bounding rectangle.
        hull?.refit()
        for (const solid of p.solids) {
          const { lo, hi, axes, half } = solid
          if (hi.y < this.bottom || lo.y > this.overhead) continue
          this.project(centerOf(solid, this.center), half, axes[0], axes[1], axes[2])
        }
      }
    }
  }

  private clear(g: Ground, x: number, z: number, angle: number, margin: number): boolean {
    const b = this.vessel
    const c = Math.cos(angle),
      s = Math.sin(angle)
    const half = b.half + margin + b.heel,
      width = b.width + margin + b.heel
    const player = this.world.player.position
    const px = player.x - x,
      pz = player.z - z
    if (
      Math.abs(px * c + pz * s - b.offset) < half + 10 &&
      Math.abs(pz * c - px * s) < width + 10 &&
      px * px + pz * pz < (player.x - b.at.x) ** 2 + (player.z - b.at.z) ** 2
    )
      return false
    x += b.offset * c
    z += b.offset * s
    for (let i = 0; i < this.obstacleCount; i++)
      if (this.obstacles[i].blocks(x, z, c, s, half, width)) return false

    // Check the live raster, including shoals raised since the previous
    // course selection. Include the neighbouring triangle's vertices: the
    // corners alone miss a thin breakwater midway down a long broadside.
    const grid = g.grid,
      step = grid.step
    const dx = Math.abs(c) * half + Math.abs(s) * width + step
    const dz = Math.abs(s) * half + Math.abs(c) * width + step
    const x0 = Math.ceil((x - dx - grid.x) / step),
      x1 = Math.floor((x + dx - grid.x) / step)
    const z0 = Math.ceil((z - dz - grid.z) / step),
      z1 = Math.floor((z + dz - grid.z) / step)
    if (x0 < 0 || z0 < 0 || x1 >= grid.cols || z1 >= grid.rows) return false
    // Retain the charted operating route, but don't drive through a newly
    // drained reach. The live surface need not equal the original datum.
    const water = this.world.hydraulics
    if (g.water(x, z) !== b.home.y || (water?.active && water.level(x, z) <= this.bottom))
      return false
    const edge = step * (Math.abs(c) + Math.abs(s))
    for (let j = z0; j <= z1; j++) {
      let k = j * grid.cols + x0
      for (let i = x0; i <= x1; i++, k++) {
        // A pumped road can be deeper than the keel without carrying
        // any water. Its dry survey is not a channel beyond an open gate.
        if (grid.heights[k] < this.bottom - 0.24) {
          if (!grid.dry?.[k]) continue
          if (water?.active && water.level(grid.x + i * step, grid.z + j * step) > this.bottom)
            continue
        }
        const u = grid.x + i * step - x,
          v = grid.z + j * step - z
        if (Math.abs(u * c + v * s) <= half + edge && Math.abs(v * c - u * s) <= width + edge)
          return false
      }
    }
    return true
  }

  private course(g: Ground, hull: Hull, fleeing: boolean): void {
    const b = hull.berth,
      point = b.at
    const stride = b.cruise * 0.78
    const heading = b.heading + hull.yaw
    const radius = b.half * 1.55
    // Work outward, then seek the original landing again. The home
    // bearing is only a preference; never tow along a straight return leg.
    const homeX = b.home.x - point.x,
      homeZ = b.home.z - point.z
    const range = Math.hypot(homeX, homeZ)
    if (range > 110 + b.reach * 2) b.inbound = true
    else if (range < b.reach * 2) b.inbound = false
    let best = 0
    b.throttle = b.rudder = 0
    // Follow curved runs of open water. An obstructed bow can back out
    // of the berth; retain steerage astern rather than flipping the hull.
    for (let sign = 1; sign >= -1; sign -= 2) {
      for (const helm of HELMS) {
        const turn = (helm * stride) / radius
        let x = point.x,
          z = point.z,
          angle = heading,
          run = 0
        for (let j = 0; j < 10; j++) {
          angle += turn * 0.5
          const u = x + sign * stride * Math.cos(angle)
          const v = z + sign * stride * Math.sin(angle)
          angle += turn * 0.5
          if (!this.clear(g, u, v, angle, 0.62)) {
            angle -= turn
            break
          }
          x = u
          z = v
          run += stride
        }
        if (!run) continue
        let score = run * (sign > 0 ? 1 : 0.56) - 4 * Math.abs(helm)
        if (sign * b.speed > 0.2) score += 4
        if (helm * hull.yawRate > 0) score += 1
        if (fleeing) {
          const u = point.x - b.hazard.x,
            v = point.z - b.hazard.z
          score += (1.5 * ((x - point.x) * u + (z - point.z) * v)) / Math.max(1, Math.hypot(u, v))
        } else if (b.inbound) {
          score += (0.51 * run * (Math.cos(angle) * homeX + Math.sin(angle) * homeZ)) / range
        }
        if (score <= best) continue
        best = score
        b.rudder = helm / radius
        const speed = b.cruise * (sign > 0 ? 1 : 0.47) * (fleeing ? 1.14 : 1)
        b.throttle = sign * Math.min(speed, Math.sqrt(2 * 0.85 * (run - 1)))
        if (!b.inbound && !fleeing && !helm && sign > 0 && run >= 9.99 * stride) return
      }
    }
  }

  private navigate(g: Ground, hull: Hull): void {
    const b = hull.berth,
      { at, drift } = b
    const { tick, player, hydraulics } = this.world
    const crew = hull.service && !b.disabled
    const dx = player.position.x - at.x,
      dz = player.position.z - at.z
    const close = dx * dx + dz * dz < (b.reach + 34) ** 2
    if (crew && close) {
      if (!b.closing) {
        this.horn(b)
        b.checkAt = tick
      }
      copy(player.position, b.hazard)
      b.dangerUntil = tick + 4 / STEP
    }
    b.closing = close
    const plan = crew && tick >= b.checkAt
    if (hydraulics && !b.helmRate && Math.abs(hull.yawRate) * b.reach < 1e-6) hull.yawRate = 0
    const coasting = drift.x || drift.z || hull.yawRate || b.helmRate
    if (!plan && !coasting && !b.speed && !b.throttle) return
    this.vessel = b
    this.bottom = b.home.y - hull.draft
    this.overhead = b.top + MAX_HEAVE
    for (let i = b.first; i < b.end; i++) {
      const { lo, hi } = this.moored[i].prop.bearing
      this.bottom = Math.min(this.bottom, lo.y)
      this.overhead = Math.max(this.overhead, hi.y)
    }
    this.obstacleCount = 0
    this.survey++
    // nearby uses 3D spheres. The query must also enclose the mast's
    // swept headroom and the low chine, even for a tall heeled launch.
    const height = (this.overhead - this.bottom) / 2
    const survey = set(this.start, at.x, this.bottom + height, at.z)
    const reach = Math.hypot(b.reach + Math.SQRT2 * b.heel + (plan ? b.cruise * 8 : 0) + 3, height)
    this.nearby(survey, reach, this.soundings)
    this.world.nearby(survey, reach, this.soundings, 'wreckage')
    if (plan) {
      if (!b.departed && !this.clear(g, at.x, at.z, b.heading + hull.yaw, 0.21)) {
        b.checkAt = tick + Math.ceil(1.4 / STEP)
      } else {
        this.course(g, hull, tick < b.dangerUntil)
        b.checkAt = tick + Math.ceil((b.throttle ? 0.65 : 1.4) / STEP)
        if (!b.departed && b.throttle) {
          this.castOff(hull)
          this.horn(b)
        }
      }
    }
    if (!b.departed && (!hydraulics || !coasting)) return
    const braking = b.speed * (b.throttle - b.speed) < 0
    const accel = (braking ? 1.28 : 0.84) * STEP
    b.speed += clamp(b.throttle - b.speed, -accel, accel)
    const turn = b.rudder * Math.abs(b.speed)
    if (hydraulics) {
      const swing = (hull.yawRate - b.helmRate) * (1 - 0.85 * STEP)
      b.helmRate += clamp(turn - b.helmRate, -0.25 * STEP, 0.25 * STEP)
      hull.yawRate = b.helmRate + swing
    } else hull.yawRate += clamp(turn - hull.yawRate, -0.25 * STEP, 0.25 * STEP)
    const yaw = hull.yaw + hull.yawRate * STEP
    const angle = b.heading + yaw
    drift.x *= 1 - 0.67 * STEP
    drift.z *= 1 - 0.67 * STEP
    const magnitude = Math.hypot(drift.x, drift.z)
    if (!hydraulics && magnitude > 6) scale(drift, 6 / magnitude, drift)
    else if (magnitude < (hydraulics ? 1e-6 : 0.015)) set(drift, 0, 0, 0)
    const u = STEP * (drift.x + b.speed * Math.cos(angle))
    const v = STEP * (drift.z + b.speed * Math.sin(angle))
    // Charge the full step's swept arc to the clearance, including motion
    // at the farthest fender. Never snap to a waypoint past an obstruction.
    const distance = Math.hypot(u, v)
    const reserve = distance + b.reach * Math.abs(yaw - hull.yaw) + 0.14
    if (this.clear(g, at.x + u, at.z + v, angle, reserve)) {
      at.x += u
      at.z += v
      b.distance += distance
      hull.yaw = yaw
    } else {
      b.throttle = b.speed = b.rudder = b.helmRate = hull.yawRate = 0
      set(drift, 0, 0, 0)
    }
  }

  private buoyancy(): void {
    const { terrain, time, hydraulics } = this.world
    if (!(terrain instanceof Ground)) return
    this.frontCount = 0
    for (let i = 0; !hydraulics && i < this.swells.length; i++) {
      const w = this.swells[i]
      // Crossings and beam spray originate in Ground.step, outside damage.
      w.observe(terrain.ripples, 4 * i)
      if (w.advance(time)) this.fronts[this.frontCount++] = w
    }
    const boats = this.moored
    if (hydraulics) {
      for (const h of boats) h.berth.tension = 0
      // Resolve both ends from the same published pose before either hull
      // advances. Neither the order of the berths nor a new pose can tow.
      for (const line of this.springs) this.stretch(line)
    }
    for (let i = 0; i < boats.length;) {
      const hull = boats[i]
      if (!hull.prop.live) {
        i++
        continue
      }
      let end = i + 1
      while (end < boats.length && boats[end].nextToPrior && boats[end].prop.live) end++
      const berth = hull.berth
      let clearance = Infinity
      if (hydraulics) {
        if (hydraulics.active || hull.moving) {
          const resting = !hull.moving && !berth.departed && !berth.disabled
          clearance = resting ? this.quietDraft(hydraulics, hull, terrain) : -1
          if (clearance < 0) clearance = this.pressure(hydraulics, hull)
        }
        if (berth.lines & ~berth.alongside) this.restrain(hull)
      }
      if (hydraulics || (!berth.disabled && (hull.service || berth.departed)))
        this.navigate(terrain, hull)
      this.float(i, end, clearance)
      i = end
    }
    if (hydraulics) {
      let active = 0
      for (const line of this.springs)
        if (line.advance(hydraulics, this.wet)) this.springs[active++] = line
      this.springs.length = active
    }
  }

  // With no disturbed strip, an intact resting hull discards all three
  // pressure sums. Still survey its draft and shoal clearance: a line can
  // start it moving before float(). On the first live column restart the
  // entire run, including the quiet strips' restoring moments.
  private quietDraft(water: Hydraulics, hull: Hull, ground: Ground): number {
    const { wet, moored } = this
    const { berth, draft } = hull
    let shoal = -Infinity
    for (let i = berth.first; i < berth.end; i++) {
      const h = moored[i]
      const { keel, patches } = h
      const [a, normal, t] = keel.axes
      const bottomY = h.keelCenter.y - normal.y * keel.half.y
      // Heave alone leaves all horizontal sample positions intact. Above
      // the highest strip bed only that one elevation affects clearance.
      const { lo, hi } = h.prop.envelope!
      const clear =
        !a.y && !t.y && bottomY >= h.shoal && h.sounded >= 0 && !ground.bedChanged(h.sounded, lo, hi)
      let high = clear ? h.shoal : -Infinity
      const height = 2 * keel.half.y * normal.y
      let depth = 0
      if (
        clear && h.firstPost >= 0 && water instanceof Backwash &&
        high < water.basin.tide - 0.001 && water.atRest(h.firstPost, h.lastPost, h.postWidth)
      ) {
        // Heave changes the submerged thickness, not the plan. Preserve
        // strip order and rounding even when the whole keel is level.
        const d = Math.max(0, Math.min(water.basin.tide, bottomY + height) - bottomY)
        for (let k = 2; k < patches.length; k += 3) depth += (d * patches[k]) / h.area
      } else {
        const bottomX = h.keelCenter.x - normal.x * keel.half.y
        const bottomZ = h.keelCenter.z - normal.z * keel.half.y
        let left = Infinity, right = -Infinity, front = Infinity, back = -Infinity
        const survey = water instanceof Backwash && (!clear || h.firstPost < 0)
        let covered = true
        for (let k = 0; k < patches.length; k += 3) {
          const du = patches[k],
            dv = patches[k + 1]
          const x = bottomX + du * a.x + dv * t.x
          const z = bottomZ + du * a.z + dv * t.z
          if (water.sample(x, z, wet)) return -1
          const level = water.level(x, z)
          const bottom = bottomY + du * a.y + dv * t.y
          let low = bottom
          if (!clear) {
            if (x < lo.x || x > hi.x || z < lo.z || z > hi.z) return -1
            const bed = ground.height(x, z)
            high = Math.max(high, bed)
            low = Math.max(bottom, bed)
          }
          if (survey) {
            if (level !== water.basin.tide) covered = false
            left = Math.min(left, x)
            right = Math.max(right, x)
            front = Math.min(front, z)
            back = Math.max(back, z)
          }
          const d = Math.max(0, Math.min(level, bottom + height) - low)
          depth += (d * patches[k + 2]) / h.area
        }
        if (survey) {
          const b = water.basin
          const x0 = Math.floor((left - b.x) / b.step), x1 = Math.floor((right - b.x) / b.step) + 1
          const z0 = Math.floor((front - b.z) / b.step), z1 = Math.floor((back - b.z) / b.step) + 1
          // Dry corners are fine if every actual strip was wet on the
          // unmodified chart. Recheck that chart, and the bed, before reuse.
          const first = z0 * b.cols + x0
          h.lastPost = z1 * b.cols + x0
          h.postWidth = x1 - x0 + 1
          h.firstPost =
            covered && x0 >= 0 && x1 < b.cols && z0 >= 0 && z1 < b.rows &&
            water.atRest(first, h.lastPost, h.postWidth) ? first : -1
        }
      }
      h.shoal = high
      h.sounded = ground.bedRevision
      shoal = Math.max(shoal, high)
      h.depth = depth
      h.displacement = h.impulse = 0
      h.loaded = false
    }
    return Math.max(0, berth.home.y - shoal - draft)
  }

  // Resolve the previous published column at each actual keel strip, ahead
  // of the navigation sweep. Disturbed patches exchange momentum immediately;
  // the next patch sees the modified rigid velocity, never the old energy.
  private pressure(water: Hydraulics, hull: Hull): number {
    const { wet, moored, world } = this
    const { berth: b, rate, draft, beam } = hull
    const { span, mass, drift } = b
    const angle = b.heading + hull.yaw
    const c = Math.cos(angle),
      s = Math.sin(angle)
    const invPitch = 12 / (mass * span * span)
    const invRoll = b.invRoll
    const invYaw = 12 / (mass * (span * span + beam * beam))
    const stiffness = GRAVITY / draft
    const damping = 0.63 * Math.sqrt(stiffness)
    const lift = hull.attitude.y + hull.attitude.x * span * 0.5
    const up = rate.y + rate.x * span * 0.5
    let clearance = Infinity,
      force = 0,
      pitch = 0,
      roll = 0,
      changed = false
    for (let i = b.first; i < b.end; i++) {
      const h = moored[i]
      const { keel, patches } = h
      const [a, normal, t] = keel.axes
      const foot = madd(h.keelCenter, normal, -keel.half.y, this.point)
      let peak = -Infinity,
        strongest = 0,
        gradeX = 0,
        gradeZ = 0,
        surveyed = false
      h.displacement = h.depth = h.impulse = 0
      const loading = h.prop.mass / h.area
      for (let k = 0; k < patches.length; k += 3) {
        const du = patches[k],
          dv = patches[k + 1],
          area = patches[k + 2]
        const x = foot.x + du * a.x + dv * t.x
        const z = foot.z + du * a.z + dv * t.z
        const bottom = foot.y + du * a.y + dv * t.y
        const disturbed = water.active && water.sample(x, z, wet)
        const level = disturbed ? wet.level : water.level(x, z)
        const bed =
          disturbed && level !== -Infinity ? level - wet.depth : world.terrain.height(x, z)
        clearance = Math.min(clearance, Math.max(0, b.home.y - bed - draft))
        const low = Math.max(bottom, bed)
        const depth = Math.max(0, Math.min(level, bottom + 2 * keel.half.y * normal.y) - low)
        h.depth += (depth * area) / h.area
        const dx = x - b.at.x,
          dz = z - b.at.z
        const u = c * dx + s * dz,
          v = c * dz - s * dx
        const rise = disturbed && depth ? wet.rise : 0
        if (disturbed) {
          changed = true
          const displacement = (level === -Infinity ? bed : level) - b.home.y
          if (Math.abs(displacement) > Math.abs(h.displacement)) h.displacement = displacement
          if (depth) peak = Math.max(peak, level - bottom - h.draft)
        }
        // Integrate only departure from the quiet ride. Limit buoyancy at
        // the deck and suppress both lift and damping on an emerged chine.
        // Heave radiates across the whole floor; opposite chines shed
        // much less wave energy in roll. Retain quadratic bilge damping.
        const closing = rise - up - 0.68 * rate.x * u - (0.2 + 0.24 * Math.abs(rate.z)) * rate.z * v
        const acceleration = depth
          ? Math.max(
              -GRAVITY,
              stiffness * (depth - h.draft + h.rock) +
                damping * closing * Math.min(1, depth / h.draft),
            )
          : -GRAVITY
        const load = acceleration * area * loading
        force += load
        pitch += load * u
        roll += load * v
        // Subtract BG from the waterplane's righting arm, never from the
        // incident grade. Only strips cutting the surface contribute.
        if (depth && level < bottom + 2 * keel.half.y * normal.y) {
          const relieved = stiffness * b.rollRelief * hull.attitude.z * Math.min(1, depth / h.draft)
          roll += area * loading * dv * dv * relieved
        }
        if (!disturbed || !depth || (!wet.vx && !wet.vz)) continue

        // The incident pressure gradient accelerates displaced water even
        // before quadratic drag is appreciable. Survey each live section
        // once, along its real projected axes. Dry ends supply no head.
        if (!surveyed) {
          surveyed = true
          const fore = h.length - keel.half.x
          const side = beam * 0.46
          const nose = water.level(foot.x + fore * a.x, foot.z + fore * a.z)
          const tail = water.level(foot.x - keel.half.x * a.x, foot.z - keel.half.x * a.z)
          const port = water.level(foot.x - side * t.x, foot.z - side * t.z)
          const starboard = water.level(foot.x + side * t.x, foot.z + side * t.z)
          if (nose !== -Infinity && tail !== -Infinity) gradeX = (nose - tail) / h.length
          if (starboard !== -Infinity && port !== -Infinity)
            gradeZ = (starboard - port) / (2 * side)
        }

        // Drag acts at the centre of the wetted strip. Ordinary still-water
        // resistance is already in the helm; only the incremental current
        // belongs here. Project each strip's share of end and broadside area.
        const y = low + 0.5 * depth - (b.home.y + lift + h.rock)
        const vx = b.speed + c * drift.x + s * drift.z - hull.yawRate * v - rate.x * y
        const vz = c * drift.z - s * drift.x + hull.yawRate * u - rate.z * y
        const rx = c * wet.vx + s * wet.vz - vx
        const rz = c * wet.vz - s * wet.vx - vz
        const fluid = SEAWATER * area * depth
        const jx =
          fluid * STEP * ((0.4 * (rx * Math.abs(rx) + vx * Math.abs(vx))) / span - GRAVITY * gradeX)
        const jz =
          fluid * STEP * ((0.6 * (rz * Math.abs(rz) + vz * Math.abs(vz))) / beam - GRAVITY * gradeZ)
        const approach = jx * rx + jz * rz
        if (approach <= 0) continue
        const yaw = u * jz - v * jx
        const square = jx * jx + jz * jz
        const recoil =
          square / mass + yaw * yaw * invYaw + y * y * (jx * jx * invPitch + jz * jz * invRoll)
        const limit = Math.min(1, approach / (recoil + square / fluid))
        const work = limit * (jx * vx + jz * vz + 0.5 * limit * recoil)
        const east = (c * jx - s * jz) * limit
        const south = (c * jz + s * jx) * limit
        const share = water.exchange(x, z, east, south, work)
        if (!share) continue
        drift.x += (east * share) / mass
        drift.z += (south * share) / mass
        const accepted = limit * share
        hull.yawRate += accepted * yaw * invYaw
        rate.x -= accepted * y * jx * invPitch
        rate.z -= accepted * y * jz * invRoll
        const impulse = Math.sqrt(square) * accepted
        h.impulse += impulse
        if (impulse > strongest) {
          strongest = impulse
          h.source = wet.source
          h.instigator = wet.instigator
        }
      }
      if (h.impulse) {
        h.totalImpulse += h.impulse
        h.lastExchange = world.tick
      }
      if (peak > h.freeboard + 0.65 * h.draft) h.loaded = true
      else if (peak < h.freeboard) h.loaded = false
    }
    if (!changed && !hull.moving && !b.disabled) return clearance
    rate.x += pitch * STEP * invPitch
    rate.z += roll * STEP * invRoll
    rate.y = up + (force * STEP) / mass - rate.x * span * 0.5
    hull.moving = true
    return clearance
  }

  // Apply a signed line impulse at deck height. The pitch and roll rates
  // describe rises along +X and +Z respectively; rate.y lives at the stern.
  private react(b: Passage, point: V3, line: V3, impulse: number): void {
    const h = this.moored[b.first]
    const c = Math.cos(b.heading + h.yaw),
      s = Math.sin(b.heading + h.yaw)
    const dx = point.x - b.at.x,
      dz = point.z - b.at.z
    const u = dx * c + dz * s,
      v = dz * c - dx * s
    const y = point.y - b.home.y - h.rock - h.attitude.y - h.attitude.x * b.span * 0.5
    const x = line.x * c + line.z * s,
      z = line.z * c - line.x * s
    const dv = impulse / b.mass
    b.drift.x += dv * line.x
    b.drift.z += dv * line.z
    h.yawRate += (12 * dv * (u * z - v * x)) / (b.span ** 2 + h.beam ** 2)
    const pitch = (12 * dv * (u * line.y - y * x)) / (b.span * b.span)
    h.rate.x += pitch
    h.rate.y += dv * line.y - pitch * b.span * 0.5
    h.rate.z += impulse * b.invRoll * (v * line.y - y * z)
    h.moving = true
  }

  private part(hull: Hull, bit: number, at: V3): void {
    const b = hull.berth
    b.lines &= ~bit
    if (b.lines) this.world.effects.sound('chain', at, 0.54, 1.08)
    else {
      this.castOff(hull, at)
      b.checkAt = this.world.tick
    }
  }

  private stretch(line: Spring): void {
    if (!line.fast) return
    const { rail, bitt, bit, length } = line
    const hull = rail.hull,
      b = hull.berth
    const r = sub(bitt.at, rail.at, this.edge)
    const distance = Math.sqrt(dot(r, r))
    if (distance <= length) return
    const relative = sub(
      this.velocityAt(bitt.hull.prop, bitt.at, this.velocity),
      this.velocityAt(hull.prop, rail.at, this.force),
      this.velocity,
    )
    const speed = dot(relative, r) / distance
    // A short braided spring reaches working load sooner than a long
    // diagonal. Relaxation is unilateral: slack cannot push a boat away.
    const strain = (distance - length) / length
    const pull = BRAID_STIFFNESS * strain + 1.35 * speed
    if (pull <= 0 && strain < 0.16) return
    const tension = line.scale * Math.max(0, pull)
    const dock = bitt.hull.berth
    b.tension = Math.max(b.tension, tension)
    dock.tension = Math.max(dock.tension, tension)
    if (pull > LINE_LIMIT || strain >= 0.16) {
      line.part()
      return this.part(hull, bit, rail.at)
    }
    const impulse = (tension * STEP) / distance
    this.react(b, rail.at, r, impulse)
    this.react(dock, bitt.at, r, -impulse)
  }

  // Anchored fore and aft pendants carry tension only. Damping is along
  // the stretched line; neither a high water mark nor a splash parts it.
  private restrain(hull: Hull): void {
    const b = hull.berth
    const { at, home } = b
    if (!hull.moving && !hull.yaw && at.x === home.x && at.z === home.z) return
    const slack = Math.min(0.55, hull.beam * 0.18)
    for (let bit = 1; bit <= 2; bit++) {
      if (!(b.lines & ~b.alongside & bit)) continue
      // Reference the end shell, never a fraction of the surviving run.
      // Losing a bulkhead cannot silently move either shore anchor.
      const h = bit === 1 ? hull : this.moored[b.end - 1]
      const { keel, freeboard, aft, along, across } = h
      const [a, n, t] = keel.axes
      const side = bit === 1 ? -1 : 1
      const u = side * 0.78 * keel.half.x
      const v = side * 0.34 * h.beam
      const eye = madd(h.keelCenter, a, u, this.point)
      madd(eye, n, keel.half.y, eye)
      madd(eye, t, v, eye)
      const anchor = madd(aft, along, u + keel.half.x, this.edge)
      madd(anchor, across, v, anchor)
      anchor.y += freeboard
      const delta = sub(eye, anchor, anchor)
      const distance = Math.sqrt(dot(delta, delta))
      if (distance <= slack) continue
      const speed = dot(delta, this.velocityAt(h.prop, eye, this.velocity)) / distance
      const pull = 3.6 * (distance - slack) + 1.65 * speed
      if (pull <= 0) continue
      b.tension = Math.max(b.tension, b.mass * pull)
      if (pull > LINE_LIMIT) this.part(hull, bit, eye)
      else this.react(b, eye, delta, (-b.mass * pull * STEP) / distance)
    }
  }

  // Use the two actual corners of the leading waterline box, not the
  // projected tip of a tapered stem. A severed run can still make waves
  // while coasting but no longer has a driven screw.
  private shed(wake: ShipWake, h: Hull, end: number, screw: boolean): void {
    const { keel, keelCenter, draft, prop } = h
    const [along, normal, across] = keel.axes
    const base = madd(keelCenter, along, end * keel.half.x, this.start)
    madd(base, normal, -keel.half.y, base)
    for (let hand = -1; hand <= 1; hand += 2) {
      const at = madd(base, across, hand * keel.half.z * (screw ? 0.84 : 1), this.point)
      const surface = waterLevel(this.world, at.x, at.z)
      const depth = surface - Math.max(at.y, this.world.terrain.height(at.x, at.z))
      if (depth <= 0 || surface >= at.y + 2 * keel.half.y * normal.y) continue
      at.y = surface
      const velocity = this.velocityAt(prop, at, this.velocity)
      wake.shed(at, velocity, across, hand, Math.min(depth, draft), screw)
    }
  }

  private float(first: number, end: number, clearance: number): void {
    const { moored, pivot, fronts, incidentFronts, world } = this
    const hull = moored[first],
      last = moored[end - 1]
    const { aft, along, across, draft, beam, attitude, rate, tie, berth } = hull
    const span = dot(sub(last.aft, aft, this.edge), along) + last.length
    madd(aft, along, span * 0.5, pivot)
    const free = berth.departed || !!world.hydraulics
    const reference = free ? berth.home : tie
    const anchor = free ? berth.at : tie
    const lever = dot(sub(pivot, reference, this.edge), along)
    const heading = hull.yaw ? rotate(yawQuat(hull.yaw, this.turn), along, this.edge) : along
    const ax = heading.x,
      az = heading.z
    const cx = anchor.x + lever * ax,
      cz = anchor.z + lever * az
    const phase = 1.76 * world.time - 0.17 * cx - 0.11 * cz
    const amplitude =
      berth.disabled && world.hydraulics
        ? 0
        : (world.options.light === 'storm' ? 0.12 : 0.052) / (1 + 0.034 * span)
    const heave = amplitude * Math.sin(phase)
    const phaseRate =
      1.76 - 0.17 * (berth.speed * ax + berth.drift.x) - 0.11 * (berth.speed * az + berth.drift.z)
    const heaveRate = phaseRate * amplitude * Math.cos(phase)
    // Cull packets once against this waterplane, including while it rings
    // down. A distant impact must not wake the rest of the marina.
    const reach = Math.sqrt(span * span + beam * beam) * 0.5
    let count = 0
    for (let i = 0; i < this.frontCount; i++) {
      const w = fronts[i]
      const d = Math.sqrt((cx - w.x) ** 2 + (cz - w.z) ** 2)
      if (Math.abs(d - w.radius) < reach + 3.5 * w.width) incidentFronts[count++] = w
    }
    const shifted =
      free && (berth.at.x !== berth.home.x || berth.at.z !== berth.home.z || !!hull.yaw)
    if (!count && !hull.moving && !berth.departed && !shifted && !berth.disabled) {
      // In calm harbour water only the vertical translation changes.
      for (let i = first; i < end; i++) this.heave(moored[i], heave, heaveRate)
      return
    }

    let lift = attitude.y + 0.5 * span * attitude.x
    let up = rate.y + 0.5 * span * rate.x
    let force = 0,
      pitch = 0,
      roll = 0,
      torque = 0,
      peak = 0,
      loadedAt = 0
    let source: Swell | undefined
    const nx = Math.max(3, Math.ceil(span / 2.6)),
      nz = Math.max(2, Math.ceil(beam / 2.6))
    const stiffness = GRAVITY / draft
    const damping = 0.63 * Math.sqrt(stiffness)
    // Integrate pressure and moments on the wet footprint, not the mast's
    // bounding sphere. The leading chine takes the crest before the stern.
    for (let i = 0; !world.hydraulics && (count || hull.moving) && i < nx; i++) {
      const u = span * ((i + 0.5) / nx - 0.5)
      for (let j = 0; j < nz; j++) {
        const v = beam * ((j + 0.5) / nz - 0.5)
        const x = cx + u * ax - v * az
        const z = cz + u * az + v * ax
        const depth = pivot.y - world.terrain.height(x, z)
        clearance = Math.min(clearance, Math.max(0, depth - draft))
        let height = 0,
          speed = 0,
          thrust = 0
        if (count && depth > 0 && world.terrain.water(x, z) > -Infinity) {
          const immersion = Math.min(1, depth / draft)
          let strongest = 0,
            flowX = 0,
            flowZ = 0,
            positive = 0
          let incident: Swell | undefined
          for (let k = 0; k < count; k++) {
            const w = incidentFronts[k]
            const dx = x - w.x,
              dz = z - w.z
            const distance = Math.sqrt(dx * dx + dz * dz)
            const q = (distance - w.radius) / w.width
            if (Math.abs(q) >= 3.5) continue
            const envelope = w.height * Math.exp(-0.55 * q * q) * immersion
            const crest = envelope * Math.cos(2.35 * q)
            const rise =
              ((w.speed + 0.36 * q) / w.width) *
              (1.1 * q * crest + 2.35 * envelope * Math.sin(2.35 * q))
            height += crest
            speed += rise
            if (crest <= 0) continue
            const radial = crest / Math.max(0.35, distance)
            flowX += radial * dx
            flowZ += radial * dz
            positive += crest
            if (crest > strongest) {
              strongest = crest
              incident = w
            }
          }
          // Overlapping crests add, a trough cancels them. The strongest
          // incident front owns one delayed strike at the peak load.
          const head = height + 0.075 * Math.max(0, speed) - lift - u * attitude.x - v * attitude.z
          if (incident && head > peak && height > 0) {
            peak = head
            loadedAt = u + span * 0.5
            source = incident
            const dx = x - incident.x,
              dz = z - incident.z
            set(this.slam.direction, dx, 0.32 * Math.max(1, Math.sqrt(dx * dx + dz * dz)), dz)
          }
          // The rising face also runs up the inclined chine. Its dynamic
          // pressure acts only in compression; unlike the oscillating water
          // height it leaves momentum after the trough passes. Opposing
          // crests can lift together without doubling the sideways kick.
          if (height > 0 && head > 0) {
            const run = Math.max(0, speed)
            thrust = Math.min(2 * GRAVITY, (GRAVITY * height + 0.5 * run * run) / draft)
            thrust *= Math.min(1, head / draft)
            const lateral = ((ax * flowZ - az * flowX) * thrust) / positive
            const forward = ((ax * flowX + az * flowZ) * thrust) / positive
            torque += (lever + u) * lateral - v * forward
            roll -= 0.16 * beam * lateral
          }
        }
        const sunk = height - lift - attitude.x * u - attitude.z * v
        const closing = speed - up - rate.x * u - rate.z * v
        // Displaced volume supplies hydrostatic stiffness; the water can
        // lift a hull, never suck an emerged keel down faster than gravity.
        const a = Math.max(-GRAVITY, stiffness * sunk + damping * closing + 0.48 * thrust)
        force += a
        pitch += a * u
        roll += a * v
      }
    }
    const dt = STEP / (nx * nz)
    up += force * dt
    rate.x += (12 * pitch * dt) / (span * span)
    rate.z += (12 * roll * dt) / (beam * beam)
    let sx = attitude.x + rate.x * STEP,
      sz = attitude.z + rate.z * STEP
    lift += up * STEP
    // A shoal is a hard stop under the low chine, not extra water depth.
    const limit = world.hydraulics ? Infinity : Math.min(MAX_HEAVE, 0.5 * clearance + draft)
    const floor = Math.min(clearance, limit)
    if (lift < -floor || lift > limit) {
      lift = clamp(lift, -floor, limit)
      up = 0
    }
    // Angular inertia about the taut line; the second line checks the
    // swing at the slip edge. Slack and water drag return it to its berth.
    const inertia = (span * span + beam * beam) / 12 + lever * lever
    let yawRate =
      hull.yawRate + (torque * dt) / inertia - STEP * (3.6 * hull.yaw + 1.65 * hull.yawRate)
    let yaw = hull.yaw + yawRate * STEP
    if (free) {
      yaw = hull.yaw
      yawRate = hull.yawRate
    } else if (Math.abs(yaw) > hull.yawLimit) {
      yaw = Math.sign(yaw) * hull.yawLimit
      yawRate = 0
    }
    // Share the pre-indexed travel budget between tilt and swing. Both
    // pivots lie between the original endpoints, even after severance.
    const swing = free ? 0 : Math.abs(yaw)
    const bound = Math.max(1, Math.sqrt(sx * sx + sz * sz) / (MAX_SLOPE - swing))
    const drop = 0.5 * (span * Math.abs(sx) + beam * Math.abs(sz))
    const scale = drop > 0 ? Math.min(1 / bound, (clearance + lift) / drop) : 1
    sx *= scale
    sz *= scale
    rate.x *= scale
    rate.z *= scale
    const moving =
      Math.abs(lift) +
        Math.abs(up) * 0.3 +
        span * (Math.abs(sx) + 0.3 * Math.abs(rate.x)) +
        beam * (Math.abs(sz) + 0.3 * Math.abs(rate.z)) +
        (reach + Math.abs(lever)) * (swing + (free ? 0 : 0.3 * Math.abs(yawRate))) >
      0.001
    if (!moving) {
      lift = up = sx = sz = rate.x = rate.z = 0
      if (!free) yaw = yawRate = 0
    }
    // The masthead can project beyond a stopped hull in a heavy list.
    berth.heel = moving ? Math.hypot(sx, sz) * (berth.top - berth.home.y) : 0
    const { turn, ride, drift, tilt, omega } = this
    yawQuat(yaw, turn)
    alignY(-sx * along.x - sz * across.x, 1, -sx * along.z - sz * across.z, tilt)
    quatMul(turn, tilt, tilt)
    set(
      omega,
      -rate.x * along.z - rate.z * across.z,
      -yawRate,
      rate.x * along.x + rate.z * across.x,
    )
    rotate(turn, omega, omega)
    rotate(turn, sub(pivot, reference, ride), ride)
    set(drift, -yawRate * ride.z, up + heaveRate, yawRate * ride.x)
    add(ride, anchor, ride)
    if (free) {
      drift.x += ax * berth.speed + berth.drift.x
      drift.z += az * berth.speed + berth.drift.z
    } else if (!berth.disabled) copy(ride, berth.at)
    const rock = Math.max(-clearance - lift + drop * scale, heave)
    ride.y += lift + rock
    for (let i = first; i < end; i++) {
      const section = moored[i]
      const arm = dot(sub(section.aft, pivot, this.edge), along)
      set(section.attitude, sx, lift + sx * arm, sz)
      set(section.rate, rate.x, up + rate.x * arm, rate.z)
      section.yaw = yaw
      section.yawRate = yawRate
      section.moving = moving
      section.rock = rock
      if (!world.hydraulics?.active)
        section.depth = Math.max(0, section.draft - lift - rock - sx * arm)
      this.pose(section)
      if (free) this.relocate(section)
      if (world.hydraulics) continue
      if (loadedAt < arm + span * 0.5 || loadedAt >= arm + span * 0.5 + section.length) continue
      const overload = peak - section.freeboard - 0.65 * draft
      if (overload <= 0 || !source || section.loaded) continue
      section.loaded = true
      const { slam } = this
      // Deliver at the actual upper hull, above the water. Do not feed a
      // second copy of the same pressure front back into Ground.
      madd(section.keelCenter, section.keel.axes[1], section.keel.half.y * 0.85, slam.from)
      const speed = Math.sqrt(2 * GRAVITY * overload)
      slam.impulse = section.prop.mass * speed
      slam.amount = 0.5 * slam.impulse * speed
      world.damage.enqueue(slam, source)
    }
    if (world.hydraulics) {
      if (this.wake && berth.distance >= berth.nextWake) {
        berth.nextWake += 2
        const ahead = drift.x * ax + drift.z * az >= 0
        this.shed(this.wake, ahead ? last : hull, ahead ? 1 : -1, false)
        if (hull.service && !berth.disabled && berth.speed && berth.throttle)
          this.shed(this.wake, hull, -1, true)
      }
      return
    }
    if (!source || peak < hull.freeboard) for (let i = first; i < end; i++) moored[i].loaded = false
    // A broaching crest can pull the line before it breaches the deck.
    // The resulting drift dissipates; it never deposits another wave.
    if (source && !berth.departed && !berth.disabled && peak > hull.freeboard + 0.24 * draft) {
      this.castOff(hull)
      const d = this.slam.direction
      const kick =
        Math.sqrt(2 * GRAVITY * (peak - hull.freeboard)) / Math.max(1, Math.hypot(d.x, d.z))
      set(berth.drift, d.x * kick, 0, d.z * kick)
      berth.checkAt = world.tick
    }
  }

  private heave(section: Hull, y: number, rate: number): void {
    const { prop: p, rest } = section
    section.rock = y
    if (!this.world.hydraulics?.active) section.depth = Math.max(0, section.draft - y)
    const delta = p.fixture.at.y + y - p.position.y
    p.position.y = p.fixture.at.y + y
    p.velocity.y = rate
    p.visible.lo.y += delta
    p.visible.hi.y += delta
    if (p.bearing !== p.visible) {
      p.bearing.lo.y = p.visible.lo.y
      p.bearing.hi.y = p.visible.hi.y
    }
    let j = 0
    for (const { batch, first, count } of p.fixture.parts) {
      const d = batch.data
      const end = (first + count) * INSTANCE_WORDS
      let i = first * INSTANCE_WORDS + 1
      if (section.wash) {
        const n = rest.length / 8
        for (; i < end; i += INSTANCE_WORDS, j++)
          if (!rest[n + j]) d[i] = rest[j] + y
      } else {
        for (; i < end; i += INSTANCE_WORDS, j++) d[i] = rest[j] + y
      }
      batch.touch()
    }
    const { keel } = section
    section.keelCenter.y = keel.batch.data[keel.offset + 1]
    section.raised = true
  }

  private pose(section: Hull): void {
    section.raised = false
    section.sounded = -1
    const { prop: p, rest } = section
    const { pivot, ride, tilt, rotation, inverse } = this
    const { x: qx, y: qy, z: qz, w: qw } = tilt
    sub(p.fixture.at, pivot, p.position)
    rotate(tilt, p.position, p.position)
    copy(this.omega, p.angular)
    cross(p.angular, p.position, p.velocity)
    add(p.velocity, this.drift, p.velocity)
    add(p.position, ride, p.position)
    const n = rest.length / 8
    let height = 0, j = 2 * n, solid = 0
    let prior: V3[] | undefined
    let left = Infinity, bottom = Infinity, front = Infinity
    let right = -Infinity, top = -Infinity, back = -Infinity
    for (const { batch, first, count } of p.fixture.parts) {
      const d = batch.data
      for (let k = first; k < first + count; k++, height++, j += 6) {
        if (rest[n + height]) continue
        const i = k * INSTANCE_WORDS
        // Keep rotate()'s exact order; use the packed centre for both
        // the batch and its contact bounds without reloading the stores.
        const cx = rest[j] - pivot.x, cy = rest[height] - pivot.y, cz = rest[j + 1] - pivot.z
        const tx = 2 * (qy * cz - qz * cy)
        const ty = 2 * (qz * cx - qx * cz)
        const tz = 2 * (qx * cy - qy * cx)
        const x = Math.fround(cx + qw * tx + qy * tz - qz * ty + ride.x)
        const y = Math.fround(cy + qw * ty + qz * tx - qx * tz + ride.y)
        const z = Math.fround(cz + qw * tz + qx * ty - qy * tx + ride.z)
        d[i] = x
        d[i + 1] = y
        d[i + 2] = z
        // Publish each run's double-precision bearing frame once. A
        // pennant still needs its rotation but has no contact axes.
        const axes = batch.words[i + 7] >>> 28 === Shape.Triangle ? undefined : p.solids[solid].axes
        if (!prior || prior !== axes) {
          if (!prior || inverse.x !== rest[j + 2] || inverse.y !== rest[j + 3] ||
              inverse.z !== rest[j + 4] || inverse.w !== rest[j + 5]) {
            prior = undefined
            set(inverse, rest[j + 2], rest[j + 3], rest[j + 4])
            inverse.w = rest[j + 5]
            quatMul(tilt, inverse, rotation)
          }
          if (axes) {
            prior = axes
            rotationAxes(rotation, axes[0], axes[1], axes[2])
          }
        }
        d[i + 8] = rotation.x
        d[i + 9] = rotation.y
        d[i + 10] = rotation.z
        d[i + 11] = rotation.w
        if (!axes) continue
        const { lo, hi, half: h } = p.solids[solid++]
        const a = axes[0], b = axes[1], c = axes[2]
        const dx = Math.abs(a.x) * h.x + Math.abs(b.x) * h.y + Math.abs(c.x) * h.z + 1e-6
        const dy = Math.abs(a.y) * h.x + Math.abs(b.y) * h.y + Math.abs(c.y) * h.z + 1e-6
        const dz = Math.abs(a.z) * h.x + Math.abs(b.z) * h.y + Math.abs(c.z) * h.z + 1e-6
        set(lo, x - dx, y - dy, z - dz)
        set(hi, x + dx, y + dy, z + dz)
        left = Math.min(left, lo.x)
        bottom = Math.min(bottom, lo.y)
        front = Math.min(front, lo.z)
        right = Math.max(right, hi.x)
        top = Math.max(top, hi.y)
        back = Math.max(back, hi.z)
      }
      batch.touch()
    }
    set(p.visible.lo, left, bottom, front)
    set(p.visible.hi, right, top, back)
    centerOf(section.keel, section.keelCenter)
    if (p.bearing !== p.visible) {
      copy(p.visible.lo, p.bearing.lo)
      copy(p.visible.hi, p.bearing.hi)
    }
  }

  step(terrainChanged = true): void {
    // The last destroyed vessel can still light up the rest of the street.
    for (let i = this.burning - 1; i >= 0; i--) {
      const spill = this.spills[i]
      if (spill.step(this.world)) continue
      this.spills[i] = this.spills[--this.burning]
      this.spills[this.burning] = spill
    }
    if (this.live) {
      const s = this.world.spout
      if (s && s.speed > 30) this.nearby(s, 3.6 * s.radius, this.windLoad)
      if (this.moored.length) this.buoyancy()
    }
    if (!(this.world.tick & 1)) this.wake?.schedule()
    if (!this.live) return
    // One traversal of moving material, then a local grid query per piece.
    // Never spawn (and potentially merge) rubble inside its borrowed traversal.
    this.world.nearby(STILL, Infinity, this.inspect, 'wreckage')
    this.initial = false
    for (let i = 0; i < this.contacts; i++) {
      const c = this.pending[i]
      if (c.prop.fixture.material !== 'steel' ||
        !this.breakArm(c.prop, c.solid, c.cause, c.point, c.kick, undefined, c.striker))
        this.release(c.prop, c.cause, c.point, c.kick, false, c.radius)
      c.striker = undefined
    }
    this.contacts = 0
    if (!terrainChanged) return
    const field = this.world.terrain
    if (!(field instanceof CraterField)) {
      for (const cell of this.grounded)
        for (const p of cell.props) if (p.live) this.support(p, UNSUPPORTED)
      return
    }
    // Grid.mark accumulates GPU uploads, not simulation steps. Patch stamps
    // survive an upload and also cover deposits made before the next settle.
    const since = this.bedRevision
    this.bedRevision = field.bedRevision
    if (since === this.bedRevision) return
    for (const cell of this.grounded) {
      if (!field.bedChanged(since, cell.feet.lo, cell.feet.hi)) continue
      for (const p of cell.props) {
        if (p.live && field.bedChanged(since, p.footprint.lo, p.footprint.hi))
          this.support(p, UNSUPPORTED)
      }
    }
  }

  private readonly inspect = (body: BodyView): void => {
    if (body instanceof Chunk) {
      if ((!this.initial && body.sleeping) || body.mass <= 0) return
      // Like swept(), use the solved orientation at both ends. The rubble
      // solver's own broad-phase bounds predate final support corrections.
      const { previous: a, position: b, extent } = body
      const bottom = Math.min(a.y, b.y) - extent.y
      if (bottom > this.ceiling) return
      this.pinned = body.skin && this.hoist?.support(body, body.skin)
      this.query(
        this.contactTiles,
        body,
        this.hit,
        Math.min(a.x, b.x) - extent.x,
        bottom,
        Math.min(a.z, b.z) - extent.z,
        Math.max(a.x, b.x) + extent.x,
        Math.max(a.y, b.y) + extent.y,
        Math.max(a.z, b.z) + extent.z,
      )
    } else if (body instanceof Compound && !body.fixed && (this.initial || !body.asleep)) {
      const { position, radius } = body
      if (body.bottom > this.ceiling) return
      // Keep sphere enumeration order, but only cast a member's rails if
      // they can reach the projected footprint of the surviving section.
      set(this.volume.lo, body.left, body.bottom, body.front)
      set(this.volume.hi, body.right, body.top, body.back)
      this.scan(position, position, radius, body)
    }
  }

  // A falling deck can catch the bight between two undamaged vessels.
  // Both end shells are already in the local sweep. Refit one borrowed
  // cylinder only on a cord-bounds hit, never index it as another body.
  private foul(lines: Spring[], body: Chunk | Compound): void {
    for (const line of lines) {
      if (!line.fast || !this.volume.intersects(line)) continue
      const { batch, first, rail, bitt } = line
      const cord = (this.cord ??= {
        batch,
        offset: first,
        part: 0,
        round: true,
        lo: line.lo,
        hi: line.hi,
        half: this.max,
        axes: [v3(), v3(), v3()],
      })
      cord.batch = batch
      cord.lo = line.lo
      cord.hi = line.hi
      if (body instanceof Chunk) sub(body.position, body.previous, this.travel)
      for (let i = first; i < first + 4 * INSTANCE_WORDS; i += INSTANCE_WORDS) {
        cord.offset = i
        this.load(batch, i)
        for (let j = 0; j < 3; j++) rotate(this.rotation, CARDINAL[j], cord.axes[j])
        const { contact, force } = this
        if (body instanceof Chunk) {
          if (!this.swept(body, cord)) continue
          madd(body.previous, this.travel, this.entry, this.point)
          sub(contact, this.point, force)
          add(cross(body.spin, force, force), body.velocity, force)
        } else {
          if (!this.crosses(body, cord)) continue
          body.velocityAt(contact, force)
        }
        // Sliding along a strand cannot break it. Compare transverse
        // work in the moving frame to the area under the load/strain law.
        const t = segmentT(rail.at, bitt.at, contact)
        this.velocityAt(rail.hull.prop, rail.at, this.start)
        this.velocityAt(bitt.hull.prop, bitt.at, this.edge)
        sub(force, lerp3(this.start, this.edge, t, this.edge), force)
        const across = dot(force, force) - dot(force, cord.axes[1]) ** 2
        if (body.mass * across < line.scale * LINE_LIMIT ** 2 * line.length / BRAID_STIFFNESS)
          continue
        line.part(contact)
        this.part(rail.hull, line.bit, contact)
        break
      }
    }
  }

  private crush(p: Prop, body: Chunk | Compound, previous: V3): void {
    if (p === this.pinned && body instanceof Chunk) return
    if (segmentDistanceSq(previous, body.position, p.position) > (p.radius + body.radius) ** 2)
      return
    const { contact, force } = this
    const moving = body instanceof Chunk
    if (moving) sub(body.position, body.previous, this.travel)
    p.hull?.refit()
    for (const solid of p.solids) {
      if (!this.volume.intersects(solid)) continue
      if (moving) {
        if (!this.swept(body, solid)) continue
        const { normal, travel, entry } = this
        // Angular velocity acts about the centre at contact, not the one
        // left after the bed and other debris have corrected the pose.
        madd(body.previous, travel, entry, this.point)
        sub(contact, this.point, force)
        add(cross(body.spin, force, force), body.velocity, force)
        if (p.travel) sub(force, this.velocityAt(p, contact, this.edge), force)
        // Recover only the lost closing component of an arrested sweep.
        // A sliding edge carries no sideways weight into the next fixture.
        if (entry > 0) {
          const lost = dot(travel, normal) / STEP - dot(body.velocity, normal)
          if (lost < 0) madd(force, normal, lost, force)
        }
        const closing = -dot(force, normal)
        const load =
          closing >= 0 && normal.y > 0 && body.position.y > contact.y
            ? Math.max(0, body.gravity) * 0.35 * normal.y ** 2
            : 0
        // A piece born already cutting through material can shear it. At
        // first touch only velocity into the contacted face does work.
        if (entry > 0 || !this.depth) scale(normal, -Math.max(0, closing), force)
        if (body.mass * (load + 0.5 * dot(force, force)) < p.integrity * 0.55) continue
      } else {
        if (!this.crosses(body, solid)) continue
        body.velocityAt(contact, force)
        if (p.travel) sub(force, this.velocityAt(p, contact, this.edge), force)
      }
      const c = (this.pending[this.contacts++] ??= new Contact())
      c.prop = p
      c.solid = solid
      if (moving && p.fixture.hoist) c.striker = body
      c.radius = body.radius
      c.cause.id = body.cause.id
      c.cause.instigator = body.cause.instigator
      copy(contact, c.point)
      scale(force, (p.mass * body.mass) / (p.mass + body.mass), c.kick)
      p.live = false
      return
    }
  }

  // Query the compound's actual occupied cells, including stripped walls
  // and gaps. Across broad benches and canopies, also test the outer rails.
  private crosses(body: Compound, solid: Solid): boolean {
    const { axes, half, round, batch, offset } = solid
    const center = centerOf(solid, this.center)
    // Only a compound needs rails. Rank the original instance dimensions,
    // not the enclosing half-spans of an off-centre mesh.
    const d = batch.data
    const x = d[offset + 4],
      y = d[offset + 5],
      z = d[offset + 6]
    const long = x >= y && x >= z ? 0 : y >= z ? 1 : 2
    const wide = long === 0 ? (y > z ? 1 : 2) : long === 1 ? (x > z ? 0 : 2) : x > y ? 0 : 1
    const reach = long === 0 ? half.x : long === 1 ? half.y : half.z
    const width = wide === 0 ? half.x : wide === 1 ? half.y : half.z
    const ray = this.local
    copy(axes[long], ray.direction)
    const thin = 3 - long - wide
    const depth = thin === 0 ? half.x : thin === 1 ? half.y : half.z
    // A glancing warehouse floor can clip a corner of a container without
    // ever reaching its centre plane. Keep the central rails as well. On
    // a drum use another pair of inscribed chords, not the square corners.
    const rails = width <= 0.28 ? 1 : depth <= 0.28 ? 3 : round ? 5 : 7
    for (let j = 0; j < rails; j++) {
      const side = j < 3 ? wide : thin
      const chord = round && j && side !== 1 && long !== 1 ? Math.SQRT1_2 : 1
      ray.range = 2 * reach * chord
      madd(center, ray.direction, -reach * chord, ray.origin)
      if (j) {
        const r = j < 3 ? width : depth
        madd(ray.origin, axes[side], (j & 1 ? r : -r) * chord, ray.origin)
        if (!round && j >= 3) madd(ray.origin, axes[wide], j < 5 ? width : -width, ray.origin)
      }
      if (
        rayAabb(ray.origin, ray.direction, this.volume.lo, this.volume.hi, ray.range) === Infinity
      )
        continue
      this.hit.distance = Infinity
      body.trace(ray, this.hit)
      if (this.hit.distance === Infinity) continue
      // trace() records distance only; there is no firstHit() pass here.
      madd(ray.origin, ray.direction, this.hit.distance, this.contact)
      return true
    }
    return false
  }

  // Intersect the overlap intervals on the face normals and edge pairs.
  // Use the chunk's solved rotation and actual travel, not a sphere expanded
  // by the longest edge (which would mow down both sides of a narrow street).
  private swept(body: Chunk, solid: Solid): boolean {
    const { axes, half } = solid
    const center = centerOf(solid, this.center)
    sub(body.previous, center, this.start)
    this.entry = 0
    this.exit = 1
    this.depth = Infinity
    for (let i = 0; i < 3; i++) {
      if (!this.overlaps(body, solid, axes[i]) || !this.overlaps(body, solid, body.axes[i]))
        return false
    }
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++)
        if (!this.overlaps(body, solid, cross(axes[i], body.axes[j], this.edge))) return false
    if (solid.round) {
      // Also clip across the octants of a circular shell: a small slab can
      // otherwise pass well outside its skin but inside the OBB corners.
      if (
        !this.overlaps(body, solid, add(axes[0], axes[2], this.edge)) ||
        !this.overlaps(body, solid, sub(axes[0], axes[2], this.edge))
      )
        return false
    }
    if (!this.exit) return false
    const n = normalize(this.normal, this.normal)
    const delta = madd(this.start, this.travel, this.entry, this.point)
    // Take the incident corner (or closest point of an incident edge/face)
    // before projecting onto the receiver. The centre of a tipping leaf
    // can be metres from the shoe that actually strikes the sill.
    for (let i = 0; i < 3; i++) {
      const a = body.axes[i]
      const h = i === 0 ? body.half.x : i === 1 ? body.half.y : body.half.z
      const side = dot(n, a)
      const offset = Math.abs(side) < 1e-9 ? clamp(-dot(delta, a), -h, h) : -Math.sign(side) * h
      madd(delta, a, offset, delta)
    }
    let x = dot(delta, axes[0]),
      z = dot(delta, axes[2])
    if (solid.round) {
      const r2 = (x / half.x) ** 2 + (z / half.z) ** 2
      if (r2 > 1) {
        const inv = 1 / Math.sqrt(r2)
        x *= inv
        z *= inv
      }
    }
    const at = madd(center, axes[0], clamp(x, -half.x, half.x), this.contact)
    madd(at, axes[1], clamp(dot(delta, axes[1]), -half.y, half.y), at)
    madd(at, axes[2], clamp(z, -half.z, half.z), at)
    return true
  }

  private overlaps(body: Chunk, { axes, half, round }: Solid, axis: V3): boolean {
    const x = dot(axes[0], axis) * half.x
    const z = dot(axes[2], axis) * half.z
    const radius =
      body.reach(axis) +
      Math.abs(dot(axes[1], axis)) * half.y +
      (round ? Math.sqrt(x * x + z * z) : Math.abs(x) + Math.abs(z))
    const d = dot(this.start, axis),
      v = dot(this.travel, axis)
    const gap = Math.abs(d) - radius
    const norm2 = dot(axis, axis)
    if (norm2 <= 1e-24) return true
    if (gap > 0) {
      if (d * v >= 0) return false
      const entry = gap / Math.abs(v)
      if (entry > this.exit) return false
      if (entry > this.entry) {
        this.entry = entry
        scale(axis, Math.sign(d), this.normal)
      }
    } else if (!this.entry && gap * gap < this.depth * norm2) {
      // If already overlapping, the least penetration is the bearing
      // normal. Compare squared distances even for unnormalised edge axes.
      this.depth = (gap * gap) / norm2
      scale(axis, d < 0 ? -1 : 1, this.normal)
    }
    if (v) this.exit = Math.min(this.exit, (Math.sign(v) * radius - d) / v)
    return this.entry <= this.exit
  }

  // The surviving rigid run has a new flotation centre. Recover its exact
  // world pose and v + ω × r there before removing the ruptured bulkhead.
  // Do not dispatch a second service or tow a split end from the old pivot.
  private sever(parent: Passage, first: number, end: number, lines: number): void {
    if (end <= first) return
    const hull = this.moored[first],
      last = this.moored[end - 1]
    const span = dot(sub(last.aft, hull.aft, this.edge), hull.along) + last.length
    const b = new Passage(this.moored, first, end, span)
    b.disabled = true
    b.lines = lines
    b.alongside = parent.alongside & lines
    b.departed = !lines
    b.distance = parent.distance
    b.nextWake += b.distance
    const { keel, rate, attitude } = hull
    madd(hull.keelCenter, keel.axes[0], span * 0.5 - keel.half.x, b.at)
    madd(b.at, keel.axes[1], hull.draft - keel.half.y, b.at)
    this.velocityAt(hull.prop, b.at, b.drift)
    attitude.y = b.at.y - b.home.y - attitude.x * span * 0.5
    rate.y = b.drift.y - rate.x * span * 0.5
    b.at.y = b.home.y
    b.drift.y = 0
    for (let i = first; i < end; i++) this.moored[i].rock = 0
    hull.moving = true
  }

  private splitBerth(hull: Hull): void {
    if (this.world.hydraulics) {
      const b = hull.berth
      const index = this.moored.indexOf(hull, b.first)
      this.sever(b, b.first, index, b.lines & 1)
      this.sever(b, index + 1, b.end, b.lines & 2)
      b.disabled = true
      b.speed = b.throttle = b.rudder = 0
      b.lines = 0
      // A failed fitting releases only its own pendant. Damage can arrive
      // after buoyancy; retire its strand before the next presentation.
      if (hull.springs) {
        for (const line of hull.springs) {
          const boat = line.rail.hull
          if (line.bitt.hull === hull && boat.berth.lines & line.bit)
            this.part(boat, line.bit, line.bitt.at)
          line.lost(hull)
        }
      }
    } else if (!hull.berth.disabled) {
      const b = hull.berth
      if (!b.departed) this.world.effects.sound('chain', hull.tie, 0.77, 1.02)
      b.disabled = true
      b.speed = b.throttle = 0
      set(b.drift, 0, 0, 0)
      if (b.departed) for (let i = b.first; i < b.end; i++) this.moored[i].yawRate = 0
    }
  }

  private release(
    p: Prop, cause: DamageCause, at: V3, kick: V3, hot = false, radius = Infinity,
  ): void {
    p.live = false
    if (p.hull) this.splitBerth(p.hull)
    this.live--
    this.cover(this.sight, p, p.envelope ?? p.visible)
    this.cover(this.contactTiles, p, p.envelope ?? p.bearing)
    const { material, parts, fuel, hoist } = p.fixture
    if (hoist && parts[0].first + p.solids.length > hoist.jib)
      this.unreeve(p, hoist.jib, cause, at, STILL)
    if (fuel) {
      const spill = (this.spills[this.burning++] ??= new Spill())
      spill.ignite(p, fuel, cause, hot)
    }
    const { velocity } = this
    const speed = length(kick)
    // A fixed foot dissipates part of the impulse. A severed mooring cannot.
    scale(kick, speed ? Math.min((p.afloat ? 1 : 0.25) / p.mass, 13 / speed) : 0, velocity)
    // Only the heavy spine becomes collidable. Fold the mass of fittings and
    // cladding into it rather than making independently damaging leaves or bolts.
    this.load(p.member, p.offset)
    if (
      material === 'steel' &&
      p.member.words[p.offset + 7] >>> 28 === Shape.Cylinder &&
      this.size.x > 2
    ) {
      if (fuel && !p.afloat) {
        const tank = (this.tank ??= new TankTear(PLATE))
        tank.release(this.world, p, this.center, this.rotation, this.size, at, velocity, radius, cause)
      } else this.splitShell(p, cause, at)
    } else if (p.second < 0 || p.afloat) {
      this.scatter(p, p.dryMass, cause, at, 4)
    } else {
      const { x, y, z } = this.size
      const d = p.member.data,
        i = p.second
      const main = x * y * z
      const mass = (p.dryMass * main) / (main + d[i + 4] * d[i + 5] * d[i + 6])
      this.scatter(p, mass, cause, at, 7)
      this.load(p.member, i)
      this.scatter(p, p.dryMass - mass, cause, at, 7, i)
    }
    for (const { batch, first, count } of parts) {
      // Leave unrelated records and all stable range offsets in place. Zero
      // extent is culled from every view, including all shadow cascades.
      for (let k = first; k < first + count; k++) {
        const i = k * INSTANCE_WORDS
        batch.data[i + 3] = batch.data[i + 4] = batch.data[i + 5] = batch.data[i + 6] = 0
      }
      batch.touch()
    }
    const { terrain, effects } = this.world
    const strength = clamp(Math.sqrt(p.mass) * 0.44, 0.22, 1.4)
    const direction = speed ? normalize(velocity, this.force) : UP
    if (p.afloat) {
      const { x, z } = p.position
      const water = this.world.hydraulics
      const sea = water ? water.level(x, z) : terrain.water(x, z)
      if (sea > terrain.height(x, z)) {
        const surface = set(this.point, x, sea, z)
        effects.burst('splash', surface, strength, direction)
        effects.sound('splash', surface, strength)
        if (hot) effects.burst('steam', surface, 0.7 * strength)
        return
      }
    }
    const burst = material === 'steel' ? 'sparks' : material === 'glass' ? 'glass' : 'chips'
    effects.burst(burst, at, strength, direction)
  }

  // Dry drums still fracture at their old straight chord joints.
  private splitShell(p: Prop, cause: DamageCause, at: V3): void {
    const { center, size, rotation, inverse, edge } = this
    const diameter = size.x
    const height = size.y
    const sectors = Math.max(6, Math.ceil((Math.PI * diameter) / 4))
    const chord = diameter * Math.sin(Math.PI / sectors)
    const r = 0.5 * diameter * Math.cos(Math.PI / sectors)
    copy(center, edge)
    normalizeQuat(rotation, inverse)
    for (let i = 0; i < sectors; i++) {
      quatMul(inverse, yawQuat((2 * Math.PI * i) / sectors, rotation), rotation)
      rotate(rotation, set(center, 0, 0, r), center)
      add(center, edge, center)
      set(size, chord, height, 0.1)
      this.scatter(p, p.dryMass / sectors, cause, at, 5, -1)
    }
  }

  // Carry the original round stem and its cut faces with the released rigid
  // length. A hollow metal tube has a dark bore, timber a lighter torn core.
  private stemSkin(size: V3, color: number, wood: boolean, seed: number, skin = new Batch(5)): Batch {
    const { x, y, z } = size
    const material = wood ? Material.Wood : Material.Metal
    skin.shape(Shape.Cylinder, 0, 0, 0, x, y, z, color, material)
    const core = wood ? 0xc59c6b : 0x27292b
    for (let side = -1; side <= 1; side += 2) {
      const end = side * y * 0.5
      skin.shape(Shape.Cylinder, 0, end, 0, x * 0.83, 0.018, z * 0.83, core, material)
      if (wood) {
        // Fibres peel back along the grain on opposite sides of a break.
        const tear = Math.min(y * 0.26, x * (0.6 + (seed & 7) * 0.13))
        skin.shape(
          Shape.Wedge,
          x * 0.18 * side,
          end - side * tear * 0.37,
          (seed & 8 ? -1 : 1) * z * 0.43,
          x * 0.39,
          tear,
          z * 0.13,
          0xb28a58,
          material,
        )
        seed >>>= 4
      } else {
        // Cold-formed lip around the exposed bore, not a bright solid cap.
        skin.shape(Shape.Cylinder, 0, end, 0, x * 1.06, 0.014, z * 1.06, 0x7d817e, material)
      }
    }
    return skin
  }

  // Preserve the grain and slat gaps on a seat or back instead of turning
  // the whole timber panel into a featureless wedge. One bearing per panel.
  private slats(size: V3, tint: number): Batch {
    const { x, y, z } = size
    const seat = z > y
    const pitch = (seat ? z : y) / 3
    const skin = new Batch(3)
    for (let i = -1; i <= 1; i++)
      skin.box(
        0,
        seat ? 0 : pitch * i,
        seat ? pitch * i : 0,
        x,
        seat ? y : pitch - 0.012,
        seat ? pitch - 0.012 : z,
        i ? tint : 0x96603e,
        Material.Wood,
      )
    return skin
  }

  private scatter(
    p: Prop,
    mass: number,
    cause: DamageCause,
    at: V3,
    span: number,
    member = p.offset,
  ): void {
    const { size, velocity, spin, center, rotation } = this
    const axis = size.x > size.y && size.x > size.z ? 'x' : size.y > size.z ? 'y' : 'z'
    const across = axis === 'x' ? 'z' : 'x'
    const rows = p.afloat ? Math.min(3, Math.ceil(size[across] / span)) : 1
    const full = size[axis]
    let columns = Math.min(p.afloat ? 5 : 3, Math.ceil(full / span))
    const stem =
      member >= 0 &&
      !p.afloat &&
      axis === 'y' &&
      (p.fixture.material === 'wood' || p.fixture.material === 'steel') &&
      full > 2.5 &&
      full > 5 * Math.max(size.x, size.z) &&
      full <= 14
    const tag = member >= 0 ? p.member.words[member + 7] : 0
    const tree = p.fixture.material === 'wood' && p.member instanceof Planting
      ? (this.treeFall ??= new TreeFall()) : undefined
    const boards =
      !p.afloat &&
      axis === 'x' &&
      tag >>> 24 === ((Shape.Box << 4) | Material.Wood) &&
      Math.min(size.y, size.z) < 0.16 &&
      Math.max(size.y, size.z) > 0.3
    let cut = 0
    // Separate the lengths above and below the actual strike on a trunk or
    // mast. Keep the ordinary joints for base failures and off-axis strikes
    // on an attached crossbar. Do not manufacture tiny slivers at either end.
    if (stem) {
      // A failed socket releases the intact post. Distributed wind pressure
      // acts at its resultant height; it isn't a saw cut through the middle.
      if (full <= 8.5) columns = 1
      const local = rotate(this.inverse, sub(at, center, this.offset), this.offset)
      const split = local.y + full * 0.5
      if (
        cause !== UNSUPPORTED &&
        split > 0.65 &&
        split < full - 0.65 &&
        Math.abs(local.x) <= size.x &&
        Math.abs(local.z) <= size.z
      ) {
        cut = split
        columns = 2
      }
    }
    const pieces = rows * columns
    size[axis] /= columns
    size[across] /= rows
    const offset = set(this.offset, 0, 0, 0)
    const upright = stem && Math.abs(1 - 2 * (rotation.x ** 2 + rotation.z ** 2)) > Math.SQRT1_2
    const h = upright ? hash32(p.id) : 0
    for (let j = 0; j < pieces; j++) {
      if (cut) {
        size.y = j ? full - cut : cut
        offset.y = 0.5 * (j ? cut : cut - full)
      } else offset[axis] = size[axis] * ((j % columns) - (columns - 1) / 2)
      offset[across] = size[across] * (Math.floor(j / columns) - (rows - 1) / 2)
      let pos = center
      if (pieces > 1) {
        rotate(rotation, offset, this.travel)
        pos = add(center, this.travel, this.point)
      } else if (p.afloat) set(this.travel, 0, 0, 0)
      const shoe = upright && !cut && (cause === UNSUPPORTED || at.y < p.anchor.y + 0.65)
      let release = velocity
      if (tree && upright && cut && member === p.offset) {
        // Up to parting the foot is fixed. A transverse impulse J at
        // the notch acts through I_foot = m L²/3. Both lengths inherit
        // that same angular field: no velocity step across the kerf.
        const axis = rotate(rotation, set(this.force, 0, 1, 0), this.force)
        const along = dot(velocity, axis)
        const speed = length(velocity)
        const k = speed ? Math.min(3 * cut / (full * full), 2.6 / speed, 13 / (speed * full)) : 0
        scale(cross(axis, velocity, spin), k, spin)
        const height = offset.y + full * 0.5
        release = scale(velocity, height * k, this.travel)
        madd(release, axis, (1 - height * k) * along, release)
      } else if (shoe || (boards && at.y < pos.y - size.y * 0.5)) {
        // The socket is a pivot, not a hit from below. The crown rolls
        // with the shove, and a seat drops towards the excavated end.
        const arm = Math.max(0.5, shoe ? pos.y - p.anchor.y : full * 0.5)
        set(spin, velocity.z / arm, 0, -velocity.x / arm)
        const speed = length(spin)
        if (speed > 2.6) scale(spin, 2.6 / speed, spin)
      } else {
        cross(sub(at, pos, spin), velocity, spin)
        scale(spin, Math.min(3 / (1 + dot(size, size)), 2.6 / (1 + length(spin))), spin)
      }
      if (upright && spin.x ** 2 + spin.z ** 2 < 1e-6) {
        // Break perfect balance only in the absence of a bending impulse.
        spin.x += h & 1 ? 0.19 : -0.19
        spin.z += h & 2 ? 0.22 : -0.22
      }
      if (p.afloat) madd(velocity, this.travel, 0.24, this.travel)
      if (p.travel) {
        add(spin, p.angular, spin)
        add(this.travel, this.velocityAt(p, pos, this.force), this.travel)
      }
      let skin: Batch | undefined
      if (tree || (stem && tag >>> 28 === Shape.Cylinder)) {
        const trunk = tree?.select(p, member,
          j === 0 ? -Infinity : pos.y - size.y * 0.5,
          j === pieces - 1 ? Infinity : pos.y + size.y * 0.5)
        skin = this.stemSkin(size, tag & 0xffffff, p.fixture.material === 'wood', h ^ j, trunk)
        tree?.attach(skin, pos, this.inverse)
      } else if (boards) skin = this.slats(size, tag & 0xffffff)
      this.world.spawnDebris({
        material: p.fixture.material,
        skin,
        position: pos,
        rotation,
        size,
        mass: cut ? mass * (size.y / full) : mass / pieces,
        velocity: p.afloat ? this.travel : release,
        spin,
        cause,
      })
    }
  }
}
