import { yawQuat } from '../core/math'
import { contactFinish, FEED_SIDE, FEED_STEP, Material, Shape } from '../core/scene'
import type { Batch } from '../core/scene'
import { STOREY, type BuildingSpec, type District } from '../core/world'
import { faceBox, faceSign, faces, isMarlin, roller, suiteDoor } from './hotel-detail'
import type { Face } from './hotel-detail'
import { COLUMN, DECK, GLASS, INTERIOR } from './support'

const metal = Material.Metal
const bronze = 0xbc9359
const ivory = 0xf0e3c5
const frame = 0x31393a
const wood = Material.Wood

const height = STOREY - DECK
const turns = faces.map(f => yawQuat(Math.atan2(-f.nx, f.nz)))
const linear = Float32Array.from({ length: 256 }, (_, i) =>
  255 * (i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4))

export enum Fit { Hidden, Live, Dark, Stripped }

// Removable centre of each 3 x 2.8 m ceiling. Leave the narrow perimeter
// closures with the partitions and the 0.94 m post chase with the head.
export const LINING = { u: 1.63, width: 2.32, depth: 2.74, gauge: 0.1, back: -1.24, runner: 0.84 }

// The shader and the joiner read the same four-light sheet. Carry the
// coating in RGB and the original service cell in the wood finish, not
// the bedside table's location (it may be across a distribution seam).
// 13 cell bits, circuit, hand, two plan bits, three chart bits, side. As for
// fasciae, moving to the next quarter switches off only the electric map.
const unit = 1 / 16777216
const enum Chart { Rear, Case, Pillow, Screen, Drape, Shade, Ceiling, Pendant }

export function furnished(
  out: Batch, spec: BuildingSpec, f: Face, x: number, y: number, z: number,
  seed: number, stock: number, floor: Fit, left: number, right: number,
  looseCeiling = 0,
): void {
  const tint = stock & 0xffffff
  const red = Math.round(linear[tint >>> 16])
  const green = Math.round(linear[(tint >>> 8) & 255])
  const blue = Math.round(linear[tint & 255])
  const commercial = linear[tint & 255] > 1.54 * linear[(tint >>> 8) & 255]
  const row = ((green * 91 + blue * 195) & 255) / 256
  const level = 0.618034 * Math.floor((spec.baseY + y + height / 2) / STOREY) + row
  const phase = level - Math.floor(level)
  const c = Math.cos(spec.yaw), s = Math.sin(spec.yaw)
  const px = x + f.nx * 1.66, pz = z + f.nz * 1.66
  const wx = spec.x + c * px - s * pz, wz = spec.z + s * px + c * pz
  const col = Math.floor(wx / FEED_STEP) + FEED_SIDE / 2
  const line = Math.floor(wz / FEED_STEP) + FEED_SIDE / 2
  const cell = col < 0 || line < 0 || col >= FEED_SIDE || line >= FEED_SIDE ? 0 : 1 + col + FEED_SIDE * line
  const disconnected = !!(stock & 0x1000000)
  const dark = disconnected || floor >= Fit.Dark || looseCeiling
  const turn = turns[31 - Math.clz32(f.bit)]
  // Shade controls are registered to the outer face; the circuit above
  // is supplied at the centre of the section.
  let station = 0
  if (!floor && !looseCeiling) {
    const face = isMarlin(spec) ? 0.06 : spec.style ? 0.065 : 0.07
    station = phase + (wx + face * (c * f.nx - s * f.nz)) * 0.068 -
      (wz + face * (s * f.nx + c * f.nz)) * 0.083
  }
  for (let side = -1; side <= 1; side += 2) {
    if (looseCeiling && side !== looseCeiling) continue
    const suite = (0.347 * row + 0.781 * (side + 1) + red * 0.229 + blue * 0.613) % 1
    const plan = (suite * 13.73 + row) % 1
    const kind = commercial || plan >= 0.72 ? 3 : plan < 0.36 ? 0 : 1
    const hand = suite > 0.5 ? 1 : -1
    const circuit = (side > 0) !== (phase >= 0.5)
    const tag = cell | (+circuit << 13) | (+(hand < 0) << 14) | (kind << 15) | (+(side > 0) << 20)
    const finish = (dark ? -0.75 : -0.5) - tag * unit
    if (looseCeiling) {
      // Extract in the panel's own axes. Disconnect the light but keep
      // this tenant's finish, plan, service address and handedness.
      const { width, depth, gauge } = LINING
      out.box(0, -0.016, 0, width, gauge - 0.032, depth, tint, wood, finish - Chart.Ceiling / 128)
      for (let j = -1; j <= 1; j += 2)
        out.box(j * LINING.runner, 0.034, 0, 0.064, 0.032, depth, 0x666866, metal)
      return
    }
    const u = side * 1.5
    const cx = x + f.nz * u, cz = z - f.nx * u
    if (floor) {
      // The column splits the run. Keep each side's own bearing, never
      // move a bed across the post when a transverse bite takes its foot.
      const offset = kind === 1 ? -0.24 * hand : kind === 3 ? 0.075 * hand : 0
      const width = kind === 1 ? 1.62 : kind === 3 ? 2.16 : 1.86
      if (Math.abs(u + offset) + width / 2 > (side < 0 ? left : right)) continue
      const top = height * (kind === 1 ? 0.157 : kind === 3 ? 0.25 : 0.214)
      // Retain the two surveyed plans: long divans or work stations
      // occupy the window aisle; short ones end before its 0.53 m edge.
      const long = !!(seed & 2)
      const depth = kind === 1 ? 0.76 : kind === 3 ? 0.63 : long ? 2.1 : 1.8
      const r = kind === 0 ? depth / 2 - 1.29 : (long ? 0.76 : 0.49) - depth / 2
      if (floor === Fit.Stripped) {
        // Only the screwed-down toe kick remains, not made bedding or
        // a monitor stack in the travel of a folding column.
        faceBox(out, f, cx, y + 0.056, cz, offset, r,
          width - 0.13, 0.112, depth - 0.12, 0x574131, wood)
        continue
      }
      out.rotatedBox(cx + f.nz * offset + f.nx * r, y + top / 2, cz - f.nx * offset + f.nz * r,
        width, top, depth, turn, tint, wood, finish - Chart.Case / 128)
      if (kind === 0) {
        out.rotatedBox(cx - f.nx * 1.02, y + top + 0.176, cz - f.nz * 1.02,
          1.74, 0.37, 0.36, turn, tint, wood, finish - Chart.Pillow / 128)
      } else if (kind === 3) {
        for (let j = -1; j <= 1; j += 2) {
          const dx = offset + j * 0.48
          faceBox(out, f, cx, y + top + 0.12, cz, dx, r - 0.14, 0.09, 0.29, 0.12, frame, metal)
          faceBox(out, f, cx, y + top + 0.39, cz, dx, r - 0.14, 0.82, 0.45, 0.09,
            tint, wood, finish - Chart.Screen / 128)
        }
      }
      continue
    }

    // Size the reading-light panel between the end return and the
    // structural post. The corridor liner closes the chase behind it.
    faceBox(out, f, cx, y + height / 2, cz, side * 0.12, -1.38, 2.58, height, 0.17, tint, wood,
      finish - Chart.Rear / 128)
    out.rotatedBox(cx + f.nx * 0.1, y + height - 0.045, cz + f.nz * 0.1,
      3, 0.1, 2.8, turn, tint, wood, finish - Chart.Ceiling / 128)
    if (kind === 1) {
      faceBox(out, f, cx, y + 2.69, cz, hand * 0.31, 0.22, 0.035, 0.76, 0.035, frame, metal)
      faceBox(out, f, cx, y + 2.25, cz, hand * 0.31, 0.22, 0.59, 0.23, 0.47,
        tint, wood, finish - Chart.Pendant / 128)
    }
    const control = station + phase * suite
    const setting = disconnected ? suite : Math.abs(2 * (control - Math.floor(control)) - 1)
    const t = Math.max(0, Math.min(1, (setting - 0.18) / 0.7))
    const draw = t * t * (3 - 2 * t)
    const track = 1.515 - 0.07 * row
    for (let j = -1; j <= 1; j += 2) {
      if (kind !== 3) {
        // The cloth gathers into pleats, preserving the unequal stacks
        // and their hand, not an opaque rectangle across the breach.
        const stack = (0.031 + 0.84 * draw * draw) * (j < 0 ? suite : 1 - suite)
        const w = 0.075 + 1.34 * stack
        faceBox(out, f, cx, y + 1.55, cz, hand * j * (1.43 - w / 2), track - 0.06,
          w, 2.98, 0.092, tint, wood, finish - Chart.Drape / 128)
      }
      const drop = 0.016 + (kind === 3 ? 0.96 + j * 0.47 * (1 - draw) : plan) * draw
      const fall = Math.max(0.12, height * drop)
      faceBox(out, f, cx, y + height - fall / 2, cz, hand * j * 0.74, track + 0.051,
        1.47, fall, 0.044, tint, wood, finish - Chart.Shade / 128)
    }
  }
  if (!floor) {
    // The corridor sees plaster, not a second copy of the lit chart.
    faceBox(out, f, x, y + height / 2, z, 0, -1.48, 6, height, 0.06, 0xb2aa96)
    for (let side = -1; side <= 1; side += 2)
      faceBox(out, f, x, y + height / 2, z, side * 2.94, 0.1, 0.12, height, 2.8, 0xdad0ba)
    suiteDoor(out, f, x, y, z, seed & 1 ? -1 : 1)
  }
}

// The short blocks have a through entrance, not the tower's continuous
// curtain wall. Park the leaves either side of the actual 0.32 m apron
// centreline. The gallery above passes OUTSIDE the recessed shop lights.
export function sidelights(
  out: Batch,
  f: Face,
  x: number,
  z: number,
  tint: number,
  half: number,
  center = 0.32,
): void {
  const left = center - half, right = center + half
  faceBox(out, f, x, 1.42, z, (left - 3) / 2, 1.66, left + 3, 2.84, 0.13, tint, Material.Glass)
  faceBox(out, f, x, 1.42, z, (right + 3) / 2, 1.66, 3 - right, 2.84, 0.13, tint, Material.Glass)
}

// Each stile runs up into the lintel. The pull sits on the stile, not in
// free space in front of the glass, and goes with the sliding leaf.
export function doorway(
  out: Batch,
  f: Face,
  x: number,
  z: number,
  u: number,
  half: number,
  trim: number,
  flags: number,
  lease: number,
  closed = false,
): void {
  const pair = half > 1
  const rail = pair ? bronze : frame
  for (let side = -1; side <= 1; side += 2) {
    const jamb = u + side * half
    faceBox(out, f, x, 1.44, z, jamb, 1.77, 0.105, 2.88, 0.19, rail, metal)
    if (!(flags & GLASS) && (pair || side === (lease & 4 ? 1 : -1))) {
      const pull = closed ? u + side * 0.117 : jamb
      faceBox(out, f, x, closed ? 1.31 : 1.12, z, pull, closed ? 1.84 : 1.907,
        0.055, pair ? 0.94 : 0.57, 0.093, pair ? ivory : bronze, metal, contactFinish(1, lease))
    }
  }
  if (closed && !(flags & GLASS)) {
    // Meeting stile and crash bar. When the pair slides open, the pulls
    // park against the jambs instead; nothing spans a walking route.
    faceBox(out, f, x, 1.16, z, u, 1.75, 0.063, 2.32, 0.13, rail, metal)
    faceBox(out, f, x, 1.17, z, u, 1.76, 2 * half, 0.078, 0.11, ivory, Material.Paint)
  }
  // The lamp is recessed over the door, not a continuous line round
  // the eave. A dark transom remains when the fitting is knocked out.
  const lit = !pair && flags & COLUMN && !(flags & (GLASS | INTERIOR)) ? (lease >>> 13) & 3 : 0
  faceBox(out, f, x, 2.33, z, u, 1.81, half * 2 + 0.16, 0.135, 0.22,
    lit ? (lease & 256 ? 0xffd298 : 0xcee4dc) : trim, metal, lit ? 0.48 + lit * 0.31 : 0)
}

// The same print always sells the same goods. Only the arrangement, wood
// stain and inventory vary by address. Everything bears on one sill or on
// the shop's header. The 1.68 m ledger laps the door stile by 22 mm,
// so the case stays with its own frame even after losing the light.
export function display(
  out: Batch,
  f: Face,
  x: number,
  z: number,
  u: number,
  print: number,
  lease: number,
  flags: number,
  district?: District,
  tip = 0,
  lip = 0,
): void {
  if (!(flags & COLUMN) || flags & INTERIOR) return
  const hand = lease & 16 ? 1 : -1
  const oak = lease & 32 ? 0x935337 : 0x695043
  const restaurant = print === 1 || print === 11 || print === 15
  const coffee = print === 4 || print === 7 || print === 13
  const garden = print === 3 || print === 8 || print === 12
  const food = restaurant || coffee
  const intact = !(flags & GLASS)
  const blade = food || (lease & (district === 'crown' ? 64 : 192)) === 64
  if (district && tip && intact && blade) {
    // A projecting blade is printed on both broad faces of one box.
    // Its channel bolts through the valance, either carrying the sign
    // above it or suspending it below. Keep the low edge above 2.1 m.
    const side = Math.sign(u) * 1.72
    const length = 1.55 + ((lease >>> 10) & 3) * 0.11
    const r = tip + 0.13 + length / 2
    const high = lease & 512
    const rail = high ? lip : Math.max(2.55, lip - 0.11)
    faceBox(out, f, x, rail, z, side, r - 0.18, 0.18, 0.13, length + 0.48, frame, metal)
    const bx = x + f.nz * side + f.nx * r
    const bz = z - f.nx * side + f.nz * r
    faceSign(out, faces[f.nx ? 3 : 1], bx, rail + (high ? 0.24 : -0.24), bz,
      0, -0.057, length, 0.4, 'shop', lease)
  }
  if (district === 'sable') {
    // Dockside collection window. The shutter unwinds out of the steel
    // hood in front of the stock, never across the adjacent door. The
    // drive stays bolted into the hood after the curtain is punched out.
    const drive = u + Math.sign(u) * 0.76
    faceBox(out, f, x, 2.39, z, drive, 2.68, 0.22, 0.4, 0.46, frame, metal)
    if (!(flags & GLASS)) {
      const fall = 0.41 + ((lease >>> 9) & 7) * (garden || coffee ? 0.041 : 0.092)
      roller(out, f, x, 2.55, z, u, 2.67, 1.58, fall, lease & 64 ? 0x8d948e : 0x4e656c)
      faceBox(out, f, x, 2.55 - fall, z, u, 2.69, 1.62, 0.1, 0.21, 0xd59735, metal)
    }
  }
  if (garden) {
    const high = print === 3
    faceBox(out, f, x, 0.26, z, u, 2.09, 1.52, 0.52, 0.69, high ? 0xbc7250 : ivory, Material.Stone)
    faceBox(out, f, x, 0.52, z, u, 2.09, 1.68, 0.11, 0.74, oak, wood)
    for (let i = -1; i <= 1; i += 2) {
      const at = u + i * 0.34
      const h = i === hand ? (high ? 1.25 : 0.88) : 0.63
      out.shape(Shape.Rock, x + f.nz * at + f.nx * 2.11, 0.49 + h / 2, z - f.nx * at + f.nz * 2.11,
        f.nx ? 0.69 : 0.94, h, f.nx ? 0.94 : 0.69, i === hand ? 0x3c6038 : 0x819848, Material.Leaf)
    }
    return
  }
  // Split curtain in front of the goods, back from the public walk.
  // The head is caught in the shop canopy (or the recessed steel lintel).
  if (intact && district !== 'sable' && (restaurant || (lease & 0x1800) === 0x800)) {
    const dye = print === 1 || print === 11 ? 0xb44d34 : lease & 64 ? 0x326f72 : 0x405474
    for (let i = -1; i <= 1; i += 2) {
      const drop = (i === hand ? 1.11 : 0.96) + ((lease >>> 16) & 3) * 0.04
      faceBox(out, f, x, 2.86 - drop / 2, z, u + i * 0.39, 2.38, 0.72, drop, 0.054,
        !restaurant && i !== hand ? ivory : dye, Material.Paint)
    }
  }
  // Paper lantern in front of the split curtain. The dark spine
  // passes through both ferrules and into the canopy above the counter.
  if (intact && restaurant && tip && district !== 'sable') {
    const at = u + hand * 0.47
    const px = x + f.nz * at + f.nx * 2.74
    const pz = z - f.nx * at + f.nz * 2.74
    const low = 1.66 + ((lease >>> 16) & 3) * 0.065
    faceBox(out, f, x, (low + 2.84) / 2, z, at, 2.74, 0.034, 2.84 - low, 0.034, frame, metal)
    out.shape(Shape.Ellipsoid, px, low + 0.32, pz, 0.41, 0.69, 0.41,
      print === 15 ? 0xffdb9c : 0xf34b28, Material.Paint, undefined, 1.12)
    for (let end = 0; end <= 1; end++)
      out.shape(Shape.Cylinder, px, low + end * 0.64, pz, 0.23, 0.068, 0.23, frame, metal)
  }
  const h = food ? 0.98 : 0.69
  faceBox(out, f, x, h / 2, z, u, 2.02, 1.48, h, 0.56,
    coffee ? oak : restaurant ? 0x893e32 : 0x34616a, coffee ? wood : metal)
  faceBox(out, f, x, h, z, u, 2.085, 1.68, 0.09, 0.77, restaurant ? oak : ivory, restaurant ? wood : Material.Stone)
  if (intact && (food || lease & 96)) {
    // Refrigerated displays flank the till. The shorter port chest
    // clears the lowest collection shutter; the taller case stands
    // opposite the lantern and tucks under the lip of the counter.
    const dock = district === 'sable'
    if (lease & 0x60000) {
      const at = u - hand * 0.33
      const top = dock ? 1.24 : food ? 1.53 : 1.36
      const enamel = dock ? 0x576764 : food ? (coffee ? 0x3e736e : 0xae493a) : 0x44576a
      faceBox(out, f, x, top / 2, z, at, 2.65, 0.78, top, 0.39, enamel, metal)
      faceBox(out, f, x, top * 0.57, z, at, 2.85, 0.61, top - 0.43, 0.048,
        food ? 0xb0d4cc : 0xd9c59d, metal, food ? 0.34 : 0)
    } else {
      const at = u + hand * 0.33
      const tall = lease & 128
      const top = tall ? (food ? 0.73 : 0.58) : 0.44
      faceBox(out, f, x, top / 2, z, at, 2.56, 0.79, top, 0.54,
        tall ? 0x347c99 : 0xd79543, Material.Paint)
      faceBox(out, f, x, top, z, at, 2.59, 0.85, 0.1, 0.57, tall ? ivory : 0x983f31, Material.Paint)
      if (!tall) {
        faceBox(out, f, x, 0.61, z, at + hand * 0.05, 2.65, 0.61, 0.25, 0.37, 0x548879, Material.Paint)
        faceBox(out, f, x, 0.64, z, at + hand * 0.05, 2.83, 0.22, 0.067, 0.028, frame, Material.Rubber)
      } else {
        faceBox(out, f, x, top - 0.1, z, at, 2.83, 0.25, 0.18, 0.047, frame, Material.Rubber)
      }
    }
  }
  if (coffee) {
    // Chilled gelato case or an enamel espresso machine.
    const at = u + hand * 0.24
    faceBox(out, f, x, 1.25, z, at, 2.035, 0.91, 0.46, 0.52, print === 7 ? 0xa34c32 : 0x879393, metal)
    faceBox(out, f, x, 1.33, z, at, 2.31, 0.82, print === 13 ? 0.24 : 0.11, 0.048,
      print === 13 ? 0xb3dcd9 : 0xffc578, metal, 0.53)
    // Hopper on the espresso group; keep the gelato case flat for trays.
    if (print !== 13) {
      const bin = at + hand * 0.17
      const px = x + f.nz * bin + f.nx * 2.06
      const pz = z - f.nx * bin + f.nz * 2.06
      out.shape(Shape.Cylinder, px, 1.61, pz, 0.27, 0.29, 0.27, 0x512f25, wood)
      out.shape(Shape.Cylinder, px, 1.77, pz, 0.31, 0.053, 0.31, frame, metal)
    }
    const cups = u - hand * 0.48
    out.shape(Shape.Cylinder, x + f.nz * cups + f.nx * 2.13, 1.21, z - f.nx * cups + f.nz * 2.13,
      0.23, 0.38, 0.23, ivory, Material.Paint)
  } else if (restaurant) {
    const at = u + hand * 0.39
    out.shape(Shape.Cylinder, x + f.nz * at + f.nx * 2.1, 1.21, z - f.nx * at + f.nz * 2.1,
      0.33, 0.38, 0.33, ivory, Material.Stone)
    const bin = u - hand * 0.34
    const px = x + f.nz * bin + f.nx * 2.12
    const pz = z - f.nx * bin + f.nz * 2.12
    out.shape(Shape.Cylinder, px, 1.17, pz, 0.42, 0.3, 0.42, 0xcf9251, wood)
    out.shape(Shape.Cylinder, px, 1.32, pz, 0.46, 0.067, 0.46, oak, wood)
    faceBox(out, f, x, 1.38, z, bin, 2.12, 0.14, 0.06, 0.073, oak, wood)
  } else {
    // Crates or book bins, stepped so the tray lip and rear stock read in
    // silhouette rather than as a single solid block of colour.
    const tall = print === 14 || print === 10
    const a = tall ? 0.65 : 0.37, b = tall ? 0.46 : 0.26
    faceBox(out, f, x, 0.73 + a / 2, z, u + hand * 0.36, 2.03, 0.61, a, 0.44,
      print === 10 ? 0x71aca5 : 0xc78742, Material.Paint)
    faceBox(out, f, x, 0.73 + b / 2, z, u - hand * 0.31, 2.11, 0.63, b, 0.51,
      print === 14 ? 0x315568 : 0x9a4333, Material.Paint)
    faceBox(out, f, x, 0.8, z, u, 2.377, 1.47, 0.16, 0.062, oak, wood)
  }
}
