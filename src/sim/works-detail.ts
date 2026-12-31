import { alignY, quat, rotate, set, v3, yawQuat } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { Batch } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec } from '../core/world'
import { faceBox, faceSign, faces, roller, split } from './hotel-detail'
import type { Face } from './hotel-detail'
import { CRACK, DECK, GLASS, STRIPPED } from './support'

const metal = Material.Metal,
  paint = Material.Paint,
  soot = 0x373d3e,
  zinc = 0xaab1ac,
  rust = 0x945235,
  vermilion = 0xcd4729,
  porcelain = 0xe1daca
const sheet = [0x839294, 0xbcb9aa, 0x718487, 0x9eaba7, 0xa69279, 0xbcb4a4]
const roofs = [0x8b9695, 0xa69b8b, 0xa3a7a1, 0x7d909a]
const turns = faces.map((f) => yawQuat(Math.atan2(-f.nx, f.nz)))
const start = v3(),
  end = v3(),
  flange = v3(),
  section = quat()
const ceiling = STOREY - DECK

// Local (u, height, outward) coordinates, the same handedness as faceBox.
export function strut(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u0: number,
  h0: number,
  r0: number,
  u1: number,
  h1: number,
  r1: number,
  width: number,
  color: number,
  tube = false,
): void {
  set(start, x + f.nz * u0 + f.nx * r0, y + h0, z - f.nx * u0 + f.nz * r0)
  set(end, x + f.nz * u1 + f.nx * r1, y + h1, z - f.nx * u1 + f.nz * r1)
  if (tube || (width < 0.2 && Math.abs(u1 - u0) < BAY / 2)) {
    out.beamBetween(start, end, width, color, metal, Shape.Box)
    return
  }

  // Roll the web in the plane of the truss, not across it. The same
  // section follows a torn knee's new axis, still inside the old stock.
  const dx = end.x - start.x,
    dy = end.y - start.y,
    dz = end.z - start.z
  const span = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (span < 1e-6) return
  const q = alignY(dx, dy, dz, section)
  const acrossX = Math.abs(dx) >= Math.abs(dz)
  const t = width * 0.14
  const r = (width - t) / 2
  rotate(q, set(flange, acrossX ? r : 0, 0, acrossX ? 0 : r), flange)
  const cx = start.x + dx / 2,
    cy = start.y + dy / 2,
    cz = start.z + dz / 2
  // Light diagonal tees have one return. Heavy bridge chords and
  // severed struts keep both flanges and a recessed oxide-coloured web.
  const tee = width < 0.2
  const web = width - (tee ? t : 2 * t)
  const shift = tee ? t / (width - t) : 0
  out.rotatedBox(
    cx - shift * flange.x,
    cy - shift * flange.y,
    cz - shift * flange.z,
    acrossX ? web : t,
    span,
    acrossX ? t : web,
    q,
    color - ((color >>> 2) & 0x3f3f3f),
    metal,
  )
  for (let side = tee ? 1 : -1; side <= 1; side += 2)
    out.rotatedBox(
      cx + side * flange.x,
      cy + side * flange.y,
      cz + side * flange.z,
      acrossX ? t : width,
      span,
      acrossX ? width : t,
      q,
      color,
      metal,
    )
}

export function lamp(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  r: number,
): void {
  out.box(
    x + f.nz * u + f.nx * r,
    y,
    z - f.nx * u + f.nz * r,
    f.nx ? 0.18 : 0.83,
    0.19,
    f.nx ? 0.83 : 0.18,
    0xffcc85,
    paint,
    3.8,
  )
}

// The rubber bellows of the truck dock project past the shutter, not into
// the adjacent bay. The armoured version has a recessed split blast door.
function dock(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  bunker: boolean,
  seed: number,
  signed: boolean,
): void {
  faceBox(out, f, x, y + ceiling / 2, z, 0, 2.68, BAY, ceiling, 0.22, bunker ? porcelain : 0x928c7c)
  const enamel = seed & 8 ? 0x677476 : seed & 16 ? 0x536971 : 0x908776
  if (bunker || seed & 1)
    faceBox(out, f, x, y + 1.4, z, 0, 2.82, 4.58, 2.8, 0.21, bunker ? 0x525958 : enamel, metal)
  else roller(out, f, x, y + 2.8, z, 0, 2.856, 4.58, 2.74, enamel)
  for (let s = -1; s <= 1; s += 2) {
    faceBox(out, f, x, y + 1.41, z, s * 2.32, 2.89, 0.35, 2.82, 0.45, soot, Material.Rubber)
    faceBox(
      out,
      f,
      x,
      y + 0.85,
      z,
      s * 2.32,
      3.12,
      0.29,
      0.48,
      0.04,
      bunker ? vermilion : 0xe4b34b,
      paint,
    )
  }
  if (bunker) {
    faceBox(out, f, x, y + 1.41, z, 0, 2.96, 0.16, 2.82, 0.15, soot, metal)
    faceBox(out, f, x, y + 1.72, z, 0, 2.95, 4.3, 0.32, 0.05, vermilion, paint)
  } else if (seed & 1) {
    // Steel wicket within the folding leaf. The kick guard ends at the
    // jamb, with a waist-high crash bar on the smaller door.
    const side = seed & 2 ? 1 : -1
    faceBox(out, f, x, 1.12, z, side * 1.33, 2.96, 1.25, 2.24, 0.12, soot, metal)
    faceBox(out, f, x, 1.02, z, side * 1.33, 3.04, 1.04, 0.1, 0.14, 0xe4b34b, paint)
    faceBox(out, f, x, 0.39, z, -side * 0.76, 2.94, 2.84, 0.29, 0.09, zinc, metal)
  } else {
    faceBox(out, f, x, 0.21, z, 0, 2.96, 4.34, 0.28, 0.12, soot, Material.Rubber)
    faceBox(out, f, x, 1.72, z, 0, 2.94, 4.34, 0.09, 0.08, zinc, metal)
  }
  faceBox(out, f, x, y + 2.91, z, 0, 2.89, 5.02, 0.32, 0.64, soot, metal)
  if (signed) faceSign(out, f, x, 2.86, z, -0.58, 3.21, 2.68, 0.49, 'industrial', seed)
  lamp(out, f, x, y + 2.88, z, signed ? 1.68 : 0, 3.22)
}

// Insulated returns around a cold-room door. The gasket and raised track
// stay with the wall if the inspection glazing or strip curtain blows in.
function coldDock(out: Batch, f: Face, x: number, z: number, flags: number, seed: number): void {
  const open = !(seed & 3)
  const tint = seed & 4 ? 0x528586 : 0x417282
  faceBox(out, f, x, 1.45, z, 0, 2.31, 4.47, 2.9, 0.15, open ? 0x253d47 : tint, metal)
  for (let side = -1; side <= 1; side += 2) {
    faceBox(out, f, x, ceiling / 2, z, side * 2.59, 2.63, 0.82, ceiling, 0.59, porcelain)
    faceBox(out, f, x, 1.39, z, side * 2.19, 2.75, 0.28, 2.78, 0.79, soot, Material.Rubber)
    faceBox(out, f, x, 0.84, z, side * 2.19, 3.16, 0.23, 0.46, 0.05, 0xe9ae45, paint)
  }
  faceBox(out, f, x, 2.96, z, 0, 2.77, 4.69, 0.34, 0.84, soot, metal)
  if (open) {
    if (!(flags & (GLASS | STRIPPED)))
      for (let i = -2; i <= 2; i++)
        faceBox(out, f, x, 1.52, z, i * 0.81, 2.48, 0.77, 2.63, 0.06, 0x7aa6a5, Material.Glass)
  } else {
    faceBox(out, f, x, 1.45, z, 0, 2.41, 0.12, 2.88, 0.09, zinc, metal)
    if (!(flags & GLASS))
      faceBox(out, f, x, 1.72, z, -0.88, 2.42, 1.06, 0.48, 0.08, 0x244151, Material.Glass)
  }
  const ready = open ? 0x75efc8 : 0xff692e
  out.box(
    x + f.nz * 2.19 + f.nx * 3.18,
    2.27,
    z - f.nx * 2.19 + f.nz * 3.18,
    0.17,
    0.29,
    0.17,
    ready,
    paint,
    2.5,
  )
}

// Only the long, two-bay-wide transit stores use paired half trusses.
function transitStore(spec: BuildingSpec): boolean {
  return (
    spec.style === 'hall' &&
    Math.min(spec.baysX, spec.baysZ) === 2 &&
    Math.max(spec.baysX, spec.baysZ) >= 8
  )
}

export function enclosure(
  out: Batch,
  spec: BuildingSpec,
  f: Face,
  x: number,
  y: number,
  z: number,
  index: number,
  flags: number,
  seed: number,
): void {
  const bunker = spec.style === 'station'
  const length = f.nx ? spec.baysZ : spec.baysX
  const transit = transitStore(spec)
  if (!y && transit && length > 2) {
    // A shallow hung canopy above each loading seal. Stop at the bay
    // joint and short of the backed-in trailer's top corner castings.
    coldDock(out, f, x, z, flags, seed)
    const reach = seed & 1 ? 4.47 : 3.88
    // Level with the trailer deck. The leveller pivots on the threshold,
    // leaving the truck free to be torn away independently of the wall.
    if (seed & 1) {
      faceBox(out, f, x, 0.55, z, 0, 2.58, 4.37, 1.1, 0.44, 0x847f73)
      faceBox(out, f, x, 1.07, z, 0, 3.43, 2.34, 0.22, 2.18, 0x525958, metal)
      for (let side = -1; side <= 1; side += 2)
        strut(out, f, x, 0, z, side * 1.05, 0.23, 2.76, side * 1.05, 1, 4.29, 0.16, rust)
    }
    faceBox(
      out,
      f,
      x,
      ceiling + 0.09,
      z,
      0,
      (2.75 + reach) / 2,
      5.98,
      0.18,
      reach - 2.75,
      zinc,
      metal,
    )
    faceBox(out, f, x, ceiling, z, 0, reach, 5.98, 0.31, 0.16, rust, metal)
    if (index % 3 === spec.id % 3)
      faceSign(out, f, x, 3.04, z, 0, reach + 0.08, 3.09, 0.51, 'industrial', seed)
    for (let side = -1; side <= 1; side += 2)
      strut(
        out,
        f,
        x,
        y,
        z,
        side * 2.51,
        2.39,
        2.91,
        side * 2.51,
        ceiling,
        reach - 0.08,
        0.13,
        soot,
      )
    return
  }
  if (!y && (bunker ? index === Math.floor(length / 2) : (index + spec.id) % 3 !== 0)) {
    dock(out, f, x, y, z, bunker, seed, bunker || (index + spec.id) % 3 === 1)
    return
  }
  const worn = sheet[spec.id % sheet.length] + ((seed & 3) - 1) * 0x040404
  const sill = y ? 1.8 : ceiling
  const head = bunker ? 2.25 : 2.6
  const depth = bunker ? 0.44 : 0.24
  const color = bunker ? porcelain : transit && y ? 0xc1b8a5 : y ? worn : 0x978f80
  // A fastener row pulls through the sheet, not the whole sill. Replace
  // the last pan up to its raised seam; leave the dark liner in the gap.
  const peeled = y && !bunker && flags & CRACK ? BAY / 2 - 1.46 : 0
  faceBox(
    out,
    f,
    x,
    y + sill / 2,
    z,
    -peeled / 2,
    2.76,
    BAY - peeled,
    sill,
    depth,
    color,
    bunker || !y ? Material.Concrete : metal,
  )
  if (peeled) {
    const u = (BAY - peeled) / 2
    faceBox(out, f, x, y + sill / 2, z, u, 2.69, peeled, sill, 0.1, soot, metal)
    const bend = 0.82 + ((seed >>> 4) & 3) * 0.12
    const lip = 3.12 + (seed & 3) * 0.06
    // The released stock pivots about the last fixed girt; reserve the
    // final 60 mm for the return so it never reaches through the slit.
    const length = sill - bend - 0.06
    const free = y + bend + Math.sqrt(length * length - (lip - 2.84) ** 2)
    faceBox(out, f, x, y + bend / 2, z, u, 2.81, peeled, bend, 0.14, color, metal)
    set(start, x + f.nz * u + f.nx * 2.84, y + bend, z - f.nx * u + f.nz * 2.84)
    set(end, x + f.nz * u + f.nx * lip, free, z - f.nx * u + f.nz * lip)
    out.beamBetween(start, end, f.nx ? 0.05 : peeled, color, metal, Shape.Box, 0, f.nx ? peeled : 0.05)
    faceBox(out, f, x, free, z, u, lip, peeled, 0.057, 0.13, zinc, metal)
  }
  if (y) {
    if (!(flags & GLASS))
      faceBox(
        out,
        f,
        x,
        y + (head + sill) / 2,
        z,
        0,
        2.69,
        BAY,
        head - sill,
        0.15,
        0x30525a + (seed & 0x070707),
        Material.Glass,
      )
    faceBox(
      out,
      f,
      x,
      y + (head + ceiling) / 2,
      z,
      0,
      2.76,
      BAY,
      ceiling - head,
      depth,
      color,
      bunker ? Material.Concrete : metal,
    )
  }
  if (bunker) {
    // Battered lower course, inset observation slit and deep armoured brow.
    const turn = turns[31 - Math.clz32(f.bit)]
    out.shape(
      Shape.Wedge,
      x + f.nx * 3.07,
      y + 0.83,
      z + f.nz * 3.07,
      BAY,
      1.66,
      0.42,
      0xb4ac99,
      Material.Concrete,
      turn,
    )
    faceBox(out, f, x, y + 2.39, z, 0, 2.99, BAY, 0.25, 0.56, soot, metal)
    faceBox(out, f, x, y + 2.92, z, 0, 2.99, BAY, 0.29, 0.07, vermilion, paint)
    faceBox(out, f, x, y + ceiling / 2, z, -2.63, 2.86, 0.74, ceiling, 0.61, 0xc3bcae)
    if (index % 2) lamp(out, f, x, y + 2.39, z, 1.98, 3.29)
  } else {
    faceBox(out, f, x, y + ceiling / 2, z, -2.83, 2.82, 0.25, ceiling, 0.38, 0x454f4f, metal)
    if (transit && y === (spec.floors - 1) * STOREY) {
      // A continuous oxide eave with a pale drip edge ties the loading
      // doors into one shed. The ribbon glazing remains independently cut.
      faceBox(out, f, x, y + 2.89, z, 0, 2.91, BAY, 0.54, 0.18, rust, metal)
      faceBox(out, f, x, y + 3.25, z, 0, 3, BAY, 0.2, 0.38, porcelain, metal)
    } else faceBox(out, f, x, y + 0.17, z, 0, 2.89, BAY, 0.34, 0.18, 0x555450)
    if (!y) {
      // Pad-mounted breaker box and its riser, or a pair of weather
      // louvres. No cabinet projects into the ladder at the right jamb.
      if (seed & 2) {
        const u = seed & 4 ? 0.83 : -0.83
        faceBox(out, f, x, 2.44, z, u, 2.94, 0.14, 1.39, 0.17, zinc, metal)
        faceBox(out, f, x, 1.28, z, u, 3, 0.94, 1.12, 0.36, 0x566161, metal)
        faceBox(out, f, x, 1.48, z, u, 3.19, 0.54, 0.26, 0.06, 0xeabe54, paint)
        faceBox(out, f, x, 1.06, z, u + 0.23, 3.2, 0.1, 0.34, 0.11, vermilion, metal)
      } else {
        faceBox(out, f, x, 1.65, z, -0.56, 2.92, 3.26, 1.14, 0.16, soot, metal)
        for (let i = 0; i < 2; i++)
          faceBox(out, f, x, 1.64 + i * 0.51, z, -0.56, 3.07, 3.37, 0.13, 0.29, zinc, metal)
      }
      return
    }
    // Extract stacks serve the work floors above the loading doors.
    // Each length sockets into its own sheet, clear of the right-hand
    // ladder. A rain cap on the top length clears even a folded eave.
    const extract = !transit && (index + spec.id + f.bit) % 4 === 0
    if (extract) {
      const top = y === (spec.floors - 1) * STOREY
      const height = top ? STOREY + 2.21 : STOREY
      const jacket = spec.id & 1 ? zinc : 0x67787b
      faceBox(out, f, x, y + height / 2, z, -0.84, 3.37, 1.28, height, 1.09, jacket, metal)
      faceBox(out, f, x, y + 0.49, z, -0.84, 3.45, 1.47, 0.19, 1.17, rust, metal)
      if (top) {
        faceBox(out, f, x, y + height - 0.41, z, -0.84, 3.92, 1.14, 0.66, 0.09, soot, metal)
        faceBox(out, f, x, y + height, z, -0.84, 3.51, 1.65, 0.23, 1.63, zinc, metal)
      }
    } else {
      // The seam nearest the end post becomes a weather hood over
      // the high light. Pin its root directly into the insulated head.
      const hood = !transit && !index && length > 2
      if (hood) faceBox(out, f, x, y + head + 0.1, z, -0.39, 3.33, 4.23, 0.19, 1.13, zinc, metal)
      for (let i = hood ? 0 : -1; i <= 1; i += transit ? 2 : 1)
        faceBox(out, f, x, y + sill / 2, z, i * 1.46, 2.9, 0.068, sill, 0.085, zinc, metal)
    }
    if (seed & 8) {
      const length = 0.32 + ((seed >>> 4) & 7) * 0.14
      faceBox(
        out,
        f,
        x,
        y + sill - length / 2,
        z,
        1.36,
        2.885,
        0.13,
        length,
        0.035,
        rust,
        Material.Ruin,
      )
    }
  }
  if (bunker && flags & CRACK) split(out, f, x, y + 0.52, z, 0, 2.76 + depth / 2, 1.21)
}

// One uninterrupted 12 m gable, cut down the crown and at every bent.
// Each half has its own purlin, roof light, cap and under-slab knee.
function storeRoof(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  flags: number,
  seed: number,
): void {
  const side = Math.sign(x * f.nx + z * f.nz)
  const inner = -side * 2.48
  const rise = 1.45
  const face = f.nx ? (side < 0 ? 1 : 0) : side < 0 ? 2 : 3
  const color = ((seed & 24) === 8 ? 0x959e9e : 0xbcbbae) + ((seed & 3) - 1) * 0x030303
  out.shape(
    Shape.Wedge,
    x + f.nx * side * 0.52,
    y + rise / 2,
    z + f.nz * side * 0.52,
    BAY,
    rise,
    BAY - 1.04,
    color,
    Material.Roof,
    turns[face],
  )
  faceBox(out, f, x, y + rise / 2, z, 0, inner, BAY, rise, 1.04, color, metal)
  if (!(flags & GLASS))
    faceBox(out, f, x, y + rise + 0.45, z, 0, inner, BAY, 0.9, 0.97, 0x46666b, Material.Glass)
  faceBox(out, f, x, y + rise + 0.45, z, -2.88, inner, 0.23, 1, 1.07, soot, metal)
  faceBox(out, f, x, y + rise + 0.99, z, 0, -side * 2.34, BAY, 0.18, 1.32, rust, metal)
  if ((seed & 7) < 2) {
    // Level a condenser over the pitched roof on unequal bearer legs.
    // The duct returns into this half of the ridge, never across the joint.
    const base = y + rise + 0.05
    for (let i = 0; i < 2; i++) {
      const r = -1.01 + i * 2.39
      const h = 0.09 + (rise * (r + 1.96)) / 4.96
      faceBox(out, f, x, base - h / 2, z, 0, side * r, 4.29, h, 0.19, soot, metal)
    }
    faceBox(out, f, x, base + 0.58, z, 0, side * 0.18, 4.41, 1.21, 2.81, porcelain, metal)
    faceBox(out, f, x, base + 0.63, z, 0, side * 1.59, 3.96, 0.71, 0.07, soot, metal)
    faceBox(out, f, x, base + 0.31, z, 0, -side * 1.65, 1.69, 0.57, 0.98, zinc, metal)
    for (let i = -1; i <= 1; i += 2) {
      const px = x + f.nz * i * 1.04 + f.nx * side * 0.18
      const pz = z - f.nx * i * 1.04 + f.nz * side * 0.18
      out.shape(Shape.Cylinder, px, base + 1.25, pz, 1.72, 0.18, 1.72, soot, metal)
      out.shape(Shape.Cylinder, px, base + 1.37, pz, 0.47, 0.11, 0.47, zinc, metal)
    }
  } else {
    for (let i = -2; i <= 2; i += 2)
      strut(out, f, x, y, z, i, rise, -side * 1.96, i, 0, side * 3, 0.077, zinc)
  }
  strut(out, f, x, y, z, 0, -DECK, side * 2.84, 0, -1.46, 0, 0.2, rust)
  faceBox(out, f, x, y - 1.46, z, 0, 0, 0.19, 0.19, BAY, soot, metal)
}

// A succession of folded zinc vaults with a continuous lantern down each
// ridge. Every saw cut ends at a purlin; a lost end bay cannot strand a roof.
export function hallRoof(
  out: Batch,
  spec: BuildingSpec,
  x: number,
  y: number,
  z: number,
  flags: number,
  seed: number,
): void {
  const alongX = spec.baysX >= spec.baysZ
  const f = faces[alongX ? 3 : 0]
  if (transitStore(spec)) return storeRoof(out, f, x, y, z, flags, seed)
  const color = roofs[spec.id & 3] + ((seed & 3) - 1) * 0x040404
  // High machine shops use a steep north-light roof, low stores a
  // shallow folded vault. Ridge lines stay continuous along an aisle.
  const centre = Math.abs(alongX ? z : x) < BAY
  const saw = spec.floors >= 4 && Math.min(spec.baysX, spec.baysZ) >= 3
  const rise = saw ? (centre ? 2.33 : 1.84) : 0.74 + (spec.id % 3) * 0.19 + (centre ? 0.61 : 0)
  const ridge = saw ? 0.42 : spec.id % 2 ? 0.84 : 0.48
  const shade = alongX ? -1 : 1
  const offset = saw ? shade * 1.88 : centre ? shade * 0.56 : 0
  faceBox(out, f, x, y + rise / 2, z, 0, offset, BAY, rise, ridge * 2, color, metal)
  for (let i = 0; i < 2; i++) {
    const sign = 2 * i - 1
    const span = 3 - ridge - sign * offset
    const r = (3 - span / 2) * sign
    const light = saw && sign === shade
    // Zinc sheets replaced together from ridge to valley, rather than
    // sprinkling small rust marks over every single panel.
    const replaced = sign !== shade && ((seed >>> 4) & 7) === 0
    if (!light || !(flags & GLASS))
      out.shape(
        Shape.Wedge,
        x + f.nx * r,
        y + rise / 2,
        z + f.nz * r,
        BAY,
        rise,
        span,
        light ? 0x42646b : replaced ? 0xb9bfba : sign === shade ? color - 0x090600 : color,
        light ? Material.Glass : Material.Roof,
        turns[alongX ? 2 + i : 1 - i],
      )
    if (light) {
      strut(out, f, x, y, z, -2.86, rise, sign * (3 - span), -2.86, 0, sign * 3, 0.17, soot)
    } else if (centre && sign === shade && !(flags & GLASS) && (seed & 3) !== 0) {
      // Paired wired lights flash into this pitch only. The widths
      // follow the purlin; the slim dimension is normal to the roof.
      const a = offset + sign * (ridge + span * 0.14)
      const b = offset + sign * (ridge + span * 0.69)
      for (let j = -1; j <= 1; j += 2) {
        const px = x + f.nz * j * 0.83
        const pz = z - f.nx * j * 0.83
        set(start, px + f.nx * a, y + rise * 0.86 + 0.026, pz + f.nz * a)
        set(end, px + f.nx * b, y + rise * 0.31 + 0.026, pz + f.nz * b)
        out.beamBetween(
          start,
          end,
          alongX ? 1.49 : 0.093,
          0x567d86,
          Material.Glass,
          Shape.Box,
          0,
          alongX ? 0.093 : 1.49,
        )
      }
    }
    // The closing truss is visible from below through broken cladding.
    strut(out, f, x, y, z, -0.78, -DECK, 2.37 * sign, -0.78, -1.21, 0, 0.14, rust)
  }
  faceBox(out, f, x, y - 1.19, z, -0.78, 0, 0.18, 0.16, 5.86, soot, metal)
  if (saw) {
    faceBox(out, f, x, y + rise + 0.06, z, 0, offset, BAY, 0.15, 1.02, zinc, metal)
  } else if (spec.id % 2) {
    if (!(flags & GLASS))
      faceBox(out, f, x, y + rise + 0.24, z, 0, offset, BAY, 0.48, 1.38, 0x527074, Material.Glass)
    faceBox(out, f, x, y + rise + 0.24, z, -2.85, offset, 0.27, 0.5, 1.46, soot, metal)
    faceBox(out, f, x, y + rise + 0.52, z, 0, offset, BAY, 0.14, 1.76, zinc, metal)
  } else {
    faceBox(out, f, x, y + rise + 0.06, z, 0, offset, BAY, 0.14, 1.09, zinc, metal)
    if (!(seed & 3)) {
      const px = x + f.nx * offset
      const pz = z + f.nz * offset
      out.shape(Shape.Cylinder, px, y + rise + 0.36, pz, 0.77, 0.63, 0.77, soot, metal)
      out.shape(Shape.Cone, px, y + rise + 0.81, pz, 1.29, 0.41, 1.29, zinc, metal)
    }
  }
}

// Build a raised thrust collar around an exactly level 12 m clear pad. Split
// each of the four sides at the actual tile lines, including odd-width plans.
export function stationRoof(
  out: Batch,
  x: number,
  y: number,
  z: number,
  exterior: number,
  torn: number,
): void {
  for (let i = 0; i < faces.length; i++) {
    const f = faces[i]
    const r = f.nx * x + f.nz * z,
      u = f.nz * x - f.nx * z
    if (r + 3 <= 6) continue
    const lo = Math.max(-3, -6.8 - u),
      hi = Math.min(3, 6.8 - u)
    if (r - 3 <= 6 && hi > lo) {
      const mid = (lo + hi) / 2
      faceBox(out, f, x, y + 0.21, z, mid, 6.47 - r, hi - lo, 0.42, 0.84, soot, metal)
      faceBox(out, f, x, y + 0.46, z, mid, 6.41 - r, hi - lo, 0.1, 0.44, vermilion, paint)
    }
    if (!(exterior & f.bit) || torn & f.bit) continue
    faceBox(out, f, x, y + 0.48, z, 0, 2.61, BAY, 0.96, 0.58, 0xc7beab)
    faceBox(out, f, x, y + 0.99, z, 0, 2.61, BAY, 0.11, 0.67, zinc, metal)
    if (Math.abs(u) <= 3) {
      faceBox(out, f, x, y + 0.76, z, 0, 1.61, 3.54, 1.52, 1.14, 0x86887f, metal)
      faceBox(out, f, x, y + 1.53, z, 0, 1.61, 3.13, 0.07, 0.84, soot, metal)
      faceBox(out, f, x, y + 1.58, z, 0, 1.61, 0.14, 0.05, 0.86, zinc, metal)
    }
  }
  if (exterior & 3 && exterior & 12) {
    // Survey masts are bolted to the shield, not to the antenna assembly.
    const px = x + Math.sign(x) * 1.68,
      pz = z + Math.sign(z) * 1.68
    if (Math.max(Math.abs(px), Math.abs(pz)) <= 6.5) return
    out.box(px, y + 0.52, pz, 1.03, 1.04, 1.03, 0x88877f, metal)
    out.shape(Shape.Cylinder, px, y + 2.5, pz, 0.15, 3.2, 0.15, soot, metal)
    out.box(px, y + 4.13, pz, 0.23, 0.26, 0.23, 0xff4920, paint, 4.2)
  }
}

// Cable trays hang from this ceiling. The pallet and motor live on TOP of
// the same slab, not on the missing floor at the bottom of the room.
export function workFloor(
  out: Batch,
  x: number,
  y: number,
  z: number,
  top: boolean,
  seed: number,
  flags: number,
  torn = 0,
): void {
  const side = seed & 1 ? 1 : -1
  const px = x + 1.26 * side
  const height = y - DECK
  if (seed & 16) {
    // Ceiling evaporator, intake grille and insulated line. Leave clear
    // space below this side, opposite the aisle of pallet racking.
    out.box(px, height - 0.34, z, 1.13, 0.69, 2.46, 0xb9cecd, metal)
    out.box(px - 0.56 * side, height - 0.34, z, 0.08, 0.46, 2.22, 0x344e58, metal)
    if (torn & 8) {
      // The feed enters the +Z end of the evaporator. A cut on any
      // other side leaves its jacket and return line seated as before.
      set(start, px, height - 0.15, z + 1.19)
      set(end, px, height - 0.66, z + 1.98)
      out.beamBetween(start, end, 0.29, porcelain, metal, Shape.Box)
      set(start, px + side * 0.08, height - 1.21, z + 2.07)
      out.beamBetween(end, start, 0.085, 0xb46a41, metal, Shape.Box)
    } else out.box(px, height - 0.15, z + 1.81, 0.29, 0.31, 1.24, porcelain, metal)
  } else if (torn) {
    // The tray pulls out at the end nearest the cut. Stop the intact
    // channel inside even a double bite. The tail pivots at the shoe;
    // the heavy cable bends again where it leaves the channel.
    const dir = torn & 8 ? 1 : torn & 4 ? -1 : seed & 32 ? 1 : -1
    const sin = 0.26 + ((seed >>> 6) & 7) * 0.047
    const pivot = z + dir * 0.68
    out.box(px, height - 0.12, z - dir * 0.64, 0.53, 0.25, 2.64, 0x746f66, metal)
    out.box(px, height - 0.14, pivot, 0.68, 0.31, 0.12, zinc, metal)
    set(start, px, height - 0.15, pivot)
    set(end, px, start.y - 1.48 * sin, pivot + dir * 1.48 * Math.sqrt(1 - sin * sin))
    out.beamBetween(start, end, 0.5, 0x8e8980, metal, Shape.Box, 0, 0.12)
    set(start, px + side * 0.13, end.y - 0.28, end.z + dir * 0.27)
    out.beamBetween(end, start, 0.081, 0x8c4d30, metal, Shape.Box)
    set(end, start.x, start.y - 0.38 - ((seed >>> 9) & 7) * 0.08, start.z - dir * 0.09)
    out.beamBetween(start, end, 0.065, soot, Material.Rubber, Shape.Box)
  } else {
    out.box(px, height - 0.14, z, 0.53, 0.29, 4.32, 0x746f66, metal)
    out.box(px, height - 0.32, z + 0.62, 0.32, 0.09, 1.44, 0xc6c2af, paint)
    set(start, px, height - 0.17, z - 1.91)
    set(end, px + 0.25, height - 1.37, z - 1.48)
    out.beamBetween(start, end, 0.087, 0x64392b, metal)
  }
  if (top) return
  const bx = x - 1.22 * side
  if ((seed & 6) === 4) {
    // Freestanding racks bolt to this deck. Keep below the next soffit
    // equipment and lose the wrapped loads, not the frame, when stripped.
    for (let i = -1; i <= 1; i += 2)
      out.box(bx, y + 0.97, z + i * 1.71, 1.21, 1.94, 0.13, 0x376270, metal)
    for (let i = 0; i < 2; i++) {
      const base = y + 0.14 + i * 0.98
      out.box(bx, base, z, 1.34, 0.17, 3.54, 0xcd7845, metal)
      if (!(flags & STRIPPED) && (!i || seed & 8))
        out.box(
          bx,
          base + 0.45,
          z + (i ? 0.48 : -0.31),
          1.22,
          0.74,
          i ? 1.81 : 2.54,
          i ? 0x78a2a5 : 0xd4d9c9,
          paint,
        )
    }
  } else if (seed & 2) {
    out.box(bx, y + 0.14, z, 1.28, 0.28, 2.73, soot, metal)
    set(start, bx, y + 0.77, z - 1.14)
    set(end, bx, y + 0.77, z + 0.87)
    out.beamBetween(start, end, 1.05, seed & 8 ? 0x427175 : rust, metal)
    out.box(bx, y + 1.32, z - 0.54, 0.63, 0.45, 0.52, zinc, metal)
    out.box(bx, y + 0.75, z + 1.04, 0.81, 1.01, 0.46, 0x8a867a, metal)
  } else {
    out.box(bx, y + 0.11, z, 1.28, 0.22, 2.3, 0x826347, Material.Wood)
    if (flags & STRIPPED) return
    out.box(bx, y + 0.75, z - 0.39, 1.18, 1.06, 1.25, 0xbc9361, Material.Wood)
    out.box(bx, y + 0.76, z - 0.48, 1.21, 1.09, 0.11, soot, metal)
    out.shape(Shape.Cylinder, bx, y + 0.68, z + 0.66, 0.74, 0.92, 0.74, 0x995637, paint)
  }
}
