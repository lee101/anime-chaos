import { axisAngle, hash32, quatMul, v3, yawQuat } from '../core/math'
import { Material, Shape, UNPOWERED_GLASS } from '../core/scene'
import type { Batch } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec, District } from '../core/world'
import { cornerShade, shop, stormLeaf } from './bay-styles'
import { faceBox, faceSign, faces, isMarlin, poolFit, roller, split } from './hotel-detail'
import { crossWalk, loadingDoor, stairIndex, ticketHall } from './elevation'
import type { Face } from './hotel-detail'
import { COLUMN, CRACK, DECK, GLASS, INTERIOR } from './support'
import { display, doorway, sidelights } from './tenancy'
import { strut } from './works-detail'

const soffit = STOREY - DECK
const metal = Material.Metal
const reveal = 0x263338
const satin = 0xbac1bf
const bronze = 0xb58857
const windowLine = BAY / 2 - 1.34
const balconyLine = BAY / 2 - 0.16
const terraceDepth = 1.46

// Pick a quarry, joinery and glass coating for the whole address. Room-level
// differences are small enough to keep long runs of continuous glazing.
const marina = { stone: 0xf5e8d1, trim: 0x557873, glass: 0x2d626a, roof: 0xada898 }
const beachfront = { stone: 0xeeeeda, trim: 0x327372, glass: 0x215f6d, roof: 0xcacabd }
const limestone = { stone: 0xe6d8bc, trim: 0x826449, glass: 0x344d59, roof: 0x978e7d }
const resort = [
  { stone: 0xd6c8b2, trim: 0x406462, glass: 0x345c62, roof: 0x878274 },
  { stone: 0xefeae1, trim: 0x526465, glass: 0x315967, roof: 0xc3c2bb },
  { stone: 0xbbc1b9, trim: 0x40555e, glass: 0x395970, roof: 0x777b79 },
  { stone: 0xe8cfb9, trim: 0x754e3c, glass: 0x3d6c6a, roof: 0xcbbaa5 },
]
// The odd swatches have been re-skinned, including a reflective roof.
// The other two still have salt-faded stucco and a felt service deck.
const apartments = [
  { stone: 0xd4ae94, trim: 0x557876, glass: 0x455462, roof: 0x867b70 },
  { stone: 0xf3eada, trim: 0x458d84, glass: 0x32656d, roof: 0xd1cec1 },
  { stone: 0xcebfa4, trim: 0x924d40, glass: 0x474d50, roof: 0x796f64 },
  { stone: 0xe0e3dd, trim: 0x435e72, glass: 0x2d4c62, roof: 0xb9bfbf },
]
// The port blocks were clad in unpainted precast and anodised storm doors.
// Their service yards follow the same replacement cycle as the flats.
const dockside = [
  { stone: 0xb7a893, trim: 0x594c45, glass: 0x424b4d, roof: 0x766f65 },
  { stone: 0xd9d7c8, trim: 0x45565c, glass: 0x2c4955, roof: 0xb4b2a9 },
  { stone: 0xbca992, trim: 0x75483d, glass: 0x3a4950, roof: 0x756c60 },
  { stone: 0xb5bcbc, trim: 0x384551, glass: 0x2e4759, roof: 0xa1a49f },
]
const business = [
  { stone: 0xd9d8d2, trim: 0x516570, glass: 0x345a70, roof: 0xb4b1a9 },
  { stone: 0xaf9c84, trim: 0x584740, glass: 0x635551, roof: 0x918579 },
  { stone: 0x647682, trim: 0xc1c6c0, glass: 0x284358, roof: 0x959b99 },
  { stone: 0xcac4b9, trim: 0x35696a, glass: 0x31605e, roof: 0x93958a },
]
const exchange = [
  { stone: 0xc7b797, trim: 0x403e3b, glass: 0x223843, roof: 0x655d53 },
  { stone: 0xadb9bd, trim: 0x303d48, glass: 0x233f50, roof: 0x434e54 },
]
const pier = { stone: 0xeee6cf, trim: 0x2d695e, glass: 0x325966, roof: 0x778b83 }

type Finish = (typeof resort)[number]

export function civicFinish(spec: BuildingSpec, plan: number): Finish {
  const swatch = (plan >>> 6) & 3
  switch (spec.style) {
    case 'hotel':
      if (spec.floors >= 14 && spec.baysZ >= 5 && spec.baysX > spec.baysZ) return beachfront
      if (spec.floors >= 14 && spec.baysX === spec.baysZ && spec.baysX < 5) return limestone
      if (spec.floors <= 4 || (spec.baysZ >= 5 && (spec.floors <= 9 || spec.baysX > spec.baysZ)))
        return marina
      return resort[swatch]
    case 'condo':
      return spec.district === 'sable' ? dockside[swatch] : apartments[swatch]
    case 'spire':
      return exchange[spec.floors * STOREY > 110 ? 0 : 1]
    default:
      return ticketHall(spec) ? pier : business[swatch]
  }
}

// The stepped cornice actually shortens the ceiling. Leave the curtain wall
// at the same track, allowing the terrace in front of it to narrow to a sill.
export function civicRail(spec: BuildingSpec, floor: number): number {
  const left = spec.floors - floor
  if (spec.style === 'spire') {
    const copper = spec.floors * STOREY > 110
    if (left <= (copper ? 5 : 3)) return balconyLine - 0.96
    if (left <= (copper ? 10 : 7)) return balconyLine - 0.48
  }
  if (spec.style === 'office' && spec.floors > 9 && left <= 2)
    return balconyLine - 0.48 * (3 - left)
  // A square penthouse fits inside even a turned suite below it. Leave
  // the swimming decks and their continuous tank bearings at full width.
  if (
    (spec.style === 'condo' || spec.style === 'hotel') &&
    spec.floors >= 7 &&
    left <= Math.floor(spec.floors / 5) &&
    spec.baysX >= 4 &&
    spec.baysZ >= 3 &&
    !isMarlin(spec) &&
    !poolFit(spec, 1, spec.baysZ - 2)
  ) {
    // Low garden blocks need the full depth under the outer planter.
    // The taller stacks step back twice below a narrower glazed crown.
    const inset = spec.floors < 8 ? 0.48 : left > 2 ? 0.58 : 0.94
    return balconyLine - inset
  }
  return balconyLine
}

export function podiumHeight(spec: BuildingSpec, plan: number): number {
  if (spec.floors <= 6) return 2
  if (spec.style === 'hotel') return spec.floors >= 16 ? 3 : 2
  if (spec.style === 'spire') return 4
  if (spec.style === 'office' && spec.floors > 9) return spec.floors >= 18 ? 3 : 2
  return 1 + ((plan >>> 11) & 1)
}

// The projecting balcony is a real curved plate with a three-chord upstand,
// not an opaque drum through the apartment. The entire bow leaves with this bay.
const slope = Math.atan2(0.56, 1.92)
const wings = [
  yawQuat(-slope),
  yawQuat(slope),
  yawQuat(Math.PI / 2 - slope),
  yawQuat(Math.PI / 2 + slope),
]
function bow(out: Batch, f: Face, x: number, y: number, z: number, h: number, stone: number): void {
  out.shape(
    Shape.Cylinder,
    x + f.nx * 2.79,
    y + DECK / 2,
    z + f.nz * 2.79,
    f.nx ? 1.41 : 5.97,
    DECK - 0.012,
    f.nx ? 5.97 : 1.41,
    stone,
  )
  faceBox(out, f, x, y + h / 2, z, 0, 3.4, 2.2, h, 0.21, stone)
  for (let side = -1; side <= 1; side += 2) {
    out.rotatedBox(
      x + f.nx * 3.12 + f.nz * side * 2.04,
      y + h / 2,
      z + f.nz * 3.12 - f.nx * side * 2.04,
      2.04,
      h,
      0.22,
      wings[(f.nx ? 2 : 0) + (side < 0 ? 1 : 0)],
      stone,
    )
  }
}

// Each projecting suite has its own return and cantilever. Inset the
// plate slightly where it meets the ceiling to avoid coplanar surfaces.
function sunDeck(
  out: Batch,
  f: Face,
  x: number,
  edge: number,
  z: number,
  h: number,
  reach: number,
  stone: number,
  windward: number,
  finish: Finish,
  glazed: boolean,
  stack: number,
): void {
  const outer = balconyLine + reach
  const mid = outer - reach / 2
  const refit = finish === beachfront && reach < terraceDepth
  const glassRail = refit && !windward
  const curb = glassRail ? 0.68 : h
  faceBox(out, f, x, edge + DECK / 2, z, 0, mid, BAY, DECK - 0.012, reach + 0.12, stone)
  faceBox(out, f, x, edge + curb / 2, z, 0, outer, BAY, curb, 0.24, stone, Material.Stone)
  if (glassRail) {
    // The deep bays keep their original concrete toe. The laminated
    // lights sit in its channel; the centre stanchion keeps the cap
    // attached even after the glass and both end returns let go.
    const lite = h - curb
    if (glazed)
      faceBox(out, f, x, edge + curb + lite / 2, z, 0, outer, BAY - 0.18, lite, 0.046,
        stack & 8 ? 0x457079 : 0x406067, Material.Glass)
    faceBox(out, f, x, edge + curb + lite / 2, z, 0, outer, 0.106, lite + 0.08, 0.15, satin, metal)
    faceBox(out, f, x, edge + h, z, 0, outer, BAY, 0.094, 0.19, reveal, metal)
  }
  for (let side = -1; side <= 1; side += 2) {
    // A high privacy return on the sheltered loggias, open rails on
    // the projecting suites. Each folded end is free of the deck above.
    const rise = side === windward ? 3.24 : h
    faceBox(out, f, x, edge + rise / 2, z, side * 2.9, mid, 0.18, rise - 0.02, reach, stone)
  }
  if (windward && refit) {
    // Freestanding privacy fins: ventilate the return without bridging
    // to the slab upstairs. Fold each nose back onto its own parapet
    // so cutting the end wall away never leaves a bank hanging in air.
    const anodized = stack & 16 ? 0xb68e60 : 0x719895
    for (let i = 0; i < 4; i++) {
      const end = i === 3
      faceBox(out, f, x, edge + 2.19, z, windward * (2.67 - 0.36 * i), outer - 0.047 * i,
        end ? 0.19 : 0.225, 1.88, end ? 0.49 : 0.32, end ? satin : anodized, metal)
    }
  } else if (windward)
    faceBox(out, f, x, edge + 2.11, z, windward * 2.24, outer - 0.08,
      1.49, 2.22, 0.23, finish.trim, metal)
}

// The zinc overflow and its wash mark are part of the parapet, not
// marks on the roof membrane that would remain when the face lets go.
function overflow(
  out: Batch,
  f: Face,
  x: number,
  edge: number,
  z: number,
  rail: number,
  hand: number,
  stone: number,
): void {
  const u = hand * 1.97
  // The datum is the soffit, not the walking surface. This is a high
  // emergency slot, distinct from the boot down on the membrane.
  const sill = edge + DECK + 0.29
  faceBox(out, f, x, edge + 0.28, z, u, rail + 0.14, 0.59, 0.56, 0.045, stone - 0x302d26)
  faceBox(out, f, x, sill + 0.092, z, u, rail + 0.16, 0.43, 0.19, 0.058, 0x394240, metal)
  faceBox(out, f, x, sill - 0.031, z, u, rail + 0.24, 0.55, 0.069, 0.38, 0x96836b, metal)
}

const canvas = [0xbb5638, 0x20776f, 0xd49339, 0x883e3c, 0x557564, 0x48637a]

function shopColor(lease: number, trim: number): number {
  return lease & 128 ? trim : canvas[(lease >>> 9) % canvas.length]
}

const fanTurns = faces.map((f) => axisAngle(v3(f.nz, 0, -f.nx), Math.PI / 2))

// Individual split units on shop galleries, not on the central
// plant floors. The casing laps even the shallow head above; the
// fan clears the walk below. A broken return can't orphan a second unit.
function condenser(
  out: Batch,
  f: Face,
  x: number,
  edge: number,
  z: number,
  fold: number,
  lease: number,
  flags: number,
): void {
  if ((lease & 7) >= 2 || !(flags & COLUMN) || flags & INTERIOR) return
  const hand = fold || (lease & 32 ? 1 : -1)
  const u = -hand * (0.85 + ((lease >>> 9) & 3) * 0.15)
  const y = edge - 0.61
  const casework = lease & 128 ? 0xd1c8a7 : 0xbcc5c0
  faceBox(out, f, x, y, z, u, 2.83, 1.19, 0.79, 0.56, casework, metal)
  faceBox(out, f, x, y + 0.13, z, u + hand * 0.37, 3.12, 0.31, 0.19, 0.052, reveal, metal)
  const at = u - hand * 0.18
  const turn = fanTurns[31 - Math.clz32(f.bit)]
  const cx = x + f.nz * at + f.nx * 3.12
  const cz = z - f.nx * at + f.nz * 3.12
  out.shape(Shape.Cylinder, cx, y, cz, 0.6, 0.068, 0.6, 0x374244, metal, turn)
  out.shape(Shape.Cylinder, cx + f.nx * 0.054, y, cz + f.nz * 0.054, 0.17, 0.065, 0.17, satin, metal, turn)
}

// A pair of low risers for the closed doors only. The rail returns
// into the actual stile and seats on the nosing. Through gates stay flat.
function stoop(out: Batch, f: Face, x: number, z: number, u: number, stone: number, side: number): void {
  const at = u + side * 1.24
  faceBox(out, f, x, 0.055, z, u, 2.3, 2.74, 0.11, 1.31, stone, Material.Stone)
  faceBox(out, f, x, 0.163, z, u, 2.08, 2.65, 0.11, 0.87, stone, Material.Stone)
  faceBox(out, f, x, 0.56, z, at, 2.84, 0.067, 0.94, 0.067, bronze, metal)
  strut(out, f, x, 0, z, at, 1.22, 1.78, at, 1, 2.91, 0.066, bronze)
}

// A bell cart docked on the return beside the runner, not out on the
// pavement. Both wheels land under the carpeted shoe. The two shoulders
// carry one garment bar above the cases, clear of the opening light.
function bellCart(out: Batch, f: Face, x: number, z: number, plan: number): void {
  const turn = fanTurns[31 - Math.clz32(f.bit)]
  const u = 2.23
  faceBox(out, f, x, 0.19, z, u, 2.17, 1.21, 0.1, 0.69, 0x883532, Material.Rubber)
  for (let side = -1; side <= 1; side += 2) {
    const post = u + side * 0.53
    const wheel = u + side * 0.42
    out.shape(Shape.Cylinder, x + f.nz * wheel + f.nx * 2.39, 0.09, z - f.nx * wheel + f.nz * 2.39,
      0.18, 0.16, 0.18, reveal, Material.Rubber, turn)
    faceBox(out, f, x, 0.91, z, post, 2.16, 0.057, 1.38, 0.057, bronze, metal)
    strut(out, f, x, 0, z, post, 1.58, 2.16, u + side * 0.3, 1.81, 2.16, 0.057, bronze)
  }
  faceBox(out, f, x, 1.81, z, u, 2.16, 0.65, 0.057, 0.057, bronze, metal)
  faceBox(out, f, x, 0.63, z, u - 0.29, 2.14, 0.37, 0.79, 0.48, plan & 8 ? 0x2f6372 : 0x933e32, metal)
  faceBox(out, f, x, 1.05, z, u - 0.29, 2.14, 0.18, 0.068, 0.068, reveal, Material.Rubber)
  faceBox(out, f, x, 0.51, z, u + 0.18, 2.23, 0.52, 0.55, 0.4, 0xb97b47, Material.Wood)
  faceBox(out, f, x, 0.51, z, u + 0.31, 2.23, 0.057, 0.57, 0.42, 0x573c30, Material.Rubber)
}

// A basement intake below the stair light or the meter. The throat
// overlaps the masonry at the ends; the blades never hang on the glass.
function intake(out: Batch, f: Face, x: number, z: number, u: number, r: number, w: number): void {
  faceBox(out, f, x, 0.43, z, u, r, w, 0.54, 0.14, reveal, metal)
  for (let i = 0; i < 4; i++)
    faceBox(out, f, x, 0.25 + i * 0.13, z, u, r + 0.1, w - 0.09, 0.047, 0.16, satin, metal)
}

function lobby(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  bay: number,
  floor: number,
  podium: number,
  finish: Finish,
  plan: number,
  spec: BuildingSpec,
  fold: number,
  flags: number,
  entry: 'service' | 'hotel' | undefined,
): void {
  const { stone, trim } = finish
  const edge = y + soffit
  const transfer = floor + 1 === podium
  const gallery = ((bay + (plan >>> 9)) & 3) < 2
  const h = transfer ? (gallery ? 1.21 : 0.93) : 0.62
  // Square ashlar piers and a deep transfer beam project beyond the curved
  // hotel above. The upper arcade is a shaded gallery, not a second shop.
  const depth = transfer ? (gallery ? 1.11 : 0.64) : 0.5
  const turn = floor ? 0 : fold
  const span = course(turn, 2.74, depth)
  // Cast the gallery head and transfer beam together. Its outer edge
  // stays on the course above while the inner cheek reaches the glass.
  const dropHead = floor === 1 && transfer
  if (dropHead) {
    const outer = 2.74 + depth / 2
    faceBox(out, f, x, edge + (h - 0.26) / 2, z, 0, (outer + 1.54) / 2, span,
      h + 0.26, outer - 1.54, stone)
  } else {
    faceBox(out, f, x, edge + h / 2, z, (turn * (span - BAY)) / 2, 2.74, span, h, depth, stone)
  }
  const post = turn < 0 ? 2.51 : -2.51
  faceBox(out, f, x, y + soffit / 2, z, post, 2.23, 0.96, soffit, 1.48, stone)
  if (entry === 'service') {
    // The roller door hangs from a deep, shaded hood. Its jamb carries
    // the meter and feed; none of these fittings depend on the next bay.
    faceBox(out, f, x, edge - 0.2, z, 0.46, 2.36, 5.03, 0.44, 1.62, reveal, metal)
    const drop = flags & GLASS ? 0.31 : 1.98 + ((plan >>> 6) & 3) * 0.26
    roller(out, f, x, 2.76, z, -0.35, 1.8, 3.42, drop, plan & 8 ? 0x506266 : 0x78796e)
    faceBox(out, f, x, 2.81 - drop, z, -0.35, 1.89, 3.42, 0.12, 0.16, satin, metal)
    // Compress against a rubber shoe at the post. The other edge runs
    // behind the existing masonry return that carries the meter.
    faceBox(out, f, x, 1.38, z, -1.98, 1.95, 0.19, 2.76, 0.39, reveal, Material.Rubber)
    faceBox(out, f, x, 0.82, z, -1.98, 2.15, 0.16, 0.34, 0.038, 0xe39d38, Material.Paint)
    if (!(flags & GLASS)) {
      for (let i = -1; i <= 1; i++)
        faceBox(out, f, x, 1.72, z, -0.35 + i * 0.96, 1.86, 0.76, 0.17, 0.088, 0x17272f, metal)
      faceBox(out, f, x, 2.93 - drop, z, -0.35, 1.92, 0.42, 0.075, 0.16, reveal, metal)
    }
    faceBox(out, f, x, y + 1.38, z, 2.16, 2.03, 1.61, 2.76, 0.77, stone)
    faceBox(out, f, x, y + 2.17, z, 2.05, 2.48, 0.11, 1.46, 0.16, satin, metal)
    faceBox(out, f, x, y + 1.37, z, 2.05, 2.57, 0.82, 0.96, 0.39, 0x778589, metal)
    faceBox(out, f, x, 1.55, z, 2.05, 2.77, 0.42, 0.18, 0.06, 0x82bfad, metal, 0.57)
    faceBox(out, f, x, 1.2, z, 2.2, 2.78, 0.18, 0.18, 0.066, 0xe4ad35, Material.Paint)
    out.shape(Shape.Cylinder, x + f.nz * 2.2 + f.nx * 2.84, 1.2, z - f.nx * 2.2 + f.nz * 2.84,
      0.11, 0.09, 0.11, 0xc53925, Material.Paint, fanTurns[31 - Math.clz32(f.bit)])
    intake(out, f, x, z, 2.16, 2.44, 1.26)
    faceSign(out, f, x, 2.89, z, -0.35, 3.17, 2.71, 0.48, 'industrial', plan)
    return
  }
  const width = course(turn, 2.22, 1.36)
  const head = (turn * (width - BAY)) / 2
  if (!dropHead) faceBox(out, f, x, edge - 0.15, z, head, 2.22, width, 0.33, 1.36, reveal, metal)
  if (transfer && floor) {
    const front = 2.74 + depth / 2
    if (floor > 1) faceBox(out, f, x, edge + h - 0.32, z, 0, front, BAY, 0.16, 0.17, trim, metal)
    faceBox(out, f, x, edge + h, z, 0, front - 0.29, BAY, 0.12, 0.91, floor > 1 ? satin : trim, metal)
  }
  const lease = hash32(plan ^ (f.bit << 8) ^ bay)
  if (floor) {
    // The same tenant as below. Some gallery windows carry a half-drawn
    // shade, recessed behind the gallery walk and clipped to their header.
    if (floor === 1 && (spec.district === 'crown' ||
      (spec.district === 'lido' && !fold && spec.floors <= 6)))
      condenser(out, f, x, edge, z, fold, lease, flags)
    if (floor === 1 && !(flags & GLASS) && (lease & 3) === 1 && !crossWalk(spec, f.bit, bay)) {
      const drop = 0.67 + ((lease >>> 4) & 7) * 0.18
      const cloth = shopColor(lease, trim)
      faceBox(out, f, x, edge - drop / 2, z, -fold * 0.28, 1.81, 2.66, drop, 0.12, cloth, Material.Paint)
    } else {
      faceBox(out, f, x, y + soffit / 2, z, 0.64, 1.81, 0.19, soffit, 0.38, trim, metal)
    }
    return
  }
  // A continuous tenancy turns onto just one return. Keep quiet stretches
  // of side street between businesses, especially beside the service street.
  const count = f.nx ? spec.baysZ : spec.baysX
  const center = !fold && bay === count >> 1
  const entrance = entry === 'hotel'
  if (spec.floors <= 6 && !fold && !(flags & GLASS))
    sidelights(out, f, x, z, finish.glass, entrance ? 1.22 : 0.66)
  if (entrance) {
    // The porter desk and carpet stay inside this bay's kerb.
    const reach = f.nz < 0 ? 4.5 : 3.77
    faceBox(out, f, x, 2.73, z, 0.32, (1.72 + reach) / 2, 5.28, 0.28, reach - 1.72, trim, metal)
    faceBox(out, f, x, 2.54, z, 0.32, reach - 0.06, 5.28, 0.19, 0.16, bronze, metal)
    faceSign(out, f, x, 2.76, z, 0.32, reach + 0.02, 3.83, 0.7, 'hotel', plan)
    const closed = spec.floors > 6
    doorway(out, f, x, z, 0.32, 1.22, bronze, flags, plan, closed)
    faceBox(out, f, x, 2.55, z, 0.32, 2.21, 2.51, 0.13, 0.24, 0xffdfac, metal, 1.34)
    if (flags & COLUMN && !(flags & INTERIOR)) {
      if (closed) stoop(out, f, x, z, 0.32, stone, -1)
      faceBox(out, f, x, closed ? 0.227 : 0.035, z, 0.32, closed ? 2.1 : 2.34,
        closed ? 2.14 : 2.36, closed ? 0.026 : 0.07, closed ? 0.8 : 1.18, 0x873d38, Material.Rubber)
      if (closed && !(flags & GLASS)) bellCart(out, f, x, z, plan)
      faceBox(out, f, x, 0.58, z, -1.55, 1.99, 0.85, 1.16, 0.53, 0x7f4833, Material.Wood)
      faceBox(out, f, x, 1.18, z, -1.55, 2.02, 0.95, 0.11, 0.65, stone, Material.Stone)
    }
    return
  }
  const cornerShop = fold && f.nz && (lease & 3) === 0
  if (cornerShop || (!fold && (center || (lease & 7) < 3))) {
    shop(out, f, x, z, fold, shopColor(lease, trim), lease, flags, isMarlin(spec) ? undefined : spec.district)
    return
  }
  if (fold) {
    // Folded timber screen at the landward jamb, or just the polished
    // corner stile. Neither depends on the pane around the corner.
    const screen = lease & 1
    const leaf = screen ? 0.52 + ((lease >>> 4) & 3) * 0.36 : 0.13
    const u = screen ? -fold * (2.03 - leaf / 2) : fold * 1.49
    const color = screen ? 0xb5774e : satin
    faceBox(out, f, x, 1.41, z, u, 1.83, leaf, 2.82, 0.22, color, screen ? Material.Wood : metal)
    return
  }
  if (lease & 8) {
    const drop = flags & GLASS ? 0.25 : 0.5 + ((lease >>> 4) & 7) * 0.23
    // Roll down the display half only. Neither the bottom rail nor its
    // guide crosses the entrance, even at full extension.
    roller(out, f, x, 2.82, z, -1.21, 1.83, 1.66, drop, 0x77817e)
    faceBox(out, f, x, 2.82 - drop, z, -1.21, 1.88, 1.66, 0.13, 0.23, reveal, metal)
    faceBox(out, f, x, 1.41, z, -0.35, 1.83, 0.11, 2.82, 0.28, satin, metal)
  } else {
    // Sidelight over a recessed bank of mailboxes.
    faceBox(out, f, x, 1.41, z, -1.44, 1.87, 1.2, 2.82, 0.31, trim, metal)
    faceBox(out, f, x, 1.31, z, -1.44, 2.03, 1.05, 0.71, 0.18, bronze, metal)
    faceBox(out, f, x, 1.43, z, -1.44, 2.13, 0.89, 0.09, 0.04, reveal, metal)
    faceBox(out, f, x, 2.74, z, 0.2, 2.05, 2.28, 0.14, 0.32, 0xffcf93, metal, 0.85)
  }
}

// Butt each course against the next face. The clockwise end owns the
// corner; the other stops against its inner cheek, even on a setback.
function course(fold: number, r: number, depth: number): number {
  return fold ? BAY / 2 + r - (fold * depth) / 2 : BAY
}

function panel(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  r: number,
  w: number,
  h: number,
  d: number,
  color: number,
  emission: number,
  material: Material = metal,
): void {
  out.box(
    x + f.nx * r + f.nz * u,
    y,
    z + f.nz * r - f.nx * u,
    f.nx ? d : w,
    h,
    f.nx ? w : d,
    color,
    material,
    emission,
  )
}

// With the sheet out, expose the closure between the actual room partition
// and the curtain track. Corner rooms face ±Z: the side light instead meets
// the short end of the rear wall. A gutted room keeps only the head shoe.
function closure(
  out: Batch,
  f: Face,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  bay: number,
  floor: number,
  fold: number,
  flags: number,
): void {
  let jamb: number
  if (fold && f.nx) jamb = -fold * 1.38
  else {
    const ix = f.nx ? (f.nx > 0 ? spec.baysX - 1 : 0) : bay
    const iz = f.nz ? (f.nz > 0 ? spec.baysZ - 1 : 0) : bay
    const stack = Math.imul(spec.id, 0x9e3779b9) ^ (ix << 8) ^ iz
    const hand = hash32(stack ^ (floor << 16)) & 1 ? 1 : -1
    jamb = hand * (fold ? 1.29 : 2.31)
  }
  // A lateral break can remove the deck over the last half metre of
  // partition. The header rail reaches inboard of even that clipped edge.
  if (!fold)
    faceBox(out, f, x, y + soffit - 0.06, z, Math.sign(jamb) * 2.02, 1.53,
      0.78, 0.17, 0.49, reveal, metal)
  const h = flags & INTERIOR || !(flags & COLUMN) ? 0.68 : soffit
  faceBox(out, f, x, y + soffit - h / 2, z, jamb, 1.51, 0.16, h, 0.44, 0xdbd4bf)
  faceBox(out, f, x, y + soffit - h / 2, z, jamb, 1.74, 0.09, h, 0.1, satin, metal)
}

// Only the boarding gate opens right through the shallow ticket hall.
// Taller blocks carry a pair of sliding lights under the same canopy.
function concourse(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  bay: number,
  count: number,
  floor: number,
  podium: number,
  fold: number,
  finish: Finish,
  plan: number,
  open: boolean,
  flags: number,
  district: District | undefined,
): void {
  const { stone, trim } = finish
  const edge = y + soffit
  const transfer = floor + 1 === podium
  const landing = finish === pier
  const gate = !floor && !fold && bay === count >> 1
  const hand = fold || (plan & 1 ? 1 : -1)
  const span = course(fold, balconyLine, 0.28)
  const center = (fold * (span - BAY)) / 2
  const h = transfer ? 1.09 : 0.72
  const width = fold ? BAY / 2 + 1.6 : BAY
  const u = (fold * (width - BAY)) / 2
  const pierU = -hand * (landing ? 2.67 : 2.52)
  faceBox(out, f, x, edge + h / 2, z, center, balconyLine, span, h, 0.28, stone)
  if (!gate) faceBox(out, f, x, edge - 0.19, z, u, 2.12, width, 0.4, 1.18, reveal, metal)
  faceBox(out, f, x, y + soffit / 2, z, pierU, 2.21, landing ? 0.46 : 0.81, soffit, 1.36, stone)
  if (transfer && !gate) {
    // A deep eave over the dining walk. Stop the leading edge short of
    // each turn so the two cantilevers never bridge the corner.
    const reach = landing ? 2.39 : 1.83
    faceBox(out, f, x, edge - 0.05, z, u, 1.63 + reach / 2, width, 0.24, reach, trim, metal)
    panel(
      out,
      f,
      x,
      edge - 0.16,
      z,
      u,
      1.61 + reach,
      width,
      0.12,
      0.12,
      0xffe3af,
      open ? 0.8 : 0.38,
    )
  }
  const ticket = open ? hash32(plan ^ (f.bit << 8) ^ bay) : 0
  if (floor === 1 && open && (district === 'crown' || (district === 'lido' && !fold)))
    condenser(out, f, x, edge, z, fold, ticket, flags)
  if (gate) {
    const front = landing ? 4.29 : 3.87
    // A single deep canopy is also the door head and the sign's carrier.
    faceBox(out, f, x, 2.89, z, 0, (front + 1.53) / 2, 5.84, 0.48, front - 1.53, trim, metal)
    faceSign(out, f, x, 2.77, z, 0, front, 3.51, 0.64, 'civic', plan)
    if (open && !(flags & GLASS)) sidelights(out, f, x, z, finish.glass, 1.25, 0)
    doorway(out, f, x, z, 0, 1.25, trim, flags, plan, !open)
    if (!open && flags & COLUMN && !(flags & INTERIOR))
      stoop(out, f, x, z, 0, stone, hand)
    // A cantilevered validator projects from one stile; leave the opposite
    // side clear for luggage and wheelchairs.
    if (open && flags & COLUMN && !(flags & INTERIOR)) {
      faceBox(out, f, x, 1.06, z, -hand * 1.25, 2.37, 0.29, 0.24, 1.08, trim, metal)
      faceBox(out, f, x, 1.2, z, -hand * 1.25, 2.73, 0.22, 0.08, 0.25, 0x73efbc, metal, 1.14)
    }
  } else if (open && !fold) {
    if (floor) {
      // The high counter is a continuous sill below the dining-room
      // lights. The awning drops on the OUTSIDE of the gallery walk.
      if (district === 'lido' && ticket & 4 && flags & COLUMN && !(flags & (GLASS | INTERIOR))) {
        const drop = 0.69 + ((ticket >>> 8) & 7) * 0.17
        const r = (landing ? 4 : 3.44) - 0.19
        const cloth = shopColor(ticket, trim)
        faceBox(out, f, x, edge - drop / 2, z, -hand * 0.69, r, 3.27, drop, 0.081, cloth, Material.Paint)
        faceBox(out, f, x, edge - drop, z, -hand * 0.69, r, 3.29, 0.095, 0.14, satin, metal)
      }
      faceBox(out, f, x, y + 1.04, z, -hand * 0.69, 1.81, 3.27, 0.15, 0.34, 0xa4704f, Material.Wood)
      faceBox(out, f, x, y + soffit / 2, z, hand * 0.87, 1.24, 0.19, soffit, 1.38, stone)
    } else if (ticket & 1) {
      const at = -hand * 0.69
      faceBox(out, f, x, 1.56, z, hand * 0.87, 1.24, 0.19, soffit, 1.38, stone)
      faceBox(out, f, x, 0.53, z, at, 1.75, 3.17, 1.06, 0.33, trim, metal)
      faceBox(out, f, x, 1.04, z, at, 1.84, 3.27, 0.17, 0.71, 0xa4704f, Material.Wood)
      faceBox(out, f, x, 2.53, z, at, 1.92, 3.25, 0.47, 0.54, trim, metal)
      if (!(flags & GLASS)) {
        roller(out, f, x, 2.37, z, at, 1.81, 3.06, 1.24, 0x697474)
        faceBox(out, f, x, 1.21, z, at, 1.89, 3.06, 0.11, 0.12, satin, metal)
      }
    } else if (district) {
      shop(out, f, x, z, 0, shopColor(ticket, trim), ticket, flags, district)
    } else {
      const print = faceSign(out, f, x, 2.72, z, 0, 2.71, 2.76, 0.54, 'shop', ticket)
      doorway(out, f, x, z, 0.32, 0.66, trim, flags, ticket)
      display(out, f, x, z, -1.21, print, ticket, flags)
    }
  } else if (!fold) {
    faceBox(out, f, x, y + soffit / 2, z, hand * 1.54, 1.78, 0.16, soffit, 0.29, satin, metal)
    if (!floor && (bay + f.bit + plan) % 3 === 0) {
      // Recessed cash point on the side of the mullion.
      const u = hand * 2.18
      faceBox(out, f, x, 1.15, z, u, 1.89, 1.18, 2.3, 0.38, trim, metal)
      faceBox(out, f, x, 1.51, z, u, 2.11, 0.81, 0.46, 0.09, 0x95dbcf, metal, 0.55)
      faceBox(out, f, x, 1.08, z, u, 2.21, 0.88, 0.14, 0.32, satin, metal)
    }
  } else if (!floor && ((plan >>> 3) + bay + f.bit) % 4 === 0) {
    const lease = hash32(plan ^ bay ^ (f.bit << 8))
    if (district) return shop(out, f, x, z, fold, shopColor(lease, trim), lease, flags, district)
    const print = faceSign(out, f, x, 2.72, z, -fold * 0.3, 2.71, 3.34, 0.59, 'shop', lease)
    doorway(out, f, x, z, fold * 0.32, 0.66, trim, flags, lease)
    display(out, f, x, z, -fold * 1.21, print, lease, flags)
  }
}

// Plant rooms coincide with actual changes of section, including the
// uppermost lift head. The fit-out and the louvres use the same floor.
export function exchangeUse(spec: BuildingSpec, floor: number, rail: number) {
  const left = spec.floors - floor
  if (spec.style === 'spire' && left > 1 && civicRail(spec, floor + 1) < rail) return 'shoulder'
  if (
    (spec.floors > 9 && left === 1) ||
    (spec.style !== 'spire' && spec.floors >= 16 && left === 6)
  )
    return 'plant'
  return left === 2 && spec.floors > 9 ? 'dining' : 'office'
}

// Spend the existing sash on one protection system per lease. Crown's
// fixed blades line up through successive tenants; blinds and dockside
// storm screens are operated in pairs of rooms, not in whole storeys.
function officeLight(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  fold: number,
  strip: boolean,
  district: District | undefined,
  tenant: number,
  trim: number,
  flags: number,
  bay: number,
): void {
  const mid = y + soffit / 2
  const blind = !fold && ((tenant & 24) === 8 || (district !== 'crown' && (tenant & 24) === 16))
  if (district === 'crown' && !blind) {
    // Bronze or anodised profile, deep return on the narrow elevations.
    const depth = f.nx ? 1.41 : 0.94
    faceBox(out, f, x, mid, z, u - (fold || 1) * 0.61, 1.63 + depth / 2,
      strip ? 0.34 : 0.22, soffit, depth, strip ? trim : satin, metal)
    return
  }
  const hand = tenant & 1 ? 1 : -1
  if (district && blind) {
    if (!(flags & COLUMN) || flags & (GLASS | INTERIOR)) return
    const port = district === 'sable'
    const w = port ? 2.13 + ((tenant >>> 9) & 3) * 0.54 : 3.06 + ((tenant >>> 9) & 3) * 0.4
    // One installation and colour per suite, individual pulls. The
    // shorter blind leaves a strip of ceiling lights in the next bay.
    const pull = (tenant >>> (bay & 1 ? 15 : 5)) & 7
    const fall = (port ? 0.77 : 0.59) + pull * 0.225
    const color = port ? (tenant & 2 ? 0x728285 : trim)
      : district === 'crown' ? 0x93a0a4 : tenant & 2 ? 0xcdbf9d : 0x88aaa4
    const at = 0.45 + hand * (2.1 - w / 2)
    faceBox(out, f, x, y + soffit - fall / 2, z, at,
      1.84, w, fall, port ? 0.21 : 0.095, color, port ? metal : Material.Paint)
    if (!strip && pull >= 3)
      faceBox(out, f, x, y + soffit - fall, z, at, 1.89, w + 0.06, 0.11, 0.23, trim, metal)
  } else if (!district && !strip && !(flags & GLASS) && (tenant & 24) === 8) {
    const fall = 0.87 + ((tenant >>> 6) & 3) * 0.39
    faceBox(out, f, x, y + soffit - fall / 2, z, 0.45, 1.84, 3.94, fall, 0.12, 0x929b98, metal)
  } else if (strip) {
    faceBox(out, f, x, mid, z, u + hand * 0.73, 1.74, 0.14, soffit, 0.31, trim, metal)
  } else {
    faceBox(out, f, x, mid, z, hand * 0.57, 1.78, 0.16, soffit, 0.36, satin, metal)
  }
}

// Reconstruct the two lights' original stock even after the sheet has
// left its page. Bit 24 marks a lease that was dark from installation.
export function officeTenant(plan: number, bit: number, bay: number, floor: number, upper: boolean): number {
  const rhythm = plan & 3
  const suite = (bay + (upper ? (floor + rhythm) & 1 : 0)) >> 1
  const level = upper ? floor : Math.floor((floor + rhythm) / (2 + (rhythm & 1)))
  return hash32(plan ^ (bit << 8) ^ (level << 12) ^ suite)
}

export function officeStock(glass: number, tenant: number, upper: boolean, dining: boolean): number {
  const film = upper ? (((tenant >>> 12) & 3) - 1) * 0x020303 : ((tenant & 7) - 3) * 0x020403
  return (glass + film) | (upper && !dining && !(tenant & 7) ? 0x1000000 : 0)
}

function exchangeFace(
  out: Batch,
  f: Face,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  bay: number,
  floor: number,
  fold: number,
  flags: number,
  plan: number,
  finish: Finish,
  podium: number,
  rail: number,
): void {
  const { stone, trim } = finish
  const spire = spec.style === 'spire'
  const copper = spire && spec.floors * STOREY > 110
  const left = spec.floors - floor
  const count = f.nx ? spec.baysZ : spec.baysX
  const edge = y + soffit
  const mid = y + soffit / 2
  const open = spec.floors <= 6 && floor < 2
  const width = course(fold, windowLine, 0.13)
  const u = (fold * (width - BAY)) / 2
  const use = exchangeUse(spec, floor, rail)
  const shoulder = use === 'shoulder'
  const plant = shoulder || use === 'plant'
  const dining = use === 'dining'
  const rhythm = plan & 3
  // The solar film belongs to the elevation. Let a fit-out run across
  // the floor, not up the stack; the dividing wall can shift by one bay
  // between leases. Leave the folded ends as dark glazed returns.
  const upper = floor >= podium
  const tenant = officeTenant(plan, f.bit, bay, floor, upper)
  const shade = !!fold && count > 2 && spec.floors > 6
  const gate = !floor && !fold && bay === count >> 1
  if (!open || (!gate && (!floor || !crossWalk(spec, f.bit, bay)))) {
    if (flags & GLASS) {
      if (!open) closure(out, f, spec, x, y, z, bay, floor, fold, flags)
    } else {
      const stock = officeStock(finish.glass, tenant, upper, dining)
      const dark = plant || shade || stock >>> 24
      const tint = shade ? 0x1e3442 : stock & 0xffffff
      const height = gate ? 2.72 : soffit
      panel(
        out,
        f,
        x,
        y + height / 2,
        z,
        u,
        windowLine,
        width,
        height,
        0.13,
        tint,
        dark ? UNPOWERED_GLASS : 0,
        Material.Glass,
      )
    }
  }
  if (floor < podium) {
    concourse(out, f, x, y, z, bay, count, floor, podium, fold, finish, plan, open, flags, spec.district)
    return
  }

  const span = course(fold, rail, 0.28)
  const center = (fold * (span - BAY)) / 2
  // A ribbon office keeps the view on the wide frontage. Turn it into
  // massive blind returns at the ends rather than wrapping every floor.
  const wide = spec.baysX > spec.baysZ || (spec.baysX === spec.baysZ && rhythm === 1)
  // On tall slabs the panoramic ribbon only serves the executive floors
  // above the transfer plant. Below it, keep the structural drops visible.
  const tower = spec.floors >= 12
  const ribbon = !tower || (spec.floors >= 16 && left < 6)
  const strip = !spire && wide && ribbon && !f.nx && (!fold || spec.floors <= 6)
  const top = left === 1
  const vertical = !spire && !strip && spec.floors > 9
  // High acoustic screens on the intake side of the plant, stepped
  // down at either end. The return has its own shorter head, so a lost
  // corner cannot leave a blade bridging two independent roof plates.
  const rank = Math.abs(bay - (count - 1) / 2)
  const intake = spire ? rank < 1 : !!f.nx === !!(plan & 16)
  const screen = top && plant && intake && !fold
    ? (spire ? 2.12 : 1.16 + ((plan >>> 9) & 3) * 0.42) - rank * 0.39
    : 0
  const h = top ? (spire ? 1.64 : 1.32) + screen : plant ? 1.07 : strip ? 0.85 : vertical ? 0.39 : 0.55
  const band = plant ? reveal : strip ? stone : vertical ? finish.glass - 0x0e0f10 : trim
  faceBox(
    out,
    f,
    x,
    edge + h / 2,
    z,
    center,
    rail,
    span,
    h,
    0.28,
    band,
    strip && !plant ? Material.Stone : metal,
  )
  if (flags & CRACK) split(out, f, x, edge, z, center, rail + 0.14, h - 0.04)
  if (!spire && wide && fold && !plant && !dining && spec.floors > 6) {
    // Pair the outer piers around a clear corner light. The short side
    // shelters the riser; the long side has just a single deep sun fin.
    const pier = f.nx ? 3.86 : 1.34
    const run = rail + 0.49 - windowLine
    faceBox(out, f, x, y + STOREY / 2, z, fold * (pier / 2 - 2.66),
      windowLine + run / 2, pier, STOREY, run, stone, Material.Stone)
    return
  }
  if (plant) {
    // The upper blade becomes the screen coping. The lower ones
    // return into a single black plenum instead of a second sash.
    if (screen)
      faceBox(out, f, x, edge + h - 0.12, z, center, rail + 0.12, span, 0.29, 0.82, trim, metal)
    const r = rail - 0.11
    const run = course(fold, r, 0.29)
    const offset = (fold * (run - BAY)) / 2
    faceBox(out, f, x, edge - 0.69, z, offset, r, run, 1.42, 0.29, 0x1c282e, metal)
    const reach = fold ? 0.34 : shoulder ? 1.13 : 0.84
    for (let i = 0; i < 2; i++)
      faceBox(out, f, x, edge - 0.54 - i * 0.48, z, offset, r + reach / 2, run, 0.16, reach, trim, metal)
    if (shoulder)
      panel(out, f, x, edge - 0.17, z, offset, r + 0.16, run, 0.19, 0.13, 0xc8e5ed, 1.46)
  } else if (dining) {
    // Continuous ceiling wash under the observation restaurant. Paired
    // screens bracket each table bay; the last light ends at its return.
    for (let i = -1; i <= 1; i += 2)
      faceBox(
        out,
        f,
        x,
        mid,
        z,
        u + i * (width / 2 - 0.29),
        1.79,
        0.23,
        soffit,
        0.39,
        bronze,
        metal,
      )
    faceBox(out, f, x, edge - 0.17, z, u, 1.78, width, 0.36, 0.37, reveal, metal)
    panel(out, f, x, edge - 0.29, z, u, 1.99, width - 0.8, 0.19, 0.12, 0xffd096, 0.92)
  } else {
    // A commercial light shelf is fixed to the head, not to the pane.
    // On the ribbon blocks turn the deep aluminium edge down at its
    // nose. On vertical towers leave the reveals open between belts.
    const belt = (floor - podium) % (strip ? 2 + (rhythm & 1) : 4 + rhythm) === 0
    if (belt) {
      const reach = fold ? 2.96 : spire ? 3.19 : strip ? 3.92 : 3.58
      faceBox(out, f, x, edge - 0.1, z, u, (reach + 1.61) / 2, width, 0.25,
        reach - 1.61, strip ? trim : stone, metal)
      if (strip) faceBox(out, f, x, edge - 0.19, z, u, reach, width, 0.41, 0.11, trim, metal)
    } else if (strip || (!vertical && !spire)) {
      faceBox(out, f, x, edge - 0.17, z, u, 1.78, width, 0.36, 0.37, reveal, metal)
    }
    if (strip) {
      officeLight(out, f, x, y, z, u, fold, true, spec.district, tenant, trim, flags, bay)
      return
    }
  }

  if (!spire && (dining || plant)) return
  // Pull the piers off the corner glass. The outermost applied fins
  // follow the stepped roof ranks, but never extend across a bay seam.
  // Pair two precast jambs across a party line, leaving a 300 mm
  // maintenance recess between them. Even runs gather at the centre;
  // on odd runs offset the chase one half module towards the stair.
  // The return cheeks stay on their own lights, clear of folded glass.
  const seam = count >> 1
  const chase = tower && !fold && count >= 4 && (bay === seam || bay === seam - 1)
  const hand = chase ? (bay < seam ? 1 : -1) * (f.nz - f.nx) : -(fold || 1)
  let blade: number
  if (chase) blade = spire ? (copper ? 1.24 : 0.94) : wide ? 1.08 : 1.42
  else if (spire) blade = rank < 1 ? 0.79 : 0.41
  else if (vertical && rank < 1) blade = 1.27
  else blade = fold ? 1.04 : rhythm === 2 ? 0.34 : 0.77
  const jamb = u + hand * (width / 2 - blade / 2 - 0.15)
  const relief = chase ? (spire ? 0.29 : 0.62) : vertical && !fold ? (rank < 1 ? 0.67 : 0.24) : 0
  const depth = rail - 1.47 + relief
  faceBox(
    out,
    f,
    x,
    y + STOREY / 2,
    z,
    jamb,
    1.58 + depth / 2,
    blade,
    STOREY,
    depth,
    stone,
    Material.Stone,
  )
  if (spire) {
    const crest = left <= (copper ? 10 - rank * 3 : 7 - Math.abs(rank - 1) * 4)
    const projection = crest ? 0.63 : 0.18
    panel(
      out,
      f,
      x,
      y + STOREY / 2,
      z,
      chase && !crest ? jamb - hand * blade * 0.31 : jamb,
      rail + relief + 0.05 + projection / 2,
      blade * (crest ? 0.81 : chase ? 0.26 : 0.42),
      STOREY,
      projection,
      crest ? (copper ? 0xebbd82 : 0xb9d7df) : copper ? bronze : satin,
      crest ? 0.82 : 0,
    )
  } else if (chase && rhythm !== 2) {
    // Replace the operable shade here with a fixed folded-metal return.
    // Its heel embeds in this jamb, not the pane or its neighbour.
    faceBox(out, f, x, y + STOREY / 2, z, jamb - hand * (blade / 2 - 0.08),
      rail + 0.45, 0.26, STOREY, 0.68, trim, metal)
  } else if (rhythm !== 2 && !fold) {
    officeLight(out, f, x, y, z, u, fold, false, spec.district, tenant, trim, flags, bay)
  }
}

// Trough and trailing foliage are hung on the OUTSIDE of this rail.
// Even a long trail clears the gallery walk. The lower lobe is offset
// toward the drain, not a second identical hedge under the first.
function railGarden(
  out: Batch,
  f: Face,
  x: number,
  lip: number,
  z: number,
  u: number,
  rail: number,
  room: number,
  trim: number,
): void {
  const w = 1.48 + ((room >>> 11) & 7) * 0.19
  const fall = 0.62 + ((room >>> 16) & 7) * 0.23
  const hand = room & 256 ? 1 : -1
  const r = rail + 0.23
  faceBox(out, f, x, lip - 0.22, z, u, r, w, 0.47, 0.49, trim)
  const cx = u + hand * w * 0.19
  out.shape(
    Shape.Rock,
    x + f.nx * (r + 0.19) + f.nz * cx,
    lip + 0.41 - fall / 2,
    z + f.nz * (r + 0.19) - f.nx * cx,
    f.nx ? 0.82 : w * 0.78,
    fall + 0.46,
    f.nx ? w * 0.78 : 0.82,
    room & 512 ? 0x536d38 : 0x415838,
    Material.Leaf,
  )
  if (w > 1.9) {
    const tail = u - hand * w * 0.27
    faceBox(out, f, x, lip + 0.08, z, tail, r, w * 0.49, 0.51, 0.58, 0x77834a, Material.Leaf)
  }
}

// A projecting roller pivots at the lip, wholly OUTSIDE the gallery.
// Keep local X along the lintel so the existing transverse cut trims
// cloth and end weight to the same width, including on ±X elevations.
const rollerPitch = 0.49
const rollerRake = axisAngle(v3(1, 0, 0), -rollerPitch)
const rollerTurns = faces.map((f) => quatMul(yawQuat(Math.atan2(-f.nx, f.nz)), rollerRake))
const rollerReach = Math.tan(rollerPitch)
const rollerScale = 1 / Math.cos(rollerPitch)
const invertBlade = axisAngle(v3(0, 0, 1), Math.PI)
const bladeTurns = faces.map((f) => quatMul(yawQuat(Math.atan2(-f.nx, f.nz)), invertBlade))

function dropArm(
  out: Batch, f: Face, x: number, edge: number, z: number, u: number,
  width: number, fall: number, cloth: number, weighted: boolean,
): void {
  const tip = 2.68 + fall * rollerReach
  const mid = (tip + 2.68) / 2
  out.rotatedBox(
    x + f.nz * u + f.nx * mid, edge + 0.023 - fall / 2, z - f.nx * u + f.nz * mid,
    width, fall * rollerScale, 0.095, rollerTurns[31 - Math.clz32(f.bit)], cloth, Material.Paint,
  )
  if (weighted)
    faceBox(out, f, x, edge - fall, z, u, tip, width, 0.13, 0.17, satin, metal)
}

// Turn the slab's ragged +X edge out into the break and its thin axis
// across the spandrel. The torn outline is in elevation, not in plan.
const upright = axisAngle(v3(1, 0, 0), -Math.PI / 2)
const returnTurns = faces.map((f) => quatMul(yawQuat(Math.atan2(f.nz, f.nx)), upright))

// At a cracked bearing the cover can unzip down to the first intact
// hoop. The ragged core laps both the shaft and the soffit. The two
// longitudinal bars and tie are INSIDE the old section, not on its face.
export function openedHead(
  out: Batch,
  side: Face,
  x: number,
  y: number,
  z: number,
  size: number,
  loss: number,
): void {
  const mid = y - loss / 2
  out.shape(
    Shape.Slab,
    x - side.nx * size * 0.03,
    mid,
    z - side.nz * size * 0.03,
    size * 0.9,
    size * 0.94,
    loss + 0.14,
    0x867565,
    Material.Ruin,
    returnTurns[31 - Math.clz32(side.bit)],
  )
  const bar = size / 2 - 0.077
  for (let hand = -1; hand <= 1; hand += 2)
    faceBox(out, side, x, mid, z, hand * bar, bar, 0.053, loss + 0.1, 0.053, 0x834629, metal)
  faceBox(out, side, x, y - loss * 0.74, z, 0, bar + 0.03, size - 0.08, 0.044, 0.044,
    0xb57043, metal)
}

// Only a transverse loss cuts through a surviving elevation. Clip this
// face's courses in place: attached lights retain their own power codes,
// and neither a mullion nor the closer on its end can outlive its bearing.
export function cutReturn(
  out: Batch,
  first: number,
  side: number,
  center: number,
  edge: number,
  gap: number,
): void {
  const { data, words, stride } = out
  const axis = side < 2 ? 0 : 2
  const sign = side & 1 ? 1 : -1
  const stop = center + sign * (BAY / 2 - gap)
  let end = first * stride
  let lip = -1
  for (let i = end; i < out.count * stride; i += stride) {
    const beyond = sign * (data[i + axis] - stop)
    // Pitched awnings and turned signs carry their width on local X.
    // Oblique fittings and the cast bow may overhang a surviving root.
    let along = axis
    if (data[i + 11] !== 1) {
      const qx = data[i + 8], qy = data[i + 9], qz = data[i + 10], qw = data[i + 11]
      const projection = axis ? 2 * (qx * qz - qw * qy) : 1 - 2 * (qy * qy + qz * qz)
      along = Math.abs(projection) > 0.99999 ? 0 : -1
    }
    if (words[i + 7] >>> 28 === Shape.Box && along >= 0) {
      const width = data[i + 4 + along]
      const excess = beyond + width / 2
      if (excess > 0) {
        if (width - excess < 0.035) continue
        data[i + axis] -= sign * excess / 2
        data[i + 4 + along] = width - excess
        const h = data[i + 5]
        if (lip < 0 && data[i + 11] === 1 && h >= DECK && data[i + 1] > edge &&
          data[i + 1] - h / 2 <= edge + 0.01) lip = end
      }
    } else if (beyond > 0) continue
    if (i !== end) words.copyWithin(end, i, i + stride)
    end += stride
  }
  out.count = end / stride
  out.touch()
  if (lip < 0) return
  // The facing stops before the pale, tooth-edged backing. Recess the
  // cheek and overlap the straight root so the two skins never z-fight.
  const depth = Math.min(0.23, data[lip + 6 - axis] * 0.84)
  const tip = stop + sign * (gap * 0.37 - 0.08)
  out.shape(
    Shape.Slab,
    axis ? data[lip] : tip,
    data[lip + 1],
    axis ? tip : data[lip + 2],
    gap * 0.74 + 0.16,
    depth,
    data[lip + 5] * 0.93,
    0xb8a993,
    Material.Ruin,
    returnTurns[side],
  )
}

export function suiteStock(
  tint: number, stack: number, room: number, renewed: boolean, level: number,
): number {
  const patched = !renewed && (stack & 7) < 3 && level >= ((stack >>> 5) & 3)
  return (patched ? 0x365e66 : tint) | (!(room & 31) ? 0x1000000 : 0) | (patched ? 0x2000000 : 0)
}

export function resortStock(spec: BuildingSpec, finish: Finish): boolean {
  return spec.style === 'hotel' && (finish === marina || finish === beachfront || spec.floors >= 14)
}

export function civicFace(
  out: Batch,
  f: Face,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  bay: number,
  floor: number,
  stair: boolean,
  fold: number,
  round: boolean,
  flags: number,
  plan: number,
  tint: number,
  finish: Finish,
  podium: number,
  rail: number,
): void {
  const mid = y + soffit / 2
  const edge = y + soffit
  const top = floor + 1 === spec.floors
  const hotel = spec.style === 'hotel'
  const spire = spec.style === 'spire'
  const condo = spec.style === 'condo'
  const club = finish === marina || finish === beachfront
  const resort = resortStock(spec, finish)
  const glazed = !(flags & GLASS) && (stair || spec.floors > 6 || floor >= 2 ||
    (floor ? !crossWalk(spec, f.bit, bay) : !!fold))
  // A swing stage renews one drop of render at a time. Group the new
  // coating, replacement panes and shade hardware in the same stacks;
  // residents, unlike the maintenance crew, choose one opening at a time.
  const suites = (hotel || condo) && floor >= podium
  const address = plan ^ (f.bit << 8) ^ bay
  const stack = suites ? hash32(address) : 0
  const room = suites ? hash32(address ^ (floor << 12)) : 0
  const renewed = resort || !!(plan & 64)
  const stock = suites ? suiteStock(tint, stack, room, renewed, floor - podium) : tint
  const patched = !!(stock & 0x2000000)
  const fade = suites && !renewed && !patched && (stack & 8)
  // Rain tracks down the old render from the exposed parapet. Keep
  // the weathering on the same drop, fading out below the top courses.
  const wash = fade ? Math.max(0, 6 + floor - spec.floors) * 0x050605 : 0
  const stone = finish.stone + (patched ? 0x14181a : fade ? -0x141411 - wash : 0)
  const trim = finish.trim + (fade ? 0x212019 : 0)
  if (stair) {
    if (condo || hotel) {
      // The return hides the rising flight. One tall slot exposes the
      // half-landings, the other closes against the stair-house cheek.
      // Each cast section keys into its OWN notched ceiling (r = 2.68).
      const hand = plan & 8 ? 1 : -1
      const port = spec.district === 'sable'
      const slot = resort ? 2.91 : port ? 1.24 : renewed ? 2.38 : 1.57
      const offset = -hand * (3.62 - slot) / 2
      const cap = top ? (resort ? 2.26 : 1.73) : 0
      const height = STOREY + cap
      const broad = BAY - slot - 1.19
      if (glazed)
        faceBox(out, f, x, mid, z, offset, 2.74, slot, soffit, 0.15, finish.glass, Material.Glass)
      // At pavement level stop at the original cheek, inside the kerb.
      faceBox(out, f, x, y + height / 2, z, hand * (BAY - broad) / 2,
        floor ? 2.47 : 2.23, broad, height, floor ? 1.84 : 1.53, finish.stone, Material.Stone)
      faceBox(out, f, x, y + height / 2, z, -hand * 2.405,
        2.23, 1.19, height, 1.53, finish.stone)
      const header = DECK + cap
      faceBox(out, f, x, edge + header / 2, z, offset, 2.69, slot, header, 0.68,
        top ? finish.stone : reveal, top ? Material.Stone : metal)
      faceBox(out, f, x, y + 1.52, z, offset, 2.88, slot + 0.16, 0.24, 0.28, trim, metal)
      if (!floor && hotel) intake(out, f, x, z, offset, 2.82, slot + 0.08)
      if (floor && (renewed || port))
        faceBox(out, f, x, y + height / 2, z, offset + hand * (slot / 2 - 0.46),
          3.12, 0.25, height, 0.76, port ? trim : satin, metal)
      return
    }
    if (glazed)
      panel(
        out,
        f,
        x,
        mid,
        z,
        0,
        2.74,
        3.62,
        soffit,
        0.15,
        tint,
        spire ? UNPOWERED_GLASS : 0,
        Material.Glass,
      )
    // Run the stair cheeks through the head joint above the plinth.
    // The inner edges still meet the original 3.62 m stair glazing.
    const shaft = spec.floors >= 12 && floor >= podium
    for (let i = -1; i <= 1; i += 2) {
      if (shaft) {
        const depth = i === (plan & 8 ? 1 : -1) ? 2.04 : 1.72
        faceBox(out, f, x, y + STOREY / 2, z, i * 2.405, 1.46 + depth / 2,
          1.19, STOREY, depth, stone, Material.Stone)
      } else faceBox(out, f, x, mid, z, i * 2.405, 2.23, 1.19, soffit, 1.53, stone)
      if (spire)
        faceBox(
          out,
          f,
          x,
          y + STOREY / 2,
          z,
          i * 1.53,
          2.88,
          0.26,
          STOREY,
          0.42,
          spec.floors * STOREY > 110 ? bronze : satin,
          metal,
        )
    }
    const header = top && !spire ? 1.57 : 0.59
    faceBox(
      out,
      f,
      x,
      edge - 0.29 + header / 2,
      z,
      0,
      2.66,
      shaft && !top ? 3.62 : BAY,
      header,
      0.64,
      trim,
      metal,
    )
    if (spire)
      faceBox(out, f, x, mid, z, 0, 2.87, 0.17, soffit, 0.29, satin, metal)
    else if (plan & 8) {
      // Deep return hides the service stair except for its landing slots.
      faceBox(out, f, x, y + STOREY / 2, z, 0, 2.94, 2.32, STOREY, 0.26, stone, Material.Stone)
      faceBox(out, f, x, y + 1.56, z, 0, 2.83, 3.62, 0.34, 0.18, trim, metal)
    } else {
      // Seat both ends in the cheeks even if the stair glass has gone.
      faceBox(out, f, x, y + 1.48, z, 0, 2.84, 3.78, 0.34, 0.26, stone)
    }
    return
  }

  if (!floor && !fold && spec.floors <= 6 && loadingDoor(spec, f.bit, bay)) {
    lobby(out, f, x, y, z, bay, floor, podium, finish, plan, spec, fold, flags, 'service')
    return
  }

  if (spire || spec.style === 'office') {
    exchangeFace(out, f, spec, x, y, z, bay, floor, fold, flags, plan, finish, podium, rail)
    return
  }

  // The two returns close against each other, or terminate tangentially at
  // the quarter-arc. Never carry a pane or its clips around a broken side.
  const width = round ? BAY / 2 : course(fold, windowLine, 0.13)
  const u = (fold * (width - BAY)) / 2
  const service = !fold && floor >= podium && f.nz < 0 && bay === stairIndex(spec)
  // Only the arrival bay has a low reception head. The same curtain
  // wall elsewhere keeps its full-height lights and residential blinds.
  const arrival = !floor && hotel && !fold && spec.baysZ > 1 && (f.nz || spec.baysX < 3) &&
    bay === (f.nx ? spec.baysZ : spec.baysX) >> 1
  const pane = arrival ? 2.84 : soffit
  if (glazed)
    faceBox(
      out,
      f,
      x,
      y + pane / 2,
      z,
      u,
      windowLine,
      width,
      pane,
      0.13,
      service ? 0x293e42 : stock & 0xffffff,
      Material.Glass,
      service || stock & 0x1000000 ? UNPOWERED_GLASS : 0,
    )
  else if (condo && flags & GLASS && (spec.floors > 6 || floor >= 2))
    closure(out, f, spec, x, y, z, bay, floor, fold, flags)
  if (floor < podium) {
    // The narrow gallery is itself the covered walk. Keep the full
    // porte-cochère on the main hotel, out of the passage between them.
    lobby(out, f, x, y, z, bay, floor, podium, finish, plan, spec, fold, flags,
      arrival ? 'hotel' : undefined)
    return
  }
  const span = course(fold, rail, 0.28)
  const center = (fold * (span - BAY)) / 2
  if (rail < balconyLine) {
    // The dining storey keeps a clear horizon. Pull the stone off the
    // corner and end each projecting eave flush with its own return.
    const h = top ? (service ? 2.87 : 1.33) : 0.81
    faceBox(out, f, x, edge + h / 2, z, center, rail, span, h, 0.28,
      top ? stone : reveal, top ? Material.Stone : metal)
    if (top) {
      const hood = rail + 0.22
      const run = course(fold, hood, 0.77)
      faceBox(out, f, x, edge - 0.08, z, (fold * (run - BAY)) / 2, hood, run, 0.21, 0.77, trim, metal)
    }
    const blade = service ? 1.83 : fold ? 0.66 : 0.23
    const depth = fold ? rail - 1.22 : 0.78
    faceBox(out, f, x, y + STOREY / 2, z, fold ? -fold * 1.33 : 0, 1.59 + depth / 2, blade, STOREY,
      depth, service || fold ? stone : bronze, service || fold ? Material.Stone : metal)
    if (top && service) {
      overflow(out, f, x, edge, z, rail, plan & 8 ? 1 : -1, stone)
      faceBox(out, f, x, edge + h - 0.83, z, 0, rail + 0.14, 3.41, 1.13, 0.18, reveal, metal)
      faceBox(out, f, x, edge + h - 0.19, z, 0, rail + 0.36, 3.72, 0.21, 0.69, satin, metal)
    }
    if (flags & CRACK) split(out, f, x, edge, z, center, rail + 0.14, h - 0.04)
    return
  }
  if (service) {
    // Stack the laundry vents opposite the stair, not at arbitrary room
    // addresses. The fixed masonry duct carries the whole grille by one end.
    const hand = plan & 8 ? 1 : -1
    const pier = hotel ? 2.67 : 3.19
    const run = BAY - pier
    const h = top ? 1.57 : 0.92
    const height = top ? STOREY + (hotel ? 2.81 : 2.24) : STOREY
    faceBox(
      out,
      f,
      x,
      y + height / 2,
      z,
      hand * run / 2,
      2.47,
      pier,
      height,
      1.77,
      stone - 0x171917,
      Material.Stone,
    )
    faceBox(out, f, x, edge + h / 2, z, 0, rail, BAY, h, 0.28, top ? stone : trim)
    if (top) {
      overflow(out, f, x, edge, z, rail, -hand, stone)
      faceBox(out, f, x, y + height - 0.46, z, hand * run / 2, 3.36, pier - 0.38, 0.72, 0.15, reveal, metal)
      faceBox(out, f, x, y + height, z, hand * (run / 2 - 0.1), 2.59, pier + 0.16, 0.19, 2.14, satin, metal)
    }
    for (let i = 0; i < 2; i++)
      faceBox(
        out,
        f,
        x,
        edge - 0.42 - i * 1.02,
        z,
        (-hand * pier) / 2,
        2.56 - i * 0.22,
        run,
        0.31,
        0.97,
        i ? 0x85827a : satin,
        metal,
      )
    if (flags & CRACK) split(out, f, x, edge, z, -hand * pier / 2, rail + 0.14, h - 0.04)
    return
  }
  const tier = Math.floor((floor - podium) / (hotel ? 3 : 2)) + (plan & 3) + +(x < 0)
  const crown = spec.district === 'crown'
  const beach = spec.district === 'lido'
  if (round) {
    // Short anodised returns carry the shadow of the shutter recess
    // round the corner. Keep the longer hotel balcony in pale stone.
    const inset = !top && (tier & 1)
    faceBox(out, f, x, edge + 0.48, z, u, rail, width, 1.04, 0.28,
      inset ? trim : stone, inset ? metal : Material.Stone)
    cornerShade(out, f, x, y, z, spec.yaw, fold, tier, trim, flags, room, beach || crown)
    return
  }

  const rhythm = plan & 3
  const phase = bay + ((plan >>> 2) & 3)
  const side = (phase + (floor >> 1)) & 1 ? 1 : -1
  const count = f.nx ? spec.baysZ : spec.baysX
  const aspect = plan >>> (f.nx ? 14 : 18)
  const accent = !fold && count > 2 && bay === 1 + (aspect % (count - 2))
  const short = f.nx ? spec.baysZ <= spec.baysX : spec.baysX < spec.baysZ
  const port = spec.district === 'sable'
  const square = resort && spec.baysX === spec.baysZ
  const belt = resort && (floor === spec.floors - 3 || floor % 7 === 0)
  const wing = club && !fold && (bay === 1 || bay === count - 2)
  const recess = (floor + (aspect & 3)) % 6 < 3 === (bay === 1)
  const reach = wing ? (top || belt ? terraceDepth : recess ? 0.56 : 1.12) : 0
  const curved =
    !wing && !fold && !port &&
    (resort ? spec.baysX > spec.baysZ && (phase & 1) === 0 : condo && rhythm === 2 && accent)

  // Full-height drops, not a change of rail colour on every floor. The
  // salt-exposed end closes behind a return; refits pair projecting fins;
  // older courts have deep single reveals, interrupted by open galleries.
  const blind = !!fold && short && count > 2
  const screened = port || square || rhythm === 3 || (renewed && rhythm === 2)
  if (!wing && !curved && (blind || screened || accent || phase % 3 === 0)) {
    const hand = -fold || (bay * 2 < count ? -(f.nz || -f.nx) : f.nz || -f.nx)
    // One end carries the bathroom light. The opposite return is
    // either a solid casting or a recessed exhaust on the same module.
    const slit = blind && fold === (plan & 16 ? 1 : -1)
    const pair = !blind && (port || renewed || accent)
    const vent = blind && !slit && (port || !renewed || (stack & 16))
    const pier = blind
      ? slit ? 2.12 : vent ? 1.85 : square ? 4.19 : 3.48
      : pair ? (port ? 1.38 : resort ? 0.79 : 1.04)
      : short ? 2.44 : 1.87
    // Both fins bite into the head even after a neighbouring floor has
    // taken a metre out of the party seam. Keep the turn clear of the
    // perpendicular pane. A slot behind the fins stays dark to the roof.
    const jamb = hand * (blind ? 2.61 : 2.39)
    const nose = jamb - hand * pier / 2
    // Recess alternating pairs of loggias between the deep wind
    // cheeks. The load-bearing grid and curtain track stay put.
    const pocket = !blind && (floor + (stack & 3)) % (hotel ? 6 : 5) < 2
    const front = blind ? 3.16 : pocket ? 2.71 : port ? 3.43 : accent ? 4.05 : 3.62
    const depth = front - windowLine
    const head = top ? (blind ? 1.68 : accent ? 1.19 : 0.84) : 0
    const height = STOREY + head
    const bearing = (39 * Math.PI) / 180 - spec.yaw
    const weather = crown && !pocket && !blind &&
      (f.nx ? f.nx * Math.cos(bearing) : f.nz * Math.sin(bearing)) > 0.22
    faceBox(out, f, x, y + height / 2, z, nose, windowLine + depth / 2,
      pier, height, depth, stone, Material.Stone)
    if (slit || vent) {
      // Recess the extract duct between unequal returns. The vertical
      // slot terminates at the course above, not through the parapet.
      faceBox(out, f, x, y + height / 2, z, -hand * 1.08, 2.53,
        0.89, height, 1.68, stone, Material.Stone)
    } else if (pair && !pocket) {
      const fin = jamb - hand * (pier + (port ? 0.53 : 0.77))
      // The narrow rib shields a track. On the refitted elevations
      // its folded, anodised return projects past the stone cheek.
      const clad = port || (renewed && (stack & 4))
      const blade = depth + (clad ? 0.21 : -0.33)
      if (weather && !top) {
        // The upper flange spans the depth of the reveal; taper the
        // free nose back down to the curtain track. The fin is inboard
        // of both possible bites and stays on the head after glass loss.
        const line = windowLine + blade / 2
        out.shape(Shape.Wedge, x + f.nz * fin + f.nx * line, mid + 0.04, z - f.nx * fin + f.nz * line,
          0.41, soffit, blade, clad ? trim : satin, metal, bladeTurns[31 - Math.clz32(f.bit)])
      } else
        faceBox(out, f, x, y + height / 2, z, fin, windowLine + blade / 2,
          port ? 0.23 : 0.41, height, blade, clad ? trim : stone, clad ? metal : Material.Stone)
    }
    const light = slit || (!blind && (pocket || belt || (!screened && !accent)))
    const sill = top ? stone : light ? stone - 0x25251f : port || pair ? reveal : trim
    const h = top ? 1.36 : light ? 1.24 : renewed ? 1.08 : 1.16
    faceBox(out, f, x, edge + h / 2, z, center, rail, span, h, 0.28,
      sill, light || top ? Material.Stone : metal)
    if (flags & CRACK) {
      if (pocket) split(out, f, x, edge, z, center, rail + 0.14, h - 0.04)
      else split(out, f, x, y + 0.71, z, nose, front, 1.78)
    }
    if (blind) {
      if (vent) {
        // The duct casing is the shadowed back of the recess. Its
        // folded lip turns out over the opening of each exhaust.
        faceBox(out, f, x, mid, z, hand * 0.06, 2.04, 1.44, soffit,
          0.54, fade ? 0x57544a : reveal, metal)
        if ((floor + (stack & 1)) % 2)
          faceBox(out, f, x, edge - 0.52, z, hand * 0.06, 2.65,
            1.46, 0.22, 0.83, patched ? satin : trim, metal)
      }
      return
    }

    // The shutter parks inside the fixed fin. With its leaf gone there
    // is a clear opening right back to the original curtain track.
    const stop = jamb - hand * (pier + (pair && !pocket ? 1.01 : 0))
    const run = width / 2 + hand * (stop - u)
    if (condo && pocket && !fold && !renewed && flags & COLUMN && !(flags & INTERIOR) && room & 8) {
      // A wall unit bolts to the recessed cheek, above the terrace
      // walk. Its outlet stays on the casing if the room glass goes.
      const at = nose - hand * 0.14
      faceBox(out, f, x, edge - 0.61, z, at, front + 0.24, 1.29, 0.87, 0.56,
        patched ? satin : 0xc2b599, metal)
      faceBox(out, f, x, edge - 0.61, z, at - hand * 0.13, front + 0.52, 0.83, 0.59, 0.09, reveal, metal)
    } else if (!top && !fold && (room & 7) < (hotel ? 1 : 2)) {
      railGarden(out, f, x, edge + h, z, stop - hand * run * 0.45, rail, room, trim)
    } else if (glazed && flags & COLUMN && !(flags & INTERIOR) && (room & 7) < (port ? 7 : 5)) {
      const slide = (0.19 + ((room >>> 6) & 7) * 0.095) * run
      // In sheltered bays the storm leaves travel along the outer
      // face of the reveal. Opposite them are recessed timber shutters.
      // The stops and swept width stay inside the same two jambs.
      const outer = !fold && (pocket || (stack & 64))
      const shutter = port ? (room & 32 ? 0x849292 : trim)
        : outer ? (stack & 16 ? trim : patched ? 0xc6b897 : 0x9e6949)
        : renewed ? (room & 32 ? satin : 0xa47b59) : patched ? 0xc2bfad : 0xaf956c
      const at = stop - hand * slide / 2
      const material = port || renewed ? metal : Material.Wood
      // Crown's exposed drops use tilted alloy wings. On the beachfront
      // they protect the recessed suites only: the deep cheeks already
      // shade the others. Keep the original track at the shorter stops.
      if ((weather || (beach && pocket)) && slide > 0.94)
        stormLeaf(out, f, x, edge, z, at, slide, crown ? satin : shutter, crown ? metal : material)
      else
        faceBox(out, f, x, mid, z, at, outer ? 2.43 : 1.85, slide, soffit,
          0.18, shutter, material)
    } else if (!fold && pocket && glazed && flags & COLUMN && !(flags & INTERIOR) && room & 128) {
      const at = stop - hand * run / 2
      if (beach)
        dropArm(out, f, x, edge, z, at, run, 0.71 + ((room >>> 8) & 3) * 0.22,
          renewed ? trim : 0xc48a52, false)
      else
        faceBox(out, f, x, edge - 0.99, z, at, 2.67, run, 2.04, 0.12,
          renewed ? trim : 0xb19c7e, metal)
    }
    return
  }

  const folded = wing && finish === beachfront
  const h = top ? 1.42 : belt ? 1.34 : folded ? DECK + 1.07 : renewed ? 1.04 : 1.19
  if (fold) {
    faceBox(out, f, x, edge + h / 2, z, center, rail, span, h, 0.28, stone, Material.Stone)
    cornerShade(out, f, x, y, z, spec.yaw, fold, tier, trim, flags, room, beach || crown)
    if (!top && (room & 7) < (condo ? 2 : 1))
      railGarden(out, f, x, edge + h, z, -fold * 1.28, rail, room, patched ? stone : trim)
    if (flags & CRACK) split(out, f, x, edge, z, center, rail + 0.14, h - 0.04)
    return
  }
  if (wing) {
    const windward = !top && !belt && recess ? (bay === 1 ? -1 : 1) * (f.nz || -f.nx) : 0
    sunDeck(out, f, x, edge, z, h, reach, stone, windward, finish, glazed, stack)
    if (top) {
      // West and north returns get a drain; on the sunny projection
      // the last 1.8 m holds a built-in planter, clear of the pool walk.
      const bearing = (39 * Math.PI) / 180 - spec.yaw
      const sun = f.nx * Math.cos(bearing) + f.nz * Math.sin(bearing)
      if (sun > 0.32) {
        const u = side * 1.87
        const r = rail + reach - 0.41
        faceBox(out, f, x, edge + 0.61, z, u, r, 1.84, 0.69, 0.63, 0xad7452)
        out.shape(
          Shape.Mesh,
          x + f.nz * u + f.nx * r,
          edge + 0.94,
          z - f.nx * u + f.nz * r,
          f.nx ? 1.27 : 2.18,
          2.16,
          f.nx ? 2.18 : 1.27,
          0x748548,
          Material.Leaf,
        )
      } else overflow(out, f, x, edge, z, rail + reach, side, stone)
    }
  } else if (curved) bow(out, f, x, edge, z, h, stone)
  else faceBox(out, f, x, edge + h / 2, z, center, rail, span, h, 0.28, stone, Material.Stone)
  if (flags & CRACK) split(out, f, x, edge, z, 0, curved ? 3.51 : rail + reach + 0.14, h - 0.04)
  if (!wing && (belt || top))
    faceBox(out, f, x, edge - 0.17, z, u, 1.78, width, 0.36, 0.37, reveal, metal)
  // The return between suites is anchored to this ceiling, separate
  // from the rail mounted on the storey below.
  const cheek = folded ? 0.41 : resort ? 0.19 : hotel ? 0.64 : 0.83
  const projection = resort && !wing && !top && !belt ? (recess ? 0.43 : 0.88) : 0
  faceBox(
    out,
    f,
    x,
    mid,
    z,
    u + side * (width / 2 - cheek / 2),
    2.15 + projection / 2,
    cheek,
    soffit,
    1.24 + projection,
    folded ? stone : resort ? satin : hotel ? stone : trim,
    resort && !folded ? metal : Material.Stone,
  )
  // A guest can draw the sun shade independently of the other suites.
  // It replaces the fixed sash; keep the cassette under this bay's soffit.
  const occupied = !top && !!(flags & COLUMN) && !(flags & (GLASS | INTERIOR))
  if (occupied && (room & 7) < 2) {
    const drop = 0.89 + ((room >>> 4) & 3) * 0.38
    const cloth = hotel ? (plan & 32 ? 0xd9be8f : 0x6c9b96) : room & 256 ? 0xac6244 : 0xd5bf99
    const shade = -side * 0.52
    faceBox(out, f, x, edge - drop / 2, z, shade, 2.48, 3.57, drop, 0.12, cloth, Material.Paint)
  } else if (occupied && hotel && !resort && room & 4)
    faceBox(out, f, x, mid, z, -side * 1.86, 1.84, 1.48, soffit, 0.23, trim, Material.Wood)
  else if (occupied && !belt && (room & 24) === 16) {
    // The screen is fixed at the head outside the balcony walk. Its
    // colour belongs to the stack, but guests set their own pull.
    const pull = (room >>> 8) & 7
    const drop = 0.69 + pull * 0.18
    const w = stack & 1 ? 2.62 : 3.53
    const at = side * (2.07 - w / 2)
    const cloth = stack & 32 ? trim : hotel ? 0xc69963 : 0xc88562
    // Keep the drop vertical over a deep deck or the potted palm
    // carried by the plate below. Its lease is one floor earlier.
    if (!wing && beach && (curved || (hash32(address ^ ((floor - 1) << 12)) & 7) !== 6))
      dropArm(out, f, x, edge, z, at, w, drop, cloth, pull > 3)
    else {
      faceBox(out, f, x, edge - drop / 2, z, at, 2.74, w, drop + 0.055, 0.1, cloth, Material.Paint)
      if (pull > 3)
        faceBox(out, f, x, edge - drop, z, at, 2.75, w + 0.07, 0.13, 0.21, satin, metal)
    }
  } else if (occupied && (room & 24) === 8) {
    // A storm shutter or replacement screen at the window track,
    // behind the clear passage rather than across the balcony.
    const w = 1.28 + ((room >>> 9) & 7) * 0.41
    const cloth = renewed || patched ? 0xc2c3b4 : room & 64 ? trim : 0xa98967
    faceBox(out, f, x, mid, z, side * (w / 2 - 2.6), 1.8, w, soffit, 0.15, cloth, metal)
  }
  if (!curved) {
    if (top || belt)
      faceBox(out, f, x, edge + h, z, 0, rail + reach, BAY, 0.17, 0.34, trim, metal)
    if (condo && occupied && (room & 7) === 3) {
      // A folded sun towel rides the parapet, not the floor above it.
      const rack = side * (0.59 + ((room >>> 6) & 3) * 0.38)
      const size = room & 32 ? 1.56 : 0.93
      faceBox(out, f, x, edge + h + 0.02, z, rack, rail, size, 0.09, 0.46, 0xeadcc0, Material.Paint)
      faceBox(
        out,
        f,
        x,
        edge + h - 0.23,
        z,
        rack,
        rail + 0.21,
        size,
        0.61,
        0.06,
        room & 128 ? 0x4c9598 : 0xcd7654,
        Material.Paint,
      )
    } else if (!top && (room & 7) === 6) {
      // A tall pot against the door, not on the cantilevered end of the
      // sun deck. Keep the same clear pass on the other half of the bay.
      faceBox(out, f, x, edge + 0.63, z, side * 1.14, 2.39, 1.96, 0.74, 0.66, 0xa77754)
      // The wind-bent spray shares the roof nursery's live mesh. Root
      // the tall growth in a short stem, not at a floating centre.
      const stem = ((room >>> 8) & 7) * 0.094
      if (stem)
        faceBox(out, f, x, edge + 0.97 + stem / 2, z, side * 1.14, 2.39,
          0.059, stem + 0.06, 0.059, 0x6e5233, Material.Wood)
      out.shape(
        Shape.Mesh,
        x + f.nx * 2.39 + f.nz * side * 1.14,
        edge + 0.98 + stem,
        z + f.nz * 2.39 - f.nx * side * 1.14,
        f.nx ? 1.21 : 2.16,
        1.54 + stem,
        f.nx ? 2.16 : 1.21,
        room & 128 ? 0x7d9240 : 0x4c743f,
        Material.Leaf,
      )
    }
  }
}
