import { hash32, set, v3, yawQuat } from '../core/math'
import { Batch, Material, Shape, UNPOWERED_GLASS } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec } from '../core/world'
import { splitLight } from './glazing'
import { faceBox, faceSign, faces, fracture, split } from './hotel-detail'
import type { Face } from './hotel-detail'
import {
  CHARRED, COLUMN, CRACK, DECK, EXPOSED, FLUE_DIAMETER, GLASS, INTERIOR, isFlue, SLAB, STRIPPED,
} from './support'
import { enclosure, hallRoof, lamp, stationRoof, strut, workFloor } from './works-detail'

const half = BAY / 2,
  soffit = STOREY - DECK,
  metal = Material.Metal,
  paint = Material.Paint,
  iron = 0x444849,
  oxide = 0x88492f,
  nickel = 0xadafa5,
  amber = 0xd99d40,
  marine = 0x386681,
  chalk = 0xdcd3bc
const slipform = [0xc4baa7, 0xbeb4a4, 0xcdc7b9, 0xd1c6b3]
export const quay = [0xc85929, 0xbd4927, 0xd36928, 0xc66835] as const
const a = v3(),
  b = v3()

// A steel pier and its liner retain their gauge and fittings when severed.
// The head plate itself belongs to the deck above and is not duplicated.
export function loosePost(spec: BuildingSpec, flue: boolean, width: number, height: number, flags: number): Batch {
  const skin = new Batch(flue ? 6 : 3)
  const enamel = flags & CHARRED ? 0x603c2c : quay[spec.id & 3]
  post(skin, 0, -height / 2, 0, width, flags, 0, flue, !flue, flue ? 0xad9b7c : enamel, height)
  return skin
}

function post(
  out: Batch,
  x: number,
  y: number,
  z: number,
  width: number,
  flags: number,
  broken: number,
  flue: boolean,
  crane: boolean,
  color: number,
  h = flags & SLAB ? soffit : STOREY,
): void {
  if (flue) {
    out.shape(Shape.Cylinder, x, y + h / 2, z, width, h, width, color, metal)
    out.shape(Shape.Cylinder, x, y + 0.34, z, 2.66, 0.17, 2.66, oxide, metal)
    // A leaking flange leaves two runs on the downwind side of the liner.
    out.box(x, y + 1.64, z + 1.23, 0.21, 2.53, 0.06, 0x924a2d, Material.Ruin)
    out.box(x + 0.19, y + 2.1, z + 1.2, 0.075, 1.65, 0.07, 0xa36444, Material.Ruin)
    if (flags & CRACK) {
      out.shape(Shape.Cylinder, x, y + h - 0.32, z, 2.62, 0.17, 2.68, oxide, metal)
      out.shape(Shape.Cylinder, x, y + h - 0.18, z, 2.68, 0.1, 2.56, iron, metal)
    }
    return
  } else if (crane) {
    // A box pier cripples at its head plate rather than shedding concrete.
    const crush = flags & CRACK ? 0.28 : 0
    out.box(x, y + (h - crush) / 2, z, width, h - crush, width, color, metal)
    if (crush) {
      out.box(x, y + h - 0.19, z, width + 0.18, 0.18, width + 0.18, oxide, metal)
      out.box(x, y + h - 0.05, z, width + 0.33, 0.1, width + 0.33, iron, metal)
    }
    return
  } else {
    out.box(x, y + h / 2, z, width, h, width, color)
  }
  if (!(flags & CRACK)) return
  const f = faces[broken & 1 ? 0 : broken & 2 ? 1 : broken & 4 ? 2 : 3]
  split(out, f, x, y + 1.07, z, 0, width / 2, 1.43)
  out.shape(
    Shape.Rock,
    x,
    y + h - 0.28,
    z,
    width + 0.25,
    0.67,
    width + 0.16,
    0x887663,
    Material.Ruin,
  )
}

// Each face owns 90 degrees plus a return wherever the next face is an
// internal party line. A broken adjacent face never grows a new return.
const arcs = faces.map((f) => {
  const bearing = Math.atan2(-f.nx, f.nz)
  return Array.from({ length: 8 }, (_, i) => {
    const angle = bearing + ((i - 3.5) * Math.PI) / 8
    const x = -Math.sin(angle),
      z = Math.cos(angle)
    const other = i >= 2 && i <= 5 ? 0 : f.nx ? (z < 0 ? 4 : 8) : x < 0 ? 1 : 2
    return { x, z, other, turn: yawQuat(angle) }
  })
})
const chord = 2 * 2.94 * Math.tan(Math.PI / 16)

function binWall(
  out: Batch,
  i: number,
  x: number,
  y: number,
  z: number,
  exterior: number,
  color: number,
  riser: boolean,
  flags: number,
  wash: number,
  streak: number,
): void {
  const f = faces[i]
  const panels = arcs[i]
  for (let j = 0; j < panels.length; j++) {
    const p = panels[j]
    if (p.other & exterior) continue
    out.rotatedBox(
      x + p.x * 2.82,
      y + soffit / 2,
      z + p.z * 2.82,
      chord,
      soffit,
      0.24,
      p.turn,
      color - (j === streak ? wash : j === streak + 1 ? (wash >> 1) & 0x7f7f7f : 0),
    )
  }
  if (flags & CRACK) split(out, f, x, y + 0.41, z, 0, 2.982, 2.41)
  if (riser) {
    faceBox(out, f, x, y + 0.49, z, 0, 3, 0.48, 0.13, 0.41, oxide, metal)
    out.shape(
      Shape.Cylinder,
      x + f.nx * 3.12,
      y + STOREY / 2,
      z + f.nz * 3.12,
      0.22,
      STOREY,
      0.22,
      nickel,
      metal,
    )
  } else if (!y) {
    faceBox(out, f, x, y + 1.24, z, 0, 2.93, 1.83, 2.48, 0.28, iron, metal)
    const bay = Math.floor((f.nx ? z : x) / BAY)
    const keyed = (bay + i) & 1
    const hand = streak & 1 ? 1 : -1
    const enamel = keyed ? (streak & 2 ? marine : 0x4a686b) : streak & 4 ? 0x786b5a : 0x666759
    faceBox(out, f, x, 1.14, z, 0, 3.08, 1.54, 2.28, 0.13, enamel, metal)
    if (keyed) {
      // A gate notice on the chord over the hopper entrance. Its bracket
      // lands on the drum, never on the riser of the adjacent bin.
      faceBox(out, f, x, 2.72, z, 0, 2.97, 2.46, 0.54, 0.27, iron, metal)
      faceSign(out, f, x, 2.72, z, 0, 3.105, 2.39, 0.46, 'industrial', (bay << 8) ^ streak ^ i)
      // Lockout station on the latch side. The cable runs down from
      // the sign casing; the back box reaches the curve of this drum.
      const at = hand * 1.07
      faceBox(out, f, x, 1.99, z, at, 2.91, 0.057, 1.04, 0.075, nickel, metal)
      faceBox(out, f, x, 1.37, z, at, 2.86, 0.27, 0.42, 0.36, streak & 2 ? amber : oxide, paint)
      faceBox(out, f, x, 1.41, z, at, 3.05, 0.17, 0.21, 0.069, iron, metal)
      faceBox(out, f, x, 1.36, z, at, 3.1, 0.09, 0.09, 0.055, 0xea5a31, paint)
    }
    if (keyed || streak & 2) {
      // Armoured sight slot in the fire door. The lock plate sits at the
      // free end of the panic bar, not on the curved concrete behind it.
      faceBox(out, f, x, 1.63, z, -hand * 0.34, 3.157, 0.38, 0.58, 0.058, nickel, metal)
      faceBox(out, f, x, 1.63, z, -hand * 0.34, 3.184, 0.29, 0.47, 0.026, 0x152630, metal)
      faceBox(out, f, x, 1.02, z, hand * 0.62, 3.18, 0.17, 0.29, 0.13, iron, metal)
      faceBox(out, f, x, 1.03, z, 0, 3.19, 1.31, 0.095, 0.11, keyed ? amber : nickel, metal)
    } else {
      // Twin service leaves with a scuffed stainless toe guard.
      faceBox(out, f, x, 1.13, z, 0, 3.16, 0.042, 2.26, 0.05, iron, metal)
      faceBox(out, f, x, 0.19, z, 0, 3.16, 1.49, 0.31, 0.04, nickel, metal)
      faceBox(out, f, x, 1.06, z, hand * 0.16, 3.19, 0.075, 0.43, 0.13, amber, metal)
    }
    lamp(out, f, x, y + 2.36, z, 0, 3.1)
  }
}

// A length of grating hung off a machine casing. The posts land in this
// length's toe beam: an adjoining section can fall away at either joint.
function catwalk(out: Batch, f: Face, x: number, y: number, z: number, edge: number): void {
  const side = Math.sign(edge)
  faceBox(out, f, x, y, z, 0, edge - side * 0.84, BAY, 0.19, 1.78, iron, metal)
  faceBox(out, f, x, y + 0.1, z, 0, edge, BAY, 0.29, 0.12, oxide, metal)
  for (let s = -1; s <= 1; s += 2)
    faceBox(out, f, x, y + 0.62, z, s * 2.17, edge, 0.1, 1.15, 0.1, amber, paint)
  faceBox(out, f, x, y + 0.68, z, 0, edge, BAY, 0.07, 0.08, nickel, metal)
  faceBox(out, f, x, y + 1.19, z, 0, edge, BAY, 0.11, 0.12, amber, paint)
}

// The middle bank is fed by an enclosed conveyor gallery. Its head house
// and each length of hood bear directly on one bin's cast collar.
function gallery(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  head: boolean,
  flags: number,
  elevator: boolean,
): void {
  out.shape(Shape.Cylinder, x, y + 0.17, z, 5.98, 0.34, 5.98, 0x888376, metal)
  const h = head ? (elevator ? 5.51 : 3.84) : elevator ? 2.31 : 1.84
  const d = head ? 4.08 : 2.54
  catwalk(out, f, x, y + 0.54, z, 2.89)
  faceBox(out, f, x, y + h / 2, z, 0, 0, BAY, h, d, head ? chalk : 0x778687, metal)
  faceBox(out, f, x, y + h + 0.13, z, 0, 0, BAY, 0.26, d + 0.38, 0x605f58, metal)
  faceBox(out, f, x, y + h * 0.5, z, -2.85, 0, 0.19, h, d + 0.16, oxide, metal)
  if (head && !(flags & (GLASS | STRIPPED))) {
    for (let side = -1; side <= 1; side += 2)
      faceBox(
        out,
        f,
        x,
        y + h - 0.89,
        z,
        0,
        (side * d) / 2,
        4.77,
        0.99,
        0.1,
        0x355761,
        Material.Glass,
      )
  }
  if (head) {
    faceBox(out, f, x, y + 1.58, z, 1.72, 2.06, 1.03, 1.88, 0.11, oxide, metal)
    if (elevator) {
      faceBox(out, f, x, y + h - 1.63, z, 0, 2.22, 5.86, 0.26, 0.73, marine, metal)
      faceBox(out, f, x, y + h / 2, z, -1.84, -2.09, 0.81, h, 0.58, oxide, metal)
    }
    // Dust collector, with a pale bleed cap rather than a burner.
    out.shape(Shape.Cylinder, x, y + h + 0.97, z, 1.62, 1.47, 1.62, nickel, metal)
    out.shape(Shape.Cone, x, y + h + 1.91, z, 2.11, 0.45, 2.11, chalk, metal)
    lamp(out, f, x, y + h + 0.12, z, 0, d / 2 + 0.19)
  }
}

function binCap(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  seed: number,
  service: boolean,
): void {
  out.shape(Shape.Cylinder, x, y + 0.12, z, 5.98, 0.24, 5.98, 0x72736c, metal)
  const flashing = service ? 0xaaa497 : 0xb6afa0
  const worn = flashing - ((seed >>> 5) & 3) * 0x050607
  out.shape(Shape.Cone, x, y + 0.64, z, 5.83, 0.96, 5.83, worn, Material.Roof)
  out.shape(Shape.Cylinder, x, y + 0.8, z, 2.48, 0.76, 2.48, 0x78634e, metal)
  out.shape(Shape.Cylinder, x, y + 1.19, z, 1.76, 0.06, 1.76, 0x292b29, Material.Rubber)
  // Trapped slide on a pair of runners, with part of the throat showing.
  for (let s = -1; s <= 1; s += 2)
    faceBox(out, f, x, y + 1.23, z, 0.46, s * 0.98, 3.16, 0.17, 0.15, iron, metal)
  faceBox(out, f, x, y + 1.34, z, (seed & 7) * 0.14, 0, 2, 0.16, 2.04, nickel, metal)
  faceBox(out, f, x, y + 0.92, z, 0, -1.64, 0.44, 1.45, 0.44, oxide, metal)
  faceBox(out, f, x, y + 1.65, z, 0, -1.64, BAY, 0.47, 0.63, 0x797b72, metal)
  if (service) catwalk(out, f, x, y + 0.88, z, -2.89)
  if ((seed & 12) === 0) lamp(out, f, x, y + 1.65, z, 0, -1.3)
}

function plate(
  out: Batch,
  x: number,
  y: number,
  z: number,
  exterior: number,
  torn: number,
  round: boolean,
  top: boolean,
  trim: number,
  tint: number,
  seed: number,
): void {
  const mid = y - DECK / 2
  const curved = round && exterior
  const cut = top ? 0.52 : 0.56 + (seed & 7) * 0.062
  // Square backing behind the slip-formed face seals the valley between
  // adjoining drums. On a corner this becomes a quarter lap.
  const lap = round ? exterior : 0
  const west = lap & 1 ? 2.34 : torn & 1 ? cut : 0
  const east = lap & 2 ? 2.34 : torn & 2 ? cut : 0
  const north = lap & 4 ? 2.34 : torn & 4 ? cut : 0
  const south = lap & 8 ? 2.34 : torn & 8 ? cut : 0
  const cx = x + (west - east) / 2,
    cz = z + (north - south) / 2,
    w = BAY - west - east,
    d = BAY - north - south
  if (curved) out.shape(Shape.Cylinder, x, mid, z, 5.96, DECK, 5.96, tint)
  out.box(
    cx,
    curved ? mid - 0.018 : mid,
    cz,
    w,
    DECK,
    d,
    tint,
    top ? Material.Roof : Material.Concrete,
  )
  if (!torn) return
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i]
    if (!(f.bit & torn)) continue
    const px = curved ? x + f.nx * 2.68 : cx + (f.nx * w) / 2
    const pz = curved ? z + f.nz * 2.68 : cz + (f.nz * d) / 2
    const span = curved ? 3.05 : f.nx ? d : w
    fracture(out, f, px, y, pz, span, 0, exterior & f.bit ? trim : 0, hash32(seed ^ f.bit))
    if (round && !top) {
      // Compacted meal left on the broken lip. Airborne dust belongs to
      // the pressure front, not a cloud of permanently attached particles.
      out.shape(
        Shape.Rock,
        px - f.nx * 0.77,
        y + 0.07,
        pz - f.nz * 0.77,
        f.nx ? 1.88 : 2.84,
        0.53 + (seed & 3) * 0.14,
        f.nx ? 2.84 : 1.88,
        0xe0d5be,
        Material.Ruin,
      )
    }
  }
}

function stack(out: Batch, x: number, y: number, z: number, seed: number, flags: number): void {
  const h = 4.35 + (seed & 7) * 0.4
  const live = flags & COLUMN && !(flags & (CHARRED | STRIPPED))
  out.shape(Shape.Cylinder, x, y + 0.43, z, 3.16, 0.86, 3.16, iron, metal)
  out.shape(Shape.Cylinder, x, y + h / 2, z, 2.43, h, 2.43, 0xb9aa90)
  out.shape(Shape.Cylinder, x, y + h - 1.5, z, 2.48, 1.65, 2.48, 0xb3492b, paint)
  out.shape(Shape.Cylinder, x, y + h - 0.19, z, 2.62, 0.45, 2.62, iron, metal)
  out.shape(Shape.Cylinder, x, y + h + 0.05, z, 2.26, 0.06, 2.26, 0x211f1d, metal)
  // The hot refractory is inside the soot ring. Power loss extinguishes
  // it through the same riser as the obstruction lamp, even after a split.
  if (live) {
    out.shape(Shape.Cylinder, x, y + h + 0.09, z, 1.73, 0.04, 1.73, 0xff6321, paint, undefined, 2.8)
    out.shape(Shape.Cylinder, x, y + h + 0.12, z, 1.27, 0.04, 1.27, 0x422722, metal)
  }
  out.box(x + 1.19, y + h / 2, z, 0.091, h - 0.58, 0.24, oxide, Material.Ruin)
  out.box(x - 1.29, y + h * 0.5, z, 0.19, h, 0.18, iron, metal)
  out.box(x - 1.29, y + h + 0.15, z, 0.27, 0.31, 0.27, 0xff4929, paint, 4.5)
}

// One insulated steam main and its return down the boiler aisle, rather
// than pipes disappearing through every stack. The relief valve is at the
// blind end, on the same shoe as the pipe it vents.
function steamMain(out: Batch, f: Face, x: number, y: number, z: number, end: boolean): void {
  faceBox(out, f, x, y + 0.36, z, 0, 0, 0.63, 0.72, 2.33, 0x767263)
  for (let s = -1; s <= 1; s += 2) {
    const px = x + s * 0.64 * f.nx,
      pz = z + s * 0.64 * f.nz
    set(a, px - f.nz * half, y + 1, pz + f.nx * half)
    set(b, px + f.nz * half, y + 1, pz - f.nx * half)
    out.beamBetween(a, b, s < 0 ? 0.58 : 0.82, s < 0 ? oxide : nickel, metal)
  }
  if (!end) return
  const px = x + f.nx * 0.64,
    pz = z + f.nz * 0.64
  out.shape(Shape.Cylinder, px, y + 2.07, pz, 0.49, 2.19, 0.49, chalk, metal)
  out.shape(Shape.Cylinder, px, y + 1.68, pz, 0.83, 0.36, 0.83, oxide, metal)
  out.shape(Shape.Cylinder, px, y + 3.14, pz, 0.71, 0.31, 0.71, nickel, metal)
  out.shape(Shape.Cylinder, px, y + 3.3, pz, 0.51, 0.04, 0.51, iron, metal)
}

// A flue's feed rises off the small return, passing above the steam
// main. The flange halves butt at the grid joint. One half is welded to
// the shaft, the other supported on the tee even if the shaft disappears.
function takeoff(out: Batch, f: Face, x: number, y: number, z: number, shaft: boolean): void {
  const hand = (f.nz || f.nx) * (shaft ? 1 : -1)
  const socket = shaft ? hand * 1.07 : -0.64
  const mid = (hand * half + socket) / 2
  faceBox(out, f, x, y + 1.82, z, 0, mid, 0.81, 0.63, half - hand * socket, nickel, metal)
  faceBox(out, f, x, y + 1.82, z, 0, hand * 2.83, 0.98, 0.77, 0.18, oxide, metal)
  if (!shaft) faceBox(out, f, x, y + 1.52, z, 0, socket, 0.86, 1.28, 0.72, 0x9c8b73, metal)
}

// A geared headstock and tailstock on a common bed above the surviving
// floor. The carriage and work go first; the cast bed stays with its bolts.
function lathe(out: Batch, f: Face, x: number, y: number, z: number, flags: number): void {
  const r = 1.31
  faceBox(out, f, x, y + 0.42, z, 0, r, 3.65, 0.84, 0.89, 0x426c68, metal)
  faceBox(out, f, x, y + 0.87, z, 0, r, 3.81, 0.14, 1.08, iron, metal)
  faceBox(out, f, x, y + 1.31, z, -1.36, r, 0.99, 0.79, 1.02, 0x64928a, metal)
  faceBox(out, f, x, y + 1.19, z, 1.42, r, 0.44, 0.58, 0.63, 0x64928a, metal)
  if (flags & STRIPPED) return
  const px = x + f.nx * r,
    pz = z + f.nz * r
  set(a, px - f.nz * 0.9, y + 1.31, pz + f.nx * 0.9)
  set(b, px + f.nz * 1.23, y + 1.31, pz - f.nx * 1.23)
  out.beamBetween(a, b, 0.29, nickel, metal)
  set(b, px - f.nz * 0.53, y + 1.31, pz + f.nx * 0.53)
  out.beamBetween(a, b, 0.69, iron, metal)
  faceBox(out, f, x, y + 1.12, z, 0.52, r + 0.25, 0.59, 0.48, 0.65, amber, paint)
}

// One ladder line on the return wall, clear of the loading seals. Each
// flight hangs from its own head bracket, including the roof walk-off.
function access(out: Batch, f: Face, x: number, y: number, z: number, top: boolean): void {
  const u = 2.55
  const h = top ? STOREY + 1.07 : STOREY
  faceBox(out, f, x, y + soffit - 0.12, z, u, 3.08, 0.84, 0.18, 0.82, iron, metal)
  for (let s = -1; s <= 1; s += 2)
    faceBox(out, f, x, y + h / 2, z, u + s * 0.33, 3.43, 0.09, h, 0.11, amber, paint)
  for (let i = 1; i <= 10; i++)
    faceBox(out, f, x, y + i * (STOREY / 10), z, u, 3.43, 0.66, 0.061, 0.07, nickel, metal)
  if (!top) return
  faceBox(out, f, x, y + STOREY + 0.07, z, 2.22, 2.88, 1.53, 0.15, 1.08, iron, metal)
  for (let s = -1; s <= 1; s += 2)
    faceBox(out, f, x, y + h, z, u + s * 0.33, 2.91, 0.09, 0.11, 1.14, amber, paint)
}

function eave(out: Batch, f: Face, x: number, y: number, z: number, plant: boolean): void {
  // Keep even the foot of the knee above the glazing slit.
  faceBox(out, f, x, y - 0.15, z, 0, 3.42, BAY, 0.17, 1.4, plant ? iron : marine, metal)
  faceBox(out, f, x, y - 0.21, z, 0, 4.09, BAY, 0.36, 0.14, plant ? amber : chalk, paint)
  strut(out, f, x, y, z, -2.74, -0.69, 2.81, -2.74, -0.19, 3.96, 0.15, iron)
}

// After a roof joint opens, expose the two bents fixed to this plate.
// End the sheared chords at different heights; no rib reaches a lost bay.
function tornRoof(out: Batch, f: Face, x: number, y: number, z: number, seed: number): void {
  const rise = 1.02 + (seed & 3) * 0.14
  faceBox(out, f, x, y + rise, z, 0, 0, 4.57, 0.19, 0.29, marine, metal)
  for (let s = -1; s <= 1; s += 2) {
    const u = s * 2.11
    const reach = s === 1 ? 1.63 : 0.92
    strut(out, f, x, y, z, u, 0, -2.29, u, rise, 0, 0.2, oxide)
    strut(out, f, x, y, z, u, 0, 0.94, u, rise, 0, 0.16, iron)
    strut(out, f, x, y, z, u, rise, 0, u, rise - 0.54, reach, 0.2, oxide)
    strut(out, f, x, y, z, u, rise - 0.54, reach, u - s * 0.28, 0.18, reach + 0.57, 0.14, nickel)
  }
  faceBox(out, f, x, y + rise * 0.5, z, 0, -1.14, 4.66, 0.13, 0.23, nickel, metal)
  // One standing seam is still crimped over the ridge. Its loose apron
  // folds past the purlin, between the two broken outer rafters.
  const width = 1.37 + ((seed >>> 3) & 3) * 0.17
  const u = (seed & 4 ? 1 : -1) * (1.99 - width / 2)
  const px = x + f.nz * u,
    pz = z - f.nx * u
  set(a, px - f.nx * 1.14, y + rise / 2 + 0.07, pz - f.nz * 1.14)
  set(b, px, y + rise + 0.11, pz)
  const w = f.nx ? 0.058 : width,
    d = f.nx ? width : 0.058
  out.beamBetween(a, b, w, nickel, metal, Shape.Box, 0, d)
  set(a, px + f.nx * 0.79, y + rise - 0.63, pz + f.nz * 0.79)
  out.beamBetween(b, a, w, 0x768584, metal, Shape.Box, 0, d)
  faceBox(out, f, x, a.y, z, u, 0.79, width, 0.08, 0.14, chalk, metal)
}

// Flush cheek plate over the upper end of the diagonal. Only a peeled
// connection shows the pair of projecting square nuts on the through bolts.
function seat(out: Batch, f: Face, x: number, y: number, z: number, side: number, open: boolean): void {
  faceBox(out, f, x, y, z, side * 2.57, 2.94, 0.76, 0.35, 0.072, iron, metal)
  if (!open) return
  for (let i = 0; i < 2; i++)
    faceBox(out, f, x, y, z, side * (2.38 + i * 0.36), 2.76, 0.09, 0.09, 0.56, nickel, metal)
}

// The lower rail is hung from the upper girder, not borrowed from the
// slab below it. A panel hit takes its whole welded triangle with it.
function lattice(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  color: number,
  direction: number,
  crane: boolean,
  lit: boolean,
  fascia: boolean,
): void {
  const u = direction * 2.75
  faceBox(out, f, x, y + 2.92, z, 0, 2.76, BAY, 0.4, 0.31, crane ? color : marine, metal)
  faceBox(out, f, x, y + 0.19, z, 0, 2.76, BAY, 0.38, 0.29, iron, metal)
  faceBox(out, f, x, y + 1.57, z, -2.77, 2.76, crane ? 0.42 : 0.21, 3.14, 0.38, color, metal)
  // Closed square braces below the travelling bridge; open rolled
  // sections above. The pale runway fascia covers the topmost seats.
  strut(out, f, x, y, z, -u, 0.19, 2.76, u, 2.92, 2.76, crane ? 0.25 : 0.14, color, crane)
  if (crane && !fascia) seat(out, f, x, y + 2.92, z, direction, false)
  if (!crane) {
    faceBox(out, f, x, y + 1.1, z, 0, 2.9, BAY, 0.11, 0.12, amber, paint)
    if (direction > 0) faceBox(out, f, x, y + 1.52, z, 1.59, 2.69, 0.23, 3.08, 0.37, nickel, metal)
  } else if (!y) {
    faceBox(out, f, x, 0.54, z, -2.37, 2.56, 1.22, 1.08, 0.79, iron, metal)
    faceBox(out, f, x, 1.15, z, -2.66, 2.76, 0.77, 0.22, 0.47, amber, paint)
  }
  if (lit) lamp(out, f, x, y + 2.88, z, 1.84, 2.97)
}

// Keep the actual upper joint, not a random diagonal in the breach.
// The remaining half rail cantilevers from the deck's centre outrigger.
function tornKnee(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  color: number,
  seed: number,
  side: number,
  crane: boolean,
): void {
  const drop = 0.88 + ((seed >>> 5) & 7) * 0.072
  if (!crane) strut(out, f, x, y, z, 0, -0.19, 1.77, 0, -0.46, 2.76, 0.18, iron)
  faceBox(out, f, x, y - 0.48, z, side * 1.39, 2.76, 3.07, 0.4, 0.31, crane ? color : marine, metal)
  seat(out, f, x, y - 0.48, z, side, true)
  strut(out, f, x, y, z, side * 2.75, -0.48, 2.76, side * 1.86, -drop, 2.05, crane ? 0.23 : 0.14, color, crane)
}

function craneDeck(
  out: Batch,
  x: number,
  y: number,
  z: number,
  top: boolean,
  color: number,
  cuts: number,
): void {
  if (top) {
    out.box(x, y - DECK / 2, z, BAY, DECK, BAY, iron, metal)
    return
  }
  // A torn web does not take the walking surface off its own girder.
  const west = cuts & 1 ? 0.94 : 0,
    east = cuts & 2 ? 0.94 : 0,
    north = cuts & 4 ? 0.94 : 0,
    south = cuts & 8 ? 0.94 : 0
  const cz = z + (north - south) / 2,
    span = BAY - north - south
  out.box(x + (west - east) / 2, y - 0.15, z, BAY - west - east, 0.3, 1.41, color, metal)
  out.box(x, y - 0.18, cz, 1.35, 0.32, span, color, metal)
  out.box(x, y - 0.01, cz, 0.91, 0.04, span, 0x85704a, metal)
  // Interior cuts shear a cross girder, never an exterior lattice. Fold
  // the exposed rolled core down where the walk plating has pulled off.
  for (; cuts; cuts &= cuts - 1) {
    const f = faces[31 - Math.clz32(cuts & -cuts)]
    strut(out, f, x, y, z, 0, -0.15, 2, 0, -0.64, 2.84, 0.29, color)
  }
}

// A triangular truss over the travelling bridge. The two halves meet over
// the winch rather than the centre of the span. Each panel is independently
// triangulated down to its own running rail, even after a cut at both ends.
function boom(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  index: number,
  count: number,
  row: number,
  rows: number,
  color: number,
  flags: number,
  torn: number,
): void {
  const mast = Math.floor(count * 0.36)
  // Only two outer trusses. Between them sit a transverse winch drum
  // and the blackened tracks of the travelling hoist.
  if (row > 0 && row < rows - 1) {
    for (let s = -1; s <= 1; s += 2)
      faceBox(out, f, x, y + 0.14, z, 0, s * 1.66, BAY, 0.28, 0.29, iron, metal)
    if (index === mast) {
      for (let s = -1; s <= 1; s += 2)
        faceBox(out, f, x, y + 0.94, z, 0, s * 2.22, 2.48, 1.88, 0.54, flags & CHARRED ? color : amber, paint)
      set(a, x - f.nx * 2.37, y + 1.44, z - f.nz * 2.37)
      set(b, x + f.nx * 2.37, y + 1.44, z + f.nz * 2.37)
      out.beamBetween(a, b, 1.86, nickel, metal)
    }
    return
  }
  const peak = Math.min(7.34, 2.16 + count * 0.76)
  const slope = index <= mast ? (peak - 1.43) / (mast + 1) : (2.21 - peak) / (count - mast - 1)
  const left = torn & (f.nx ? 4 : 1),
    right = torn & (f.nx ? 8 : 2)
  const u0 = left ? -1.96 : -half,
    u1 = right ? 1.78 : half
  const h0 = peak + slope * (index - mast - 0.5 + u0 / BAY)
  const h1 = peak + slope * (index - mast - 0.5 + u1 / BAY)
  // Lower chord: the running face stays bright above a recessed web.
  // At a severed joint the sole tears back before the web and rail.
  const l = left ? 0.49 : 0,
    r = right ? 0.49 : 0
  faceBox(out, f, x, y + 0.06, z, (l - r) / 2, 0, BAY - l - r, 0.12, 0.82, color, metal)
  faceBox(out, f, x, y + 0.32, z, (l - r) / 4, 0, BAY - (l + r) / 2, 0.4, 0.14, oxide, metal)
  faceBox(out, f, x, y + 0.58, z, 0, 0, BAY, 0.12, 0.82, nickel, metal)
  const chordColor = index === mast ? color : chalk
  strut(out, f, x, y, z, u0, h0, 0, u1, h1, 0, 0.39, chordColor)
  strut(out, f, x, y, z, u0, h0, 0, 0, 0.31, 0, 0.24, color)
  strut(out, f, x, y, z, u1, h1, 0, 0, 0.31, 0, 0.24, color)
  if (left) strut(out, f, x, y, z, u0, h0, 0, -2.86, h0 - 0.81, -0.5, 0.29, chordColor)
  else faceBox(out, f, x, y + h0 / 2, z, -2.87, 0, 0.26, h0, 0.39, color, metal)
  if (right) strut(out, f, x, y, z, u1, h1, 0, 2.48, h1 - 1.38, 0.51, 0.31, chordColor)
  if (index === mast) {
    if (!right) {
      faceBox(out, f, x, y + peak / 2, z, 2.83, 0, 0.44, peak, 0.52, color, paint)
      lamp(out, f, x, y + peak, z, 2.65, 0.26)
    }
    if (row !== (f.nx ? 0 : rows - 1)) return
    faceBox(out, f, x, y + 0.74, z, -0.21, 1.65, 3.61, 1.48, 2.22, marine, paint)
    faceBox(out, f, x, y + 1.41, z, -0.21, 1.65, 3.76, 0.19, 2.33, chalk, paint)
    if (!(flags & (GLASS | STRIPPED)))
      faceBox(out, f, x, y + 2.02, z, -0.21, 1.65, 3.53, 1.08, 2.13, 0x365965, Material.Glass)
    faceBox(out, f, x, y + 2.03, z, -1.87, 1.65, 0.24, 1.18, 2.21, iron, metal)
    faceBox(out, f, x, y + 2.65, z, -0.21, 1.65, 3.85, 0.23, 2.48, chalk, paint)
  } else if (index === count - 1 && !right) {
    faceBox(out, f, x, y + h1 / 2, z, 2.83, 0, 0.38, h1, 0.49, chalk, paint)
    lamp(out, f, x, y + h1, z, 2.6, 0.14)
  }
}

// Deposit the hot layer on this bay's existing surfaces, once at bake.
// The upper deck carries the next room's goods; only its underside and
// the fittings hanging below it are in this fire. Keep the substrate
// (especially metal and glass), the sign codes and the original depth.
function smokeStain(out: Batch, first: number, x: number, y: number, z: number, torn: number): void {
  const { data, words, stride } = out
  for (let i = first * stride; i < out.count * stride; i += stride) {
    const h = data[i + 1] - y
    if (h < 0 || h >= STOREY || data[i + 3] < 0) continue
    const tag = words[i + 7]
    const mat = (tag >>> 24) & 15
    const dx = data[i] - x
    const dz = data[i + 2] - z
    const rim = Math.max(Math.abs(dx), Math.abs(dz))
    const face = Math.abs(dx) >= Math.abs(dz) ? (dx < 0 ? 1 : 2) : dz < 0 ? 4 : 8
    // A torn lip gets the exhaust as well as the internal wash. Lower
    // panels outboard of the seal retain much of their original finish.
    const inside = Math.max(0, Math.min(1, half - rim + 0.16))
    const rise = Math.min(1, h / soffit)
    const coat = (0.24 + 0.69 * rise) * (torn & face ? 1 : 0.64 + 0.36 * inside)
    const keep = 1 - coat * (mat === Material.Roof ? 0.56 : 1)
    const r = 22 + (((tag >>> 16) & 255) - 22) * keep
    const g = 18 + (((tag >>> 8) & 255) - 18) * keep
    const b = 16 + ((tag & 255) - 16) * keep
    words[i + 7] = (tag & 0xff000000) | (r << 16) | (g << 8) | b
    data[i + 3] = mat === Material.Glass ? UNPOWERED_GLASS : 0
  }
  out.touch()
}

/** One support-grid address, always in the building's local frame. */
export function drawIndustry(
  out: Batch,
  spec: BuildingSpec,
  ix: number,
  floor: number,
  iz: number,
  flags: number,
  brokenSides: number,
  lostGlass = flags & GLASS ? 15 : 0,
  crazing = 0,
): void {
  if (!(flags & (SLAB | COLUMN))) return
  const x = (ix + 0.5 - spec.baysX / 2) * BAY,
    z = (iz + 0.5 - spec.baysZ / 2) * BAY,
    y = floor * STOREY,
    roof = y + STOREY
  const exterior =
    (ix === 0 ? 1 : 0) |
    (ix === spec.baysX - 1 ? 2 : 0) |
    (iz === 0 ? 4 : 0) |
    (iz === spec.baysZ - 1 ? 8 : 0)
  const torn = brokenSides & 15
  const crane = spec.style === 'gantry',
    silo = spec.style === 'silo',
    plant = spec.style === 'plant',
    hall = spec.style === 'hall',
    flue = isFlue(spec, ix, iz)
  const enamel = flags & CHARRED ? 0x603c2c : quay[spec.id & 3]
  const first = out.count
  const stained = flags & CHARRED && (hall || (plant && !floor) || spec.style === 'station')
  if (flags & COLUMN) {
    const width = flue ? FLUE_DIAMETER : !exterior ? 0.88 : floor < 2 ? 0.82 : 0.66
    post(out, x, y, z, width, flags, torn, flue, crane, crane ? enamel : flue ? 0xad9b7c : 0xa19784)
  }
  if (!(flags & SLAB)) {
    if (stained) smokeStain(out, first, x, y, z, torn)
    return
  }
  const top = floor === spec.floors - 1
  const row = hash32(Math.imul(spec.id, 0x9e3779b9) ^ (ix << 8) ^ iz)
  const seed = hash32(row ^ (floor << 16))
  const alongX = spec.baysX >= spec.baysZ,
    axis = faces[alongX ? 3 : 0],
    rows = alongX ? spec.baysZ : spec.baysX
  const cement = slipform[row & 3] + ((seed & 3) - 1) * 0x020202
  const web = crane || (plant && floor > 0)
  if (crane) {
    craneDeck(out, x, roof, z, top, enamel, torn & ~exterior)
    if (!(flags & COLUMN)) {
      // The head plate stays on the deck. Place the studs outside the
      // separately drawn moving leg when this is a fold rather than loss.
      out.box(x, roof - 0.38, z, 1.25, 0.2, 1.25, iron, metal)
      for (let s = -1; s <= 1; s += 2)
        out.box(x + s * 0.52, roof - 0.58, z + s * 0.52, 0.1, 0.26, 0.1, nickel, metal)
    }
  } else {
    const plantTint = top && flue ? 0x5e5549 : 0x827a68
    const tint = silo ? cement : plant ? plantTint : top ? 0x969588 : 0xada28c
    plate(out, x, roof, z, exterior, torn, silo, top, silo || web ? 0 : oxide, tint, seed)
  }
  if (exterior) {
    for (let i = 0; i < faces.length; i++) {
      const f = faces[i]
      if (!(exterior & f.bit)) continue
      const index = f.nx ? iz : ix
      const direction = (floor + index + i) % 2 ? 1 : -1
      if (torn & f.bit) {
        if (web) tornKnee(out, f, x, roof, z, crane ? enamel : oxide, seed, direction, crane)
        continue
      }
      if (silo) {
        // The painted head band follows the pour, including the returns.
        const band = spec.id & 1 ? 0x728581 : 0xad6646
        // The dust wash starts under the collar. Reuse the angular
        // panels of the pour so runoff follows one seam down the drum.
        const fromTop = spec.floors - 1 - floor
        const channel = row >>> (i * 6)
        const fade = 4 + (channel & 7) - fromTop
        const wash = !top && fade > 0 ? 0x030404 * fade : 0
        const repainted = (row & 16) && fromTop < 4
        const coat = top ? band : repainted ? cement + 0x12130f : cement
        const streak = 2 + ((channel >>> 3) & 3)
        binWall(out, i, x, y, z, exterior, coat, (index + i) % 4 === 1, flags, wash, streak)
      } else if (web) {
        lattice(
          out,
          f,
          x,
          y,
          z,
          crane ? enamel : oxide,
          direction,
          crane,
          (top || floor % 3 === 0) && direction > 0,
          top,
        )
        if (crane && top) {
          // The travelling bridge reads as one pale runway over the
          // vermilion portals. Lose its fascia with the web, not the rail.
          faceBox(out, f, x, roof - 0.34, z, 0, 2.97, BAY, 0.61, 0.17, chalk, paint)
        }
      } else {
        const faceFlags = lostGlass & f.bit ? flags : flags & ~GLASS
        const start = out.count
        enclosure(out, spec, f, x, y, z, index, faceFlags, seed >>> i)
        if (crazing & f.bit) splitLight(out, start, f, y, crazing, seed)
      }
      if (hall || plant) {
        if (i === (alongX ? 0 : 2) && index === spec.id % rows) access(out, f, x, y, z, top)
        if ((hall ? top : !floor) && (f.nx === 0) === alongX) eave(out, f, x, roof, z, plant)
      }
    }
  }
  if (top) {
    const index = alongX ? ix : iz,
      across = alongX ? iz : ix,
      length = alongX ? spec.baysX : spec.baysZ
    if (crane) {
      // A blown-out end web is not a cut through the travelling bridge.
      // Only a lost joint between adjoining deck plates tears its chord.
      boom(out, axis, x, roof, z, index, length, across, rows, enamel, flags, torn & ~exterior)
    } else if (silo) {
      if (rows >= 3 && across === Math.floor(rows / 2)) {
        const head = index === (spec.id & 2 ? 0 : length - 1)
        gallery(out, axis, x, roof, z, head, flags, spec.floors >= 15)
      } else binCap(out, axis, x, roof, z, seed, rows < 3 && across === 0)
    } else if (plant) {
      if (rows >= 3 && across === rows - 1) {
        // A weather-jacketed exhaust header serves the fan aisle.
        // Its plinth stays on the slab even where a fan is not fitted.
        faceBox(out, axis, x, roof + 0.13, z, 0, 0, 3.24, 0.26, 2.28, iron, metal)
        faceBox(out, axis, x, roof + 0.34, z, 0, 0, BAY, 0.48, 1.32, nickel, metal)
      }
      if (flue) {
        stack(out, x, roof, z, seed, flags)
        if (rows > 1) takeoff(out, axis, x, roof, z, true)
      } else if (across === 1) {
        steamMain(out, axis, x, roof, z, index === length - 1)
        if (isFlue(spec, alongX ? ix : 0, alongX ? 0 : iz)) takeoff(out, axis, x, roof, z, false)
      } else if (across && index % 3 === 1) {
        // Fan cowls over the machine aisles leave a clear maintenance run.
        faceBox(out, axis, x, roof + 0.31, z, 0, 0, 3.48, 0.62, 2.75, marine, metal)
        out.shape(Shape.Cylinder, x, roof + 0.84, z, 2.29, 0.52, 2.29, iron, metal)
        out.shape(Shape.Cone, x, roof + 1.36, z, 2.74, 0.56, 2.74, nickel, metal)
      }
    } else if (spec.style === 'station') stationRoof(out, x, roof, z, exterior, torn)
    else if (torn) tornRoof(out, faces[31 - Math.clz32(torn)], x, roof, z, seed)
    else hallRoof(out, spec, x, roof, z, exterior & ~lostGlass ? flags & ~GLASS : flags, seed)
  }
  if (!crane && !flue && !silo) {
    const open = torn || flags & (EXPOSED | INTERIOR | GLASS | STRIPPED)
    if (plant && !top && (seed & 7) === 0) lathe(out, axis, x, roof, z, flags)
    else if (open) workFloor(out, x, roof, z, top, seed, flags, torn)
  }
  if (stained) smokeStain(out, first, x, y, z, torn)
}
