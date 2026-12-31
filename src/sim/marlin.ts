import { axisAngle, hash32, quatMul, set, v3, yawQuat } from '../core/math'
import { contactFinish, Material, Shape, UNPOWERED_GLASS } from '../core/scene'
import type { Batch } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec } from '../core/world'
import { arcade, cornerShade, frontage, Front, finishes, facade, parking } from './bay-styles'
import { drawBridge } from './bridge'
import { splitLight } from './glazing'
import {
  civicFace, civicFinish, civicRail, cutReturn, exchangeUse, officeStock, officeTenant,
  openedHead, podiumHeight, resortStock, suiteStock,
} from './civic'
import {
  faces,
  faceBox,
  isMarlin,
  room,
  roof,
  roofMembrane,
  sign,
  split,
  visitPlant,
} from './hotel-detail'
import { buildingPlan, stairIndex } from './elevation'
import type { Face, RoofPlant } from './hotel-detail'
import { drawIndustry } from './industry'
import { COLUMN, CRACK, DECK, EXPOSED, GLASS, INTERIOR, SLAB, STRIPPED, type Bay } from './support'
import { Fit, furnished } from './tenancy'

const HALF = BAY / 2
const SOFFIT = STOREY - DECK
const WINDOW = HALF - 1.34
const RAIL = HALF - 0.16
export const trims = [0xe4d9c5, 0xe9dfcc, 0xe6dccb, 0xe7ded0] as const
export const panes = [0x21676f, 0x3b898c, 0x2b636b, 0x44958c, 0x245f6d, 0x298789, 0x285a64, 0x578f8d] as const
const ALLOY = 0xbec6c3

// Quarter-circle chords match the sixteen-sided turned slab. Only the
// outboard quadrant is glazed: there is a usable room behind the curve.
const arc = Array.from({ length: 4 }, (_, i) => {
  const angle = ((i + 0.5) * Math.PI) / 8
  return {
    x: Math.cos(angle),
    z: Math.sin(angle),
    left: yawQuat(Math.PI / 2 - angle),
    right: yawQuat(angle - Math.PI / 2),
  }
})
const chord = 2 * Math.tan(Math.PI / 16)
const high = v3(),
  low = v3()
// Slab breaks towards local +X. The wedge tapers towards +Z; turn it
// upside down to keep the screed horizontal over a sheared underside.
const cutTurns = faces.map((f) => yawQuat(Math.atan2(f.nz, f.nx)))
const invert = axisAngle(v3(0, 0, 1), Math.PI)
const shearTurns = faces.map((f) => yawQuat(Math.atan2(-f.nx, f.nz)))
const lipTurns = shearTurns.map((turn) => quatMul(turn, invert))
const tornX = axisAngle(v3(0, 0, 1), -Math.PI / 2)
const tornZ = quatMul(yawQuat(Math.PI / 2), tornX)

// Fold a surviving length of facing down along its tangent. The thin cap
// follows the same slope; neither member continues across the open seam.
function bentSill(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  run: number,
  drop: number,
  h: number,
  stone: number,
  trim: number,
): void {
  set(high, x + f.nz * u, y, z - f.nx * u)
  set(low, high.x + f.nz * run, y - drop, high.z - f.nx * run)
  out.beamBetween(high, low, f.nx ? 0.26 : h, stone, Material.Ruin, Shape.Box, 0, f.nx ? h : 0.26)
  const rise = ((h * 0.5 + 0.026) * Math.hypot(run, drop)) / Math.abs(run)
  high.y += rise
  low.y += rise
  out.beamBetween(
    high,
    low,
    f.nx ? 0.29 : 0.085,
    trim,
    Material.Metal,
    Shape.Box,
    0,
    f.nx ? 0.085 : 0.29,
  )
}

function bite(seed: number, face: number, top: boolean): number {
  return 0.39 + ((seed >>> (face * 4)) & 15) * (top ? 0.017 : 0.047)
}

const HOOK_ROOT = 0.22
const WEB_BAR = 0.31

// All cut details use the original bay tangent, even when a second cut
// moves the middle of the surviving edge. Positive r is into the gap.
function hook(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  reach: number,
  drop: number,
  gauge: number,
): void {
  x += f.nz * u
  z -= f.nx * u
  set(high, x - f.nx * HOOK_ROOT, y, z - f.nz * HOOK_ROOT)
  set(low, x + f.nx * reach, y - drop, z + f.nz * reach)
  out.beamBetween(high, low, gauge, 0xac643d, Material.Metal, Shape.Box)
  const back = reach * 0.47
  set(high, x + f.nx * back, low.y - 0.22 - drop * 0.46, z + f.nz * back)
  out.beamBetween(low, high, gauge * 0.92, 0x6b3828, Material.Metal, Shape.Box)
}

// The downstand's last stirrup follows the exposed longitudinal bar.
// Seat its bottom leg under the inclined shank, not in the gap between
// hook and concrete. Both uprights still develop inside this deck.
function stirrup(
  out: Batch,
  f: Face,
  x: number,
  soffit: number,
  z: number,
  reach: number,
  drop: number,
  gauge: number,
): void {
  const wire = 0.034
  const run = reach + HOOK_ROOT
  const offset = (gauge + wire) / (2 * Math.hypot(run, drop))
  const r = 0.8 * run - HOOK_ROOT - drop * offset
  const y = soffit - WEB_BAR - 0.8 * drop - run * offset
  const px = x + f.nx * r, pz = z + f.nz * r
  for (let side = -1; side <= 1; side += 2) {
    const dx = side * f.nz * 0.2, dz = -side * f.nx * 0.2
    set(high, x + dx - f.nx * 0.12, soffit + 0.12, z + dz - f.nz * 0.12)
    set(low, px + dx, y, pz + dz)
    out.beamBetween(high, low, wire, 0x804932, Material.Metal, Shape.Box)
  }
  set(high, px - f.nz * 0.2, y, pz + f.nx * 0.2)
  out.beamBetween(low, high, wire, 0x683e2c, Material.Metal, Shape.Box)
}

// The armoured lead pulls out along the chase, then kinks under the
// weight of its cut tail. Stay on this side of the joint even at full sag.
function lead(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  reach: number,
  drop: number,
  drift: number,
): void {
  set(high, x + f.nz * u, y, z - f.nx * u)
  set(low, high.x + f.nx * reach, y - drop * 0.35, high.z + f.nz * reach)
  out.beamBetween(high, low, 0.086, 0x384347, Material.Rubber, Shape.Box)
  set(high, low.x + f.nz * drift, y - drop, low.z - f.nx * drift)
  out.beamBetween(low, high, 0.072, 0xb65d36, Material.Metal, Shape.Box)
  set(low, high.x - f.nz * drift * 0.34, high.y - 0.26, high.z + f.nx * drift * 0.34)
  out.beamBetween(high, low, 0.049, 0xe6aa67, Material.Metal, Shape.Box)
}

// A peeled facade leaves the other end of the sill's fixing line exposed.
// Both the cleat and the loose return are embedded in the clipped plate,
// never the shed frame or a neighbouring rail.
function peelFixing(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  run: number,
  seed: number,
  demand: number,
): void {
  const metal = Material.Metal
  const reach = 0.31 + ((seed >>> 4) & 7) * 0.054
  const drop = 0.44 + demand * 0.73 + ((seed >>> 7) & 7) * 0.11
  if (seed & 1) {
    // Bent cast-in ties, still bound together by the transverse bar.
    // The broken cover remains only at the foot of the pair.
    const next = u + run * 0.46
    const end = reach * 0.77
    // Sometimes the cover comes away with the transverse steel. Centre
    // that plug ON the low bar, not out at the old wall line.
    const caught = !!(seed & 2)
    const center = caught ? (u + next) / 2 : u
    const r = caught ? (reach + end) / 2 : 0
    out.shape(
      caught ? Shape.Rock : Shape.Slab,
      x + f.nz * center + f.nx * r,
      y - (caught ? drop * 0.52 : 0.09),
      z - f.nx * center + f.nz * r,
      caught ? 0.38 : reach,
      caught ? 0.43 : 0.25,
      Math.abs(run) * (caught ? 0.39 : 0.64),
      caught ? 0xb6a998 : 0x90785f,
      Material.Ruin,
      cutTurns[31 - Math.clz32(f.bit)],
    )
    hook(out, f, x, y, z, u, reach, drop * 0.4, 0.078)
    set(high, x + f.nz * next - f.nx * 0.18, y, z - f.nx * next - f.nz * 0.18)
    set(low, x + f.nz * next + f.nx * end, y - drop * 0.64, z - f.nx * next + f.nz * end)
    out.beamBetween(high, low, 0.071, 0x905234, metal, Shape.Box)
    set(high, x + f.nz * u + f.nx * reach, y - drop * 0.4, z - f.nx * u + f.nz * reach)
    out.beamBetween(low, high, 0.062, 0x713d2b, metal, Shape.Box)
    return
  }
  // Gasketed tray wrenched down on one hanger. The feeder either tears
  // free at the other shoe or hangs in a slack loop between both sockets.
  const soffit = y - DECK / 2
  faceBox(out, f, x, soffit - 0.06, z, u, -0.18, 0.34, 0.19, 0.53, 0x435052, metal)
  set(high, x + f.nz * u, soffit, z - f.nx * u)
  set(low, high.x + f.nz * run * 0.67, soffit - drop, high.z - f.nx * run * 0.67)
  out.beamBetween(high, low, f.nx ? 0.38 : 0.13, ALLOY, metal, Shape.Box, 0, f.nx ? 0.13 : 0.38)
  if (seed & 2) {
    lead(out, f, x, soffit - 0.08, z, u, reach, drop + 0.58, run * 0.24)
    return
  }
  const wire = 0x393a37
  set(high, low.x + f.nz * run * 0.17, low.y - 0.23, low.z - f.nx * run * 0.17)
  out.beamBetween(low, high, 0.068, wire, Material.Rubber, Shape.Box)
  set(low, x + f.nz * (u + run), high.y + 0.29, z - f.nx * (u + run))
  out.beamBetween(high, low, 0.068, wire, Material.Rubber, Shape.Box)
  set(high, low.x - f.nx * 0.19, soffit + 0.08, low.z - f.nz * 0.19)
  out.beamBetween(low, high, 0.068, wire, Material.Rubber, Shape.Box)
}

// A supply duct meets its opposite socket across the joint. The jacket
// pulls back further than the insulation; the torn control lead hangs off
// the rim. Leave the inner 1.5 m for posts, partitions and crossing runs.
function throat(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  u: number,
  gap: number,
  side: number,
  drop: number,
): void {
  const length = HALF - gap - 1.5
  const end = gap * 0.37
  faceBox(out, f, x, y - 0.19, z, u, -length / 2, 0.78, 0.42, length, ALLOY, Material.Metal)
  faceBox(out, f, x, y - 0.2, z, u, end / 2 - 0.03, 0.7, 0.36, end + 0.06, 0xdfa44d, Material.Ruin)
  faceBox(out, f, x, y - 0.2, z, u, end, 0.54, 0.24, 0.035, 0x14262a, Material.Metal)
  lead(out, f, x, y - 0.33, z, u + side * 0.35, end + 0.09, drop * 2.1, side * 0.22)
}

// Prefer the door on the lower-address side when two rooms back onto
// each other. The branch crosses over the same jamb on both sides. A
// transverse cut through a blank party wall has no electrical socket.
function entryFeed(spec: BuildingSpec, ix: number, iz: number, floor: number, f: Face): number {
  const sign = f.nx + f.nz
  const ax = ix + Math.min(0, f.nx)
  const az = iz + Math.min(0, f.nz)
  const dx = Math.abs(f.nx),
    dz = Math.abs(f.nz)
  const a = roomFront(spec, ax, az)
  const lower = a.nx === -dx && a.nz === -dz
  const bx = lower ? ax : ax + dx,
    bz = lower ? az : az + dz
  if (!lower) {
    const b = roomFront(spec, bx, bz)
    if (b.nx !== dx || b.nz !== dz) return 0
  }
  const seed = hash32(Math.imul(spec.id, 0x9e3779b9) ^ (bx << 8) ^ bz ^ (floor << 16))
  const corner = (bx === 0 || bx === spec.baysX - 1) && (bz === 0 || bz === spec.baysZ - 1)
  return sign * (lower ? 1 : -1) * (seed & 1 ? 1 : -1) * (corner ? 0.66 : 1.68)
}

function releasedEdge(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  start: number,
  end: number,
  gap: number,
  seed: number,
  demand: number,
  girder: boolean,
  duct: number,
  feed: number,
  header: boolean,
  sprinkler: boolean,
): void {
  const index = 31 - Math.clz32(f.bit)
  const sign = f.nx + f.nz
  const side = sign * (seed & 1 ? 1 : -1)
  const soffit = y - DECK / 2
  const span = end - start
  const split = (start + end) / 2 + side * span * (0.08 + ((seed >>> 1) & 7) * 0.018)
  // Break the shoulders either side of the chase. Even a deep plug of
  // crushed cover must not occupy the duct or bury its exposed throat.
  const chase = duct || feed || (sprinkler ? f.nx * 0.53 : split)
  const clearance = duct ? 0.42 : feed ? 0.15 : sprinkler ? 0.13 : 0
  const wide = end - chase > chase - start ? 1 : 0
  for (let i = 0; i < 2; i++) {
    let a = i ? chase + clearance : start
    const b = i ? end : chase - clearance
    // One short shear key on the wide shoulder; the adjacent exposed
    // aggregate recedes under the finish. Both roots lap the solid deck.
    const pieces = i === wide && b - a > 1.9 ? 2 : 1
    for (let k = 0; k < pieces; k++) {
      const next = k + 1 === pieces ? b : a + (b - a) * (0.29 + ((seed >>> 15) & 7) * 0.055)
      const u = (a + next) / 2
      const key = i === wide && (pieces === 1 || k === (seed & 1))
      const crushed = !key && demand > 0.5 && i === wide
      const depth = 0.22 + gap * (key ? 0.88 : crushed ? 0.32 : 0.55)
      const r = depth / 2 - 0.22
      const h = DECK - 0.05 + (crushed ? demand * 0.24 : key ? 0.09 : 0)
      out.shape(
        crushed ? Shape.Rock : Shape.Slab,
        x + f.nz * u + f.nx * r,
        y + DECK / 2 - h / 2 - (key ? 0.033 : 0.056),
        z - f.nx * u + f.nz * r,
        depth,
        h,
        next - a,
        key ? 0xab9d89 : crushed ? 0x655347 : 0x827663,
        Material.Ruin,
        cutTurns[index],
      )
      a = next
    }
  }
  // The screed tears off over a downstand. The inclined compression
  // remnant overlaps the web and leaves the low longitudinal steel bare.
  const r = gap * 0.33 - 0.11
  out.shape(
    girder ? Shape.Wedge : Shape.Slab,
    x + f.nz * (girder ? 0 : split) + f.nx * r,
    girder ? soffit - 0.2 : y + DECK / 2 - 0.045,
    z - f.nx * (girder ? 0 : split) + f.nz * r,
    girder ? 0.55 : gap * 0.66 + 0.22,
    girder ? 0.48 : 0.074,
    girder ? gap * 0.66 + 0.22 : span * (0.39 + ((seed >>> 4) & 7) * 0.025),
    girder ? 0x796857 : 0xe2d1b9,
    Material.Ruin,
    girder ? lipTurns[index] : cutTurns[index],
  )

  const drop = 0.18 + demand * 0.28 + ((seed >>> 8) & 7) * 0.034
  const gauge = 0.059 + demand * 0.032
  // A service chase removes a strip of slab but passes BESIDE the web.
  if (girder) {
    const reach = gap * 0.84
    hook(out, f, x, soffit - WEB_BAR, z, -0.14 * side, reach, drop, gauge)
    stirrup(out, f, x, soffit, z, reach, drop, gauge)
  }
  if (duct) {
    throat(out, f, x, soffit, z, duct, gap, side, 0.17 + drop * 0.69)
    return
  }
  const bar = feed ? -Math.sign(feed) * 0.64 : split
  if (!girder) hook(out, f, x, y - 0.054, z, bar, gap * 0.84, drop, gauge)
  if (feed) {
    // Take the branch right to its own lintel. On the receiving side
    // stop short of transverse conduits (1.68 m plus half a tray).
    const length = HALF - gap - (header ? 1.46 : 1.84)
    faceBox(
      out,
      f,
      x,
      soffit - 0.09,
      z,
      feed,
      -length / 2,
      0.23,
      0.2,
      length,
      0x485258,
      Material.Metal,
    )
    lead(out, f, x, soffit - 0.13, z, feed, gap * 0.54, 0.42 + drop * 1.68, -Math.sign(feed) * 0.31)
  } else if (sprinkler) {
    room(out, x, y + DECK / 2 - STOREY, z, seed, f.bit, true, false, true)
  } else if (!girder) {
    const next = split - side * (0.19 + ((seed >>> 12) & 3) * 0.12)
    hook(out, f, x, y + 0.04, z, next, gap * 0.62, drop * 0.61, gauge)
  }
}

function ceiling(
  out: Batch,
  spec: BuildingSpec,
  ix: number,
  floor: number,
  iz: number,
  x: number,
  y: number,
  z: number,
  exterior: number,
  torn: number,
  flags: number,
  round: boolean,
  stair: boolean,
  style: Front,
  color: number,
  seed: number,
  ramp: number,
  trim: number,
  setback: number,
): void {
  const cuts = torn & ~exterior
  const top = floor === spec.floors - 1
  const garage = style === Front.Garage
  const notch = ix > 0 && ix < 4 ? ramp : 0
  const left = exterior & 1 ? setback : cuts & 1 ? bite(seed, 0, top) : 0
  const right = exterior & 2 ? setback : cuts & 2 ? bite(seed, 1, top) : 0
  const north = Math.max(-notch, exterior & 4 ? setback : cuts & 4 ? bite(seed, 2, top) : 0)
  const south = Math.max(
    notch,
    stair ? 0.32 : exterior & 8 ? setback : cuts & 8 ? bite(seed, 3, top) : 0,
  )
  const w = BAY - left - right,
    d = BAY - north - south
  const cx = x + (left - right) / 2,
    cz = z + (north - south) / 2
  const mat = top ? Material.Roof : Material.Concrete
  if (garage) out.box(cx, y - DECK / 2 - 0.19, z, w, 0.39, 0.57, 0x544e47)
  if (torn) {
    // A peeled wall reveals the beam ACROSS the opening. A severed
    // diaphragm exposes the end of the beam running INTO the break.
    // Stop at the last column on a perimeter; the balcony is a plate.
    const framed = !garage && !!(flags & COLUMN)
    const peeled = torn & exterior
    if (framed && (cuts & 3 || peeled & 12)) {
      const a = exterior & 1 ? -0.3 : left - HALF
      const b = exterior & 2 ? 0.3 : HALF - right
      out.box(x + (a + b) / 2, y - DECK / 2 - 0.18, z, b - a, 0.4, 0.55, 0x9c8d77)
    }
    if (framed && (cuts & 12 || peeled & 3)) {
      const a = exterior & 4 ? -0.3 : north - HALF
      const b = exterior & 8 ? 0.3 : HALF - south
      out.box(x, y - DECK / 2 - 0.16, z + (a + b) / 2, 0.55, 0.36, b - a, 0xaa9982)
    }
    // Course count is the tributary design load used in Bay.ratedLoad;
    // the bake also knows which bearing has cracked or gone into a knee.
    const demand =
      (flags & COLUMN ? (flags & CRACK ? 0.34 : 0) : 0.55) +
      (0.45 * (spec.floors - floor)) / spec.floors
    for (let i = 0; i < faces.length; i++) {
      const f = faces[i]
      if (!(torn & f.bit) || f.nz * notch > 0) continue
      const gap = i === 0 ? left : i === 1 ? right : i === 2 ? north : south
      const px = x + f.nx * (HALF - gap),
        pz = z + f.nz * (HALF - gap)
      const mid = (cx - x) * f.nz - (cz - z) * f.nx
      const half = (f.nx ? d : w) / 2
      if (exterior & f.bit) {
        // A shed wall leaves the deck whole. Only its own straight
        // return has a bent anchorage, never the quadrant round the turn.
        const fold = round ? f.nz * Math.sign(x) - f.nx * Math.sign(z) : 0
        const span = fold ? half : 2 * half
        const side = seed & (16 << i) ? 1 : -1
        const center = mid - (fold * half) / 2
        const bits = hash32(seed ^ f.bit)
        const run = -side * span * (0.24 + ((bits >>> 10) & 7) * 0.024)
        const drop = 0.31 + demand * 0.37 + ((seed >>> (4 * i)) & 7) * 0.087
        const u = center + side * span * 0.36
        if (bits & 8) {
          // Sometimes the trim stays pinned and only the backing tears.
          // The slab's straight -X edge slots into the underside of the cap.
          const at = u + run * 0.42
          faceBox(out, f, px, y, pz, at, 0, Math.abs(run), 0.15, 0.31, trim, Material.Metal)
          out.shape(
            Shape.Slab,
            px + f.nz * at + f.nx * 0.064,
            y - drop / 2,
            pz - f.nx * at + f.nz * 0.064,
            drop,
            0.146,
            Math.abs(run) * 0.84,
            0xc7b99f,
            Material.Ruin,
            f.nx ? tornX : tornZ,
          )
        } else {
          bentSill(out, f, px - f.nx * 0.07, y - 0.04, pz - f.nz * 0.07, u, run, drop,
            0.26, 0xd8cbb7, trim)
        }
        // Keep these sockets in the central 3.81 m even on an intact
        // edge. A later transverse bite must not slide either anchorage.
        const socket = fold ? -fold * 1.08 - side * 0.57 : -side * 1.65
        peelFixing(out, f, px, y, pz, socket, side * (fold ? 0.88 : 1.47), bits, demand)
        continue
      }
      const ax = ix + Math.min(0, f.nx),
        az = iz + Math.min(0, f.nz)
      const joint = hash32(
        Math.imul(spec.id, 0x9e3779b9) ^
          (floor << 16) ^
          (ax << 8) ^
          az ^
          (f.nx ? 0x1000000 : 0x2000000),
      )
      // Main across the corridor, return through the stair stack. A
      // compact building without stairs has only the horizontal run.
      const trunk = !garage && (f.nx ? iz === spec.baysZ >> 1 : ix === stairIndex(spec))
      const duct = trunk ? (f.nz - f.nx) * (style === Front.Fins ? -1.04 : 1.04) : 0
      const feed = garage || trunk ? 0 : entryFeed(spec, ix, iz, floor, f)
      const front = feed ? roomFront(spec, ix, iz) : undefined
      const header = !!front && front.nx === -f.nx && front.nz === -f.nz
      const girder = framed || (garage && !!f.nx)
      // The two landings have whole plates, but the facing edge of
      // each still borders a half-width ramp. Clip both sockets alike.
      const channel = girder && ax < 4 ? ramp : 0
      const start = channel * f.nx > 0 ? Math.abs(channel) - HALF : mid - half
      const end = channel * f.nx < 0 ? HALF - Math.abs(channel) : mid + half
      releasedEdge(
        out,
        f,
        px,
        y,
        pz,
        start,
        end,
        gap,
        joint,
        demand,
        girder,
        duct,
        feed,
        header,
        garage && girder && !channel,
      )
    }
  }
  if (!round) {
    out.box(cx, y, cz, w, DECK, d, color, mat)
    return
  }
  const sx = exterior & 2 ? 1 : -1
  const sz = exterior & 8 ? 1 : -1
  out.box(cx, y, cz - (sz * d) / 4, w, DECK, d / 2, color, mat)
  out.box(cx - (sx * w) / 4, y, cz + (sz * d) / 4, w / 2, DECK, d / 2, color, mat)
  // Recess the circular infill a few mm so its caps can't fight the returns.
  out.shape(Shape.Cylinder, cx, y, cz, w, DECK - 0.012, d, color, mat)
}

function stairWall(
  out: Batch,
  x: number,
  y: number,
  z: number,
  color: number,
  glass: boolean,
): void {
  // Limestone cheeks tie the fluted silver stair screen back to the rooms.
  for (let i = -1; i <= 1; i += 2) {
    out.box(x + i * 2.405, y + STOREY / 2, z + 2.23, 1.19, STOREY, 1.53, color)
    out.box(x + i * 1.68, y + STOREY / 2, z + 2.86, 0.29, STOREY, 0.32, ALLOY, Material.Metal)
    out.box(x + i * 0.78, y + STOREY / 2, z + 2.87, 0.15, STOREY, 0.22, ALLOY, Material.Metal)
  }
  if (glass) out.box(x, y + STOREY / 2, z + 2.74, 3.62, STOREY, 0.15, 0x245064, Material.Glass)
  out.box(x, y + STOREY / 2, z + 2.86, 0.19, STOREY, 0.25, ALLOY, Material.Metal)
  out.box(x, y + SOFFIT, z + 2.83, 3.6, 0.17, 0.22, 0x889796, Material.Metal)
}

function roundedEnd(
  out: Batch,
  x: number,
  y: number,
  z: number,
  exterior: number,
  height: number,
  stone: number,
  tint: number,
  lostGlass: number,
  torn: number,
): void {
  const sx = exterior & 2 ? 1 : -1
  const sz = exterior & 8 ? 1 : -1
  for (let j = 0; j < arc.length; j++) {
    // Each straight return carries its adjoining pair of curved panels.
    const returnFace = exterior & (j < 2 ? 3 : 12)
    if (torn & returnFace) continue
    const p = arc[j]
    const turn = sx === sz ? p.right : p.left
    const nx = sx * p.x,
      nz = sz * p.z
    const r = RAIL - 0.065
    out.rotatedBox(
      x + nx * r,
      y + SOFFIT - 0.04 + height / 2,
      z + nz * r,
      (r + 0.15) * chord,
      height,
      0.29,
      turn,
      stone,
    )
    if (!(lostGlass & returnFace))
      out.rotatedBox(
        x + nx * WINDOW,
        y + SOFFIT / 2,
        z + nz * WINDOW,
        (WINDOW + 0.08) * chord,
        SOFFIT + 0.03,
        0.12,
        turn,
        tint,
        Material.Glass,
      )
  }
}

function ribbon(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  fold: number,
  height: number,
  flags: number,
  stone: number,
  tint: number,
  glazed: boolean,
  torn: number,
  seed: number,
  top: boolean,
  spec: BuildingSpec,
): void {
  const width = fold ? HALF : BAY
  const u = (-fold * HALF) / 2
  const mid = y + SOFFIT / 2
  const sill = y + SOFFIT - 0.04 + height / 2
  let start = u - width / 2,
    end = u + width / 2
  if (torn) {
    // A lateral joint can part while this face and its recessed glazing
    // still exist. Only the outer cantilever loses its straight return.
    const left = f.nz > 0 ? 1 : f.nz < 0 ? 2 : f.nx > 0 ? 8 : 4
    const right = left === 1 ? 2 : left === 2 ? 1 : left === 4 ? 8 : 4
    for (let side = -1; side <= 1; side += 2) {
      const bit = side < 0 ? left : right
      if (side === fold || !(torn & bit)) continue
      const gap = bite(seed, 31 - Math.clz32(bit), top)
      if (side < 0) start += gap
      else end -= gap
      bentSill(
        out,
        f,
        x + f.nx * RAIL,
        sill - height * 0.1,
        z + f.nz * RAIL,
        side * (HALF - gap - 0.2),
        side * (0.2 + gap * 0.49),
        Math.min(height * 0.58, 0.4 + gap * 0.28),
        Math.min(height * 0.56, gap * 0.82),
        stone,
        0xb0af9d,
      )
    }
  }
  const center = (start + end) / 2
  faceBox(out, f, x, sill, z, center, RAIL, end - start, height, 0.28, stone)
  if (flags & CRACK) split(out, f, x, y + SOFFIT, z, center, RAIL + 0.14, height - 0.08)
  const floor = Math.round(y / STOREY)
  const suites = floor >= 2 && isMarlin(spec)
  const service = suites && f.nz < 0 && x === 0
  if (glazed)
    faceBox(
      out,
      f,
      x,
      mid,
      z,
      center,
      WINDOW,
      end - start,
      SOFFIT,
      0.12,
      service ? 0x203337 : tint,
      Material.Glass,
      service ? UNPOWERED_GLASS : 0,
    )
  const jamb = fold ? -fold * 0.11 : -HALF + 0.11
  if (fold || start === -HALF)
    faceBox(out, f, x, mid, z, jamb, WINDOW + 0.09, 0.22, SOFFIT, 0.28, ALLOY, Material.Metal)
  if (y === 0 && !fold && start === -HALF && end === HALF) {
    arcade(out, f, x, z, 0x467472, true, seed, flags)
  } else {
    const tier = (floor + 1) >> 1
    const brow = suites && !fold && !service && (top || height > 1.1 || floor % 6 === 0)
    if (fold && suites) {
      cornerShade(out, f, x, y, z, spec.yaw, fold, tier + (x < 0 ? 2 : 0),
        0x458d87, flags, hash32(seed ^ f.bit))
    } else {
      // Keep the long eyebrows on the transfer floors. In between,
      // replace the repeated transom with a recessed sliding screen
      // on the clear half of some suites. It leaves with its own wall.
      const shutter = suites && !fold && !service && !brow && glazed &&
        flags & COLUMN && !(flags & INTERIOR) && (seed & 15) >= 10
      if (shutter) {
        const w = Math.min(1.43 + ((seed >>> 6) & 7) * 0.29, end - center)
        faceBox(out, f, x, mid, z, end - w / 2, 1.79, w, SOFFIT, 0.13,
          tier & 1 ? 0xb78c5f : 0x408583, Material.Wood)
      } else {
        faceBox(
          out,
          f,
          x,
          y + SOFFIT - 0.13,
          z,
          center,
          brow ? 2.55 : WINDOW + 0.09,
          end - start,
          0.28,
          brow ? 1.94 : 0.23,
          brow ? 0x4e8c84 : 0x20383b,
          Material.Metal,
        )
      }
    }
    if (!fold) {
      // Balcony coping and a brushed bronze room divider recessed behind it.
      faceBox(
        out,
        f,
        x,
        y + SOFFIT + height - 0.06,
        z,
        center,
        RAIL,
        end - start,
        0.09,
        0.32,
        0xb0af9d,
        Material.Metal,
        contactFinish(3 + (31 - Math.clz32(f.bit)), seed),
      )
      if (service) {
        // Rear linen riser under the mechanical penthouse. The weather
        // fins are carried by the shaft, never by a detachable glass sheet.
        faceBox(out, f, x, mid, z, -0.98, 2.25, 1.72, SOFFIT, 1.34, 0xc2b59f, Material.Stone)
        for (let i = 0; i < 3; i++)
          faceBox(
            out,
            f,
            x,
            y + SOFFIT - 0.34 - i * 0.53,
            z,
            0.81,
            2.41,
            2.13,
            0.17,
            0.98,
            i ? 0x89928b : ALLOY,
            Material.Metal,
          )
      } else if (start === -HALF) {
        const wide = suites && f.nz > 0 && x > 0 && tier % 3 === 1
        // In the refurbished suites the sun screen slides on the same
        // lintel as the divider. Its free edge never relies on a party wall.
        const blind = suites && !wide && !(flags & (GLASS | INTERIOR)) && (seed & 15) < 4
        const span = blind ? 1.65 + ((seed >>> 7) & 3) * 0.47 : wide ? 1.23 : 0.18
        faceBox(
          out,
          f,
          x,
          mid,
          z,
          (blind ? -2.45 : -HALF) + span / 2,
          blind ? 1.92 : 2.17,
          span,
          SOFFIT,
          blind ? 0.22 : 0.87,
          blind ? (seed & 64 ? 0xd0b288 : 0x51918b) : wide ? 0xb77a52 : 0xa08a6f,
          blind ? Material.Wood : Material.Metal,
        )
      }
      if (suites && !top && !service && !(flags & (GLASS | INTERIOR)) && (seed & 7) === 1) {
        // Folded bath linen straddles this length of coping. Both hems
        // go with it if the return parts or the slab rolls over.
        const rack = center + (seed & 8 ? 0.69 : -0.69)
        const lip = y + SOFFIT + height
        faceBox(out, f, x, lip - 0.01, z, rack, RAIL, 1.12, 0.09, 0.48, 0xffebcc, Material.Paint)
        faceBox(
          out,
          f,
          x,
          lip - 0.36,
          z,
          rack,
          RAIL + 0.2,
          1.12,
          0.73,
          0.08,
          f.nx ? 0x49a7a5 : 0xd66a47,
          Material.Paint,
        )
      }
    }
  }
  if (flags & GLASS) {
    const count = fold ? 1 : 2
    for (let i = 1; i <= count; i++) {
      faceBox(
        out,
        f,
        x,
        mid,
        z,
        u + width * (i / (count + 1) - 0.5),
        WINDOW + 0.07,
        0.15,
        SOFFIT,
        0.17,
        0xa1b3ad,
        Material.Metal,
      )
    }
    faceBox(
      out,
      f,
      x,
      y + 2.41,
      z,
      center,
      WINDOW + 0.07,
      end - start,
      0.12,
      0.19,
      ALLOY,
      Material.Metal,
    )
  }
}

// Pick the room's aspect from the plan, never from the latest hole. Ceiling
// and floor belong to different grid members and may part in either order.
function roomFront(spec: BuildingSpec, ix: number, iz: number): Face {
  const east = spec.baysX - 1 - ix
  const south = spec.baysZ - 1 - iz
  if (Math.min(iz, south) <= Math.min(ix, east)) return faces[iz < south ? 2 : 3]
  return faces[ix < east ? 0 : 1]
}

type Use = 'office' | 'plant' | 'dining' | 'suite' | 'flat'

function roomUse(
  spec: BuildingSpec,
  style: Front,
  floor: number,
  podium: number,
  stair: boolean,
  laundry: boolean,
): Use {
  if (stair) return 'plant'
  if (floor < podium || style === Front.Market) return 'dining'
  if (laundry) return 'plant'
  if (style === Front.Fins) {
    const use = exchangeUse(spec, floor, civicRail(spec, floor))
    return use === 'shoulder' ? 'plant' : use
  }
  return style === Front.Loggia ? 'flat' : 'suite'
}

// A full ribbon has two independent leases. The upper and lower pages
// can be baked in either order, so neither reads a neighbour's instances.
function roomStock(
  spec: BuildingSpec, style: Front, use: Use, f: Face, bay: number,
  floor: number, seed: number, plan: number, podium: number,
): number {
  if (floor < Math.max(spec.floors <= 6 ? 2 : 1, podium) || use === 'plant' || use === 'dining') return 0
  const i = 31 - Math.clz32(f.bit)
  if (style === Front.Marlin) return panes[(seed >>> (3 + i * 3)) & 7]
  if (!spec.style) {
    if (style === Front.Baths && f.nz < 0 && bay === 1) return 0
    return finishes[style].glass + (((seed >>> i) & 3) - 1) * 0x040605
  }
  const finish = civicFinish(spec, plan)
  if (style === Front.Fins)
    return officeStock(finish.glass, officeTenant(plan, f.bit, bay, floor, true), true, false)
  const address = plan ^ (f.bit << 8) ^ bay
  return suiteStock(finish.glass + (((seed >>> (3 * i)) & 7) - 3) * 0x030504,
    hash32(address), hash32(address ^ (floor << 12)), resortStock(spec, finish) || !!(plan & 64), floor - podium)
}

function isLaundry(spec: BuildingSpec, f: Face, ix: number, iz: number, hero: boolean): boolean {
  return f.nz < 0 && !iz && (hero ? 2 * ix + 1 === spec.baysX :
    (spec.style === 'hotel' || spec.style === 'condo') && ix === stairIndex(spec))
}

// The damage pass can precede the first draw of a room. Resolve the same
// head lease without constructing a temporary floor or looking at pixels.
export function liningStock(spec: BuildingSpec, c: Bay): number {
  if (spec.style !== 'hotel' && spec.style !== 'condo' && spec.style !== 'office') return 0
  const { ix, iz, floor, faces: mask } = c
  if (!mask || (mask & (mask - 1)) || c.broken || !c.column || !floor) return 0
  for (const n of c.sides) if (!n.slab || n.owner !== c.owner) return 0
  const f = roomFront(spec, ix, iz)
  const style = frontage(spec)
  const plan = buildingPlan(spec)
  const podium = podiumHeight(spec, plan)
  const stair = !!(mask & 8) && ix === stairIndex(spec)
  const use = roomUse(spec, style, floor, podium, stair, isLaundry(spec, f, ix, iz, style === Front.Marlin))
  const seed = hash32(Math.imul(spec.id, 0x9e3779b9) ^ (ix << 8) ^ iz ^ (floor << 16))
  return roomStock(spec, style, use, f, f.nx ? iz : ix, floor, seed, plan, podium)
}

// A torn ceiling grid hangs below the concrete, in front of the post
// and behind the curtain. One cross rail survives at the hanger. Pivot
// the cassette about that rail without stretching it as the far end falls.
function ceilingGrid(
  out: Batch,
  f: Face,
  x: number,
  soffit: number,
  z: number,
  seed: number,
  corner: boolean,
  broken: boolean,
  light: boolean,
): void {
  const side = seed & 1 ? 1 : -1
  const u = side * (corner ? 0.86 : 1.54)
  const r = 0.96
  const length = corner ? 1.2 : seed & 64 ? 1.8 : 2.4
  const metal = Material.Metal
  if (!broken) {
    const center = u - side * length / 2
    faceBox(out, f, x, soffit - 0.06, z, center, r, length, 0.13, 0.59, 0x475457, metal)
    faceBox(out, f, x, soffit - 0.144, z, center, r, length, 0.05, 0.49, 0xf4e6c6, metal)
    return
  }
  const plenum = light ? 0.33 : 0.22
  const sin = 0.19 + ((seed >>> 12) & 7) * 0.085
  const cos = Math.sqrt(1 - sin * sin)
  const head = soffit - plenum
  faceBox(out, f, x, soffit - plenum / 2, z, u, r, 0.08, plenum + 0.06, 0.1, ALLOY, metal)
  faceBox(out, f, x, head, z, u, r, 0.12, 0.09, 0.86, 0x485253, metal)
  set(high, x + f.nz * u + f.nx * r, head, z - f.nx * u + f.nz * r)
  set(low, high.x - f.nz * side * length * cos, head - length * sin,
    high.z + f.nx * side * length * cos)
  const h = light ? 0.13 : 0.074
  out.beamBetween(high, low, f.nx ? 0.59 : h, light ? 0x475457 : 0xdbd0b9,
    light ? metal : Material.Paint, Shape.Box, 0, f.nx ? h : 0.59)
  if (!light) return
  // Offset the diffuser along the housing normal, not vertically.
  const du = side * sin * 0.084
  high.x += f.nz * du
  high.z -= f.nx * du
  high.y -= cos * 0.084
  low.x += f.nz * du
  low.z -= f.nx * du
  low.y -= cos * 0.084
  out.beamBetween(high, low, f.nx ? 0.49 : 0.05, 0xf4e6c6, metal, Shape.Box, 0, f.nx ? 0.05 : 0.49)
}

// The partition and the light grid are head-fixed. Keep the door under
// its actual branch circuit; no free-standing studs in a gutted office.
function workRoom(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  seed: number,
  corner: boolean,
  gutted: boolean,
  plant: boolean,
  lining: boolean,
): void {
  const side = seed & 1 ? 1 : -1
  const door = -side * (corner ? 0.66 : 1.68)
  const soffit = y + SOFFIT
  const metal = Material.Metal
  const finish = plant ? 0x677473 : seed & 8 ? 0x8fadaa : 0xc4bcac
  if (!gutted) {
    const width = corner ? 2.74 : 4.78
    const mid = y + SOFFIT / 2
    faceBox(out, f, x, mid, z, 0, -1.38, width, SOFFIT, 0.17, finish)
    faceBox(out, f, x, mid, z, side * (width / 2 - 0.08), 0, 0.16, SOFFIT, 2.85, finish)
    faceBox(out, f, x, y + 1.18, z, door, -1.24, 1.14, 2.36, 0.15, 0x354347, metal)
    faceBox(out, f, x, y + 1.14, z, door, -1.17, 1, 2.28, 0.07, 0x9aa09c, metal)
    if (plant) {
      for (let i = 0; i < 3; i++)
        faceBox(out, f, x, y + 0.27 + i * 0.17, z, door, -1.12, 0.76, 0.09, 0.06, 0x303839, metal)
    } else {
      faceBox(out, f, x, y + 1.61, z, door, -1.12, 0.74, 0.97, 0.06, 0x3b585b, metal)
      faceBox(out, f, x, y + 1.03, z, door, -1.09, 0.91, 0.08, 0.13, ALLOY, metal)
    }
  } else {
    // Broken wallboard and the remnant of the overhead door closer.
    const h = 0.65 + ((seed >>> 9) & 7) * 0.19
    const u = door + side * 0.53
    const w = corner ? 1.26 : 2.25
    const mid = u + side * w / 2
    out.shape(
      Shape.Slab,
      x + f.nz * mid - f.nx * 1.38,
      soffit + 0.05 - h / 2,
      z - f.nx * mid - f.nz * 1.38,
      h,
      0.16,
      w,
      finish,
      Material.Ruin,
      f.nx ? tornX : tornZ,
    )
    faceBox(out, f, x, soffit - 0.11, z, u - side * 0.29, -1.38, 0.71, 0.25, 0.24, ALLOY, metal)
    if (plant || seed & 32) {
      lead(out, f, x - f.nx * 1.38, soffit - 0.18, z - f.nz * 1.38, u, 0.22, h, side * 0.24)
    } else {
      // A pair of studs stripped bare at the jamb and first 600 mm joint.
      faceBox(out, f, x, soffit - h / 2, z, u, -1.3, 0.074, h + 0.09, 0.12, ALLOY, metal)
      faceBox(out, f, x, soffit - h * 0.62, z, u + side * 0.6, -1.3, 0.074, h * 1.3, 0.12, ALLOY, metal)
    }
    if (plant && !(seed & 16)) return
  }
  if (!lining) ceilingGrid(out, f, x, soffit, z, seed, corner, gutted, !gutted || !!(seed & 8))
}

// Only the surviving floor carries these built-ins. A bare column, or the
// ceiling of a room whose floor dropped out, cannot leave a bed in mid-air.
function floorFit(
  out: Batch,
  f: Face,
  x: number,
  y: number,
  z: number,
  seed: number,
  corner: boolean,
  damaged: boolean,
  use: Use,
): void {
  const side = seed & 1 ? 1 : -1
  const u = side * (corner ? 0.76 : 1.34)
  const wood = Material.Wood
  const cloth = Material.Paint
  const accent = seed & 32 ? 0x399092 : 0xcb7447
  if (use === 'plant' || (use === 'office' && (seed & 12) === 4)) {
    // A bolted switchboard or filing pedestal. The face is top-hinged;
    // its lower end can kick out but cannot jump to the next storey.
    const metal = Material.Metal
    const w = corner ? 0.79 : 1.08
    const h = use === 'plant' ? 1.92 : 1.17
    const paint = use === 'plant' ? 0x5a766f : 0x8f9c9d
    const opening = damaged ? 0.27 + ((seed >>> 8) & 7) * 0.05 : 0
    faceBox(out, f, x, y + h / 2, z, u, -0.96, w, h, 0.61, paint, metal)
    faceBox(out, f, x, y + h * 0.51, z, u, -0.65, w - 0.11, h - 0.23, 0.05, 0x222c2e, metal)
    faceBox(out, f, x, y + 0.29, z, u, -0.59, w - 0.14, 0.37, 0.11, ALLOY, metal)
    faceBox(out, f, x, y + h - 0.17, z, u, -0.61, w - 0.14, 0.1, 0.1, 0xd69e4b, metal)
    set(high, x + f.nz * u - f.nx * 0.59, y + h - 0.22, z - f.nx * u - f.nz * 0.59)
    const fall = h - 0.71
    set(
      low,
      high.x + f.nx * fall * opening,
      high.y - fall * Math.sqrt(1 - opening * opening),
      high.z + f.nz * fall * opening,
    )
    const panel = w - 0.15
    out.beamBetween(high, low, f.nx ? 0.08 : panel, ALLOY, metal, Shape.Box, 0, f.nx ? panel : 0.08)
    return
  }
  if (use === 'dining' || (use === 'flat' && (corner || !(seed & 2)))) {
    // Upholstered banquette on a timber plinth. The back can tear down
    // to the seat cushion without taking the planted armrest with it.
    const w = corner ? 0.84 : 1.72
    const center = corner ? u : side * 0.99
    const fabric = use === 'dining' ? accent : seed & 8 ? 0x84758a : 0x75968a
    faceBox(out, f, x, y + 0.17, z, center, -0.91, w, 0.34, 0.71, 0x5e392a, wood)
    faceBox(out, f, x, y + 0.41, z, center, -0.82, w, 0.18, 0.63, 0xe0c296, cloth)
    if (damaged && seed & 64) {
      // With the end arm gone the back folds flat onto the cushion.
      faceBox(out, f, x, y + 0.58, z, center, -0.79, w, 0.18, 0.78, fabric, cloth)
      return
    }
    const top = damaged ? 0.58 + ((seed >>> 13) & 7) * 0.048 : 1.14
    faceBox(out, f, x, y + (top + 0.34) / 2, z, center, -1.18, w, top - 0.34, 0.19, fabric, cloth)
    const arm = center + side * (w / 2 - 0.07)
    faceBox(out, f, x, y + 0.52, z, arm, -0.81, 0.14, 0.37, 0.68, fabric, cloth)
    return
  }
  if (use !== 'office' && !corner && seed & 2) {
    // A timber divan with one folded or torn runner across the foot.
    faceBox(out, f, x, y + 0.22, z, u, -0.15, 1.67, 0.44, 2.11, 0x714734, wood)
    faceBox(out, f, x, y + 0.55, z, u, -1.2, 1.76, 1.1, 0.16, 0xa96b43, wood)
    faceBox(out, f, x, y + 0.56, z, u, -0.11, 1.71, 0.25, 2.05, 0xf6e9cf, cloth)
    if (damaged) {
      out.shape(
        Shape.Slab,
        x + f.nz * u + f.nx * 0.49,
        y + 0.71,
        z - f.nx * u + f.nz * 0.49,
        f.nx ? 0.83 : 1.82,
        0.11,
        f.nx ? 1.82 : 0.83,
        accent,
        cloth,
      )
      out.shape(
        Shape.Rock,
        x + f.nz * u,
        y + 0.8,
        z - f.nx * u,
        0.73,
        0.36,
        0.58,
        0xc3b399,
        Material.Ruin,
      )
    } else {
      faceBox(out, f, x, y + 0.77, z, u, -0.86, 1.39, 0.19, 0.44, 0xfff6e7, cloth)
      faceBox(out, f, x, y + 0.71, z, u, 0.53, 1.73, 0.07, 0.58, accent, cloth)
    }
    return
  }

  // The writing top bears on two gables. When the outer one splinters
  // the top pitches down to its stump, leaving the drawer on the tall end.
  // Both feet stay within the minimum 1.905 m half-span after spalling.
  const half = corner ? 0.37 : 0.49
  const left = u - side * half,
    right = u + side * half
  const h = damaged ? 0.24 + ((seed >>> 8) & 7) * 0.04 : 0.73
  faceBox(out, f, x, y + 0.37, z, left, -0.93, 0.14, 0.74, 0.66, 0x664531, wood)
  faceBox(out, f, x, y + h / 2, z, right, -0.93, 0.14, h, 0.66, 0x664531, wood)
  set(high, x + f.nz * left - f.nx * 0.93, y + 0.76, z - f.nx * left - f.nz * 0.93)
  set(low, x + f.nz * right - f.nx * 0.93, y + h + 0.03, z - f.nx * right - f.nz * 0.93)
  const veneer = seed & 256 ? 0xd0a071 : use === 'office' ? 0xc6c3b3 : 0x82482f
  out.beamBetween(high, low, f.nx ? 0.76 : 0.12, veneer, wood, Shape.Box, 0, f.nx ? 0.12 : 0.76)
  if (damaged && seed & 128) {
    // With the drawer and monitor gone the runners are visible, still
    // screwed into the tall gable. Nothing balances on the sloping top.
    faceBox(out, f, x, y + 0.46, z, left + side * 0.09, -0.86, 0.06, 0.08, 0.79, ALLOY, Material.Metal)
    return
  }
  faceBox(
    out,
    f,
    x,
    y + 0.49,
    z,
    left + side * 0.25,
    damaged ? -0.67 : -0.91,
    0.45,
    0.23,
    0.65,
    0x935639,
    wood,
  )
  if (use === 'office') {
    // Desk-mounted screen on the high gable. Both the hinge and screen
    // lean with the failed desktop, leaving the aisle behind it clear.
    const tilt = (0.73 - h) / (2 * half)
    const cos = 1 / Math.sqrt(1 + tilt * tilt)
    const rise = 0.35 * cos
    const arm = left + side * half * 0.7
    const base = y + 0.76 - tilt * half * 0.7
    set(high, x + f.nz * arm - f.nx * 1.09, base, z - f.nx * arm - f.nz * 1.09)
    set(low, high.x + f.nz * side * rise * tilt, base + rise, high.z - f.nx * side * rise * tilt)
    out.beamBetween(high, low, 0.09, ALLOY, Material.Metal, Shape.Box)
    const w = (corner ? 0.265 : 0.37) * cos
    set(high, low.x - f.nz * w, low.y + side * tilt * w, low.z + f.nx * w)
    set(low, low.x + f.nz * w, low.y - side * tilt * w, low.z - f.nx * w)
    out.beamBetween(high, low, f.nx ? 0.085 : 0.34, 0x1d3034, cloth, Shape.Box, 0, f.nx ? 0.34 : 0.085)
  } else if (damaged)
    faceBox(
      out,
      f,
      x,
      y + 0.49,
      z,
      left + side * 0.25,
      -0.34,
      0.23,
      0.056,
      0.08,
      ALLOY,
      Material.Metal,
    )
}
// Material-space stain. A hot jamb does not repaint the opposite wall,
// an upper balcony or the fittings of the tenant above it.
function scorch(out: Batch, first: number, y: number, seed: number, dose: number, room: number): void {
  const grade = Math.floor(dose)
  if (!grade) return
  const { data, words, stride } = out
  const density = (0.78 + (seed & 7) * 0.028) * grade / 7
  for (let i = first * stride; i < out.count * stride; i += stride) {
    const rise = (data[i + 1] - y) / SOFFIT
    if (rise > STOREY / SOFFIT) continue
    const word = words[i + 7]
    const mat = (word >>> 24) & 15
    if (mat === Material.Glass) {
      // The upper half of the unpowered band has 23 exact fraction bits:
      // 20 for the original room and three for the retained deposit.
      data[i + 3] = UNPOWERED_GLASS - (room * 8 + grade) / 16777216
      continue
    } else if (data[i + 3] >= 0) data[i + 3] = 0
    else if ((mat === Material.Paint || mat === Material.Wood) && data[i + 3] > -0.75 && data[i + 3] <= -0.5)
      data[i + 3] -= 0.25
    // Dense at a soffit, lighter across paint at the sill. Leave the
    // sign, handled metal and machinery tags in their own finish bands.
    const h = Math.min(1, Math.max(0, rise))
    const amount = density * (0.14 + 0.79 * h * h)
    const keep = 1 - amount
    const r = 29 * amount + ((word >>> 16) & 255) * keep
    const g = 24 * amount + ((word >>> 8) & 255) * keep
    const b = 21 * amount + (word & 255) * keep
    words[i + 7] = (word & 0xff000000) | (r << 16) | (g << 8) | b
  }
  out.touch()
}

export function roofEquipment(
  spec: BuildingSpec,
  visit: (ix: number, iz: number, unit: RoofPlant) => void,
): void {
  if (spec.style && spec.style !== 'hotel' && spec.style !== 'condo' &&
    spec.style !== 'office' && spec.style !== 'spire') return
  const profile = finishes[frontage(spec)].profile
  if (profile !== 'deck') visitPlant(spec, profile, buildingPlan(spec), visit)
}

/** Emit one simulation member, in the untransformed building frame. */
export function drawBay(
  out: Batch,
  spec: BuildingSpec,
  ix: number,
  floor: number,
  iz: number,
  flags: number,
  brokenSides: number,
  lostGlass = flags & GLASS ? 15 : 0,
  crazing = 0,
  soot?: Float32Array,
  address = 0,
  above = flags & EXPOSED ? Fit.Live : Fit.Hidden,
  lining = false,
): void {
  if (!(flags & (SLAB | COLUMN))) return
  switch (spec.style) {
    case 'bridge':
      return drawBridge(out, spec, ix, floor, iz, flags, brokenSides)
    case 'plant':
    case 'silo':
    case 'hall':
    case 'station':
    case 'gantry':
      return drawIndustry(out, spec, ix, floor, iz, flags, brokenSides, lostGlass, crazing)
  }
  const x = (ix + 0.5 - spec.baysX / 2) * BAY,
    z = (iz + 0.5 - spec.baysZ / 2) * BAY
  const y = floor * STOREY
  const exterior =
    (ix === 0 ? 1 : 0) |
    (ix === spec.baysX - 1 ? 2 : 0) |
    (iz === 0 ? 4 : 0) |
    (iz === spec.baysZ - 1 ? 8 : 0)
  const stack = Math.imul(spec.id, 0x9e3779b9) ^ (ix << 8) ^ iz
  const seed = hash32(stack ^ (floor << 16))
  const torn = brokenSides & 15
  const cuts = torn & ~exterior
  const exposed = torn || flags & (EXPOSED | INTERIOR | GLASS)
  const style = frontage(spec)
  const hero = style === Front.Marlin
  const garage = style === Front.Garage
  const first = out.count
  if (flags & COLUMN) {
    const size = !exterior ? 0.88 : floor < 2 ? 0.82 : 0.66
    const h = flags & SLAB ? SOFFIT : STOREY
    const finish = garage
      ? exterior
        ? 0x887f70
        : 0x585652
      : exposed
        ? 0xb8aa94
        : floor < 2 && !exterior
          ? 0x918879
          : 0xd9d1c1
    const splitHead = !(flags & SLAB) && flags & CRACK
    const spall = !garage && flags & CRACK && flags & SLAB
    const loss = splitHead
      ? size * (0.51 + ((seed >>> 10) & 7) * 0.024)
      : spall ? size * (1.04 + ((seed >>> 10) & 7) * 0.057) : 0
    const shaft = h - loss
    out.box(x, y + shaft / 2, z, size, shaft, size, finish)
    if (garage && !exterior && !(flags & CRACK))
      out.box(x, y + 1.06, z, size + 0.035, 0.32, size + 0.035, 0xc88235, Material.Paint)
    if (flags & CRACK) {
      const face = cuts || torn || exterior
      const side = face ? faces[31 - Math.clz32(face)] : roomFront(spec, ix, iz)
      if (spall) openedHead(out, side, x, y + h, z, size, loss)
      else split(out, side, x, y + 1.53, z, 0, size / 2, 1.25)
      if (splitHead) {
        // Where a floor punched off, bevel the actual end towards the
        // missing bearing. The hooked corner bar emerges on the low side.
        const at = y + shaft
        out.shape(
          Shape.Wedge,
          x,
          at + loss / 2,
          z,
          size,
          loss,
          size,
          0x806f5e,
          Material.Ruin,
          shearTurns[31 - Math.clz32(side.bit)],
        )
        const u = size * (seed & 1 ? 0.29 : -0.29)
        const bx = x + side.nx * size * 0.32 + side.nz * u
        const bz = z + side.nz * size * 0.32 - side.nx * u
        set(low, bx, at - 0.09, bz)
        set(high, bx + side.nx * 0.06, y + h - 0.08, bz + side.nz * 0.06)
        out.beamBetween(low, high, 0.056, 0x82462e, Material.Metal, Shape.Box)
        set(low, high.x - side.nz * u, high.y + 0.05, high.z + side.nx * u)
        out.beamBetween(high, low, 0.056, 0xa46945, Material.Metal, Shape.Box)
        out.shape(
          Shape.Rock,
          x - side.nz * u,
          at + loss * 0.15,
          z + side.nx * u,
          size * 0.64,
          loss,
          size * 0.64,
          0xb19c82,
          Material.Ruin,
        )
      } else if (!spall) {
        out.shape(
          Shape.Rock,
          x,
          y + h - 0.28,
          z,
          size + 0.24,
          0.61,
          size + 0.21,
          0x998878,
          Material.Ruin,
        )
      }
    }
  }
  if (!(flags & SLAB)) {
    if (soot) scorch(out, first, y, seed, soot[4], address)
    return
  }

  const top = floor === spec.floors - 1
  const corner = !!(exterior & 3 && exterior & 12)
  const baths = style === Front.Baths
  const plan = buildingPlan(spec)
  const podium = spec.style ? podiumHeight(spec, plan) : 0
  const curved = spec.style
    ? floor >= podium &&
      (hero ||
        (baths && spec.baysZ >= 5 && spec.floors <= 9) ||
        (baths && spec.floors >= 14 && (spec.baysX > spec.baysZ || (z > 0 && !!(plan & 4)))) ||
        (style === Front.Loggia && spec.floors >= 7 && z > 0 && (plan & 3) === 0))
    : hero || baths || (style === Front.Loggia && z > 0)
  const rail = spec.style ? civicRail(spec, floor) : RAIL
  const round = corner && curved && rail === RAIL && spec.baysX > 1 && spec.baysZ > 1
  const stair = !!(exterior & 8) && ix === stairIndex(spec)
  const profile = finishes[style].profile
  const finish = spec.style && !hero && !garage ? civicFinish(spec, plan) : finishes[style]
  let color = cuts ? 0xc3b5a2 : floor < podium && !exposed ? 0x958d7f : 0xc9bda7
  if (top) {
    const membrane =
      spec.style && !hero && !garage && spec.style !== 'spire'
        ? roofMembrane(spec, ix, iz, plan)
        : style === Front.Market && spec.baysZ <= 4
          ? 0xc6ad8e
          : finish.roof
    color = membrane + ((seed & 3) - 1) * 0x030303
  } else if (garage) {
    color = exterior ? 0x796f63 : 0x524f4d
  }
  // The garage descent straddles a joint, between the two rows of columns.
  // Its low end continues under the uncut western landing.
  const ramp =
    garage && top && spec.baysX >= 5 && spec.baysZ >= 4 && ix <= 4
      ? iz === 1
        ? 1.95
        : iz === 2
          ? -1.95
          : 0
      : 0
  ceiling(
    out,
    spec,
    ix,
    floor,
    iz,
    x,
    y + STOREY - DECK / 2,
    z,
    exterior,
    torn,
    flags,
    round,
    stair,
    style,
    color,
    seed,
    ramp,
    hero ? 0x448986 : finish.trim,
    0.09 + (RAIL - rail),
  )
  if (soot) scorch(out, first, y, seed, soot[4], address)
  if (exterior) {
    const stone = hero ? trims[seed & 3] : finish.stone
    const belt = floor === 0 || floor === spec.floors - 3
    const height = hero
      ? top
        ? 1.68
        : belt
          ? 1.38
          : 1.01
      : round && spec.style
        ? 1.04
        : top
          ? 1.38
          : baths
            ? 1.1
            : 0.88
    // Even a shallow arcade has a closed bow window; the through doors
    // are on the straight runs, never on the quadrant.
    const glazed = round || spec.floors > 6 || floor >= 2
    for (let i = 0; i < faces.length; i++) {
      const f = faces[i]
      if (!(exterior & f.bit) || torn & f.bit) continue
      // Exposure is room-wide, but shades, sidelights and the glazing
      // itself are owned by this elevation, including curved returns.
      const faceFlags = lostGlass & f.bit ? flags : flags & ~GLASS
      const spine = stair && f.bit === 8
      const start = out.count
      let clip = cuts && !garage
      const fold = corner ? f.nz * Math.sign(x) - f.nx * Math.sign(z) : 0
      if (spec.style && !garage && (!hero || (floor < podium && !spine))) {
        const tint = finish.glass + (((seed >>> (3 * i)) & 7) - 3) * 0x030504
        civicFace(
          out,
          f,
          spec,
          x,
          y,
          z,
          f.nx ? iz : ix,
          floor,
          spine,
          fold,
          round,
          faceFlags,
          plan,
          tint,
          finish,
          podium,
          rail,
        )
      } else if (!hero && !round) {
        facade(
          out,
          f,
          x,
          y,
          z,
          style,
          f.nx ? iz : ix,
          floor,
          spec.floors,
          spine,
          fold,
          faceFlags,
          seed >>> i,
          spec.style === 'garage' ? plan : undefined,
        )
      } else if (spine) {
        stairWall(out, x, y, z, stone, !(faceFlags & GLASS))
      } else {
        const tint = hero ? panes[(seed >>> (3 + i * 3)) & 7] : finish.glass
        ribbon(out, f, x, y, z, fold, height, faceFlags, stone, tint,
          glazed && !(faceFlags & GLASS), cuts, seed, top, spec)
        clip = false
      }
      if (clip) {
        const side = f.nx ? 2 : 0
        for (let k = side; k < side + 2; k++)
          if (cuts & (1 << k))
            cutReturn(out, start, k, f.nx ? z : x, y + SOFFIT, bite(seed, k, top))
      }
      if (crazing & f.bit) splitLight(out, start, f, y, crazing, seed)
      if (soot) scorch(out, start, y, seed ^ f.bit, soot[31 - Math.clz32(f.bit)], address)
    }
    if (round) {
      const start = out.count
      roundedEnd(
        out,
        x,
        y,
        z,
        exterior,
        height,
        stone,
        hero ? panes[(seed >>> 15) & 7] : finish.glass,
        lostGlass,
        torn,
      )
      if (soot) scorch(out, start, y, seed, Math.max(soot[0], soot[1], soot[2], soot[3]), address)
    }
  }
  const interior = out.count
  if (exposed && !(flags & COLUMN) && Math.abs(x) <= HALF && Math.abs(z) <= HALF) {
    // The heavy core's punching cone remains in the soffit. No rigid leg
    // below it: a folding knee, if still present, is drawn by its owner.
    const base = y + SOFFIT
    out.shape(Shape.Rock, x, base - 0.12, z, 1.42, 0.56, 1.34, 0x8b796b, Material.Ruin)
    const side = seed & 1 ? 1 : -1
    for (let i = -1; i <= 1; i += 2) {
      set(high, x + i * 0.33, base + 0.08, z + side * 0.34)
      set(low, x + i * 0.49, base - 0.71 - i * 0.13, z + side * 0.62)
      out.beamBetween(high, low, 0.095, 0x8b4831, Material.Metal, Shape.Box)
    }
  }
  if (!garage && (exposed || above)) {
    const f = roomFront(spec, ix, iz)
    const straight = exterior === f.bit
    const bay = f.nx ? iz : ix
    const laundry = !corner && isLaundry(spec, f, ix, iz, hero)
    const gutted = !!(cuts || flags & INTERIOR || !(flags & COLUMN))
    // Open arcades have their own fittings from the outset. Revealing a
    // neighbour must not materialise a bedroom across a through passage.
    const open = !floor && exterior && spec.floors <= 6
    if (exposed && !open && (!cuts || flags & COLUMN)) {
      const use = roomUse(spec, style, floor, podium, stair, laundry)
      const stock = straight && !gutted && roomStock(spec, style, use, f, bay, floor, seed, plan, podium)
      if (stock) {
        const burnt = soot && soot[31 - Math.clz32(f.bit)] >= 1
        furnished(out, spec, f, x, y, z, seed, burnt ? stock | 0x1000000 : stock, Fit.Hidden, HALF, HALF)
      } else if (floor && (use === 'office' || use === 'plant'))
        workRoom(out, f, x, y, z, seed, corner, gutted, use === 'plant', lining)
      else {
        room(out, x, y, z, use === 'dining' ? seed & ~2 : seed, f.bit, gutted, corner, false)
        // An open pelmet reveals the dislodged lining behind it. Don't
        // stack a second hanging sheet on the surviving curtain.
        if (!lining && gutted && flags & COLUMN && !(seed & 4))
          ceilingGrid(out, f, x, y + SOFFIT, z, seed, corner, true, false)
      }
    }
    if (!top) {
      const use = roomUse(spec, style, floor + 1, podium, stair, laundry)
      const furniture = hash32(stack ^ ((floor + 1) << 16))
      const stock = straight && roomStock(spec, style, use, f, bay, floor + 1, furniture, plan, podium)
      // The room above keeps its original handedness. Lose a fit-out
      // whose outer foot has gone; never slide it onto the other half.
      if (stock) {
        if (above) {
          const left = f.nz ? (f.nz > 0 ? 0 : 1) : f.nx > 0 ? 3 : 2
          const right = left ^ 1
          furnished(out, spec, f, x, y + STOREY, z, furniture, stock, above,
            cuts & (1 << left) ? HALF - bite(seed, left, top) : HALF,
            cuts & (1 << right) ? HALF - bite(seed, right, top) : HALF)
        }
      } else if (exposed) {
        const side = furniture & 1 ? 1 : -1
        const face = f.nz ? (side * f.nz > 0 ? 1 : 0) : side * f.nx > 0 ? 2 : 3
        const clearance =
          cuts & (1 << face)
            ? HALF - bite(seed, face, false)
            : exterior & (1 << face)
              ? rail + 0.07
              : HALF
        const bed = (use === 'suite' || use === 'flat') && (furniture & 2)
        const reach = corner ? 1.2 : bed ? 2.25 : 1.9
        if (clearance >= reach)
          floorFit(out, f, x, y + STOREY, z, furniture, corner, gutted || !!(flags & CRACK), use)
      }
    }
  } else if (!garage && !exterior && floor >= 2) {
    // Deep walls close the view through a breached neighbour. The smaller
    // fittings are only emitted once this particular bay becomes visible.
    const f = roomFront(spec, ix, iz)
    faceBox(out, f, x, y + SOFFIT / 2, z, 0, -1.38, 4.78, SOFFIT, 0.17, 0x8c8073)
    faceBox(out, f, x, y + SOFFIT / 2, z, seed & 1 ? 2.31 : -2.31, 0, 0.16, SOFFIT, 2.85, 0x978c7c)
  }
  if (soot) scorch(out, interior, y, seed, soot[4], address)
  if (top) {
    // A peeled façade is not a lost roof. Only a spill or failed mount
    // empties this bay; the curb and service connections stay behind.
    if (profile === 'deck') parking(out, x, y + STOREY, z, ix, iz, ix < 4 ? ramp : 0, spec, plan)
    else roof(out, spec, ix, iz, x, y + STOREY, z, profile, stair, !!(flags & STRIPPED), plan, cuts)
    if (hero && exterior & 8) {
      const part = ix - stairIndex(spec) - 1
      if (part === 0 || part === 1) sign(out, x, y + STOREY, z, part)
    }
  }
}
