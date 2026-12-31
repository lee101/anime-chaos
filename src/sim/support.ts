import { BAY, FLOOR_MASS_PER_M2, GRAVITY, STEP, STOREY } from '../core/world'
import type { BuildingSpec } from '../core/world'
import { installedPanes } from './elevation'

export const SLAB = 1,
  COLUMN = 2,
  EXPOSED = 4,
  CRACK = 8,
  INTERIOR = 16,
  GLASS = 32,
  STRIPPED = 64,
  CHARRED = 128
export const DECK = 0.28

// The boiler liner replaces a bearing shaft at every course. Damage,
// support, clearance probes and fabrication must all use its full gauge.
export const FLUE_DIAMETER = 2.5
export function isFlue(spec: BuildingSpec, ix: number, iz: number): boolean {
  if (spec.style !== 'plant') return false
  const alongX = spec.baysX >= spec.baysZ
  const across = alongX ? iz : ix,
    along = alongX ? ix : iz
  const length = alongX ? spec.baysX : spec.baysZ
  const first = length > 2 ? 1 : 0
  return across === 0 && (along === first || (length >= 4 && along === length - 2))
}

// Plastic collar rotation available before pull-out (radians).
export const YIELD_TURN = 0.024
// Fraction of the two-way negative steel developed at an unbraced edge.
export const EDGE_STEEL = 0.42
// Ultimate beam chord slope in the column-loss envelope (NIST TN 1720 §4.3).
const CHORD_LIMIT = 0.2
export const PILE = 8.8,
  PILE_WIDTH = 1.25,
  BARRIER = 0.88

// Bridge-only plastic set. Keep the direction of the reaction at yield,
// even after a neighbouring girder lets go and the load changes sign.
export const SPAN_HINGE = 256,
  SPAN_X_POS = 512,
  SPAN_Z_POS = 1024

// Distribute the spare bay between bents, not at the last abutment.
export function pierRow(ix: number, length: number): boolean {
  const last = length - 1
  if (!ix || ix === last) return true
  const gaps = Math.ceil(last / 4)
  return ix === Math.round((Math.round((ix * gaps) / last) * last) / gaps)
}

// Industrial infill in local storey coordinates. The space between lower
// and upper is either a glazing slit or clear air between lattice rails.
interface Infill {
  offset: number
  half: number
  lower: number
  upper: number
}
const lattice = { offset: 2.76, half: 0.13, lower: 0.38, upper: 2.72 }
const shutter = { offset: 2.76, half: 0.13, lower: STOREY, upper: STOREY }
const hall = { offset: 2.76, half: 0.12, lower: 1.8, upper: 2.6 }
const station = { offset: 2.76, half: 0.22, lower: 1.8, upper: 2.25 }
const gate = { offset: 2.76, half: 0.22, lower: STOREY, upper: STOREY }
const silo = { offset: 2.62, half: 0.17, lower: STOREY, upper: STOREY }

function infill(style: BuildingSpec['style'], floor: number) {
  switch (style) {
    case 'gantry':
      return lattice
    case 'plant':
      return floor ? lattice : shutter
    case 'station':
      return floor ? station : gate
    case 'hall':
      return floor ? hall : shutter
    case 'silo':
      return silo
    default:
      return null
  }
}
export const PLATE_MASS = BAY * BAY * FLOOR_MASS_PER_M2
export const FRAME_MASS = 1.28,
  PANE_MASS = 0.16

// Relative concrete contribution in the critical shear crack criterion
// (Muttoni 2008). Assume 40 mm to steel and 16 mm aggregate.
// The intact capacity stays in the game's existing plate-load units.
const PUNCH = 4.8 * PLATE_MASS * GRAVITY
const OPENING = (15 * (DECK - 0.04)) / (0.016 + 0.016)

// Each joint owns the deck ABOVE the room, its compressive leg and its own
// curtain wall. A leg with no deck is a post, never a horizontal bridge.
export class Bay {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly width: number
  readonly legStrength: number
  readonly legMass: number
  readonly legHeight: number
  readonly skin: Infill | null
  distance = 0
  deckMass: number
  readonly faces: number
  readonly installed: number
  readonly sides: Bay[] = []
  above?: Bay
  below?: Bay
  owner: number
  flags = SLAB | COLUMN
  broken = 0
  // Live panes, in the same -X,+X,-Z,+Z order as walls. GLASS only
  // signals that the room is exposed; it cannot identify an opening.
  glass: number
  slab: number
  // One reserve per shared edge. The lower address holds the +X and
  // +Z joints, so blows on opposite faces draw on the same steel.
  private bondX: number
  private bondZ: number
  column: number
  // A failed shoe leaves the severed leg attached to its own ceiling.
  parted = false
  toe = false
  // Permanent axial shortening, in metres. Parting a tie removes tension,
  // not the compressive strength of the concrete still in the joint.
  shortening: number
  // First-yield bow in the head's local frame. It follows a severed post
  // through subsequent cuts; rolling the fragment cannot reverse the set.
  bow?: { x: number; z: number; work: number; turn?: number }
  vented: number
  founded = true
  strain: number
  bearing = false
  rooted = true
  visited = 0
  // kN routed down the fixed grid, or the actual reaction of a detached
  // shoe. A shoe may still push on its own stump but cannot pull it up.
  // Give the per-pass accumulator a double slot to avoid boxing each
  // addition. The constructor assigns the unloaded value.
  load = NaN
  // Local first moments (kN m). A seated load is not part of the bay's
  // mass: it must remain with its own body if this floor is released.
  momentX: number
  momentZ: number
  seat?: { force: number; x: number; z: number }
  riseX: number
  riseZ: number
  buckling = Infinity
  private readonly ratedLoad: number
  private interlock = 1
  impact = 0
  impactTarget = 0

  constructor(
    spec: BuildingSpec,
    readonly index: number,
    readonly ix: number,
    readonly floor: number,
    readonly iz: number,
  ) {
    this.owner = spec.id
    // Set continuous quantities after field declaration. Integer field
    // initializers make V8 migrate every bay on the first fractional hit,
    // then again when the first strain, load and shortening arrive.
    this.slab = 84
    this.bondX = this.bondZ = 1
    this.shortening = this.vented = this.strain = 0
    this.load = this.momentX = this.momentZ = 0
    this.riseX = this.riseZ = 0
    this.x = (ix + 0.5 - spec.baysX / 2) * BAY
    this.z = (iz + 0.5 - spec.baysZ / 2) * BAY
    this.y = (floor + 1) * STOREY
    this.skin = infill(spec.style, floor)
    // PILE is the depth below street datum, not the height of a bent.
    this.legHeight = spec.style === 'bridge' ? PILE + (spec.baseY + this.y) : STOREY
    if (spec.style === 'bridge') {
      const pier = pierRow(ix, spec.baysX)
      this.width = PILE_WIDTH
      this.legStrength = 136
      this.column = pier ? this.legStrength : 0
      this.legMass = pier ? 32 * (this.legHeight / PILE) : 0
      this.deckMass = 38
      this.ratedLoad = GRAVITY * (this.legMass + 6 * this.deckMass)
      this.flags = pier ? SLAB | COLUMN : SLAB
      this.founded = pier
      this.faces = this.installed = this.glass = 0
      return
    }
    const core = Math.abs(this.x) <= BAY / 2 && Math.abs(this.z) <= BAY / 2
    const outside = ix === 0 || iz === 0 || ix === spec.baysX - 1 || iz === spec.baysZ - 1
    this.width = isFlue(spec, ix, iz) ? FLUE_DIAMETER : !outside ? 0.88 : floor < 2 ? 0.82 : 0.66
    this.column = this.legStrength = core ? 115 : 65
    this.legMass = core ? 7.6 : 3.1
    this.ratedLoad = GRAVITY * 1.8 * (PLATE_MASS + this.legMass + 2) * (spec.floors - floor)
    this.deckMass = PLATE_MASS + (floor === spec.floors - 1 ? 2.4 : 0)
    this.faces =
      +!ix | (+(ix === spec.baysX - 1) << 1) | (+!iz << 2) | (+(iz === spec.baysZ - 1) << 3)
    this.installed = this.glass = this.skin
      ? this.skin === hall || this.skin === station ? this.faces : 0
      : installedPanes(spec, ix, floor, iz, this.faces)
  }

  get capacity(): number {
    return Math.min(this.buckling, this.ratedLoad * (this.column / this.legStrength))
  }

  // Negative moment at the cut face of a half-bay. The transfer steel is
  // sized for a shared tributary, not an arbitrary cantilever of storeys.
  get flexure(): number {
    return (0.36 * this.ratedLoad + 0.8 * GRAVITY * PLATE_MASS) * (BAY / 2)
  }

  collarMoment(lower: Bay): number {
    const collar = Math.min(this.slab, lower.slab) / 84
    return this.flexure * (this.column / this.legStrength) * (0.48 + 0.52 * collar)
  }

  get lattice(): boolean {
    return this.skin === lattice
  }

  get rigidSkin(): boolean {
    return this.skin === lattice || this.skin === silo
  }

  get sectionForce(): number {
    // Cross girders punch only after shearing both ends of the two
    // intersecting webs (14 mm plate, 145 MPa shear yield). The weaker
    // collar welds can still unzip at their own, separate work limit.
    const intact = this.lattice ? 4 * 0.014 * DECK * 145e3 : PUNCH
    return intact * (this.slab / 84)
  }

  get punchForce(): number {
    return this.sectionForce * this.interlock
  }

  // The widest previous opening limits interlock. Independent passages
  // of the load solver cannot bill a stationary crack over and over.
  openCollar(turn: number): void {
    this.interlock = Math.min(this.interlock, 1 / (1 + OPENING * turn))
  }

  get crushForce(): number {
    return 4500 * this.width * this.width * (this.column / this.legStrength)
  }

  bond(n: Bay): number {
    if (n.ix !== this.ix) return n.ix > this.ix ? this.bondX : n.bondX
    return n.iz > this.iz ? this.bondZ : n.bondZ
  }

  drawBond(n: Bay, fraction: number): void {
    if (n.ix !== this.ix) (n.ix > this.ix ? this : n).bondX *= 1 - fraction
    else (n.iz > this.iz ? this : n).bondZ *= 1 - fraction
  }

  section(n: Bay): number {
    return Math.min(this.slab, n.slab) * this.bond(n)
  }

  get stroke(): number {
    return (this.legHeight - DECK) * (0.28 + 0.42 * (this.column / this.legStrength))
  }

  get walls(): number {
    return this.slab ? this.faces & ~this.broken : 0
  }

  get lostGlass(): number {
    return this.installed & ~this.glass
  }

  get paneY(): number {
    return this.skin ? this.y - STOREY + (this.skin.lower + this.skin.upper) / 2 : this.y - STOREY / 2
  }

  wallMass(bit: number): number {
    return FRAME_MASS + (this.glass & bit ? PANE_MASS : 0)
  }

  get mass(): number {
    let m = this.column ? this.legMass : 0
    if (this.slab) {
      m += this.deckMass
      for (let mask = this.walls; mask; mask &= mask - 1) m += this.wallMass(mask & -mask)
    }
    return m
  }

  expose(): void {
    this.flags |= EXPOSED
    for (const next of this.sides) next.flags |= EXPOSED
    if (this.above) this.above.flags |= EXPOSED
    if (this.below) this.below.flags |= EXPOSED
  }
}

// Store a free-headed run as a negative effective length so the next
// level down extends it with the same end condition.
function extend(above: number | undefined): number {
  if (above === undefined) return -2 * STOREY
  return above < 0 ? above - 2 * STOREY : above + STOREY
}

// A stripped post sheds most of its dead load along with the slabs. Euler
// compression alone can then leave it standing indefinitely. Check sway at
// collar yield too: with successive turns in the same direction the centre
// of storey i shifts by i² * pitch * turn / 2. Compare the mean displacement
// of the free run with the half-width of its last compression face.
export function swayDemand(storeys: number, width: number): number {
  return (STOREY * YIELD_TURN * (storeys + 1) * (2 * storeys + 1)) / (6 * width)
}

// Local bending mode of a rooted transfer strip. Keep the permanent
// slopes in building axes even when a second cut changes the reaction.
class EdgeChord {
  drop = 0
  slopeX = 0
  slopeZ = 0
  directionX = 0
  directionZ = 0
  speed = 0
  acceleration = 0
  pass = 0

  advance(c: Bay, pass: number): void {
    // An arrested transfer retains its set but no approach speed.
    if (this.pass !== pass - 1) this.speed = 0
    this.pass = pass
    const dv = STEP * this.acceleration
    const limit = BAY * CHORD_LIMIT * Math.min(1, c.strain)
    const travel = Math.min(limit - this.drop, STEP * (this.speed + dv / 2))
    this.drop += travel
    this.speed = this.drop < limit ? this.speed + dv : 0
    this.slopeX += this.directionX * travel / BAY
    this.slopeZ += this.directionZ * travel / BAY
    // Measure the chord toward the lost support at each receiving
    // column, not the net roll of the unsupported plate. In a two-span
    // strip the latter can vanish while both collars are opening.
    if (travel > 0) {
      for (const n of c.sides) {
        if (n.owner === c.owner && n.slab && n.bearing) n.openCollar(this.drop / BAY)
      }
    }
  }
}

function turn(a: Bay, b: Bay, c: Bay): number {
  return (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x)
}

function byIndex(a: Bay, b: Bay): number {
  return a.index - b.index
}

function axialDemand(weight: number, capacity: number, eccentricity: number): number {
  return (weight / capacity) * (1 + (0.23 * eccentricity) / BAY)
}

// Monotone chain, sorted by row then column. Handles both a single pier
// and a collinear strip. Return distance beyond the bearing footprint.
function overhang(
  legs: Bay[],
  hull: Bay[],
  x: number,
  z: number,
  foot?: { x: number; z: number },
): number {
  if (legs.length === 1)
    return Math.max(0, Math.hypot(x - legs[0].x, z - legs[0].z) - legs[0].width / 2)
  legs.sort(byIndex)
  let n = 0
  for (let pass = 0; pass < 2; pass++) {
    const start = n
    for (let i = 0; i < legs.length; i++) {
      const c = legs[pass ? legs.length - 1 - i : i]
      while (n >= start + 2 && turn(hull[n - 2], hull[n - 1], c) <= 0) n--
      hull[n++] = c
    }
    n--
  }
  let outside = n === 2,
    nearest = Infinity
  for (let i = 0; i < n; i++) {
    const a = hull[i],
      b = hull[(i + 1) % n]
    const dx = b.x - a.x,
      dz = b.z - a.z,
      u = x - a.x,
      v = z - a.z
    if (dx * v < dz * u) outside = true
    const t = Math.min(1, Math.max(0, (u * dx + v * dz) / (dx * dx + dz * dz)))
    const gap = Math.hypot(u - t * dx, v - t * dz) - 0.32
    if (gap >= nearest) continue
    nearest = gap
    if (foot) {
      foot.x = a.x + t * dx
      foot.z = a.z + t * dz
    }
  }
  return outside ? Math.max(nearest, 0) : 0
}

interface SpanReaction {
  seat: Bay
  web: boolean
  force: number
  x: number
  z: number
}

/** Fixed building-local address space, shared even after a split. Owner 0
 * means all of this joint's material has left the structural simulation. */
export class StructureGrid {
  firstRoom = 0
  readonly cells: Bay[] = []
  // Four independent fixing strengths at each address. A single page
  // follows the grid through splits, not thousands of four-float views.
  readonly panels: Float32Array
  // Only grids with a subcritical strike need fractional pane reserves.
  // Ownership changes keep the same panel addresses, including at corners.
  private glazing?: Float32Array
  // Per bay: faces with a retained fracture, positive ends (+Z on X
  // walls, +X on Z walls), then head rather than sill. First contact
  // sets the corner in material space, independent of the current owner.
  crazing?: Uint16Array
  readonly stride: number
  readonly halfX: number
  readonly halfZ: number
  readonly height: number
  readonly footings: Bay[] = []
  private readonly order: Bay[] = []
  private readonly ends: number[] = []
  private readonly legs: Bay[] = []
  private readonly hull: Bay[] = []
  private readonly queue: Bay[] = []
  private cutFloors?: Uint8Array
  // At constant demand only the overloaded joints advance. A moving
  // seat or a yielding two-span mechanism needs a new equilibrium.
  private readonly loaded: Bay[] = []
  private readonly increments: number[] = []
  // Only a yielding concrete transfer strip needs a chord history.
  private sag?: Map<Bay, EdgeChord>
  private pass = 0
  readonly sagging: Bay[] = []
  private active = 0
  private changingLoad = false
  // Governing face of the current girder, consumed before routing the next one.
  private spanFace?: Bay
  // Closing impulses on torn webs, distinct from parked rubble. Retain
  // through any re-flood in this pass, never through a second time step.
  private reactions?: SpanReaction[]
  // The head collar only carries a suspended leg once its plate has
  // found a stable load path, not while that plate is tearing loose.
  private readonly suspended: Bay[] = []
  private transferFaces = 0
  readonly yielding: Bay[] = []
  private epoch = 0
  pending = false
  cracked = false
  failed: Bay | null = null
  crease: Bay | null = null
  punched: Bay | null = null
  swayAxis?: 'x' | 'z'
  loose = 0

  constructor(readonly spec: BuildingSpec) {
    this.stride = spec.baysX * spec.baysZ
    const slots = spec.style === 'bridge' ? 0 : this.stride * spec.floors * 4
    this.panels = new Float32Array(slots).fill(25)
    this.halfX = (spec.baysX * BAY) / 2
    this.halfZ = (spec.baysZ * BAY) / 2
    this.height = spec.floors * STOREY
    for (let y = 0; y < spec.floors; y++) {
      for (let z = 0; z < spec.baysZ; z++) {
        for (let x = 0; x < spec.baysX; x++) {
          const i = this.cells.length,
            c = new Bay(spec, i, x, y, z)
          this.cells.push(c)
          if (x) this.tie(c, this.cells[i - 1])
          if (z) this.tie(c, this.cells[i - spec.baysX])
          if (y) {
            c.below = this.cells[i - this.stride]
            c.below.above = c
          } else if (c.column) this.footings.push(c)
        }
      }
    }
  }

  // Before the first wound the unbroken frame takes the straight axial
  // path. A viewer probe must not start a load pass or advance any yield.
  postReaction(c: Bay): number {
    if (!c.column || c.parted || c.owner !== this.spec.id) return 0
    if (this.ends.length || this.spec.style === 'bridge') return c.bearing ? c.load : 0
    let force = 0
    for (let bay: Bay | undefined = c; bay; bay = bay.above) force += bay.mass * GRAVITY
    return force
  }

  paneStrength(panel: number): number {
    return this.glazing?.[panel] ?? 3
  }

  scorePane(panel: number, damage: number): number {
    const remaining = this.paneStrength(panel) - damage
    if (remaining <= 0) return 0
    const glazing = this.glazing ??= new Float32Array(this.panels.length).fill(3)
    glazing[panel] = remaining
    return glazing[panel]
  }

  private tie(a: Bay, b: Bay): void {
    a.sides.push(b)
    b.sides.push(a)
  }

  // Bottom-up flood. Only upward compression and deck-to-deck shear are
  // load paths. In particular, never hang a loose lower room from the roof.
  private reach(): void {
    const { order, ends, spec } = this,
      epoch = ++this.epoch
    // A high breach doesn't change the horizontal flood on the floors
    // below. Emit each complete diaphragm in its exact BFS order (+X
    // before +Z), abandoning the prefix on the first missing room.
    // A severed tie can break this order even with every slab present.
    const { cells, stride } = this
    const { baysX, baysZ } = spec
    let count = 0
    ends.length = 0
    for (let floor = 0; floor < cells.length; floor += stride) {
      const end = floor + stride
      if (!this.cutFloors?.[floor / stride]) {
        const start = count
        diagonal: for (let d = 0; d < baysX + baysZ - 1; d++) {
          const last = Math.min(d, baysZ - 1)
          for (let z = Math.max(0, d + 1 - baysX); z <= last; z++) {
            const c = cells[floor + d + z * (baysX - 1)]
            if (c.owner !== spec.id || !c.slab) break diagonal
            order[count++] = c
          }
        }
        if (count - start === stride) {
          ends.push(count)
          continue
        }
        count = start
      }
      for (let index = floor; index < end; index++) {
        const seed = cells[index]
        if (seed.owner !== spec.id || seed.visited === epoch) continue
        const start = count
        seed.visited = epoch
        order[count++] = seed
        for (let i = start; i < count; i++) {
          const c = order[i]
          if (!c.slab) continue
          for (const n of c.sides) {
            if (n.owner !== spec.id || !n.slab || n.visited === epoch) continue
            n.visited = epoch
            order[count++] = n
          }
        }
        ends.push(count)
      }
    }
    this.bearings()
  }

  // Losing a shoe cannot split a diaphragm. Walk the existing patches
  // bottom-up again, without another flood over all their lateral ties.
  private bearings(): void {
    const { order, spec } = this
    let start = 0
    this.loose = 0
    for (const end of this.ends) {
      let rooted = false
      for (let i = start; i < end; i++) {
        const c = order[i]
        c.bearing =
          !!c.column &&
          !c.parted &&
          (c.below ? c.below.owner === spec.id && c.below.rooted : c.founded)
        rooted ||= c.bearing
      }
      for (let i = start; i < end; i++) order[i].rooted = rooted
      if (!rooted) this.loose += end - start
      start = end
    }
    this.reload(start)
  }

  pressSpan(contact: SpanReaction): void {
    // The fixed pass reads the previous step before any moving body
    // advances, so these contact records need neither a copy nor a pool.
    (this.reactions ??= []).push(contact)
    this.pending = true
  }

  // Strain and changing reactions need a fresh load pass, not a new
  // connectivity flood. Each patch still routes in the original order.
  private reload(count: number): void {
    const { order, spec } = this
    this.changingLoad = false
    for (let i = 0; i < count; i++) {
      const c = order[i]
      const seat = c.seat
      c.load = c.mass * GRAVITY + (seat?.force ?? 0)
      const shoe = c.above
      if (seat || shoe?.parted) this.changingLoad = true
      if (shoe?.parted && shoe.bearing && shoe.owner !== spec.id) c.load += shoe.load
      c.momentX = seat?.x ?? 0
      c.momentZ = seat?.z ?? 0
    }
    if (!this.reactions) return
    for (const { seat, web, force, x, z } of this.reactions) {
      if (seat.owner !== spec.id || !seat.slab || !seat.rooted || (web && !seat.bearing)) continue
      seat.load += force
      seat.momentX += force * x
      seat.momentZ += force * z
    }
  }

  // Consume a live edge from a.sides. The caller re-partitions the affected
  // rooted floor or moving compound after all cuts in the same contact.
  severTie(a: Bay, b: Bay): void {
    this.cutFloors ??= new Uint8Array(this.spec.floors)
    this.cutFloors[a.floor] = 1
    const side = b.ix < a.ix ? 0 : b.ix > a.ix ? 1 : b.iz < a.iz ? 2 : 3
    a.broken |= 1 << side
    b.broken |= 1 << (side ^ 1)
    const ia = a.sides.indexOf(b),
      ib = b.sides.indexOf(a)
    a.sides.copyWithin(ia, ia + 1)
    b.sides.copyWithin(ib, ib + 1)
    a.sides.pop()
    b.sides.pop()
    a.flags |= CRACK | EXPOSED
    b.flags |= CRACK | EXPOSED
  }

  // The edge girders rely on the transverse diaphragm for restraint.
  // A short opening between braced panels isn't a free-standing strip.
  private spanBraced(c: Bay): boolean {
    for (const n of c.sides) {
      if (n.iz !== c.iz && n.slab && n.owner === this.spec.id) return true
    }
    return false
  }

  // A diaphragm can lend shear to another lane, but it isn't a second
  // longitudinal web. A yielding parent also sheds load to sound paths.
  private spanStiffness(c: Bay, parent: Bay): number {
    const web = c.iz === parent.iz ? 1 : 0.6
    const shoe = parent.bearing ? parent.column / parent.legStrength : 1
    return web * shoe * c.section(parent) * (1 - 0.55 * Math.min(1, parent.strain))
  }

  private spanDemand(c: Bay): number {
    const { spec } = this
    const braced = spec.baysZ === 1 || this.spanBraced(c)
    let stiffness = 0,
      left = 0,
      right = 0,
      freeRun = false
    for (const n of c.sides) {
      if (!n.slab || n.owner !== spec.id) continue
      if (n.distance < c.distance) stiffness += this.spanStiffness(c, n)
      if (n.iz !== c.iz) continue
      if (!braced && !n.bearing && !this.spanBraced(n)) freeRun = true
      // Only a watershed has opposing reactions. Do not count the free
      // end of a cantilever as another support after the first tear.
      if (n.distance > c.distance) continue
      if (n.ix < c.ix) left = 1 + n.distance
      else right = 1 + n.distance
    }

    // Between a keyed heel and a sliding joint the positive bending peak
    // is 9wL²/128 (9/16 of the simply supported value). Use the two arms
    // at the watershed; elsewhere the routed negative moment governs.
    const sag = (9 * left * right) / 32
    const weight = GRAVITY * c.deckMass
    const limit = freeRun ? 0.9 : braced ? 2.5 : 2.1
    let peak = 0
    this.spanFace = undefined
    for (const n of c.sides) {
      if (!n.slab || n.owner !== spec.id || n.distance >= c.distance) continue
      const fraction = this.spanStiffness(c, n) / stiffness
      const share = c.load * fraction
      const mx = c.momentX * fraction,
        mz = c.momentZ * fraction
      const dx = (c.x - n.x) * share,
        dz = (c.z - n.z) * share
      n.load += share
      n.momentX += mx + dx
      n.momentZ += mz + dz

      // Check the actual face carrying this share, including the lever
      // of any load that turned a corner on its way to the bent.
      const hog = Math.hypot(mx + dx / 2, mz + dz / 2) / (weight * BAY)
      const bending = n.iz === c.iz ? Math.max(hog, sag) : hog
      const section = 0.3 + c.section(n) / 120
      const use = Math.max(bending / limit, share / (2.6 * weight)) / section
      if (use > peak) {
        peak = use
        this.spanFace = n
      }
    }
    return peak
  }

  // Shed the incoming reaction loading the failed axis, not the back
  // span counterbalancing it. A direct overload must crush the pile.
  private seatFace(c: Bay, bank: boolean): Bay | undefined {
    if (!c.slab || c.mass * GRAVITY + (c.seat?.force ?? 0) > c.capacity) return
    const axial = c.load / c.capacity
    const roll = Math.abs(c.momentZ) / (2.5 * GRAVITY * c.deckMass * BAY)
    const pitch = bank ? Math.abs(c.momentX) / (c.capacity * PILE_WIDTH) : 0
    let face: Bay | undefined
    let worst = 0
    for (const n of c.sides) {
      if (n.owner !== this.spec.id || !n.slab || n.bearing) continue
      let stiffness = 0
      for (const leg of n.sides) {
        if (leg.owner === this.spec.id && leg.slab && leg.bearing)
          stiffness += this.spanStiffness(n, leg)
      }
      const fraction = this.spanStiffness(n, c) / stiffness
      let reaction = n.load
      if (pitch > axial && pitch > roll)
        reaction = (n.momentX + (n.x - c.x) * n.load) * Math.sign(c.momentX)
      else if (roll > axial) reaction = (n.momentZ + (n.z - c.z) * n.load) * Math.sign(c.momentZ)
      const demand = reaction * fraction
      if (demand > worst) {
        face = n
        worst = demand
      }
    }
    return face
  }

  // A girder cannot transfer load to the other end of a canal through
  // arbitrarily many surviving ties. Route each patch's weight back down
  // its shortest live paths. Fatigue one shear front at a time, then
  // reflood before another front can claim the same tributary.
  private assessSpan(): void {
    const { order, queue, legs, spec } = this
    let start = 0
    for (const end of this.ends) {
      if (!order[start].rooted) {
        start = end
        continue
      }
      legs.length = queue.length = 0
      let weight = 0,
        mx = 0,
        mz = 0
      for (let i = start; i < end; i++) {
        const c = order[i]
        weight += c.load
        mx += c.x * c.load + c.momentX
        mz += c.z * c.load + c.momentZ
        c.distance = c.bearing ? 0 : -1
        if (c.bearing) {
          legs.push(c)
          queue.push(c)
        }
      }
      const gap = overhang(legs, this.hull, mx / weight, mz / weight)
      let oneBent = true
      for (const leg of legs) if (leg.ix !== legs[0].ix) oneBent = false
      // A tied pair of bank piles can resist some negative moment.
      // Check the actual reactions below; don't let a whole abutment
      // roll into the canal because one slab projects past its centre.
      const bank = oneBent && legs.length > 1 && (!legs[0].ix || legs[0].ix === spec.baysX - 1)
      const tipping = !bank && gap > 0 && (oneBent || gap > BAY / 2)
      for (let i = 0; i < queue.length; i++) {
        const c = queue[i]
        if (!c.slab) continue
        for (const n of c.sides) {
          if (!n.slab || n.owner !== spec.id || n.distance !== -1) continue
          n.distance = c.distance + 1
          queue.push(n)
        }
      }
      let torn: Bay | undefined
      let worst = 1
      for (let i = queue.length - 1; i >= 0; i--) {
        const c = queue[i]
        let use: number
        let face: Bay | undefined
        let keyed = 0
        if (!c.bearing) {
          use = this.spanDemand(c)
          // A fresh cantilever rolls with its toe, but a plastic hinge
          // already opening when the opposite support lets go can tear
          // first. Recheck its redistributed demand before committing
          // the entire bent to a roll.
          if (tipping && !(c.flags & SPAN_HINGE)) continue
          face = this.spanFace
          // The expansion strip is on the -X face of every bent. On
          // the fixed side the haunch and its diagonal ties have to
          // unfold too. A sound heel can retain a short projecting bay
          // if the next section tears first and unloads it.
          if (face?.bearing && face.ix < c.ix)
            keyed = (face.column / face.legStrength) * (Math.min(c.slab, face.slab) / 84)
          // A lone bent has no back span to develop continuity. Short
          // balanced wings can still stand on their own hogging steel.
          if (oneBent) use *= 1.36
        } else if (tipping) {
          use = (1.35 + gap / BAY) * ((c.load * legs.length) / weight)
        } else {
          // Across the road there is only a cap, not a continuous
          // longitudinal girder. A missing outside pile twists the next
          // seat even when the total axial capacity is still adequate.
          const flexure = 2.5 * GRAVITY * c.deckMass * BAY
          use = Math.max(
            c.load / c.capacity,
            Math.abs(c.momentZ) / flexure,
            bank ? Math.abs(c.momentX) / (c.capacity * PILE_WIDTH) : 0,
          )
          if (bank && c.momentX > 0 && c.load <= c.capacity && Math.abs(c.momentZ) <= flexure)
            keyed = (c.column / c.legStrength) * (c.slab / 84)
          if (!(c.flags & CRACK) && Math.abs(c.momentX) > flexure) {
            c.flags |= CRACK
            if (c.momentX > 0) c.flags |= SPAN_X_POS
            this.cracked = true
          }
        }
        if (use <= 1) continue
        // A web restrained on both sides opens more slowly than the
        // exposed outer girder. Losing a tie changes that restraint now.
        let ties = 0
        for (const n of c.sides) {
          if (n.iz !== c.iz && n.owner === spec.id && n.slab) ties++
        }
        // Staggered web stiffeners and surviving ties absorb plastic
        // work, not additional static load. Only an overload advances.
        const rib = (c.ix + c.iz) & 1
        const restraint = (1 + 0.34 * ties + 0.26 * rib) * (1 + 1.6 * keyed)
        const rate = (1.4 + 4 * Math.min(3, use - 1)) / restraint
        const failed = this.strain(c, rate)
        if (c.strain >= 0.45 && !(c.flags & SPAN_HINGE)) {
          c.flags = (c.flags & ~(SPAN_X_POS | SPAN_Z_POS)) | SPAN_HINGE
          const dx = c.momentX || (face ? c.x - face.x : 0)
          const dz = c.momentZ || (face && face.iz !== c.iz ? c.z - face.z : c.z)
          if (dx > 0) c.flags |= SPAN_X_POS
          if (dz > 0) c.flags |= SPAN_Z_POS
        }
        if (
          failed &&
          (!this.failed ||
            c.strain > this.failed.strain ||
            (c.strain === this.failed.strain && use > worst))
        ) {
          worst = use
          this.failed = c
          torn = face
        }
      }
      const failed = this.failed
      if (failed) {
        // Keep the far shoe in compression until the redistributed
        // reaction actually pulls it off the bed.
        if (tipping && failed.bearing) failed.parted = failed.toe = true
        else {
          if (failed.bearing) torn = this.seatFace(failed, bank)
          if (torn) {
            this.severTie(failed, torn)
            // The next key inherits a yielded joint, not a ruptured one.
            failed.strain = 0.45
          } else failed.parted = true
        }
        this.cracked = true
        this.reach()
        return
      }
      start = end
    }
  }

  // Length of the post run without a transverse bent. A floor tied back
  // into the frame braces the run; a free head has twice the effective
  // length of a pinned one. Never penalise a purpose-built narrow frame.
  private brace(leg: Bay, singleX: boolean, singleZ: boolean): void {
    const above = leg.above
    const next = above?.owner === this.spec.id && above.bearing ? above : null
    leg.riseX = singleX ? extend(next?.riseX) : 0
    leg.riseZ = singleZ ? extend(next?.riseZ) : 0
    const span = Math.max(Math.abs(leg.riseX), Math.abs(leg.riseZ))
    leg.buckling = Infinity
    if (span <= 2 * STOREY) return
    // Euler limit, cracked reinforced concrete E = 14 GPa, I = b⁴/12.
    leg.buckling =
      (((Math.PI ** 2 * 14e6) / 12) * leg.width ** 4 * (leg.column / leg.legStrength)) / span ** 2
  }

  // A line of posts rolls together only if none is tied back above.
  // A positive effective length ends at a brace, not a free head.
  private sway(axis: 'riseX' | 'riseZ'): number {
    let demand = Infinity
    for (const leg of this.legs) {
      const run = leg[axis]
      if (run >= 0) return 0
      // A scored free shaft has lost bearing width as well as area.
      const width = leg.width * Math.sqrt(leg.column / leg.legStrength)
      demand = Math.min(demand, swayDemand(-run / (2 * STOREY), width))
    }
    return demand
  }

  private strain(c: Bay, rate: number): boolean {
    this.pending = true
    const increment = STEP * rate
    if (!this.changingLoad && this.spec.style !== 'bridge') {
      this.loaded[this.active] = c
      this.increments[this.active++] = increment
    }
    return this.deform(c, increment)
  }

  private deform(c: Bay, increment: number): boolean {
    const before = c.strain
    c.strain += increment
    if (!(c.flags & CRACK)) {
      c.flags |= CRACK
      this.cracked = true
    }
    if (before < 0.45 && c.strain >= 0.45) {
      this.yielding.push(c)
      const upper = c.above
      if (upper?.owner === this.spec.id && upper.column) upper.flags |= CRACK | EXPOSED
      this.cracked = true
    }
    return c.strain >= 1
  }

  // A scored column or opening collar attracts less of the load being
  // diverted around a cut. The tributary's own weight still has to pass.
  private stiffness(c: Bay, n: Bay): number {
    return c.section(n) * (n.bearing ? n.column / n.legStrength : 1)
  }

  // Only the unspent axial reserve within one intact tie can relieve a
  // local buckle. A sound floor elsewhere in the patch isn't a parallel
  // support for this post. Keep the tie's own bending limit as a ceiling.
  private kneeDemand(leg: Bay): number {
    let limit = leg.capacity
    for (const n of leg.sides) {
      if (n.owner !== this.spec.id || !n.slab || !n.bearing) continue
      const spare = n.capacity - n.load
      if (spare <= 0) continue
      // As in transfer(), the loaded face is half a bay from the post.
      limit += Math.min(spare, (leg.flexure * this.stiffness(leg, n)) / (84 * (BAY / 2)))
    }
    return leg.load / limit
  }

  // A two-span mechanism needs a hinge on BOTH arms of the same frame.
  // The opposite bar must still reach a restrained joint, not just an
  // adjacent slab with a route around a corner. Return kN m of relief
  // at each cut face; the paired vertical components cannot take torsion.
  private tiedMoment(c: Bay, n: Bay, stiffness: number): number {
    const dx = c.ix - n.ix,
      dz = c.iz - n.iz
    const arm = BAY / 2
    const eccentric = c.momentX * dx + c.momentZ * dz
    const gravity = c.load * arm
    // In share * moment > flexure * section/84 the face section cancels.
    const yieldMoment = (c.flexure * stiffness) / 84
    if ((gravity + eccentric) * (n.column / n.legStrength) <= yieldMoment) return 0
    for (const p of c.sides) {
      if (p.ix !== c.ix + dx || p.iz !== c.iz + dz) continue
      if (!p.bearing || !p.slab || p.owner !== c.owner) break
      if ((gravity - eccentric) * (p.column / p.legStrength) <= yieldMoment) break

      // Even at zero initial opening the next step can develop thrust.
      this.changingLoad = true
      if (!c.strain || c.strain >= 1) return 0
      // NIST TN 1720, ch. 4: for ~6 m arms, first peak at ~0.02
      // chord slope, thrust lost at about one beam depth, bar fracture
      // at 0.18–0.20. Map the joint's permanent set onto that envelope.
      // The last tenth spends the fractured section, not a fresh tie.
      const slope = CHORD_LIMIT * c.strain
      const depth = 0.08 * BAY
      const thrust =
        slope < 0.08
          ? 0.5 * Math.min(3 * slope, 0.08 - slope)
          : Math.min(slope - 0.08, 5 * (CHORD_LIMIT - slope))
      const steel = Math.min(
        this.stiffness(c, n) * Math.max(0, 1 - n.strain),
        this.stiffness(c, p) * Math.max(0, 1 - p.strain),
      )
      // Infer limiting axial force from M / effective steel lever.
      // Its vertical component is T times the small chord slope.
      const force = (Math.min(c.flexure, n.flexure, p.flexure) * steel) / (84 * 0.85 * depth)
      return force * thrust * arm
    }
    return 0
  }

  edgeDrop(c: Bay, x: number, z: number): number {
    const chord = this.sag?.get(c)
    return chord ? chord.drop + x * chord.slopeX + z * chord.slopeZ : 0
  }

  // A proportional cutback of the tributary load by 1/use puts the
  // governing joint at capacity. Only the excess can accelerate the
  // strip. This estimates travel at the curtains and rotation at their
  // supports, not another impulse on the balanced compression path.
  private bendEdge(c: Bay, use: number, stiffness: number): void {
    const history = this.sag ??= new Map<Bay, EdgeChord>()
    let chord = history.get(c)
    if (!chord) {
      chord = new EdgeChord()
      history.set(c, chord)
    }
    // Weight each chord slope by its actual share of the reaction.
    // Opposed arms cancel roll; one arm projects beyond the lost post.
    let x = 0, z = 0
    for (const n of c.sides) {
      if (n.owner !== c.owner || !n.slab || n.distance >= c.distance) continue
      const share = this.stiffness(c, n) / stiffness
      x += (c.ix - n.ix) * share
      z += (c.iz - n.iz) * share
    }
    chord.directionX = x
    chord.directionZ = z
    chord.acceleration = GRAVITY * (1 - 1 / use)
    this.sagging.push(c)
    chord.advance(c, this.pass)
  }

  // Route a cut diaphragm down its actual ties. Flood distance orients
  // each path once. Translate both first moments across the joint; an
  // elbow in the path must not reset the lever arm to half a bay.
  private transfer(start: number, end: number, stable: boolean): Bay | null {
    const { queue, order, spec } = this
    queue.length = 0
    for (let i = start; i < end; i++) {
      const c = order[i]
      c.distance = c.bearing ? 0 : -1
      if (c.bearing) queue.push(c)
    }
    for (let i = 0; i < queue.length; i++) {
      const c = queue[i]
      for (const n of c.sides) {
        if (n.owner !== spec.id || !n.slab || n.distance !== -1) continue
        n.distance = c.distance + 1
        queue.push(n)
      }
    }
    let worst = 1
    let failed: Bay | null = null
    for (let i = queue.length - 1; i >= 0; i--) {
      const c = queue[i]
      if (c.bearing) break
      let stiffness = 0,
        ties = 0
      for (const n of c.sides) {
        if (n.owner !== spec.id || !n.slab) continue
        ties++
        if (n.distance < c.distance) stiffness += this.stiffness(c, n)
      }
      // Losing the return as well as the leg leaves only one strip of
      // developed steel. A purpose-built one-way frame is not a torn corner.
      const oneWay = ties === 1 && spec.baysX > 1 && spec.baysZ > 1
      const flexure = c.flexure * (oneWay ? EDGE_STEEL : 1)
      let use = 0,
        faces = 0
      let reliefX: number | undefined, reliefZ: number | undefined
      for (let j = 0; j < c.sides.length; j++) {
        const n = c.sides[j]
        if (n.owner !== spec.id || !n.slab || n.distance >= c.distance) continue
        const section = c.section(n)
        const fraction = this.stiffness(c, n) / stiffness
        const dx = (c.x - n.x) * c.load,
          dz = (c.z - n.z) * c.load
        const moment = Math.hypot(c.momentX + dx / 2, c.momentZ + dz / 2) * fraction
        const limit = flexure * (section / 84)
        let demand = moment / limit
        if (stable && demand > 1 && n.bearing && ties > 1 && !c.skin) {
          const relief =
            n.ix !== c.ix
              ? (reliefX ??= this.tiedMoment(c, n, stiffness))
              : (reliefZ ??= this.tiedMoment(c, n, stiffness))
          if (relief) {
            const mx = (c.momentX + dx / 2) * fraction - (c.ix - n.ix) * relief
            const mz = (c.momentZ + dz / 2) * fraction - (c.iz - n.iz) * relief
            demand = Math.hypot(mx, mz) / limit
          }
        }
        // A strip with no independent return fails across its section.
        // With a return, break at the governing face and reroute first.
        if (ties > 2 && demand > use) faces = 0
        if (ties <= 2 || demand >= use) faces |= 1 << j
        use = Math.max(use, demand)
        n.load += c.load * fraction
        n.momentX += (c.momentX + dx) * fraction
        n.momentZ += (c.momentZ + dz) * fraction
      }
      // Once the bearing line itself yields, its rotating upper block
      // carries the deck. Do not also cut that block loose in mid-air.
      if (!stable) continue
      if (use <= 1) {
        if (c.column && !c.parted) this.suspended.push(c)
      } else {
        const broken = this.strain(c, 1.5 + Math.min(12, (use - 1) * 5))
        if (!c.skin) this.bendEdge(c, use, stiffness)
        if (broken && use > worst) {
          worst = use
          failed = c
          this.transferFaces = faces
        }
      }
    }
    return failed
  }

  // A complete diaphragm with a sound post at every address needs
  // neither a support hull nor a lateral transfer queue. Check the same
  // eccentric axial limit before committing any reaction to the next row.
  private direct(start: number, end: number): boolean {
    const { order } = this
    let weight = 0,
      mx = 0,
      mz = 0,
      capacity = 0,
      bx = 0,
      bz = 0
    for (let i = start; i < end; i++) {
      const c = order[i]
      if (
        !c.bearing ||
        !c.slab ||
        c.column !== c.legStrength ||
        c.riseX ||
        c.riseZ ||
        c.seat?.force ||
        c.momentX ||
        c.momentZ
      )
        return false
      const limit = c.capacity
      if (c.load > limit) return false
      weight += c.load
      mx += c.load * c.x
      mz += c.load * c.z
      capacity += limit
      bx += limit * c.x
      bz += limit * c.z
    }
    const eccentric = Math.hypot(bx / capacity - mx / weight, bz / capacity - mz / weight)
    if (axialDemand(weight, capacity, eccentric) > 1) return false
    for (let i = start; i < end; i++) {
      const c = order[i]
      if (c.below) c.below.load += c.load
    }
    return true
  }

  // A nick changes capacity and therefore the load response, but not
  // connectivity. A severed post or tie also flags its owner's topology.
  weaken(): void {
    this.active = 0
    this.pending = true
  }

  // Only for a standing frame of unchanged mass. A new seat can arrive
  // between ticks, and a moving shoe can vary its force on every tick.
  // Reroute before *any* joint crosses failure so the ordinary solver
  // still chooses one governing front, including all its tie-breaks.
  private sustain(): boolean {
    const { active, loaded, increments } = this
    if (!active || this.changingLoad || this.failed || this.loose || this.yielding.length)
      return false
    for (let i = 0; i < active; i++) if (loaded[i].strain + increments[i] >= 1) return false
    const count = this.ends[this.ends.length - 1]
    for (let i = 0; i < count; i++) {
      const c = this.order[i]
      if (c.seat || c.above?.parted) return false
    }
    this.cracked = false
    for (let i = 0; i < active; i++) this.deform(loaded[i], increments[i])
    for (const c of this.sagging) this.sag!.get(c)!.advance(c, this.pass)
    return true
  }

  // Recompute only after a wound, a changed bearing load or while yielding.
  assess(topology = true, sameMass = false): void {
    this.pass++
    if (!topology && sameMass && this.sustain()) return
    this.sagging.length = 0
    this.active = 0
    // A failure can remove a shoe or hand an entire island to another
    // owner after the previous flood. A new surcharge alone cannot.
    if (topology || this.failed || this.loose || !this.ends.length) this.reach()
    else this.reload(this.ends[this.ends.length - 1])
    this.pending = this.cracked = false
    this.yielding.length = 0
    this.failed = this.punched = this.crease = null
    this.swayAxis = undefined
    if (this.spec.style === 'bridge') {
      this.assessSpan()
      if (this.reactions?.length) {
        this.reactions.length = 0
        this.pending = true // unload even if the final flange just slipped clear
      }
      return
    }
    const { order, ends, legs, suspended } = this
    suspended.length = 0
    let worst = 0,
      first = 0,
      last = 0,
      tipping = false
    let tear: Bay | null = null
    let faces = 0
    let punch: Bay | null = null
    let knee: Bay | null = null
    for (let patch = ends.length - 1; patch >= 0; patch--) {
      const start = patch ? ends[patch - 1] : 0,
        end = ends[patch]
      if (!order[start].rooted) continue
      if (end - start === this.stride && this.direct(start, end)) continue
      legs.length = 0
      let weight = 0,
        mx = 0,
        mz = 0,
        capacity = 0,
        bx = 0,
        bz = 0
      let affected = false,
        singleX = this.spec.baysX > 1 || !order[start].slab,
        singleZ = this.spec.baysZ > 1 || !order[start].slab
      for (let i = start; i < end; i++) {
        const c = order[i]
        weight += c.load
        mx += c.load * c.x + c.momentX
        mz += c.load * c.z + c.momentZ
        if (!c.bearing) continue
        if (legs.length) {
          singleX &&= c.ix === legs[0].ix
          singleZ &&= c.iz === legs[0].iz
        }
        legs.push(c)
      }
      for (const c of legs) {
        this.brace(c, singleX, singleZ)
        const limit = c.capacity
        capacity += limit
        bx += limit * c.x
        bz += limit * c.z
        affected ||=
          c.column < c.legStrength ||
          c.load > limit ||
          !!c.seat?.force ||
          c.momentX !== 0 ||
          c.momentZ !== 0
      }
      const x = mx / weight,
        z = mz / weight
      let gap = 0
      if (affected || legs.length < end - start) {
        if (
          legs.length === this.stride &&
          this.spec.baysX > 1 &&
          this.spec.baysZ > 1 &&
          Math.abs(x) <= this.halfX - BAY / 2 &&
          Math.abs(z) <= this.halfZ - BAY / 2
        ) {
          // A routed couple can affect every floor below a high cut.
          // Inside a complete rectangular bearing patch the gap is zero.
          // Keep overhang's sorted order for strain and failure ties.
          const base = order[start].floor * this.stride
          for (let i = 0; i < this.stride; i++) legs[i] = this.cells[base + i]
        } else gap = overhang(legs, this.hull, x, z)
      }
      const cx = bx / capacity,
        cz = bz / capacity,
        ex = cx - x,
        ez = cz - z,
        eccentric = Math.hypot(ex, ez)
      const axial = axialDemand(weight, capacity, eccentric)
      const overturn = (weight * gap) / (capacity * 1.12)
      const swayX = singleX ? this.sway('riseX') : 0
      const swayZ = singleZ ? this.sway('riseZ') : 0
      const sway = Math.max(swayX, swayZ)
      let use = Math.max(axial, overturn, sway)
      if (!gap && eccentric > 0.5 && (affected || legs.length < end - start)) {
        // Even inside the geometric hull the remaining posts may not be
        // able to balance moments. Take moments about the far bearing edge:
        // W * arm <= sum(capacity_i * arm_i). The rear row cannot pull.
        let arm = 0
        for (const leg of legs) {
          arm = Math.max(arm, ((leg.x - x) * ex + (leg.z - z) * ez) / eccentric + leg.width / 2)
        }
        use = Math.max(use, (weight * arm) / (capacity * (arm - eccentric)))
      }
      if (legs.length < end - start) {
        const failure = this.transfer(start, end, use <= 1)
        if (failure && (!tear || failure.strain > tear.strain)) {
          tear = failure
          faces = this.transferFaces
        }
      }
      // Linear bearing pressure about the stiffness centre. Only the
      // compressed side accumulates axial set at the full rate. Keep the
      // actual routed forces and couples intact for the storey below.
      let gradient = 0
      if (use > 1 && legs.length > 1 && eccentric > DECK) {
        let spread = 0
        for (const leg of legs) {
          const d = (cx - leg.x) * ex + (cz - leg.z) * ez
          spread += leg.capacity * (d * d + (leg.width * leg.width * eccentric * eccentric) / 12)
        }
        gradient = (capacity * eccentric * eccentric) / spread
      }
      for (const leg of legs) {
        // The transfer beam moved the reaction to this post. Its couple
        // must cross the joint too, or a missing wing appears to weigh
        // nothing outside the next row of posts one storey farther down.
        const lower = leg.below
        if (lower) {
          lower.load += leg.load
          lower.momentX += leg.momentX
          lower.momentZ += leg.momentZ
        }
        // At an injured seat the compressed side can fold while the
        // far frame still balances the patch. Do not delay an actual
        // overturning failure to wait for individual columns to go.
        if (
          use < 1.35 &&
          !gap &&
          leg.slab &&
          leg.load > leg.capacity &&
          (leg.column < leg.legStrength ||
            (leg.above?.parted && leg.above.bearing && leg.above.load))
        ) {
          const demand = this.kneeDemand(leg)
          if (demand > Math.max(1, use)) {
            if (this.strain(leg, 1 + Math.min(12, (demand - 1) * 5))) {
              if (!knee || leg.strain > knee.strain) knee = leg
            }
            continue
          }
        }
        if (use <= 1) {
          // A pile can punch the plate around a still-sound column. Its
          // eccentricity increases shear at the near side of the collar;
          // remote columns cannot lend that collar their axial reserve.
          const seat = leg.seat
          if (!leg.slab || !seat?.force) continue
          const edge = seat.force + Math.hypot(seat.x, seat.z) / (BAY / 2)
          const demand = edge / leg.punchForce
          if (demand > 1 && this.strain(leg, 1.5 + Math.min(12, (demand - 1) * 5))) {
            if (!punch || leg.strain > punch.strain) punch = leg
          }
          continue
        }
        const pressure = gradient ? 1 + gradient * ((cx - leg.x) * ex + (cz - leg.z) * ez) : 1
        if (pressure <= 0) continue
        const rate =
          (0.6 + Math.min(3.2, use - 1) * 3.5) *
          (0.82 + 0.18 * Math.min(2, leg.load / leg.capacity)) *
          Math.min(1, pressure)
        if (this.strain(leg, rate) && use >= worst) {
          worst = use
          first = start
          last = end
          this.failed = leg
          // Axial punching is not overturning. In particular, an almost
          // severed core inside the hull cannot serve as a long-lived hinge.
          tipping = (overturn > axial && capacity * 3 > weight) || sway > 1
          // For a lone post with two equally free axes, roll out of the
          // facade rather than sideways into the next intact column.
          const outZ = swayZ > swayX || (swayX === swayZ && Math.abs(z) > Math.abs(x))
          this.swayAxis = sway > 1 && !gap ? (outZ ? 'z' : 'x') : undefined
        }
      }
    }
    // A dropped floor and its legs fall together. Only the slab that
    // arrested its fall can pull a dangling shaft out of the collar.
    // Don't spend the same strain on both bending and pull-out.
    if (!this.pending && !this.loose) {
      for (const c of suspended) {
        const embedment = DECK * (c.column / c.legStrength) * (c.slab / 84)
        const rate = Math.min(13.5, Math.sqrt(GRAVITY / (2 * embedment)))
        if (this.strain(c, rate) && (!knee || c.strain > knee.strain)) knee = c
      }
    }
    // One failure front per tick. Re-flood immediately, before computing
    // islands, so an upper patch isn't erroneously failed in free fall.
    if (this.failed) {
      for (let i = first; i < last; i++) {
        const c = order[i]
        if (c.bearing) {
          c.parted = true
          c.toe = tipping
        }
        c.expose()
      }
      this.bearings()
    } else if (knee) {
      // Release just this shoe. Re-route across the still-connected slab
      // before deciding whether the rest of the cut can remain upright.
      this.failed = knee
      if (!knee.bearing) knee.strain = 0.45
      knee.parted = true
      knee.expose()
      this.cracked = true
      this.bearings()
    } else if (punch) {
      // Separate the diaphragm before the flood. The still-rooted post
      // remains in the grid when its ceiling becomes loose material.
      this.failed = this.punched = punch
      for (let j = punch.sides.length - 1; j >= 0; j--) {
        const n = punch.sides[j]
        if (n.owner === this.spec.id && n.slab) this.severTie(punch, n)
      }
      this.cracked = true
      this.reach()
    } else if (tear) {
      this.failed = tear
      // Sever only the governing face(s), then redistribute through the
      // returns. An eccentric strike need not unzip the opposite edge.
      for (let j = tear.sides.length - 1; j >= 0; j--) {
        if (!(faces & (1 << j))) continue
        const n = tear.sides[j]
        // The compression corner of this particular yielding face can
        // remain keyed. Never infer a seat from an old neighbouring hole.
        if (n.bearing && (!this.crease || n.section(tear) > this.crease.section(tear)))
          this.crease = n
        this.severTie(tear, n)
      }
      this.cracked = true
      this.reach()
    }
  }

  // At release use the detached mass, not the old tributary loads.
  // Project onto the compressed edge, retaining a real shoe on that line
  // as the witness. A missing middle post need not twist the whole crown.
  rollEdge(shoes: Bay[], x: number, z: number, foot: { x: number; z: number }): Bay | undefined {
    const legs = this.legs
    legs.length = 0
    for (const c of shoes) if (c.toe) legs.push(c)
    if (legs.length < 2 || !overhang(legs, this.hull, x, z, foot)) return
    const dx = x - foot.x,
      dz = z - foot.z
    let nearest = Infinity
    let toe: Bay | undefined
    for (const c of legs) {
      const u = c.x - foot.x,
        v = c.z - foot.z
      if (Math.abs(u * dx + v * dz) > 1e-6) continue
      const distance = u * u + v * v
      if (distance < nearest) {
        nearest = distance
        toe = c
      }
    }
    return toe
  }

  // A single horizontal articulation is valid only if both sides really
  // are rigid islands. Test each without disturbing any live collar ties.
  courseSize(seed: Bay, floor: number): number {
    const q = this.queue
    q.length = 0
    this.epoch++
    this.visit(seed, seed.owner, false)
    for (let i = 0; i < q.length; i++) {
      const c = q[i]
      if (c.slab) for (const n of c.sides) if (n.slab) this.visit(n, seed.owner, false)
      if (c.floor !== floor && c.column && !c.parted && c.below)
        this.visit(c.below, seed.owner, false)
      const above = c.above
      if (above?.column && !above.parted && above.floor !== floor)
        this.visit(above, seed.owner, false)
    }
    return q.length
  }

  // Unlike the directed support flood, internal joints in a moving island
  // travel together in both directions. Do not reattach across an old cut.
  groups(members: Bay[], owner: number, looseOnly: boolean): Bay[][] {
    const epoch = ++this.epoch,
      q = this.queue,
      groups: Bay[][] = []
    for (const seed of members) {
      if (seed.visited === epoch || seed.owner !== owner || (looseOnly && seed.rooted)) continue
      q.length = 0
      this.visit(seed, owner, looseOnly)
      for (let i = 0; i < q.length; i++) {
        const c = q[i]
        if (c.slab) for (const n of c.sides) if (n.slab) this.visit(n, owner, looseOnly)
        if (c.column && !c.parted && c.below) this.visit(c.below, owner, looseOnly)
        if (c.above?.column && !c.above.parted) this.visit(c.above, owner, looseOnly)
      }
      if (q.length === members.length && !looseOnly) return groups
      groups.push(q.slice())
    }
    return groups
  }

  private visit(c: Bay, owner: number, looseOnly: boolean): void {
    if (c.visited === this.epoch || c.owner !== owner || (looseOnly && c.rooted)) return
    c.visited = this.epoch
    this.queue.push(c)
  }
}
