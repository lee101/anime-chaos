import { damageWeight, segmentDistanceSq, segmentT } from '../core/damage'
import {
  add,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  hash32,
  length,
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
import { Batch, Material, Shape, UNPOWERED_GLASS } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { BAY, GRAVITY, RayHit, STEP, STOREY, waterLevel } from '../core/world'
import type {
  BodyView,
  BuildingSpec,
  DamageCause,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  DebrisSpawn,
  Ray,
  RaySource,
  Structures,
  World,
} from '../core/world'
import { Bellows } from './bellows'
import { Compound } from './compound'
import { opening, Opening } from './elevation'
import type { FoldBox } from './compound'
import { CraterField } from './crater'
import { Chunk } from './debris'
import { ShearWedge } from './folding'
import { poolFit } from './hotel-detail'
import type { RoofPlant } from './hotel-detail'
import { loosePost } from './industry'
import { KneeCover } from './knee-cover'
import { drawBay, liningStock, roofEquipment } from './marlin'
import { cassetteStamp, floorStamp, paneTint } from './piles'
import type { Rail } from './rail'
import { Reinforcement } from './reinforcement'
import { Ceiling, LINING_MASS } from './soffit'
import {
  BARRIER,
  CHARRED,
  COLUMN,
  CRACK,
  DECK,
  EXPOSED,
  FRAME_MASS,
  GLASS,
  INTERIOR,
  isFlue,
  PANE_MASS,
  PLATE_MASS,
  SLAB,
  STRIPPED,
  StructureGrid,
} from './support'
import type { Bay } from './support'
import { Fit, LINING } from './tenancy'
import { contactMass, foldLeaf, Footprint, LEAF_SIZE, RailSweep, tornLeaf } from './wreckage'

const HALF = BAY / 2
const CLEAR = STOREY - DECK
// Corner contact and fallout are distinct limit states (Memari et al.
// 2021; Behr et al. 1995). Estimate first cracking at half the existing
// failure demand. Neither the seal's travel nor the fallout bill changes.
const FIRST_CRACK = 0.5

// Specific work of tearing the clips (kJ/t), also charged on direct contact.
const CLIP_WORK = 4.8 * GRAVITY * DECK

const CLIP_MIN = CLEAR * 0.035
const CLIP_RANGE = CLEAR * 0.02

// One normal mode per loaded cassette, not a delay on the blast event.
// The clip stroke is a game fit. Use the same normal travel as a racked
// head (twice its shear travel), with the work spread over that stroke.
class PullThrough implements DamageCause {
  id = 0
  instigator = 0
  speed = 0
  shared = 0
  readonly stroke: number
  readonly brake: number

  constructor(readonly bay: Bay, site: number, side: number) {
    const grain = hash32(bay.index ^ Math.imul(site, 239) ^ (side << 12))
    this.stroke = 2 * (CLIP_MIN + CLIP_RANGE * ((grain & 255) / 255))
    this.brake = STEP * CLIP_WORK / this.stroke
  }
}

// Studziński et al., Materials 14 (2021) 70, §§2–4: local facing tear
// and fastener shear at the supports precede whole-panel displacement.
// Model a joint's load transfer as one row of three 1.73 kN fasteners.
const LAP_SPEED = (3 * 1.73 * STEP) / FRAME_MASS

// Pagni, Thermal Glass Breakage (2003): float glass cp=820 J/kg K,
// E=72 GPa, alpha=9e-6/K. Use 45 MPa edge strength (~69 K differential,
// Skelly et al. 1991). The dose scale and exchange times are game fits,
// not laboratory fire times. A full face absorbs 500 kJ per dose unit;
// each quarter receives its area share, not the whole payment.
const FACE = 0.9
const RISE = 500 / (PANE_MASS * FACE * 820)
const EDGE_DELTA = 45 / (72000 * 9e-6)

class PaneHeat implements DamageCause {
  readonly zones = new Float64Array(4)
  rim = 0
  released = 0
  id = 0
  instigator = 0

  constructor(readonly bay: Bay, public tick: number) {}

  // Probe the analytic solution without advancing the stored tick. Reading
  // the instrument at 30 or 144 Hz must give the same next fracture.
  differential(tick: number): number {
    const dt = (tick - this.tick) * STEP
    const z = this.zones
    const face = (z[0] + z[1] + z[2] + z[3]) / 4
    const peak = Math.max(z[0], z[1], z[2], z[3])
    return Math.exp(-dt / 8) * ((face - this.rim) * Math.exp(-dt / 6) +
      (peak - face) * Math.exp(-dt * (1 - FACE) / 6))
  }

  // Four equal exposed patches conduct into one masked perimeter. The
  // mass-weighted mean only loses heat to air. Solve the two difference
  // modes exactly so staggered pulses and long gaps use the same clock.
  cool(tick: number): void {
    if (tick === this.tick) return
    const dt = (tick - this.tick) * STEP
    this.tick = tick
    const t = this.zones
    const face = (t[0] + t[1] + t[2] + t[3]) / 4
    const mean = FACE * face + (1 - FACE) * this.rim
    const air = Math.exp(-dt / 8)
    const exchange = air * Math.exp(-dt / 6)
    const spread = air * Math.exp(-dt * (1 - FACE) / 6)
    this.rim = mean * air + (this.rim - mean) * exchange
    const field = mean * air + (face - mean) * exchange
    for (let i = 0; i < 4; i++) t[i] = field + (t[i] - face) * spread
  }
}

const STOREY_SPEED = Math.sqrt(2 * GRAVITY * (STOREY - DECK))
const SWEEP_SKIN = 0.02
// The tallest accumulator cap is 4.825 m above the slab.
const PLANT_RISE = 5
const SWEEP_CORNER = Math.sqrt(2 * HALF * HALF + 0.25 * DECK * DECK)
const down = v3(0, -1, 0)
const up = v3(0, 1, 0)

function bottomFirst(a: Compound, b: Compound): number {
  return a.position.y - b.position.y || a.id - b.id
}

// Projected bounds exclude the empty streets inside a tower's enclosing
// sphere. Keep the short-ray and vertical-probe paths to a single lookup.
const SECTOR = 24
function sector(x: number, z: number): number {
  return x + 65536 * z
}

function byId(a: Compound, b: Compound): number {
  return a.id - b.id
}

// Unlike the ray masks, these words use the same body slots in every
// sector. A seam is just an OR, with neither duplicates nor a merge sort.
const noSlots: Int32Array = new Int32Array(0)
function include(bits: Int32Array, slot: number): Int32Array {
  if (slot >= bits.length * 32) {
    const larger = new Int32Array((slot >>> 4) + 2)
    larger.set(bits)
    bits = larger
  }
  bits[slot >>> 5] |= 1 << slot
  return bits
}

function overlaps(
  body: Compound,
  left: number,
  right: number,
  bottom: number,
  top: number,
  front: number,
  back: number,
): boolean {
  return (
    body.top >= bottom &&
    body.bottom <= top &&
    body.right >= left &&
    body.left <= right &&
    body.back >= front &&
    body.front <= back
  )
}

// A fracture can put dozens of independent pieces in the same street
// sector. For hot columns, intersect three sets of 32-bit occupancy words
// before touching the individual bodies. Bit order is the sector's ID order.
// The outer slices include everything beyond their edge (also below grade).
const DENSE = 16
const SLICE = SECTOR / 8
const PLANES = 8 + 8 + 32
function strip(x: number, base: number): number {
  return Math.max(0, Math.min(7, Math.floor((x - base) / SLICE)))
}
function layer(y: number): number {
  return Math.max(0, Math.min(31, Math.floor(y / BAY) + 1))
}

// These are the three bounds used by pack() to pad a sweep target.
function fitsSweep(body: Compound, p: V3, velocity: V3, corner: number): boolean {
  return (
    corner <= SWEEP_CORNER &&
    dot(velocity, velocity) * STEP * STEP <= (1 - SWEEP_SKIN) ** 2 &&
    distanceSq(p, body.position) <= body.radius ** 2
  )
}

class Column {
  readonly bodies: Compound[] = []
  slots = noSlots
  revision = -1
  private data?: Int32Array

  constructor(
    private x: number,
    private z: number,
  ) {}

  // The scratch column follows the descending frame, not a street bin.
  center(p: V3): void {
    this.x = p.x - SECTOR / 2
    this.z = p.z - SECTOR / 2
    this.revision = -1
  }

  private pack(sweep?: Compound): Int32Array {
    const bodies = this.bodies
    const words = (bodies.length + 31) >>> 5
    // One reusable page: count, selected indices, then the plane masks.
    const size = 1 + words * (32 + PLANES)
    if (!this.data || this.data.length < size) this.data = new Int32Array(size * 2)
    const data = this.data
    const start = 1 + words * 32
    data.fill(0, start, size)
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i]
      const base = start + (i >>> 5) * PLANES
      const bit = 1 << (i & 31)
      // Bound sweep()'s gap test, not a contact shape. For every probe
      // inside the frame sphere this arm bounds the target's spin at
      // the probe. Reserve a metre for the probe's own backstroke.
      let pad = 0
      if (sweep) {
        const arm = Math.sqrt(distanceSq(b.position, sweep.position)) + sweep.radius
        const travel = STEP * (length(b.velocity) + length(b.spin) * arm)
        pad = Math.max(SWEEP_CORNER, 1 + travel) + 1e-7
      }
      const right = strip(b.right + pad, this.x),
        back = strip(b.back + pad, this.z),
        top = layer(b.top + pad)
      for (let j = strip(b.left - pad, this.x); j <= right; j++) data[base + j] |= bit
      for (let j = strip(b.front - pad, this.z); j <= back; j++) data[base + 8 + j] |= bit
      for (let j = layer(b.bottom - pad); j <= top; j++) data[base + 16 + j] |= bit
    }
    this.revision = Compound.boundsRevision
    return data
  }

  // A single step normally spans at most two strips per axis. Retain the
  // full column for longer crossings, and all heights for a plumb probe.
  select(
    left: number,
    right: number,
    front: number,
    back: number,
    bottom: number,
    top: number,
  ): Int32Array | undefined {
    const x0 = strip(left, this.x),
      x1 = strip(right, this.x)
    const z0 = strip(front, this.z),
      z1 = strip(back, this.z)
    if (x1 - x0 > 1 || z1 - z0 > 1) return
    return this.indices(x0, x1, z0, z1, layer(bottom), layer(top))
  }

  probe(body: Compound, p: V3, velocity: V3, corner: number): Int32Array | undefined {
    if (!fitsSweep(body, p, velocity, corner)) return
    const x = strip(p.x, this.x),
      z = strip(p.z, this.z),
      y = layer(p.y)
    return this.indices(x, x, z, z, y, y, body)
  }

  folded(body: Compound, lower: FoldProbe, upper: FoldProbe): Int32Array | undefined {
    const a = lower.center,
      b = upper.center
    if (
      !fitsSweep(body, a, lower.velocity, lower.corner) ||
      !fitsSweep(body, b, upper.velocity, upper.corner)
    )
      return
    // OR the two strips on each axis before intersecting axes. This
    // includes both probes, once per target and still in candidate order.
    return this.indices(
      strip(a.x, this.x),
      strip(b.x, this.x),
      strip(a.z, this.z),
      strip(b.z, this.z),
      layer(a.y),
      layer(b.y),
      body,
    )
  }

  private indices(
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    y0: number,
    y1: number,
    sweep?: Compound,
  ): Int32Array {
    const data = this.revision === Compound.boundsRevision ? this.data! : this.pack(sweep)
    const n = this.bodies.length
    let count = 0
    for (let i = 0, k = 1 + ((n + 31) & ~31); i < n; i += 32, k += PLANES) {
      let bits = (data[k + x0] | data[k + x1]) & (data[k + 8 + z0] | data[k + 8 + z1])
      // A sweep selects discrete centres, not the interval between them.
      if (sweep || y1 - y0 <= 1) bits &= data[k + 16 + y0] | data[k + 16 + y1]
      while (bits) {
        data[++count] = i + 31 - Math.clz32(bits & -bits)
        bits &= bits - 1
      }
    }
    data[0] = count
    return data
  }
}

const empty = new Column(0, 0)

class FoldProbe {
  readonly center = v3()
  readonly velocity = v3()
  readonly inverse = quat()
  height = 0
  corner = 0
}

class Patch {
  readonly point = v3()
  readonly velocity = v3()
  readonly normal = v3()
  energy = 0
  verticalWork = 0
  mass = 0
  target = 0
  cap: Compound | undefined
  joint: Bay | undefined
  closing = 0
  impulse = 0
  edgeWork = 0
  edgeImpulse = 0
}

// Powder follows irreversible work, not just the energy left over for
// a pressure wave. Keep one actual witness per landing. Limit the area
// contributing to that witness so a whole floor cannot vent at a pinhole.
class Landing {
  readonly point = v3()
  readonly velocity = v3()
  private peak = 0
  private total = 0
  private mass = 0

  reset(): void {
    this.peak = this.total = this.mass = 0
  }

  add(p: V3, v: V3, mass: number, work: number): void {
    this.mass += mass
    this.total += work
    if (work <= this.peak) return
    this.peak = work
    copy(p, this.point)
    copy(v, this.velocity)
  }

  get work(): number {
    return this.mass >= 14 ? Math.min(this.total, 6 * this.peak) : 0
  }
}

// Reused across dispatches. A pressure footprint can cover several
// owners; do not spend it while iterating them in address order.
class Claim {
  body!: Compound
  bay!: Bay
  part = 0
  area = 0
}

// A pulse can sever its own bearings. Keep the loaded bay and the
// world-space line of action until this tick's support flood, not a
// borrowed damage event or the centre of the old, still-rooted frame.
class Thrust {
  bay!: Bay
  readonly point = v3()
  readonly impulse = v3()
}

// Ownership follows the bay through support floods, folds and leaf splits.
// Sample the velocity field at the actual package, not at a changing COM.
class Mount {
  readonly local: V3
  readonly velocity = v3()

  constructor(readonly bay: Bay, readonly unit: RoofPlant) {
    const p = unit.center
    this.local = v3(bay.x + p.x, bay.y + p.y, bay.z + p.z)
  }
}

// The static batch is registered just once. Its source records, like those of
// separated groups, stay in building coordinates until the final transform.
class Site {
  readonly root: Compound
  readonly standing = new Batch()
  readonly bakedOrigin = v3()
  slot = -1
  readonly risers: Uint8Array
  readonly lo = v3()
  readonly hi = v3()
  constructor(spec: BuildingSpec) {
    const grid = new StructureGrid(spec)
    this.root = new Compound(grid, spec.id, grid.cells.slice())
    this.risers = new Uint8Array(grid.stride)
    set(this.lo, this.root.left, spec.baseY, this.root.front)
    set(this.hi, this.root.right, spec.baseY, this.root.back)
    this.standing.bounds = {
      center: v3(spec.x, spec.baseY + grid.height / 2, spec.z),
      radius: this.root.radius + 8,
    }
  }
}

// One directory per grid, not per fragment. A released diaphragm can
// borrow the standing rooms until the root is repacked this frame.
class BayBaker {
  readonly ceilings = new Map<Bay, Ceiling>()
  // A joint can be crushed without ever seeing smoke. Accumulate only
  // thermal exposure, separately on the four infills and the structure.
  // A split carries the same Bay, even when it changes owners mid-wave.
  private readonly soot = new WeakMap<Bay, Float32Array>()

  deposit(body: Compound, c: Bay, side: number, amount: number): void {
    let film = this.soot.get(c)
    if (!film) this.soot.set(c, film = new Float32Array(5))
    const before = film[side]
    if (before >= 7) return
    film[side] = Math.min(7, before + amount)
    if (Math.floor(before) === Math.floor(film[side])) return
    c.flags |= CHARRED
    // Invalidate only this room. A new band on a second return changes
    // neither the fracture mask nor the already-charred member flags.
    const entry = this.pages.get(body.grid)
    if (entry) entry.slots[c.index * 4] = 0
    body.dirty = true
  }
  private readonly pages = new Map<StructureGrid, { slots: Uint32Array; root?: Batch }>()
  private readonly work = new Batch()

  bake(body: Compound, site?: Site): void {
    const { grid, localBatch, id, origin } = body
    const risers = site?.risers
    const retained = site && !distanceSq(site.bakedOrigin, origin) ? site.standing : undefined
    let directory = this.pages.get(grid)
    if (!directory) {
      directory = { slots: new Uint32Array(grid.cells.length * 4) }
      this.pages.set(grid, directory)
    }
    if (body.fixed) directory.root = localBatch
    const pages = directory.slots
    const out = localBatch.count ? this.work : localBatch
    out.clear()
    // A released wing arrives in flood order. Its rooms come from many
    // disjoint pages; size the first allocation from their parent rather
    // than repeatedly doubling while copying them into the child.
    if (!body.fixed && out === localBatch && directory.root) {
      out.reserve(Math.ceil((directory.root.count * body.members.length) / grid.cells.length))
    }
    const bridge = grid.spec.style === 'bridge'
    const scars = grid.crazing
    let prefix = 0,
      packed = 0,
      start = 0,
      end = 0
    for (const c of body.members) {
      let torn = c.broken
      for (const n of c.sides) {
        if (!n.slab || n.owner !== id) {
          torn |= n.ix < c.ix ? 1 : n.ix > c.ix ? 2 : n.iz < c.iz ? 4 : 8
        }
      }
      // Folding legs have a moving knee and are drawn separately.
      const flags = c.shortening ? c.flags & ~COLUMN : c.flags
      // Recompute the vertical feed even for reused rooms: a gap on a
      // lower floor can cut the power without changing this bay's flags.
      let lit = bridge
      if (risers && !bridge) {
        const stack = c.index % grid.stride
        const live = c.below ? c.below.owner === id && risers[stack] : c.founded
        lit = !!(live && c.column && !c.parted)
        risers[stack] = +lit
      }
      // The corner cannot move once set. Only a new fracture or a
      // release changes this mask; subcritical scores reuse the page.
      const crazing = scars?.[c.index] ?? 0
      // A light can fall out without disturbing the supporting plate.
      // Include that dependency in its page, not in the mechanics flags.
      // A detached head can leave the furniture, but not its circuit.
      const upper = c.above
      let above = Fit.Hidden
      if (upper && c.faces && !(c.faces & (c.faces - 1)) && !c.skin && c.slab &&
          (torn || flags & (INTERIOR | EXPOSED) || upper.flags & (GLASS | INTERIOR) ||
            !upper.slab || upper.owner !== id)) {
        above = upper.flags & INTERIOR || upper.shortening ? Fit.Stripped :
          !upper.slab || upper.owner !== id || !upper.column || upper.parted || upper.flags & CHARRED
            ? Fit.Dark : Fit.Live
      }
      const lining = flags & INTERIOR ? this.ceilings.get(c) : undefined
      const key = ((lining ? 1 + lining.seated : 0) << 26) | (above << 24) | ((crazing & 15) << 20) | (flags << 9) |
        (c.lostGlass << 5) | (torn << 1) | +lit
      const slot = c.index * 4
      const owner = pages[slot]
      const from = pages[slot + 2],
        to = pages[slot + 3]
      const previous = pages[slot + 1]
      // Cutting the riser only removes emission. Restoring power would
      // need the original lamp intensities and must regenerate the room.
      const dim = !lit && previous === (key | 1)
      const same = dim || previous === key
      const reuse = out !== localBatch && owner === id && same
      // Track destinations independently of the source run. A split can
      // remove several disjoint intervals before the next changed room.
      if (end > start && (!reuse || from !== end)) {
        this.append(out, localBatch, start, end)
        start = end = 0
      }
      if (reuse) {
        if (dim) {
          this.unpower(localBatch, from, to, retained)
          pages[slot + 1] = key
        }
        pages[slot + 2] = packed
        packed += to - from
        pages[slot + 3] = packed
        if (from === prefix && packed === to && !out.count) prefix = to
        else {
          if (start === end) start = from
          end = to
        }
        continue
      }
      const first = out.count
      const source = same && owner === grid.spec.id && !body.fixed ? directory.root : undefined
      if (source) this.append(out, source, from, to)
      else {
        drawBay(out, grid.spec, c.ix, c.floor, c.iz, flags, torn, c.lostGlass, crazing,
          flags & CHARRED ? this.soot.get(c) : undefined, grid.firstRoom + c.index, above, !!lining)
        lining?.drawSeat(out)
      }
      pages[slot] = id
      pages[slot + 1] = key
      pages[slot + 2] = packed
      packed += out.count - first
      pages[slot + 3] = packed
      if (!lit && (!source || dim)) this.unpower(out, first, out.count)
    }
    // The last contiguous run is often the entire uncut upper tower.
    // Slide it before writing the middle, which may have grown into its
    // old range. The standing copy has the same offsets in world space.
    if (out !== localBatch) {
      this.slide(localBatch, prefix + out.count, start, end)
      localBatch.count = prefix
      if (out.count) this.append(localBatch, out, 0, out.count)
      localBatch.count = packed
      localBatch.touch()
    }
    if (site) {
      const standing = site.standing
      if (retained && out !== localBatch) {
        this.slide(standing, prefix + out.count, start, end)
        standing.count = prefix
        standing.appendTransformed(localBatch, origin, body.rotation, prefix, out.count)
        standing.count = packed
        standing.touch()
      } else {
        standing.clear()
        standing.appendTransformed(localBatch, origin, body.rotation)
      }
      copy(origin, site.bakedOrigin)
    }
    body.dirty = false
  }

  private slide(batch: Batch, at: number, start: number, end: number): void {
    if (start === end || at === start) return
    batch.reserve(at + end - start)
    const { words, stride } = batch
    words.copyWithin(at * stride, start * stride, end * stride)
  }

  private unpower(out: Batch, first: number, end: number, retained?: Batch): void {
    const { data, words, stride } = out
    for (let i = first * stride; i < end * stride; i += stride) {
      const tag = words[i + 7] >>> 24
      const emission = data[i + 3]
      if (emission < 0) {
        // Signs and occupied-room finishes keep their chart when dark.
        if ((tag !== Material.Paint && tag !== Material.Wood) || emission <= -0.75 || emission > -0.5)
          continue
        data[i + 3] = emission - 0.25
      } else data[i + 3] = (tag & 15) === Material.Glass ? UNPOWERED_GLASS : 0
      if (retained) retained.words[i + 3] = words[i + 3]
    }
  }

  // Bay pages are immutable in material space. Even after a topology
  // flood (not necessarily floor sorted), adjacent pages can share one
  // transform until their supporting diaphragm changes.
  draw(out: Batch, body: Compound): void {
    const { courses, grid, localBatch } = body
    if (!courses) return out.appendTransformed(localBatch, body.origin, body.rotation)
    const pages = this.pages.get(grid)!.slots
    let start = 0,
      floor = body.members[0].floor
    for (const c of body.members) {
      if (c.floor === floor) continue
      const end = pages[c.index * 4 + 2]
      const row = courses[floor]
      out.appendTransformed(localBatch, row.origin, row.rotation, start, end - start)
      start = end
      floor = c.floor
    }
    const row = courses[floor]
    out.appendTransformed(localBatch, row.origin, row.rotation, start)
  }

  private append(out: Batch, src: Batch, start: number, end: number): void {
    const stride = out.stride
    out.reserve(out.count + end - start)
    out.words.set(src.words.subarray(start * stride, end * stride), out.count * stride)
    out.count += end - start
  }
}

function prune(body: Compound): void {
  let n = 0
  for (const c of body.members) if (c.owner === body.id) body.members[n++] = c
  body.members.length = n
  body.topology = false
}

export class Buildings implements Structures, RaySource, DamageReceiver {
  // Only original floor area leaving its footing. The event is borrowed
  // during delivery; a later support failure has no live strike.
  onFloorLoss?: (root: Compound, event?: DamageEvent) => void
  private readonly sites: Site[]
  private readonly roots = new Map<number, Compound>()
  private readonly detached = new Map<number, Compound>()
  private readonly unloaded = new Set<Compound>()
  private readonly baker = new BayBaker()
  private readonly dropping = new Set<Ceiling>()
  private readonly liners = new Batch(14)
  private readonly bodies: Compound[]
  private readonly sectors = new Map<number, Column>()
  private readonly slot = new Map<Compound, number>()
  private ordered = true
  private settled = noSlots
  private peers = noSlots
  private spheres = new Float64Array(0)
  private columnKey = NaN
  private cachedColumn = empty
  private readonly matches: Compound[] = []
  private epoch = 0
  private bedRevision = -1
  private readonly candidates = new Column(0, 0)
  private readonly supports: Compound[] = []
  private sweepTop = -Infinity
  private fixedOnly = true
  private readonly bed = new Footprint()
  private stock?: RailSweep
  private readonly landing = new Landing()
  private readonly bellows = new Bellows()
  private readonly leaf: Bay[] = []
  private readonly releases: Bay[] = []
  private readonly transfers = new Map<number, Patch>()
  private readonly claims: Claim[] = []
  private readonly thrusts: Thrust[] = []
  private thrustCount = 0
  private claimCount = 0
  private area = 0
  private aperture = 0
  private readonly incidence = v3()
  private readonly lastSpray = new Map<StructureGrid, number>()
  private readonly warm = Array.from({ length: 4 }, () => new Map<Bay, PaneHeat>())
  private readonly pulls = Array.from({ length: 4 }, () => new Map<Bay, PullThrough>())
  // A face crossing a subsequent split keeps its last plastic set.
  private readonly gaps = new Map<Bay, Float64Array>()
  // Tonnes keyed by the original footing, independent of who owns its deck.
  private readonly sockets = new Map<Bay, number>()
  private readonly mounts = new Map<StructureGrid, Mount[]>()
  private readonly moving: Compound[] = []
  private readonly shearFront: Bay[] = []
  private readonly foldRotation = quat()
  private cover?: KneeCover
  private readonly steel = new Reinforcement()
  private readonly foldProbes = [new FoldProbe(), new FoldProbe()]
  private foldCount = 0
  private readonly wedge = new ShearWedge()
  private readonly lastRebar = new Map<StructureGrid, number>()
  private readonly hit = new RayHit()
  private readonly probe = { origin: v3(), direction: v3(), range: 0 }
  private readonly localA = v3()
  private readonly localB = v3()
  private readonly path = v3()
  private axial = false
  private localWeight = false
  private readonly midpoint = v3()
  private readonly extent = v3()
  private pathLengthSq = NaN
  private reachSq = NaN
  private readonly sample = v3()
  private readonly point = v3()
  private readonly contact = v3()
  private readonly center = v3()
  private readonly speed = v3()
  private readonly direction = v3()
  private readonly push = v3()
  private resolvePush = false
  private readonly strike = v3()
  private readonly normal = v3()
  private readonly offset = v3()
  private readonly scatter = v3()
  private readonly spin = v3()
  private readonly size = v3()
  private readonly shard = v3()
  private readonly spare = Array.from({ length: 12 }, () => new Patch())
  private readonly impacts: Patch[] = []
  private readonly fragment = {
    material: 'concrete' as DebrisSpawn['material'],
    size: this.size,
    position: this.shard,
    rotation: quat(),
    velocity: this.scatter,
    spin: this.spin,
    mass: 0,
    fracture: undefined as number | undefined,
    skin: undefined as Batch | undefined,
    cause: { id: 0, instigator: 0 },
  }
  private touching = new Set<number>()
  private previous = new Set<number>()
  private activeBody!: Compound
  private contactCount = 0
  private crushImpulse = 0
  private wakes = 0
  private fxTick = -1
  private puffs = 0
  private lastGlass = -Infinity
  private lastCrash = -Infinity
  private weighing = false

  constructor(
    private readonly world: World,
    readonly buildings: readonly BuildingSpec[],
  ) {
    this.sites = buildings.map((spec) => new Site(spec))
    this.bodies = this.sites.map((site) => site.root)
    // Same dense material addresses as Conduction, also in the viewer.
    // Zero is reserved for sources not attached to a burning room.
    let firstRoom = 1
    for (const body of this.bodies) {
      this.assign(body, this.slot.size)
      this.roots.set(body.id, body)
      const { grid } = body
      grid.firstRoom = firstRoom
      firstRoom += grid.cells.length
      roofEquipment(grid.spec, (ix, iz, unit) => {
        const i = grid.cells.length - grid.stride + iz * grid.spec.baysX + ix
        const mount = new Mount(grid.cells[i], unit)
        const group = this.mounts.get(grid)
        if (group) group.push(mount)
        else this.mounts.set(grid, [mount])
      })
      this.index(body)
    }
  }

  private assign(body: Compound, slot: number): void {
    this.slot.set(body, slot)
    if (slot && this.bodies[slot - 1].id > body.id) this.ordered = false
  }

  // Refresh at pose changes and transfers of ownership. A stationary
  // compound never leaves and rejoins the same bins on every tick.
  private index(b: Compound): void {
    const x0 = Math.floor(b.left / SECTOR),
      z0 = Math.floor(b.front / SECTOR)
    const x1 = Math.floor(b.right / SECTOR),
      z1 = Math.floor(b.back / SECTOR)
    if (b.mass && b.binX === x0 && b.binZ === z0 && b.lastX === x1 && b.lastZ === z1) return
    const slot = this.slot.get(b)!
    for (let z = b.binZ; z <= b.lastZ; z++) {
      for (let x = b.binX; x <= b.lastX; x++) {
        const column = this.sectors.get(sector(x, z))!
        column.revision = -1
        column.slots[slot >>> 5] &= ~(1 << slot)
        const list = column.bodies
        for (let i = list.indexOf(b); i + 1 < list.length; i++) list[i] = list[i + 1]
        list.pop()
      }
    }
    b.binX = x0
    b.binZ = z0
    b.lastX = x1
    b.lastZ = b.mass ? z1 : z0 - 1
    for (let z = z0; z <= b.lastZ; z++) {
      for (let x = x0; x <= x1; x++) {
        const key = sector(x, z)
        let column = this.sectors.get(key)
        if (!column) {
          column = new Column(x * SECTOR, z * SECTOR)
          this.sectors.set(key, column)
          if (key === this.columnKey) this.cachedColumn = column
        }
        column.revision = -1
        column.slots = include(column.slots, slot)
        const list = column.bodies
        let i = list.length
        while (i && list[i - 1].id > b.id) {
          list[i] = list[i - 1]
          i--
        }
        list[i] = b
      }
    }
  }

  // Footing and clearance probes often share a sector, not a surface.
  // Index edits lists in place; only a previously absent bin needs rebinding.
  private column(key: number): Column {
    if (key !== this.columnKey) {
      this.columnKey = key
      this.cachedColumn = this.sectors.get(key) ?? empty
    }
    return this.cachedColumn
  }

  // Borrowed until the next range query. Only the multi-sector scratch
  // list needs sorting; callers can first reject non-contacting pairs.
  private range(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    pad = 0,
    bottom?: number,
    top = Infinity,
    ray?: Ray,
  ): Compound[] {
    const left = Math.min(ax, bx) - pad,
      right = Math.max(ax, bx) + pad,
      front = Math.min(az, bz) - pad,
      back = Math.max(az, bz) + pad
    const x0 = Math.floor(left / SECTOR),
      z0 = Math.floor(front / SECTOR)
    const x1 = Math.floor(right / SECTOR),
      z1 = Math.floor(back / SECTOR)
    if (x0 === x1 && z0 === z1) return this.column(sector(x0, z0)).bodies
    // An oblique sight line crosses a strip of sectors, not its entire
    // enclosing rectangle. Clip each row in X, conservatively including
    // both sides of a corner. Short probes and area loads stay rectangular.
    const narrow = ray && x1 - x0 > 1 && z1 - z0 > 1
    const cost = narrow ? x1 - x0 + z1 - z0 + 1 : (x1 - x0 + 1) * (z1 - z0 + 1)
    if (cost >= this.bodies.length) return this.bodies
    const slope = narrow ? ray.direction.x / ray.direction.z : 0
    const hits = this.matches,
      stamp = ++this.epoch
    hits.length = 0
    for (let z = z0; z <= z1; z++) {
      let first = x0,
        last = x1
      if (narrow) {
        const a = ray.origin.x + (z * SECTOR - ray.origin.z) * slope
        const b = a + SECTOR * slope
        first = Math.max(first, Math.floor((Math.min(a, b) - 1e-7) / SECTOR))
        last = Math.min(last, Math.floor((Math.max(a, b) + 1e-7) / SECTOR))
      }
      for (let x = first; x <= last; x++) {
        const bucket = this.sectors.get(sector(x, z))
        if (!bucket) continue
        for (const b of bucket.bodies) {
          if (b.query === stamp) continue
          b.query = stamp
          // Don't sort a whole collapse column for a ray crossing one
          // sector seam. Body-pair and damage queries retain their own pads.
          if (bottom !== undefined && !overlaps(b, left, right, bottom, top, front, back)) continue
          hits.push(b)
        }
      }
    }
    return hits
  }

  // Borrow the previous solve's moving sections for the next camera tick.
  get falling(): readonly Compound[] {
    return this.moving
  }

  get contacts(): number {
    return this.contactCount
  }
  get awake(): number {
    return this.wakes
  }

  detachedFraction(id: number): number {
    const root = this.roots.get(id)
    if (!root) return 0
    if (!root.topology) return 1 - root.decks / root.grid.cells.length
    let anchored = 0
    for (const c of root.members) if (c.slab && c.owner === id) anchored++
    return 1 - anchored / root.grid.cells.length
  }

  supportHeight(x: number, z: number, ceiling: number): number {
    return this.height(x, z, ceiling, false)
  }

  bearingHeight(x: number, z: number, ceiling: number, out?: { bearingId: number }): number {
    return this.height(x, z, ceiling, true, out)
  }

  private height(
    x: number,
    z: number,
    ceiling: number,
    bearing: boolean,
    out?: { bearingId: number },
  ): number {
    let highest = -Infinity
    let owner = 0
    const column = this.column(sector(Math.floor(x / SECTOR), Math.floor(z / SECTOR)))
    const list = column.bodies
    const selected =
      list.length >= DENSE ? column.select(x, x, z, z, -Infinity, ceiling) : undefined
    const n = selected ? selected[0] : list.length
    for (let i = 0; i < n; i++) {
      const body = list[selected ? selected[i + 1] : i]
      if (bearing && !body.fixed && !body.asleep) continue
      if (
        body.top <= highest ||
        body.bottom > ceiling ||
        x < body.left ||
        x > body.right ||
        z < body.front ||
        z > body.back
      )
        continue
      const y = body.supportHeight(x, z, ceiling)
      if (y > highest) {
        highest = y
        owner = body.id
      }
    }
    if (out) out.bearingId = owner
    return highest
  }

  // Follow a specific deck centre across ownership changes. A destroyed
  // deck has no point; a different floor can never take its place.
  deckPoint(building: number, part: number, out: V3): boolean {
    const root = this.roots.get(building)
    if (!root) return false
    const c = root.grid.cells[part]
    if (!c?.slab) return false
    const body = c.owner === building ? root : this.detached.get(c.owner)
    if (!body) return false
    body.world(set(out, c.x, c.y, c.z), out)
    return true
  }

  trace(ray: Ray, nearest: RayHit): void {
    const { origin: o, direction: d } = ray
    const end = Math.min(ray.range, nearest.distance)
    if (!Number.isFinite(end)) {
      for (const body of this.bodies) body.trace(ray, nearest)
      return
    }
    const x = o.x + d.x * end,
      y = o.y + d.y * end,
      z = o.z + d.z * end
    const left = Math.min(o.x, x),
      right = Math.max(o.x, x),
      bottom = Math.min(o.y, y),
      top = Math.max(o.y, y),
      front = Math.min(o.z, z),
      back = Math.max(o.z, z)
    const targets = this.range(left, front, right, back, 0, bottom, top, ray)
    if (targets === this.matches) {
      // recordHit resolves exact ties by ID. Only damage and contact
      // dispatch need a sorted application order.
      for (const body of targets) body.trace(ray, nearest)
    } else {
      const selected =
        targets.length >= DENSE && targets === this.cachedColumn.bodies
          ? this.cachedColumn.select(left, right, front, back, bottom, top)
          : undefined
      const n = selected ? selected[0] : targets.length
      for (let i = 0; i < n; i++) {
        const body = targets[selected ? selected[i + 1] : i]
        if (overlaps(body, left, right, bottom, top, front, back)) body.trace(ray, nearest)
      }
    }
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    for (const body of this.bodies) {
      if (body.mass && distanceSq(body.position, center) <= (body.radius + radius) ** 2) visit(body)
    }
  }

  draw(frame: DrawFrame): void {
    // Consume any inherited local pages before rewriting the standing
    // source. Geometry ownership and physics never depend on a draw.
    for (let i = this.sites.length; i < this.bodies.length; i++) {
      const body = this.bodies[i]
      if (body.dirty) this.baker.bake(body)
      this.baker.draw(frame.dynamic, body)
      for (const c of body.shoes) {
        if (c.shortening) this.drawFold(frame.dynamic, body, c)
        if (c.toe) this.steel.drawHeel(frame.dynamic, body, this.roots.get(body.grid.spec.id)!, c)
      }
    }
    this.steel.drawEdges(frame.dynamic, this.detached)
    if (this.dropping.size) {
      for (const ceiling of this.dropping) {
        this.liners.clear()
        for (const leaf of ceiling.leaves) if (!leaf.stopped) leaf.draw(this.liners)
        frame.dynamic.appendTransformed(this.liners, ceiling.root.origin, ceiling.root.rotation)
      }
    }
    for (const site of this.sites) {
      const { root, standing } = site
      if (frame.retained[site.slot] !== standing) {
        site.slot = frame.retained.indexOf(standing)
        if (site.slot < 0) site.slot = frame.retained.push(standing) - 1
      }
      if (root.dirty) this.baker.bake(root, site)
    }
  }

  private drawFold(out: Batch, body: Compound, c: Bay): void {
    const frame = body.courses?.[c.floor] ?? body
    if (c.bow) {
      const cover = this.cover ??= new KneeCover()
      for (let sign = -1; sign <= 1; sign += 2) {
        const box = body.foldBox(c, sign)
        const p = frame.world(box.center, this.sample)
        cover.model.clear()
        cover.fit(cover.model, body.grid.spec, c, box, sign)
        out.appendTransformed(cover.model, p, quatMul(frame.rotation, box.rotation, this.foldRotation))
      }
      return
    }
    const height = c.legHeight - (c.slab ? DECK : 0)
    const lower = c.y - c.legHeight + c.shortening
    const upper = lower + height - c.shortening
    // Keep the two halves at their original lengths as the joint closes.
    const bow = 0.5 * Math.sqrt(c.shortening * (2 * height - c.shortening))
    const downhill = rotate(frame.inverse, down, this.direction)
    const slope = Math.hypot(downhill.x, downhill.z)
    const dx = slope ? downhill.x / slope : Math.sign(c.x) || 1
    const dz = slope ? downhill.z / slope : 0
    const a = frame.world(set(this.sample, c.x, lower, c.z), this.point)
    const b = frame.world(set(this.sample, c.x, upper, c.z), this.center)
    const knee = frame.world(
      set(this.sample, c.x + bow * dx, (lower + upper) / 2, c.z + bow * dz),
      this.contact,
    )
    out.beamBetween(a, knee, c.width, 0xb4a28b, Material.Concrete, Shape.Box)
    out.beamBetween(knee, b, c.width, 0xd3c5ad, Material.Concrete, Shape.Box)
    // First yield bends the shaft inside its cover. Do not expose a
    // full rubble collar and loose steel on a millimetre of compression.
    if (!c.parted && c.shortening < DECK / 4) return
    // Confinement opens on the convex face. Run each bar back into both
    // folded shafts, not down the centre of an unbent, world-aligned post.
    const spread = 0.5 * c.width - 0.08
    const lap = bow * 0.59 + spread
    const radius = bow + c.width * (0.61 + 0.21 * (c.shortening / height))
    const mid = 0.5 * (lower + upper)
    const dy = 0.205 * (upper - lower)
    for (let hand = -1; hand <= 1; hand += 2) {
      const x = c.x + hand * dz * spread,
        z = c.z - hand * dx * spread
      const corner = frame.world(
        set(this.sample, x + dx * radius, mid, z + dz * radius),
        hand < 0 ? this.localA : this.localB,
      )
      frame.world(set(this.sample, x + dx * lap, mid - dy, z + dz * lap), a)
      frame.world(set(this.sample, x + dx * lap, mid + dy, z + dz * lap), b)
      out.beamBetween(a, corner, 0.048, 0x713f2d, Material.Metal, Shape.Box)
      out.beamBetween(corner, b, 0.048, 0x864a32, Material.Metal, Shape.Box)
    }
    out.beamBetween(this.localA, this.localB, 0.036, 0x956244, Material.Metal, Shape.Box)
    out.shape(
      Shape.Rock, knee.x, knee.y, knee.z,
      c.width * 1.14, c.width * 0.92, c.width * 1.14,
      0x927d67, Material.Ruin, frame.rotation,
    )
  }

  // Sample the member's surface, not the address of the room. Alternating
  // projection puts a swept segment onto a thin panel even at an oblique hit.
  private weight(
    body: Pick<Compound, 'world'>,
    e: DamageEvent,
    x: number,
    y: number,
    z: number,
    dx: number,
    dy: number,
    dz: number,
    box?: FoldBox,
  ): number {
    // All straight members in a course share a single local axis.
    let a = this.localA,
      d = this.path,
      span = this.pathLengthSq
    if (box) {
      a = rotate(box.inverse, sub(a, box.center, box.ray.origin), box.ray.origin)
      if (e.to) {
        const end = box.ray.direction
        d = sub(rotate(box.inverse, sub(this.localB, box.center, end), end), a, end)
        span = dot(d, d)
      }
    }
    const p = this.sample
    // The swept box of an axial cutter is itself a box. Use the exact
    // distance to it when neither cover nor an impulse needs a witness.
    if (this.axial && !box) {
      const m = this.midpoint,
        h = this.extent
      const sx = Math.max(0, Math.abs(m.x - x) - h.x - dx)
      const sy = Math.max(0, Math.abs(m.y - y) - h.y - dy)
      const sz = Math.max(0, Math.abs(m.z - z) - h.z - dz)
      return this.falloff(e, sx * sx + sy * sy + sz * sz)
    }
    if (!span) {
      p.x = clamp(a.x, x - dx, x + dx)
      p.y = clamp(a.y, y - dy, y + dy)
      p.z = clamp(a.z, z - dz, z + dz)
      // Point pressure is common in contact cascades. A clear miss
      // cannot need cover, a world-space witness or a push direction.
      if (distanceSq(a, p) > this.reachSq) return 0
    } else {
      set(p, x, y, z)
      for (let i = 0; i < 2; i++) {
        const t = clamp((d.x * (p.x - a.x) + d.y * (p.y - a.y) + d.z * (p.z - a.z)) / span, 0, 1)
        p.x = clamp(a.x + d.x * t, x - dx, x + dx)
        p.y = clamp(a.y + d.y * t, y - dy, y + dy)
        p.z = clamp(a.z + d.z * t, z - dz, z + dz)
      }
      // A constant-width sweep has the same distance in the material
      // frame. Skip the world transform when no witness is needed.
      if (this.localWeight && !box) return this.falloff(e, segmentDistanceSq(a, this.localB, p))
    }
    if (box) add(rotate(box.rotation, p, p), box.center, p)
    body.world(p, this.point)
    if (!this.resolvePush) return damageWeight(e, this.point)
    const w = damageWeight(e, this.point, 0, this.direction)
    if (dot(this.direction, this.direction) > dot(this.push, this.push)) {
      copy(this.direction, this.push)
      copy(this.point, this.strike)
    }
    return w
  }

  private falloff(e: DamageEvent, sq: number): number {
    if (sq > e.radius * e.radius) return 0
    if (!sq || e.falloff === 'flat') return 1
    const w = 1 - Math.sqrt(sq) / e.radius
    return e.falloff === 'quadratic' ? w * w : w
  }

  // Treat the paid arrest like a compound contact. Only a ground skirt
  // spreads into surrounding rooted faces, never a direct shaft strike.
  private bearingPatch(e: DamageEvent, work: number): Patch {
    const hit = this.spare.pop() ?? new Patch()
    hit.energy = work
    hit.target = e.bearingId!
    hit.edgeImpulse = e.impulse
    hit.edgeWork = 0
    hit.closing = e.impulse ? (2 * work) / e.impulse : 0
    copy(e.from, hit.point)
    const speed = e.direction && length(e.direction)
    if (e.direction && speed) scale(e.direction, -1 / speed, hit.normal)
    else set(hit.normal, 0, 1, 0)
    this.transfers.set(e.id, hit)
    return hit
  }

  private driveBearing(body: Compound, hit: Patch): void {
    // First price free flight, including a possible release of the toe.
    // A still-pinned member also has to fit its projected roll budget.
    const direction = scale(hit.normal, -1, this.direction)
    const m = contactMass(body, hit.point, hit.normal)
    const v = Math.max(0, dot(body.velocityAt(hit.point, this.speed), direction))
    const j = Math.min(
      hit.edgeImpulse,
      (2 * hit.energy) / (v + Math.sqrt(v * v + (2 * hit.energy) / m)),
    )
    if (j < body.rollLimit) return body.driveSeat(hit.point, direction, j, hit)
    body.impulse(hit.point, scale(direction, j, this.offset))
    hit.energy = Math.max(0, hit.energy - j * (v + j / (2 * m)))
    hit.edgeImpulse -= j
  }

  private radial(hit: Patch, body: Compound): void {
    const dx = hit.point.x - body.position.x,
      dz = hit.point.z - body.position.z
    const r = Math.hypot(dx, dz)
    if (r) set(hit.normal, dx / r, 0, dz / r)
    else set(hit.normal, 0, 1, 0)
  }

  // Rail receives the material impulse synchronously, never again from
  // the pressure skirt of a nearby vehicle, wall or terrain contact.
  isImpact(id: number): boolean {
    return this.transfers.has(id)
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    const e = event,
      r = Math.max(e.radius, e.endRadius),
      b = e.to ?? e.from
    // The outgoing pressure pulse still reaches vehicles, terrain and rooted
    // neighbours. Loose pieces exchange work only with the contacted body,
    // not every new sibling that occupied the source's old footprint.
    if (e.bearingWork === 0) return
    const patch =
      e.bearingWork !== undefined ? this.bearingPatch(e, e.bearingWork) : this.transfers.get(e.id)
    const struck = patch?.target
    if (patch) this.claimCount = this.area = this.aperture = 0
    const left = Math.min(e.from.x, b.x) - r,
      right = Math.max(e.from.x, b.x) + r,
      bottom = Math.min(e.from.y, b.y) - r,
      top = Math.max(e.from.y, b.y) + r,
      front = Math.min(e.from.z, b.z) - r,
      back = Math.max(e.from.z, b.z) + r
    // Fixed roof plant stands above the last diaphragm. Admit just that
    // overheight to a direct impulse, never to the structural wound pass.
    const pulse = !patch && e.impulse && this.mounts.size
    const targets = this.range(left, front, right, back, 0, pulse ? bottom - PLANT_RISE : bottom, top)
    if (targets === this.matches && targets.length > 1) targets.sort(byId)
    for (const body of targets) {
      if (body.id === e.source || !body.mass) continue
      if (pulse && body.fixed && top >= body.top && bottom <= body.top + PLANT_RISE)
        this.loadPlant(body, e)
      if (
        (struck !== undefined && body.id !== struck && (!body.fixed || (e.bearingId ?? -1) >= 0)) ||
        body.top < bottom ||
        (targets !== this.matches && !overlaps(body, left, right, bottom, top, front, back)) ||
        segmentDistanceSq(e.from, b, body.position) > (body.radius + r) ** 2
      )
        continue
      // Anchored concrete absorbs the field without a rigid-body kick.
      // Suction still needs the pressure direction at each fixing.
      this.resolvePush = !!e.impulse && (!body.fixed || (e.kind === 'implosion' && e.impulse < 0))
      if (!patch && !e.amount && !this.resolvePush && e.kind !== 'thermal') continue
      if (this.resolvePush) set(this.push, 0, 0, 0)
      const firstThrust = this.thrustCount
      if (body.courses) {
        for (const row of body.courses)
          if (row && row.min.x !== Infinity) this.woundRange(body, e, patch, r, row.floor)
      } else this.woundRange(body, e, patch, r)
      if (!body.fixed && this.thrustCount !== firstThrust) {
        // The plate field replaces the old single peak kick. Do not
        // also hit the same carrier at the strongest facade witness.
        this.driveFront(body, firstThrust)
        this.thrustCount = firstThrust
      } else if (!body.fixed && this.resolvePush && dot(this.push, this.push)) {
        if (patch && e.bearingId === body.id && e.direction) this.driveBearing(body, patch)
        else if (!patch) body.impulse(this.strike, this.push)
      }
    }
    if (patch) {
      if (this.area && patch.energy > 0) this.distribute(patch, e)
      this.transfers.delete(e.id)
      patch.cap = patch.joint = undefined
      this.spare.push(patch)
    }
  }

  // A pressure sphere reaches a deck lip before the collar. Integrate
  // across that loaded half-span instead of punching the entire diaphragm
  // at the peak lip pressure. A traversing cutter still scores its line.
  private platePressure(
    frame: Pick<Compound, 'world' | 'inverse'>,
    c: Bay,
    e: DamageEvent,
    peak: number,
  ): number {
    const center = frame.world(set(this.center, c.x, c.y - DECK / 2, c.z), this.center)
    const core = damageWeight(e, center)
    const dose = (peak + core) / 2
    if (!e.impulse || dose * e.amount >= c.slab) return dose
    // First moment of a linear pressure profile. A screened collar
    // moves the resultant out to the outer third, not the slab centre.
    const t = (peak + 2 * core) / (3 * (peak + core))
    const at = madd(this.point, sub(center, this.point, this.offset), t, this.point)
    const axis = e.direction ?? sub(at, e.from, this.offset)
    const norm = length(axis)
    if (!norm) return dose
    const local = rotate(frame.inverse, axis, this.direction)
    // Authored pressure acts on a five-square-metre face. Edge-on
    // girders intercept only their web; cap at one pulse per bay.
    const span = Math.min(BAY, 2 * e.radius)
    const disk = Math.min(BAY * BAY, Math.PI * e.radius * e.radius)
    const projected = disk * Math.abs(local.y) + span * DECK * (Math.abs(local.x) + Math.abs(local.z))
    const j = e.impulse * dose * Math.min(1, projected / (5 * norm))
    const entry = (this.thrusts[this.thrustCount++] ??= new Thrust())
    entry.bay = c
    copy(at, entry.point)
    scale(axis, Math.min(j, 11 * c.deckMass) / norm, entry.impulse)
    return dose
  }

  private driveFront(body: Compound, start: number): void {
    for (let i = start; i < this.thrustCount; i++) {
      const { bay, point, impulse } = this.thrusts[i]
      if (bay.owner === body.id && bay.slab) body.impulse(point, impulse)
    }
  }

  private woundRange(
    body: Compound,
    e: DamageEvent,
    patch: Patch | undefined,
    r: number,
    floor?: number,
  ): void {
    const g = body.grid,
      spec = g.spec
    const frame = floor === undefined ? body : body.courses![floor]
    const a = frame.local(e.from, this.localA)
    const end = e.to ? frame.local(e.to, this.localB) : a
    const bridge = spec.style === 'bridge'
    const y0 = bridge
      ? 0
      : Math.max(floor ?? 0, Math.floor((Math.min(a.y, end.y) - r - 1e-7) / STOREY))
    const y1 = bridge
      ? 0
      : Math.min(floor ?? spec.floors - 1, Math.floor((Math.max(a.y, end.y) + r) / STOREY))
    if (y1 < y0) return
    const x0 = Math.max(0, Math.floor((Math.min(a.x, end.x) + g.halfX - r) / BAY))
    const x1 = Math.min(spec.baysX - 1, Math.floor((Math.max(a.x, end.x) + g.halfX + r) / BAY))
    const z0 = Math.max(0, Math.floor((Math.min(a.z, end.z) + g.halfZ - r) / BAY))
    const z1 = Math.min(spec.baysZ - 1, Math.floor((Math.max(a.z, end.z) + g.halfZ + r) / BAY))
    if (x1 < x0 || z1 < z0) return
    const d = sub(end, a, this.path)
    this.pathLengthSq = dot(d, d)
    const reach = r + 1e-7
    this.reachSq = reach * reach
    // The segment AABB can span an entire tower for a diagonal cut.
    // In each projection, the swept line's normal separates the distant
    // bays from the capsule. Use the larger cap for a tapered field.
    const ax = Math.abs(d.x),
      ay = Math.abs(d.y),
      az = Math.abs(d.z)
    const pressure = !bridge && !patch && !e.to && e.kind === 'blast'
    this.localWeight =
      !this.resolvePush && !e.exposure && e.endRadius === e.radius && !(pressure && e.impulse)
    this.axial = this.localWeight && +(ax > 0) + +(ay > 0) + +(az > 0) <= 1
    if (this.axial) {
      madd(a, d, 0.5, this.midpoint)
      set(this.extent, ax / 2, ay / 2, az / 2)
    }
    const diagonal = !bridge && +(ax > BAY) + +(ay > STOREY) + +(az > BAY) > 1
    const xz = diagonal ? HALF * (ax + az) + reach * Math.sqrt(ax * ax + az * az) : 0
    const xy = diagonal ? HALF * ay + (STOREY / 2) * ax + reach * Math.sqrt(ax * ax + ay * ay) : 0
    const zy = diagonal ? HALF * ay + (STOREY / 2) * az + reach * Math.sqrt(az * az + ay * ay) : 0
    if (patch) {
      if (e.bearingId === -1) this.radial(patch, body)
      rotate(frame.inverse, patch.normal, this.incidence)
    }
    // Diffuse room heat attacks exposed panels faster than the concrete.
    // A directed jet or laser still cuts locally.
    const amount = e.amount * (e.kind === 'roar' ? 0.06 : e.kind === 'thermal' ? 0.35 : 1)
    const structural = e.kind === 'thermal' && !e.direction ? amount * 0.6 : amount
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        let index = y * g.stride + z * spec.baysX + x0
        for (let x = x0; x <= x1; x++, index++) {
          const c = g.cells[index]
          if (c.owner !== body.id) continue
          if (diagonal && !c.bow) {
            const tx = c.x - a.x,
              ty = c.y - STOREY / 2 - a.y,
              tz = c.z - a.z
            if (
              Math.abs(tx * d.z - tz * d.x) > xz ||
              Math.abs(tx * d.y - ty * d.x) > xy ||
              Math.abs(tz * d.y - ty * d.z) > zy
            )
              continue
          }
          const width = c.width / 2
          const half = (c.legHeight - (bridge ? DECK : 0) - c.shortening) / 2
          let pier = 0
          if (c.column) {
            if (c.bow) {
              for (let sign = -1; sign <= 1; sign += 2) {
                const box = body.foldBox(c, sign)
                pier = Math.max(pier, this.weight(frame, e, 0, 0, 0, width, box.half, width, box))
              }
            } else {
              const mid = c.y - (bridge ? DECK : 0) - half
              pier = this.weight(frame, e, c.x, mid, c.z, width, half, width)
            }
            if (bridge && !c.shortening && pier < 1)
              pier = Math.max(
                pier,
                this.weight(body, e, c.x, c.y - c.legHeight - 0.04, c.z, 1.17, 0.42, 1.17),
                this.weight(body, e, c.x, c.y - 1.14, c.z, 0.8, 0.22, 2.4),
              )
          }
          let deck = c.slab && this.weight(frame, e, c.x, c.y - DECK / 2, c.z, HALF, DECK / 2, HALF)
          if (bridge && c.slab && deck < 1) deck = this.girder(body, c, e, deck)
          // At twice the punch limit even a fully screened collar fails.
          if (pressure && deck && deck * amount < 2 * c.slab)
            deck = this.platePressure(frame, c, e, deck)
          // A later cut can reach the rear seat through an open room.
          // Sample the channel itself: a hit on the neighbour's side of
          // the chase, or a beam passing below it, cannot drop this end.
          if (!patch && body.fixed && c.flags & INTERIOR && amount >= 4) {
            const ceiling = this.baker.ceilings.get(c)
            if (ceiling) {
              const { face: f, leaves } = ceiling
              for (let j = leaves.length - 1; j >= 0; j--) {
                const u = Math.sign(leaves[j].u) * 1.17
                const x = c.x + f.nz * u + f.nx * LINING.back
                const z = c.z - f.nx * u + f.nz * LINING.back
                const w = this.weight(body, e, x, c.y - DECK - 0.045, z,
                  f.nx ? 0.06 : 0.7, 0.065, f.nx ? 0.7 : 0.06)
                if (w * amount >= 4) this.dropLining(ceiling, j, e)
              }
            }
          }
          if (patch) this.bearingClaim(body, c, e, patch, pier, deck, width, half)
          else if (pier || deck) this.wound(body, c, e, pier, deck, structural)
          // A plate carries its infill away; never sample or shed it twice.
          const walls = c.walls
          if (walls) this.facade(body, c, e, patch, pier, amount, walls)
        }
      }
    }
  }

  // Give the first substantial blow into a different building its own
  // short jet, even when the street has spent the normal shard budget.
  private spray(body: Compound, hit: Patch): void {
    const { grid } = body
    const { tick, effects, terrain } = this.world
    const { point, normal, energy } = hit
    if (
      hit.closing < 6 ||
      energy < 1000 ||
      tick - (this.lastSpray.get(grid) ?? -Infinity) < 15 ||
      point.y <= terrain.height(point.x, point.z) + 1.4 * BAY
    )
      return
    this.lastSpray.set(grid, tick)
    const d = this.direction
    if (Math.abs(normal.y) < 0.7) set(d, normal.x, 0, normal.z)
    else {
      // Roof contact: escape through the nearest return in the struck
      // building's frame. The jet still starts at the actual contact.
      const { x, z } = this.localA
      if (grid.halfX - Math.abs(x) < grid.halfZ - Math.abs(z)) set(d, Math.sign(x) || 1, 0, 0)
      else set(d, 0, 0, Math.sign(z) || 1)
      rotate(body.rotation, d, d)
    }
    const strength = Math.min(2.6, 1 + Math.sqrt(energy / 6250))
    scale(d, (10 + (strength - 1.4) * 6.5) / length(d), d)
    effects.burst('dust', point, strength, d)
    effects.burst('chips', point, strength, d)
  }

  private claim(body: Compound, bay: Bay, part: number, weight: number, area: number): void {
    if (!weight || !area) return
    const claim = (this.claims[this.claimCount++] ??= new Claim())
    claim.body = body
    claim.bay = bay
    claim.part = part
    claim.area = area * weight * weight
    this.area += claim.area
    this.aperture = Math.max(this.aperture, area)
  }

  // Opposing shear faces at a re-entrant corner rack the neighbouring
  // column in double curvature. Its head and its foot share one reaction;
  // spend work and impulse here before driving the torn tongue away.
  private prise(body: Compound, seed: Bay, hit: Patch, e: DamageEvent, closing: number): void {
    const { leaf, wedge } = this
    const c = wedge.shoulder(leaf, seed)
    if (!c) return
    const lower = c.below
    const share = wedge.grip(leaf, c)
    const budget = share * Math.min(hit.edgeWork, 0.5 * closing * hit.edgeImpulse)
    const head = wedge.postShear(c)
    if (budget < head) return
    const foot = lower ? wedge.prise(c, lower, leaf, budget - head) : 0
    hit.edgeWork -= head + foot
    hit.edgeImpulse -= (2 * (head + foot)) / closing
    this.bellows.fracture(body, c, head)
    this.breakMember(body, c, false, true, e, hit.normal, hit.closing)
    if (!foot || !lower) return
    for (let i = lower.sides.length - 1; i >= 0; i--) {
      const n = lower.sides[i]
      if (n.owner === body.id && n.slab && n.above && leaf.includes(n.above))
        body.grid.severTie(lower, n)
    }
    this.bellows.fracture(body, lower, foot)
    this.breakMember(body, lower, false, true, e, hit.normal, hit.closing)
  }

  // A broad edge can shear a connected tongue of floor through its posts.
  // Otherwise the projected work on a facing disappears when its owning
  // slab is punched first. Pool only the claims on this tongue.
  private shear(hit: Patch, e: DamageEvent, flux: number): void {
    const lateral = 1 - hit.normal.y * hit.normal.y
    if (lateral <= 0.5 || hit.closing <= STOREY_SPEED) return
    let peak: Claim | undefined
    for (let i = 0; i < this.claimCount; i++) {
      const a = this.claims[i]
      if (a.bay.slab && (!peak || a.area > peak.area)) peak = a
    }
    if (!peak) return
    const { body, bay: seed } = peak
    if (!body.fixed || body.grid.spec.style === 'bridge') return

    // Follow the incident line and live transverse ties. Stop entraining
    // mass once the full impulse could no longer drive this much floor at
    // the speed of a one-storey drop.
    const n = rotate(body.inverse, hit.normal, this.incidence)
    const p = body.local(hit.point, this.localA)
    const leaf = this.leaf
    leaf.length = 0
    leaf.push(seed)
    const limit = (hit.edgeImpulse * Math.sqrt(lateral)) / STOREY_SPEED
    let mass = seed.mass
    while (leaf.length < LEAF_SIZE && mass + PLATE_MASS <= limit) {
      let next: Bay | undefined
      let best = Infinity
      for (const c of leaf) {
        for (const b of c.sides) {
          if (!b.slab || b.owner !== body.id || leaf.includes(b) || mass + b.mass > limit) continue
          const x = b.x - p.x,
            z = b.z - p.z
          const run = -x * n.x - z * n.z
          const cross = x * n.z - z * n.x
          if (run < -HALF || Math.abs(cross) > HALF + e.radius + run * 0.5) continue
          const distance = x * x + z * z + cross * cross
          if (distance < best) {
            best = distance
            next = b
          }
        }
      }
      if (!next) break
      leaf.push(next)
      mass += next.mass
    }
    if (leaf.length < 2) return
    let area = 0
    for (let i = 0; i < this.claimCount; i++) {
      const a = this.claims[i]
      if (leaf.includes(a.bay)) area += a.area
    }
    const impulse = hit.edgeImpulse * (area / Math.max(this.area, this.aperture))
    // Price the actual boundary, not every tie in the sheet. The posts
    // also have to shear through their concrete and the facing tear off.
    let cost = this.wedge.peelWork(leaf, seed)
    for (const c of leaf) if (c.column) cost += c.crushForce * DECK
    for (let mask = seed.walls; mask; mask &= mask - 1)
      cost += seed.wallMass(mask & -mask) * 4.8 * GRAVITY * DECK
    const work = area * flux - cost
    if (work <= 0 || impulse * impulse * lateral < 2 * mass * mass * GRAVITY * DECK) return

    // Cap each post at its share of the common velocity. The connected
    // remainder receives the residual at the strike, not its centre. Its
    // change of owner retires all pooled claims in distribute().
    body.credit(e)
    const spare = hit.edgeImpulse - impulse
    const closing = hit.closing
    hit.edgeImpulse = impulse
    hit.edgeWork = work
    hit.closing = Math.min(closing, impulse / mass)
    this.prise(body, seed, hit, e, closing)
    if (seed.walls) this.peel(body, seed, seed.walls, e, hit)
    for (const c of leaf) {
      if (!c.column) continue
      this.bellows.fracture(body, c, c.crushForce * DECK)
      this.breakMember(body, c, false, true, e, hit.normal, hit.closing, hit)
    }
    const sheet = this.takeLeaf(body)
    hit.energy = hit.edgeWork
    hit.edgeWork = 0
    hit.closing = closing
    if (hit.energy > 0) this.driveBearing(sheet, hit)
    hit.edgeImpulse += spare
    this.index(sheet)
    this.release(sheet)
  }

  // Energy flux through projected member area, quadratic in the local
  // pressure amplitude. All owners share the same denominator. A failed
  // fixing can redirect only its own unspent share into the loose piece.
  private distribute(hit: Patch, e: DamageEvent): void {
    // A lone grazing witness must not collect the work that escaped
    // through a hole. Keep at least one whole projected face in the divisor.
    if (!this.claimCount) return
    const flux = (hit.energy * (1 - (e.groundCoupling ?? 0))) / Math.max(this.area, this.aperture)
    if (
      e.bearingId === hit.target &&
      hit.target > 0 &&
      hit.edgeImpulse >= 2 * PLATE_MASS * STOREY_SPEED
    )
      this.shear(hit, e, flux)
    let previous: Compound | undefined
    for (let i = 0; i < this.claimCount; i++) {
      const { body, bay: c, part, area } = this.claims[i]
      if (c.owner !== body.id) continue
      if (previous !== body) {
        previous = body
        body.local(hit.point, this.localA)
        if (e.bearingId === -1) this.radial(hit, body)
      }
      if (body.courses) body.courses[c.floor].local(hit.point, this.localA)
      let work = area * flux
      if (part === SLAB || part === COLUMN) {
        const plate = part === SLAB
        if (body.fixed) {
          body.credit(e)
          if (!body.topology) body.grid.weaken()
        }
        const cost = this.wedge.fracture(body, c, plate, work, hit.point)
        if (work < cost) continue
        hit.edgeWork = work - cost
        if (!plate) this.bellows.fracture(body, c, cost)
        this.breakMember(body, c, plate, !plate, e, undefined, 0, hit)
        if (body.id === hit.target && hit.cap && hit.cap.grid !== body.grid) this.spray(body, hit)
        continue
      }
      const side = part - 4
      const mask = 1 << side
      if (!(c.walls & mask)) continue
      // Pay only for the glazing on this witness. If the anchor also
      // fails, the cracked pane rides the frame on the same impulse.
      const panel = c.index * 4 + side
      if (c.glass & mask) {
        const cost = CLIP_WORK * PANE_MASS * (body.grid.paneStrength(panel) / 3)
        if (work < cost) {
          this.scorePane(body, c, side, (3 * work) / (CLIP_WORK * PANE_MASS), this.localA)
          continue
        }
        work -= cost
      }
      const cost = CLIP_WORK * FRAME_MASS * (body.grid.panels[panel] / 25)
      if (work < cost) {
        hit.edgeWork = 0
        this.shatter(body, c, mask, e)
        body.grid.panels[panel] *= 1 - work / cost
        continue
      }
      hit.edgeWork = work - cost
      this.peel(body, c, mask, e, hit)
    }
  }

  // Sleeping grains already retain their actual supporting stack. Follow
  // only parked links (ordered by sleep); an airborne bank cannot bear on
  // a floor just because it overlaps the lot in plan.
  private readonly weighRubble = (other: BodyView): void => {
    if (!(other instanceof Chunk) || other.grounded || !other.support) return
    let base = other
    while (base.below?.sleeping) base = base.below
    if (base.support !== 'structure') return
    const { x, z } = base.position
    const y = base.floor
    const nearby = this.column(sector(Math.floor(x / SECTOR), Math.floor(z / SECTOR)))
    for (const target of nearby.bodies) {
      if (target.bottom > y + 0.02 || target.top < y - 0.02) continue
      if (
        !target.fixed &&
        (!target.asleep || Math.abs(target.supportHeight(x, z, y + 0.06) - y) > 0.02)
      )
        continue
      if (this.bed.bear(target, x, y, z, other.mass)) return
    }
  }

  private girder(body: Compound, c: Bay, e: DamageEvent, deck: number): number {
    deck = Math.max(deck, this.weight(body, e, c.x, c.y - 0.62, c.z, HALF, 0.34, 0.41))
    for (let sign = -1; sign <= 1; sign += 2) {
      if (c.iz !== (sign < 0 ? 0 : body.grid.spec.baysZ - 1)) continue
      const edge = c.z + sign * (HALF - 0.22)
      deck = Math.max(
        deck,
        this.weight(body, e, c.x, c.y + BARRIER / 2, edge, HALF, BARRIER / 2, 0.22),
        this.weight(body, e, c.x, c.y - 0.62, edge - sign * 0.22, HALF, 0.17, 0.17),
      )
    }
    return deck
  }

  private bearingClaim(
    body: Compound,
    c: Bay,
    e: DamageEvent,
    contact: Patch,
    pier: number,
    deck: number,
    width: number,
    legHalf: number,
  ): void {
    // A closing edge punches the struck slab first. The surrounding
    // frame sees less of this contact than of a blast of the same radius;
    // off-axis posts can yield under redistributed load rather than all
    // being cut through by the same spherical pressure envelope.
    if (contact.target === body.id && body.grid.spec.style !== 'bridge') {
      pier *= (0.28 + 0.72 * pier) * (1 - 0.25 * Math.max(0, contact.normal.y))
      deck *= 0.4 + 0.6 * deck
    }
    const n = this.incidence
    const axial = Math.abs(n.y)
    const side = Math.abs(n.x) + Math.abs(n.z)
    const span = Math.min(BAY, 2 * e.radius)
    const disk = Math.min(BAY * BAY, Math.PI * e.radius * e.radius)
    this.claim(body, c, SLAB, deck, disk * axial + span * DECK * side)
    this.claim(
      body,
      c,
      COLUMN,
      pier,
      2 * width * (2 * width * axial + Math.min(2 * legHalf, span) * side),
    )
  }

  private wound(
    body: Compound,
    c: Bay,
    e: DamageEvent,
    pier: number,
    deck: number,
    amount: number,
  ): void {
    const beam = e.kind === 'beam'
    const legHit = amount * pier * (beam ? 6.4 : 1)
    const plateHit = amount * deck * (beam ? 4.6 * Math.sqrt(deck) : 1)
    if (!legHit && !plateHit) return
    const old = c.flags
    if (body.fixed) {
      body.credit(e)
      if (!body.topology) body.grid.weaken()
    }
    const leg = !!c.column && legHit >= c.column
    const plate = !!c.slab && plateHit >= c.slab
    if (leg || plate) this.breakMember(body, c, plate, leg, e)
    if (c.column) c.column -= legHit
    if (c.slab) c.slab -= plateHit
    if (e.kind === 'thermal') this.baker.deposit(body, c, 4, Math.max(legHit, plateHit) / 6)
    if ((c.column && c.column < 0.55 * c.legStrength) || (c.slab && c.slab < 50)) c.flags |= CRACK
    if ((legHit > 4 || plateHit > 7) && c.slab) {
      if (body.fixed && plateHit > 7 && !(old & INTERIOR)) this.unseatLining(body, c, e)
      c.flags |= INTERIOR
    }
    if (old !== c.flags) body.dirty = true
  }

  // A local pressure maximum can break a light without moving a whole
  // six-metre wall. Sample the loaded half-span from that peak to the
  // middle of the sheet. Bound its work by the intercepted normal impulse
  // on the same 5 m² reference face as the diaphragm. The pulse and its
  // frozen cover are borrowed; retain only modal velocity and attribution.
  private loadInfill(body: Compound, c: Bay, side: number, e: DamageEvent, peak: number): void {
    const skin = c.skin!
    const across = side < 2
    const a = this.localA
    const offset = side & 1 ? skin.offset : -skin.offset
    const x = c.x + (across ? offset : 0), z = c.z + (across ? 0 : offset)
    const normal = across ? a.x - x : a.z - z
    const gap = Math.max(0, Math.abs(normal) - skin.half)
    const disk = Math.min(1, Math.PI * (e.radius * e.radius - gap * gap) / 5)
    if (disk <= 0) return
    const y = c.y - STOREY + CLEAR / 2
    const axis = e.direction
      ? rotate(body.inverse, e.direction, this.offset)
      : set(this.offset, x - a.x, y - a.y, z - a.z)
    const component = across ? axis.x : axis.z
    if (!component) return
    const face = clamp(normal, -skin.half, skin.half)
    const mid = set(this.center, x + (across ? face : 0), y, z + (across ? 0 : face))
    // Project the pressure on the panel normal. A wave sweeping along
    // the row cannot deliver its full broadside work to the last jamb.
    const cosine = component / length(axis)
    const dose = (peak + damageWeight(e, body.world(mid, mid))) * 0.5 * Math.abs(cosine)
    const push = (disk * e.impulse * dose) / FRAME_MASS
    const work = Math.min(push * push / 2, (CLIP_WORK * dose * e.amount) / 25)
    if (!work) return
    const active = this.pulls[side]
    let slip = active.get(c)
    if (!slip) {
      slip = new PullThrough(c, body.grid.spec.id, side)
      active.set(c, slip)
    }
    // Repeated pressure adds at most its own work; an opposing impulse
    // must first arrest the moving sheet.
    const speed = Math.sign(component) * Math.sqrt(2 * work)
    const v = slip.speed
    slip.speed = v * speed > 0 ? Math.sign(speed) * Math.sqrt(v * v + 2 * work) : v + speed
    if (Math.abs(speed) >= Math.abs(v)) {
      slip.id = e.id
      slip.instigator = e.instigator
    }
  }

  private advanceClips(): void {
    for (let side = 0; side < 4; side++) {
      const active = this.pulls[side]
      if (!active.size) continue
      const bit = 1 << side
      // The interlocking lap shares normal load only across a continuous
      // girt. Exchange equal and opposite impulses BEFORE opening any seam;
      // a still-fast neighbour reacts into its own anchors.
      for (const slip of active.values()) {
        const c = slip.bay
        if (!(c.walls & bit)) continue
        let shared = 0
        for (const n of c.sides) {
          if (n.owner !== c.owner || !(n.walls & bit)) continue
          const relative = (active.get(n)?.speed ?? 0) - slip.speed
          shared += clamp(relative / 4, -LAP_SPEED, LAP_SPEED) * c.bond(n)
        }
        slip.shared = shared
      }
      for (const slip of active.values()) {
        const c = slip.bay
        if (!(c.walls & bit)) {
          active.delete(c)
          continue
        }
        const body = this.roots.get(c.owner) ?? this.detached.get(c.owner)!
        const panel = 4 * c.index + side
        const panels = body.grid.panels
        const speed = slip.speed + slip.shared
        const v = Math.abs(speed)
        const dv = Math.min(v, slip.brake)
        const reserve = panels[panel] * (2 * CLIP_WORK / 25)
        const spent = dv * (2 * v - dv)
        // A full payment split over several ticks can leave one Float32
        // ulp of the original reserve; this is not a surviving fastener.
        if (reserve - spent <= 2 * CLIP_WORK * 2 ** -23) {
          panels[panel] = 0
          slip.speed = Math.sign(speed) * Math.sqrt(Math.max(0, v * v - reserve))
          this.shedInfill(body, c, side, slip)
          active.delete(c)
          continue
        }
        panels[panel] = (reserve - spent) * (25 / (2 * CLIP_WORK))
        if (panels[panel] < 12.5 && !(c.flags & CRACK)) {
          c.flags |= CRACK
          body.dirty = true
        }
        if (v === dv) active.delete(c)
        else slip.speed = Math.sign(speed) * (v - dv)
      }
    }
  }
  private facade(
    body: Compound,
    c: Bay,
    e: DamageEvent,
    contact: Patch | undefined,
    pier: number,
    amount: number,
    walls: number,
  ): void {
    const pose = body.courses?.[c.floor] ?? body
    const beam = e.kind === 'beam',
      thermal = e.kind === 'thermal',
      suction = e.kind === 'implosion' && e.impulse < 0
    const skin = c.skin,
      panels = body.grid.panels
    const reach = skin?.offset ?? HALF - 0.67
    const width = skin?.half ?? 0.67
    let fallout = 0,
      gone = 0
    for (let mask = walls; mask; mask &= mask - 1) {
      const bit = mask & -mask
      const side = 31 - Math.clz32(bit)
      const offset = side & 1 ? reach : -reach
      const x = c.x + (side < 2 ? offset : 0),
        z = c.z + (side < 2 ? 0 : offset)
      const dx = side < 2 ? width : HALF
      const dz = side < 2 ? HALF : width
      let w: number
      let height = STOREY
      if (!(c.glass & bit) && (skin ? skin.upper < STOREY : contact && (c.installed & bit || this.airway(body, c, bit)))) {
        // No contact work in an empty light. Keep the lintel and sill;
        // diffuse pressure can still load the domestic curtain frame.
        const sill = skin?.lower ?? 0.8
        const h = (STOREY - (skin?.upper ?? STOREY - 0.72)) / 2
        height = sill + 2 * h
        const lower = this.weight(pose, e, x, c.y - STOREY + sill / 2, z, dx, sill / 2, dz)
        if (suction) copy(this.direction, this.offset)
        const upper = this.weight(pose, e, x, c.y - h, z, dx, h, dz)
        if (suction && lower > upper) copy(this.offset, this.direction)
        w = Math.max(lower, upper)
      } else w = this.weight(pose, e, x, c.y - STOREY / 2, z, dx, STOREY / 2, dz)
      if (!w) continue
      if (contact) {
        const n = this.incidence
        const face = Math.abs(side < 2 ? n.x : n.z)
        const area = Math.min(BAY, 2 * e.radius) * (height * face + DECK * Math.abs(n.y))
        this.claim(body, c, 4 + side, w, area)
        continue
      }
      let impact = w * amount * (beam ? 2.8 : thermal ? 1.24 : 1)
      let glassHit = w * e.amount
      if (suction) {
        // Only outward pressure pulls exposed anchors from the frame.
        const pull = rotate(pose.inverse, this.direction, this.offset)
        const normal = (side < 2 ? pull.x : pull.z) * (side & 1 ? 1 : -1)
        const grain = hash32(c.index ^ Math.imul(body.grid.spec.id, 239) ^ (side << 12))
        const tension = Math.max(0, normal - 3) * (0.8 + (grain & 255) * 0.0018)
        glassHit = Math.max(glassHit, tension * 0.21)
        impact += tension * 0.29
      }
      const panel = c.index * 4 + side
      if (e.kind === 'blast' && !e.to && e.impulse > 0 && body.fixed && body.grid.spec.style === 'hall')
        this.loadInfill(body, c, side, e, w)
      else panels[panel] -= impact
      if (thermal && impact) this.baker.deposit(body, c, side, impact / 3)
      if (panels[panel] <= 0) gone |= bit
      else if (c.glass & bit && glassHit) {
        // Hot projectiles and cutters still punch through immediately.
        // A diffuse fire has no mechanical stroke, even in a large pulse.
        if (thermal && !e.direction && !e.impulse) {
          if (this.temper(body, c, side, e)) fallout |= bit
        } else if (this.scorePane(body, c, side, glassHit, this.axial ? this.midpoint : this.sample))
          fallout |= bit
      }
    }
    // A severed perimeter post pulls the mullion off with it, even
    // where the hot core travelled just inboard of the glazing.
    if (beam && pier && !c.column) gone = walls
    if (gone) this.peel(body, c, gone, e)
    if (fallout) this.shatter(body, c, fallout, e)
  }

  // Sample the actual light, not the broad envelope of the balcony and
  // spandrel. A tapered ceiling layer can heat the head but miss the sill.
  private temper(body: Compound, c: Bay, side: number, e?: DamageEvent): boolean {
    const lights = this.warm[side]
    let heat = lights.get(c)
    const { tick } = this.world
    heat?.cool(tick)
    const pose = body.courses?.[c.floor] ?? body
    const offset = body.paneOffset(c, 1 << side)
    const h = (c.skin ? c.skin.upper - c.skin.lower : 1.88) / 4
    let peak = 0, chill = 0, hot = 0, wet = 0
    for (let i = 0; i < 4; i++) {
      const along = i & 1 ? HALF / 2 : -HALF / 2
      const x = c.x + (side < 2 ? offset : along)
      const z = c.z + (side < 2 ? along : offset)
      const y = c.paneY + (i & 2 ? h : -h)
      // As with plate pressure, average the peak and centre flux. Catch
      // narrow spots between probes without paying a full broad dose for
      // a glancing sphere that barely reaches the sill of the next floor.
      const p = pose.world(set(this.center, x, y, z), this.center)
      let dose = 0
      if (e) {
        const center = damageWeight(e, p)
        const peak = center === 1 ? 1 : this.weight(
          pose, e, x, y, z, side < 2 ? 0.08 : HALF / 2, h, side < 2 ? HALF / 2 : 0.08,
        )
        dose = e.amount * (center + peak) / 2
      }
      if (!dose && !heat?.zones[i]) continue
      if (p.y <= waterLevel(this.world, p.x, p.z)) {
        // A cold water front contracts the skin against the still-hot
        // thickness (Wang et al. 2015). Discard the quenched heat once.
        if (heat) {
          if (heat.zones[i] > chill) {
            chill = heat.zones[i]
            wet = i
          }
          heat.zones[i] = 0
        }
        continue
      }
      if (e && dose) {
        if (!heat) lights.set(c, heat = new PaneHeat(c, tick))
        heat.zones[i] += RISE * dose
        heat.id = e.id
        heat.instigator = e.instigator
      }
      if (heat && heat.zones[i] > peak) {
        peak = heat.zones[i]
        hot = i
      }
    }
    if (!heat) return false
    // Successive fractures relieve a strain increment (Pagni; VTT W41).
    // No further crack at constant load. Reverse tension on quenching is
    // a separate load; one splitting front cannot pay for every wet zone.
    const gradient = Math.max(0, peak - heat.rim)
    const cracks = Math.floor(gradient / EDGE_DELTA)
    const shock = Math.floor(0.85 * chill / EDGE_DELTA)
    const count = Math.max(0, cracks - heat.released) + shock
    heat.released = Math.max(heat.released, cracks)
    if (Math.max(peak, heat.rim) < 0.05) lights.delete(c)
    if (!count) return false
    const i = shock ? wet : hot
    const along = i & 1 ? HALF / 2 : -HALF / 2
    const at = set(
      this.center, c.x + (side < 2 ? offset : along), c.paneY + (i & 2 ? h : -h),
      c.z + (side < 2 ? along : offset),
    )
    return this.scorePane(body, c, side, 3 * FIRST_CRACK * count, at)
  }

  paneDifferential(c: Bay): number {
    let delta = 0
    for (let mask = c.glass; mask; mask &= mask - 1) {
      const light = this.warm[31 - Math.clz32(mask & -mask)].get(c)
      if (light) delta = Math.max(delta, light.differential(this.world.tick))
    }
    return Math.round(delta)
  }

  private coolLights(): void {
    for (let side = 0; side < 4; side++) {
      const lights = this.warm[side]
      if (!lights.size) continue
      for (const heat of lights.values()) {
        const c = heat.bay
        const bit = 1 << side
        // After ten air time constants even a 1000 K excess is <0.05 K.
        if (!(c.glass & c.walls & bit) || (this.world.tick - heat.tick) * STEP > 80) {
          lights.delete(c)
          continue
        }
        const body = this.roots.get(c.owner) ?? this.detached.get(c.owner)!
        // Fixed, dry glazing only needs the analytic update on delivery.
        const sea = this.world.hydraulics
        if (body.fixed && (!sea?.active || body.grid.spec.baseY + c.y - STOREY > sea.high)) continue
        if (this.temper(body, c, side)) this.shatter(body, c, bit, heat)
      }
    }
  }

  private airway(body: Compound, c: Bay, bit: number): boolean {
    return opening(body.grid.spec, c.ix, c.floor, c.iz, bit) === Opening.Air
  }

  private scorePane(body: Compound, c: Bay, side: number, damage: number, at: V3): boolean {
    const remaining = body.grid.scorePane(c.index * 4 + side, damage)
    if (!remaining) return true
    if (remaining <= 3 * (1 - FIRST_CRACK))
      this.craze(body, c, 1 << side, side < 2 ? at.z - c.z : at.x - c.x, at.y - c.paneY)
    return false
  }

  private craze(body: Compound, c: Bay, bit: number, end: number, height: number): void {
    const grid = body.grid
    const scars = grid.crazing ??= new Uint16Array(grid.cells.length)
    if (scars[c.index] & bit) return
    // A central pressure front bears equally on both jambs. Break the
    // tie by the fixing stock, not by yaw roundoff or contact order.
    const grain = hash32(c.index ^ Math.imul(grid.spec.id, 239) ^ (bit << 12))
    const positive = Math.abs(end) < 1e-6 ? grain & 1 : end > 0
    const head = Math.abs(height) < 1e-6 ? grain & 2 : height > 0
    scars[c.index] |= bit | (positive ? bit << 4 : 0) | (head ? bit << 8 : 0)
    body.dirty = true
  }

  private shatter(body: Compound, c: Bay, mask = c.glass, cause?: DamageEvent | PaneHeat, carried = false): void {
    const e = cause instanceof PaneHeat ? undefined : cause
    mask &= c.walls & c.glass
    if (!mask) return
    // Evaluate all free lights against one pre-release mass. A spandrel
    // torn by this same impulse already owns its pane and its momentum.
    let pulled = 0
    if (!carried && e?.kind === 'implosion')
      for (let bits = mask; bits; bits &= bits - 1) pulled += PANE_MASS
    for (let bits = mask; bits; bits &= bits - 1) {
      const bit = bits & -bits
      this.warm[31 - Math.clz32(bit)].delete(c)
      const off = body.paneOffset(c, bit)
      const x = c.x + (bit < 4 ? off : 0)
      const z = c.z + (bit < 4 ? 0 : off)
      if (carried) {
        const pose = body.courses?.[c.floor] ?? body
        pose.world(set(this.shard, x, c.paneY, z), this.shard)
        body.velocityAt(this.shard, this.scatter)
        this.puff('glass', PANE_MASS)
      } else {
        const height = c.skin ? Math.min(0.92, c.skin.upper - c.skin.lower) : 0.92
        this.shed(
          body, c, 'glass', PANE_MASS, x, c.paneY, z,
          bit < 4 ? 0.08 : 1.52, height, bit < 4 ? 1.52 : 0.08,
          e, !e || (e.kind === 'thermal' && !e.direction && !e.impulse),
          paneTint(body.grid.spec, c, 31 - Math.clz32(bit)), undefined, pulled, cause,
        )
      }
      if (this.world.tick - this.lastGlass > 5) {
        this.lastGlass = this.world.tick
        this.world.effects.sound('glass', this.shard, 0.65)
      }
    }
    c.glass &= ~mask
    if (body.grid.crazing) body.grid.crazing[c.index] &= ~(mask * 0x111)
    c.flags |= GLASS
    body.dirty = true
    if (body.fixed && !body.topology) body.grid.weaken()
  }

  // The loading shutter or the remaining insulated sill comes out of
  // its own opening, not through the slab above it. The intact head still
  // owns the roof. A departing carrier supplies its own velocity field.
  private shedInfill(body: Compound, c: Bay, side: number, slip: PullThrough): void {
    const skin = c.skin!
    const bit = 1 << side
    // One end pan (~1.5 m) curls in at the open seam. Fold the two
    // leaves together at the girt: double the depth, excluding the
    // clerestory or the pulled ends from the available developed length.
    // A full-height box would start jammed upright between both floors.
    const span = BAY * 0.75
    const depth = 4 * skin.half
    const height = (CLEAR - Math.max(skin.upper - skin.lower, 2 * slip.stroke)) / 2
    const off = (side & 1 ? skin.offset : -skin.offset) + Math.sign(slip.speed) * slip.stroke
    this.shed(
      body, c, 'steel', c.wallMass(bit),
      c.x + (side < 2 ? off : 0), c.y - STOREY + CLEAR / 2, c.z + (side < 2 ? 0 : off),
      side < 2 ? depth : span, height, side < 2 ? span : depth,
      undefined, !body.fixed, cassetteStamp(body.grid.spec, c, side), undefined, 0, slip,
    )
    this.openWall(body, c, bit)
    if (body.fixed && !body.topology) body.grid.weaken()
  }
  private peel(body: Compound, c: Bay, mask: number, e?: DamageEvent, contact?: Patch): void {
    mask &= c.walls
    if (!mask) return
    for (let i = 0; i < 4; i++) {
      if (!(mask & (1 << i))) continue
      const off = i & 1 ? 2.7 : -2.7
      const mass = c.wallMass(1 << i)
      const pulled = e?.kind === 'implosion'
      if (
        e &&
        body.fixed &&
        contact?.cap &&
        contact.cap.grid !== body.grid &&
        contact.edgeImpulse > 0 &&
        contact.edgeWork > 0
      ) {
        this.eject(body, c, mass, i, contact, e)
        continue
      }
      const fullRail = pulled || c.lattice
      const bits =
        fullRail || !body.fixed ? hash32(c.index ^ Math.imul(body.grid.spec.id, 239) ^ (i << 12)) : 0
      const frame = fullRail || (!body.fixed && (bits & 7) === 0)
      const span = fullRail
        ? 4.05 + ((bits >>> 8) & 255) * 0.006
        : body.fixed
          ? 3.6
          : (frame ? 2.8 : 1.24) + ((bits >>> 8) & 255) * (frame ? 0.008 : 0.012)
      const height = fullRail
        ? 0.54 + ((bits >>> 16) & 255) * 0.0015
        : body.fixed
          ? 0.82
          : (frame ? 0.25 : 0.58) + ((bits >>> 16) & 255) * 0.0017
      const depth = pulled
        ? 0.12
        : body.fixed && !frame
          ? 0.26
          : mass / ((frame ? 7.6 : 2.3) * span * height)
      this.shed(
        body,
        c,
        frame ? 'steel' : 'concrete',
        mass,
        c.x + (i < 2 ? off : 0),
        c.y - (fullRail ? DECK + height / 2 : body.fixed ? 0.18 : height / 2),
        c.z + (i < 2 ? 0 : off),
        i < 2 ? depth : span,
        height,
        i < 2 ? span : depth,
        e,
        !e,
        cassetteStamp(body.grid.spec, c, i),
      )
    }
    this.openWall(body, c, mask, e)
  }

  private openWall(body: Compound, c: Bay, mask: number, e?: DamageEvent): void {
    this.shatter(body, c, mask, e, true)
    if (body.fixed && e && !(c.flags & INTERIOR)) this.unseatLining(body, c, e)
    c.broken |= mask
    if (this.gaps.size && !c.walls) this.gaps.delete(c)
    c.flags |= EXPOSED | INTERIOR
    body.dirty = true
  }

  private unseatLining(body: Compound, c: Bay, e: DamageEvent): void {
    if (e.kind === 'thermal' || !c.faces) return
    const stock = liningStock(body.grid.spec, c)
    if (!stock) return
    // Resolve the strike in the trim's tangent frame, including a swept
    // cut made from the opposite side of the building.
    const p = body.world(set(this.point, c.x, c.y - DECK, c.z), this.point)
    if (e.to) madd(e.from, sub(e.to, e.from, this.offset), segmentT(e.from, e.to, p), p)
    else copy(e.from, p)
    body.local(p, p)
    const dx = p.x - c.x, dz = p.z - c.z
    const u = c.faces & 3 ? (c.faces === 1 ? dz : -dz) : (c.faces === 4 ? -dx : dx)
    if (e.kind === 'kinetic' && !e.to) {
      // The skirt of a point impact bruises neighbouring slabs but does
      // not shear their carriers. Only a contact on this bay's lintel
      // can take the perimeter trim with it.
      const normal = c.faces & 3 ? (c.faces === 1 ? -dx : dx) : (c.faces === 4 ? -dz : dz)
      if (Math.abs(u) > HALF || normal < HALF - 1.34 || normal > HALF ||
          p.y < c.y - 0.72 || p.y > c.y) return
    }
    const ceiling = new Ceiling(body, c, stock, e, u)
    this.baker.ceilings.set(c, ceiling)
    this.dropping.add(ceiling)
  }

  private dropLining(ceiling: Ceiling, index: number, cause: DamageCause = ceiling): void {
    const { bay, root, leaves } = ceiling
    const leaf = leaves[index]
    const { depth, width, gauge } = LINING
    // Inherit the material velocity at the centre, not at the fixed rail.
    // The panel already paid out its catches; no radial scatter on release.
    root.world(leaf.center, this.shard)
    const q = quatMul(root.rotation, leaf.rotation, this.foldRotation)
    rotate(q, set(this.spin, leaf.speed, 0, 0), this.spin)
    rotate(q, set(this.scatter, 0, -leaf.speed * depth / 2, 0), this.scatter)
    bay.deckMass -= LINING_MASS
    this.spawn(root, 'wood', LINING_MASS, width, gauge, depth, cause, q, undefined, leaf.skin)
    root.grid.weaken()
    if (leaf.stopped) {
      ceiling.seated &= leaf.u < 0 ? ~1 : ~2
      root.dirty = true
    }
    leaves[index] = leaves[leaves.length - 1]
    leaves.pop()
  }

  private advanceLinings(): void {
    for (const ceiling of this.dropping) {
      let moving = false
      for (let i = ceiling.leaves.length - 1; i >= 0; i--) {
        const leaf = ceiling.leaves[i]
        if (leaf.stopped) continue
        if (leaf.advance()) this.dropLining(ceiling, i)
        else if (leaf.stopped) {
          ceiling.seated |= leaf.u < 0 ? 1 : 2
          ceiling.root.dirty = true
        } else moving = true
      }
      if (!moving) this.dropping.delete(ceiling)
    }
  }

  // Loss of the channel takes the surviving panels off the fixed grid
  // before weighing either the punched plate or the new moving carrier.
  private stripLining(c: Bay, cause?: DamageCause): void {
    const ceiling = this.baker.ceilings.get(c)
    if (!ceiling) return
    for (let i = ceiling.leaves.length - 1; i >= 0; i--) this.dropLining(ceiling, i, cause)
    this.dropping.delete(ceiling)
    this.baker.ceilings.delete(c)
  }

  // FEMA E-74 §6.4.1.3: isolators need separate shear and uplift restraints.
  // Compare the impulse over one solve to the whole clip group's strength.
  // The curb takes compression. Overturning pries at the far row of bolts.
  private loadPlant(body: Compound, e?: DamageEvent, failed?: Bay): void {
    const group = this.mounts.get(body.grid)
    if (!group) return
    for (let i = group.length - 1; i >= 0; i--) {
      const { bay, unit, local, velocity } = group[i]
      if (bay.owner !== body.id || (failed && failed !== bay)) continue
      const pose = body.courses?.[bay.floor] ?? body
      const p = pose.world(local, this.shard)
      const { size, mass } = unit
      const v = this.scatter
      if (failed || !e) body.velocityAt(p, v)
      if (!failed) {
        const j = this.offset
        if (e) {
          // Closest point on this casing, not on a six-metre slab or a
          // neighbouring screen. Preserve pressure cover and moment arm.
          const q = this.sample
          if (e.to) madd(e.from, sub(e.to, e.from, q), segmentT(e.from, e.to, p), q)
          else copy(e.from, q)
          rotate(pose.inverse, sub(q, p, q), q)
          q.x = clamp(q.x, -size.x / 2, size.x / 2)
          q.y = clamp(q.y, -size.y / 2, size.y / 2)
          q.z = clamp(q.z, -size.z / 2, size.z / 2)
          rotate(pose.rotation, q, q)
          if (!damageWeight(e, add(p, q, this.point), 0, j)) continue
        } else {
          // Free fall is weightless, including after an ownership change.
          // A turn or an arrest changes the velocity of this exact bearing.
          sub(velocity, v, j)
          j.y -= STEP * GRAVITY
          scale(j, mass, j)
          copy(v, velocity)
        }
        const force = rotate(pose.inverse, j, this.direction)
        // A standing roof also carries the dead load. The moving sample
        // above already includes gravity in its free velocity prediction.
        if (e) force.y -= STEP * GRAVITY * mass
        const pry = size.y * (Math.abs(force.x) / size.x + Math.abs(force.z) / size.z)
        const lift = Math.max(0, force.y + pry)
        const demand = force.x * force.x + force.z * force.z + lift * lift
        const resistance = unit.shear * STEP
        if (demand <= resistance * resistance) continue
        if (e) {
          // Only the unspent impulse can accelerate the torn package.
          const fraction = Math.min(1 - resistance / Math.sqrt(demand), (11 * mass) / length(j))
          scale(j, fraction / mass, v)
          const inertia = mass * dot(size, size) / 12
          scale(cross(this.sample, j, j), fraction / inertia, this.spin)
        }
      }
      if (failed || !e) copy(body.spin, this.spin)
      bay.flags |= STRIPPED
      bay.deckMass -= mass
      body.dirty = true
      if (body.fixed && !failed) body.grid.weaken()
      group[i] = group[group.length - 1]
      group.pop()
      if (!group.length) this.mounts.delete(body.grid)
      const skin = unit.release(this.world.tick, p, pose.rotation, this.world.feeders?.voltage)
      this.spawn(body, 'steel', mass, size.x, size.y, size.z, e, pose.rotation, undefined, skin)
    }
  }

  private stripRoof(body: Compound, c: Bay): void {
    if (!c.slab || c.flags & STRIPPED) return
    const { spec } = body.grid
    if (c.floor !== spec.floors - 1) return
    // A static inclination can spill unsecured contents, not shear bolts.
    const fit = poolFit(spec, c.ix, c.iz)
    if (!fit) return
    c.flags |= STRIPPED
    body.dirty = true
    if (fit === 'pool') {
      const pose = body.courses?.[c.floor] ?? body
      const local = rotate(pose.inverse, down, this.offset)
      const run = 2.4 / Math.max(0.1, Math.hypot(local.x, local.z))
      pose.world(set(this.sample, c.x + local.x * run, c.y + 1, c.z + local.z * run), this.point)
      body.velocityAt(this.point, this.scatter)
      this.world.effects.burst('splash', this.point, 1.4, this.scatter)
    } else {
      c.deckMass -= 0.16
      this.shed(body, c, 'wood', 0.16, c.x - 0.57, c.y + 0.45, c.z, 2.04, 0.36, 0.8)
    }
  }

  // The pile runs from the underside of the deck to the socket, not
  // to the waterline. Sample before the fixed grid hands off ownership.
  private buriedLength(body: Compound, c: Bay): number {
    const toe = body.world(set(this.sample, c.x, c.y - c.legHeight, c.z), this.point)
    return clamp(this.world.terrain.height(toe.x, toe.z) - toe.y, 0, c.legHeight - DECK)
  }

  // Fracture at grade. A later excavation can free another section of
  // the same shaft, but fill can never buy back already released tonnes.
  private splitPile(body: Compound, c: Bay, buried: number, event?: DamageEvent): void {
    const length = c.legHeight - DECK
    const mass = this.sockets.get(c) ?? c.legMass
    const kept = Math.min(mass, c.legMass * (buried / length))
    if (kept) this.sockets.set(c, kept)
    else this.sockets.delete(c)
    if (kept === mass) return
    const height = length * ((mass - kept) / c.legMass)
    this.shed(
      body,
      c,
      'concrete',
      mass - kept,
      c.x,
      c.y - c.legHeight + buried + height / 2,
      c.z,
      c.width,
      height,
      c.width,
      event,
    )
  }

  // Once the cover has gone, the two sides of a failing knee are no
  // longer a straight, axis-aligned post. Release the actual bearing
  // solids before removing the deck (its soffit sets both lengths).
  private shedKnee(body: Compound, c: Bay, event: DamageEvent | undefined, passive: boolean): void {
    const cover = this.cover ??= new KneeCover()
    const pose = body.courses?.[c.floor] ?? body
    const mass = c.legMass / 2
    const { spec } = body.grid
    const metal = spec.style === 'gantry' || isFlue(spec, c.ix, c.iz)
    const width = c.width
    // Compound.fit carries the leg mass down its bearing axis. Translate
    // the rotating velocity field to the two actual centres without a
    // net impulse as the reduced-order mass becomes two free solids.
    const shift = copy(body.foldBox(c, -1).center, cover.shift)
    add(shift, body.foldBox(c, 1).center, shift)
    set(shift, c.x - shift.x * 0.5,
      c.y - (c.legHeight - c.shortening + shift.y) * 0.5, c.z - shift.z * 0.5)
    rotate(pose.rotation, shift, shift)
    cross(body.spin, shift, shift)
    for (let sign = -1; sign <= 1; sign += 2) {
      const box = body.foldBox(c, sign)
      const skin = new Batch(6)
      cover.fit(skin, spec, c, box, sign)
      const q = quatMul(pose.rotation, box.rotation, this.foldRotation)
      const p = pose.world(box.center, this.shard)
      add(body.velocityAt(p, this.scatter), shift, this.scatter)
      copy(body.spin, this.spin)
      // Bearing and cap work has already charged the parent. Only a
      // separate pressure front can still act on the exposed halves.
      if (event?.impulse && !passive && !this.transfers.has(event.id)) {
        damageWeight(event, p, box.half, this.offset)
        const free = event.kind === 'implosion'
        const gain = Math.min(free ? 0.7 / c.legMass : 1 / c.mass, (free ? 18 : 11) / Math.max(1, length(this.offset)))
        madd(this.scatter, this.offset, gain, this.scatter)
      }
      this.spawn(body, metal ? 'steel' : 'concrete', mass, width, 2 * box.half, width, event, q, undefined, skin)
      if (sign > 0) {
        add(p, rotate(q, set(this.offset, 0, -box.half, 0), this.offset), p)
        body.velocityAt(p, this.scatter)
        this.puff(metal ? 'steel' : 'concrete', c.legMass)
      }
    }
  }

  // Mass changes hands exactly once. The attached fit-out and any curtain
  // panels still present ride the plate; separately severed legs form posts.
  private breakMember(
    body: Compound,
    c: Bay,
    plate: boolean,
    leg: boolean,
    event?: DamageEvent,
    normal?: V3,
    closing = 0,
    contact?: Patch,
  ): void {
    const seed = plate ? hash32(c.index ^ body.grid.spec.id) : 0
    // A common pressure front carries an uncracked head away with the
    // slab. Across an old crack only some ties still hold. A cut post,
    // a pile, or a shoe failing first still travels separately.
    const pile = leg && body.fixed && body.grid.spec.style === 'bridge'
    const { spec } = body.grid
    const flue = leg && isFlue(spec, c.ix, c.iz)
    const metal = leg && (spec.style === 'gantry' || flue)
    const ruptured = leg && !!c.bow && c.shortening > 0
    if (ruptured) this.shedKnee(body, c, event, !!normal)
    const joined =
      plate &&
      leg &&
      !pile &&
      !metal &&
      !ruptured &&
      c.legHeight === STOREY &&
      ((seed & 7) < 6 || (event?.kind === 'blast' && !(c.flags & CRACK)))
    if (plate) {
      if (body.fixed && this.baker.ceilings.size) this.stripLining(c, event)
      if (!c.above) {
        this.stripRoof(body, c)
        if (!(c.flags & STRIPPED)) this.loadPlant(body, event, c)
      }
      const mass = c.mass - (c.column && !joined ? c.legMass : 0)
      if (
        contact?.cap &&
        event &&
        body.fixed &&
        c.walls &&
        contact.cap.grid !== body.grid &&
        contact.edgeImpulse > 0 &&
        contact.edgeWork > 0
      ) {
        this.eject(body, c, mass, -1, contact, event)
      } else {
        // Thick folded sections and thinner intact sheets carry the same
        // concrete volume. Rubble crushes them only on an actual landing.
        const folded = closing > 5 && (seed & 3) === 0
        const long = folded ? 2.8 + (seed & 255) * 0.007 : 3.8 + (seed & 255) * 0.0074
        const short = folded
          ? 1.96 + ((seed >>> 8) & 255) * 0.005
          : 2.85 + ((seed >>> 8) & 255) * 0.01
        const h = mass / (2.3 * long * short)
        this.shed(
          body,
          c,
          'concrete',
          mass,
          c.x,
          c.y - h / 2 - (joined ? (c.legMass * (STOREY - c.shortening - h)) / (2 * mass) : 0),
          c.z,
          seed & 0x10000 ? long : short,
          h,
          seed & 0x10000 ? short : long,
          event,
          !!normal,
          body.grid.spec.style !== 'bridge' ? floorStamp(body.grid.spec, c) : undefined,
        )
      }
      c.slab = c.glass = 0
      if (body.fixed) this.onFloorLoss?.(body, event)
      if (this.gaps.size) this.gaps.delete(c)
      if (body.grid.crazing) body.grid.crazing[c.index] = 0
      c.seat = undefined
      c.flags &= ~SLAB
    }
    if (pile) this.splitPile(body, c, this.buriedLength(body, c), event)
    else if (leg && !joined && !ruptured) {
      const lip = metal && !plate && !c.slab ? 0 : DECK
      const length = c.legHeight - lip
      const span = length - c.shortening
      let height = span
      if (!metal && normal && closing) {
        const grain = (hash32(c.index + body.grid.spec.id) & 255) / 255
        height *= 1 - Math.min(1, closing / 14) * 0.64 * grain
      }
      const width = metal || height === length ? c.width : c.width * Math.sqrt(length / height)
      this.shed(
        body,
        c,
        metal ? 'steel' : 'concrete',
        c.legMass,
        c.x,
        c.y - lip - span / 2,
        c.z,
        width,
        height,
        width,
        event,
        !!normal,
        undefined,
        metal ? loosePost(spec, flue, width, height, c.flags) : undefined,
      )
      if (metal) this.puff('steel', c.legMass)
    }
    this.finishBreak(body, c, leg)
  }

  private finishBreak(body: Compound, c: Bay, leg: boolean): void {
    if (leg) {
      c.column = c.shortening = 0
      c.bow = undefined
      c.bearing = false
      c.flags &= ~COLUMN
    }
    c.expose()
    if (!c.column && !c.slab) c.owner = 0
    body.dirty = body.topology = true
  }

  // The anchored return redirects part of the crush impulse out through
  // the open face. Spend one shared budget across the entire contact patch,
  // including rotation about the strike, INSTEAD of the usual pressure kick.
  private eject(
    body: Compound,
    c: Bay,
    mass: number,
    side: number,
    hit: Patch,
    e: DamageEvent,
  ): void {
    const plate = side < 0
    if (plate) {
      // Fold the failed edge plate into its own spandrel. Pick the
      // return at the strike rather than adding another facing body.
      const x = this.localA.x - c.x,
        z = this.localA.z - c.z
      let best = -Infinity
      for (let i = 0; i < 4; i++) {
        if (!(c.walls & (1 << i))) continue
        const d = (i & 1 ? 1 : -1) * (i < 2 ? x : z)
        if (d > best) {
          best = d
          side = i
        }
      }
    }
    const across = side < 2
    const sign = side & 1 ? 1 : -1
    const along = clamp(across ? this.localA.z - c.z : this.localA.x - c.x, -HALF, HALF)
    const span = BAY - 0.25 - 0.3 * Math.abs(along)
    const area = mass / (2.3 * span)
    const h = plate ? Math.sqrt(1.75 * area) : 0.88
    const depth = area / h
    const offset = plate ? 0 : sign * (HALF - depth / 2)
    const x = c.x + (across ? offset : 0),
      z = c.z + (across ? 0 : offset)
    body.world(set(this.shard, x, c.y - h / 2, z), this.shard)
    const drift = -along / HALF
    const lift = 0.18 + 0.34 * Math.max(0, hit.normal.y)
    const dir = set(this.scatter, across ? sign : drift, lift, across ? drift : sign)
    scale(dir, 1 / length(dir), dir)
    // A corner strike breaks the bond at one end first. The impulse acts
    // above the centroid at the surviving end of the torn fixing.
    const arm = 0.36 * along
    const rise = h * 0.32
    const inertia = (span * span + h * h + depth * depth) / 12
    const spin = this.spin
    set(
      spin,
      rise * dir.z - (across ? arm * dir.y : 0),
      across ? arm * dir.x : -arm * dir.z,
      (across ? 0 : arm * dir.y) - rise * dir.x,
    )
    const inverseMass = (1 + dot(spin, spin) / inertia) / mass
    const j = Math.min(
      hit.edgeImpulse,
      Math.sqrt((2 * hit.edgeWork) / inverseMass),
      mass * Math.min(18, hit.closing * 0.72),
    )
    hit.edgeWork = Math.max(0, hit.edgeWork - 0.5 * j * j * inverseMass)
    hit.edgeImpulse -= j
    scale(rotate(body.rotation, dir, dir), j / mass, dir)
    scale(rotate(body.rotation, spin, spin), j / (mass * inertia), spin)
    this.spawn(
      body,
      'concrete',
      mass,
      across ? depth : span,
      h,
      across ? span : depth,
      e,
      body.rotation,
      plate
        ? body.grid.spec.style !== 'bridge' ? floorStamp(body.grid.spec, c, side) : undefined
        : cassetteStamp(body.grid.spec, c, side),
    )
  }

  private shed(
    body: Compound,
    c: Bay,
    material: DebrisSpawn['material'],
    mass: number,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    e?: DamageEvent,
    passive = false,
    fracture?: number,
    skin?: Batch,
    pulled = 0,
    cause: DamageCause | undefined = e,
  ): void {
    const w = this.world,
      velocity = this.scatter,
      spin = this.spin
    const pose = body.courses?.[c.floor] ?? body
    pose.world(set(this.shard, x, y, z), this.shard)
    if (body.fixed) set(velocity, 0, 0, 0)
    else body.velocityAt(this.shard, velocity)
    const patch = e && this.transfers.get(e.id)
    if (passive || patch) {
      // Relative displacement pays for failure, not a random spring kick.
      // Inherit the velocity field at the actual release point. Only an
      // anchored receiver can redirect residual contact work into a kick.
      if (body.fixed && patch && patch.edgeWork > 0 && patch.edgeImpulse > 0) {
        const j = Math.min(
          patch.edgeImpulse,
          Math.sqrt(2 * mass * patch.edgeWork),
          mass * patch.closing,
        )
        madd(velocity, patch.normal, -j / mass, velocity)
        patch.edgeImpulse -= j
        patch.edgeWork = Math.max(0, patch.edgeWork - (j * j) / (2 * mass))
      }
      copy(body.spin, spin)
      this.spawn(body, material, mass, sx, sy, sz, cause, pose.rotation, fracture, skin)
      return
    }
    const noise = hash32(c.index ^ Math.imul(body.id, 719) ^ w.tick)
    const a = (noise & 255) / 127.5 - 1,
      b = ((noise >>> 8) & 255) / 127.5 - 1
    const k = material === 'glass' ? 3.4 : mass > 10 ? 0.42 : 1.2
    if (cause instanceof PullThrough) {
      const u = x === c.x ? 0 : cause.speed, v = z === c.z ? 0 : cause.speed
      rotate(pose.rotation, set(velocity, u, 0, v), velocity)
    } else if (material === 'glass' && e) {
      // Keep the fracture scatter normal to the light, including on
      // yawed or folded courses. Pressure pushes away; suction pulls.
      const n = rotate(pose.rotation, set(this.offset, +(x !== c.x), 0, +(z !== c.z)), this.offset)
      const drive = dot(n, e.direction ?? sub(this.shard, e.from, this.sample))
      const sign = (drive < 0) !== (e.impulse < 0) ? -1 : 1
      madd(velocity, n, sign * k * (0.5 + 0.5 * Math.abs(a)), velocity)
    } else {
      velocity.x += k * a
      velocity.z += k * b
    }
    if (e?.impulse) {
      damageWeight(e, this.shard, Math.min(1.6, Math.max(sx, sy, sz) / 2), this.offset)
      // Pressure has already torn these anchors away from the bay. The
      // free panel, not its former thirty-tonne ceiling, receives the pull.
      const free = e.kind === 'implosion'
      const limit = free ? (material === 'glass' ? 25 : 18) : 11
      madd(
        velocity,
        this.offset,
        Math.min(
          free ? 0.7 / (pulled || mass) : 1 / Math.max(mass, c.mass),
          limit / Math.max(1, length(this.offset)),
        ),
        velocity,
      )
    }
    add(body.spin, set(spin, b * k, (a + b) * 0.3, a * k), spin)
    this.spawn(body, material, mass, sx, sy, sz, cause, pose.rotation, fracture, skin)
  }

  private spawn(
    body: Compound,
    material: DebrisSpawn['material'],
    mass: number,
    sx: number,
    sy: number,
    sz: number,
    e?: DamageCause,
    rotation: Quat = body.rotation,
    fracture?: number,
    skin?: Batch,
  ): void {
    const w = this.world,
      fragment = this.fragment
    fragment.material = material
    fragment.fracture = fracture
    fragment.skin = skin
    set(fragment.size, sx, sy, sz)
    fragment.rotation = rotation
    fragment.mass = mass
    fragment.cause.id = e?.id ?? body.cause.id
    fragment.cause.instigator = e?.instigator ?? body.cause.instigator
    w.spawnDebris(fragment)
    body.reweigh = true
    // A whole package leaves its curb, not a cloud of pulverised steel.
    if (!skin) this.puff(material, mass)
  }

  private puff(material: DebrisSpawn['material'], mass: number): void {
    const w = this.world
    if (this.fxTick !== w.tick) {
      this.fxTick = w.tick
      this.puffs = 0
    }
    if (this.puffs++ < 8) {
      if (material === 'steel') {
        w.effects.burst('sparks', this.shard, 0.45, this.scatter)
        return
      }
      w.effects.burst(
        material === 'glass' ? 'glass' : 'chips',
        this.shard,
        mass > 10 ? 0.95 : 0.55,
        this.scatter,
      )
      if (mass > 2) w.effects.burst('dust', this.shard, mass > 10 ? 0.85 : 0.36)
    }
  }

  // Vent at the severed joint, not the centre of the released volume.
  // One source per separated stretch of facade, bounded even on a full cut.
  private release(body: Compound): void {
    const { effects } = this.world
    const seam = this.releases
    seam.length = 0
    let first: Bay | undefined
    const limit = Math.min(4, 1 + Math.floor(body.mass / 1200))
    for (const c of body.members) {
      if (c.below?.owner === body.id) continue
      if (!first || c.y < first.y || (c.parted && !first.parted)) first = c
      if (!c.faces || seam.length >= limit) continue
      let close = false
      for (const n of seam) {
        if ((c.x - n.x) ** 2 + (c.z - n.z) ** 2 < (2.2 * BAY) ** 2) close = true
      }
      if (!close) seam.push(c)
    }
    if (!first) return
    if (!seam.length) seam.push(first)
    const strength = Math.min(1.5, Math.sqrt(body.mass / (seam.length * 1550)))
    for (const c of seam) {
      let dx = c.faces & 1 ? -1 : c.faces & 2 ? 1 : 0
      const dz = c.faces & 4 ? -1 : c.faces & 8 ? 1 : 0
      if (!dx && !dz) dx = Math.sign(c.x) || 1
      const y = c.y - (c.column ? c.legHeight : DECK)
      body.world(set(this.sample, c.x + dx * HALF, y, c.z + dz * HALF), this.point)
      rotate(body.rotation, set(this.direction, dx * 9, 0.6, dz * 9), this.direction)
      effects.burst('collapse', this.point, strength, this.direction)
    }
    const y = first.y - (first.column ? first.legHeight : DECK)
    const p = body.hinged ? body.pivot : body.world(set(this.sample, first.x, y, first.z), this.point)
    effects.sound('stress', p, Math.min(1.1, strength), 0.78)
    effects.sound('collapse', p, Math.min(1.5, body.mass / 550))
    effects.shake(p, Math.min(2.3, body.mass / 1800))
  }

  // Sill and head can change owner independently on a second cut.
  private separate(child: Compound, parent: Compound, crease = child.fold): void {
    if (parent.fixed && child.decks) this.onFloorLoss?.(parent)
    this.detached.set(child.id, child)
    this.assign(child, this.bodies.length)
    if (crease) this.steel.retain(crease)
    this.bellows.separate(child, parent, this.world.terrain)
    this.bodies.push(child)
  }

  private resolveFixed(body: Compound, inspectBed: boolean): void {
    const { grid } = body,
      w = this.world
    const bridge = grid.spec.style === 'bridge'
    if (inspectBed && bridge && this.sockets.size) {
      // Released socket concrete was already excluded from the root.
      const reweigh = body.reweigh
      for (const c of grid.footings) {
        const kept = this.sockets.get(c)
        if (!kept) continue
        const buried = this.buriedLength(body, c)
        const exposed = (c.legHeight - DECK) * (kept / c.legMass) - buried
        // Don't turn continuous soil settlement into a stack of shims.
        if (!buried || exposed >= c.width) this.splitPile(body, c, buried)
      }
      body.reweigh = reweigh
    }
    if (!body.mass && !body.topology) return
    // Compare to the original bearing grade, never to the top of an intact
    // building or to sea level. Excavation can remove foundation support.
    if (inspectBed) {
      for (const c of grid.footings) {
        if (c.owner !== body.id || !c.column || !c.founded) continue
        const p = body.world(set(this.sample, c.x, c.y - c.legHeight, c.z), this.point)
        const embedment = grid.spec.style === 'bridge' ? 0.46 : 1.2
        if (w.terrain.height(p.x, p.z) < p.y - embedment) {
          c.founded = false
          c.flags |= CRACK
          body.topology = body.dirty = true
        }
      }
    }
    if (!body.topology && !grid.pending) {
      if (body.reweigh) body.fit()
      return
    }
    grid.assess(body.topology, !body.reweigh)
    // All chords must be at the same time before comparing opposite
    // floors. A dropped head closes one room and opens the one above.
    for (const c of grid.sagging) {
      if (!c.rooted) continue
      this.flexFacade(body, c)
      for (const n of c.sides)
        if ((n.faces & c.faces) && n.owner === body.id && n.slab) this.flexFacade(body, n)
    }
    if (grid.cracked) {
      body.dirty = true
      for (const c of grid.yielding) {
        // A bent strip already tested its individual fixings. Keep the
        // original axial, punch and pull-out paths for other failures.
        if (!grid.sagging.includes(c)) this.shatter(body, c)
        this.bellows.fracture(body, c, c.load * DECK * 0.18)
      }
      const c =
        grid.yielding[0] ??
        grid.failed ??
        grid.cells.find((c) => c.owner === body.id && c.strain > 0)
      if (c) {
        body.world(set(this.sample, c.x, c.y - STOREY, c.z), this.point)
        w.effects.sound('stress', this.point, 0.9)
        w.effects.burst('dust', this.point, 0.7)
      }
    }
    if (!bridge && grid.failed?.parted && grid.failed.column && grid.failed.rooted) {
      const c = grid.failed
      const seated = c.below ? c.below.owner === body.id && c.below.rooted : c.founded
      if (seated) {
        // A local buckle lost its leg but kept its load-bearing diaphragm.
        this.bellows.fracture(body, c, c.load * DECK)
        this.breakMember(body, c, false, true)
      } else {
        // Pull-out over an opening, not a crush or another blast. Release
        // the intact shaft from rest at its actual centre, under gravity.
        const height = c.legHeight - DECK
        body.world(set(this.shard, c.x, c.y - DECK - height / 2, c.z), this.shard)
        set(this.scatter, 0, 0, 0)
        set(this.spin, 0, 0, 0)
        this.spawn(body, 'concrete', c.legMass, c.width, height, c.width)
        this.finishBreak(body, c, true)
      }
    }
    if (grid.punched) {
      const c = grid.punched
      this.breakMember(body, c, true, false)
    }
    if (grid.loose) {
      for (const members of grid.groups(body.members, body.id, true)) {
        if (bridge) {
          // A parted bank pile must be split before the child's fit,
          // collision bounds and first integration, not after projection.
          let count = 0
          for (const c of members) {
            if (c.column) {
              const buried = this.buriedLength(body, c)
              if (buried > 1e-6) {
                this.splitPile(body, c, buried)
                this.finishBreak(body, c, true)
              }
            }
            if (c.owner === body.id) members[count++] = c
          }
          members.length = count
          if (!count) continue
        }
        if (this.baker.ceilings.size) for (const c of members) this.stripLining(c)
        const child = new Compound(grid, w.allocateId(), members, body)
        // The releasing pulse can part even a freshly caught edge. Its
        // steel already belongs to the two plates before that impulse.
        const crease = child.fold
        if (this.thrustCount) this.driveFront(child, 0)
        this.separate(child, body, crease)
        for (const c of members) {
          if (c.below?.owner === child.id) continue
          c.expose()
          // A live sill can still retain the cassette across the cut.
          if (!c.column && (c.rigidSkin || (c.below && !c.below.slab))) this.peel(child, c, c.walls)
        }
        if (child.mass > 110) this.release(child)
      }
      body.dirty = true
    }
    if (body.topology || grid.loose || body.reweigh) {
      if (body.topology || grid.loose) prune(body)
      body.fit()
      this.index(body)
    }
  }

  private split(body: Compound): void {
    if (!body.topology) {
      if (body.reweigh) body.fit()
      return
    }
    prune(body)
    const pieces = body.grid.groups(body.members, body.id, false)
    if (pieces.length) {
      body.dirty = true
      let largest = 0
      const joint = body.knee
      let retained = 0
      for (let i = 0; i < pieces.length; i++) {
        // A detached crown can outweigh its stem. Keep the original
        // carrier on the side that still owns the live knee bearings.
        let seats = 0
        if (joint && joint.upper === body) {
          for (const c of pieces[i]) if (joint.live(c)) seats++
        }
        if (seats > retained || (seats === retained && pieces[i].length > pieces[largest].length)) {
          retained = seats
          largest = i
        }
      }
      for (let i = 0; i < pieces.length; i++) {
        if (i === largest) continue
        const child = new Compound(body.grid, this.world.allocateId(), pieces[i], body)
        this.separate(child, body)
        // Attribute the outgoing pressure wave to the side of the
        // new crack that actually hit, not always the largest piece.
        for (const hit of this.impacts) {
          if (hit.cap === body && hit.joint?.owner === child.id) hit.cap = child
        }
      }
      prune(body)
    }
    // All children inherit the same pre-split velocity field; refit only
    // the survivor, once, after transferring the other members.
    body.fit()
    body.asleep = false
    body.still = 0
  }

  private takeLeaf(body: Compound): Compound {
    if (body.fixed && this.baker.ceilings.size) for (const c of this.leaf) this.stripLining(c)
    const leaf = new Compound(body.grid, this.world.allocateId(), this.leaf.slice(), body)
    this.separate(leaf, body)
    for (const c of leaf.members) {
      c.flags |= CRACK
      c.expose()
    }
    body.dirty = body.topology = true
    return leaf
  }

  // Only adjacent members that failed in the same load pass may leave
  // together. Never pull a sound neighbouring slab out of a standing
  // building, or stitch across an old cut in the perimeter.
  private splitFront(body: Compound): void {
    const front = this.shearFront
    for (const c of front) {
      if (c.owner !== body.id) continue
      const run = this.leaf
      run.length = 0
      run.push(c)
      // The slab joint can survive a lost curtain. Follow the original
      // return, but only over live ties which failed in this same front.
      let mask = c.faces
      for (let i = 0; i < run.length && run.length < 3; i++) {
        for (const n of run[i].sides) {
          const common = mask & n.faces
          if (!common || n.owner !== body.id || run.includes(n) || !front.includes(n)) continue
          run.push(n)
          mask = common
          if (run.length === 3) break
        }
      }
      if (run.length === 1) this.breakMember(body, c, true, !!c.column)
      else this.takeLeaf(body)
    }
  }

  private flexFacade(body: Compound, c: Bay): void {
    const lower = c.below
    if (c.walls && (!lower || (lower.slab && lower.rooted && lower.owner === body.id)))
      this.distort(body, c, body)
    const upper = c.above
    if (upper?.owner === body.id && upper.rooted && upper.walls) this.distort(body, upper, body)
  }

  // Project the transfer beam's chord to the jamb, not the bay centre.
  // Only interpolate across a continuous spandrel: a torn end follows
  // its own node, even if the next room is still rooted by another path.
  private jamb(grid: StructureGrid, c: Bay, across: boolean, off: number, end: number): number {
    for (const n of c.sides) {
      const along = across ? n.z - c.z : n.x - c.x
      if (along * end <= 0 || n.owner !== c.owner || !n.slab) continue
      const x = across ? off : 0, z = across ? 0 : off
      const drop = grid.edgeDrop(c, x, z)
      return drop + (grid.edgeDrop(n, x, z) - drop) * (end / along)
    }
    return grid.edgeDrop(c, across ? off : end, across ? end : off)
  }

  // Test the two head fixings of each face in the sill's own frame.
  // Common translation, roll and yaw cancel; a twisting corner can pull
  // out one return without dislodging its neighbour. No integrated dose:
  // holding at the same displacement cannot keep spending the anchors.
  private distort(body: Compound, c: Bay, base: Compound): void {
    const head = body.courses?.[c.floor] ?? body
    const sill = base.courses?.[c.floor - 1] ?? base
    const reach = c.skin?.offset ?? HALF - 0.3
    const { panels, spec } = body.grid
    const flex = body.fixed && base.fixed
    let setGaps = this.gaps.size ? this.gaps.get(c) : undefined
    let gone = 0,
      fallout = 0
    for (let walls = c.walls; walls; walls &= walls - 1) {
      const side = 31 - Math.clz32(walls & -walls)
      const across = side < 2
      const off = side & 1 ? reach : -reach
      const quality = (hash32(c.index ^ Math.imul(spec.id, 239) ^ (side << 12)) & 255) / 255
      // FEMA P-58 vol. 5 table 4-7: 1.64–2.4% fallout drift for
      // selected stick-built systems. Model a damaged pane with less
      // remaining travel. The ductile clip stroke is a separate estimate.
      const bit = 1 << side
      const panel = c.index * 4 + side
      const travel = CLEAR * (0.0164 + 0.0076 * quality)
      const glass = c.glass & bit ? travel * (body.grid.paneStrength(panel) / 3) : 0
      let peak = 0, corner = 0
      const clip = CLIP_MIN + CLIP_RANGE * quality
      const limit = clip * clip * (panels[panel] / 25) * (c.slab / 84)
      for (let end = -reach; end <= reach; end += 2 * reach) {
        let shear = 0, normal = 0, gap: number
        const slot = 2 * side + +(end > 0)
        if (flex) {
          const seat = c.below ? this.jamb(body.grid, c.below, across, off, end) : 0
          gap = seat - this.jamb(body.grid, c, across, off, end)
          if (gap && !setGaps) {
            setGaps = new Float64Array(8)
            this.gaps.set(c, setGaps)
          }
          if (setGaps) setGaps[slot] = gap
        } else {
          const x = c.x + (across ? off : end)
          const z = c.z + (across ? end : off)
          const p = head.world(set(this.sample, x, c.y - DECK, z), this.sample)
          sill.local(p, p)
          shear = across ? p.z - z : p.x - x
          normal = across ? p.x - x : p.z - z
          gap = p.y - (c.y - DECK) + (setGaps?.[slot] ?? 0)
        }
        // In-plane racking or closing corners jam the glazing. A normal
        // swing can rock in the clips; opening pulls the anchors instead.
        if (glass) {
          const demand = shear * shear + Math.min(gap, 0) ** 2
          if (demand >= glass * glass) fallout |= bit
          else if (demand > peak) {
            peak = demand
            // Shear shortens one diagonal; local crushing instead jams
            // the fixing with the larger loss of head clearance.
            corner = -gap > Math.abs(shear) ? end : -shear
          }
        }
        if (shear * shear + gap * gap + 0.25 * normal * normal >= limit) {
          gone |= bit
          break
        }
      }
      if (peak && !((gone | fallout) & bit)) {
        const left = glass - (1 - FIRST_CRACK) * travel
        if (peak >= left * left) this.craze(body, c, bit, corner, 1)
      }
    }
    if (!(gone | fallout)) return
    if (gone) this.peel(body, c, gone)
    if (fallout) this.shatter(body, c, fallout)
    if (body.fixed) {
      if (base.fixed) body.grid.weaken()
      else this.unloaded.add(body)
    }
  }

  // Concrete spalls as a loaded knee folds. Trigger on irreversible
  // closure, not elapsed time or every visit of the contact solver.
  private spall(body: Compound, c: Bay, force: number): void {
    this.bellows.crush(body, c, force)
    const depth = c.shortening
    // The web is welded to this girder; the bin wall is cast into this
    // collar. Losing a shoe does not tear either off the floor above.
    // Buckle the facing at the actual closing joint instead.
    if (c.walls && (c.rigidSkin ? depth >= c.width / 2 : !c.below?.slab && depth >= DECK / 2))
      this.peel(body, c, c.walls)
    const travel = depth - c.vented
    if (travel < (c.vented ? 0.14 + 0.48 * c.vented : 0.035)) return
    c.vented = depth
    const drift = depth / c.width
    let upper = c.above
    // Drift propagates up the compressed ribbon only as far as a cut.
    for (let i = 0; i < 3 && upper?.owner === body.id; i++, upper = upper.above) {
      if (!upper.column || upper.parted || !upper.slab) break
      const demand = drift / (1 + i * 1.7)
      if (demand < 0.06) break
      if (!(upper.flags & CRACK)) {
        upper.flags |= CRACK | EXPOSED
        body.dirty = true
      }
      if (demand > 0.5 && !upper.rigidSkin) this.peel(body, upper, upper.walls)
      else if (demand > 0.13) this.shatter(body, upper)
    }
  }

  // First moment of the actual run above a damaged knee (kN m). The
  // transverse weight acts only while the lip is bearing. Once clear, the
  // joint still has to turn the mass above it, not support its dead weight.
  private kneeMoment(body: Compound, c: Bay, transverse: number, turn: number): number {
    let moment = 0
    const gravity = GRAVITY * transverse
    let n = c.above
    while (n?.owner === body.id && n.column && !n.parted) {
      const rise = n.y - c.y
      moment += n.mass * rise * (gravity + turn * rise)
      n = n.above
    }
    return moment
  }

  // Racking is local: glazing fails first on the compressing face and
  // around a cut. Thresholds are binned so a new strip of damage can be
  // baked in one go; a spun-off panel never gets processed a second time.
  private rack(body: Compound): void {
    const vertical = rotate(body.inverse, down, this.normal)
    let tilt = Math.hypot(vertical.x, vertical.z)
    const band = Math.floor(tilt * 12) + (tilt >= 0.035 ? 1 : 0)
    if (band <= body.rackBand) return
    body.rackBand = band
    const grid = body.grid
    const front = this.shearFront
    front.length = 0
    const height = body.max.y - body.min.y
    const lever = Math.min(height / (5 * STOREY), 1)
    // Angular speed about a vertical shaft does not bend the stack.
    // Measure the differential acceleration between its two ends in g.
    const spin = rotate(body.inverse, body.spin, this.direction)
    let turn = spin.x * spin.x + spin.z * spin.z
    // An inclined free-falling frame has no dead-load shear. While the
    // shoes crush, only the measured reaction loads the overhang; after
    // release the bands still have to resist their differential spin.
    let support = body.hinged || body.knee?.lower.hinged || grid.spec.style === 'bridge' ? 1 : 0
    if (!support && (body.shoes.length || this.crushImpulse)) {
      // A loose seat can still rack the frame. Add only the measured
      // reaction of closing contacts, never the weight of the lower body.
      support = this.crushImpulse / STEP
      for (const c of body.shoes) if (c.bearing) support += c.load
      support = Math.min(1, support / (body.mass * GRAVITY))
    }
    let flex = Math.min(0.95, support * tilt + (turn * height) / GRAVITY)
    let floor = -1
    for (const c of body.members) {
      if (c.owner !== body.id || !c.slab) continue
      if (body.courses && floor !== c.floor) {
        floor = c.floor
        const row = body.courses[floor]
        rotate(row.inverse, down, vertical)
        tilt = Math.hypot(vertical.x, vertical.z)
        rotate(row.inverse, body.spin, spin)
        turn = spin.x * spin.x + spin.z * spin.z
        flex = Math.min(0.95, support * tilt + (turn * height) / GRAVITY)
      }
      if (!tilt) continue
      if (support * tilt >= 1 / 6) this.stripRoof(body, c)
      if (!c.faces) continue
      const leading =
        (vertical.x * (c.x - body.centroid.x) + vertical.z * (c.z - body.centroid.z)) /
        (tilt * Math.max(grid.halfX, grid.halfZ))
      const quality = (hash32(c.index ^ grid.spec.id) & 255) / 255
      const foot = 1 - clamp((c.y - body.min.y) / (5 * STOREY), 0, 1)
      const retained = body.knee?.live(c)
      const unsupported = !c.column || (c.below?.owner !== body.id && !retained)
      // An overhanging lip can tear immediately. An intact post needs a
      // previously opened joint AND sufficient bending to pull its collar
      // through the remaining slab ties. Never consume the pivot itself.
      const opened = c.flags & CRACK && (c.broken & c.faces || c.column < 0.55 * c.legStrength)
      if (
        body.members.length > LEAF_SIZE &&
        (unsupported || opened) &&
        !retained &&
        !c.bearing &&
        leading > 0.25 &&
        c.above?.owner === body.id
      ) {
        let ties = 0
        for (const n of c.sides) if (n.slab && n.owner === body.id) ties++
        const shear = (support * tilt + (turn * STOREY) / GRAVITY) * leading * (1 + foot)
        const moment = unsupported ? 0 : leading * this.kneeMoment(body, c, support * tilt, turn)
        const resistance = (0.6 * ties + c.column / c.legStrength) * (0.8 + 0.6 * quality)
        if (
          unsupported
            ? shear > (0.09 * ties + 0.2 * quality) * (c.slab / 84)
            : moment > c.flexure * resistance * (c.slab / 84)
        ) {
          front.push(c)
          continue
        }
      }
      if (!c.walls) continue
      // An actual storey joint was already tested in its local frames.
      // Only unarticulated runs still need the inertial flex estimate.
      if (
        !c.rigidSkin &&
        (!c.below || (c.below.slab && (c.below.owner !== body.id || body.courses?.[c.floor].angle)))
      )
        continue
      const weakness =
        (c.flags & (EXPOSED | CRACK) ? 0.18 : 0) +
        (unsupported ? 0.21 : 0) +
        (1 - c.slab / 84) * 0.28
      const wrap = (c.walls & (c.walls - 1)) !== 0
      const strength = 0.24 + quality * 0.91 + (wrap ? 0.15 : 0)
      // Drift falls off towards the free end. The advancing corner folds
      // first; ties on the orthogonal return let its second face hang on.
      const compression = Math.max(0, leading)
      const head = Math.max(0, (body.max.y - c.y) / height)
      const drift = flex * head * lever * (0.48 + 2.8 * compression)
      const load =
        support * tilt * (0.34 + lever * (1.2 * compression + 1.12 * foot)) + drift + weakness
      // Prior structural weakness alone cannot crack glazing under
      // rigid motion. Require actual bending in the loaded elevation.
      if (load < strength && (!c.glass || load - weakness < FIRST_CRACK * strength)) continue
      let mask = c.walls
      if (wrap && load <= strength + 0.86) {
        // In-plane shear racks the glazing and fasteners parallel to the fall.
        mask &= Math.abs(vertical.x) > Math.abs(vertical.z) ? 12 : 3
      }
      if (load < strength) {
        for (let bits = mask & c.glass; bits; bits &= bits - 1) {
          const bit = bits & -bits
          this.craze(body, c, bit, bit < 4 ? -vertical.z : -vertical.x, 1)
        }
        continue
      }
      if (!(c.flags & CRACK)) body.dirty = true
      c.flags |= CRACK
      if (c.above?.owner === body.id && load > strength + 0.48) this.peel(body, c, mask)
      else this.shatter(body, c, mask)
    }
    // Evaluate the entire edge before letting failure expose the next row.
    // Otherwise a bottom-up traversal can unzip a whole wing in one tick.
    if (front.length) this.splitFront(body)
  }

  // Resolve one bending front before the local shear fan. They and the
  // receiver draw from the same residual kJ, never the incident speed.
  private parting(body: Compound): void {
    let peak: Patch | undefined
    for (const hit of this.impacts) {
      if (hit.cap === body && hit.joint && (!peak || hit.impulse > peak.impulse)) peak = hit
    }
    if (!peak?.joint) return
    const spent = this.wedge.parting(
      body,
      peak.joint.floor,
      peak.point,
      peak.normal,
      peak.impulse,
      peak.energy,
      this.bellows,
    )
    peak.verticalWork *= 1 - spent / peak.energy
    peak.energy -= spent
  }

  // The crushed lip may have gone to rubble. Keep the nearest surviving
  // collar on an actual incident edge, never the next occupied grid cell.
  private bend(body: Compound): void {
    let front: Patch | undefined
    let work = 0
    const tall = body.max.y - body.min.y >= 4.5 * STOREY
    for (const hit of this.impacts) {
      const c = hit.joint
      if (hit.cap !== body || !c) continue
      if (c.owner !== body.id || !c.slab) {
        hit.joint = undefined
        if (c.owner && c.owner !== body.id) continue
        const p = (body.courses?.[c.floor] ?? body).local(hit.point, this.sample)
        let best = Infinity
        for (const n of c.sides) {
          if (n.owner !== body.id || !n.slab) continue
          const d = (n.x - p.x) ** 2 + (n.z - p.z) ** 2 + (n.y - p.y) ** 2
          if (d < best) {
            best = d
            hit.joint = n
          }
        }
        const n = c.above
        if (
          n?.owner === body.id &&
          n.column &&
          !n.parted &&
          (n.x - p.x) ** 2 + (n.z - p.z) ** 2 + (n.y - p.y) ** 2 < best
        )
          hit.joint = n
      }
      if (!tall || body.hinged || !hit.joint?.slab || hit.joint.bearing || hit.joint.toe) continue
      const axial = rotate(
        body.courses?.[hit.joint.floor].inverse ?? body.inverse,
        hit.normal,
        this.offset,
      ).y
      const transverse = 1 - axial * axial
      const demand = transverse * hit.energy
      if (transverse < 0.36 || demand <= work) continue
      work = demand
      front = hit
    }
    if (!front?.joint) return
    const normal = rotate(
      body.courses?.[front.joint.floor].inverse ?? body.inverse,
      front.normal,
      this.offset,
    )
    const spent = this.wedge.cut(body, front.joint, normal, work)
    if (!spent) return
    front.verticalWork *= 1 - spent / front.energy
    front.energy -= spent
    this.rebar(body, front.point, Math.min(1.1, Math.sqrt(spent / 4200)), 0.94)
  }

  private rebar(body: Compound, p: V3, gain: number, rate: number): void {
    const { tick, effects } = this.world
    if (tick - (this.lastRebar.get(body.grid) ?? -Infinity) >= 90) {
      this.lastRebar.set(body.grid, tick)
      effects.sound('rebar', p, gain, rate)
    }
  }

  // Gather one energy budget per local contact patch, not one damage event
  // per corner or solver pass. Repeated resting support has zero new work.
  private deposit(
    body: Compound,
    p: V3,
    v: V3,
    mass: number,
    speed: number,
    work: number,
    impulse: number,
    target: number,
    bearing: V3,
    joint: Bay,
  ): void {
    if (work <= 0) return
    let i = this.impacts.length
    while (i) {
      const patch = this.impacts[i - 1]
      // Neighbouring storeys and perpendicular faces are independent
      // bearings. A shared impulse here would lever on the wrong floor.
      if (
        patch.target === target &&
        (!target || Math.abs(patch.point.y - p.y) < STOREY / 2) &&
        dot(patch.normal, bearing) > 0.95 &&
        distanceSq(patch.point, p) < BAY * BAY * 0.81
      )
        break
      i--
    }
    let hit: Patch
    if (i) hit = this.impacts[i - 1]
    else {
      hit = this.spare.pop() ?? new Patch()
      this.impacts.push(hit)
      hit.target = target
      hit.energy = hit.mass = hit.verticalWork = hit.closing = hit.impulse = 0
    }
    if (!i || speed > hit.closing) {
      copy(p, hit.point)
      copy(v, hit.velocity)
      hit.cap = body
      hit.joint = joint
      hit.closing = speed
      copy(bearing, hit.normal)
    }
    hit.mass += mass
    hit.impulse += impulse
    hit.energy += work
    if (v.y < 0) {
      const downward = Math.min(Math.max(0, bearing.y), -v.y / speed)
      hit.verticalWork += work * downward ** 2
    }
  }

  private transmit(body: Compound): void {
    const w = this.world
    let front: Patch | undefined, low: Patch | undefined, scrape: Patch | undefined
    let shearWork = 0
    for (let i = 0; i < this.impacts.length; i++) {
      const hit = this.impacts[i],
        energy = hit.energy
      const power = Math.min(3.5, Math.sqrt(energy / 1500))
      // Most of the lost work fractures the members. Only the downward
      // part can reach the bed, and the footprint stiffens under load.
      const coupling = (hit.verticalWork / energy) * (0.01 + 0.02 / (1 + energy / (60 * hit.mass)))
      const impulse = Math.min(hit.impulse, 420, Math.sqrt(2 * energy * hit.mass) * 0.4)
      hit.edgeImpulse = impulse
      hit.edgeWork = 0
      const event = w.damage.enqueue(
        {
          kind: 'kinetic',
          source: hit.cap?.id ?? body.id,
          from: hit.point,
          radius: 0.48 * BAY + 0.45 * power,
          amount: Math.min(360, 0.26 * energy),
          groundCoupling: coupling,
          direction: hit.velocity,
          impulse,
        },
        body.cause,
      )
      this.transfers.set(event, hit)
      // Vertical work deliberately excludes a wall strike. Find the
      // strongest sliding fracture separately so that a high collision
      // can vent even when it does not press down on a single deck.
      if (hit.cap && hit.mass >= 14 && energy > 650) {
        const slipSq = dot(hit.velocity, hit.velocity) - hit.closing ** 2
        const scrapeWork = Math.min(energy, 0.5 * hit.mass * slipSq)
        if (
          slipSq > 36 &&
          scrapeWork > Math.max(650, shearWork) &&
          hit.point.y > w.terrain.height(hit.point.x, hit.point.z) + BAY * 1.4
        ) {
          scrape = hit
          shearWork = scrapeWork
        }
      }
      if (hit.verticalWork >= 350 && hit.mass >= 14) {
        // Upper decks and the street may be hit in the same step. The
        // strongest airborne impact must not starve the actual landing.
        const p = hit.point
        if (p.y <= w.terrain.height(p.x, p.z) + BAY * 1.4) {
          if (!low || hit.verticalWork > low.verticalWork) low = hit
        } else if (!front || hit.verticalWork > front.verticalWork) front = hit
      } else if (i < 4) w.effects.burst('dust', hit.point, Math.max(0.3, power))
      if (w.tick - this.lastCrash > 7 && energy > 140) {
        this.lastCrash = w.tick
        w.effects.shake(hit.point, 0.65 + power)
        w.effects.sound(energy > 2400 ? 'collapse' : 'rubble', hit.point, Math.min(1, power))
      }
    }
    // Feedback merges neighbouring contacts and budgets distant ones.
    // Never suppress a different tower's first strike with a global timer.
    const landing = this.landing
    const work = landing.work
    if (work >= 350 && (!low || work >= low.verticalWork)) {
      // The solver keeps penetration for its stroke. Emit at the street
      // surface crossed, never at the submerged end of that stroke.
      const p = landing.point
      p.y = w.terrain.height(p.x, p.z)
      w.effects.burst('collapse', p, Math.min(3.5, Math.sqrt(work / 560)), landing.velocity)
    } else if (low) {
      w.effects.burst(
        'collapse',
        low.point,
        Math.min(3.5, Math.sqrt(low.verticalWork / 560)),
        low.velocity,
      )
    }
    if (scrape) {
      const { point, velocity, normal, closing } = scrape
      const slip = madd(velocity, normal, closing, this.direction)
      const strength = Math.min(3.2, Math.sqrt(shearWork / 900))
      w.effects.burst('sparks', point, strength * 0.68, slip)
      // The air escapes away from the struck face, biased along the
      // sliding joint. Keep this an upward vent, never a street impact.
      madd(slip, normal, closing * 0.68, slip)
      slip.y = 0.52 * Math.max(1, Math.hypot(slip.x, slip.z))
      w.effects.burst('collapse', point, strength, slip)
    }
    if (front && front !== scrape)
      w.effects.burst(
        'collapse',
        front.point,
        Math.min(3, Math.sqrt(front.verticalWork / 750)),
        front.velocity,
      )
    this.impacts.length = 0
  }

  // The train has already advanced and the damage wave has closed. Query
  // in wagon order against the newly indexed poses, including sleepers
  // which a moving bogie can dislodge. Never defer this hit to a later pose.
  private crossLine(rail: Rail, moving: Compound[]): void {
    const sweep = (this.stock ??= new RailSweep())
    let travel = 0
    for (const body of moving) {
      if (body.asleep) continue
      travel = Math.max(travel, length(body.velocity) + length(body.spin) * body.radius)
    }
    for (const hull of rail.hulls) {
      const car = hull.car
      if (!car.alive) continue
      const p = car.position, h = car.clearanceBox
      const pad = STEP * (travel + length(car.velocity)) + 1e-7
      const left = p.x - h.x - pad, right = p.x + h.x + pad
      const front = p.z - h.z - pad, back = p.z + h.z + pad
      const bottom = p.y - h.y - pad, top = p.y + h.y + pad
      const nearby = this.range(left, front, right, back, 0, bottom, top)
      if (nearby === this.matches && nearby.length > 1) nearby.sort(byId)
      for (const body of nearby) {
        if (
          !body.mass ||
          (nearby !== this.matches && !overlaps(body, left, right, bottom, top, front, back)) ||
          !sweep.hit(body, hull, pad)
        ) continue
        const { bay, part, normal, at, closing } = sweep
        const inv = sweep.inverseMass()
        const m = body.fixed ? Infinity : contactMass(body, at, normal)
        const mass = Math.min(part < 0 ? bay.wallMass(-part) : bay.mass, 1 / (1 / m + inv))
        let j = Math.min(closing * mass, 21 * car.mass)
        if (j < body.rollLimit) j = Math.min(j, closing / (1 / body.foldMass(at, normal) + inv))
        if (!body.cause.id && car.cause.id) body.credit(car.cause)
        body.impulse(at, scale(normal, j, this.push))
        const after = dot(car.velocity, normal) - j * inv - dot(body.velocityAt(at, this.speed), normal)
        const work = 0.5 * j * (closing + after)
        // Share one arrest bill. An infill can tear at its fixing, not
        // punch an invisible post behind a window. Concrete failure uses
        // the very same ties, collars and residual capacity as a landing.
        let local = work / 2
        if (part < 0) {
          const tear = bay.wallMass(-part) * CLIP_WORK
          if (local >= tear) this.peel(body, bay, -part)
          else if (bay.glass & -part) {
            const side = 31 - Math.clz32(-part)
            const witness = (body.courses?.[bay.floor] ?? body).local(at, this.localA)
            if (this.scorePane(body, bay, side, (3 * local) / (CLIP_WORK * PANE_MASS), witness))
              this.shatter(body, bay, -part)
          }
          local = Math.min(local, tear)
        } else {
          if (body.fixed && !body.topology) body.grid.weaken()
          const price = this.wedge.fracture(body, bay, part === SLAB, local, at)
          if (local >= price) {
            if (part === COLUMN) this.bellows.fracture(body, bay, price)
            this.breakMember(body, bay, part === SLAB, part === COLUMN, undefined, normal, closing)
            local = price
          }
        }
        this.contactCount++
        rail.strike(hull, at, scale(normal, -j, this.push), work - local, body.cause)
        if (!car.alive) break
        // A surviving car is pinned to grade. Return an unconstrained
        // rider to the roof plane, not progressively through the payload.
        // Never confer sleep: the roof can move out from under this bay.
        if (!body.fixed && !body.hinged && !body.fold && !body.knee &&
            normal.y > 0.7 && sweep.penetration > 0 &&
            (part === SLAB ? bay.slab : part === COLUMN ? bay.column : bay.walls & -part))
          body.lift(sweep.penetration / normal.y)
      }
    }
  }

  // Traffic gets hit on contact with an occupied moving cell, not on entry
  // into a tower-sized bounding sphere. Continuous overlap is not a new hit.
  private readonly vehicle = (other: BodyView): void => {
    if (
      other.kind !== 'car' &&
      other.kind !== 'boat' &&
      other.kind !== 'tank' &&
      other.kind !== 'police' &&
      other.kind !== 'prop'
    )
      return
    const body = this.activeBody,
      r = other.kind === 'prop' ? Math.min(0.8, other.radius) : other.radius
    if (body.courses) {
      for (const row of body.courses) {
        if (!row || row.min.x === Infinity) continue
        this.vehicleRange(other, body, r, row.floor)
        if (this.touching.has(other.id)) break
      }
    } else this.vehicleRange(other, body, r)
  }

  private vehicleRange(other: BodyView, body: Compound, r: number, floor?: number): void {
    const g = body.grid
    const pose = floor === undefined ? body : body.courses![floor]
    const p = pose.local(other.position, this.sample)
    const ix = Math.floor((p.x + g.halfX) / BAY),
      iz = Math.floor((p.z + g.halfZ) / BAY)
    if (ix < 0 || iz < 0 || ix >= g.spec.baysX || iz >= g.spec.baysZ) return
    for (
      let y = Math.max(floor ?? 0, Math.floor((p.y - r) / STOREY));
      y <=
      (g.spec.style === 'bridge'
        ? 0
        : Math.min(floor ?? g.spec.floors - 1, Math.floor((p.y + r) / STOREY)));
      y++
    ) {
      const c = g.cells[ix + iz * g.spec.baysX + y * g.stride]
      if (c.owner !== body.id) continue
      if (!(c.slab && Math.abs(p.y - c.y) <= r + DECK)) {
        if (!c.column) continue
        if (c.bow) {
          let close = false
          for (let sign = -1; sign <= 1; sign += 2) {
            const box = body.foldBox(c, sign)
            const q = rotate(box.inverse, sub(p, box.center, this.offset), this.offset)
            const x = Math.max(0, Math.abs(q.x) - c.width / 2),
              y = Math.max(0, Math.abs(q.y) - box.half),
              z = Math.max(0, Math.abs(q.z) - c.width / 2)
            if (x * x + y * y + z * z <= r * r) close = true
          }
          if (!close) continue
        } else if (
          p.y + r < c.y - c.legHeight + c.shortening ||
          (p.x - c.x) ** 2 + (p.z - c.z) ** 2 > (r + c.width / 2) ** 2
        )
          continue
      }
      // Traffic resolves each tyre against a moving road. Tangential
      // driving speed is not a new collision when a bridge first releases.
      // Keep overhead drops and overturned slabs in the impact path.
      if (
        other.kind === 'car' &&
        g.spec.style === 'bridge' &&
        c.slab &&
        p.y >= c.y - DECK / 2 &&
        this.normal.y < 0
      )
        return
      if (this.touching.has(other.id)) return
      this.touching.add(other.id)
      if (this.previous.has(other.id)) return
      const v = body.velocityAt(other.position, this.speed)
      sub(v, other.velocity, v)
      const speed = length(v)
      if (speed < 1.8) return
      // The engaged panel stops against a vehicle, not an infinite bed.
      // A crush impulse can spend at most the pair's relative kinetic loss.
      const at = copy(other.position, this.contact)
      const normal = scale(v, -1 / speed, this.direction)
      const m = contactMass(body, at, normal)
      const mass = Math.min(
        c.mass,
        (m * other.mass) / (m + other.mass),
        other.kind === 'prop' ? 0.3 : 12,
      )
      const impulse = mass * speed
      body.impulse(at, scale(normal, impulse, this.offset))
      this.deposit(body, at, v, mass, speed, 0.5 * impulse * speed, impulse, other.id, normal, c)
      this.contactCount++
      return
    }
  }

  // An advancing elbow can reach a wall while both ends of the post
  // still clear it. Sweep the same two oriented solids used by the ray
  // target, not an invisible shaft through the inside of the bend.
  private nextFoldProbe(body: Compound, c: Bay): FoldProbe {
    const i = this.foldCount++
    const a = this.foldProbes[i]
    const r = c.width / 2
    const pose = body.courses?.[c.floor] ?? body
    const box = body.foldBox(c, 2 * i - 1)
    pose.world(box.center, a.center)
    quatMul(box.inverse, pose.inverse, a.inverse)
    body.velocityAt(a.center, a.velocity)
    a.height = box.half * 2
    a.corner = Math.sqrt(2 * r * r + box.half * box.half)
    return a
  }

  private sweepFold(body: Compound, c: Bay, target: Compound): boolean {
    const r = c.width / 2
    for (let i = 0; i < 2; i++) {
      // Unpacked scans still form each half only on its first use.
      const a = i === this.foldCount ? this.nextFoldProbe(body, c) : this.foldProbes[i]
      if (this.sweep(body, r, a.height, a.corner, target, a.velocity, a.inverse, a.center)) return true
    }
    return false
  }

  // Probe only the leading face's travel since the last pose. An old
  // intersection behind that face does not represent new impact energy.
  private sweep(
    body: Compound,
    r: number,
    h: number,
    corner: number,
    target: Compound,
    velocity: V3,
    inverse: Quat,
    center: V3,
  ): boolean {
    // Delay writing a ray until it survives the gap tests. Keep the
    // same angular arm and sum order as velocityAt().
    const { position, postRadius: post } = target
    const dx = center.x - position.x, dy = center.y - position.y, dz = center.z - position.z
    let x = velocity.x, y = velocity.y, z = velocity.z
    if (!target.fixed) {
      const { spin, velocity: v } = target
      x -= spin.y * dz - spin.z * dy + v.x
      y -= spin.z * dx - spin.x * dz + v.y
      z -= spin.x * dy - spin.y * dx + v.z
    }
    const speedSq = x * x + y * y + z * z
    if (speedSq < 0.09) return false
    const s = Math.sqrt(speedSq)
    const travel = s * STEP + SWEEP_SKIN
    if (post && dx * dx + dy * dy + dz * dz > (post + Math.max(corner, travel)) ** 2) return false
    // Most stripped posts miss even before checking the whole bay.
    // Keep the squared gap test too: its backstroke rounds differently
    // from travel at the leading edge.
    const gap = Math.max(
      target.left - center.x,
      center.x - target.right,
      target.bottom - center.y,
      center.y - target.top,
      target.front - center.z,
      center.z - target.back,
    )
    if (gap > corner && (gap - SWEEP_SKIN) ** 2 > speedSq * STEP * STEP) return false
    const ray = this.probe,
      hit = this.hit,
      inv = 1 / s
    ray.range = travel
    set(ray.direction, x * inv, y * inv, z * inv)
    rotate(inverse, ray.direction, this.offset)
    const depth =
      r * (Math.abs(this.offset.x) + Math.abs(this.offset.z)) + h * 0.5 * Math.abs(this.offset.y)
    const o = madd(center, ray.direction, depth - s * STEP - SWEEP_SKIN, ray.origin)
    // The corner sphere can reach a neighbour behind the leading face.
    // Reject it against the short backstroke before entering its grid.
    const pad = travel + 1e-7
    if (post) {
      if (distanceSq(o, target.position) > (post + pad) ** 2) return false
    } else if (
      o.x < target.left - pad || o.x > target.right + pad ||
      o.z < target.front - pad || o.z > target.back + pad ||
      o.y < target.bottom - pad || o.y > target.top + pad
    ) return false
    hit.distance = Infinity
    hit.id = -1
    target.trace(ray, hit)
    if (hit.id < 0 || hit.distance === 0) return false
    madd(ray.origin, ray.direction, hit.distance, this.point)
    const relative = body.velocityAt(this.point, this.direction)
    sub(relative, target.velocityAt(this.point, this.offset), relative)
    if (dot(relative, hit.normal) >= -0.3) return false
    copy(this.point, this.contact)
    return true
  }

  // An exposed post on a free section has real crush travel before its
  // slab lands. Spend only the work of the stroke completed this tick;
  // the eccentric reaction is limited by the local stopping impulse.
  private crumple(
    body: Compound,
    c: Bay,
    closure: number,
    speed: number,
    normal: V3,
    lower?: Compound,
  ): number {
    const p = this.contact
    const travel = Math.min(c.stroke - c.shortening, closure)
    const force = c.crushForce
    const m = contactMass(body, p, normal)
    const effective = lower ? 1 / (1 / m + 1 / contactMass(lower, p, normal)) : m
    const work = Math.min(0.5 * effective * speed * speed, force * travel)
    const after = Math.sqrt(Math.max(0, speed * speed - (2 * work) / effective))
    const impulse = (2 * work) / (speed + after)
    this.crushImpulse += impulse * Math.max(0, normal.y)
    body.impulse(p, scale(normal, impulse, this.offset))
    if (lower) lower.impulse(p, scale(normal, -impulse, this.offset))
    // This loss has already gone into permanent stroke, not a pressure
    // wave. A light section can stop before using the whole overlap.
    if (!c.shortening) {
      // A parted toe cannot reacquire its old foundation in compress().
      c.parted = c.toe = true
      c.flags |= CRACK
      if (!c.below?.slab) this.shatter(body, c)
      body.dirty = true
    }
    body.shorten(c, c.shortening + work / force)
    this.spall(body, c, force)
    body.reweigh = true
    return work
  }

  // Losing the foundation below an already crushing shoe does not open
  // an air gap. Follow the original seat in its own moving frame, but only
  // while the actual foot still lands on it. Both islands take the impulse.
  private movingSeat(body: Compound, c: Bay, lower: Compound, seat: Bay): boolean {
    const head = body.courses?.[c.floor] ?? body
    const base = lower.courses?.[seat.floor] ?? lower
    const normal = rotate(base.rotation, up, this.direction)
    const projection = rotate(head.inverse, normal, this.offset).y
    if (projection < 0.7) return false
    const p = head.world(set(this.contact, c.x, c.y - STOREY + c.shortening, c.z), this.contact)
    const foot = base.local(p, this.localA)
    const depth = seat.y - foot.y
    const reach = seat.slab ? HALF : (seat.width + c.width) / 2
    if (depth < -0.075 || Math.abs(foot.x - seat.x) > reach || Math.abs(foot.z - seat.z) > reach)
      return false
    madd(p, normal, depth, p)
    // The bottom-up pass may already have seated a loose plate on the
    // street. A force directly through that patch goes to grade; it must
    // not drive the sheet underground and pulverise it on the next pass.
    const gap =
      !seat.column && normal.y > 0.7
        ? p.y - DECK * normal.y -
          this.world.terrain.height(p.x - DECK * normal.x, p.z - DECK * normal.z)
        : Infinity
    // As in the footprint, a rocked edge can still be seated within
    // 75 mm of the deepest corner. Spend any clearance before crushing.
    const backing = gap <= 0.075
    const closure = backing ? depth - Math.max(0, gap) : depth
    const backed = backing && closure > 0
    const seatSpeed = dot(lower.velocityAt(p, this.speed), normal)
    const speed = (backed ? 0 : seatSpeed) - dot(body.velocityAt(p, this.offset), normal)
    if (depth > DECK + Math.max(0, speed) * STEP) return false
    if (
      (lower.asleep || (backing && Math.abs(seatSpeed) < 1.8)) &&
      normal.y > 0.7 &&
      speed < 1.8
    ) {
      this.bed.seated(c, lower, p, (lower.asleep ? depth : closure) / normal.y)
    } else {
      if (speed <= 0 || depth <= 0) return false
      const travel = (backed ? closure : depth) / projection
      this.crumple(body, c, travel, speed, normal, backed ? undefined : lower)
    }
    c.impact = this.world.tick + 1
    c.impactTarget = lower.id
    this.contactCount++
    return true
  }

  // Only final poses enter the bottom-up solve. Keep their sphere tests
  // contiguous in sector bit order. A later impulse can change velocity
  // or wake a target, but it cannot move that already resolved centre.
  private prepareSolve(): void {
    const words = (this.bodies.length + 31) >>> 5
    if (this.settled.length < words) this.settled = new Int32Array(2 * words)
    else this.settled.fill(0)
    if (this.spheres.length < 4 * this.bodies.length)
      this.spheres = new Float64Array(8 * this.bodies.length)
    for (let i = 0; i < this.sites.length; i++) this.indexSettled(this.bodies[i], i)
  }

  private indexSettled(body: Compound, slot: number): void {
    this.settled = include(this.settled, slot)
    const i = slot * 4
    if (i >= this.spheres.length) {
      // New children can outgrow the scratch page during this pass.
      const larger = new Float64Array(8 * this.bodies.length)
      larger.set(this.spheres)
      this.spheres = larger
    }
    this.spheres[i] = body.position.x
    this.spheres[i + 1] = body.position.y
    this.spheres[i + 2] = body.position.z
    this.spheres[i + 3] = body.radius

    // A stripped post still occupies a whole grid bay. Both halves of
    // its bow stay within half a storey of the midpoint. Measure here,
    // not at fit(): a shoe can crush further without changing the COM.
    body.postRadius = 0
    if (body.decks || body.members.length !== 1 || body.courses) return
    const style = body.grid.spec.style
    if (style === 'bridge' || style === 'plant') return // wider shoes and flues
    const c = body.members[0]
    const shift = Math.abs(c.y - (STOREY - c.shortening) / 2 - body.centroid.y)
    body.postRadius = STOREY / 2 + c.width * Math.SQRT1_2 + shift + 1e-7
  }

  // Return the tallest possible support; keep the sweep limits alongside
  // the scratch lists. Neither the lists nor their order change mid-solve.
  private gatherContacts(body: Compound, pad: number): number {
    const list = this.candidates.bodies, supports = this.supports
    let targets = 0, seats = 0
    let ceiling = -Infinity, sweepTop = -Infinity, fixedOnly = true
    const asleep = body.asleep
    const reachPad = asleep ? 0 : pad
    const x0 = Math.floor((body.left - reachPad) / SECTOR),
      x1 = Math.floor((body.right + reachPad) / SECTOR),
      z0 = Math.floor((body.front - reachPad) / SECTOR),
      z1 = Math.floor((body.back + reachPad) / SECTOR)
    const bins = (x1 - x0 + 1) * (z1 - z0 + 1)
    const all = bins > 1 && bins >= this.bodies.length
    const bottom = body.bottom - 0.08, top = body.top + DECK
    const position = body.position, radius = body.radius, spheres = this.spheres
    const base = pad + HALF * Math.SQRT2
    const left = body.left - base, right = body.right + base
    const front = body.front - base, back = body.back + base
    const low = body.bottom - base, high = body.top + base
    const words = (this.bodies.length + 31) >>> 5
    if (this.peers.length < words) this.peers = new Int32Array(2 * words)
    const peers = this.peers
    if (!all) {
      peers.fill(0, 0, words)
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const slots = this.sectors.get(sector(x, z))?.slots
          if (!slots) continue
          const n = Math.min(words, slots.length)
          for (let j = 0; j < n; j++) peers[j] |= slots[j]
        }
      }
    }
    // Only the solved prefix and fresh children can be lower. A lift
    // or refit can still disqualify a previously solved neighbour.
    for (let j = 0; j < words; j++) {
      let bits = this.settled[j] & (all ? -1 : peers[j])
      while (bits) {
        const slot = (j << 5) + 31 - Math.clz32(bits & -bits)
        bits &= bits - 1
        const i = slot * 4
        const dx = spheres[i] - position.x,
          dy = spheres[i + 1] - position.y,
          dz = spheres[i + 2] - position.z
        const r = spheres[i + 3]
        if (dx * dx + dy * dy + dz * dz > (r + radius + 1) ** 2) continue
        const other = this.bodies[slot]
        if (
          !other.mass ||
          (!other.fixed &&
            ((asleep && (!other.asleep || !other.decks)) || (dy || other.id - body.id) >= 0))
        )
          continue
        // A resting stack must have a descending load path. Two loose leaves
        // cannot both sleep by claiming each other's upper surface.
        if (
          (other.fixed || (other.decks && (other.asleep || (body.fold && other.fold)))) &&
          other.top >= bottom &&
          (!asleep || other.bottom <= top) &&
          other.left <= body.right &&
          other.right >= body.left &&
          other.front <= body.back &&
          other.back >= body.front
        ) {
          supports[seats++] = other
          ceiling = Math.max(ceiling, other.top)
        }
        if (asleep) continue
        // Backstroke can only extend the overlap and raise its ceiling
        // up to the sphere's top. If both already hold at zero target
        // speed, neither velocity nor spin can change the answer.
        let cap = spheres[i + 1] + r
        if (cap > other.top + base || !overlaps(other, left, right, low, high, front, back)) {
          const travel = other.fixed || other.asleep
            ? 0
            : STEP * (length(other.velocity) + length(other.spin) * (r + 2 * radius + 1))
          const margin = pad + travel + HALF * Math.SQRT2
          if (!overlaps(
            other,
            body.left - margin,
            body.right + margin,
            body.bottom - margin,
            body.top + margin,
            body.front - margin,
            body.back + margin,
          )) continue
          cap = Math.min(cap, other.top + margin)
        }
        list[targets++] = other
        fixedOnly &&= other.fixed
        sweepTop = Math.max(sweepTop, cap)
      }
    }
    list.length = targets
    supports.length = seats
    // Allocation is monotone in the game. A caller can supply a catalog
    // in a different order; preserve the original per-sector ID priority.
    if (!this.ordered && !all) {
      if (seats > 1) supports.sort(byId)
      if (targets > 1) list.sort(byId)
    }
    this.sweepTop = sweepTop
    this.fixedOnly = fixedOnly
    return ceiling
  }

  private collide(body: Compound): void {
    const { terrain, tick } = this.world,
      list = this.candidates.bodies,
      supports = this.supports,
      bed = this.bed
    this.crushImpulse = 0
    bed.reset(tick)
    this.landing.reset()
    const building = body.grid.spec.style !== 'bridge'
    const speedBound = body.asleep ? 0 : length(body.velocity) + length(body.spin) * body.radius
    const supportTop = this.gatherContacts(body, 1 + STEP * speedBound)
    let sweepTop = this.sweepTop
    // A rigid stack shares one projection from storey height to world Y.
    // Bent courses and long bridge piles need their individual probes.
    let ceiling = building && !body.courses && terrain instanceof CraterField
      ? Math.max(terrain.groundCeiling, supportTop)
      : Infinity
    // Amortize packing only on large stacks. Selection preserves the
    // candidate order; support and moving-seat queries keep their lists.
    const sweeps = list.length >= 8 && body.members.length >= 8 ? this.candidates : undefined
    sweeps?.center(body.position)
    const vertical = rotate(body.inverse, down, this.normal)
    let reach = Math.abs(vertical.x) + Math.abs(vertical.z)
    const stamp = tick + 1
    const small = body.members.length <= LEAF_SIZE
    // Above both the tallest seat and every sweep's sphere cutoff, no
    // witness can contribute. Include the whole tilted footprint and
    // the furthest possible post foot. Bearing work stays unconditional.
    // A slowly turning cap cannot sweep a static neighbour until a
    // contact changes its velocity. Still test every possible bearing.
    let quiet = ceiling !== Infinity && this.fixedOnly && speedBound * speedBound < 1.2 - 1e-7
    if (ceiling !== Infinity) {
      const margin =
        0.1 +
        1e-7 -
        body.origin.y +
        Math.abs(vertical.x) * body.grid.halfX +
        Math.abs(vertical.z) * body.grid.halfZ +
        Math.max(0, -vertical.y) * STOREY
      ceiling += margin
      sweepTop += margin
      if (!quiet) ceiling = Math.max(ceiling, sweepTop)
    }
    for (const c of body.members) {
      if (c.owner !== body.id) continue
      if (c.faces && c.slab && !c.rigidSkin) {
        // Only the open joint and plastically rotated courses have
        // relative motion. Reuse this visit, even above the sweep limit.
        const lower = c.below
        if (c.walls && (!lower || lower.slab)) {
          if (lower?.owner === body.id) {
            if (body.knee && body.courses?.[c.floor].angle) this.distort(body, c, body)
          } else if (!lower || lower.owner === body.grid.spec.id) {
            if (!body.asleep) this.distort(body, c, this.roots.get(body.grid.spec.id)!)
          } else {
            const base = this.detached.get(lower.owner)!
            if (!body.asleep || !base.asleep) this.distort(body, c, base)
          }
        }
        // The sill can also leave a still-rooted ceiling behind.
        const above = c.above
        if (!body.asleep && above?.owner === body.grid.spec.id && above.walls && !above.rigidSkin)
          this.distort(this.roots.get(above.owner)!, above, body)
      }
      if (c.parted && c.column) {
        // The shoe has already done its compressive work. Its ceiling still
        // has a storey to travel when the post runs out of stroke.
        if (c.bearing) {
          this.contactCount++
          this.spall(body, c, c.capacity * (1 - 0.6 * (c.shortening / c.stroke)))
          continue
        }
        if (c.shortening >= c.stroke) {
          this.breakMember(body, c, false, true)
          continue
        }
      }
      if (-vertical.y * c.y > ceiling) continue
      const row = body.courses?.[c.floor]
      if (row) {
        if (c.bow && !c.parted && c.below?.owner === body.id) {
          if (c.shortening >= c.stroke - 1e-9) {
            this.breakMember(body, c, false, true)
            continue
          }
          if (c.shortening >= DECK / 4 && !c.vented) {
            c.vented = c.shortening
            c.flags |= CRACK | EXPOSED
            body.dirty = true
            this.shatter(body, c)
          }
        }
        rotate(row.inverse, down, vertical)
        reach = Math.abs(vertical.x) + Math.abs(vertical.z)
      }
      const height = c.legHeight - c.shortening
      let legFirst =
        c.column > 0 && (!c.slab || -vertical.y * (height - DECK) > reach * (HALF - c.width / 2))
      const seat = c.below
      if (
        legFirst &&
        building &&
        !body.hinged &&
        seat?.owner &&
        seat.owner !== body.id &&
        seat.owner !== body.grid.spec.id &&
        c.shortening < c.stroke &&
        !body.knee?.live(c)
      ) {
        let caught = false
        for (const lower of list) {
          if (lower.id !== seat.owner) continue
          caught = this.movingSeat(body, c, lower, seat)
          break
        }
        if (caught) {
          if (sweeps) sweeps.revision = -1
          continue
        }
      }
      let r = legFirst ? c.width / 2 : HALF,
        h = legFirst ? height : DECK
      const p = this.contact
      let penetration = bed.sample(
        body,
        c,
        terrain,
        supports,
        vertical,
        r,
        c.y + ((Math.sign(vertical.y) - 1) * h) / 2,
        p,
      )
      // A post can miss a ledge that catches its overhanging ceiling,
      // or vice versa. The second feature is needed only over a gap.
      if (small && c.slab && c.column && penetration < -0.08) {
        const radius = legFirst ? HALF : c.width / 2
        const depth = legFirst ? DECK : height
        const other = bed.sample(
          body,
          c,
          terrain,
          supports,
          vertical,
          radius,
          c.y + ((Math.sign(vertical.y) - 1) * depth) / 2,
          this.point,
        )
        if (other >= -0.08) {
          penetration = other
          legFirst = !legFirst
          r = radius
          h = depth
          copy(this.point, p)
        }
      }
      let side: Compound | undefined
      const v = this.speed
      if (penetration < 0 && !quiet && list.length) {
        body.world(set(this.sample, c.x, c.y - h / 2, c.z), this.center)
        body.velocityAt(this.center, v)
        const slow = v.x * v.x + v.z * v.z < 1.2
        // A bowed post sweeps two different centres, not this one.
        const bowed = legFirst && c.bow
        const corner = legFirst && !bowed ? Math.sqrt(2 * r * r + 0.25 * h * h) : SWEEP_CORNER
        let selected: Int32Array | undefined
        if (bowed) {
          this.foldCount = 0
          if (sweeps) {
            const lower = this.nextFoldProbe(body, c)
            const upper = this.nextFoldProbe(body, c)
            selected = sweeps.folded(body, lower, upper)
          }
        } else selected = sweeps?.probe(body, this.center, v, corner)
        const count = selected ? selected[0] : list.length
        for (let i = 0; i < count; i++) {
          const other = list[selected ? selected[i + 1] : i]
          if (other.position.y + other.radius < p.y - 0.1) continue
          if (slow && (other.fixed || other.asleep)) continue
          const caught = bowed
            ? this.sweepFold(body, c, other)
            : this.sweep(body, r, h, corner, other, v, row?.inverse ?? body.inverse, this.center)
          if (caught) {
            // Only the matched post foot closing on its own seat is
            // internal work. Preserve other hits, even on this same pair.
            const k = body.knee
            if (k && k.speed > 0 && other.knee === k) {
              const post = body === k.upper ? c : c.above
              const seat = post?.below
              if (
                post &&
                seat &&
                k.live(post) &&
                this.hit.part === (body === k.upper ? seat.index : post.index) &&
                Math.abs(k.lower.local(this.contact, this.offset).y - seat.y) <= DECK &&
                (this.offset.x - seat.x) ** 2 + (this.offset.z - seat.z) ** 2 <= post.width ** 2
              )
                continue
            }
            side = other
            break
          }
        }
      }
      if (!side && penetration < -0.002) {
        if (penetration >= -0.075) bed.accept()
        continue
      }
      // The impulse below can unlock side sweeps for later bays in this
      // same pass. A moving seat above already implies !fixedOnly.
      if (quiet) {
        quiet = false
        ceiling = Math.max(ceiling, sweepTop)
      }
      body.velocityAt(p, v)
      const target = side ?? bed.target
      // Two turning courses can meet before either reaches a stationary
      // ledge. Use the actual inclined plane and both angular inertias;
      // once wedged, the lower one transmits the reaction to its supports.
      const paired = !side && body.fold && target?.fold ? target : undefined
      const moving = target && !target.fixed && !paired?.asleep ? target : undefined
      if (moving) {
        // Impulses change the target's backstroke without a pose change.
        if (sweeps) sweeps.revision = -1
        sub(v, moving.velocityAt(p, this.offset), v)
      }
      const normal = side ? this.hit.normal : paired ? rotate(paired.rotation, up, this.direction) : up
      const s = Math.max(0, -dot(v, normal))
      if (!side && penetration < 0.002 && v.y > 0) continue
      this.contactCount++
      const targetId = target?.id ?? 0
      const fresh = !c.impact || c.impact < stamp - 1 || c.impactTarget !== targetId
      c.impact = stamp
      c.impactTarget = targetId
      const ground = building && !target
      if (
        (ground || small || (!c.faces && target?.fixed)) &&
        legFirst &&
        c.slab &&
        s > 4.4 &&
        !moving &&
        !body.hinged &&
        !side &&
        penetration > 0 &&
        vertical.y < -0.3 &&
        c.legHeight === STOREY &&
        c.below?.owner !== body.id &&
        !body.knee?.live(c) &&
        c.shortening < c.stroke
      ) {
        const cover = c.vented
        const work = this.crumple(body, c, penetration / -vertical.y, s, up)
        // First contact may be a millimetre before the real bite.
        if (ground && (fresh || (!cover && c.vented))) this.landing.add(p, v, c.legMass, work)
        continue
      }
      if (!side && s < 1.8 && !body.hinged && !(paired && moving)) {
        if (fresh && moving && s > 0.45) {
          const m = contactMass(body, p, normal)
          const n = contactMass(moving, p, normal)
          const j = Math.min(c.mass, (m * n) / (m + n)) * s
          body.impulse(p, scale(normal, j, this.offset))
          moving.impulse(p, scale(normal, -j, this.offset))
        }
        bed.accept()
        continue
      }
      if (!s) continue
      // One bay feeds this front. Limit its normal impulse by the
      // stopping impulse of the pair, including both eccentricities.
      // Re-sample the relative speed after the impulse: even the hinge
      // constraint then pays exactly J * (u_before + u_after) / 2.
      const m = body.fold ? body.foldMass(p, normal) : contactMass(body, p, normal)
      let effective = m
      if (moving) {
        const n = moving.fold ? moving.foldMass(p, normal) : contactMass(moving, p, normal)
        effective = 1 / (1 / m + 1 / n)
      }
      const mass = Math.min(c.mass, effective)
      const impulse = mass * s
      body.impulse(p, scale(normal, impulse, this.offset))
      if (moving) moving.impulse(p, scale(normal, -impulse, this.offset))
      if (paired && moving && body.fold) body.settleFold(p.x, p.y, p.z, penetration, moving)
      const after = body.velocityAt(p, this.push)
      if (moving) sub(after, moving.velocityAt(p, this.offset), after)
      let work = (impulse * (s - dot(after, normal))) / 2
      if (work <= 0 || s < 1.8) continue
      // The local tile can surrender at most its incident normal
      // energy. Work supplied through its restraint goes into the
      // bearing; a rigid bed instead loads the entire return.
      if (ground && fresh) this.landing.add(p, v, mass, work)
      // A keyed floor lands along a line, not at a free flying point.
      // Split work between the two concrete faces before local punching.
      const local = !target
        ? work
        : body.fold && !side
          ? work / 2
          : Math.min(work, 0.5 * impulse * s)
      if (ground && fresh && !legFirst && bed.landingStrip(body, c, terrain, this.leaf, vertical)) {
        // Compare the complete perimeter and post bill with punching the
        // loaded tile. The plate itself stays with the cheaper tear. Spend
        // the remaining normal work just once, at this ground witness.
        const peel = this.wedge.peelWork(this.leaf, c)
        if (peel < c.punchForce * DECK && peel <= local) {
          const leaf = this.takeLeaf(body)
          // Broad backing arrests the sheet through its centre. An
          // inclined girder seats at its toe first; the trailing end
          // still has to rotate down and pay for its own landing.
          const edge = c.lattice && reach * HALF > DECK
          const lost = foldLeaf(leaf, edge ? p : leaf.position, normal, this.offset)
          if (lost) this.landing.add(p, v, leaf.mass, lost)
          if (work > peel) this.deposit(leaf, p, v, mass, s, work - peel, impulse, 0, normal, c)
          continue
        }
      }
      const cost = this.wedge.fracture(body, c, !legFirst, local, p)
      work -= Math.min(local, cost)
      if (local >= cost) {
        if (!legFirst && fresh && !moving && tornLeaf(body, c, this.leaf)) {
          const peel = this.wedge.peelWork(this.leaf, c)
          if (peel <= work) {
            work -= peel
            const leaf = this.takeLeaf(body)
            if (ground) {
              // The tooth was still tied to this return as it struck.
              // Stop closure through the seam, not the whole carrier.
              // Work spent folding the leaf is not another damage pulse.
              const lost = foldLeaf(leaf, p, normal, this.offset)
              if (lost) this.landing.add(p, v, leaf.mass, lost)
            }
          }
        }
        // Only the already-debited plastic work can pump the ceiling.
        // The remaining impact energy goes to the ground or receiver.
        if (legFirst) this.bellows.fracture(body, c, cost)
        this.breakMember(body, c, !legFirst, legFirst, undefined, normal, s)
        // Exposing the ceiling after losing a shoe is a new contact.
        if (legFirst) c.impact = 0
      }
      if (body.fold && !side && !moving && local < cost) bed.accept()
      if (work <= 0) continue
      if (fresh) this.deposit(body, p, v, mass, s, work, impulse, targetId, normal, c)
      else if (!side && target?.fixed) {
        // Further closing work on the same bearing is local crushing,
        // not a second shock wave. No load can jump across a fresh hole.
        const seat = target.bearingAt(target.local(p, this.localB))
        if (!seat) continue
        target.credit(body.cause)
        if (!target.topology) target.grid.weaken()
        const plate = !!seat.slab
        const price = this.wedge.fracture(target, seat, plate, work, p)
        if (work < price) continue
        if (!plate) this.bellows.fracture(target, seat, price)
        this.breakMember(target, seat, plate, !plate, undefined, normal, s)
      }
    }
    const punched = bed.resolve(body)
    if (punched) {
      if (punched.column) this.bellows.fracture(body, punched, punched.mass * GRAVITY * DECK)
      this.breakMember(body, punched, !punched.column && !!punched.slab, !!punched.column)
    } else if (this.weighing && body.asleep) bed.capture(body)
    if (!body.asleep) {
      this.activeBody = body
      this.world.nearby(body.position, body.radius, this.vehicle, 'targets')
    }
  }

  step(): void {
    this.contactCount = this.wakes = 0
    this.advanceClips()
    if (this.dropping.size) this.advanceLinings()
    if (this.world.tick % 6 === 0) this.coolLights()
    // Quasi-static surcharge is sampled at 15 Hz. Impacts, bearing loss
    // and sustained strain still resolve on every physics step.
    this.weighing = this.world.tick % 4 === 0
    const prior = this.previous
    this.previous = this.touching
    this.touching = prior
    prior.clear()
    const terrain = this.world.terrain
    const bed = terrain instanceof CraterField ? terrain : null
    const changed = !bed || this.bedRevision !== bed.bedRevision
    for (const site of this.sites) {
      const body = site.root
      const inspect =
        changed &&
        (!bed || this.bedRevision < 0 || bed.bedChanged(this.bedRevision, site.lo, site.hi))
      if (inspect || body.topology || body.reweigh || body.grid.pending)
        this.resolveFixed(body, inspect)
    }
    // Any plate still rooted transferred its pulse to the foundation.
    // A later loss of support cannot recover that impulse.
    this.thrustCount = 0
    if (bed) this.bedRevision = bed.bedRevision
    const start = this.sites.length
    // Resolve externally cut seams before integration. Children of a contact
    // split below inherit the end-of-tick pose, never another gravity step.
    for (let i = start, n = this.bodies.length; i < n; i++) {
      const body = this.bodies[i]
      this.split(body)
      if (body.fold) body.checkFold()
      if (!body.mass || body.asleep) {
        body.knee?.release()
        continue
      }
      if (!body.hinged) continue
      const seat = body.kneeSeat()
      if (seat) {
        const lower = body.openKnee(this.world.allocateId(), seat)
        this.separate(lower, body)
        lower.checkBearing(terrain)
      } else body.checkBearing(terrain)
    }
    // All sweeps must see poses at the same time. Resolve from the ground
    // up so a sleeper can bear weight only after renewing its own support.
    const moving = this.moving
    moving.length = 0
    for (let i = start; i < this.bodies.length; i++) {
      const body = this.bodies[i]
      if (!body.mass) {
        this.index(body)
        continue
      }
      if (!body.asleep) {
        body.surcharge = 0
        // The original owner precedes its new base. Solve both at once;
        // a rejected constraint leaves both incoming fields untouched.
        const k = body.knee
        if (!k) body.advance()
        else if (k.upper === body) {
          if (!body.advanceKnee()) body.advance()
          else {
            for (const c of k.posts) {
              if (!k.live(c) || !c.shortening) continue
              if (!(c.flags & CRACK)) {
                c.flags |= CRACK | EXPOSED
                body.dirty = true
              }
              this.spall(body, c, 0)
              if (c.shortening >= c.stroke) this.breakMember(body, c, false, true)
              else if (!c.below?.slab && c.shortening > DECK / 4) this.shatter(body, c)
            }
          }
        }
        if (body.shoes.length) {
          body.compress(this.world.terrain)
          if (body.hinged) {
            const released = this.steel.pull(body, this.roots.get(body.grid.spec.id)!)
            if (released) this.rebar(body, this.steel.release, Math.min(0.8, 0.31 + 0.1 * released), 1.19)
          }
          // Feed the real closing forces back into the standing stump at
          // the same cadence as other seated loads. No sleeping-site walk.
          if (this.weighing && !body.hinged) {
            for (const c of body.shoes) {
              if (c.load && c.below?.owner === body.grid.spec.id) {
                body.grid.pending = true
                break
              }
            }
          }
        }
        this.index(body)
      }
      moving.push(body)
    }
    const rail = this.world.railway as Rail | undefined
    if (rail?.hulls) this.crossLine(rail, moving)
    moving.sort(bottomFirst)
    if (moving.length) this.prepareSolve()
    for (const body of moving) {
      const first = this.bodies.length
      this.collide(body)
      if (this.mounts.size && (body.courses || body.max.y >= body.grid.height))
        this.loadPlant(body)
      if (this.weighing) body.surcharge = 0
      if (!body.asleep) this.rack(body)
      if (this.impacts.length) {
        if (body.courses) this.parting(body)
        if (body.topology) this.bend(body)
      }
      if (body.topology || body.reweigh) {
        this.split(body)
        this.index(body)
      }
      if (this.impacts.length || this.landing.work >= 350) this.transmit(body)
      if (body.snapped) {
        this.rebar(body, body.pivot, body.fold ? 0.47 : 0.71, body.fold ? 1.13 : 1.04)
        body.snapped = false
      }
      this.indexSettled(body, this.slot.get(body)!)
      // Includes leaves torn off during collide, not just split siblings.
      for (let i = first; i < this.bodies.length; i++) {
        this.index(this.bodies[i])
        this.indexSettled(this.bodies[i], i)
      }
    }
    // Moving sills can unload several rooted rooms after the support
    // pass. Refit each affected root once, not once per broken clip.
    if (this.unloaded.size) {
      for (const root of this.unloaded) {
        root.grid.weaken()
        if (!root.topology) root.fit()
      }
      this.unloaded.clear()
    }
    this.bellows.step(this.world, this)
    if (this.weighing) {
      this.world.nearby(this.point, Infinity, this.weighRubble, 'wreckage')
      this.bed.transfer()
    }
    let write = start
    for (let i = start; i < this.bodies.length; i++) {
      const body = this.bodies[i]
      if (!body.mass) {
        this.detached.delete(body.id)
        this.slot.delete(body)
        body.knee?.release()
        continue
      }
      // Compaction preserves ID order. Move only the occupied bits;
      // the ray lists and their local indices have not changed.
      if (write !== i) {
        this.slot.set(body, write)
        for (let z = body.binZ; z <= body.lastZ; z++) {
          for (let x = body.binX; x <= body.lastX; x++) {
            const bits = this.sectors.get(sector(x, z))!.slots
            bits[i >>> 5] &= ~(1 << i)
            bits[write >>> 5] |= 1 << write
          }
        }
      }
      this.bodies[write++] = body
      if (!body.asleep) this.wakes++
    }
    this.bodies.length = write
  }
}
