import { axisAngle, hash32, quat, quatMul, set, v3, yawQuat } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { Batch } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec } from '../core/world'
import {
  BARRIER,
  COLUMN,
  CRACK,
  DECK,
  PILE,
  PILE_WIDTH,
  SLAB,
  SPAN_HINGE,
  SPAN_X_POS,
  SPAN_Z_POS,
  pierRow,
} from './support'

const half = BAY / 2
const a = v3(),
  b = v3()
const pitch = quat(),
  rotation = quat()
const flareLeft = quat(1, 0, 0, 0),
  flareRight = quat(0, 0, 1, 0)
const drip = axisAngle(v3(1, 0, 0), Math.PI / 2)
const section = {
  lido: { web: 0x827a69, flange: 0xb3ab95, rail: 0x416c68, chase: 0x405b59, walk: 0xb3907b },
  sable: { web: 0x414649, flange: 0x69554a, rail: 0x747875, chase: 0x393f41, walk: 0x918575 },
  crown: { web: 0x938c7d, flange: 0xc7beaa, rail: 0xb3b6b3, chase: 0x4d5656, walk: 0x979693 },
}

// Keep the finish and the exposed aggregate on the same downturned lip.
// Local +X faces the breach; the inner edge is buried in the surviving deck.
function tornEdge(
  out: Batch,
  side: number,
  seed: number,
  x: number,
  y: number,
  z: number,
  width: number,
  girderZ: number,
  caught: boolean,
): void {
  const sign = side & 1 ? 1 : -1
  const dx = side < 2 ? sign : 0,
    dz = side < 2 ? 0 : sign
  const yaw = Math.atan2(dz, dx)
  const spacing = width / 3
  for (let k = -1; k <= 1; k++) {
    const grain = hash32(seed + k)
    const along = spacing * (k * 0.94 + (grain & 15) * 0.008 - 0.06)
    // Fold the outer shards back towards the web. The longer retained
    // tongue pivots on the actual girder, even with one lane edge gone.
    const nose = caught && !k
    const u = x - dz * along,
      v = nose ? girderZ : z + dx * along
    const length = (nose ? 2.55 : 0.82) + ((grain >>> 4) & 31) * 0.032
    const rake = (nose ? 0.28 : 0.16) + ((grain >>> 9) & 15) * 0.019
    const angle = yaw + ((grain >>> 13) & 15) * 0.018 - 0.135 - k * 0.14
    // Both courses start at the same buried shoulder. Offset the skins
    // down the rotated normal, not vertically or along the unbent road.
    const c = Math.cos(angle),
      s = Math.sin(angle),
      run = Math.cos(rake),
      fall = Math.sin(rake)
    const arm = (length / 2 - 0.3) * run - 0.19 * fall
    const asphalt = length * 0.81
    const top = (asphalt / 2 - 0.3) * run - 0.045 * fall
    yawQuat(angle, rotation)
    axisAngle(set(a, 0, 0, 1), -rake, pitch)
    quatMul(rotation, pitch, rotation)
    out.shape(
      Shape.Slab,
      u + c * arm,
      y - fall * length * 0.5 - 0.19 * run,
      v + s * arm,
      length,
      0.26,
      spacing * (k ? 1.02 : 1.16),
      grain & 1 ? 0xc6b399 : 0x988976,
      Material.Ruin,
      rotation,
    )
    out.shape(
      Shape.Slab,
      u + c * top,
      y - fall * asphalt * 0.5 - 0.045 * run,
      v + s * top,
      asphalt,
      0.09,
      spacing * (k ? 0.95 : 1.05),
      grain & 8 ? 0x403d39 : 0x504b46,
      Material.Road,
      rotation,
    )

    // Pulled bars still socket into the full thickness, not a loose chip.
    const pull = (nose ? 2.32 : 0.75) + ((grain >>> 17) & 31) * 0.044
    const drift = ((grain >>> 22) & 15) * 0.052 - 0.39
    const drop = 0.32 + (grain >>> 26) * 0.011
    set(a, u - dx * 0.24, y - 0.15, v - dz * 0.24)
    set(b, u + dx * pull - dz * drift, y - drop, v + dz * pull + dx * drift)
    out.beamBetween(a, b, 0.085, 0x85452c)
    if (!k) {
      set(a, b.x + dx * 0.41, b.y - 0.4 - drop, b.z + dz * 0.41)
      out.beamBetween(b, a, 0.085, 0x673d2c)
      // A return tie still holds the second bar at the kink. Its far
      // leg goes back into the plate, not across to the missing bay.
      const tie = (grain & 2 ? 1 : -1) * spacing * 0.38
      set(a, b.x - dz * tie - dx * 0.19, b.y - 0.23, b.z + dx * tie - dz * 0.19)
      out.beamBetween(b, a, 0.066, 0xba7850)
      set(b, u - dz * tie - dx * 0.42, y - 0.23, v + dx * tie - dz * 0.42)
      out.beamBetween(a, b, 0.078, 0x74422d)
    }
  }
  if (dx) {
    // A diagonal shear face carries the buckled flange down with it.
    const run = (caught ? 3.12 : 1.16) + (seed & 7) * 0.096
    const drop = run * ((caught ? 0.29 : 0.41) + ((seed >>> 4) & 7) * 0.042)
    const cx = x + dx * (run / 2 - 0.68)
    const cy = y - 0.56 - drop / 2
    const span = Math.hypot(run, drop)
    axisAngle(set(a, 0, 0, 1), -dx * Math.atan2(drop, run), rotation)
    out.shape(Shape.Slab, cx, cy, girderZ, span, 0.78, 0.91, 0xab9276, Material.Ruin, rotation)
    out.rotatedBox(cx, cy - 0.37, girderZ, span, 0.15, 1.06, rotation, 0x69463a, Material.Metal)
    set(a, cx, cy - 0.38, girderZ)
    set(b, x + dx * (run - 0.41), y - 0.93 - drop, girderZ + 0.23)
    out.beamBetween(a, b, 0.14, 0xc6804b, Material.Metal, Shape.Box, 0, 0.46)
    set(a, b.x + dx * 0.29, b.y - 0.76, b.z + 0.27)
    out.beamBetween(b, a, 0.14, 0x884728, Material.Metal, Shape.Box, 0, 0.46)
    if (caught) {
      // The peeled nose hangs on the two stirrups of THIS haunch. Both
      // roots are buried in the live plate, not in the departed slab.
      for (let s = -1; s <= 1; s += 2) {
        set(a, x - dx * 1.16, y - 0.18, girderZ + s * 1.39)
        set(b, x + dx * (run - 0.83), y - 0.82 - drop, girderZ + s * 0.38)
        out.beamBetween(a, b, 0.17, 0x9e623d, Material.Metal, Shape.Box, 0, 0.22)
        set(a, x + dx * (run - 0.36), y - 0.33 - drop, girderZ + s * 0.78)
        out.beamBetween(b, a, 0.093, 0xbc8150)
      }
    }
  } else {
    // A split along a lane exposes the cross frame, not a second main
    // girder. Leave its kink and the pulled clevis on the web.
    const shift = seed & 1 ? 1 : -1
    set(a, x - shift * 1.12, y - 0.76, girderZ)
    set(b, x, y - 0.22, z - dz * 0.36)
    out.beamBetween(a, b, 0.16, 0x94755a, Material.Metal, Shape.Box, 0, 0.23)
    set(a, x + shift * 0.52, y - 0.94, z + dz * 0.59)
    out.beamBetween(b, a, 0.14, 0x885139, Material.Metal, Shape.Box, 0, 0.19)
  }
}

// The armoured shoe sits entirely inside the existing cast end block.
// Diagonals face the arriving lane, with their low end toward the road.
function terminal(out: Batch, x: number, y: number, z: number, bank: number, side: number): void {
  const face = x + bank * 0.368
  out.box(x, y + 0.52, z, 0.69, 0.5, 0.41, 0xc5baa3)
  out.box(face - bank * 0.029, y + 0.49, z, 0.084, 0.47, 0.43, 0x373a37, Material.Rubber)
  axisAngle(set(a, 1, 0, 0), -side * 0.43, rotation)
  for (let i = 0; i < 2; i++)
    out.rotatedBox(
      face + bank * 0.015,
      y + 0.39 + i * 0.18,
      z,
      0.014,
      0.082,
      0.37,
      rotation,
      0xf8ad35,
      Material.Paint,
    )
  out.box(x - bank * 0.29, y + 0.49, z, 0.12, 0.44, 0.438, 0x747974, Material.Metal)
  // The scrape rises from the terminal into the narrowing parapet.
  axisAngle(set(a, 0, 0, 1), -bank * 0.094, rotation)
  out.rotatedBox(
    x + bank * 0.036,
    y + 0.45,
    z - side * 0.205,
    0.49,
    0.12,
    0.018,
    rotation,
    0x6b6156,
    Material.Paint,
  )
  out.rotatedBox(
    x - bank * 0.91,
    y + 0.54,
    z - side * 0.144,
    0.98,
    0.068,
    0.017,
    rotation,
    0x84766a,
    Material.Paint,
  )
}

// One slot before the movement joint. The buried catch box crosses the
// web inside the slab; only the outboard spout shows below the soffit.
function scupper(
  out: Batch,
  x: number,
  y: number,
  curb: number,
  side: number,
  joint: number,
): void {
  const throat = curb - side * 0.29
  // Silt fans back up the gutter, with the broad end against the grate.
  yawQuat(joint * Math.PI / 2, rotation)
  out.shape(
    Shape.Triangle,
    x - joint * 0.84,
    y + 0.009,
    throat,
    0.56,
    0.01,
    1.68,
    0x514945,
    Material.Road,
    rotation,
  )
  out.box(x, y + 0.006, throat, 0.94, 0.018, 0.43, 0x252829, Material.Rubber)
  for (let i = -1; i <= 1; i++)
    out.box(x + i * 0.27, y + 0.019, throat, 0.14, 0.02, 0.45, 0x777770, Material.Metal)
  const spout = curb + side * 0.93
  out.box(x, y - 0.49, spout, 0.42, 0.49, 0.31, 0x805c46, Material.Metal)
  out.box(x, y - 0.72, spout, 0.48, 0.09, 0.37, 0x9c7357, Material.Metal)
  out.box(x, y - 0.764, spout, 0.36, 0.02, 0.26, 0x282627, Material.Rubber)
}

// Flush wearing course. Paint, parapets, pipes and exposed tendons are all
// local to ONE plate, even where the run looks continuous on an intact span.
export function drawBridge(
  out: Batch,
  spec: BuildingSpec,
  ix: number,
  floor: number,
  iz: number,
  flags: number,
  brokenSides: number,
): void {
  const x = (ix + 0.5 - spec.baysX / 2) * BAY
  const z = (iz + 0.5 - spec.baysZ / 2) * BAY
  const y = (floor + 1) * STOREY
  const cracked = flags & CRACK
  const hinged = flags & SPAN_HINGE
  const worn = brokenSides || cracked || hinged
  const seed = hash32(spec.id * 65537 + iz * spec.baysX + ix)
  const bank = !ix ? -1 : ix === spec.baysX - 1 ? 1 : 0
  const finish = section[spec.district ?? 'lido']
  const steel = spec.district === 'sable'
  const viaduct = spec.district === 'crown'
  if (flags & COLUMN) {
    const toe = -PILE - spec.baseY
    const w = PILE_WIDTH
    // Stop the pile inside the cap, not through the sliding bearing.
    const height = y - 1.21 - toe
    out.box(x, toe + height / 2, z, w, height, w, steel ? 0x99978d : 0xb2ab99)
    out.box(x, toe - 0.04, z, 2.34, 0.84, 2.34, 0x716c5f)
    const tide = -1.8 - spec.baseY
    const salt = 0.23 + (seed & 7) * 0.024
    out.box(x, tide - 0.19, z, w + 0.06, 0.38 + salt * 2, w + 0.06, 0x54594c)
    // Channel marks on the outer faces of the bents framing the fairway.
    // Their elevation follows the tide datum, not the raised roadway.
    if (spec.baseY + y > 0 && Math.abs(x) < 2 * BAY && (!iz || iz === spec.baysZ - 1)) {
      const face = z + (iz ? 1 : -1) * (w / 2 + 0.015)
      out.box(x, 0.38 - spec.baseY, face, w, 1.9, 0.05, 0xeee5c9, Material.Paint)
      out.box(
        x,
        0.38 - spec.baseY,
        face,
        w,
        1.14,
        0.075,
        x < 0 ? 0x159475 : 0xcd4727,
        Material.Paint,
      )
      out.box(
        x,
        1.09 - spec.baseY,
        face,
        0.46,
        0.2,
        0.14,
        x < 0 ? 0x29ff97 : 0xff3c21,
        Material.Paint,
        worn ? 0 : 2.2,
      )
    }
    const torn = brokenSides & 4 ? -1 : brokenSides & 8 ? 1 : z < 0 ? -1 : 1
    const side = hinged ? (flags & SPAN_Z_POS ? 1 : -1) : torn
    const face = brokenSides & 1 ? -1 : brokenSides & 2 || flags & SPAN_X_POS ? 1 : -1
    const split = worn || !(flags & SLAB)
    // The cap flares back to the head of the pile, short of the fairway.
    // Keep each haunch with its own wing after the shoe yields.
    const rise = spec.baseY + y > 0 ? 0.66 : 0.28
    const inset = 0.12 + rise / 2
    for (let dir = -1; dir <= 1; dir += 2) {
      if (split && dir === side) continue
      out.shape(
        Shape.Wedge,
        x,
        y - 1.21 - inset,
        z + dir * 1.47,
        1.48,
        rise,
        1.8,
        0x918977,
        Material.Concrete,
        dir < 0 ? flareLeft : flareRight,
      )
    }
    if (split) {
      // Only the overloaded wing rotates. The heel and the pad stay
      // on the post, including when the deck tears away completely.
      const drop = (hinged || brokenSides ? 0.67 : 0.26) + (seed & 7) * 0.045
      out.box(x, y - 1.21, z - side * 0.89, 1.6, 0.3, 3.02, 0xbab098)
      const span = Math.hypot(1.86, drop)
      axisAngle(set(a, 1, 0, 0), side * Math.atan2(drop, 1.86), rotation)
      out.rotatedBox(
        x,
        y - 1.21 - drop / 2,
        z + side * 1.47,
        1.58,
        0.32,
        span,
        rotation,
        0x9d8971,
        Material.Ruin,
      )
      out.shape(
        Shape.Wedge,
        x,
        y - 1.21 - drop / 2 - (inset * 1.86) / span,
        z + side * (1.47 - (inset * drop) / span),
        1.48,
        rise,
        span - 0.06,
        0x80715f,
        Material.Ruin,
        quatMul(rotation, side < 0 ? flareLeft : flareRight, pitch),
      )
      out.shape(
        Shape.Rock,
        x + face * 0.58,
        y - 1.12,
        z + side * 0.62,
        0.86,
        0.81,
        1.05,
        0xd5b996,
        Material.Ruin,
        rotation,
      )
      set(a, x + face * 0.79, y - 1.26, z - side * 0.56)
      set(b, x + face * 0.92, y - 1.36 - drop, z + side * 2.23)
      out.beamBetween(a, b, 0.13, 0x814428)
      set(a, x + face * 0.71, y - 1.82 - drop, z + side * 2.52)
      out.beamBetween(b, a, 0.13, 0x613a2b)
    } else out.box(x, y - 1.21, z, 1.6, 0.3, 4.8, 0xafa895)
    // The sole can walk on the pad without dragging the plinth with it.
    // Keep the stack between the -0.96 flange and the original soffit.
    const shoeX = split ? x + face * 0.14 : x
    const shoeZ = split ? z + side * 0.18 : z
    out.box(x, y - 1.024, z, 1.19, 0.088, 1.56, 0x39332f, Material.Rubber)
    out.box(shoeX, y - 0.95, shoeZ, 1.47, 0.086, 1.82, split ? 0x84553f : 0x677271, Material.Metal)
    if (!(flags & SLAB)) {
      // A stripped bearing retains its cap, shear keys and anchor bolts.
      out.box(shoeX, y - 0.67, shoeZ, 1.21, 0.52, 1.39, 0x574136, Material.Metal)
      out.box(shoeX, y - 0.38, shoeZ, 1.32, 0.14, 1.56, 0x443936, Material.Ruin)
      for (let sign = -1; sign <= 1; sign += 2) {
        const u = shoeX + sign * 0.42
        out.shape(
          Shape.Rock,
          u,
          y - 0.31,
          shoeZ + sign * 0.43,
          0.81,
          0.48,
          0.89,
          0xbbaa90,
          Material.Ruin,
        )
        out.beamBetween(
          set(a, u, y - 0.47, shoeZ - sign * 0.45),
          set(b, u + sign * 0.28, y + 0.33, shoeZ - sign * 0.68),
          0.115,
          0x864727,
        )
      }
    }
  }
  if (!(flags & SLAB)) return

  const left = brokenSides & 1,
    right = brokenSides & 2
  const loadedX = flags & SPAN_X_POS ? 1 : -1
  const loadedZ = flags & SPAN_Z_POS ? 1 : -1
  const heel = ix > 0 && !left && pierRow(ix - 1, spec.baysX)
  const x0 = x - half + (left ? 0.5 + (seed & 15) * 0.032 : 0)
  const x1 = x + half - (right ? 0.5 + ((seed >>> 4) & 15) * 0.032 : 0)
  const z0 = z - half + (brokenSides & 4 ? 0.5 + ((seed >>> 8) & 15) * 0.032 : 0)
  const z1 = z + half - (brokenSides & 8 ? 0.5 + ((seed >>> 12) & 15) * 0.032 : 0)
  const cx = (x0 + x1) / 2,
    cz = (z0 + z1) / 2,
    length = x1 - x0,
    width = z1 - z0
  out.box(cx, y - (DECK + 0.074) / 2, cz, length, DECK - 0.074, width, 0x767265)
  out.box(cx, y - 0.037, cz, length, 0.074, width, worn ? 0x595651 : 0x686768, Material.Road)
  if (worn) {
    // Fold the web below the wearing course. A shoe still under this
    // bay holds its centre up; a lost seat lets the two halves sag in.
    const sag = hinged ? 0.46 : 0.17
    const centre = flags & COLUMN ? 0 : sag
    for (let dir = -1; dir <= 1; dir += 2) {
      const torn = dir < 0 ? left : right
      const run = length / 2
      const loaded = dir === loadedX
      const tip = torn ? 0.43 : centre ? 0 : sag * (loaded ? 1 : 0.3)
      const low = (centre + tip) / 2
      const span = Math.hypot(run, tip - centre)
      const u = cx + (dir * run) / 2
      axisAngle(set(a, 0, 0, 1), -dir * Math.atan2(tip - centre, run), rotation)
      out.rotatedBox(u, y - 0.59 - low, z, span, 0.64, 0.82, rotation, 0x998267, Material.Ruin)
      out.rotatedBox(u, y - 0.89 - low, z, span, 0.14, 1.14, rotation, 0x73564a, Material.Metal)
    }
    out.box(cx, y - 0.51, z, length, 0.49, 0.49, 0x695847, Material.Ruin)
  } else {
    // Crown's precast ribs run either side of the main web. The port
    // crossings expose the plate and the projecting return of its lower flange.
    const mat = steel ? Material.Metal : Material.Concrete
    out.box(cx, y - 0.57, z, length, 0.6, steel ? 0.58 : 0.82, finish.web, mat)
    out.box(cx, y - 0.89, z, length, 0.14, steel ? 1.22 : 1.06, finish.flange, mat)
  }
  // The secondary ribs stay attached to the slab, even when the web
  // folds away. The diaphragm over the seat ends at the same shear face.
  if (viaduct)
    for (let dir = -1; dir <= 1; dir += 2)
      out.box(cx, y - 0.45, z + dir * 1.7, length, 0.37, 0.46, finish.web)
  if (flags & COLUMN)
    out.box(
      x,
      y - 0.57,
      cz,
      steel ? 0.26 : 0.54,
      0.62,
      width,
      0x686154,
      steel ? Material.Metal : Material.Concrete,
    )
  // Keyed +X heel on the far side of the movement joint. Split each
  // diagonal at the bay ownership line.
  if ((flags & COLUMN && !right) || heel) {
    for (let s = -1; s <= 1; s += 2) {
      const web = z + s * (steel && !worn ? 0.36 : 0.48)
      if (heel) {
        set(a, x0, y - 0.49, web)
        set(b, x + 0.28, y - (hinged ? 1.28 : 0.88), web)
      } else {
        set(a, x + 0.51, y - 1.21, web)
        set(b, x1, y - 0.49, web)
      }
      out.beamBetween(a, b, 0.19, 0x77604e, Material.Metal, Shape.Box, 0, 0.25)
    }
  }
  // Close the box only at a landfall. The back diaphragm belongs to
  // the last plate, not to scenery embedded in the approach ramp.
  const joint = bank > 0 ? (right ? 0 : 1) : !left && pierRow(ix, spec.baysX) ? -1 : 0
  if (joint) {
    const pulled = hinged && loadedX === joint
    const seam = x + joint * (half - 0.13)
    const seat = seam - joint * 0.18
    out.box(seat, y + 0.001, cz, 0.56, 0.012, width, 0x514e4b, Material.Road)
    out.box(seam, y + 0.007, cz, pulled ? 0.26 : 0.19, 0.016, width, 0x343535, Material.Rubber)
    out.box(seam + joint * 0.093, y + 0.014, cz, 0.052, 0.02, width, 0x88877e, Material.Metal)
    out.box(
      seam - joint * (pulled ? 0.15 : 0.07),
      y + 0.018,
      cz,
      0.046,
      0.019,
      width,
      0xb3ad9e,
      Material.Metal,
    )
    if (bank) {
      out.box(seam - joint * 0.29, y - 0.62, cz, 0.59, 0.73, width - 0.22, 0x9f998c)
      out.box(seam - joint * 0.31, y - 0.94, cz, 0.76, 0.16, width - 0.13, 0xc6bca6)
    }
  }
  // Mill a single receiving lane from the steel angle to a saw cut in
  // the next panel. Crop both passes to the live limits of this plate.
  const second = spec.baysX >= 5 && (ix === 1 || ix === spec.baysX - 2)
  if (spec.baysZ >= 3 && (bank || second)) {
    const dir = ix < spec.baysX / 2 ? 1 : -1
    const lane = dir * (spec.baysZ === 3 ? 1.8 : 5.4)
    const lo = Math.max(z0, lane - 1.55),
      hi = Math.min(z1, lane + 1.55)
    if (hi > lo) {
      const start = (dir > 0 ? x0 : x1) + (bank ? dir * 0.59 : 0)
      const run = bank ? length - 0.59 : Math.min(length, dir > 0 ? 4.2 : 2.65)
      out.box(
        start + (dir * run) / 2,
        y + 0.002,
        (lo + hi) / 2,
        run,
        0.014,
        hi - lo,
        0x524f50,
        Material.Road,
      )
      if (bank) {
        for (let wheel = -1; wheel <= 1; wheel += 2) {
          const track = lane + wheel * 0.94
          if (track - 0.16 < lo || track + 0.16 > hi) continue
          const roll = run * (wheel === bank ? 0.89 : 0.63)
          out.box(start + (dir * roll) / 2, y + 0.01, track, roll, 0.012, 0.32, 0x403e3e, Material.Road)
        }
      } else {
        out.box(
          start + dir * (run - 0.06),
          y + 0.009,
          (lo + hi) / 2,
          0.12,
          0.01,
          hi - lo,
          0x39383a,
          Material.Road,
        )
      }
    }
  }
  // Unlike terrain markings these strips must never sample the seabed.
  // Keep the eight-metre dash phase through both landfalls, but crop each
  // stripe to its actual carrier so a broken joint tears the paint too.
  for (let sign = -1; sign <= 1; sign += 2) {
    const grain = sign < 0 ? seed : seed >>> 16
    const min = x0 + (left ? 0.18 + (grain & 15) * 0.063 : joint < 0 ? 0.34 : 0)
    const max = x1 - (right ? 0.18 + ((grain >>> 4) & 15) * 0.063 : joint > 0 ? 0.34 : 0)
    const stripe = sign * 0.18
    if (stripe > z0 && stripe < z1)
      out.box((min + max) / 2, y + 0.024, stripe, max - min, 0.022, 0.16, 0xe9b44c, Material.Paint)
    const divider = sign * 3.6
    if (spec.baysZ >= 3 && divider - 0.09 > z0 && divider + 0.09 < z1) {
      for (let u = Math.ceil((min - 1.775) / 8) * 8; u < max + 1.775; u += 8) {
        const start = Math.max(min, u - 1.775)
        const end = Math.min(max, u + 1.775)
        if (end <= start) continue
        out.box(
          (start + end) / 2,
          y + 0.024,
          divider,
          end - start,
          0.022,
          0.18,
          0xe9e5d8,
          Material.Paint,
        )
      }
    }
    if (iz !== (sign < 0 ? 0 : spec.baysZ - 1) || brokenSides & (sign < 0 ? 4 : 8)) continue
    const edge = z + sign * (half - 0.22)
    // A three-bay deck still needs seven metres either side of centre:
    // the outer tyre of a tanker tracks 6.52 m from the crown.
    const walk = Math.min(3, spec.baysZ - 1)
    const curb = spec.baysZ >= 3 ? z + sign * (half - walk) : edge - sign * 0.48
    const marking = curb - sign * 0.67
    if (marking > z0 && marking < z1)
      out.box((min + max) / 2, y + 0.024, marking, max - min, 0.022, 0.16, 0xe9e5d8, Material.Paint)
    const start = x0 + (left ? Math.min(length * 0.39, 1.1 + ((grain >>> 8) & 15) * 0.069) : 0)
    const end = x1 - (right ? Math.min(length * 0.39, 1.1 + ((grain >>> 12) & 15) * 0.069) : 0)
    const mid = (start + end) / 2
    if (spec.baysZ >= 3) {
      const paving = walk - 0.36
      out.box(
        cx,
        y + 0.055,
        curb + (sign * paving) / 2,
        length - 0.025,
        0.11,
        paving,
        worn ? 0x877969 : finish.walk,
      )
      out.box(mid, y + 0.067, curb + sign * 0.16, end - start, 0.134, 0.34, 0xc1b9a6)
      out.box(cx, y - 0.002, curb - sign * 0.26, length, 0.016, 0.52, 0x474648, Material.Road)
      if (joint) {
        const stop = joint < 0 ? start : end
        out.box(
          stop - joint * 0.13,
          y + 0.112,
          curb + sign * (paving / 2 + 0.17),
          0.14,
          0.018,
          paving - 0.34,
          0x685f56,
          Material.Rubber,
        )
        if (end - start > 3.15) scupper(out, stop - joint * 1.43, y, curb, sign, joint)
      }
    }
    const bent = hinged && !left && !right
    const shoe = bank && joint && !bent ? 0.68 : 0
    const open = !bank && !steel
    out.box(cx, y + 0.16, edge, length, 0.32, 0.44, joint ? 0x97907e : 0xb2ab99)
    if (open) {
      // Open over the sea, solid back at the terminals. Both rails are
      // socketed into this panel, not hung off the adjacent slab.
      if (viaduct) {
        if (x - 1.6 >= start)
          out.box(x - 1.5, y + 0.54, edge, 0.19, 0.48, 0.32, 0x575e5b, Material.Metal)
        if (x + 1.6 <= end)
          out.box(x + 1.5, y + 0.54, edge, 0.19, 0.48, 0.32, 0x575e5b, Material.Metal)
      } else {
        const post = joint ? 1.16 : 0.76
        const lo = Math.max(start, x - post),
          hi = Math.min(end, x + post)
        out.box((lo + hi) / 2, y + 0.54, edge, hi - lo, 0.48, 0.32, 0xcac0a7)
      }
      out.box(mid, y + 0.54, edge - sign * 0.09, end - start, 0.16, 0.2, finish.rail, Material.Metal)
    } else {
      out.box(mid - (bank * shoe) / 2, y + 0.54, edge, end - start - shoe, 0.48, 0.29, 0xcac1ac)
    }
    // Saw-cut repairs stay with the retained parapet. Stop the coping
    // at each cast joint, with a wider cover over a sliding end.
    if (!open && (grain & 3) === 0 && end - start > 2.5) {
      const patch = mid - 0.49
      out.box(patch, y + 0.46, edge, 1.32, 0.31, 0.324, 0xb7b2a1)
      out.box(patch - 0.21, y + 0.24, edge, 0.9, 0.19, 0.47, 0x999581)
    }
    if (bent) {
      // The continuous steel pulls out of the coping at the hinge.
      for (let dir = -1; dir <= 1; dir += 2) {
        if (open)
          out.box(x + dir * (half - 0.12), y + 0.65, edge, 0.18, 0.37, 0.28, finish.rail, Material.Metal)
        set(a, x + dir * half, y + BARRIER - 0.06, edge)
        set(b, x + loadedX * 1.42, y + BARRIER + 0.27, edge + sign * 0.43)
        out.beamBetween(a, b, 0.14, 0xb8afa0, Material.Metal, Shape.Box, 0, 0.4)
      }
    } else {
      const cover = joint ? (bank ? 0.78 : 0.24) : 0
      out.box(
        mid - joint * cover * 0.5,
        y + BARRIER - 0.06,
        edge,
        end - start - cover - 0.055,
        0.12,
        0.42,
        finish.rail,
        Material.Metal,
      )
      if (joint) {
        const cap = (joint < 0 ? start : end) - joint * cover * 0.5
        if (bank) terminal(out, cap, y, edge, bank, sign)
        out.box(cap, y + BARRIER - 0.1, edge, cover, 0.2, 0.46, 0x69716e, Material.Metal)
      }
    }
    if (joint) {
      // Exposed cover joint above the drain. The rust runs taper over
      // the flush outer faces of the kerb and the deck edge below it.
      const seam = (joint < 0 ? start : end) - joint * (bank ? 0.49 : 0.26)
      const face = edge + sign * 0.225
      const run = 0.35 + ((grain >>> 3) & 7) * 0.033
      out.shape(
        Shape.Triangle,
        seam,
        y + 0.31 - run / 2,
        face,
        0.48,
        0.01,
        run,
        0x675643,
        Material.Concrete,
        drip,
      )
      out.shape(
        Shape.Triangle,
        seam - joint * 0.25,
        y + 0.045,
        face,
        0.14,
        0.01,
        0.53,
        0x875332,
        Material.Concrete,
        drip,
      )
    }
    // Shielded amber lamps recessed in the rail over each bearing, not
    // separate scenery on uncollidable masts. No live lens on a torn bay.
    if (flags & COLUMN && !worn) {
      out.box(x, y + 0.62, edge, 0.88, 0.31, 0.39, 0x393f3f, Material.Metal)
      out.box(x, y + 0.61, edge, 0.66, 0.14, 0.43, steel ? 0xffad52 : 0xffd597, Material.Paint, 1.65)
    }
    // Boxed services form the outer shadow line. Keep the chase over
    // the pipe and cable axes, with the lower lip flush to the pipe
    // invert. Only the pulled ends below expose the individual conduits.
    const pipe = edge - sign * 0.22
    const duct = pipe - sign * 0.41
    out.box(cx, y - 0.51, pipe - sign * 0.17, length, 0.48, 0.69, finish.chase, Material.Metal)
    out.box(
      cx,
      y - 0.74,
      pipe - sign * 0.15,
      length,
      0.1,
      0.93,
      steel ? 0x756353 : 0x969381,
      Material.Metal,
    )
    const strap = joint ? x + joint * (half - (bank ? 0.84 : 0.22)) : cx
    out.box(
      strap,
      y - 0.53,
      pipe - sign * 0.17,
      joint ? 0.32 : 0.13,
      0.58,
      0.89,
      joint ? 0x87593e : 0x555651,
      Material.Metal,
    )
    if (steel) {
      for (let dir = -1; dir <= 1; dir += 2)
        out.box(
          cx + (dir * length) / 3,
          y - 0.51,
          pipe + sign * 0.22,
          0.12,
          0.49,
          0.16,
          0x59524b,
          Material.Metal,
        )
    }
    if (!left && !right) continue
    for (let dir = -1; dir <= 1; dir += 2) {
      if (!(dir < 0 ? left : right)) continue
      const stop = dir < 0 ? start : end
      const tip = dir < 0 ? x0 : x1
      // Spalled parapet with its coping bent out over the missing bay.
      out.shape(Shape.Rock, stop, y + 0.41, edge, 1.13, 0.72, 0.51, 0xbda78d, Material.Ruin)
      const kick = sign * (0.41 + ((grain >>> 2) & 7) * 0.093)
      const drop = 0.31 + ((grain >>> 10) & 7) * 0.092
      set(a, stop, y + 0.54, edge)
      set(b, tip + dir * 0.14, y + 0.54 - drop, edge + kick)
      out.beamBetween(a, b, 0.42, 0xc6aa8d, Material.Ruin, Shape.Box, 0, 0.31)
      a.y += 0.28
      b.y += 0.28
      out.beamBetween(a, b, 0.16, 0xafaa98, Material.Metal, Shape.Box, 0, 0.39)
      set(a, tip + dir * 1.07, b.y - drop * 1.48, b.z - kick * 0.31)
      out.beamBetween(b, a, 0.16, 0x775d4e, Material.Metal, Shape.Box, 0, 0.34)
      if (spec.baysZ >= 3) {
        out.shape(
          Shape.Rock,
          stop,
          y + 0.066,
          curb + sign * 0.21,
          1.18,
          0.31,
          0.67,
          0xc5b29b,
          Material.Ruin,
        )
      }
      const sag = 0.74 + ((grain >>> 6) & 15) * 0.077
      set(a, tip - dir * 0.11, y - 0.62, pipe)
      set(b, tip + dir * 1.14, y - sag, pipe + sign * 0.23)
      out.beamBetween(a, b, 0.32, 0x41504e)
      // Trace the bore along the actual shear angle. Only the flexible
      // cable loops down; both services stay rooted on this side.
      set(a, b.x + (b.x - a.x) * 0.02, b.y + (b.y - a.y) * 0.02, b.z + (b.z - a.z) * 0.02)
      out.beamBetween(b, a, 0.24, 0x292724, Material.Rubber)
      set(a, tip - dir * 0.09, y - 0.54, duct)
      set(b, tip + dir * 0.65, y - sag * 0.77 - 0.27, duct - sign * 0.18)
      out.beamBetween(a, b, 0.16, 0x99633b)
      set(a, b.x + dir * 0.32, b.y - sag * 0.74, b.z + sign * 0.48)
      out.beamBetween(b, a, 0.094, 0x41332b)
    }
  }
  if (worn) {
    // Distress starts over the loaded web and runs out toward the
    // twisting side. The wearing course stays on its collision plate.
    const u = cx + (hinged ? loadedX * length * 0.18 : 0)
    // Bound the projection on both axes. With two sheared ends the
    // remaining length can be much shorter than the lane is wide.
    const across = width - 0.1
    const slope = Math.min(
      0.13 + (seed >>> 28) * 0.021,
      (length - 2 * Math.abs(u - cx) - 0.19) / across,
    )
    const skew = (hinged ? loadedX * loadedZ : seed & 1 ? 1 : -1) * Math.atan(slope)
    yawQuat(skew, rotation)
    out.rotatedBox(
      u,
      y + 0.031,
      cz,
      hinged ? 0.17 : 0.074,
      0.024,
      across * Math.sqrt(1 + slope * slope),
      rotation,
      0x262523,
      Material.Ruin,
    )
    if (hinged) {
      const branch = Math.min(width * 0.4, length * 0.41)
      yawQuat(-loadedX * loadedZ * 0.76, rotation)
      out.rotatedBox(
        u + loadedX * branch * 0.344,
        y + 0.032,
        cz + loadedZ * branch * 0.362,
        0.098,
        0.025,
        branch,
        rotation,
        0x332d29,
        Material.Ruin,
      )
    }
  }
  for (let side = 0; side < 4; side++) {
    if (!(brokenSides & (1 << side))) continue
    const u = side === 0 ? x0 : side === 1 ? x1 : cx
    const v = side === 2 ? z0 : side === 3 ? z1 : cz
    const caught =
      (side === 1 && heel) || (side < 2 && !!(flags & COLUMN) && (side ? 1 : -1) === loadedX)
    tornEdge(out, side, seed + side * 7, u, y, v, side < 2 ? width : length, z, caught)
  }
}
