import { axisAngle, lerp3, quatMul, rotate, set, v3, yawQuat } from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, FAN_CODE, FEED_SIDE, FEED_STEP, MachineFinish, Material, Shape } from '../core/scene'
import { STOREY } from '../core/world'
import type { BuildingSpec } from '../core/world'
import { fascia } from './fascia'
import { stairIndex } from './elevation'
import { DECK } from './support'

export interface Face {
  readonly bit: number
  readonly nx: number
  readonly nz: number
}

export const faces: readonly Face[] = [
  { bit: 1, nx: -1, nz: 0 },
  { bit: 2, nx: 1, nz: 0 },
  { bit: 4, nx: 0, nz: -1 },
  { bit: 8, nx: 0, nz: 1 },
]

const clockwise = yawQuat(Math.PI / 4),
  counter = yawQuat(-Math.PI / 4)
const a = v3(),
  b = v3()
const metal = Material.Metal,
  zinc = 0xa8b0b0,
  grille = 0x3d4444,
  ivory = 0xe7dfcc

// u goes right when looking in at the facade; r goes out from the bay centre.
export function faceBox(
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
  mat = Material.Concrete,
  finish = 0,
): void {
  const px = x + f.nz * u + f.nx * r,
    pz = z - f.nx * u + f.nz * r
  // Full-height stonework: rain cleans the projecting noses while
  // the recessed jambs keep their darker mineral wash. Follow each
  // drop's original quarry and repair colour, not a noise per room.
  if (mat === Material.Stone && h >= STOREY - DECK && r > 0) {
    const nose = r + d / 2
    const coat = nose < 2.9 ? 198 : w > 1.6 ? 218 : nose < 3.45 ? 235 : 256
    color = (((color & 0xff00ff) * coat >>> 8) & 0xff00ff) |
      (((color & 0x00ff00) * coat >>> 8) & 0x00ff00)
  }
  if (f.nx) {
    out.box(px, y, pz, d, h, w, color, mat, finish)
  } else {
    out.box(px, y, pz, w, h, d, color, mat, finish)
  }
}

// Sectional doors: interlock the pressed leaves with the lower lip proud
// of the next panel. Wind the surplus into the head, not through the sill.
const rake = axisAngle(v3(1, 0, 0), -0.13)
const rollerTurns = faces.map((f) => quatMul(yawQuat(Math.atan2(-f.nx, f.nz)), rake))

export function roller(
  out: Batch,
  f: Face,
  x: number,
  head: number,
  z: number,
  u: number,
  r: number,
  width: number,
  drop: number,
  color: number,
): void {
  const turn = rollerTurns[31 - Math.clz32(f.bit)]
  const px = x + f.nz * u + f.nx * r
  const pz = z - f.nx * u + f.nz * r
  const count = Math.ceil(drop / 0.45)
  const pitch = drop / count
  for (let i = 0; i < count; i++)
    out.rotatedBox(px, head - (i + 0.5) * pitch, pz, width, pitch * 1.01 + 0.018,
      0.107, turn, i === count - 1 ? color - 0x13110f : color, metal)
}

// The sign datum is the outer skin of its carrier. Unlike a box with
// interchangeable cheeks, the printed face must turn all the way round.
export function faceSign(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  r: number,
  w: number,
  h: number,
  family: Parameters<typeof fascia>[7],
  seed: number,
): number {
  return fascia(
    out,
    x + f.nz * u + f.nx * r,
    y,
    z - f.nx * u + f.nz * r,
    w,
    h,
    f.nx ? (f.nx * Math.PI) / 2 : f.nz < 0 ? Math.PI : 0,
    family,
    seed,
  )
}

export function split(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  r: number,
  h: number,
): void {
  x += f.nx * r + f.nz * u
  z += f.nz * r - f.nx * u
  set(a, x - f.nz * 0.2, y, z + f.nx * 0.2)
  set(b, x + f.nz * 0.1, y + h * 0.44, z - f.nx * 0.1)
  out.beamBetween(a, b, 0.055, 0x483d32, Material.Ruin, Shape.Box)
  set(a, x - f.nz * 0.08, y + h * 0.6, z + f.nx * 0.08)
  out.beamBetween(a, b, 0.053, 0x54483b, Material.Ruin, Shape.Box)
  set(b, x + f.nz * 0.28, y + h, z - f.nx * 0.28)
  out.beamBetween(a, b, 0.042, 0x574c40, Material.Ruin, Shape.Box)
}

// Slab's ragged +X edge faces the cut. Its straight formwork edge and the
// rod roots are embedded in the surviving plate, never in a neighbouring bay.
const spallTurns = faces.map((f) => yawQuat(Math.atan2(-f.nz, f.nx)))
const aggregate = [0xd6c6aa, 0xb5ac9a, 0xe1d2ba, 0x998d79]

export function fracture(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  span: number,
  fold: number,
  trim: number,
  seed: number,
): void {
  const length = fold ? span / 2 : span
  const pieces = Math.max(2, Math.round(length / 1.44))
  const pitch = length / pieces
  const rim = (-length * (1 + fold)) / 2
  const turn = spallTurns[31 - Math.clz32(f.bit)]
  const snag = (seed >>> 15) % pieces
  let start = rim
  for (let i = 0; i < pieces; i++) {
    const bits = (seed >>> (6 * i)) | (seed << (32 - 6 * i))
    // Share each displaced joint so small bites and broad flakes still
    // close the whole cut, including the last half-bay at a round corner.
    const jitter = i + 1 === pieces ? 0 : ((bits >>> 26) - 31.5) * 0.007
    const next = rim + pitch * (i + 1 + jitter)
    const u = (start + next) / 2
    const width = next - start
    start = next
    const px = x + f.nz * u,
      pz = z - f.nx * u
    const depth = 0.55 + (bits & 15) * 0.074
    const h = 0.29 + ((bits >>> 4) & 7) * 0.052
    const reach = depth * 0.11
    out.shape(
      bits & 128 ? Shape.Rock : Shape.Slab,
      px + f.nx * reach,
      y - h * 0.47,
      pz + f.nz * reach,
      depth,
      h,
      width * 1.12,
      aggregate[(bits >>> 8) & 3],
      Material.Ruin,
      turn,
    )
    if (trim && i === snag) {
      // One bent spandrel return, not the wall that has already been shed.
      // Bend about the tangent so the folded skin and torn jamb share a hinge.
      const w = width * (0.68 + ((bits >>> 20) & 7) * 0.04)
      const side = bits & 1024 ? -1 : 1
      const reach = 0.36 + ((bits >>> 24) & 7) * 0.11
      set(a, px - f.nx * 0.3, y - 0.13, pz - f.nz * 0.3)
      set(b, px + f.nx * reach, y - 0.62, pz + f.nz * reach)
      out.beamBetween(a, b, f.nx ? 0.26 : w, ivory, Material.Ruin, Shape.Box, 0, f.nx ? w : 0.26)
      const lip = reach + side * 0.41
      set(a, px + f.nx * lip, b.y - 0.64, pz + f.nz * lip)
      out.beamBetween(b, a, f.nx ? 0.12 : w, trim, metal, Shape.Box, 0, f.nx ? w : 0.12)
      const off = side * (w / 2 - 0.07)
      set(b, b.x + f.nz * off, b.y, b.z - f.nx * off)
      set(a, a.x + f.nz * off, a.y - 0.69, a.z - f.nx * off)
      out.beamBetween(b, a, 0.15, 0xc1c5b6, metal, Shape.Box, 0, 0.19)
    }
    if ((i + (seed >>> 30)) & 1) continue
    const bars = 1 + ((bits >>> 11) & 1)
    for (let j = 0; j < bars; j++) {
      const off = j * 0.43 - 0.22
      const run = depth * 0.54 + 0.39 + j * 0.21
      const bend = ((bits >>> (12 + 4 * j)) & 15) * 0.059
      set(a, px - f.nx * 0.32 + f.nz * off, y - 0.15, pz - f.nz * 0.32 - f.nx * off)
      set(b, px + f.nx * run + f.nz * off, y - 0.17 - bend, pz + f.nz * run - f.nx * off)
      out.beamBetween(a, b, 0.082, 0xb5754e, metal, Shape.Box)
      const drift = j ? -0.21 : 0.33
      set(a, b.x - f.nx * 0.14 + f.nz * drift, b.y - h * 1.26, b.z - f.nz * 0.14 - f.nx * drift)
      out.beamBetween(b, a, 0.073, 0x844b31, metal, Shape.Box)
    }
  }
}

const plaster = [0xf4ce95, 0x78c4c2, 0xf0b278, 0x8eb9d1, 0xe79c7c, 0xa3cfbc, 0x92afce, 0xf5deb1]
// Turn the slab's straight -X seam up into the ceiling track. Its opposite
// edge describes the broken gypsum, with the paper peeling off in teeth.
const hangX = axisAngle(v3(0, 0, 1), -Math.PI / 2)
const hangZ = quatMul(yawQuat(Math.PI / 2), hangX)

// The outer stile stays on the dark reveal. Swing the latch with the
// leaf, not with the wall. At a right angle the door parks down the
// entry aisle, opposite the divan or desk on the floor below.
function entryDoor(
  out: Batch, f: Face, x: number, y: number, z: number,
  door: number, side: number, swing: number,
): void {
  faceBox(out, f, x, y + 1.17, z, door, -1.26, 1.19, 2.34, 0.14, 0x42362c, Material.Wood)
  if (swing < 2) {
    faceBox(out, f, x, y + 1.11, z, door, -1.19, 1, 2.22, 0.067, 0x985833, Material.Wood)
    faceBox(out, f, x, y + 1.03, z, door + side * 0.36, -1.11, 0.2, 0.065, 0.12, zinc, metal)
    return
  }
  const hinge = door - side * 0.5
  if (swing === 3) {
    faceBox(out, f, x, y + 1.11, z, hinge, -0.69, 0.067, 2.22, 1, 0x985833, Material.Wood)
    faceBox(out, f, x, y + 1.03, z, hinge - side * 0.08, -0.33, 0.12, 0.065, 0.2, zinc, metal)
    return
  }
  const turn = side > 0 ? clockwise : counter
  const step = Math.SQRT1_2
  const u = hinge + side * 0.5 * step
  const r = -1.19 + 0.5 * step
  out.rotatedBox(x + f.nz * u + f.nx * r, y + 1.11, z - f.nx * u + f.nz * r,
    f.nx ? 0.067 : 1, 2.22, f.nx ? 1 : 0.067, turn, 0x985833, Material.Wood)
  const latch = hinge + side * (0.86 - 0.08) * step
  const nose = -1.19 + (0.86 + 0.08) * step
  out.rotatedBox(x + f.nz * latch + f.nx * nose, y + 1.03, z - f.nx * latch + f.nz * nose,
    f.nx ? 0.12 : 0.2, 0.065, f.nx ? 0.2 : 0.12, turn, zinc, metal)
}

// A paired tenancy has a clear cross-aisle at the foot of the beds.
// Keep the original door on its entry return rather than swinging the
// leaf through a headboard. Its outer stile opens towards the passage.
export function suiteDoor(
  out: Batch, f: Face, x: number, y: number, z: number, side: number,
): void {
  const inward = f.nx ? faces[side * f.nx > 0 ? 3 : 2] : faces[side * f.nz > 0 ? 0 : 1]
  entryDoor(out, inward, x + side * f.nz * 1.56, y, z - side * f.nx * 1.56, -side * 0.4, side, 0)
}

// The upper member owns only the partitions and wall/ceiling fittings.
// Thresholds, bedsteads and desks leave with the member below instead.
export function room(
  out: Batch,
  x: number,
  y: number,
  z: number,
  seed: number,
  opening: number,
  gutted: boolean,
  corner: boolean,
  garage: boolean,
): void {
  const f = faces[opening & 8 ? 3 : opening & 2 ? 1 : opening & 1 ? 0 : 2]
  const soffit = y + STOREY - DECK
  const side = seed & 1 ? 1 : -1
  if (garage) {
    // The garage origin is the clipped beam end. Both halves carry the
    // same red fire main on its north cheek, clear of the shear steel.
    const u = f.nx * 0.53
    faceBox(out, f, x, soffit - 0.073, z, u, -0.68, 0.16, 0.17, 1.36, 0xa74730, metal)
    set(a, x + f.nz * u, soffit - 0.08, z - f.nx * u)
    set(b, a.x + f.nx * 0.19, a.y - 0.29 - ((seed >>> 9) & 7) * 0.057, a.z + f.nz * 0.19)
    out.beamBetween(a, b, 0.13, 0x813522, metal, Shape.Box)
    return
  }

  const tint = plaster[(seed >>> 4) & 7]
  const w = corner ? 2.74 : 4.78
  const edge = side * (w / 2 - 0.08)
  const door = -side * (w / 2 - 0.71)
  // A short roller shades the work side; a bed gets a gathered drape
  // at the entry end. Both cloths stop inside the worst transverse cut.
  const desk = corner || !(seed & 2)
  const cloth = desk ? (corner ? 1.06 : 1.72) : 0.62
  const track = (desk ? side : -side) * ((corner ? 1.19 : 1.89) - cloth / 2)
  const pull = desk ? 0.52 + ((seed >>> 23) & 3) * 0.28 : 2.76
  if (!gutted) {
    const height = soffit - y
    if (!y) {
      // Ground-floor lift bank seen through a breached lobby. Both leaves,
      // the call lantern and the lit reveal sit on the rear service wall.
      const u = side * (corner ? 0.46 : 1.15)
      faceBox(out, f, x, height / 2, z, 0, -1.38, w, height, 0.17, seed & 8 ? 0xb78767 : 0x829493)
      faceBox(out, f, x, 1.19, z, u, -1.26, 1.7, 2.38, 0.18, grille, metal)
      for (let i = -1; i <= 1; i += 2)
        faceBox(out, f, x, 1.12, z, u + i * 0.377, -1.15, 0.73, 2.24, 0.12, zinc, metal)
      faceBox(out, f, x, 2.54, z, u, -1.24, 0.52, 0.13, 0.16, 0xffcb82, metal, 1.2)
      faceBox(out, f, x, soffit - 0.065, z, 0, -0.85, w - 0.43, 0.14, 0.24, 0xffe8b6, metal, 0.94)
      return
    }
    faceBox(out, f, x, soffit - height / 2, z, 0, -1.38, w, height, 0.17, tint)
    faceBox(out, f, x, soffit - height / 2, z, edge, 0, 0.16, height, 2.85, 0xe6dcc5)
    entryDoor(out, f, x, y, z, door, side, (seed >>> 26) & 3)
    faceBox(
      out,
      f,
      x,
      y + 1.78,
      z,
      edge * 0.58,
      -1.24,
      w * 0.34,
      0.77,
      0.17,
      desk ? 0x242b31 : 0xffecd3,
      Material.Paint,
    )
    faceBox(out, f, x, soffit - 0.06, z, 0, 1.41, w, 0.15, 0.2, 0x887762, metal)
    faceBox(out, f, x, soffit - 0.01 - pull / 2, z, track, 1.41,
      cloth, pull, desk ? 0.08 : 0.18, 0xf3e9cd, Material.Paint)
    return
  }

  // Keep the inner jamb where it was. The outer jamb, full-height
  // return and pelmet can all lose their bearing to a transverse bite.
  // The broken rear leaf hangs off the track inside the surviving 1.905 m.
  const jamb = door + side * 0.53
  const span = (corner ? 1.34 : 1.85) - side * jamb
  const panel = span * (0.48 + ((seed >>> 16) & 7) * 0.067)
  const mid = jamb + (side * panel) / 2
  const h = 1.06 + ((seed >>> 8) & 15) * 0.117
  out.shape(
    Shape.Slab,
    x + f.nz * mid - f.nx * 1.38,
    soffit + 0.05 - h / 2,
    z - f.nx * mid - f.nz * 1.38,
    h,
    0.18,
    panel,
    tint,
    Material.Paint,
    f.nx ? hangX : hangZ,
  )
  const lintel = corner ? 1.06 : 0.71
  faceBox(out, f, x, soffit - 0.34, z, jamb - (side * lintel) / 2, -1.38, lintel, 0.74, 0.19, tint)
  faceBox(
    out,
    f,
    x,
    y + 2.37,
    z,
    jamb - (side * lintel) / 2,
    -1.26,
    lintel,
    0.15,
    0.19,
    0x684634,
    Material.Wood,
  )
  set(a, x + f.nz * jamb - f.nx * 1.26, y + 2.4, z - f.nx * jamb - f.nz * 1.26)
  set(b, a.x + f.nx * 0.34, a.y - h * 0.62, a.z + f.nz * 0.34)
  out.beamBetween(a, b, 0.13, 0x995837, Material.Wood, Shape.Box)
  // A strip of mineral wool pulled out of the broken wall. Its torn
  // underside hangs below the plaster and the straight end seats in it.
  const stud = jamb + side * panel * 0.77
  const drop = Math.min(h + 0.41, 2.96)
  out.shape(
    Shape.Slab,
    x + f.nz * stud - f.nx * 1.31,
    soffit + 0.04 - drop / 2,
    z - f.nx * stud - f.nz * 1.31,
    drop,
    0.12,
    0.43,
    0xd69d4d,
    Material.Ruin,
    f.nx ? hangX : hangZ,
  )
  if (seed & 4) {
    // The torn edge can shorten the pull but can't pay out a new blind.
    const fall = Math.min(pull, 0.85 + ((seed >>> 19) & 7) * 0.27)
    out.shape(
      Shape.Slab,
      x + f.nz * track + f.nx * 1.41,
      soffit + 0.04 - fall / 2,
      z - f.nx * track + f.nz * 1.41,
      fall,
      desk ? 0.08 : 0.12,
      cloth,
      0xf8e5c2,
      Material.Paint,
      f.nx ? hangX : hangZ,
    )
  }
}

export function isMarlin(spec: BuildingSpec): boolean {
  return (
    (!spec.style || spec.style === 'hotel') &&
    spec.floors === 20 &&
    spec.baysX === 5 &&
    spec.baysZ === 5
  )
}

// The same address governs both the visual fit-out and the material that
// can spill when this particular plate is tipped. Keep the apron by the view.
export function poolFit(
  spec: BuildingSpec,
  ix: number,
  iz: number,
): 'pool' | 'terrace' | undefined {
  if (iz < 1 || iz > spec.baysZ - 2) return
  if (isMarlin(spec)) {
    if (iz < spec.baysZ - 3) return
    return ix === 4 ? 'terrace' : ix === 3 ? 'pool' : undefined
  }
  if (spec.style !== 'hotel') return
  // The bathhouse is only two bays across: promenade on the garden
  // side, two lengths of tank on the canal side, dry landings at each end.
  if (spec.baysX === 2 && spec.baysZ === 4 && spec.floors <= 4)
    return ix === 0 ? 'terrace' : ix === 1 ? 'pool' : undefined
  if (spec.baysZ < 5) return
  // The swimming club uses the whole length between the stairs and the
  // pump room. Broad hotels keep a service aisle behind a shorter court.
  const club = spec.baysX === 3 && spec.baysZ >= 6 && spec.floors <= 6
  const annex = spec.baysX >= 5 && spec.floors <= 9
  const tower = spec.baysX >= 6 && spec.floors >= 14
  if (!club && !(annex || tower)) return
  if (!club && iz < spec.baysZ - 3) return
  if (ix === 0) return 'terrace'
  if (ix === 1 || (tower && ix === 2)) return 'pool'
}

// Stainless channel letters. Each half of the inscription has its own sill,
// so a narrow cut can take three letters without leaving a spanning beam.
const letters = [
  [[0, 0, 0, 1, 0.5, 0.43, 1, 1, 1, 0]],
  [
    [0, 0, 0.5, 1, 1, 0],
    [0.22, 0.4, 0.78, 0.4],
  ],
  [
    [0, 0, 0, 1, 0.94, 1, 0.94, 0.5, 0, 0.5],
    [0.43, 0.5, 1, 0],
  ],
  [[0, 1, 0, 0, 1, 0]],
  [[0.5, 0, 0.5, 1]],
  [[0, 0, 0, 1, 1, 0, 1, 1]],
]

export function sign(out: Batch, x: number, y: number, z: number, part: number): void {
  out.box(x, y + 1.36, z + 2.72, 5.96, 0.14, 0.42, 0x9c9f96, metal)
  for (let i = -1; i <= 1; i += 2) {
    set(a, x + i * 1.96, y, z + 1.63)
    set(b, a.x, y + 1.36, z + 2.69)
    out.beamBetween(a, b, 0.11, 0x687471, metal, Shape.Box)
  }
  for (let i = 0; i < 3; i++) {
    const origin = x + 2 * (i - 1) - 0.61
    for (const line of letters[part * 3 + i]) {
      for (let j = 2; j < line.length; j += 2) {
        set(a, origin + line[j - 2] * 1.22, y + 1.4 + line[j - 1] * 1.9, z + 2.73)
        set(b, origin + line[j] * 1.22, y + 1.4 + line[j + 1] * 1.9, z + 2.73)
        out.beamBetween(a, b, 0.21, 0x224447, metal, Shape.Box, 0, 0.26)
      }
    }
  }
}

// The fan well is let into the casing under a diagonal motor support.
function fanWell(out: Batch, x: number, y: number, z: number, d: number, reverse: boolean): void {
  out.shape(Shape.Cylinder, x, y + 0.036, z, d, 0.09, d, 0x283537, metal,
    undefined, reverse ? MachineFinish.CounterFan : MachineFinish.Fan)
  out.rotatedBox(x, y + 0.1, z, d + 0.04, 0.05, 0.083, reverse ? clockwise : counter, 0x687879, metal)
}

// A package is measured from its own bay datum, NOT from the middle
// of the slab. Only the bolted part enters its collision box. Keep the
// sleepers, duct saddles and headers in the standing room's page.
export class RoofPlant {
  constructor(
    readonly mass: number, // t, out of the roof's existing fit-out
    readonly shear: number, // kN for the entire group of clips
    readonly center: V3,
    readonly size: V3,
    readonly paint: (out: Batch, x: number, y: number, z: number) => void,
  ) {}

  // The release is a one-time change of ownership. Two identical units
  // may separate seconds apart; never stamp a shared model or a live page.
  release(tick: number, at: V3, q: Quat, supply?: Uint8Array): Batch {
    const p = this.center
    const model = new Batch(8)
    this.paint(model, -p.x, -p.y, -p.z)
    const d = model.data
    for (let j = 0; j < model.count * model.stride; j += model.stride) {
      const tag = d[j + 3]
      if (tag !== MachineFinish.Fan && tag !== MachineFinish.CounterFan) continue
      let moving = true
      if (supply) {
        rotate(q, set(a, d[j], d[j + 1] + 0.5 * d[j + 5], d[j + 2]), a)
        const x = Math.floor((at.x + a.x) / FEED_STEP + FEED_SIDE / 2)
        const z = Math.floor((at.z + a.z) / FEED_STEP + FEED_SIDE / 2)
        if (x >= 0 && x < FEED_SIDE && z >= 0 && z < FEED_SIDE)
          moving = supply[x + z * FEED_SIDE] >= 51
      }
      const limit = (MachineFinish.Unplugged + 1) * FAN_CODE * 0.5 - 1
      const time = moving ? Math.min(tick + 1, limit) : 0
      d[j + 3] = MachineFinish.Unplugged - (2 * time + +(tag === MachineFinish.CounterFan)) / FAN_CODE
    }
    return model
  }
}

function casing(out: Batch, x: number, y: number, z: number, twin: boolean): void {
  const depth = twin ? 1.71 : 3.08
  const mid = z + 1.61 - depth / 2
  out.box(x, y + 1.04, mid, 4.08, 1.42, depth, 0xd8d3c5, metal)
  out.box(x, y + 1.08, z + 1.61, 3.82, 1.07, 0.08, grille, metal, MachineFinish.Coil)
  if (!twin) {
    out.box(x, y + 1.92, z - 0.81, 3.83, 0.36, 1.14, 0x7e9090, metal)
    out.box(x, y + 2.12, z - 0.81, 3.97, 0.11, 1.28, zinc, metal)
  }
  for (let i = -1; i <= 1; i += 2)
    fanWell(out, x + i * 0.91, y + 1.75, z + 0.69, twin ? 0.92 : 1.08, i > 0)
}

const deep = new RoofPlant(2.08, 52, v3(0, 1.253, 0.09), v3(4.08, 1.846, 3.12),
  (out, x, y, z) => casing(out, x, y, z, false))
const low = new RoofPlant(1.22, 32, v3(0, 1.103, 0.775), v3(4.08, 1.546, 1.75),
  (out, x, y, z) => casing(out, x, y, z, true))

function condenser(
  out: Batch | undefined, x: number, y: number, z: number, twin: boolean, stripped: boolean,
): RoofPlant {
  const unit = twin ? low : deep
  if (out) {
    const depth = twin ? 1.71 : 3.08
    for (let i = -1; i <= 1; i += 2)
      out.box(x + i * 1.51, y + 0.17, z + 1.61 - depth / 2, 0.34, 0.34, depth + 0.18, 0x736c5f)
    if (!stripped) unit.paint(out, x, y, z)
  }
  return unit
}

// Induced-draft cooling tower on the same chilled-water loop as the
// low twin package. Centre the sump over the column. The two draw-offs
// enter the basin below the inlet, clear of the corroding splash rail.
function tower(out: Batch, x: number, y: number, z: number, renewed: boolean): void {
  const skirt = renewed ? 0x487077 : 0x924f35
  const jacket = renewed ? 0xd7ded7 : 0xb6af96
  out.box(x, y + 0.78, z + 0.16, 3.92, 0.21, 3.09, skirt, metal)
  out.box(x, y + 1.36, z + 0.11, 3.53, 1.06, 2.77, grille, metal, MachineFinish.Coil)
  out.box(x, y + 2.16, z + 0.1, 4.07, 1.02, 3.06, jacket, metal)
  out.shape(Shape.Cylinder, x, y + 2.83, z + 0.1, 2.62, 0.36, 2.62, zinc, metal)
  fanWell(out, x, y + 3.01, z + 0.1, 2.26, true)
}

const towers = [false, true].map((renewed) =>
  new RoofPlant(1.82, 44, v3(0, 1.905, 0.138), v3(4.07, 2.46, 3.14),
    (out, x, y, z) => tower(out, x, y, z, renewed)))

function exhaust(out: Batch, x: number, y: number, z: number): void {
  out.shape(Shape.Cylinder, x, y + 0.43, z, 0.75, 0.86, 0.75, 0x9c9486, metal)
  out.shape(Shape.Cylinder, x, y + 0.95, z, 0.64, 0.21, 0.64, grille, metal)
  out.shape(Shape.Cylinder, x, y + 1.15, z, 0.98, 0.23, 0.98, 0xd0cebe, metal)
}

function plantRoom(out: Batch, x: number, y: number, z: number, h: number): void {
  out.box(x, y + h / 2, z, 5.2, h, 5.76, 0xe5ddca)
  out.box(x, y + h + 0.09, z, 5.46, 0.2, 5.89, 0xc3bba8, Material.Roof)
  out.box(x + 1.3, y + 1.16, z + 2.9, 1.47, 2.32, 0.1, 0x838e8c, metal)
  out.box(x - 1.1, y + 1.53, z + 2.89, 2.01, 1.34, 0.08, grille, metal, MachineFinish.Coil)
  for (let i = -1; i <= 1; i += 2)
    out.box(x - 1.1, y + 1.53 + 0.29 * i, z + 2.9, 2.04, 0.13, 0.19, zinc, metal)
  // Raised air intake behind the overrun, with the short leg folded
  // back through the cap. The round discharge clears the intake.
  out.box(x - 0.66, y + h + 0.58, z - 0.9, 2.69, 0.81, 1.42, 0x596c70, metal)
  out.box(x - 0.66, y + h + 1.01, z - 0.3, 2.88, 0.23, 2.91, zinc, metal)
  out.box(x - 0.66, y + h + 0.58, z + 0.75, 2.52, 0.81, 0.84, 0x848c88, metal)
  exhaust(out, x + 1.51, y + h + 0.19, z - 0.9)
}

type Bath = 'lap' | 'plunge' | 'garden' | 'club' | 'horizon'

// The tanks sit behind the shallow end. Both headers stop flush with the
// tank wall on the next plate; each has its own shoe on the filter skid.
function filterYard(out: Batch, x: number, y: number, z: number): void {
  out.box(x, y + 0.11, z - 0.45, 4.24, 0.22, 3.52, 0x918471, Material.Roof)
  out.box(x, y + 0.16, z + 1.57, 3.46, 0.32, 0.31, 0x908b7c)
  for (let i = -1; i <= 1; i += 2) {
    const px = x + i * 0.98
    const h = i < 0 ? 1.71 : 1.28
    out.shape(Shape.Cylinder, px, y + 0.21 + h / 2, z - 0.66, 1.56, h, 1.56, 0x648888, metal)
    out.shape(Shape.Cone, px, y + h + 0.47, z - 0.66, 1.61, 0.53, 1.61, ivory, metal)
    out.shape(Shape.Cylinder, px, y + h + 0.74, z - 0.66, 0.52, 0.19, 0.52, 0x8a583a, metal)
    out.box(px, y + 0.44, z + 1.5, 0.32, 0.32, 3, zinc, metal)
    out.box(px, y + 0.57, z + 0.71, 0.77, 0.73, 0.92, 0x42656b, metal)
    out.box(px, y + 0.44, z + 2.17, 0.44, 0.44, 0.19, i < 0 ? 0x476d79 : 0xad5b38, metal)
  }
}

// At an internal joint both the tank and its contents run to the seam.
// Losing a plate then removes only that piece of water and its own coping.
function pool(
  out: Batch,
  x: number,
  y: number,
  z: number,
  end: number,
  side: number,
  dry: boolean,
  bath: Bath,
): void {
  const cx = x - side * 0.3
  const cz = z - end * 0.14
  const width = side ? 5.4 : 4.8
  const length = end ? 5.72 : 6
  const lap = bath === 'lap'
  const plunge = bath === 'plunge'
  const horizon = bath === 'horizon'
  const rim = lap ? 0x4c777d : plunge ? 0xc27d54 : horizon ? 0x789597 : ivory
  out.box(
    x - side * 0.16,
    y + 0.34,
    z,
    side ? 5.68 : 5.36,
    0.68,
    6,
    horizon ? 0x425956 : lap ? 0xa4b1ae : 0xc7b797,
  )
  out.box(cx, y + 0.69, z, width, 0.05, 6, 0xb9c7bd, Material.Paint)
  if (end) {
    out.box(cx, y + 0.87, z + end * 2.86, width, 0.4, 0.28, rim)
    if (end > 0 && side <= 0 && !plunge) {
      // Two bent rails socket into the coping. The last rung is only
      // exposed once the water leaves; no part hangs off the promenade.
      for (let i = -1; i <= 1; i += 2) {
        const px = x + i * 0.39
        out.box(px, y + 1.37, z + 2.85, 0.093, 0.65, 0.093, zinc, metal)
        out.box(px, y + 1.69, z + 2.55, 0.094, 0.094, 0.69, ivory, metal)
        out.box(px, y + 1.23, z + 2.25, 0.093, 0.98, 0.093, zinc, metal)
      }
      out.box(x, y + 1.14, z + 2.25, 0.78, 0.07, 0.21, zinc, metal)
      if (dry) out.box(x, y + 0.83, z + 2.25, 0.78, 0.07, 0.21, zinc, metal)
    }
    if (lap) {
      // A pair of tiled turn marks continues down onto the tank floor.
      for (let i = -1; i <= 1; i += 2)
        out.box(
          x + i * 1.15,
          y + (dry ? 0.72 : 0.99),
          z + end * 2.04,
          1.07,
          0.024,
          0.18,
          0x225065,
          Material.Paint,
        )
    } else if (end < 0 && (plunge || bath === 'garden')) {
      // Shallow entry off the sun deck. The second tread is under water
      // until this plate spills, the top stone stays just above the lip.
      out.box(x - 1.25, y + 0.79, z - 1.97, 2.3, 0.19, 1.52, 0x739e9c)
      out.box(x - 1.25, y + 0.96, z - 2.37, 2.3, 0.18, 0.72, ivory)
    }
  }
  for (let i = -1; i <= 1; i += 2) {
    if (side && side !== i) continue
    const weir = horizon && i < 0
    const seat = i > 0 && bath === 'garden'
    out.box(x + i * 2.54, y + (weir ? 0.82 : 0.87), z, 0.28, weir ? 0.3 : 0.4, 6, rim)
    if (seat) {
      out.box(x + 2.62, y + 1.12, z, 0.68, 0.13, 5.96, 0xb28456, Material.Wood)
      out.box(x + 2.88, y + 1.46, z, 0.14, 0.61, 5.91, 0x935f42, Material.Wood)
    } else if (weir) {
      out.box(x - 2.81, y + 0.66, z, 0.38, 0.16, 6, 0x345759, metal)
      if (!dry) out.box(x - 2.54, y + 0.98, cz, 0.3, 0.03, length, 0x69cfc9, Material.Paint)
    }
    if (lap)
      out.box(
        x + i * 1.15,
        y + (dry ? 0.72 : 0.99),
        z - end * 0.48,
        0.16,
        0.02,
        end ? 5.04 : 6,
        0x225065,
        Material.Paint,
      )
    else if (!dry && !seat && !weir)
      out.box(x + i * 2.32, y + 0.987, cz, 0.15, 0.024, length, 0x77b7b5, Material.Paint)
  }
  if (!dry)
    out.box(
      cx,
      y + 0.844,
      cz,
      width,
      0.273,
      length,
      horizon ? 0x308589 : plunge ? 0x4d9a93 : lap ? 0x317e92 : 0x328f9c,
      Material.Paint,
    )
}

const sail = axisAngle(v3(0, 0, 1), -0.17)

function terrace(
  out: Batch,
  x: number,
  y: number,
  z: number,
  stripped = false,
  bath: Bath = 'garden',
  shaded = true,
): void {
  if (shaded && (bath === 'garden' || bath === 'plunge' || bath === 'lap')) {
    // A through-bolted parasol between the two beds; the small upper
    // fly shades the vent, leaving the hem in shadow below the cone.
    const cloth = bath === 'lap' ? 0x577f8a : bath === 'plunge' ? 0xc17a4f : 0xead3a5
    out.shape(Shape.Cylinder, x, y + 1.18, z + 0.73, 0.11, 2.36, 0.11, 0x845b3d, Material.Wood)
    out.shape(Shape.Cylinder, x, y + 2.18, z + 0.73, 3.37, 0.15, 3.37, ivory, Material.Paint)
    out.shape(Shape.Cone, x, y + 2.57, z + 0.73, 3.42, 0.69, 3.42, cloth, Material.Paint)
    out.shape(Shape.Cone, x, y + 2.91, z + 0.73, 1.08, 0.26, 1.08, ivory, Material.Paint)
  } else if (shaded) {
    // The exposed high decks use a stiff cantilever with a low east
    // eave. The arm, bolt rope and canvas all follow the same rake.
    const cloth = bath === 'club' ? 0x518d86 : 0x668195
    const length = bath === 'horizon' ? 4.17 : 3.32
    out.box(x + 1.27, y + 1.18, z + 0.7, 0.14, 2.36, 0.16, 0x745542, Material.Wood)
    out.rotatedBox(x - 0.27, y + 2.58, z + 0.7, 3.36, 0.18, 0.17, sail, zinc, metal)
    out.rotatedBox(x - 0.25, y + 2.71, z + 0.7, 3.6, 0.1, length, sail, ivory, Material.Paint)
    for (let i = -1; i <= 1; i += 2)
      out.rotatedBox(
        x - 0.25 + i * 1.21,
        y + 2.724 - i * 0.208,
        z + 0.7,
        0.92,
        0.11,
        length,
        sail,
        cloth,
        Material.Paint,
      )
  }
  // Only the centre lounger is loose. Its position and footprint match
  // the wood body transferred by stripRoof, not the neighbouring built-in.
  for (let i = stripped ? 1 : 0; i < 2; i++) {
    const pz = z + i * 1.48
    out.box(x - 0.57, y + 0.18, pz, 2.04, 0.36, 0.8, 0xb69d77, Material.Wood)
    const pad = i ? (bath === 'lap' ? 0x718e9e : 0xc6a575) : ivory
    out.box(x - 0.57, y + 0.41, pz, 2.08, 0.1, 0.81, pad, Material.Paint)
    set(a, x - 0.15, y + 0.45, pz)
    set(b, x + (i ? 0.49 : 0.41), y + (i ? 0.68 : 0.87), pz)
    out.beamBetween(a, b, 0.11, pad, Material.Paint, Shape.Box, 0, 0.81)
  }
}

// Pair each supply and return at the cell joint. Each run is separately
// supported, so a fracture at a joint exposes two stubs, not a flying pipe.
function manifold(out: Batch, x: number, y: number, z: number, side: number): void {
  const dir = -side
  for (let i = 0; i < 2; i++) {
    const pz = z + 2.04 + i * 0.42
    const px = x + side * (0.84 + i * 0.58)
    const end = x + dir * 3
    out.box(px, y + 0.55, (z + 1.53 + pz) / 2, 0.22, 0.22, pz - z - 1.53, zinc, metal)
    out.box((px + end) / 2, y + 0.55, pz, Math.abs(end - px), 0.22, 0.22, i ? 0xc1c4b9 : zinc, metal)
    out.box(px, y + 0.55, pz, 0.29, 0.29, 0.29, i ? 0x9e6041 : 0x417078, metal)
  }
  out.box(x + dir * 2.06, y + 0.24, z + 2.25, 0.19, 0.48, 0.9, grille, metal)
  out.box(x + dir * 2.49, y + 1.46, z, 1.02, 0.78, 1.27, zinc, metal)
  out.box(x + dir * 2.21, y + 0.58, z, 0.31, 1.16, 0.91, grille, metal)
}

// The pool side of the service yard gets a high baffle with a folded
// return. Its broad curb seats inboard of a torn joint, below the pipework.
function plantScreen(out: Batch, x: number, y: number, z: number): void {
  out.box(x, y + 0.16, z + 2.46, 5.66, 0.32, 0.91, 0xb6a58b)
  out.box(x, y + 1.29, z + 2.79, 5.66, 1.98, 0.15, 0x837862, metal)
  for (let i = 0; i < 5; i++)
    out.box(x, y + 0.52 + i * 0.41, z + 2.87, 5.66, 0.26, 0.19, 0xe1cda8, metal)
  out.box(x + 2.5, y + 0.16, z + 0.24, 0.64, 0.32, 3.53, 0xb6a58b)
  out.box(x + 2.75, y + 1.29, z + 0.61, 0.16, 1.98, 4.28, 0xe1cda8, metal)
  out.box(x, y + 2.29, z + 2.79, 5.71, 0.1, 0.32, ivory, metal)
}

const skylightPitch = axisAngle(v3(1, 0, 0), 0.25)

function skylight(out: Batch, x: number, y: number, z: number): void {
  out.shape(Shape.Wedge, x, y + 0.26, z, 3.98, 0.54, 2.13, 0x80776a, metal)
  out.rotatedBox(x, y + 0.3, z, 3.84, 0.1, 2.16, skylightPitch, 0x416571, Material.Glass)
  for (let i = -1; i <= 1; i += 2)
    out.rotatedBox(x + i * 0.66, y + 0.34, z, 0.125, 0.19, 2.24, skylightPitch, zinc, metal)
}

// Bonded pavers stop inside the worst bite; the raised ducts above them
// can cantilever to the original flange on their own pair of bearings.
function catwalk(out: Batch, x: number, y: number, z: number, cuts: number, drain = true): void {
  const left = cuts & 1 ? 2.31 : 3
  const right = cuts & 2 ? 2.31 : 3
  const cx = x + (right - left) / 2
  out.box(cx, y + 0.046, z, left + right, 0.1, 1.14, 0xbbaa90)
  if (drain) out.box(cx, y + 0.03, z + 0.64, left + right, 0.07, 0.16, 0x4a5050, metal)
}

// The kitchen and laundry share a chase, not an outlet. The two hoods
// draw from opposite ends; each leg stands on its own vertical plenum.
// The sleeve and its saddle stay put if the lift room comes away.
function twinExtract(out: Batch, x: number, y: number, z: number, side: number, plan: number): void {
  const fresh = !!(plan & 64)
  const jacket = fresh ? 0xdde3df : 0xb5ad9c
  const band = fresh ? 0x546e78 : 0x915337
  out.box(x - side * 0.94, y + 1.46, z, 4.12, 0.78, 1.27, jacket, metal)
  out.box(x - side * 1.89, y + 0.96, z, 0.24, 1.92, 1.42, band, metal)
  for (let i = -1; i <= 1; i += 2) {
    const px = x + side * (0.31 + i * 0.79)
    const dir = plan & 128 ? -i : i
    const cross = z + dir * 1.29
    const rise = i > 0 ? 2.41 + ((plan >>> 12) & 3) * 0.22 : 1.73
    const width = i > 0 ? 1.13 : 0.81
    out.box(px, y + 1.17, z + dir * 0.62, width, 0.81, 1.84, i > 0 ? zinc : jacket, metal)
    out.box(px, y + rise / 2, cross, width + 0.14, rise, 1.15, i > 0 ? band : grille, metal)
    out.shape(Shape.Wedge, px, y + rise + 0.21, cross, width + 0.45, 0.48, 1.46,
      i > 0 ? ivory : zinc, metal, dir > 0 ? undefined : frontPitch)
  }
}

// Kitchen and laundry roofs vent through a folded sheet-metal trunk rather
// than a chiller. The flange stops at this bay's own joint to the lift room.
function extraction(out: Batch, x: number, y: number, z: number, side: number): void {
  const cx = x + side * 0.52
  // Continuous containment curb under the grease duct. The upturned
  // saddle at the riser is also the strap over the transverse run.
  // The rear cheek must clear the recessed penthouse parapet; only
  // the long leg moves forward, not the sleeve on the lift-house grid.
  out.box(cx, y + 0.24, z + 0.23, 1.64, 0.48, 3.43, 0x827766)
  out.box(cx, y + 0.94, z + 0.23, 1.31, 0.96, 3.81, 0x9ba6a4, metal)
  out.box(x - side * 1.24, y + 1.46, z, 3.52, 0.78, 1.27, 0xc6cac3, metal)
  out.box(x - side * 1.84, y + 0.96, z, 0.26, 1.92, 1.41, 0x92583b, metal)
  // The grease exhaust is taller than the intake. Return the lip over
  // the dark opening so the sweep of the cowl is visible from the quay.
  out.box(cx, y + 1.98, z - 0.98, 1.18, 1.16, 1.22, 0x666f6c, metal)
  out.shape(Shape.Wedge, cx, y + 2.81, z - 0.98, 1.49, 0.56, 1.44, zinc, metal, frontPitch)
  out.box(cx, y + 1.71, z + 1.38, 1.18, 0.61, 1.06, grille, metal)
  out.shape(Shape.Wedge, cx, y + 2.17, z + 1.38, 1.47, 0.39, 1.41, ivory, metal)
}

// A shed light faces north; zinc flashing separates the ceramic pitches.
// Unlike a single spanning canopy, each section has two bearing cheeks.
function monitor(out: Batch, x: number, y: number, z: number): void {
  out.box(x, y + 0.19, z, 5.88, 0.38, 4.68, 0xcebfab)
  out.shape(Shape.Wedge, x, y + 1.19, z, 6, 1.65, 4.74, 0xb86f4d, Material.Roof)
  out.box(x, y + 0.36, z + 2.36, 6, 0.17, 0.19, 0x935543, metal)
  out.box(x, y + 1.99, z - 2.33, 5.8, 0.14, 0.23, ivory, metal)
  out.box(x, y + 1.12, z - 2.38, 5.37, 1.28, 0.07, 0x526779, Material.Glass)
  for (let i = -1; i <= 1; i++) out.box(x + i * 2.63, y + 1.16, z - 2.43, 0.13, 1.68, 0.14, ivory)
}

// These are local to one plate, even in flight. Plant the socket just
// inside the rim: the new shoots rise above it and the skirts trail over.
function roofHedge(
  out: Batch,
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  color: number,
): void {
  out.shape(Shape.Mesh, x, y - 0.025, z, w, 1.44, d, color, Material.Leaf)
}

function pergola(out: Batch, x: number, y: number, z: number): void {
  out.box(x, y + 0.06, z, 5.29, 0.12, 5.24, 0xb58a62, Material.Wood)
  for (let i = -1; i <= 1; i += 2) {
    const pz = z + i * 1.94
    out.box(x, y + 2.62, pz, 5.78, 0.23, 0.19, ivory)
    for (let j = -1; j <= 1; j += 2) out.box(x + j * 2.46, y + 1.37, pz, 0.19, 2.55, 0.19, ivory)
  }
  for (let i = -2; i <= 2; i++)
    out.box(x + i * 1.18, y + 2.79, z, 0.73, 0.15, 4.79, 0xe2c89b, Material.Wood)
  out.box(x, y + 0.45, z + 1.94, 4.68, 0.69, 0.81, 0x995e42)
  roofHedge(out, x, y + 0.795, z + 1.94, 4.61, 1.04, 0x486437)
  out.box(x, y + 0.58, z + 1.19, 4.11, 0.17, 0.79, 0xe2bb84, Material.Wood)
  out.box(x + 1.52, y + 1.07, z + 1.93, 0.085, 0.74, 0.085, 0x644730, Material.Wood)
  out.shape(Shape.Mesh, x + 1.52, y + 1.42, z + 1.93, 1.78, 1.83, 1.39, 0x829443, Material.Leaf, clockwise)
}

// A canvas loggia over a timber sun deck, on the taller garden block.
// The front beam is lower than the rear by the pitch of the awning.
const awningPitch = axisAngle(v3(1, 0, 0), 0.15)

function cabana(out: Batch, x: number, y: number, z: number, cloth = 0xb76545): void {
  out.box(x, y + 0.06, z, 5.29, 0.12, 5.24, 0xae805b, Material.Wood)
  for (let i = -1; i <= 1; i += 2) {
    const h = 2.72 - i * 0.29
    out.box(x, y + h, z + i * 1.94, 5.27, 0.21, 0.18, 0x79563c, Material.Wood)
    for (let j = -1; j <= 1; j += 2)
      out.box(x + j * 2.49, y + h / 2, z + i * 1.94, 0.16, h, 0.16, ivory)
  }
  out.rotatedBox(x, y + 2.87, z, 5.48, 0.12, 4.87, awningPitch, cloth, Material.Paint)
  for (let i = -1; i <= 1; i += 2)
    out.rotatedBox(x + i * 2.07, y + 2.88, z, 0.41, 0.15, 4.86, awningPitch, ivory, Material.Paint)
  out.box(x, y + 2.38, z + 2.39, 5.48, 0.28, 0.08, ivory, Material.Paint)
  // A fixed banquette returns under the high side. The reading strip
  // belongs to this beam's riser, not a light baked into the furniture.
  out.box(x, y + 0.42, z - 1.43, 4.73, 0.62, 1.13, 0x945f40, Material.Wood)
  out.box(x, y + 0.77, z - 1.41, 4.76, 0.18, 1.14, ivory, Material.Paint)
  out.box(x, y + 1.04, z - 1.87, 4.69, 0.65, 0.27, cloth, Material.Paint)
  out.box(x + 1.79, y + 0.46, z - 0.29, 1.13, 0.69, 1.14, ivory, Material.Paint)
  out.box(x - 0.8, y + 2.9, z - 1.89, 1.78, 0.09, 0.13, 0xffce85, metal, 0.83)
}

// Twin risers feed a folded plenum on the apartment roof. The outlet
// flange meets the lift-house inlet at the bay seam, not beyond it.
function boilers(out: Batch, x: number, y: number, z: number, side: number): void {
  out.box(x, y + 0.16, z, 3.76, 0.32, 4.76, 0xcabca7)
  out.box(x, y + 1.18, z, 3.34, 1.72, 4.29, 0xaaa492, metal)
  out.box(x, y + 1.23, z + 2.15, 3.03, 1.11, 0.11, grille, metal)
  out.box(x - side * 2.32, y + 1.46, z, 1.36, 0.78, 1.27, zinc, metal)
  out.box(x - side * 2.19, y + 0.55, z, 0.31, 1.1, 1.09, grille, metal)
  for (let i = -1; i <= 1; i += 2) {
    const px = x + i * 0.85
    out.shape(Shape.Cylinder, px, y + 3.11, z - 0.66, 0.85, 2.16, 0.85, zinc, metal)
    out.shape(Shape.Cylinder, px, y + 4.17, z - 0.66, 0.94, 0.22, 0.94, 0x944d37, metal)
    out.shape(Shape.Cylinder, px, y + 4.29, z - 0.66, 0.72, 0.05, 0.72, grille, metal)
  }
}

function beacon(out: Batch, x: number, y: number, z: number, h: number): void {
  out.shape(Shape.Cylinder, x, y + h / 2, z, 0.16, h, 0.16, zinc, metal)
  out.shape(Shape.Cylinder, x, y + h, z, 0.44, 0.21, 0.44, grille, metal)
  out.shape(
    Shape.Ellipsoid,
    x,
    y + h + 0.23,
    z,
    0.42,
    0.43,
    0.42,
    0xff2913,
    Material.Paint,
    undefined,
    5.5,
  )
}

// Every screen stands on one lift-room roof tile. The trough between the
// silver lanterns is a separate bearing, as are the copper spire's shoulders.
function pinnacle(
  out: Batch,
  x: number,
  y: number,
  z: number,
  rank: number,
  needle: boolean,
): void {
  if (!needle) {
    // The shorter Exchange closes with a stepped, silver clerestory.
    const h = rank ? 5.15 : 1.58
    out.box(x, y + h / 2, z, 5.76, h, 4.34, 0x606f75, metal)
    out.box(x, y + h, z, 5.94, 0.23, 4.61, 0xc8d2d2, metal)
    out.box(x, y + h + 0.93, z, 4.55, 1.72, 3.52, 0x315269, Material.Glass)
    out.box(x, y + h + 1.86, z, 4.87, 0.2, 3.86, 0xc2d1d0, metal)
    for (let side = -1; side <= 1; side += 2) {
      out.box(x, y + h - 0.8, z + side * 2.17, 4.9, 1.2, 0.13, grille, metal)
      out.box(x, y + h - 0.23, z + side * 2.25, 4.9, 0.16, 0.08, 0xa7dbed, metal, 1.41)
    }
    if (rank) beacon(out, x, y + h + 1.95, z, 0.44)
    return
  }
  const copper = 0xc99e68
  const h = rank === 0 ? 3.52 : 2.36
  out.box(x, y + h / 2, z, 5.78, h, 4.41, 0x53595d, metal)
  out.box(x, y + h, z, 5.96, 0.21, 4.61, copper, metal)
  for (let side = -1; side <= 1; side += 2) {
    out.box(x, y + h - 0.78, z + side * 2.22, 4.88, 1.14, 0.14, grille, metal)
    for (let j = -1; j <= 1; j += 2) {
      out.box(x + j * 1.84, y + h / 2 + 0.2, z + side * 2.31, 0.42, h + 0.4, 0.31, ivory)
      out.box(
        x + j * 1.84,
        y + h / 2 + 0.23,
        z + side * 2.49,
        0.14,
        h + 0.46,
        0.11,
        copper,
        metal,
        1.15,
      )
    }
  }
  if (rank) {
    out.box(x, y + h + 0.48, z, 3.69, 0.89, 2.98, 0x828889, metal)
    out.box(x, y + h + 0.92, z, 3.96, 0.18, 3.23, ivory)
    // Raked bronze combs rise out of the two flanks, framing the needle.
    // Each fin returns to the coping on its own side of the roof joint.
    const inward = -Math.sign(x)
    for (let j = -1; j <= 1; j++) {
      const px = x + inward * j * 1.61
      set(a, px, y + h + 0.86, z - 1.46)
      set(b, px, y + h + 3.29 + j * 0.84, z - 0.29)
      out.beamBetween(a, b, 0.39, copper, metal, Shape.Box, 0.71, 0.52)
      set(a, px, y + h + 0.86, z + 1.46)
      out.beamBetween(a, b, 0.39, ivory, metal, Shape.Box, 0, 0.52)
    }
    return
  }
  out.box(x, y + h + 0.86, z, 3.22, 1.62, 3.36, 0xb2b6af, metal)
  for (let side = -1; side <= 1; side += 2) {
    out.box(x, y + h + 0.88, z + side * 1.68, 2.89, 1.21, 0.09, 0x2e414e, Material.Glass)
    out.box(x, y + h + 0.88, z + side * 1.75, 0.26, 1.68, 0.16, copper, metal)
  }
  out.box(x, y + h + 1.7, z, 3.45, 0.21, 3.57, ivory)
  out.shape(Shape.Cone, x, y + h + 2.77, z, 2.82, 2.13, 2.82, copper, metal, undefined, 0.68)
  beacon(out, x, y + h + 2.91, z, 1.11)
}

// An eighteen-metre landing deck in nine independently bolted panels.
// The octagon breaks at the tile seams; even the H is on just one bearing.
function landingPanel(out: Batch, x: number, y: number, z: number, dx: number, dz: number): void {
  const paint = Material.Paint
  out.box(x, y + 0.09, z, 5.99, 0.18, 5.99, 0x456361, metal)
  if (!dx && !dz) {
    out.box(x, y + 0.19, z, 2.61, 0.03, 0.49, ivory, paint)
    for (let i = -1; i <= 1; i += 2)
      out.box(x + i * 1.55, y + 0.19, z, 0.5, 0.03, 4.81, ivory, paint)
  } else if (dx && dz) {
    out.rotatedBox(
      x - dx,
      y + 0.19,
      z - dz,
      5.22,
      0.03,
      0.39,
      dx === dz ? clockwise : counter,
      ivory,
      paint,
    )
    out.box(x + dx * 2.35, y + 0.26, z + dz * 2.35, 0.33, 0.19, 0.33, 0x79efc2, paint, 1.5)
  } else {
    out.box(x + dx, y + 0.19, z + dz, dx ? 0.39 : 5.98, 0.03, dz ? 0.39 : 5.98, ivory, paint)
    out.box(
      x + dx * 2.36,
      y + 0.19,
      z + dz * 2.36,
      dx ? 0.21 : 3.41,
      0.03,
      dz ? 0.21 : 3.41,
      0xe9b943,
      paint,
    )
  }
}

const vault = axisAngle(v3(1, 0, 0), Math.PI / 2)

const gableWest = yawQuat(Math.PI / 2)
const gableEast = yawQuat(-Math.PI / 2)
const frontPitch = yawQuat(Math.PI)
const landingPitch = axisAngle(v3(1, 0, 0), -0.3)

// A single leaf and a shallow, lit rain hood, on the actual wall datum.
// The threshold belongs to the same bearing as the stair, even when cut.
function roofDoor(
  out: Batch,
  x: number,
  y: number,
  z: number,
  face: number,
  end: number,
  traverse = 0,
): void {
  out.box(x, y + 1.09, z, 1.1, 2.18, 0.15, 0x42575a, metal)
  out.box(x, y + 2.26, z + face * 0.22, 1.43, 0.14, 0.53, 0xffcd8b, metal, 0.64)
  const landing = (end - z) * face
  if (landing > 0.08)
    out.box(x + traverse / 2, y + 0.046, (z + end) / 2,
      1.39 + Math.abs(traverse), 0.1, landing, 0xc7a879)
}

// A small sector pair on the stair or lift shaft. The yoke passes through
// the mast and both backplates; all four pieces leave with the headhouse.
function relay(out: Batch, x: number, y: number, z: number, plan: number): void {
  const h = 2.83 + ((plan >>> 20) & 3) * 0.41
  const cross = y + h - 0.92
  const along = !!(plan & 128)
  out.box(x, y + h / 2, z, 0.18, h, 0.18, 0x737976, metal)
  out.box(x, cross, z, along ? 0.16 : 1.66, 0.17, along ? 1.66 : 0.16, zinc, metal)
  for (let i = -1; i <= 1; i += 2)
    out.box(x + (along ? 0 : i * 0.89), cross, z + (along ? i * 0.89 : 0),
      along ? 0.42 : 0.22, i > 0 ? 1.82 : 1.39, along ? 0.22 : 0.42, ivory, metal)
}

// A single collector on a walk-up stair, a pair on the larger lift cap.
// The high end of the shoe cradles the horizontal hot water cylinder.
function solarHeat(out: Batch, x: number, y: number, z: number, pair: boolean): void {
  out.shape(Shape.Wedge, x, y + 0.41, z, pair ? 4.44 : 3.82, 0.82, 3.21, zinc, metal)
  if (pair) {
    for (let i = -1; i <= 1; i += 2)
      out.rotatedBox(x + i * 1.09, y + 0.42, z + 0.15, 2.09, 0.14, 2.96,
        skylightPitch, i < 0 ? 0x294354 : 0x355369, metal)
  } else out.rotatedBox(x, y + 0.42, z + 0.15, 3.58, 0.14, 2.96, skylightPitch, 0x243d4e, metal)
  out.shape(Shape.Cylinder, x, y + 1.07, z - 1.43, 0.69, 3.69, 0.69, ivory, metal, hangX)
}

function sectorSite(spec: BuildingSpec, plan: number): boolean {
  return spec.floors >= 6 && ((plan >>> 25) & 3) === 2
}

function stairHouse(
  out: Batch,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  plan: number,
  north: number,
): void {
  const resort = spec.style === 'hotel' && spec.floors >= 14
  if (resort) {
    // Rolled zinc barrel over the stair, with a circular vent on the sea end.
    out.box(x, y + 1.26, z, 4.42, 2.52, 4.68, ivory, Material.Stone)
    out.shape(Shape.Cylinder, x, y + 2.47, z, 4.43, 4.72, 4.43, 0x7a8b90, metal, vault)
    out.shape(Shape.Cylinder, x, y + 2.47, z + 2.38, 4.51, 0.19, 4.51, ivory, Material.Stone, vault)
    out.shape(Shape.Cylinder, x, y + 3.03, z + 2.5, 1.54, 0.11, 1.54, grille, metal, vault)
    roofDoor(out, x, y, z - 2.34, -1, north)
  } else {
    const home = spec.style === 'condo'
    const clay = home && (spec.floors <= 4 || ((plan >>> 6) & 3) === 2)
    const hand = plan & 8 ? 1 : -1
    const h = home ? 2.61 : spec.style === 'hotel' ? 3.26 : 2.49
    out.box(x, y + h / 2, z, 3.96, h, 3.43, home ? 0xd9c5a6 : 0xd8dacd)
    roofDoor(out, x + hand * 0.64, y, z - 1.72, -1, north)
    if (clay && !(plan & 64) && plan & 0x8000000) {
      solarHeat(out, x, y + h - 0.02, z, false)
    } else if (clay) {
      // A ridge set off the centreline accommodates the stair flight on
      // the steep side and the lower landing on the long shallow pitch.
      out.box(x, y + h, z, 4.95, 0.21, 4.19, 0x945a3f, Material.Wood)
      for (let i = -1; i <= 1; i += 2) {
        const run = 2.47 - hand * i * 0.48
        out.shape(
          Shape.Wedge,
          x + i * (2.47 - run / 2),
          y + h + 0.68,
          z,
          4.39,
          1.19,
          run,
          i < 0 ? 0xaa6346 : 0xbb7451,
          Material.Roof,
          i < 0 ? gableWest : gableEast,
        )
      }
      out.shape(
        Shape.Cylinder,
        x + hand * 0.48,
        y + h + 1.23,
        z,
        0.27,
        4.46,
        0.27,
        0x95523b,
        metal,
        vault,
      )
    } else if (home || spec.style === 'hotel') {
      // The upper landing borrows daylight through the tall end of a
      // weather hood. One deep jamb screens the view down into the flats.
      out.shape(Shape.Wedge, x, y + h + 0.51, z, 3.92, 1.06, 3.43, 0x385861, metal, frontPitch)
      const sheet = !home ? 0x80a09c : plan & 64 ? 0xb4bbb5 : 0x627b78
      out.rotatedBox(x, y + h + 0.58, z, 4.54, 0.19, 4.45, landingPitch, sheet, metal)
      out.box(x + hand * 1.59, y + h / 2 + 0.57, z + 1.75, 0.46, h + 1.14, 0.53, ivory)
      out.box(x, y + h, z + 1.77, 4.11, 0.18, 0.49, ivory)
    } else {
      const office = spec.style === 'office' && !landingDeck(spec)
      out.box(x, y + h, z, 4.22, 0.19, 3.81, 0xa29b90, Material.Roof)
      if (office && sectorSite(spec, plan)) {
        relay(out, x - hand * 0.71, y + h, z + 0.28, plan)
      } else if (office && plan >>> 31) {
        // Pressurised stairs on the twin-duct buildings. Keep the
        // discharge above the lower intake and stagger the two cowls.
        for (let i = -1; i <= 1; i += 2) {
          const px = x + hand * i * 0.86
          const pz = z - i * 0.48
          const rise = i < 0 ? 0.83 : 1.64 + ((plan >>> 10) & 3) * 0.24
          out.box(px, y + h + rise / 2, pz, 1.15, rise, 2.11, i < 0 ? grille : 0x5f6f72, metal)
          out.box(px, y + h + rise, pz, 1.54, 0.21, 2.45, i < 0 ? zinc : ivory, metal)
        }
      } else {
        // A high smoke cowl with the downstand beside the landing.
        out.box(x - hand * 2.27, y + h * 0.61, z - 0.49, 0.71, h * 1.22, 1.29, zinc, metal)
        out.box(x - hand * 0.91, y + h + 0.49, z - 0.49, 3.51, 0.81, 1.44, 0xc6c8bc, metal)
        out.box(x + hand * 0.16, y + h + 1.14, z - 0.49, 1.18, 0.51, 1.21, grille, metal)
        out.box(x + hand * 0.16, y + h + 1.44, z - 0.49, 1.51, 0.17, 1.61, zinc, metal)
      }
    }
    out.box(x - hand * 0.42, y + h - 0.81, z + 1.72, 2.67, 0.89, 0.12, 0x394747, metal)
    out.box(x - hand * 0.42, y + h - 0.78, z + 1.83, 2.79, 0.16, 0.31, zinc, metal)
  }
}

// A stepped bank of louvres over the square hotels. Each step has its
// own sill and zinc cap. Only the lift bay carries the arched lantern.
function liftScreen(out: Batch, x: number, y: number, z: number, step: number, flat: boolean): void {
  const h = flat ? 4.27 - step * 0.83 : 5.28 - step * 1.43
  out.box(x, y + h / 2, z, 5.76, h, 4.16, ivory, Material.Stone)
  out.box(x, y + h, z, 5.98, 0.22, 4.43, zinc, metal)
  out.box(x, y + h - 0.96, z + 2.09, 4.77, 1.38, 0.16, grille, metal, MachineFinish.Coil)
  for (let i = -1; i <= 1; i += 2)
    out.box(x, y + h - 0.96 + i * 0.31, z + 2.2, 4.86, 0.21, 0.29, zinc, metal)
  if (step) {
    // The tallest bank hides a raised extraction stack behind the
    // lantern. Each fin is seated on this tile's own deep plenum.
    if (!flat && step === 1) {
      out.box(x - 0.39, y + h + 1.78, z - 0.79, 4.47, 3.55, 2.56, 0x526061, metal)
      for (let i = -1; i <= 1; i++)
        out.box(x - 0.39 + i * 1.72, y + h + 2.24, z - 0.58, 0.49, 4.47, 3.18, ivory)
    }
    return
  }
  out.box(x, y + 1.08, z - 2.09, 1.32, 2.16, 0.14, 0x445359, metal)
  if (flat) {
    // The smaller hotel has a shaded lookout, not the barrel lantern.
    out.box(x, y + h + 0.96, z - 0.49, 4.42, 1.75, 2.72, 0x426b71, metal)
    out.box(x, y + h + 1.86, z - 0.21, 5.58, 0.26, 4.18, ivory, Material.Stone)
    for (let j = -1; j <= 1; j += 2)
      out.box(x + j * 2.09, y + h + 0.94, z + 1.09, 0.29, 1.83, 0.68, ivory)
    return
  }
  out.shape(Shape.Cylinder, x, y + h, z, 4.12, 4.14, 4.12, 0x57787a, metal, vault)
  out.shape(Shape.Cylinder, x, y + h, z + 2.16, 4.2, 0.22, 4.2, ivory, Material.Stone, vault)
  out.shape(Shape.Cylinder, x, y + h + 0.58, z + 2.29, 1.56, 0.12, 1.56, grille, metal, vault)
  out.shape(
    Shape.Cylinder,
    x,
    y + h + 0.58,
    z + 2.36,
    1.17,
    0.06,
    1.17,
    0xffcb84,
    metal,
    vault,
    1.2,
  )
}

// Narrow wings have neither room for a full chiller bank nor enough deck
// beyond the last setback for a long return pipe.
function airHandler(out: Batch, x: number, y: number, z: number, hand = 1): void {
  const fan = x - hand * 0.66
  out.box(fan, y + 0.14, z, 1.27, 0.28, 1.74, 0x756e62)
  out.box(fan, y + 0.94, z, 1.54, 1.34, 1.96, 0xdad8c9, metal)
  out.box(fan, y + 0.98, z + 0.98, 1.29, 0.96, 0.08, grille, metal, MachineFinish.Coil)
  fanWell(out, fan, y + 1.61, z, 0.97, hand > 0)
  out.box(x + hand * 0.76, y + 0.98, z - 0.39, 1.36, 0.69, 0.94, zinc, metal)
  out.box(x + hand * 1.13, y + 0.66, z + 0.5, 0.86, 1.32, 1.14, 0x8b9591, metal)
}

// An attenuated fresh-air leg opposite the compressors. The narrower
// branch turns down beside the main trunk, leaving the front walk clear.
function intakeLeg(out: Batch, x: number, y: number, z: number, hand: number): void {
  const elbow = x - hand * 0.81
  // Step around the low branch on a folded, mitred section. The first
  // saddle doubles as the flange and supports the open stub after a cut.
  out.box(x + hand * 1.64, y + 0.76, z, 0.19, 1.52, 1.21, 0x777971, metal)
  out.box(x + hand * 1.84, y + 1.07, z, 2.32, 0.81, 1.09, 0xc8cecb, metal)
  out.rotatedBox(x + hand * 0.41, y + 1.07, z - 0.46, 1.76, 0.79, 1.09,
    hand > 0 ? clockwise : counter, 0xa2b0ad, metal)
  out.box(elbow, y + 1.08, z - 0.68, 1.53, 2.16, 1.49, grille, metal)
  out.shape(Shape.Wedge, elbow, y + 2.39, z - 0.68, 1.78, 0.54, 1.61, ivory, metal)
  out.box(x + hand * 0.71, y + 0.57, z + 0.92, 0.66, 1.14, 1.46, 0x96a4a2, metal)
}

// The acoustic enclosure folds around the whole bank, not each fan.
// A return and a front baffle on the wings leave the lift door open.
// Every length has its own bearing inside the worst spall on that tile.
function serviceCourt(
  out: Batch,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  wing: number,
  plan: number,
  rear: boolean,
): void {
  const port = spec.district === 'sable'
  const stone = spec.district === 'lido' ? 0xe4dfcd : port ? 0xb3b3a3 : 0xc1cfd2
  const skin = port ? 0x665747 : plan & 64 ? 0x71878a : 0x747770
  // Break down towards the lee end of the bank. At the port both
  // cheeks stay tall enough to screen the machinery from blowing spray.
  const lee = !port && wing === (plan & 128 ? 1 : -1)
  const h = (port ? 3.18 : lee ? 1.27 : 2.36) + ((plan >>> 12) & 3) * 0.22
  const back = rear && spec.floors >= 8 ? 1.63 : 2.19
  // Separate cassettes, with a movement joint at the plate boundary.
  // Only the riser has a stone coping. The thinner end panels turn
  // inwards; on older plant the exposed return has lost its zinc.
  out.box(x, y + h / 2, z - back, 5.92, h, 0.19, skin, metal)
  if (!wing) {
    out.box(x, y + h, z - back, 5.98, 0.21, 0.36, stone, metal)
    return
  }
  const side = x + wing * 2.24
  const returnColor = !port && plan & 64 ? stone : lee ? 0x87634c : 0x986044
  // Fold outside the water headers. Leave a person-wide opening at
  // the other end of the baffle, including at the remote duct sleeve.
  const front = spec.floors >= 12 ? 2.76 : 2.22
  const run = front + back
  out.box(side, y + h / 2, z + front - run / 2, 0.21, h, run, returnColor, metal)
  const lip = h * 0.51
  const width = spec.floors >= 12 ? 2.43 : 1.48
  const centre = x + wing * (2.33 - width / 2)
  out.box(centre, y + lip / 2, z + front, width, lip, 0.19, skin, metal)
  if (port) out.box(centre, y + lip, z + front, width + 0.03, 0.16, 0.31, stone, metal)
}

// Older apartment blocks pressurise the upper floors from a vertical
// accumulator. The pump and riser share a curb below the shell. Keep
// the draw-off at the lift-house sleeve height, even on a taller tank.
const vessels = Array.from({ length: 16 }, (_, key) => {
  const height = 2.13 + (key & 3) * 0.39
  const side = key & 4 ? -1 : 1
  const jacket = key & 8 ? 0xa8b6b6 : 0xd2c9ad
  const band = key & 8 ? 0x40636b : 0x8d593c
  const h = height + 0.185
  return new RoofPlant(0.48 * height, 36, v3(0, 1.34 + h / 2, 0.14), v3(2.46, h, 2.46),
    (out, x, y, z) => {
      const top = y + 1.34 + height
      out.shape(Shape.Cylinder, x, top - height / 2, z + 0.14, 2.39, height, 2.39, jacket, metal)
      out.shape(Shape.Cylinder, x, top - 0.18, z + 0.14, 2.46, 0.29, 2.46, band, metal)
      out.shape(Shape.Cylinder, x - side * 0.38, top + 0.09, z + 0.34, 0.89, 0.19, 0.89, grille, metal)
    })
})

function pressureSet(
  out: Batch | undefined, x: number, y: number, z: number, side: number, plan: number, stripped: boolean,
): RoofPlant {
  const unit = vessels[((plan >>> 14) & 3) | (side < 0 ? 4 : 0) | (plan & 0x200 ? 8 : 0)]
  if (!out) return unit
  const top = y + 1.34 + unit.size.y - 0.185
  const pipe = x + side * 1.31
  const band = plan & 0x200 ? 0x40636b : 0x8d593c
  out.box(x, y + 0.68, z + 0.14, 2.62, 1.36, 2.38, 0x7a7970)
  out.box(x, y + 0.78, z + 1.34, 2.11, 0.83, 0.11, grille, metal, MachineFinish.Coil)
  out.box(x - side * 2.02, y + 1.46, z, 1.96, 0.78, 1.27, zinc, metal)
  out.box(x - side * 1.87, y + 0.94, z, 0.24, 1.88, 1.36, band, metal)
  if (!stripped) unit.paint(out, x, y, z)
  out.box(pipe, (y + top) / 2, z, 0.17, top - y, 0.17, zinc, metal)
  out.box(x + side * 1.16, top - 0.43, z, 0.48, 0.24, 0.26, band, metal)
  return unit
}

const coilLeft = axisAngle(v3(0, 0, 1), 0.46)
const coilRight = axisAngle(v3(0, 0, 1), -0.46)

// A dry cooler draws through two inclined coils. The fan bridge rests
// on their upper rails; the lower edges share one isolation curb. Leave
// the V open beside the switchboard so it reads from the neighbouring roof.
function dryCooler(out: Batch, x: number, y: number, z: number): void {
  for (let i = -1; i <= 1; i += 2) {
    out.rotatedBox(x + i * 1.17, y + 1.46, z, 0.29, 2.11, 2.87,
      i < 0 ? coilLeft : coilRight, 0x384f54, metal)
    fanWell(out, x + i * 0.89, y + 2.55, z, 1.45, i < 0)
  }
  out.box(x, y + 2.44, z, 3.77, 0.23, 3.02, ivory, metal)
  out.box(x, y + 1.43, z + 1.31, 1.23, 1.89, 0.47, zinc, metal)
}

// Bottom corners of the sloping coils sit below the switchboard sill.
const cooler = new RoofPlant(1.06, 26, v3(0, 1.563, 0.018), v3(3.77, 2.23, 3.06), dryCooler)

// Two independently boxed splits share a vibration bed. The grille
// cabinet sits across a clear service aisle, not hard against the coils.
const splits = [-1, 1].map((side) =>
  new RoofPlant(0.46, 12, v3(-side * 0.77, 1.073, 0.28), v3(1.24, 1.646, 3.04),
    (out, x, y, z) => {
      const pair = x - side * 0.77
      out.box(pair, y + 0.31, z + 0.28, 1.14, 0.12, 3.04, grille, metal)
      for (let i = -1; i <= 1; i += 2) {
        const pz = z + 0.28 + i * 0.83
        out.box(pair, y + 1.02, pz, 1.24, 1.5, 1.38, ivory, metal)
        fanWell(out, pair, y + 1.77, pz, 0.88, i < 0)
      }
    }))

function splitBank(
  out: Batch | undefined, x: number, y: number, z: number, side: number, stripped: boolean,
): RoofPlant {
  const unit = splits[+(side > 0)]
  if (!out) return unit
  out.box(x - side * 0.77, y + 0.14, z + 0.28, 1.01, 0.28, 3.17, 0x71695c)
  if (!stripped) unit.paint(out, x, y, z)
  out.box(x - side * 1.7, y + 0.77, z + 0.24, 0.68, 1.54, 2.84, 0x83908e, metal)
  out.box(x - side * 2.51, y + 1.46, z, 0.98, 0.78, 1.27, zinc, metal)
  out.box(x + side * 1.28, y + 0.73, z + 0.44, 0.86, 1.46, 2.38, 0x9daaaa, metal)
  out.box(x + side * 1.28, y + 1.46, z + 0.44, 0.63, 0.1, 2.12, grille, metal)
  return unit
}

// Retractable cloth stops partway along the rails over a private roof
// room. The open end is the approach from the stair, not another wall.
function gardenShade(
  out: Batch,
  x: number,
  y: number,
  z: number,
  hand: number,
  plan: number,
): void {
  out.box(x, y + 0.07, z, 4.94, 0.14, 4.72, 0xa77953, Material.Wood)
  for (let side = -1; side <= 1; side += 2) {
    const px = x + side * 2.12
    out.box(px, y + 1.44, z - 1.29, 0.24, 2.88, 1.27, 0x865d40, Material.Wood)
    out.rotatedBox(px, y + 2.68, z, 0.2, 0.23, 4.78, awningPitch, ivory, metal)
  }
  const run = 1.65 + ((plan >>> 14) & 3) * 0.89
  const canvas = plan & 16 ? 0x387980 : 0xc5724e
  const lead = z - 2.19 + run
  out.rotatedBox(
    x,
    y + 3.13 - run * 0.075,
    lead - run / 2,
    4.31,
    0.11,
    run * 1.01,
    awningPitch,
    canvas,
    Material.Paint,
  )
  out.box(x, y + 3.09 - run * 0.15, lead, 4.53, 0.26, 0.26, ivory, metal)
  out.box(x, y + 0.43, z - 1.51, 3.94, 0.6, 1.04, 0xd7c7ad)
  out.box(x, y + 0.89, z - 1.89, 3.92, 0.58, 0.33, 0x658a82, Material.Paint)
  out.box(x + hand * 1.46, y + 0.4, z - 0.37, 1, 0.57, 1.26, 0xd7c7ad)
}

// The linen yard is a folding rack, not wires strung between two plates.
// Both feet fit the innermost rectangle left by four spalled roof joints.
function laundry(out: Batch, x: number, y: number, z: number, hand: number): void {
  for (let i = -1; i <= 1; i += 2) {
    out.box(x + i * 1.88, y + 0.12, z, 0.46, 0.24, 1.84, 0x968b79)
    out.box(x + i * 1.88, y + 1.16, z, 0.15, 2.12, 0.15, zinc, metal)
  }
  out.box(x, y + 2.21, z, 4.15, 0.13, 0.14, grille, metal)
  out.box(x - hand * 0.76, y + 1.38, z, 1.89, 1.78, 0.12, 0xe6dbc1, Material.Paint)
  out.box(x + hand * 0.78, y + 1.66, z, 0.78, 1.21, 0.13, 0x658985, Material.Paint)
  out.box(x + hand * 1.49, y + 1.88, z, 0.51, 0.8, 0.14, 0xc37556, Material.Paint)
}

// A deep eave over smoked doors. A second bay can return the loggia
// around the stair court, with its own solid spine and outer shutter.
function penthouse(
  out: Batch,
  x: number,
  y: number,
  z: number,
  hand: number,
  plan: number,
  paired: boolean,
  loggia: boolean,
): void {
  const edge = paired ? 3 : 2.67
  const cx = x + hand * (edge - 2.65) / 2
  const h = loggia ? 2.98 : 3.53 + ((plan >>> 17) & 3) * 0.22
  const wood = plan & 16 ? 0xaf7853 : 0x73533e
  const shade = plan & 64 ? 0x477577 : 0x895844
  out.box(cx, y + 0.07, z, edge + 2.65, 0.14, 5.47, wood, Material.Wood)
  out.box(cx, y + h / 2, z - 1.81, edge + 2.65, h, 1.09, ivory, Material.Stone)
  out.box(cx, y + h, z - 0.19, edge + 2.65, 0.29, 4.91, ivory, Material.Roof)
  if (loggia) {
    out.box(cx, y + 0.41, z - 0.71, 4.86, 0.59, 1.12, shade, Material.Paint)
    out.box(x - hand * 2.14, y + h / 2, z + 0.39, 0.36, h, 3.27, wood, Material.Wood)
  } else {
    out.box(cx, y + h / 2, z - 0.29, edge + 2.47, h - 0.24, 2.38, 0x334a50, metal)
    out.box(cx, y + h - 0.22, z + 1.58, edge + 2.65, 0.21, 1.37, shade, metal)
    out.box(x + hand * 1.37, y + h / 2, z + 0.98, 0.34, h, 1.54, ivory)
    out.box(x - hand * 0.64, y + h + 0.48, z - 0.86, 3.37, 0.71, 2.38, 0x8c928c)
    out.box(x - hand * 0.64, y + h + 0.88, z - 0.86, 3.61, 0.15, 2.59, zinc, metal)
  }
  for (let i = loggia ? 1 : 0; i < 3; i++)
    out.box(x - hand * (2.18 - i * 0.48), y + h / 2, z + 1.44, 0.23, h, 1.12, wood, Material.Wood)
}

const shootTurns = Array.from({ length: 16 }, (_, i) => yawQuat(i * (Math.PI / 8)))

// A fork trained along a deep masonry tub. Each spray has a physical
// socket in the wood: a world-axis street leader would detach on tipping.
function grove(
  out: Batch,
  x: number,
  y: number,
  z: number,
  hand: number,
  seed: number,
  across: boolean,
  lush: boolean,
): void {
  const h = (lush ? 3.27 : 2.37) + (seed & 7) * 0.21
  const bed = lush ? 0xc6bd9f : 0x9c6543
  const dx = across ? hand : 0
  const dz = across ? 0 : hand
  // Train the long axis of both fans along the trough. On a spreading
  // tree the two leaders share the sky; on a standard the shorter limb
  // sits beneath the tall head. Both forks stay on their own roof plate.
  const spreading = (seed & 16) !== 0
  const lean = spreading ? 0.83 : 0.51
  const turn = (across ? 0 : 4) + (hand < 0 ? 8 : 0)
  const spread = spreading ? 4.44 : lush ? 4.11 : 3.67
  out.box(x, y + 0.41, z, across ? 5.55 : 1.71, 0.82, across ? 1.71 : 4.11, bed)
  set(a, x + dx * 0.16, y + 0.64, z + dz * 0.16)
  set(b, x + dx * lean, y + h, z + dz * lean)
  out.beamBetween(a, b, 0.21, 0x644730, Material.Wood, Shape.Box)
  out.shape(
    Shape.Mesh, b.x, b.y, b.z, spread, h * (spreading ? 0.74 : 0.97), lush ? 3.97 : 3.26,
    seed & 8 ? 0x486b3e : 0x677938, Material.Leaf, shootTurns[(turn + (seed >>> 6) % 3 + 15) & 15],
  )

  const run = spreading ? 1.13 : 0.93
  lerp3(a, b, spreading ? 0.33 : 0.22, a)
  set(b, x - dx * run, y + 0.64 + h * (spreading ? 0.73 : 0.52), z - dz * run)
  out.beamBetween(a, b, 0.13, 0x594638, Material.Wood, Shape.Box)
  out.shape(
    Shape.Mesh, b.x, b.y, b.z, 3.77, h * 0.66, lush ? 3.27 : 2.78,
    seed & 8 ? 0x335738 : 0x4e6434, Material.Leaf, shootTurns[(turn + (seed >>> 3) % 3 + 7) & 15],
  )
}

// A screened lift overrun on narrow high-rises. It fits the recessed
// roof even at a corner, and the parapet can tear off independently.
function liftTower(out: Batch, x: number, y: number, z: number, plan: number): void {
  const h = 4.26 + ((plan >>> 9) & 3) * 0.68
  const hand = plan & 8 ? 1 : -1
  const lining = plan & 4 ? 0x556e7a : 0x71675a
  out.box(x, y + h / 2, z, 3.79, h, 3.66, lining, metal)
  out.box(x, y + h, z, 4.03, 0.22, 3.89, zinc, metal)
  for (let i = -1; i <= 1; i += 2) {
    out.box(x, y + h - 1.33, z + i * 1.84, 3.21, 1.88, 0.14, grille, metal, MachineFinish.Coil)
    out.box(x, y + h - 0.49, z + i * 1.93, 3.26, 0.18, 0.11, 0xc6e2e6, metal, 0.95)
  }
  out.box(x + hand * 1.69, y + h / 2 + 0.48, z, 0.41, h + 0.96, 4.04, ivory, metal)
  out.box(x + hand * 0.74, y + h + 0.58, z, 1.76, 1.03, 2.43, lining, metal)
}

// Singles badminton over the garden flats. A 13.4 x 5.18 m court leaves
// 2.3 m of runout at either end. Each sprung floor cassette carries its
// own lines. Both net sockets live in the middle cassette.
function courtPanel(out: Batch, x: number, y: number, z: number, end: number, clay: boolean): void {
  const paint = Material.Paint
  const line = 0xeee6ce
  out.box(x, y + 0.073, z, 6, 0.15, 5.83, clay ? 0xa9634b : 0x367772, Material.Rubber)
  const length = end ? 3.7 : 6
  for (let side = -1; side <= 1; side += 2) {
    out.box(x - end * 1.15, y + 0.153, z + side * 2.59, length, 0.023, 0.09, line, paint)
    if (!end) {
      out.box(x + side * 1.98, y + 0.153, z, 0.09, 0.023, 5.1, line, paint)
      out.box(x + side * 2.51, y + 0.153, z, 0.98, 0.023, 0.09, line, paint)
      out.box(x, y + 0.91, z + side * 2.76, 0.11, 1.57, 0.11, ivory, metal)
    }
  }
  if (end) {
    out.box(x + end * 0.7, y + 0.153, z, 0.09, 0.023, 5.1, line, paint)
    out.box(x - end * 1.17, y + 0.153, z, 3.66, 0.023, 0.09, line, paint)
  } else {
    out.box(x, y + 1.3, z, 0.053, 0.76, 5.49, 0x425853, paint)
    out.box(x, y + 1.67, z, 0.075, 0.09, 5.56, line, paint)
  }
}

// The back of the lift shaft is also the duct riser. Only the head gear
// needs the full height; the service door and intake fit under the shoulder.
function overrun(
  out: Batch,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  side: number,
  plan: number,
  renewed: boolean,
  aisle: boolean,
  traverse: number,
  cuts: number,
): void {
  const home = spec.style === 'condo'
  const tall = spec.floors >= 14
  const solar = !tall && renewed && !!(plan & 0x40000)
  const stack = tall || (renewed && !solar)
  const h = (tall ? 4.13 : stack ? 3.51 : 3.04) + ((plan >>> 9) & 3) * 0.34
  const shoulder = stack ? h - 0.95 : h
  const cz = z + (aisle ? 0.41 : 0)
  const px = x - side * (stack ? 0.86 : 0)
  const color = renewed ? 0xe1dbc9 : home ? 0xb6a489 : 0xb8b6aa
  out.box(x, y + shoulder / 2, cz, 4.42, shoulder, 3.51, color)
  if (stack) out.box(px, y + h - 0.49, cz, 2.68, 1, 3.47, 0x67797a, metal)
  out.box(px, y + h, cz, stack ? 2.93 : 4.76, 0.22, 3.89, 0xb5b3a7, Material.Roof)
  out.box(x + side * 2.59, y + 1.46, z, 0.82, 0.78, 1.27, zinc, metal)
  roofDoor(out, x - side * 1.21, y, cz + 1.76, 1, z + (cuts & 8 ? 2.31 : 3), traverse)
  out.box(x + side * 0.86, y + shoulder - 1, cz + 1.76, 2.07, 1.37, 0.13, grille, metal, MachineFinish.Coil)
  out.box(x + side * 0.86, y + shoulder - 0.98, cz + 1.86, 2.23, 0.19, 0.27, zinc, metal)
  if (tall) {
    // Projecting fin at the stair jamb and an aviation light above the drive.
    out.box(x - side * 2.01, y + h / 2 + 0.43, cz + 0.93, 0.38, h + 0.86, 2.29, ivory)
    beacon(out, px, y + h, cz - 0.57, 2.51)
  } else if (stack) {
    out.shape(Shape.Wedge, px, y + h + 0.77, cz, 2.73, 1.38, 3.49, 0x47696b, metal, frontPitch)
    out.box(px, y + h + 0.82, cz + 1.75, 2.46, 0.89, 0.13, grille, metal, MachineFinish.Coil)
    out.box(px, y + h + 1.45, cz + 1.69, 2.95, 0.16, 0.49, ivory, metal)
  } else if (solar) {
    solarHeat(out, x, y + h + 0.09, cz, true)
  } else if (home && sectorSite(spec, plan)) {
    relay(out, x - side * 1.04, y + h, cz - 0.53, plan)
  } else if (home || spec.style === 'hotel') {
    // Return through the cap to a downstand on the exposed flank. A
    // short saddle protects the mastic joint under the change of section.
    const pipe = x - side * 2.49
    out.box(pipe, y + h * 0.5, cz - 0.62, 0.72, h, 1.24, 0x8b9087, metal)
    out.box(x - side * 1.61, y + h + 0.44, cz - 0.62, 2.57, 0.91, 1.34, 0xb9bfbc, metal)
    out.box(x - side * 1.83, y + h + 0.44, cz - 0.62, 0.19, 1.04, 1.46, 0x8c5d43, metal)
    out.box(x - side * 0.04, y + h + 0.36, cz + 0.58, 0.76, 0.56, 1.45, zinc, metal)
  } else if (plan >>> 31) {
    // Pair of insulated smoke risers on one flashed penetration.
    out.box(x, y + h + 0.24, cz, 3.65, 0.37, 2.31, 0x695f50, Material.Roof)
    for (let i = -1; i <= 1; i += 2) {
      const rise = i < 0 ? 0.67 : 1.28 + ((plan >>> 13) & 3) * 0.24
      out.box(x + side * i * 0.84, y + h + 0.39 + rise / 2, cz + i * 0.33,
        1.21, rise, 1.45, i < 0 ? zinc : 0x47585b, metal)
    }
  } else {
    // Smoke extract. The inlet clears the access hood, with a deep
    // shadow beneath its cap instead of an exposed fan on the lift room.
    const plenum = x + side * 0.71
    out.box(plenum, y + h + 0.53, cz - 0.42, 1.37, 0.88, 1.61, grille, metal)
    out.box(plenum, y + h + 1, cz - 0.42, 1.71, 0.16, 1.99, 0xdad7c7, metal)
    out.box(x - side * 0.64, y + h + 0.38, cz - 0.42, 1.51, 0.57, 0.86, zinc, metal)
  }
}

// Old felt and newer reflective coats, from the same refit cycle as
// the cladding. A resurface follows a service aisle, then turns down
// the drain side. A cut carries its colour with the actual ceiling.
const lidoStock = [0x767b78, 0x586165, 0x928d81, 0x869592, 0xdce2dc, 0xb9ced2, 0xd9d5c5, 0xc7cec3]
const crownStock = [0x55616c, 0x7e8381, 0x4d5458, 0x9b9588, 0xc6cdd3, 0x99a6ac, 0xd9dcd2, 0x94a9ae]
const portStock = [0x5a5651, 0x465052, 0x736554, 0x6a7674, 0x95a3a3, 0xb7b6ac, 0x8a948d, 0xc8c6b5]

function outlet(spec: BuildingSpec, plan: number): number {
  // Water from the basin and its promenade has a separate circuit.
  return plan & 32 || poolFit(spec, 1, spec.baysZ - 2) ? spec.baysX - 1 : 0
}

function landingDeck(spec: BuildingSpec): boolean {
  return spec.style === 'office' && spec.floors >= 18 && spec.baysX >= 5 && spec.baysZ >= 5
}

function serviceRow(spec: BuildingSpec, plan: number): number {
  if (spec.baysZ <= 3 || spec.style === 'spire' || landingDeck(spec)) return 0
  if ((spec.style === 'hotel' || spec.style === 'condo') && spec.floors > 4) return 0
  // A through aisle on either side of the plant. The resurfaced
  // strip below follows the same riser instead of bisecting every roof.
  return 1 + ((plan >>> 19) % (spec.baysZ - 2))
}

export function roofMembrane(spec: BuildingSpec, ix: number, iz: number, plan: number): number {
  const port = spec.district === 'sable'
  const stock = port ? portStock : spec.district === 'crown' ? crownStock : lidoStock
  const renewed = !!(plan & 64) || (spec.style === 'hotel' && spec.floors >= 14)
  const grade = (plan >>> 22) & 3
  const cross = Math.abs(ix - outlet(spec, plan))
  const aisle = serviceRow(spec, plan)
  // Longitudinal service trench at the port; the other districts patch
  // across the head of the roof, sometimes returning round the lift.
  const run = (plan >>> 15) % spec.baysX
  const patch = port
    ? cross === 0 && iz < spec.baysZ - 1
    : (iz === aisle && cross <= run) || (cross === 1 && iz < aisle && !!(plan & 0x1000))
  const base = stock[renewed ? 4 + grade : grade]
  // Salt bleaches a run of bitumen; a reflective recoat darkens with
  // traffic instead. Carry the darkening down the fall towards the boot,
  // not as an equally bright six-metre checker through the guest deck.
  if (patch) return renewed ? base - 0x171815 : base + 0x1a1915
  if (!cross && iz > aisle) {
    const low = iz >= spec.baysZ - 2
    if (renewed) return base - (low ? 0x242420 : 0x171915)
    return base - (low ? 0x181711 : 0x0d0e0b)
  }
  if (iz === spec.baysZ - 1 && plan & 0x2000) return base - 0x100e0c
  return base
}

// A replacement sheet falls towards a darker strip of weathered felt.
// Both terminate together at a torn lap.
function valley(
  out: Batch,
  x: number,
  y: number,
  z: number,
  hand: number,
  first: boolean,
  last: boolean,
  renewed: boolean,
  cuts: number,
): void {
  const start = first ? -1.34 : cuts & 4 ? -2.31 : -3
  const end = last ? 1.62 : cuts & 8 ? 2.31 : 3
  const mid = z + (start + end) / 2
  const lead = x - hand * 1.09
  out.shape(
    Shape.Wedge,
    x - hand * 0.17,
    y + 0.023,
    mid,
    end - start,
    0.066,
    1.94,
    renewed ? 0xb9c6c4 : 0xa8a396,
    Material.Roof,
    hand > 0 ? gableWest : gableEast,
  )
  out.box(lead, y + 0.018, mid, renewed ? 0.27 : 0.43, 0.054, end - start,
    renewed ? 0x747f80 : 0x51483e, Material.Roof)
  if (last) {
    // Ponding at the toe spreads about three grate widths. The older
    // discoloured membrane extends back up the seam, beneath the boot.
    if (!renewed)
      out.box(lead + hand * 0.09, y + 0.023, z + 1.09, 1.61, 0.06, 1.93, 0x655f50, Material.Roof)
    out.box(lead - hand * 0.12, y + 0.027, z + 1.39, 0.91, 0.103, 1.02, renewed ? zinc : 0x433d34, metal)
    out.box(lead - hand * 0.14, y + 0.081, z + 1.44, 0.54, 0.079, 0.63, 0x283333, metal)
  }
}

// A second extract line runs along the dry side, away from the valley.
// The riser, turn-down and intermediate collars are all bearings, so a
// peeled plate carries its own trunk even if both neighbours are gone.
function extractLine(
  out: Batch,
  x: number,
  y: number,
  z: number,
  hand: number,
  first: boolean,
  last: boolean,
  plan: number,
  spec: BuildingSpec,
): void {
  const port = spec.district === 'sable'
  const newSkin = !!(plan & 64)
  const skin = newSkin ? 0xd8ded9 : port ? 0x938372 : 0xb0aaa0
  const seam = newSkin ? 0x576e74 : port ? 0x71442f : 0x755646
  const folded = newSkin && spec.style !== 'office' && !(first && last)
  const cx = x + hand * (folded ? 0.78 : 0.21 + ((plan >>> 10) & 3) * 0.16)
  const h = port ? 1.26 : newSkin ? 0.98 : 0.78
  const dir = plan & 0x4000 ? -1 : 1
  const intake = dir > 0 ? first : last
  const boot = dir > 0 ? last : first
  const start = intake ? (folded ? -0.19 : -1.11) : -3
  const end = boot ? (folded ? 0.19 : 1.48) : 3
  out.box(cx, y + h, z + dir * (start + end) / 2, 1.01, 0.77, end - start, skin, metal)
  if (folded && (intake || boot)) {
    // Re-clad residential wings retain their outboard penetrations.
    // Mitre the new trunk back over a floor-mounted transfer chest.
    const turn = intake ? -dir : dir
    out.rotatedBox(x + hand * 0.12, y + (h + 0.38) / 2, z + turn * 0.68, 2.21, h + 0.38, 1.01,
      hand === turn ? counter : clockwise, zinc, metal)
    const rise = h + (intake ? 1.11 + ((plan >>> 15) & 3) * 0.29 : 0.51)
    out.box(x - hand * 0.61, y + rise / 2, z + turn * 1.39, 1.32, rise, 1.25,
      intake ? seam : 0x879391, metal)
    return
  }
  if (intake) {
    // Light cowl on the renewed run, tall weathered shaft on older
    // roofs. The intake projects across the change in duct section.
    const rise = h + (newSkin ? 0.91 : 1.51) + ((plan >>> 15) & 3) * 0.19
    const px = cx + hand * 0.37
    const pz = z - dir * 1.18
    out.box(px, y + rise / 2, pz, 1.57, rise, 1.44, newSkin ? grille : seam, metal)
    if (newSkin) out.box(px, y + rise + 0.09, pz, 2.15, 0.23, 1.92, ivory, metal)
    else out.shape(Shape.Wedge, px, y + rise + 0.23, pz,
      1.87, 0.53, 1.83, zinc, metal, dir > 0 ? frontPitch : undefined)
  } else if (!boot) {
    out.box(cx, y + (h + 0.47) / 2, z - dir * 0.62, 1.21, h + 0.47, 0.23, seam, metal)
  }
  if (boot) {
    out.box(cx, y + (h + 0.44) / 2, z + dir * 1.57, 1.29, h + 0.44, 0.94, seam, metal)
    out.box(cx + hand * 0.58, y + h * 0.43, z + dir * 0.51, 0.61, h * 0.86, 1.92, zinc, metal)
  }
}

// Different sections and staggered turn-downs for supply and return.
// Both ducts run to the exact plate joint, each resting on the same
// cross-saddle on THIS plate, including after both adjoining bays go.
function twinReturn(out: Batch, x: number, y: number, z: number, hand: number, shift: number, plan: number): void {
  const fresh = !!(plan & 64)
  for (let i = -1; i <= 1; i += 2) {
    const px = x + hand * (0.19 + i * 0.77)
    const width = i < 0 ? 0.83 : 1.21
    const height = i < 0 ? 0.64 : 0.87
    const end = i < 0 ? 0.42 : -1.13
    const run = shift ? 3 - end : 6
    out.box(px, y + 0.49 + height / 2, z + shift * (3 - run / 2), width, height, run,
      i > 0 ? (fresh ? 0xdfe3de : 0xbdbbb0) : zinc, metal)
    if (shift) {
      const rise = 0.55 + height
      out.box(px, y + rise / 2, z + shift * end, width + 0.19, rise, 1.21,
        fresh ? 0x57727a : 0x926046, metal)
    }
  }
  out.box(x + hand * 0.24, y + 0.26, z + (shift || 1) * 1.54, 2.81, 0.52, 0.47, 0x716c60)
  if (!shift) out.box(x + hand * 0.24, y + 0.26, z - 1.54, 2.81, 0.52, 0.47, 0x716c60)
}

function civicRoof(
  out: Batch | undefined,
  spec: BuildingSpec,
  ix: number,
  iz: number,
  x: number,
  y: number,
  z: number,
  stair: boolean,
  plan: number,
  cuts: number,
  stripped: boolean,
): RoofPlant | undefined {
  const lastX = spec.baysX - 1
  const lastZ = spec.baysZ - 1
  const outer = ix === 0 || ix === lastX
  const hotel = spec.style === 'hotel'
  const housing = spec.style === 'condo'
  const spire = spec.style === 'spire'
  const middle = Math.floor(lastZ / 2)
  const high = spire || (spec.style === 'office' && spec.floors > 9)
  const resort = hotel && spec.floors >= 14
  const renewed = resort || ((housing || hotel) && !!(plan & 64))
  const pad = landingDeck(spec)
  if (pad) {
    const dx = ix - Math.floor(lastX / 2)
    const dz = iz - middle
    if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1) {
      if (out) landingPanel(out, x, y, z, dx, dz)
      return
    }
  }
  if (spire && iz === middle) {
    const rank = Math.floor(Math.abs(ix - lastX * 0.5))
    if (rank === 0 || (rank === 1 && !outer)) {
      if (out) pinnacle(out, x, y, z, rank, spec.floors * STOREY > 110)
      return
    }
  }
  if (resort && lastX === lastZ && iz === lastZ && !outer) {
    if (out) liftScreen(out, x, y, z - (stair ? 0 : 0.51), Math.abs(ix - stairIndex(spec)), lastX < 4)
    return
  }
  if (stair) {
    const north = !lastZ || cuts & 4 ? 2.31 : 3
    if (out) stairHouse(out, spec, x, y, z - (high ? 0.55 : 0), plan, z - north)
    return
  }
  if (hotel && lastZ === 0) {
    if (!out) return
    // A roof garden over the arcade, with the stair separating the
    // service end from a shaded lookout. No canopy crosses a slab joint.
    if (!ix) airHandler(out, x, y, z)
    else if (ix === lastX) {
      if (plan & 8) cabana(out, x, y, z)
      else pergola(out, x, y, z)
    } else {
      out.box(x, y + 0.05, z, 5.97, 0.1, 5.24, 0xb58a62, Material.Wood)
      out.box(x, y + 0.39, z - 1.76, 5.86, 0.6, 1.19, ivory)
      roofHedge(out, x, y + 0.69, z - 1.76, 5.79, 1.37, 0x607744)
      out.box(x, y + 0.46, z - 0.9, 5.22, 0.15, 0.7, 0x845d42, Material.Wood)
    }
    return
  }

  // Keep tall plant on the rear aisle beside an occupied roof. A service
  // roof instead gathers it along one spine with room for access on either side.
  const terrace = (hotel || housing) && spec.floors > 4 && lastZ >= 2
  const row = serviceRow(spec, plan)
  const core = serviceCore(spec, plan)
  const side = serviceSide(spec, plan, core)
  const bank = (ix - core) * side
  // On short roofs keep the walk between the stair and lift clear.
  // Leave the entire swimming court to its dedicated filter circuit,
  // and stop one bay earlier where the garden returns round the end.
  if (outer && lastX >= 2 && iz > 0 && iz < lastZ && !spire &&
    !poolFit(spec, 1, lastZ - 1) && ix !== outlet(spec, plan) &&
    (bank !== 1 || !row || (spec.style === 'office' && spec.floors <= 3))) {
    const end = lastZ - (housing && terrace && ix ? 2 : 1)
    if (iz <= end) {
      if (out) extractLine(out, x, y, z, ix ? -1 : 1, iz === 1, iz === end, plan, spec)
      return
    }
  }
  // Small quayside offices with their own stair can vent directly
  // through the stack. Keep their working roof clear of the full plant.
  if (spec.style === 'office' && spec.floors <= 3 && lastX >= 2) {
    if (!out) return
    if (iz === row && !bank) exhaust(out, x, y, z)
    else if (ix === outlet(spec, plan) && iz < lastZ)
      valley(out, x, y, z, ix ? -1 : 1, !iz, iz === lastZ - 1, !!(plan & 64), cuts)
    return
  }
  if (iz === row && (bank === 0 || bank === 1) && high && (!row || !core || core === lastX)) {
    const inset = outer ? (ix === 0 ? 0.48 : -0.48) : 0
    const ducted = (pad || spire) && core > 0 && core < lastX && !!(plan & 128)
    if (out && (pad || (spire && lastX >= 3))) {
      // Keep the flight side open and the backstop below the fan guard.
      const h = ducted ? 1.38 : 1.82
      out.box(x, y + h / 2, z - 1.53, 6, h, 0.24, 0x58636a, metal)
      out.box(x, y + h + 0.04, z - 1.53, 6, 0.16, 0.37, zinc, metal)
    }
    if (!bank && (pad || spire) && !outer) {
      const unit = condenser(out, x, y, z, true, stripped)
      if (out && ducted) out.box(x + side * 2.49, y + 1.07, z, 1.02, 0.81, 1.09, zinc, metal)
      return unit
    }
    if (!out) return
    if (ducted && bank) intakeLeg(out, x, y, z, -side)
    else if (!bank && !pad && !spire && spec.floors >= 14)
      liftTower(out, x + inset, y, z + (row === 0 ? 0.5 : 0), plan)
    else airHandler(out, x + inset, y, z + (row === 0 ? 0.5 : 0), bank ? -side : side)
    return
  }
  // Only an inboard bank has room for a full chiller and its chilled
  // water circuit. The two stubs land on one valve chest in the lift bay.
  const extract = spec.floors <= 4 || (hotel && !resort && !!(plan & 0x2000))
  const chilled = !extract && spec.floors >= 12 && core + side > 0 && core + side < lastX
  const boiler = housing && spec.floors <= 6 && !!(plan & 8)
  const screened = !extract && !boiler && lastX >= 3 && !pad && !spire
  if (out && screened && iz === row && !outer && (bank === 0 || bank === 1 || (bank === -1 && !high)))
    serviceCourt(out, spec, x, y, z, bank * side, plan, !row)
  // Extend the landing round to the work side of the plant, but never
  // through a header or the remote tank line. Both halves are bonded
  // to the local deck and stop short of a spalled transverse joint.
  const path = terrace && screened && !chilled && (hotel || renewed || spec.floors < 7)
  if (iz === row && bank === 0) {
    if (!out) return
    const seam = cuts & (side > 0 ? 2 : 1) ? 2.31 : 3
    const traverse = path ? side * (seam + 1.21 - 1.39 / 2) : 0
    overrun(out, spec, x, y, z, side, plan, renewed, !row, traverse, cuts)
    if (!high && core - side > 0 && core - side < lastX)
      out.box(x - side * 2.59, y + 1.07, z, 0.82, 0.81, 1.09, 0xc8cecb, metal)
    if (chilled)
      out.box(x + side * 2.17, y + 0.48, z + 2.19, 1.66, 0.96, 1.07, 0x62726f, metal)
    if (hotel && spec.baysX === 3 && poolFit(spec, ix, iz + 1) === 'pool')
      out.box(x + side * 0.86, y + 0.27, z + 2.54, 1.48, 0.54, 0.92, 0x66827f, metal)
    return
  }
  // Older flats without the central water loop have a second riser by
  // the linen court. Each length of insulated trunk bears on its own bay.
  const remote =
    housing &&
    !renewed &&
    spec.floors >= 7 &&
    spec.floors < 12 &&
    lastZ >= 3 &&
    bank === 1 &&
    !outer &&
    ix !== stairIndex(spec)
  if (remote && iz === 1) {
    if (!out) return
    const px = x - side * 0.77
    // The insulated line steps across the deck to the remote riser.
    // Tight collars at the bend, long straight run between the saddles.
    out.box(px, y + 0.61, z - 1.76, 1.08, 1.22, 0.22, 0x825d47, metal)
    out.box(px, y + 0.79, z - 1.86, 0.97, 0.78, 2.28, 0xb9bcb3, metal)
    out.rotatedBox(x, y + 0.79, z, 2.53, 0.76, 0.97, side > 0 ? clockwise : counter, zinc, metal)
    out.box(x + side * 1.07, y + 0.64, z + 1.1, 1.17, 1.28, 1.16, 0x869390, metal)
    out.box(x + side * 1.07, y + 1.29, z + 1.1, 1.32, 0.16, 1.31, grille, metal)
    return
  }
  if (iz === row && bank === 1) {
    if (boiler || extract) {
      if (!out) return
      if (boiler) boilers(out, x, y, z, side)
      else if (hotel || plan >>> 31) twinExtract(out, x, y, z, side, plan)
      else extraction(out, x, y, z, side)
      return
    }
    let unit: RoofPlant
    if (chilled) {
      if (plan & 0x100000) {
        unit = towers[+renewed]
        if (out) {
          out.box(x, y + 0.36, z + 0.16, 3.74, 0.72, 3.02, 0x737972)
          if (!stripped) unit.paint(out, x, y, z)
        }
      } else unit = condenser(out, x, y, z, false, stripped)
      if (out) manifold(out, x, y, z, side)
    } else {
      if (out && path) {
        const seam = cuts & (side > 0 ? 1 : 2) ? 2.31 : 3
        const end = cuts & 8 ? 2.31 : 3
        out.box(x - side * (seam - 0.34) / 2, y + 0.046, z + (end + 2.17) / 2,
          seam + 0.34, 0.1, end - 2.17, 0xc7a879)
      }
      const tank = housing && !renewed && (spec.floors >= 7 || !!(plan & 16))
      if (tank) unit = pressureSet(out, x, y, z, side, plan, stripped)
      else if (!outer && (spec.style === 'office' || (renewed && (plan & 32)))) {
        unit = cooler
        if (out) {
          out.box(x, y + 0.28, z, 1.96, 0.56, 2.87, 0x746d64)
          if (!stripped) unit.paint(out, x, y, z)
          out.box(x - side * 1.66, y + 0.56, z, 0.19, 1.12, 1.32, grille, metal)
          out.box(x - side * 2.1, y + 1.46, z, 1.8, 0.78, 1.27, zinc, metal)
        }
      } else unit = splitBank(out, x, y, z, side, stripped)
      if (out && remote) out.box(x - side * 0.77, y + 0.79, z + 2.1, 0.97, 0.78, 1.8, zinc, metal)
    }
    return unit
  }
  if (!out) return
  // Beyond the plant aisle the private roofs need not all be equally
  // built up. A refurbished club wraps a second bay around the shaded
  // deck; an old walk-up may have only a drying rack and a patched curb.
  if (terrace && !outer && iz > 0 && iz < lastZ) {
    const stairBay = ix === stairIndex(spec)
    const sports =
      lastX >= 4 &&
      Math.abs(bank) <= 1 &&
      iz === lastZ - 1 &&
      (housing ? !renewed && lastZ >= 3 && spec.floors <= 12 : renewed && lastZ === 2 && !resort)
    const suite =
      renewed &&
      lastX >= 3 &&
      lastZ >= 3 &&
      !!(plan & 0x10000) &&
      !poolFit(spec, 1, lastZ - 1)
    if (sports) courtPanel(out, x, y, z, ix - core, hotel)
    else if (suite && iz === lastZ - 1 && (bank === 0 || bank === 1))
      penthouse(out, x, y, z, bank ? -side : side, plan, true, !!bank)
    else if (iz === 1 && lastZ >= 3 && hotel && ix === core && !suite)
      penthouse(out, x, y, z, side, plan, false, false)
    else if (iz === 1 && lastZ >= 3 && housing && stairBay) {
      if (renewed) gardenShade(out, x, y, z, side, plan)
      else laundry(out, x, y, z, side)
    } else if (iz === lastZ - 1 && ix === core) {
      if (hotel && (plan & 32)) pergola(out, x, y, z)
      else if (renewed) cabana(out, x, y, z, hotel ? 0x597d86 : 0xaf6748)
      else if (plan & 8) gardenShade(out, x, y, z, side, plan)
      else catwalk(out, x, y, z, cuts)
    } else if (renewed && iz === lastZ - 1 && bank === 1) {
      grove(out, x, y, z + 0.96, side, plan >>> 7, true, true)
      out.box(x, y + 0.54, z - 0.19, 4.83, 0.19, 0.73, 0x774e32, Material.Wood)
    } else if (renewed && iz === 1) skylight(out, x, y, z)
    else if (stairBay || (housing && !bank && iz === 1)) {
      // Continue the lift landing towards the court. The paving belongs
      // to this ceiling only, never to either door across the joint.
      const lift = !bank && iz === 1
      const px = x + (lift ? -side * 1.21 : plan & 8 ? 0.64 : -0.64)
      const north = cuts & 4 ? 2.31 : 3
      const south = cuts & 8 ? 2.31 : 3
      const mid = z + (south - north) / 2
      out.box(px, y + 0.046, mid, 1.39, 0.1, north + south, lift ? 0xc7a879 : 0xbbaa90)
      out.box(px + side * 0.76, y + 0.03, mid, 0.16, 0.07, north + south, grille, metal)
    }
  } else if (terrace && !outer && iz === lastZ && (bank <= 0 || hotel || (plan & 8))) {
    const bed = z + (spec.floors >= 8 ? 0.21 : 0.87)
    const lush = spec.district === 'lido' || renewed
    grove(out, x, y, bed, side, plan >>> (ix * 4), true, lush)
    out.box(x - side * 0.49, y + 0.52, bed - 1.17, 3.85, 0.16, 0.75, 0x966647, Material.Wood)
  } else if (housing && terrace && ix === lastX && iz === lastZ - 1 && lastX >= 3 && iz > 0) {
    grove(out, x, y, z, -side, plan >>> 10, false, renewed)
    out.box(x - 1.15, y + 0.52, z + 0.46, 0.84, 0.16, 3.31, 0x865c40, Material.Wood)
  } else if (!outer && iz !== lastZ) {
    if (iz === row && bank === -1 && !high) intakeLeg(out, x, y, z, side)
    else if (housing && !terrace && iz === 0) monitor(out, x, y, z)
    else {
      // Keep a clear traverse across the service doors. The daylight
      // monitors sit beyond the drain rather than interrupting the walk.
      const door = iz > row ? -1 : 1
      const light = iz !== row && !spire && !!((ix + plan) & 1)
      if (light) skylight(out, x, y, z - door * 0.39)
      catwalk(out, x, y, z + door * 1.71, cuts, !light && door > 0 && !!iz)
    }
  } else if (
    spec.style === 'office' &&
    lastX >= 3 &&
    lastZ >= 3 &&
    ix === outlet(spec, plan) &&
    iz > 0 &&
    iz < lastZ
  ) {
    // Insulated return along one side of the service roof. Each length
    // sits on its own curb and the two ends turn down through the deck.
    const hand = ix ? -1 : 1
    const shift = iz === 1 ? 1 : iz === lastZ - 1 ? -1 : 0
    if (!pad && plan >>> 31) {
      twinReturn(out, x, y, z, hand, shift, plan)
      return
    }
    const px = x + hand * 0.68
    const length = shift ? 3.24 : 6
    const mid = z + shift * 1.38
    const tray = spec.district === 'sable' ? 0xae6539 : plan & 64 ? 0x375966 : 0x544e43
    // The tray runs on the inside cheek. Both lengths terminate at
    // the local support before folding back to the perimeter shaft.
    out.box(px, y + 0.88, mid, 1.12, 0.79, length, 0xc5cac4, metal)
    out.box(px + hand * 0.68, y + 1.14, mid, 0.32, 0.22, length, tray, metal)
    out.box(px + hand * 0.11, y + 0.68, z + (shift || 1) * 1.32, 1.49, 1.36, 0.19, 0x716c60, metal)
    if (shift) {
      out.rotatedBox(x + hand * 0.19, y + 0.88, z - shift * 0.27, 2.14, 0.81, 1.14,
        hand === shift ? clockwise : counter, 0x9caeac, metal)
      out.box(x - hand * 0.55, y + 0.86, z - shift * 1.04, 1.34, 1.72, 1.56, 0x737f7e, metal)
    } else out.box(px, y + 0.25, z - 1.32, 1.28, 0.5, 0.61, 0x736a5c)
  } else if (
    outer &&
    lastX >= 3 &&
    lastZ >= 2 &&
    ix === outlet(spec, plan) &&
    (housing || hotel) &&
    iz < lastZ
  ) {
    const end = housing && terrace && ix ? lastZ - 2 : lastZ - 1
    valley(out, x, y, z, ix ? -1 : 1, !iz, iz === end, renewed, cuts)
  } else if (terrace && outer && iz === lastZ && !!ix === !!(plan & 16)) {
    // Windbreak garden on the sunny end, inboard of the clipped quadrant.
    const hand = ix ? -1 : 1
    grove(out, x + hand * 0.37, y, z - 0.26, -1, plan >>> 16, false, spec.district === 'lido')
  } else if (outer && (iz === 0 || iz === lastZ) && !!ix !== !!(plan & 256)) {
    // A covered valley drain returns to an inboard sump. The older
    // gutter is iron; the strainer on the replacement is galvanized.
    const hand = ix ? -1 : 1
    const dir = iz ? -1 : 1
    const px = x - hand * 0.78
    const pz = z + dir * 0.41
    out.box(px, y + 0.053, pz, 0.39, 0.12, 3.82, renewed ? zinc : 0x765640, metal)
    out.box(px, y + 0.11, pz - dir * 1.47, 0.85, 0.24, 0.87, grille, metal)
  }
}

type RoofProfile = 'club' | 'spire' | 'court' | 'garden' | 'hall' | 'lantern'

function serviceCore(spec: BuildingSpec, plan: number): number {
  return Math.floor((spec.baysX - 1 + ((plan >>> 3) & 1)) / 2)
}

function serviceSide(spec: BuildingSpec, plan: number, core: number): number {
  const offset = spec.baysX - 1 - core * 2
  return offset ? Math.sign(offset) : plan & 512 ? -1 : 1
}

function backRow(spec: BuildingSpec, profile: RoofProfile): number {
  if (profile === 'club' || (profile === 'garden' && spec.baysX > 3) ||
    profile === 'lantern' || (profile === 'hall' && spec.baysZ <= 4)) return 1
  return spec.baysZ - 2
}

function backCore(spec: BuildingSpec, profile: RoofProfile): number {
  if (profile === 'club') return Math.floor(spec.baysX / 2)
  if (profile === 'garden') return spec.floors > 6 ? 0 : spec.baysX - 1
  if (profile === 'hall' || profile === 'lantern') return spec.baysZ <= 4 ? 0 : spec.baysX - 1
  return stairIndex(spec)
}

// Ask the same roof routing for its bill of material without drawing it.
// Only the lift and its adjacent bank(s) can carry a package. Keep the
// pool, stair and helipad precedence even when the first hit precedes draw.
export function visitPlant(
  spec: BuildingSpec,
  profile: RoofProfile,
  plan: number,
  visit: (ix: number, iz: number, unit: RoofPlant) => void,
): void {
  const club = profile === 'club'
  const civic = spec.style && !club
  const row = civic ? serviceRow(spec, plan) : backRow(spec, profile)
  if (row < 0 || row >= spec.baysZ) return
  const core = civic ? serviceCore(spec, plan) : backCore(spec, profile)
  const side = civic ? serviceSide(spec, plan, core) : core === spec.baysX - 1 ? -1 : 1
  for (let bank = club ? -1 : civic ? 0 : 1; bank <= 1; bank++) {
    if (club && !bank) continue
    const ix = core + side * bank
    if (ix < 0 || ix >= spec.baysX) continue
    const stair = row === spec.baysZ - 1 && ix === stairIndex(spec)
    const unit = roof(undefined, spec, ix, row, 0, 0, 0, profile, stair, false, plan, 0)
    if (unit) visit(ix, row, unit)
  }
}

export function roof(
  out: Batch | undefined,
  spec: BuildingSpec,
  ix: number,
  iz: number,
  x: number,
  y: number,
  z: number,
  profile: RoofProfile,
  crown: boolean,
  stripped: boolean,
  plan: number,
  cuts: number,
): RoofPlant | undefined {
  const lastX = spec.baysX - 1
  const lastZ = spec.baysZ - 1
  const outer = ix === 0 || ix === lastX
  const end = iz === 0 || iz === lastZ
  const club = profile === 'club'
  const spire = profile === 'spire'
  const hall = profile === 'hall'
  const garden = profile === 'garden'
  const short = lastZ <= 3
  const fit = poolFit(spec, ix, iz)
  if (fit) {
    if (!out) return
    const bath = club
      ? 'club'
      : spec.baysX === 2
        ? 'plunge'
        : spec.baysX === 3
          ? 'lap'
          : spec.floors >= 14
            ? 'horizon'
            : 'garden'
    if (fit === 'pool') {
      const cap = iz === lastZ - 1 ? 1 : poolFit(spec, ix, iz - 1) === 'pool' ? 0 : -1
      const side =
        poolFit(spec, ix + 1, iz) === 'pool' ? -1 : poolFit(spec, ix - 1, iz) === 'pool' ? 1 : 0
      pool(out, x, y, z, cap, side, stripped, bath)
    } else {
      out.box(x, y + 0.02, z, 5.03, 0.046, 6, bath === 'lap' ? 0x988068 : 0xba9166, Material.Wood)
      const shaded = bath === 'horizon' || bath === 'club' || (iz & 1) === 1
      terrace(out, x, y + 0.04, z, stripped, bath, shaded)
    }
    return
  }
  if (
    spec.style === 'hotel' &&
    ix === 1 &&
    spec.baysX !== 3 &&
    poolFit(spec, ix, iz + 1) === 'pool'
  ) {
    if (out) filterYard(out, x, y, z)
    return
  }
  if (spec.style === 'hotel' && spec.baysX === 2 && poolFit(spec, 1, 1) === 'pool') {
    if (!out) return
    if (iz === lastZ && !ix) stairHouse(out, spec, x, y, z, plan, z - (cuts & 4 ? 2.31 : 3))
    else catwalk(out, x, y, z, cuts)
    return
  }
  // Fold the shaded arcade around the *inland* side of the swimming
  // court. Keep the low side open to the marina and the stair door clear.
  if (spec.style === 'hotel' && poolFit(spec, ix - 1, iz) === 'pool') {
    if (!out) return
    if (iz === lastZ - 1) cabana(out, x, y, z, spec.floors >= 14 ? 0x597d86 : 0xbb6947)
    else if (spec.baysX === 3 && iz === 1) gardenShade(out, x, y, z, 1, plan)
    else pergola(out, x, y, z)
    return
  }
  if (spec.style && !club)
    return civicRoof(out, spec, ix, iz, x, y, z, crown, plan, cuts, stripped)
  if (club && crown) {
    if (!out) return
    out.box(x, y + 1.85, z - 0.99, 4.44, 3.7, 3.51, 0xd1c9b6)
    out.shape(Shape.Cylinder, x, y + 2.44, z + 0.91, 3.91, 4.88, 4.03, 0xc2cbcf, metal)
    for (let i = 0; i < 3; i++)
      out.shape(Shape.Cylinder, x, y + 4.28 + i * 0.32, z + 0.91, 4, 0.094, 4.12, 0x848d8e, metal)
    out.shape(Shape.Cylinder, x, y + 4.9, z + 0.91, 3.96, 0.12, 4.08, 0x919c9c, metal)
    out.shape(Shape.Cylinder, x - 0.67, y + 6.31, z + 0.34, 0.15, 2.98, 0.15, zinc, metal)
    out.box(x - 0.67, y + 6.98, z + 0.34, 1.61, 0.092, 0.11, zinc, metal)
    exhaust(out, x - 1.58, y + 3.7, z - 1.9)
    if (spec.style)
      out.shape(
        Shape.Ellipsoid,
        x - 0.67,
        y + 7.89,
        z + 0.34,
        0.41,
        0.39,
        0.41,
        0xff2913,
        Material.Paint,
        undefined,
        5.5,
      )
    return
  }

  // Service strips occupy a back or side aisle, leaving the opposite half
  // for roof lights and occupied terraces. Only the club needs two chillers.
  const core = backCore(spec, profile)
  const row = backRow(spec, profile)
  const bank = ix - core
  const extract = hall || profile === 'lantern'
  const court = profile === 'court'
  if (!bank && (iz === row || (club && iz === row + 1))) {
    if (!out) return
    const h = spire ? 5.51 : club && iz !== row ? 4.43 : spec.floors > 6 ? 3.58 : 2.79
    plantRoom(out, x, y, z, h)
    if (iz === row) {
      for (let side = -1; side <= 1; side += 2) {
        if (!club && side !== (core === lastX ? -1 : 1)) continue
        out.box(x + side * 2.78, y + 1.46, z, 0.44, 0.78, 1.27, zinc, metal)
        if (!extract && !court)
          out.box(x + side * 2.78, y + 0.54, z + 2.25, 0.44, 0.37, 0.84, 0x858889, metal)
      }
    }
    return
  }
  if (iz === row && (club ? Math.abs(bank) === 1 : bank === (core === lastX ? -1 : 1))) {
    // A service channel beside the skid drains toward the rear.
    if (out) {
      out.box(x - bank * 2.44, y + 0.056, z - 0.48, 0.27, 0.12, 4.37, 0x86583f, metal)
      out.box(x - bank * 2.44, y + 0.13, z - 2.39, 0.61, 0.27, 0.61, grille, metal)
    }
    if (extract || court) {
      if (!out) return
      if (extract) extraction(out, x, y, z, bank)
      else boilers(out, x, y, z, bank)
      return
    }
    const unit = condenser(out, x, y, z, spec.floors <= 8, stripped)
    if (out) {
      manifold(out, x, y, z, bank)
      if (club && bank === 1) plantScreen(out, x, y, z)
      if (spire) {
        // The stepped mechanical screen to the north picks up the return.
        out.box(x, y + 1.24, z - 2.29, 1.74, 0.96, 1.42, zinc, metal)
        out.box(x, y + 0.39, z - 2.46, 1.47, 0.78, 0.19, grille, metal)
      }
    }
    return unit
  }

  if (!out) return
  if (club && ix === lastX && iz === row) {
    // A sheltered end to the guest deck, opposite the intake screen.
    out.box(x - 0.34, y + 0.05, z, 4.93, 0.1, 5.83, 0xb58a62, Material.Wood)
    out.box(x - 2, y + 0.48, z, 0.93, 0.78, 4.85, 0xb9734d)
    roofHedge(out, x - 2, y + 0.87, z, 1.12, 4.81, 0x637a42)
    out.box(x - 1.24, y + 0.53, z, 0.66, 0.15, 3.98, ivory, Material.Wood)
    for (let i = -1; i <= 1; i += 2)
      out.box(x - 1.24, y + 0.28, z + i * 1.51, 0.49, 0.39, 0.24, 0x75513a, Material.Wood)
    return
  }

  if (spire && crown) {
    // The bronze stair blades carry through the stepped lift overrun.
    out.box(x, y + 2.73, z, 5.22, 5.46, 5.48, 0x566977, metal)
    out.box(x, y + 6.09, z - 0.32, 3.68, 1.32, 4.73, 0x8e9da1, metal)
    out.box(x, y + 6.82, z - 0.32, 3.88, 0.22, 4.94, ivory)
    for (let i = -1; i <= 1; i += 2)
      out.box(x + i * 1.84, y + 3.07, z + 2.72, 0.42, 6.14, 0.48, 0xb58656, metal)
    out.box(x, y + 4.41, z + 2.75, 3.29, 1.41, 0.13, grille, metal)
    return
  }
  if (spire && iz === 1 && !outer) {
    const h = 2.31 + (lastX - ix) * 0.83
    out.box(x, y + h / 2, z, 5.96, h, 5.2, 0x667885, metal)
    out.box(x, y + h, z, 6, 0.23, 5.58, ivory)
    for (let i = -1; i <= 1; i += 2)
      out.box(x, y + h - 0.71, z + i * 2.59, 5.62, 0.74, 0.09, grille, metal)
    if (bank === 1 && row === 2) out.box(x, y + 1.24, z + 2.79, 1.74, 0.96, 0.42, zinc, metal)
    return
  }
  if (hall && (short ? iz === 2 : iz === 1 && ix !== 0)) {
    monitor(out, x, y, z)
    return
  }
  if (profile === 'lantern' && !outer && iz > row && !end) {
    out.shape(Shape.Cylinder, x, y + 0.55, z, 5.18, 1.1, 4.72, ivory)
    out.shape(Shape.Cylinder, x, y + 1.12, z, 5.33, 0.23, 4.89, 0x436862, metal)
    out.shape(Shape.Ellipsoid, x, y + 1.13, z, 4.91, 3.52, 4.42, 0x5a9598, Material.Glass)
    return
  }
  if (garden && !outer && iz === (row === 1 ? lastZ - 1 : 1)) {
    if (ix !== 1) terrace(out, x, y, z)
    else if (spec.floors > 6) cabana(out, x, y, z)
    else pergola(out, x, y, z)
  } else if (court && iz === 1 && !outer) {
    // A planted promenade rather than another row of pergolas.
    catwalk(out, x, y, z - 1.19, cuts)
    out.box(x, y + 0.32, z + 0.78, 5.69, 0.64, 1.92, 0xad7756)
    roofHedge(out, x, y + 0.64, z + 0.78, 5.67, 1.92, 0x657b46)
    out.box(x, y + 0.52, z + 2.04, 5.29, 0.14, 0.62, 0xc9ac81, Material.Wood)
  } else if (iz === 0 && !outer) {
    catwalk(out, x, y, z + 1.62, cuts)
    if (club && ix !== core) exhaust(out, x, y, z - 0.72)
    else if (!hall && !court) skylight(out, x, y, z - 0.62)
  } else if (!end && ix === (core === 0 ? lastX : 0)) {
    const side = ix === 0 ? 1 : -1
    out.box(x + side * 1.72, y + 0.039, z, 1.04, 0.08, 6, 0x857f74, Material.Roof)
    if (iz === row || (iz === 1 && !hall)) {
      exhaust(out, x - side * 0.73, y, z - 1.12)
      exhaust(out, x - side * 0.73, y, z + 0.25)
    }
  } else if (!outer && !end && !hall && !spire) {
    skylight(out, x, y, z)
  } else if (!outer || !end) {
    out.box(x - 2.12, y + 0.06, z, 0.25, 0.13, 5.13, 0x776f61, metal)
  }
}
