import { axisAngle, quatMul, v3, yawQuat } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { Batch } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec, District } from '../core/world'
import { faceBox, faceSign, faces, isMarlin, split } from './hotel-detail'
import { deckShop, parkingDeck, stairIndex } from './elevation'
import type { Face } from './hotel-detail'
import { COLUMN, CRACK, DECK, GLASS, INTERIOR } from './support'
import { display, doorway, sidelights } from './tenancy'
import { strut } from './works-detail'

// Finishes describe the enclosure, never the bearing grid.
export enum Front {
  Marlin,
  Garage,
  Fins,
  Courts,
  Loggia,
  Market,
  Baths,
}

export function frontage(spec: BuildingSpec): Front {
  if (isMarlin(spec)) return Front.Marlin
  if (parkingDeck(spec)) return Front.Garage
  switch (spec.style) {
    case 'hotel':
      return Front.Baths
    case 'condo':
      return Front.Loggia
    case 'office':
    case 'spire':
      return Front.Fins
  }
  if (spec.floors > 16) return Front.Fins
  if (spec.floors > 6) return spec.baysX === 4 ? Front.Loggia : Front.Courts
  if (spec.baysZ === 4 || spec.floors === 4) return Front.Market
  return spec.floors === 3 ? Front.Baths : Front.Loggia
}

const soffit = STOREY - DECK
const metal = Material.Metal
const paint = Material.Paint
const ink = 0x253133
const aluminium = 0xb4baba
const arrowLeft = yawQuat(-0.62),
  arrowRight = yawQuat(0.62)
const awnings = [0xaf4830, 0x356360, 0x994133, 0xd2aa74]
export const deckBands = [0xd69b40, 0x2e7a78, 0xb2563e, 0x486789] as const
const shutters = [0x4a7975, 0xbd684b, 0xd3b17c, 0xbbcabc]
const chalk = 0xe6dfcc

// Local -Z is the thick end against the stem. The upper fan of the
// folded precast screen is the same casting turned over on its long axis.
const flares = [yawQuat(0), yawQuat(Math.PI), yawQuat(Math.PI / 2), yawQuat(-Math.PI / 2)]
const roll = axisAngle(v3(0, 0, 1), Math.PI)
const heads = flares.map((q) => quatMul(q, roll))

export const finishes = [
  { stone: 0xe8dcc6, trim: 0xbac9c7, glass: 0x288c8e, roof: 0xcabfa9, profile: 'club' },
  { stone: 0xbbb4a2, trim: 0xd69b40, glass: 0x21343b, roof: 0x736f69, profile: 'deck' },
  { stone: 0xd9d9d2, trim: 0x41566a, glass: 0x465a7b, roof: 0x989c9a, profile: 'spire' },
  { stone: 0xe1ceb2, trim: 0xa86d52, glass: 0x745f54, roof: 0xa79582, profile: 'court' },
  { stone: 0xebdfc9, trim: 0x86705a, glass: 0x465868, roof: 0xbcb7aa, profile: 'garden' },
  { stone: 0xe5cbae, trim: 0xa74332, glass: 0x545d64, roof: 0xb15c43, profile: 'hall' },
  { stone: 0xd8dbcb, trim: 0x487b77, glass: 0x489d9c, roof: 0x91a29e, profile: 'lantern' },
] as const

// Top-pivoted storm leaf. At full extension the toe is 0.70 m out from
// the pin, above the curb and still inside the guard. Its width (including
// the transverse cut) stays on the original shutter stops. Unlike a box
// turned in plan, this section cuts squarely on either party seam.
const pitch = 0.25
const storm = axisAngle(v3(1, 0, 0), -pitch)
const stormTurns = faces.map((f) => quatMul(yawQuat(Math.atan2(-f.nx, f.nz)), storm))
const drop = soffit - 0.32
const leafLength = drop / Math.cos(pitch)
const leafLine = 1.83 + drop * Math.tan(pitch) / 2

export function stormLeaf(
  out: Batch, f: Face, x: number, edge: number, z: number,
  u: number, width: number, color: number, material: Material,
): void {
  out.rotatedBox(
    x + f.nz * u + f.nx * leafLine, edge + 0.024 - drop / 2, z - f.nx * u + f.nz * leafLine,
    width, leafLength, 0.112,
    stormTurns[31 - Math.clz32(f.bit)], color, material,
  )
}

// A corner room owns two independent shade tracks. Project the afternoon
// bearing onto each return in world space; the cooler side gets a sliding
// timber leaf instead of a second sun hood. The blades pass through the
// hanging cheek, inboard of even a torn party joint.
export function cornerShade(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  yaw: number,
  fold: number,
  tier: number,
  color: number,
  flags: number,
  room?: number,
  projecting = false,
): void {
  const bearing = (39 * Math.PI) / 180 - yaw
  const sun = f.nx ? f.nx * Math.cos(bearing) : f.nz * Math.sin(bearing)
  const edge = y + soffit
  const rank = tier & 3
  // The track and projection repeat with the tier; the pull position
  // belongs to a single room. Opposite corners need not close together.
  const pull = room === undefined
    ? (Math.round(y / STOREY) * 3 + fold + (f.nx ? 2 : 0) + (color & 7)) & 7
    : (room >>> 10) & 7
  const intact = !!(flags & COLUMN) && !(flags & (GLASS | INTERIOR))
  if (sun < 0.22) {
    // Recess the service stack behind its own end pier. A split unit
    // sits high on the pier, clear of the walk; losing the glass alone
    // does not take the case off the wall.
    if (room !== undefined && rank === (fold > 0 ? 1 : 3)) {
      const recessed = (room & 3) !== 0
      const depth = recessed ? 1.03 : 1.68
      faceBox(out, f, x, y + soffit / 2, z, -fold * 1.67, 1.58 + depth / 2,
        1.13, soffit, depth, fold > 0 ? color : chalk, fold > 0 ? metal : Material.Stone)
      if (recessed && flags & COLUMN && !(flags & INTERIOR)) {
        const at = -fold * 1.51
        faceBox(out, f, x, edge - 0.56, z, at, 2.87, 1.37, 0.84, 0.62,
          room & 32 ? 0xe1dfcd : 0xbcb6a0, metal)
        faceBox(out, f, x, edge - 0.57, z, at + fold * 0.16, 3.19, 0.83, 0.63, 0.07, ink, metal)
      }
      return
    }
    // Keep the shoe over the curtain track, not on the outer rim that
    // disappears on a setback. Only the hanging leaf follows the glass.
    if (room !== undefined && (room & 3)) {
      const w = 0.68 + pull * 0.26
      if (!intact) {
        faceBox(out, f, x, edge - 0.07, z, -fold * (0.08 + w / 2), 1.86,
          w, 0.19, 0.21, aluminium, metal)
        return
      }
      // Below the service band a single projecting weather leaf replaces
      // the double runner. Its hinge stops short of the adjoining return.
      if (projecting && rank < 2 && w > 1.36) {
        stormLeaf(out, f, x, edge, z, -fold * (0.08 + w / 2), w, color, metal)
        return
      }
      // A wide opening has two telescoping leaves. The leading one
      // stands proud of the fixed screen and slides past it in shade.
      const finish = rank < 2 ? color : room & 32 ? 0x9f613e : 0xbb9066
      const fixed = Math.min(w, 1.36)
      faceBox(out, f, x, edge - 1.14, z, -fold * (0.08 + fixed / 2), 1.86,
        fixed, 2.36, 0.21, finish, Material.Wood)
      if (w > fixed) {
        const slide = w - fixed + 0.16
        faceBox(out, f, x, edge - 1.14, z, -fold * (w + 0.08 - slide / 2), 2.11,
          slide, 2.36, 0.19, rank < 2 ? 0xcbb087 : color, Material.Wood)
      }
      return
    }
    const w = intact ? 0.36 + pull * 0.25 : 0.17
    if (room === undefined && w > 1.36) {
      stormLeaf(out, f, x, edge, z, -fold * (1.91 - w / 2), w, color, Material.Wood)
      return
    }
    faceBox(
      out,
      f,
      x,
      y + soffit / 2,
      z,
      -fold * (1.91 - w / 2),
      1.83,
      w,
      soffit,
      0.25,
      !intact ? aluminium : rank > 1 ? 0xab7550 : color,
      intact ? Material.Wood : metal,
    )
    return
  }

  const u = -fold * 1.46
  const blind = room === undefined ? rank === 1 : (room & 24) === 8 || (rank === 1 && !!(room & 64))
  // Alternate the open gallery with the deeper screened suites. The
  // taper has its broad root under the ceiling and a level upper face.
  // Stop short of the next bay, including where two hoods meet in plan.
  if (!rank && !blind) {
    const depth = 1.67 + sun * 0.64
    const r = 1.57 + depth / 2
    const turn = f.nz ? (f.nz > 0 ? 0 : 1) : f.nx < 0 ? 2 : 3
    out.shape(Shape.Wedge, x + f.nz * u + f.nx * r, edge - 0.27, z - f.nx * u + f.nz * r,
      2.86, 0.62, depth, chalk, Material.Stone, heads[turn])
    return
  }
  // The high-exposure return has vertical brise-soleil instead of
  // another horizontal hood. Offset the two noses so the sun catches
  // one edge even looking obliquely along a whole bank of balconies.
  if (room !== undefined && !blind && rank === 3) {
    const run = 1.48 + sun * 0.83
    faceBox(out, f, x, y + soffit / 2, z, -fold * 1.71, 1.57 + run / 2,
      0.48, soffit, run, chalk, Material.Stone)
    faceBox(out, f, x, y + soffit / 2, z, -fold * 0.63, 1.57 + (run - 0.52) / 2,
      0.24, soffit, run - 0.52, color, metal)
    return
  }
  // The wind cheek is a deep, folded version of the same blade, not
  // a second rail under the hood. Its root stays at the curtain wall.
  const cheek = rank > 1 && !blind
  const depth = cheek ? 1.74 : 1.16
  const fabric = blind && room !== undefined
  if (!fabric)
    faceBox(out, f, x, y + soffit / 2, z, -fold * 1.77, 1.57 + depth / 2,
      cheek ? 0.41 : 0.19, soffit, depth, cheek ? chalk : color, cheek ? Material.Stone : metal)
  if (fabric && room & 128) {
    if (!intact) {
      faceBox(out, f, x, edge - 0.07, z, u, 1.81, 2.85, 0.19, 0.21, aluminium, metal)
      return
    }
    // The fabric roller occupies the same head as the stone hood on
    // other stacks. Pitch the cloth out from under the slab; the folded
    // hem follows the end of the cloth, clear of the return at u = 0.
    const run = 1.68 + pull * 0.16
    const tip = 1.81 + run * Math.cos(0.25)
    const lip = edge - run * Math.sin(0.25)
    const cloth = room & 256 ? color : room & 512 ? 0xc37a48 : 0xe0c298
    out.rotatedBox(
      x + f.nz * u + f.nx * (tip + 1.81) / 2,
      (lip + edge) / 2,
      z - f.nx * u + f.nz * (tip + 1.81) / 2,
      2.85, 0.13, run, canvasTurns[31 - Math.clz32(f.bit)], cloth, paint,
    )
    faceBox(out, f, x, lip - 0.12, z, u, tip, 2.85, 0.32, 0.09, cloth, paint)
    return
  }
  const reach = 1.24 + sun * 0.64 + (rank === 3 ? 0.52 : rank * 0.12)
  faceBox(out, f, x, edge - 0.08, z, u, 1.61 + reach / 2, 2.91, 0.21, reach, chalk, Material.Stone)
  if (blind && intact) {
    // A drop blind hangs from the fascia. Its weighted end stops above
    // the balcony walk and disappears with the broken opening.
    const r = 1.47 + reach
    const drop = 0.43 + pull * 0.22
    const canvas = room !== undefined && room & 256 ? color : color & 8 ? 0xd9af76 : 0xe5d8b4
    if (room === undefined) {
      faceBox(out, f, x, edge - 0.14 - drop / 2, z, u, r, 2.67, drop, 0.09, canvas, paint)
      faceBox(out, f, x, edge - 0.14 - drop, z, u, r, 2.71, 0.12, 0.14, color, metal)
    } else {
      // The small leaf can stay raised above an open door while the
      // wide one shades the table. Both rollers bite into the same hood.
      const short = 0.31 + ((room >>> 15) & 3) * 0.19
      faceBox(out, f, x, edge - 0.14 - drop / 2, z, u - fold * 0.53, r,
        1.69, drop, 0.09, canvas, paint)
      faceBox(out, f, x, edge - 0.14 - short / 2, z, u + fold * 0.87, r,
        1.01, short, 0.09, canvas, paint)
    }
  }
}

const rake = axisAngle(v3(1, 0, 0), pitch)
const canvasTurns = faces.map((f) => quatMul(yawQuat(Math.atan2(-f.nx, f.nz)), rake))

// A return is narrower and reverses the counter hand so both doors on
// a corner can open independently. The district heads fit between the
// cheeks of either a lobby or a ticket hall.
export function shop(
  out: Batch,
  f: Face,
  x: number,
  z: number,
  fold: number,
  color: number,
  seed: number,
  flags: number,
  district?: District,
): void {
  const hand = fold || 1
  const u = fold ? -fold * 0.21 : district ? 0 : 0.32
  const w = district ? (fold ? 3.4 : 4) : fold ? 3.57 : 4.66
  const beach = district === 'lido'
  const port = district === 'sable'
  const intact = !!(flags & COLUMN) && !(flags & (GLASS | INTERIOR))
  const canvas = district ? beach : seed & 3
  const run = canvas ? 1.46 + ((seed >>> 4) & 3) * 0.18
    : port ? 1.72 + ((seed >>> 7) & 3) * 0.11 : district ? 1.4 : 1.19
  const tip = 1.87 + run
  const lip = canvas ? 2.94 - run * 0.255 : 2.69
  if (canvas) {
    const r = tip - run / 2
    // Sew full-width gores edge to edge, not decals on an underlying
    // sheet. If the opening goes, two bare arms still carry the valance.
    const bare = beach && !intact
    // Some owners replaced the two outer gores, keeping a broad
    // sun-bleached centre over the door instead of a striped awning.
    const selvage = beach && intact && (seed & 0x700) === 0x600
    const panels = bare ? 2 : beach && (seed & 0x300) ? (seed & 256 || selvage ? 3 : 5) : 1
    const strip = bare ? 0.094 : selvage ? 0.52 : w / panels
    const turn = canvasTurns[31 - Math.clz32(f.bit)]
    for (let i = 0; i < panels; i++) {
      const width = selvage && i === 1 ? w - strip * 2 : strip
      const at = u + (bare ? (i - 0.5) * (w - 0.19) : selvage ? (i - 1) * (w - strip) / 2
        : (i + 0.5) * width - w / 2)
      out.rotatedBox(
        x + f.nz * at + f.nx * r,
        (lip + 2.94) / 2,
        z - f.nx * at + f.nz * r,
        width,
        0.084,
        run * 1.032,
        turn,
        bare ? aluminium : i & 1 ? chalk : color,
        bare ? metal : paint,
      )
    }
    // The cloth folds over one box rail. Even pulled bare, the arms
    // land on that rail, which also carries the sign tin.
    const fall = bare ? 0.12 : panels === 1 ? 0.19 : 0.29
    faceBox(out, f, x, lip + 0.02 - fall / 2, z, u, tip, w, fall, 0.1,
      bare ? aluminium : panels === 5 ? chalk : color, bare ? metal : paint)
    if (!bare)
      for (let side = -1; side <= 1; side += 2) {
        const at = u + side * (w / 2 - 0.12)
        strut(out, f, x, 0, z, at, 2.87, 1.93, at, lip - 0.13, tip, 0.063, ink)
      }
  } else {
    const skin = port ? 0x586368 : district === 'crown' && seed & 32 ? color : ink
    faceBox(out, f, x, lip, z, u, tip - run / 2, w, 0.38, run, skin, metal)
  }
  const width = district ? (seed & 4 ? 2.42 : 2.74) : fold ? 2.78 : seed & 4 ? 2.91 : 3.31
  const center = district ? u + hand * (port && !fold ? 0.53 : 0.28) : u
  const print = faceSign(out, f, x, lip, z, center, tip + (canvas ? 0.05 : 0), width, 0.56, 'shop', seed)
  doorway(out, f, x, z, hand * 0.32, 0.66, color, flags, seed)
  display(out, f, x, z, -hand * 1.21, print, seed, flags, district, tip, lip)
}

export function arcade(
  out: Batch,
  f: Face,
  x: number,
  z: number,
  color: number,
  open: boolean,
  seed: number,
  flags: number,
): void {
  faceBox(out, f, x, 2.99, z, 0, 2.06, BAY, 0.28, 1.12, ink, metal)
  for (let i = -1; i <= 1; i += 2)
    faceBox(out, f, x, 1.46, z, i * 2.77, 1.72, 0.21, 2.92, 0.36, 0x756353, metal)
  if (open && seed & 1) {
    shop(out, f, x, z, 0, color, seed, flags)
    return
  }
  if (!open) {
    const drop = 0.48 + ((seed >>> 5) & 7) * 0.058
    faceBox(out, f, x, 2.92 - drop / 2, z, 0, 1.84, 5.55, drop, 0.16, 0x69695f, metal)
    faceBox(out, f, x, 2.92 - drop, z, 0, 1.87, 5.55, 0.11, 0.22, ink, metal)
  }
  faceBox(out, f, x, 2.78, z, 0, 2.38, 5.64, 0.17, 1.22, color, paint)
  faceBox(out, f, x, 2.55, z, 0, 2.93, 5.64, 0.32, 0.11, color, paint)
  faceBox(out, f, x, 2.41, z, 0, 2.95, 5.64, 0.055, 0.12, 0xe8d9b4, paint, open ? 0.87 : 0)
}

// A drive aisle is open all the way through. The only glass away from
// the stair is a small corner shop, returned on two independent frames.
function deckFace(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  bay: number,
  floor: number,
  floors: number,
  fold: number,
  flags: number,
  seed: number,
  plan: number,
): void {
  const tall = floors >= 6
  const top = floor === floors - 1
  const edge = y + soffit
  const trim = deckBands[(plan >>> 5) & 3]
  const side = plan & 2 ? -1 : 1
  const shop = deckShop(plan, floor, x, z, !!fold)
  const stack = bay + (plan >>> (f.nx ? 8 : 11))
  const planted = !tall && !fold && (stack & 1) === 0
  const cast = !fold && (planted || (tall ? floor === 0 || floor === floors - 3 : !(plan & 1)))
  // Turn the outer bank of sun fins onto one return of each corner.
  // Straight runs alternate open bays and smaller paired screens. The
  // exposed metal follows the same coating as the stair and roof walk.
  const screen = !cast && (fold ? !!f.nx === !!(plan & 4) || fold === side : !!(stack & 1))

  // Pull the intermediate corner back to the actual slab between two
  // projecting brows. No false cut through the load-bearing plate. The
  // short return stops against the long one, including on the underside.
  const cutback = tall && fold && floor === floors >> 1
  const reach = cutback ? -0.07 : !floor ? 0.86 : top ? 0.44 : tall && floor % 2 === 0 ? 0.69 : 0.08
  const h = cutback ? DECK + 0.03 : cast ? 0.58 : 0.43
  const depth = 0.48 + reach
  const lap = f.nx ? fold * 0.48 : 0
  faceBox(
    out,
    f,
    x,
    edge + h / 2 - 0.015,
    z,
    -lap / 2,
    2.52 + depth / 2,
    BAY - Math.abs(lap),
    h + 0.03,
    depth,
    cutback ? ink : tall ? chalk : 0xccc3af,
  )
  if (flags & CRACK) split(out, f, x, edge, z, 0, 3 + reach, h - 0.04)

  // Guard and rubbing rail stand on this rim, not on the next floor's
  // posts. The open returns are set back from the tip of the cantilever.
  if (cast) {
    faceBox(out, f, x, edge + 0.93, z, 0, 2.76, BAY, 0.72, 0.31, planted ? trim : 0xb5aa98)
    faceBox(out, f, x, edge + 1.33, z, 0, 2.76, BAY, 0.13, 0.38, planted ? aluminium : trim, metal)
  } else if (screen) {
    // A solid crash kerb replaces the two rails. Its blades rise from
    // this deck only, leaving a slot under the next independently
    // supported beam. Stop short of the opposite rail on the return.
    const end = f.nx ? fold * 0.31 : 0
    const shaft = top ? 1.91 : 3.18
    const color = tall ? chalk : 0xc8bca2
    faceBox(out, f, x, edge + (1.32 + h) / 2, z, -end / 2, 2.78,
      BAY - Math.abs(end), 1.35 - h, 0.32, top ? trim : ink, metal)
    // A deep precast windbreak and a thinner enamel blade on the
    // returns. The bank on the exposed end uses three equal castings.
    const bank = fold && fold === side && !!(plan & 16)
    const hand = -fold || (stack & 2 ? 1 : -1)
    const projection = cutback ? 0.33 : 0.62 + ((stack >>> 2) & 3) * 0.14
    for (let i = 0; i < (bank ? 3 : 2); i++) {
      const d = bank || cutback ? projection : i ? projection : 0.49
      const u = bank ? hand * (1.53 - i * 1.11) : hand * (1.49 - i * (fold ? 1.74 : 1.29))
      const w = bank ? 0.71 : i ? 0.37 : fold ? 1.23 : 0.74
      faceBox(out, f, x, edge + (1.24 + shaft) / 2, z, u, 2.65 + d / 2,
        w, shaft - 1.24, d, i === 1 ? trim : color, i === 1 ? metal : Material.Stone)
    }
  } else if (!fold && (stack & 2)) {
    // A single precast saddle supports the broad crash rail. The two
    // open slots continue down to the kerb either side of the saddle.
    faceBox(out, f, x, edge + (h + 1.01) / 2, z, side * 0.67, 2.79,
      1.18, 1.05 - h, 0.33, tall ? chalk : 0xa79d89)
    faceBox(out, f, x, edge + 1.15, z, 0, 2.78, BAY, 0.42, 0.28, trim, metal)
  } else {
    const end = f.nx ? fold * 0.31 : 0
    for (let i = -1; i <= 1; i += 2)
      faceBox(out, f, x, edge + (h + 1.33) / 2, z, i * 1.77, 2.77, 0.11, 1.35 - h, 0.13, ink, metal)
    faceBox(out, f, x, edge + 0.86, z, -end / 2, 2.77, BAY - Math.abs(end), 0.14, 0.16, ink, metal)
    faceBox(
      out,
      f,
      x,
      edge + 1.33,
      z,
      -end / 2,
      2.77,
      BAY - Math.abs(end),
      0.1,
      0.16,
      aluminium,
      metal,
    )
  }

  if (shop) {
    const span = BAY - 1.29
    const u = -fold * 0.645
    if (!(flags & GLASS))
      faceBox(out, f, x, y + 1.36, z, u, 1.66, span, 2.72, 0.14, 0x26515c, Material.Glass)
    faceBox(out, f, x, edge - 0.21, z, u, 1.97, span, 0.43, 0.9, trim, paint)
    if (f.nz) {
      const print = faceSign(out, f, x, 2.79, z, u, 2.42, 3.05, 0.57, 'shop', plan)
      doorway(out, f, x, z, fold * 0.32, 0.66, trim, flags, plan)
      display(out, f, x, z, -fold * 1.21, print, plan, flags)
    } else {
      faceBox(out, f, x, 1.36, z, u, 1.76, 0.12, 2.72, 0.18, aluminium, metal)
      faceBox(out, f, x, 1.04, z, u, 1.89, 1.72, 0.14, 0.52, chalk, metal)
    }
  } else if (floor === 0 && bay === 2) {
    faceBox(out, f, x, edge - 0.25, z, 0, 2.39, 4.8, 0.52, 0.36, 0xd69034, paint)
    for (let j = -2; j <= 2; j++)
      faceBox(out, f, x, edge - 0.25, z, j, 2.58, 0.46, 0.52, 0.05, ink, paint)
  } else if (!fold && flags & COLUMN) {
    // Keep the real post visible behind the fan. The narrow stem fits
    // even the spalled slab; the broad end always points into this bay.
    const hand = stack & 1 ? -1 : 1
    const fan = tall ? 1.43 : 0.84
    const turn = f.nx ? (hand * f.nx > 0 ? 0 : 1) : hand * f.nz > 0 ? 2 : 3
    const u = hand * (1.56 - fan / 2)
    faceBox(out, f, x, y + soffit / 2, z, hand * 1.74, 2.01, 0.42, soffit, 0.97, chalk)
    out.shape(
      Shape.Wedge,
      x + f.nz * u + f.nx * 2.01,
      y + soffit / 2,
      z - f.nx * u + f.nz * 2.01,
      0.86,
      soffit,
      fan,
      tall ? 0xc4bba9 : trim,
      Material.Concrete,
      ((floor + (plan & 1)) & 1 ? heads : flares)[turn],
    )
  }

  if (planted) {
    // A trough in the parapet carries the trailing vine. Stay clear of
    // the entry lintel and the flared screen on the other half of the bay.
    const drop = floor ? 1.44 + ((seed >>> 4) & 3) * 0.37 : 0.92
    faceBox(
      out,
      f,
      x,
      edge + 1.14 - drop / 2,
      z,
      -1.56,
      3.01,
      1.94,
      drop,
      0.48,
      0x526b3b,
      Material.Leaf,
    )
  } else if (shop || (!fold && (tall || !floor))) {
    // A recessed fluorescent fitting, switched by the bay's own riser.
    out.box(
      x + f.nx * 2.69,
      edge - 0.056,
      z + f.nz * 2.69,
      f.nx ? 0.28 : 2.45,
      0.12,
      f.nx ? 2.45 : 0.28,
      0xffda95,
      metal,
      1.26,
    )
  }
}

export function facade(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  style: Front,
  bay: number,
  floor: number,
  floors: number,
  stair: boolean,
  fold: number,
  flags: number,
  seed: number,
  deckPlan: number | undefined,
): void {
  const garage = style === Front.Garage
  if (garage && !stair)
    return deckFace(out, f, x, y, z, bay, floor, floors, fold, flags, seed, deckPlan ?? 0)
  const { stone, glass } = finishes[style]
  const trim = deckPlan === undefined ? finishes[style].trim : deckBands[(deckPlan >>> 5) & 3]
  const podium = floors <= 6 && floor < 2 && !stair
  const top = floor === floors - 1
  const mid = y + soffit / 2
  const r = stair ? 2.74 : 1.66
  // End the return at the adjacent pane instead of extending two glass
  // sheets right through one another into the open balcony.
  const w = stair ? 3.62 : fold ? BAY - 1.29 : BAY
  const u = (fold * (w - BAY)) / 2
  const tint = glass + ((seed & 3) - 1) * 0x040605
  // The laundry riser faces away from the stair. Its deep shadow is a
  // vent, not another luminous suite. Fold the lip back into this head.
  const laundry = style === Front.Baths && !fold && f.nz < 0 && bay === 1 && !podium
  if (laundry) {
    faceBox(out, f, x, mid, z, 0, 1.94, BAY, soffit, 0.68, ink, metal)
    faceBox(out, f, x, mid, z, 1.87, 2.31, 1.53, soffit, 1.44, stone)
  } else if (!(flags & GLASS)) {
    if (podium && !floor && !fold) sidelights(out, f, x, z, tint, 0.66)
    else faceBox(out, f, x, mid, z, u, r, w, soffit, 0.14, tint, Material.Glass)
  }

  if (stair) {
    for (let i = -1; i <= 1; i += 2)
      faceBox(out, f, x, mid, z, i * 2.405, 2.23, 1.19, soffit, 1.53, garage ? stone : trim)
    if (garage || style === Front.Courts || style === Front.Loggia) {
      // A deep solar screen stands clear of the glass. Tie each leaf
      // into its landing bar so a missing pane leaves an open stair.
      const court = style === Front.Courts
      const offset = court ? (floor & 1 ? 0.51 : -0.51) : 0
      faceBox(out, f, x, y + 1.61, z, 0, 2.99, 3.83, 0.25, 0.36, garage ? trim : stone)
      for (let j = -1; j <= 1; j++)
        faceBox(
          out,
          f,
          x,
          mid,
          z,
          offset + j * (court ? 0.83 : 1.04),
          3.07,
          court ? 0.59 : j ? 0.23 : 0.42,
          soffit,
          j ? 0.51 : 0.68,
          garage && !j ? trim : chalk,
        )
    } else if (style !== Front.Fins) {
      faceBox(out, f, x, mid, z, 0, 2.86, 0.48, soffit, 0.18, stone)
    }
  }

  // The kerb, low railing and shadow line are one storey's ceiling edge.
  const balcony =
    !stair && (style === Front.Loggia || (style === Front.Courts && (!!fold || !!(bay & 1))))
  const step = style === Front.Fins && floor >= floors - 3
  const crest = style === Front.Courts && !balcony && !fold
  const cornice = stair ? 2.24 : crest ? 1.85 : step ? 1.12 : 1.34
  const h = top ? cornice : balcony ? (fold ? 0.48 : 0.68) : step ? 0.68 : 1.06
  const rail = balcony || step ? 2.82 : 2.72
  const edge = y + soffit
  const office = style === Front.Fins
  faceBox(
    out,
    f,
    x,
    edge + h / 2,
    z,
    0,
    rail,
    BAY,
    h,
    0.4,
    step || (office && stair) ? trim : stone,
  )
  if (flags & CRACK) split(out, f, x, edge, z, 0, rail + 0.2, h - 0.05)
  if (top && !garage) {
    faceBox(out, f, x, edge + h, z, 0, rail, BAY, 0.14, 0.55, step ? stone : trim, metal)
    if (stair || crest)
      faceBox(out, f, x, edge + h - 0.43, z, 0, rail + 0.2, 4.7, 0.14, 0.12, trim, metal)
  }
  if (floor === 0 && !stair) {
    const cloth = floors > 6 ? trim : awnings[(bay + style) & 3]
    arcade(out, f, x, z, cloth, (bay & 1) === 1, seed, flags)
    return
  }
  if (laundry) {
    faceBox(out, f, x, edge - 0.32, z, -0.91, 2.54, 3.87, 0.67, 0.96, trim, metal)
    return
  }
  // The old courts have the same windward rooms stacked up the whole
  // return. Open the transom out over the gallery in the sheltered tiers
  // instead of fitting the same dark box to every light. Keep it inside
  // the corner and above the walk, with its root in this room's soffit.
  const privateTier = balcony && !podium && (floor - 1) % 5 < 2
  if (privateTier && (f.nx || f.nz) < 0) {
    const length = fold ? 2.82 : 4.43
    const at = fold ? -fold * 1.46 : bay & 1 ? -0.52 : 0.52
    const run = fold ? 1.92 : 1.55
    const line = 2.02 + run * Math.cos(pitch) / 2
    out.rotatedBox(
      x + f.nz * at + f.nx * line, edge - run * Math.sin(pitch) / 2,
      z - f.nx * at + f.nz * line, length, 0.15, run,
      canvasTurns[31 - Math.clz32(f.bit)], trim, metal,
    )
  } else if (style !== Front.Baths || stair)
    faceBox(out, f, x, y + 2.91, z, u, r + 0.1, w, 0.43, 0.27, ink, metal)
  if (stair && !office) return
  if (office) {
    const service = floor % 7 === 1 || floor === floors - 4 || top
    if (stair) {
      // The stair blades align with the lift overrun. Keep the service
      // spandrels behind them so the bronze runs through to the crown.
      for (let i = -1; i <= 1; i += 2)
        faceBox(out, f, x, y + STOREY / 2, z, i * 1.84, 2.86, 0.42, STOREY, 0.59, 0xb58656, metal)
    } else if (!step) {
      const thick = bay % 3 === 0
      faceBox(out, f, x, y + STOREY / 2, z, -2.54, 2.3, thick ? 0.91 : 0.41, STOREY, 1.49, stone)
      faceBox(out, f, x, mid, z, 0.46, 2.1, 0.25, soffit, 1.04, aluminium, metal)
    }
    if (service) {
      // Ventilation floors read as a recessed dark slot between two
      // unequal projecting blades, not another strip of lit offices.
      faceBox(out, f, x, edge - 0.49, z, u, 2.35, w, 1.03, 0.34, ink, metal)
      for (let i = 0; i < 2; i++)
        faceBox(
          out,
          f,
          x,
          edge - 0.18 - i * 0.52,
          z,
          u,
          2.83 - i * 0.18,
          w,
          0.17,
          0.98 - i * 0.31,
          i ? aluminium : trim,
          metal,
        )
    }
  } else if (style === Front.Market) {
    // Paired shop lights with recessed shutters and a continuous sun hood.
    for (let i = -1; i <= 1; i += 2)
      faceBox(out, f, x, mid, z, i * 2.39, 2.14, 1.21, soffit, 1.31, stone)
    faceBox(out, f, x, mid, z, 0, 1.79, 0.23, soffit, 0.33, trim, metal)
    faceBox(out, f, x, y + 2.54, z, 0, 2.29, 3.82, 0.18, 1.41, trim, paint)
  } else if (balcony) {
    // Stack the party fins, not the shutters. A corner opens right
    // round to the return; each room's shutter parks at its own jamb.
    const side = -fold || (bay & 1 ? 1 : -1)
    const width = fold ? 0.49 : style === Front.Courts ? 1.19 : 0.83
    if (fold && !podium) {
      cornerShade(out, f, x, y, z, 0, fold, (floor >> 1) + bay, trim, flags)
    } else {
      faceBox(out, f, x, mid, z, side * (3 - width / 2), 2.24, width, soffit, 1.45, stone)
    }
    if (!podium && !fold && flags & COLUMN && !(flags & (GLASS | INTERIOR))) {
      const slide = 0.29 + ((seed >>> 6) & 7) * 0.26
      const jamb = side * (3 - width - slide / 2)
      faceBox(out, f, x, mid, z, jamb, 1.85, slide, soffit, 0.24,
        shutters[(seed >>> 9) & 3], Material.Wood)
    }
    if (!top) {
      // The infill is a folded pedestal in place of the centre post,
      // not a second skin. Both feet and cap remain on this one deck;
      // even the open end overlaps the middle after a transverse bite.
      const skirt = privateTier && floor + 1 < floors - 1
      const post = skirt ? (fold ? 3.04 : 2.28) : 0.115
      faceBox(out, f, x, edge + (h + 1.19) / 2, z, skirt ? -side * 0.77 : 0, rail,
        post, 1.21 - h, 0.12, skirt ? stone : ink, metal)
      faceBox(out, f, x, edge + 1.18, z, 0, rail, BAY, 0.095, 0.13, ink, metal)
      if (!fold && (seed & 7) === 1) {
        faceBox(out, f, x, edge + 0.61, z, side * 1.42, 2.51, 1.87, 0.39, 0.53, trim)
        faceBox(
          out,
          f,
          x,
          edge + 0.88,
          z,
          side * 1.42,
          2.53,
          1.73,
          0.32,
          0.52,
          0x587042,
          Material.Leaf,
        )
      }
    }
  } else if (style === Front.Baths) {
    // Two rooms share a projecting sun band, but not a spanning part.
    // The nib is deep enough to stay on the soffit after a lateral bite.
    const side = -fold || (bay & 1 ? 1 : -1)
    const deep = (bay + (floor >> 1)) & 2
    faceBox(out, f, x, mid, z, side * 1.99, 2.18, deep ? 0.89 : 0.54, soffit, 1.32, stone)
    const depth = deep ? 1.86 : 1.24
    faceBox(out, f, x, edge - 0.15, z, 0, 1.57 + depth / 2, BAY - 0.07, 0.36, depth, trim, paint)
  } else {
    // Paired bedroom openings under a common painted eyebrow. The
    // wider light faces the living room, the narrow one the gallery.
    const offset = bay & 2 ? 0.38 : -0.38
    for (let i = -1; i <= 1; i++)
      faceBox(out, f, x, mid, z, i ? i * 2.53 : offset, 2.18, i ? 0.94 : 0.64, soffit, 1.36, stone)
    faceBox(out, f, x, y + 2.71, z, 0, 2.43, BAY, 0.24, 1.69, trim, paint)
  }
}

const grade = STOREY / 20
const incline = axisAngle(v3(0, 0, 1), Math.atan(grade))
const stretch = Math.sqrt(1 + grade * grade)

// A 3.9 m one-way ramp rises 3.4 m in 20 m. The first 2 m are below
// the landing; the other 18 m are open to the sky. Half-width precast
// sections hang from their own edge beam, never the opposite row.
function descent(
  out: Batch,
  x: number,
  y: number,
  z: number,
  ix: number,
  ramp: number,
  baysX: number,
): void {
  const side = Math.sign(ramp)
  const seam = z + (side * BAY) / 2
  const wall = seam - ramp
  const span = ix === 0 ? 2 : BAY
  const cx = x + (BAY - span) / 2
  const road = y - ((4 - baysX / 2) * BAY - cx) * grade
  const width = Math.abs(ramp)
  out.rotatedBox(
    cx,
    road - 0.11,
    seam - ramp / 2,
    span * stretch,
    0.22,
    width,
    incline,
    0x595753,
    Material.Road,
  )
  out.rotatedBox(
    cx,
    road + 0.01,
    wall + side * 0.26,
    span * stretch,
    0.025,
    0.15,
    incline,
    0xe6c173,
    Material.Marking,
  )
  for (let i = -1; i <= 1; i += 2) {
    const dx = i * span * 0.33
    const h = y - road - dx * grade
    out.box(cx + dx, y - h / 2, wall, 0.31, h + 0.22, 0.31, 0xa49c8c)
  }
  if (ix === 0) return
  out.box(cx, y + 0.35, wall, BAY, 0.86, 0.31, 0xc9bfa8)
  out.box(cx, y + 0.83, wall, BAY, 0.12, 0.34, 0x776852, metal)
  if (ix === 1) out.box(cx - 2.86, y + 0.38, seam - ramp / 2, 0.28, 0.88, width, 0xcca04e, paint)
  if (ix === 3) out.box(cx + 2.64, y + 0.38, wall, 0.49, 0.83, 0.34, 0xd89932, paint)
}

const northShade = axisAngle(v3(1, 0, 0), -0.11)
const southShade = axisAngle(v3(1, 0, 0), 0.11)
const northPanel = axisAngle(v3(1, 0, 0), -0.22)
const southPanel = axisAngle(v3(1, 0, 0), 0.22)

// A two-stall solar shade. Rear posts clear the stops and sit inside the
// smallest surviving roof plate; each collector rests on its own rafter.
function solarShade(
  out: Batch,
  x: number,
  y: number,
  z: number,
  side: number,
  slatted: boolean,
): void {
  // Open battens sit low; the collectors rise towards the drive aisle.
  // Both pitches intersect the same rear bearing and rain trough.
  const pitch = slatted ? (side < 0 ? northShade : southShade) : (side < 0 ? northPanel : southPanel)
  const ridge = slatted ? 2.84 : 3.08
  const rear = z + side * 2.18
  out.box(x, y + 2.59, rear, 5.37, 0.23, 0.26, aluminium, metal)
  for (let i = -1; i <= 1; i += 2) {
    const px = x + i * 1.48
    out.box(px, y + 1.3, rear, 0.23, 2.6, 0.28, 0x807c6b, metal)
    out.rotatedBox(px, y + ridge, z, 0.16, 0.24, 4.91, pitch, aluminium, metal)
    if (!slatted)
      out.rotatedBox(px, y + ridge + 0.16, z, 2.84, 0.12, 4.88, pitch, i < 0 ? 0x355369 : 0x294354, metal)
  }
  if (slatted) {
    for (let i = 0; i < 4; i++) {
      const dz = i * 1.25 - 1.88
      out.rotatedBox(
        x,
        y + 3.01 - dz * 0.11,
        z + side * dz,
        5.83,
        0.14,
        0.86,
        pitch,
        0xdac8a5,
        metal,
      )
    }
  } else {
    out.rotatedBox(x, y + ridge + 0.22, z, 5.86, 0.08, 0.11, pitch, aluminium, metal)
    out.box(x, y + ridge + 0.61, z - side * 2.38, 5.89, 0.27, 0.14, 0xd8d5be, metal)
  }
}

// Paint and wheel stops are bonded to the roof slab, not the deck below.
export function parking(
  out: Batch,
  x: number,
  y: number,
  z: number,
  ix: number,
  iz: number,
  ramp: number,
  spec: BuildingSpec,
  plan: number,
): void {
  const lastX = spec.baysX - 1
  const lastZ = spec.baysZ - 1
  if (ramp) {
    descent(out, x, y, z, ix, ramp, spec.baysX)
    if (ix > 0 && iz === 2) {
      // Keep the island between the ramp and drive aisle clear of stalls.
      for (let i = -1; i <= 1; i++)
        out.rotatedBox(
          x + i * 1.81,
          y + 0.01,
          z + 0.9,
          0.16,
          0.025,
          3.17,
          arrowLeft,
          0xd9ad5e,
          Material.Marking,
        )
    }
    return
  }
  const stair = stairIndex(spec)
  const hoist = lastX < 4 || lastZ < 3
  if (ix === stair && iz === lastZ) {
    const trim = deckBands[(plan >>> 5) & 3]
    out.box(x, y + 1.56, z, 4.81, 3.12, 5.12, chalk)
    out.box(x, y + 3.19, z, 5.57, 0.21, 5.86, 0x918b80, Material.Roof)
    out.box(x + 2.4, y + 1.12, z, 0.15, 2.24, 1.47, 0x455764, metal)
    out.box(x + 2.53, y + 2.4, z, 0.88, 0.19, 2.01, trim, metal)
    // Keep the intake above the ramp exhaust. On a closed hoist deck
    // the stair gets a lower, broader cowl instead of the tall stack.
    const rise = (hoist ? 0.71 : 1.58) + ((plan >>> 9) & 3) * 0.29
    const width = hoist ? 3.24 : 1.86
    out.box(x - 1.49, y + 1.72, z + 2.63, 0.46, 3.44, 0.47, trim)
    out.box(x - 0.67, y + 3.28 + rise / 2, z - 0.59, width, rise, 1.5, ink, metal)
    out.shape(Shape.Wedge, x - 0.67, y + 3.53 + rise, z - 0.59, width + 0.45, 0.58, 2.01, aluminium, metal)
    return
  }
  if (hoist && ix === 0 && iz === 0) {
    // Compact decks use an enclosed car hoist in lieu of the long ramp.
    out.box(x, y + 1.69, z, 4.19, 3.38, 5.42, 0xbab4a6)
    out.box(x, y + 3.44, z, 4.44, 0.16, 5.6, 0x7e807a, Material.Roof)
    out.box(x, y + 1.27, z + 2.71, 3.29, 2.54, 0.13, 0x646a68, metal)
    out.box(x, y + 1.27, z + 2.78, 0.068, 2.54, 0.06, ink, metal)
    out.box(x, y + 2.66, z + 2.71, 3.72, 0.17, 0.28, deckBands[(plan >>> 5) & 3], paint)
    return
  }
  if (iz === 0 || iz === lastZ) {
    const side = iz === 0 ? -1 : 1
    // The main collector bank and the shorter return clear the
    // existing corner lights and stair landing on either aisle.
    const primary = side === (plan & 32 ? 1 : -1)
    const canopy = !spec.style
      ? ix === 3 || (iz === 0 && ix === 2)
      : ix === 0 || ix === lastX
        ? (ix + (plan & 3) + (iz ? 1 : 0)) % 3 === 0
        : primary || (ix <= 2 && (spec.floors < 6 || !!(plan & 64)))
    if (canopy) solarShade(out, x, y, z, side, !!spec.style && !primary && !!(plan & 4))
    // Reserve the stall at the stair door for pedestrians. The walk
    // ends short of the canopy leg; its kerb turns out towards the aisle.
    const walk = stair >= 0 && ix === stair + 1 && iz === lastZ
    if (!walk) out.box(x, y + 0.009, z, 0.14, 0.023, 4.6, 0xe6dfbf, Material.Marking)
    for (let i = -1; i <= 1; i += 2) {
      if (walk && i < 0) {
        out.box(x - 1.21, y + 0.009, z - 0.68, 2.18, 0.023, 3.21,
          plan & 64 ? 0x397e7e : 0xb97848, Material.Marking)
        out.box(x - 0.19, y + 0.11, z - 0.46, 0.21, 0.22, 2.76, 0xe1cf9b)
        for (let j = -1; j <= 1; j += 2)
          out.box(x - 0.19, y + 0.61, z - 0.46 + j * 1.22, 0.14, 0.91, 0.14, 0xd9983b, metal)
        continue
      }
      if (!canopy)
        out.box(x + i * 2.23, y + 0.009, z, 0.14, 0.023, 4.6, 0xe6dfbf, Material.Marking)
      out.box(x + i * 1.15, y + 0.08, z + side * 1.78, 1.58, 0.16, 0.22, 0xc8a257)
    }
    if (!canopy && (ix === 0 || ix === lastX)) {
      const px = x + (ix ? 2.15 : -2.15)
      out.box(px, y + 1.87, z, 0.13, 3.74, 0.13, 0x666d6c, metal)
      out.box(px, y + 3.75, z, 0.38, 0.15, 1.68, aluminium, metal)
    }
  } else if (ix % 2 === 0 && iz > 1 && iz < 4) {
    // One directional pair at the crest. Deep decks have a transverse
    // trench at the foot of the approach rather than more arrows.
    if (iz === 2) z -= 1.62
    const dir = iz === 2 ? 1 : -1
    out.box(x, y + 0.008, z, 2.62, 0.025, 0.21, 0xf0e9ce, Material.Marking)
    for (let i = -1; i <= 1; i += 2)
      out.rotatedBox(
        x + dir * 0.91,
        y + 0.01,
        z + i * 0.29,
        1.05,
        0.026,
        0.21,
        i === dir ? arrowLeft : arrowRight,
        0xf0e9ce,
        Material.Marking,
      )
  } else if (iz === 4) {
    out.box(x, y + 0.008, z + 1.25, 4.58, 0.025, 0.64, 0x544e46, Material.Road)
    out.box(x, y + 0.024, z + 1.25, 4.58, 0.034, 0.23, ink, metal)
  }
}
