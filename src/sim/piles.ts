import { alignY, axisAngle, clamp, hash32, quat, quatMul, rotate, set, v3, yawQuat } from '../core/math'
import type { V3 } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { BuildingSpec, DebrisSpawn, Terrain } from '../core/world'
import { deckBands, finishes, Front, frontage } from './bay-styles'
import { civicFinish, podiumHeight } from './civic'
import { poolFit, roofMembrane } from './hotel-detail'
import { buildingPlan, stairIndex } from './elevation'
import { quay } from './industry'
import { panes, trims } from './marlin'
import { CHARRED, type Bay } from './support'

// Spread the crushed fraction over the contact patch, not a single grid post.
// Only the mass accepted by the terrain leaves the rigid body.
export function deposit(
  terrain: Terrain,
  p: V3,
  tonnes: number,
  id: number,
  shearX = 0,
  shearZ = 0,
  speed = 0,
): number {
  // The heavy fraction skids only a short way with the incoming slab. The
  // crush also vents sideways through whichever edge failed first. At rest
  // keep the first parcel under the bearing; a hard hit dislodges it too.
  const n = Math.min(48, Math.ceil(tonnes / 0.63))
  const bits = hash32(id)
  const phase = bits * (Math.PI / 0x80000000)
  const slide = Math.sqrt(shearX * shearX + shearZ * shearZ)
  const energy = speed * speed + slide * slide
  const mobile = energy / (energy + 36)
  const radius = Math.cbrt(tonnes) * (1.48 + 0.4 * mobile + (bits & 255) * 0.0013)
  const drift = Math.min(1.4, slide * 0.16)
  const vent = radius * mobile * (((bits >>> 8) & 255) - 127.5) * 0.0018
  const dx = slide ? shearX / slide : Math.cos(phase)
  const dz = slide ? shearZ / slide : Math.sin(phase)
  const along = dx * drift - dz * vent
  const across = dz * drift + dx * vent
  const probe = mobile > 0.25 ? Math.min(1.65, radius * 0.56) * mobile : 0
  const parcel = tonnes / n
  let moved = 0
  for (let i = 0; i < n; i++) {
    const grain = hash32(bits + i)
    const t = (i + (mobile * ((grain >>> 8) & 255)) / 256) / n
    const r = radius * Math.sqrt(t) * (0.81 + (grain & 255) * 0.0011)
    const a = phase + i * 2.39996323 + ((grain >>> 24) - 127.5) * 0.003
    const u = Math.cos(a),
      v = Math.sin(a)
    let x = p.x + along * (0.65 + t) + u * r
    let z = p.z + across * (0.65 + t) + v * r
    // While still moving, a stream can deflect into a nearby trough instead
    // of climbing an earlier load. Probe across its path, not along grid axes.
    if (probe) {
      const reach = grain & 0x10000 ? probe : -probe
      const tx = x - v * reach,
        tz = z + u * reach
      const head = probe * (0.09 + ((grain >>> 17) & 127) * 0.002)
      if (terrain.height(x, z) - terrain.height(tx, tz) > head) {
        x = tx
        z = tz
      }
    }
    // Midpoint weights sum to n; the coarser material arrests first.
    const weight = 1.58 - (1.16 * (i + 0.5)) / n
    moved += terrain.transferRubble(x, z, parcel * weight)
  }
  return moved
}

const stone = [0xbbb1a3, 0xbba38d, 0xd8ccbc, 0x958d84, 0x80746b, 0xe2d5c4, 0xa9a49b, 0xc7b598]
const plaster = [0xeee2cc, 0xc4baab, 0xd8c5ae, 0xe9e1d7]
const cement = [0xa7aba7, 0x99958f, 0xb4b0a7, 0x8f9494]
const split = [0xd9d5c8, 0xe7e4d8, 0xc3c4bc, 0xd1ccbf]
const gravel = [0x4b5153, 0x706e64, 0x535453, 0x5e6568]
const oxide = [0x713b26, 0x924628, 0x603623, 0x81462a]
const steel = [0x4c4b46, 0x954e32, 0x694637, 0x7d6658]
const timber = [0x886445, 0x684b34, 0x926543, 0x75593d]
const fibres = [0xd0ac75, 0xba8a55, 0xbb996e, 0xd9b58d]
const glass = [0x388b8e, 0x254c5d, 0x79bdb7, 0x21676f]
const trim = [0xbac9c7, 0x41566a, 0xa7513c, 0x487b77]
const finish = [0xe9dfcc, 0x598e8d, 0xbb704d, 0x9a5945, 0xa9b9b0, 0xead2a8, 0x587989, 0xdcd9cb]
const asphalt = [0x595753, 0x464544, 0x76716b, 0x655f57]
const ballast = [0x514b42, 0x736860, 0x897962, 0x62554c, 0x434548, 0x998979, 0x775041, 0x53595a]
const soil = [0x805639, 0x5f4636, 0xa17955, 0x754f3f]
const powder = [0x675851, 0xad997d, 0x776456, 0x91867a, 0x585351, 0xa89f8c, 0x867066, 0x746e66]

// Dressing belongs to a *post*, not to the shard that deposited there.
// Only dirty terrain patches are rebuilt. Reuse scratch on these synchronous
// writes: a single settling wave can visit thousands of neighbouring posts.
const tilt = quat()
const axis = v3()
const start = v3()
const end = v3()
const rotation = quat()
// A wedge has its full section at -Z and its knife edge at +Z. Run the
// tear away from the surviving -X / +Z corner of a floor or window.
const cutX = yawQuat(-Math.PI / 2)
const cutZ = yawQuat(Math.PI)
const upsideDown = axisAngle(set(axis, 1, 0, 0), Math.PI)
// Turning a horizontal tooth over must not swap the root and the point.
const flipped = quat(0, 0, 1, 0)
const underX = quatMul(cutX, flipped)
const underZ = quatMul(cutZ, flipped)
// Map the casting's straight back (-X) onto the root of the broken
// section. Across a post the cut runs up Y; on a rib it runs down Z.
const postEnd = quat(Math.SQRT1_2, Math.SQRT1_2, 0, 0)
const ribEnd = quat(0.5, -0.5, 0.5, 0.5)
const lengthZ = yawQuat(Math.PI / 2)
const endX = quatMul(cutX, ribEnd)
const endZ = quatMul(cutZ, ribEnd)
const underEndX = quatMul(underX, ribEnd)
const underEndZ = quatMul(underZ, ribEnd)
const crossEndZ = quatMul(cutX, upsideDown)
const crossFloor = quat(-Math.SQRT1_2, 0, Math.SQRT1_2, 0)
const acrossBed = quat(-0.5, 0.5, -0.5, 0.5)
const postAcross = quatMul(cutX, postEnd)
const toe = quatMul(upsideDown, postEnd)
const toeTurns = [toe, quatMul(cutX, toe), quatMul(cutZ, toe), quatMul(lengthZ, toe)]
const chipTurns = [undefined, cutX, cutZ, lengthZ]
const flat = quat()
const uprightZ = quat(0.5, 0.5, 0.5, 0.5)

function stained(rgb: number, grain: number): number {
  const keep = 0.6 + (grain & 31) * 0.011
  const r = 13 + (rgb >>> 16) * keep
  const g = 10 + ((rgb >>> 8) & 255) * keep
  const b = 8 + (rgb & 255) * keep
  return (r << 16) | (g << 8) | b
}

// Reuse the same byte of spin for chip orientation and runout direction.
const halfSin = new Float64Array(256)
const halfCos = new Float64Array(256)
for (let i = 0; i < 256; i++) {
  const half = i * (Math.PI / 256)
  halfSin[i] = Math.sin(half)
  halfCos[i] = Math.cos(half)
}

function tumble(bits: number, noise: number) {
  const x = noise - 0.5,
    z = (bits & 15) / 15 - 0.5
  const angle = bits >>> 24
  const k = halfSin[angle] / Math.sqrt(x * x + 1.7 * 1.7 + z * z)
  tilt.x = x * k
  tilt.y = 1.7 * k
  tilt.z = z * k
  tilt.w = halfCos[angle]
  return tilt
}

// Two bearings, both inside the post's invalidation halo. Bed the heel
// in the fill and prop the torn edge on a darker piece running obliquely
// out through the missing corner. A shallow deposit can carry a long
// facing this way without also growing a tall mound.
function overlap(
  out: Batch,
  terrain: Terrain,
  x: number,
  z: number,
  dx: number,
  dz: number,
  step: number,
  d: number,
  bits: number,
): boolean {
  const run = Math.min(1.76 * step, d * (1.94 + (bits & 15) * 0.044))
  const width = d * (0.56 + ((bits >>> 8) & 15) * 0.022)
  const foot = 0.18 * run
  const heel = 0.32 * run
  const low = terrain.height(x - dx * heel, z - dz * heel)
  // At this station (+.18, +.18) the soffit is still unbroken.
  const bx = x + dx * foot - dz * width * 0.18
  const bz = z + dz * foot + dx * width * 0.18
  const bed = terrain.height(bx, bz)
  const lift = d * (0.13 + ((bits >>> 19) & 15) * 0.014)
  const slope = (bed + lift - low) / (heel + foot)
  if (Math.abs(slope) > 0.56) return false
  const toe = run * (0.38 + ((bits >>> 4) & 7) * 0.032)
  const turn = 78 + (bits >>> 27)
  tilt.x = tilt.z = 0
  tilt.y = halfSin[turn]
  tilt.w = halfCos[turn]
  quatMul(rotation, tilt, tilt)
  out.shape(
    Shape.Wedge,
    bx + toe * tilt.w * tilt.y,
    bed + lift * 0.18,
    bz + toe * (0.5 - tilt.y * tilt.y),
    width * 0.77,
    lift * 1.64,
    toe,
    ballast[(bits >>> 12) & 7],
    Material.Ruin,
    tilt,
  )
  // The sloping underside sinks a quarter thickness into both seats.
  const thick = d * (bits & 128 ? 0.092 : 0.16)
  const stretch = Math.sqrt(1 + slope * slope)
  const y = low + heel * slope + thick * stretch * 0.25
  const length = run * stretch
  quatMul(rotation, alignY(-slope, 1, 0, tilt), tilt)
  out.shape(
    Shape.Slab,
    x,
    y,
    z,
    length,
    thick,
    width,
    bits & 128 ? plaster[bits & 3] : cement[(bits >>> 24) & 3],
    Material.Stone,
    tilt,
  )

  // Spend the third length of steel on a fresh chip caught at the crook.
  // At Z=-.24 the slab ends at X=.11. Seat both the root of the bar
  // and the thick end of the chip inboard of that on either contour.
  if (thick > 0.095 && !(bits & 0x180)) {
    const gauge = Math.min(0.043, thick * 0.27)
    const tint = oxide[(bits >>> 15) & 3]
    const run = Math.min(length * 0.27, thick * 3.3)
    const across = -width * 0.24
    rotate(tilt, set(start, length * 0.052 + run * 0.5, -thick * 0.06, across), start)
    out.shape(
      Shape.Wedge,
      x + start.x,
      y + start.y,
      z + start.z,
      width * 0.235,
      thick * 0.84,
      run,
      split[(bits >>> 13) & 3],
      Material.Ruin,
      quatMul(tilt, cutX, rotation),
    )
    rotate(tilt, set(start, 0, 0, across), start)
    set(start, x + start.x, y + start.y, z + start.z)
    rotate(tilt, set(end, length * 0.36, thick * 0.67, across), end)
    set(end, x + end.x, y + end.y, z + end.z)
    out.beamBetween(start, end, gauge, tint, Material.Metal, Shape.Box)
    rotate(tilt, set(start, length * 0.48, thick * 1.21, -width * 0.42), start)
    set(start, x + start.x, y + start.y, z + start.z)
    out.beamBetween(end, start, gauge, tint, Material.Metal, Shape.Box)
  }
  return true
}

export function dressFines(
  out: Batch,
  terrain: Terrain,
  x: number,
  z: number,
  step: number,
  seed: number,
  depth: number,
  slopeX: number,
  slopeZ: number,
): void {
  if (depth <= 0) return
  const thin = depth <= 0.025
  const fringe = depth < 0.24
  const density = (seed >>> 13) & 3
  // The ridgeline is mostly exposed rigid fragments. Concentrate loose
  // chips at the toe and in streaks on the sloping faces, not under them.
  const grade = slopeX * slopeX + slopeZ * slopeZ
  if (!fringe && (!density || (density === 1 && grade < step * step * 0.12))) return
  const coarse = !thin && (seed & 7) < (fringe ? 2 : 1)
  const runout = fringe || coarse
  const angle =
    runout && grade > 0.000025
      ? Math.round(Math.atan2(slopeZ, slopeX) * (128 / Math.PI) + ((seed & 31) - 16)) & 255
      : seed >>> 24
  const s = halfSin[angle],
    c = halfCos[angle]
  const dx = 1 - 2 * s * s,
    dz = 2 * s * c
  rotation.x = rotation.z = 0
  rotation.y = -s
  rotation.w = c

  const bits = hash32(seed + 17)
  const u = ((bits & 255) / 255 - 0.5) * step
  const v = (((bits >>> 8) & 255) / 255 - 0.5) * step
  // Bed the thick end near the base. The fines run out ahead of it, not
  // up the slope into the next load of concrete.
  const along = step * (thin ? 0.25 : 0.07) + u * 0.48
  const px = x + (runout ? dx * along - dz * v * 0.63 : u * 0.87)
  const pz = z + (runout ? dz * along + dx * v * 0.63 : v * 0.87)
  const noise = ((bits >>> 16) & 255) / 255
  // Only the skim leaves the underlying course exposed. Once blanketed,
  // the post carries mixed aggregate rather than a copy of the street.
  const bed = thin ? terrain.surface(x, z) : 'rubble'
  const earth = bed === 'earth' || bed === 'sand'
  const grain = runout ? Math.cbrt(depth * step * step) : 0
  const d = coarse
    ? Math.min(1.38, grain * (1.25 + noise * 0.53))
    : fringe
      ? Math.min(1.19, grain * (0.91 + noise * noise * 1.08))
      : 0.2 + noise * noise * 0.72
  // Ground-in dust is already in the terrain. Leave gaps in the loose
  // powder, especially on blanketed posts; only the leading skips leave
  // long streaks over exposed paving. Rock + Marking conforms per vertex.
  if (fringe && (thin ? density !== 0 : density === 3)) {
    const spread = Math.min(step * (grade > 0.16 ? 1.12 : 2.25), grain * (4.1 + noise * 5.3))
    const width = Math.min(grain * 1.12, spread * (0.09 + ((seed >>> 5) & 31) * 0.004))
    const thickness = Math.min(0.044, 0.017 + depth * 0.38)
    const lead = spread * (0.1 + (bits >>> 24) * 0.00088)
    out.shape(
      Shape.Rock,
      px + dx * lead,
      thickness * 0.24,
      pz + dz * lead,
      spread,
      thickness,
      width,
      earth ? soil[bits & 3] : powder[(seed >>> 16) & 7],
      Material.Marking,
      rotation,
    )
  }
  if (d < 0.13) return

  const kind = (seed >>> 10) & 7
  const plate = !earth && (coarse || kind < (fringe ? 5 : 3))
  const pane = plate && !coarse && kind === 0
  const facing = plate && (coarse || kind === 1)
  const tar = bed === 'road' && !pane && !facing && (seed & 3) !== 0
  const tone = bits >>> 24
  let pigment = kind & 1 ? stone[tone & 7] : ballast[tone & 7]
  if (earth) pigment = soil[tone & 3]
  else if (tar) pigment = asphalt[tone & 3]
  else if (pane) pigment = glass[tone & 3]
  else if (facing) pigment = finish[tone & 7]
  const stacked = coarse && overlap(out, terrain, px, pz, dx, dz, step, d, bits)
  if (!stacked) {
    // Trade section for length in the sheared facing and glazing.
    const stretch = runout && plate ? 1.29 + ((seed >>> 19) & 31) * 0.023 : 1
    const flatten = Math.sqrt(stretch)
    const height = (d * (pane ? 0.09 : plate ? 0.24 : 0.51)) / flatten
    const width = (d * ((facing ? 0.24 : 0.39) + (tone & 31) * 0.011)) / flatten
    const blade = coarse || pane
    const wedge = !blade && (plate || (seed & 4) !== 0)
    const q =
      fringe || plate
        ? quatMul(alignY(slopeX, 2 * step, slopeZ, tilt), rotation, rotation)
        : tumble(bits, noise)
    // The run is local +X, but the taper of the wedge primitive is +Z.
    const pointed = wedge && fringe
    out.shape(
      blade ? Shape.Slab : wedge ? Shape.Wedge : Shape.Rock,
      px,
      terrain.height(px, pz) + height * 0.17,
      pz,
      pointed ? width : d * stretch,
      height,
      pointed ? d * stretch : width,
      pigment,
      earth ? Material.Earth : pane ? Material.Paint : facing ? Material.Stone : Material.Ruin,
      pointed ? quatMul(q, cutX, tilt) : q,
    )
  }

  // A coarse splinter catches against the source; the smaller skip runs
  // ahead and fans out. Leave isolated pieces between these little runs.
  // Both seats stay in the one-post remesh halo, even across page seams.
  if (!fringe) return
  const count = thin ? density & 1 : density === 0 ? 0 : density === 1 || stacked ? 1 : 2
  for (let i = 0; i < count; i++) {
    const chip = hash32(bits + 17 + i)
    const a = ((chip >>> 8) & 255) / 255
    const near = i + 1 < count
    const side = v * 0.46 + ((chip & 255) / 255 - 0.5) * step * (near ? 0.43 : 0.64)
    const trail = step * (near ? 0.08 + a * 0.32 : 0.47 + a * 0.35)
    const cx = x + dx * trail - dz * side
    const cz = z + dz * trail + dx * side
    const length = d * (near ? 0.5 + a * 0.31 : 0.53 - a * 0.34)
    const tint = (chip >>> 16) & 7
    out.shape(
      Shape.Wedge,
      cx,
      terrain.height(cx, cz) + length * 0.07,
      cz,
      length * (0.32 + (chip >>> 24) * 0.002),
      length * (pane ? 0.17 : near ? 0.63 : 0.43),
      length,
      earth ? soil[tint & 3] : pane ? glass[tint & 3] : near || facing ? stone[tint] : ballast[tint],
      pane ? Material.Paint : Material.Ruin,
      tumble(chip, a),
    )
  }
}

// A bending failure cuts across a *shared* strip, not two new floors.
// Local +X is the fracture normal. Opposite hands reverse the Z contour:
// the long tooth of one cast faces the short heel of its mate. The bite
// and the steel grid are in metres, independent of either surviving span.
export function buildSection(
  out: Batch, size: V3, side: number, opening: number, seed: number, stamp = 0,
): void {
  const first = out.count
  const grain = hash32(seed ^ 0x3972d6)
  const x = side < 2 ? size.x : size.z
  const z = side < 2 ? size.z : size.x
  const y = size.y
  const hand = side & 1 ? 1 : -1
  const hot = stamp & BURNT
  const stone = hot ? 0x666160 : cement[(grain >>> 27) & 3]
  const bed = hot ? 0x746459 : stamp ? swatch(stamp >>> 8) : stone
  const cover = Math.min(0.087, y * 0.15)
  const bite = y * (0.46 + 0.29 * Math.abs(opening))
  const line = x * 0.5 - bite
  const body = x - bite
  const deep = y - cover
  // Only one half can own an end return. A transverse cut divides a
  // long return in two. Recess the web just behind its exterior face.
  const face = stamp & 3
  const facing = (stamp & FACING) && face !== side
  const parallel = (face ^ side) < 2
  const sign = (face & 1 ? hand : -hand) * (side < 2 ? 1 : -1)
  const inset = facing && parallel ? 0.012 : 0
  const lip = facing && !parallel ? 0.012 : 0
  const shift = -sign * lip * 0.5
  out.box((inset - bite) * 0.5, -cover * 0.5, shift, body - inset, deep, z - lip, stone, Material.Concrete)
  out.shape(Shape.Mesh, line + bite * 0.5, -cover * 0.5, shift, bite, deep, z - lip,
    hot ? 0x887972 : split[(grain >>> 16) & 3], Material.Ruin)

  // Strip back the wearing course on the tension side. The crushed
  // shoulder stays keyed into the web below it, not on the screed.
  const reach = bite * (opening > 0 ? 0.21 : 0.41)
  const run = body + reach
  const folded = y > z
  out.shape(folded ? Shape.Slab : Shape.Box, (run - x + inset) * 0.5, deep * 0.5, shift,
    run - inset, cover, (z - lip) * 0.98, bed,
    stamp & ROOF ? Material.Roof : stamp & SERVICE ? Material.Concrete : Material.Stone)
  const tension = Math.sign(opening)
  if (!folded) {
    const width = Math.min(0.27 * z, 0.83 * y)
    out.shape(Shape.Wedge, line + bite * 0.36, -cover * 0.5 - tension * deep * 0.253,
      -z * 0.34, width, deep * 0.44, bite * 0.93, gravel[(grain >>> 3) & 3], Material.Ruin,
      tension > 0 ? cutX : underX)
  }

  // Split the tension mat through the peeled pockets. The two stubs of
  // each bar have the same address and colour, even on unequal halves.
  const gauge = Math.min(0.052, y * 0.118)
  const level = tension * deep * 0.29 - cover * 0.5
  for (let i = 0; i < 2; i++) {
    const lane = hand * z * (i ? -0.23 : 0.256)
    const tint = oxide[(grain >>> (12 + 2 * i)) & 3]
    set(start, line - body * 0.21, level, lane)
    set(end, x * 0.5 - gauge, level - tension * y * (i ? 0.12 : 0.036), lane)
    out.beamBetween(start, end, gauge, tint, Material.Metal, Shape.Box)
  }
  if (facing) {
    const edge = Math.min(0.14, body * 0.34, z * 0.19)
    out.box(parallel ? (edge - x) * 0.5 : (run - x) * 0.5, y * 0.15,
      parallel ? 0 : sign * (z - edge) * 0.5, parallel ? edge : run,
      y * 0.7, parallel ? z : edge, hot ? 0x493b32 : swatch(stamp >>> 20),
      stamp & GLAZED ? Material.Paint : Material.Concrete)
  }
  orientFracture(out, first, side < 2 ? (hand > 0 ? 3 : 2) : (hand > 0 ? 0 : 1))
}

// A spandrel retains its straight sill, one strip of folded skin and a
// torn end. The long direction depends on which facade shed the piece.
function wall(out: Batch, x: number, y: number, z: number, h: number, stamp: number): void {
  const alongX = x > z
  const w = Math.max(x, z)
  const thin = Math.min(x, z)
  const side = stamp ? (stamp & 1 ? 1 : -1) : h & 16 ? -1 : 1
  const cut = 0.54 + ((h >>> 8) & 255) * 0.00115
  const face = stamp ? swatch(stamp >>> 8) : plaster[h & 3]
  const glazed = stamp ? !!(stamp & GLAZED) : (h & 132) === 132
  const skin = stamp
    ? swatch(stamp >>> 20)
    : glazed
      ? glass[(h >>> 5) & 3]
      : finish[(h >>> 5) & 7]
  const core = -0.5 * (1 - cut) * w
  const roll = axisAngle(set(axis, alongX ? 1 : 0, 0, alongX ? 0 : 1), (side * Math.PI) / 2, tilt)
  out.shape(
    Shape.Slab,
    alongX ? core : 0,
    0,
    alongX ? 0 : core,
    alongX ? w * cut : y,
    thin,
    alongX ? y : w * cut,
    stone[(h >>> 18) & 7],
    Material.Ruin,
    roll,
  )
  const tip = w * cut * 0.5 - w * 0.1
  // A face spall runs through the thickness instead of up the sill.
  // Leave the long lip on the inside and break out under the finish.
  const spall = h & 256
  const turn = alongX ? (side > 0 ? upsideDown : undefined) : side > 0 ? lengthZ : underX
  out.shape(
    Shape.Mesh,
    alongX ? tip : 0,
    -y * 0.04,
    alongX ? 0 : tip,
    w * (1.2 - cut),
    spall ? y * 0.92 : thin,
    spall ? thin : y * 0.92,
    ballast[(h >>> 9) & 7],
    Material.Ruin,
    spall ? turn : alongX ? endX : ribEnd,
  )
  // The coating breaks short of the crushed end, leaving a step of
  // exposed backing. Keep a narrower return when the glazing has gone.
  const offset = side * (thin * 0.5 - 0.008)
  const coated = w * cut * (glazed ? 0.94 : 0.54 + (h >>> 24) * 0.0014)
  const mid = -w * 0.48 + coated * 0.5
  const rise = y * (glazed ? 0.77 : 0.6)
  out.shape(
    Shape.Slab,
    alongX ? mid : offset,
    -y * 0.09,
    alongX ? offset : mid,
    alongX ? coated : rise,
    0.042,
    alongX ? rise : coated,
    skin,
    glazed ? Material.Paint : Material.Concrete,
    roll,
  )
  // The return and the recessed band reach around the section. They
  // remain visible when the coated face lands against the pavement.
  const run = cut + (1 - cut) * (0.18 + ((h >>> 20) & 15) * 0.025)
  const lip = w * (run - 1) * 0.5
  const depth = thin + 0.046
  out.box(
    alongX ? lip : 0,
    y * 0.357,
    alongX ? 0 : lip,
    alongX ? w * run : depth,
    y * 0.26,
    alongX ? depth : w * run,
    face,
    Material.Concrete,
  )
  const cant = side * (0.075 + ((h >>> 12) & 15) * 0.014)
  out.rotatedBox(
    alongX ? core : 0,
    y * 0.125,
    alongX ? 0 : core,
    alongX ? w * cut : depth,
    y * (glazed ? 0.12 : 0.24),
    alongX ? depth : w * cut,
    axisAngle(set(axis, alongX ? 1 : 0, 0, alongX ? 0 : 1), cant, rotation),
    stamp ? skin : glazed ? trim[(h >>> 20) & 3] : finish[(h >>> 21) & 7],
    glazed ? Material.Metal : Material.Concrete,
  )
  if (h & 4 && w * cut > 1.32) {
    const jamb = core - w * cut * 0.28
    out.box(
      alongX ? jamb : offset,
      -0.13 * y,
      alongX ? offset : jamb,
      0.076,
      y * 0.7,
      0.076,
      0xbac9c7,
      Material.Metal,
    )
  }
  if (w < 2.6 || !(h & 32)) return
  const knee = w * (cut - 0.53)
  const bend = (0.17 + ((h >>> 16) & 255) * 0.0014) * side
  set(start, alongX ? knee : 0, y * 0.36, alongX ? 0 : knee)
  set(end, alongX ? w * 0.46 : offset, y * 0.45, alongX ? offset : w * 0.46)
  out.beamBetween(start, end, 0.042, steel[h & 3], Material.Metal, Shape.Box)
  set(start, alongX ? w * 0.5 : bend, y * 0.12, alongX ? bend : w * 0.5)
  out.beamBetween(end, start, 0.042, steel[h & 3], Material.Metal, Shape.Box)
}

// A sheared pressing, in the actual plane of the parted fitting. +X is
// the run, Y the shallow dimension, +Z the surviving fold. The outside
// of the fold and the bolt heads still bear against the original box.
function pressing(out: Batch, x: number, y: number, z: number, bits: number): void {
  const wide = Math.max(x, z),
    short = Math.min(x, z)
  const run = Math.max(y, wide)
  const depth = Math.min(y, short)
  const breadth = clamp(y, short, wide)
  let plane
  if (depth === y) plane = x >= z ? flat : lengthZ
  else if (depth === x) plane = y >= z ? postEnd : ribEnd
  else plane = y >= x ? uprightZ : endX
  const frame = bits & 4 ? quatMul(plane, cutZ, tilt) : plane
  const gauge = Math.min(depth * 0.26, breadth * 0.11)
  const seat = gauge * 0.8 - depth / 2
  const p = rotate(frame, set(axis, 0, seat, 0), axis)
  const tint = steel[bits & 3]
  out.shape(Shape.Slab, p.x, p.y, p.z, run, gauge, breadth, tint, Material.Metal, frame)

  // Two independently torn edges meet along the straight brake line.
  // Turn the return's ragged corner upwards; no solid block behind it.
  rotate(frame, set(p, 0, gauge * 0.45, breadth / 2 - gauge * 0.6), p)
  out.shape(
    Shape.Slab,
    p.x,
    p.y,
    p.z,
    run,
    gauge,
    depth - gauge * 0.9,
    bits & 8 ? 0x9b9d92 : trim[(bits >>> 5) & 3],
    Material.Metal,
    quatMul(frame, endX, rotation),
  )
  // Narrow straps have no room for a bolted cleat.
  if (breadth < 0.16) return
  const brace = Math.min(breadth * 0.57, depth * 1.65)
  const rise = (depth - gauge) * 0.77
  rotate(frame, set(p, -run * 0.36, (rise - depth) / 2 + gauge, (breadth - brace) / 2 - gauge), p)
  out.shape(
    Shape.Wedge,
    p.x,
    p.y,
    p.z,
    gauge,
    rise,
    brace,
    0xb1aa96,
    Material.Metal,
    quatMul(frame, cutZ, rotation),
  )
  const head = Math.min(0.088, breadth * 0.16, depth * 0.48)
  for (let i = 0; i < 2; i++) {
    rotate(frame, set(p, run * (i ? 0.012 : -0.19), gauge - depth / 2, -breadth * 0.17), p)
    out.rotatedBox(p.x, p.y, p.z, head, 2 * gauge, head, frame, 0xbabdb6, Material.Metal)
  }
}

// The sill can kink without losing both rails. Keep the surviving glass
// caught between the straight rails, with bent, open ends beyond the jamb.
function foldedFrame(out: Batch, x: number, y: number, z: number, bits: number): void {
  const alongX = x > z
  const w = Math.max(x, z)
  const thick = Math.min(x, z)
  const rail = Math.min(0.12, y * 0.27, thick)
  const cut = 0.42 + ((bits >>> 8) & 255) * 0.0015
  const joint = w * (cut - 0.5)
  const middle = -w * (1 - cut) * 0.5
  const drop = (bits & 4 ? -1 : 1) * Math.min(0.53, w * (1 - cut) * 0.24)
  const tint = bits & 16 ? 0x908d81 : steel[bits & 3]
  const glazed = y > 0.31 && thick < 0.21 && (bits & 3) !== 0
  if (glazed) {
    const roll = axisAngle(set(axis, alongX ? 1 : 0, 0, alongX ? 0 : 1), Math.PI / 2, tilt)
    out.shape(
      Shape.Slab,
      alongX ? middle : 0,
      0,
      alongX ? 0 : middle,
      alongX ? w * cut : y * 0.83,
      rail * 0.56,
      alongX ? y * 0.83 : w * cut,
      glass[(bits >>> 5) & 3],
      Material.Paint,
      roll,
    )
  } else {
    out.box(
      alongX ? middle : 0,
      0,
      alongX ? 0 : middle,
      alongX ? w * cut : thick * 0.5,
      y * 0.82,
      alongX ? thick * 0.5 : w * cut,
      steel[(bits >>> 5) & 3],
      Material.Metal,
    )
  }
  for (let side = -1; side <= 1; side += 2) {
    const level = side * (y - rail) * 0.5
    const bend = side * thick * 0.9
    const tip = w * (side > 0 ? 0.49 : 0.42)
    set(start, alongX ? -w / 2 : 0, level, alongX ? 0 : -w / 2)
    set(end, alongX ? joint : 0, level, alongX ? 0 : joint)
    out.beamBetween(start, end, rail, tint, Material.Metal, Shape.Box)
    set(start, alongX ? tip : bend, level + drop * (1 + 0.27 * side), alongX ? bend : tip)
    out.beamBetween(end, start, rail, tint, Material.Metal, Shape.Box)
    const post = side > 0 ? joint : -w * 0.46
    out.box(alongX ? post : 0, 0, alongX ? 0 : post, rail, y, rail, tint, Material.Metal)
  }
}

// A displaced stripe is paint on the piece, not a terrain-following decal.
// Stay inside the surviving -X/+Z corner of the sheared slab mesh.
function roadSkin(out: Batch, x: number, y: number, z: number, bits: number): void {
  out.shape(Shape.Slab, 0, y * 0.42, 0, x, y * 0.2, z, asphalt[(bits >>> 4) & 3], Material.Road)
  // Longer leaves are much likelier to have caught a lane stripe.
  if (Math.min(x, z) < 0.42 || ((bits >>> 8) & 31) >= (Math.max(x, z) > 2.8 ? 13 : 6)) return
  const alongX = x > z
  const width = Math.min(0.16, Math.min(x, z) * 0.18)
  const offset = 0.16 + ((bits >>> 16) & 255) * 0.0006
  const tint = bits & 32 ? 0xe8dabc : 0xe6aa38
  out.box(
    x * (alongX ? -0.125 : -offset),
    y * 0.52 + 0.005,
    z * (alongX ? offset : 0.085),
    alongX ? x * 0.69 : width,
    0.014,
    alongX ? width : z * 0.78,
    tint,
    Material.Paint,
  )
}

// Fracture depth follows the width of the post, not its height: taking
// the ends off a long bridge pile must still leave a straight shaft.
function pier(out: Batch, x: number, y: number, z: number, h: number, seed: number): void {
  const section = Math.min(x, z)
  const loss = Math.min(section * 1.31, y * 0.42)
  const high = loss * (0.42 + (h & 31) * 0.015)
  const low = loss - high
  const shaft = y - loss
  const mid = (low - high) * 0.5
  const face = stained(plaster[(h >>> 5) & 3], hash32(seed ^ 0x8bcf15))
  out.box(0, mid, 0, x * 0.985, shaft, z * 0.985, face, Material.Concrete)

  // The top shear follows the cage. The toe has its own compression
  // face: any of the four cheeks can have caught first.
  const across = h & 128
  out.shape(
    Shape.Mesh,
    0,
    y * 0.5 - high * 0.51,
    0,
    high * 1.02,
    across ? z : x,
    across ? x : z,
    split[(h >>> 16) & 3],
    Material.Ruin,
    across ? postAcross : postEnd,
  )
  const turn = (h >>> 8) & 3
  out.shape(
    Shape.Mesh,
    0,
    -y * 0.5 + low * 0.51,
    0,
    low * 1.02,
    turn & 1 ? z : x,
    turn & 1 ? x : z,
    stained(cement[(h >>> 19) & 3], h >>> 11),
    Material.Ruin,
    toeTurns[turn],
  )
  if (y < 1.8 || section < 0.26) return
  const seam = y * 0.5 - high
  // Leave the occasional painted height datum. Otherwise expose a
  // pocket of broken stone instead of a plate through the whole shaft.
  if ((h & 0x600) === 0) {
    const band = Math.min(0.31, shaft * 0.21)
    out.box(0, mid - shaft * 0.19, 0, x, band, z, trim[(h >>> 12) & 3], Material.Paint)
  } else {
    const frame = across ? postAcross : postEnd
    // Bite into a ledge of the split casting, not the straight shaft.
    // The high ledge has less headroom and lies clear of the pulled bar.
    const crown = h & 0x4000
    const size = Math.min(0.38, high * (crown ? 0.26 : 0.51), section * 0.37)
    set(
      axis,
      high * (crown ? 0.33 : 0.13),
      (across ? z : x) * (crown ? 0.04 : -0.15),
      (across ? x : z) * (crown ? 0.07 : -0.24),
    )
    rotate(frame, axis, axis)
    out.shape(
      Shape.Wedge,
      axis.x,
      y * 0.5 - high * 0.51 + axis.y,
      axis.z,
      crown ? Math.min(section * 0.72, size * 2.2) : size * 1.23,
      size,
      size * 1.28,
      gravel[(h >>> 12) & 3],
      Material.Ruin,
      quatMul(frame, h & 32 ? cutX : underX, tilt),
    )
  }
  // The bars emerge on the low side of the upper cut. Leave the opposite
  // corner solid; a double hook on every post reads as a repeated symbol.
  const gauge = Math.min(0.058, section * 0.12)
  const u = x * (across ? 0.31 : -0.28)
  const v = z * (across ? -0.28 : 0.31)
  const tip = y * 0.5 - gauge
  const tint = oxide[(h >>> 9) & 3]
  set(start, u, seam - gauge, v)
  set(end, u * 1.22, tip - high * (h & 2048 ? 0.17 : 0.04), v * 1.17)
  out.beamBetween(start, end, gauge, tint, Material.Metal, Shape.Box)
  if (h & 2048) {
    set(start, across ? u * 1.3 : u * -0.38, tip, across ? v * -0.38 : v * 1.3)
    out.beamBetween(end, start, gauge, tint, Material.Metal, Shape.Box)
  }
}

// A tied floor rib can retain its full sill even when the concrete above
// it breaks across the span. Split the actual section at the shear instead
// of layering a second intact plate over it. Local +X or -Z runs outboard.
function lintel(out: Batch, x: number, y: number, z: number, h: number, seed: number): void {
  const alongX = x > z
  const span = Math.max(x, z)
  const depth = Math.min(x, z)
  const cut = 0.52 + (h >>> 24) * 0.0011
  const joint = (alongX ? 1 : -1) * (cut - 0.5) * span
  const core = joint - (alongX ? 1 : -1) * span * cut * 0.5
  const endLength = span * (1 - cut)
  const tip = joint + (alongX ? 1 : -1) * endLength * 0.48
  const torn = span >= 3.6 && depth >= 0.42 && y >= 0.28
  const inverted = h & 64
  const lift = inverted ? 1 : -1
  const web = torn ? depth * 0.94 : depth
  // Shear can also cross the web, leaving the long tooth against
  // the channel and uncovering the bar on the opposite cheek.
  const across = h & 16
  const bevel = inverted ? (alongX ? underEndX : underEndZ) : alongX ? endX : endZ
  out.box(
    alongX ? core : 0,
    torn ? -lift * 0.056 * y : 0,
    alongX ? 0 : core,
    alongX ? span * cut : web,
    torn ? y * 0.888 : y,
    alongX ? web : span * cut,
    stained(h & 32 ? stone[(h >>> 12) & 7] : plaster[(h >>> 3) & 3], hash32(seed ^ 0x8bcf15)),
    Material.Concrete,
  )
  out.shape(
    Shape.Mesh,
    alongX ? tip : 0,
    0,
    alongX ? 0 : tip,
    endLength * 1.04,
    across ? y * 0.96 : depth * 0.93,
    across ? depth * 0.93 : y * 0.96,
    torn ? split[(h >>> 16) & 3] : ballast[(h >>> 16) & 7],
    Material.Ruin,
    across ? (alongX ? undefined : crossEndZ) : bevel,
  )
  const width = Math.min(0.24, depth * 0.32)
  const insetDepth = torn ? width * 0.5 : Math.min(0.08, depth * 0.1)
  const side = (alongX ? 1 : -1) * (depth * 0.5 - insetDepth)
  if (torn) {
    // Only the heel of the channel survives at full depth. Run a flange
    // into the shear, then expose the opposite row of tension steel where
    // the split casting recedes (local Z < 0). Both roots enter the web.
    const sign = alongX ? 1 : -1
    const run = span * (0.84 + ((h >>> 8) & 15) * 0.01)
    const mid = sign * (run - span) * 0.46
    out.box(
      alongX ? mid : side,
      lift * 0.31 * y,
      alongX ? side : mid,
      alongX ? run : width,
      y * 0.38,
      alongX ? width : run,
      trim[(h >>> 14) & 3],
      Material.Metal,
    )
    const heel = joint - sign * 0.12
    const far = sign * span * 0.48
    const edge = -side * 0.86
    set(start, alongX ? heel : edge, -lift * y * 0.26, alongX ? edge : heel)
    set(end, alongX ? far : edge * 0.58, -lift * y * 0.34, alongX ? edge * 0.58 : far)
    out.beamBetween(start, end, Math.min(0.058, y * 0.16), 0x85442c, Material.Metal, Shape.Box)
    return
  }
  // A folded strip of cover spans the cut. Cant it about the long axis,
  // keeping its buried edge inside the core even for thin deck sections.
  const face = h & 32 ? plaster[(h >>> 3) & 3] : finish[(h >>> 12) & 7]
  const level = y * (inverted ? 0.17 : -0.17)
  const roll = axisAngle(
    set(axis, alongX ? 1 : 0, 0, alongX ? 0 : 1),
    (inverted ? 1 : -1) * (0.09 + ((h >>> 8) & 15) * 0.019),
    rotation,
  )
  out.rotatedBox(
    alongX ? 0 : side,
    level,
    alongX ? side : 0,
    alongX ? span * 0.99 : width,
    y * 0.66,
    alongX ? width : span * 0.99,
    roll,
    face,
    Material.Stone,
  )
  if (span < 2.3) return
  if ((h & 0x6000) === 0) {
    // With the outer channel stripped, the exposed tension steel runs
    // along the open side of the bevel, never through the surviving rib.
    const far = (alongX ? 1 : -1) * span * 0.49
    const cross = -side * 0.72
    set(start, alongX ? joint : cross, -level * 1.6, alongX ? cross : joint)
    set(end, alongX ? far : cross * 1.22, -level * 2.45, alongX ? cross * 1.22 : far)
    out.beamBetween(start, end, Math.min(0.059, y * 0.18), steel[h & 3], Material.Metal, Shape.Box)
    return
  }
  const stripe = h & 128 ? glass[(h >>> 8) & 3] : trim[(h >>> 8) & 3]
  const inset = (alongX ? 1 : -1) * (depth * 0.5 - width * 0.19)
  out.box(
    alongX ? core : inset,
    -level * 1.7,
    alongX ? inset : core,
    alongX ? span * cut * 0.95 : width * 0.55,
    y * 0.36,
    alongX ? width * 0.55 : span * cut * 0.95,
    stripe,
    Material.Paint,
  )
}

// The slab primitive retains formwork at -X and +Z. The rail is attached
// by its posts, not balanced on the ragged top of the remaining glass.
function fascia(out: Batch, x: number, y: number, z: number, h: number, profile: number): void {
  const alongX = x > z
  const w = Math.max(x, z)
  const short = Math.min(x, z)
  const edge = (short * 0.5 - 0.048) * (alongX ? 1 : -1)
  const span = w * (0.74 + ((h >>> 19) & 31) * 0.006)
  const middle = (w - span) * (alongX ? -0.49 : 0.49)
  const height = Math.min(y, 0.54)
  out.box(
    alongX ? middle : edge,
    (y - height) * 0.5,
    alongX ? edge : middle,
    alongX ? span : 0.16,
    height,
    alongX ? 0.16 : span,
    plaster[h & 3],
    Material.Concrete,
  )
  out.box(
    alongX ? middle : edge,
    y * 0.5 - height * 0.72,
    alongX ? edge : middle,
    alongX ? span * 0.97 : 0.18,
    height * 0.31,
    alongX ? 0.18 : span * 0.97,
    trim[(h >>> 9) & 3],
    Material.Paint,
  )
  if (profile > 2) return
  if (profile === 2) {
    // A bare return uses the four old railing records for the folded
    // apron and two unequal ties. Both bars start inside the surviving lip.
    const sign = alongX ? 1 : -1
    const foot = y * 0.5 - height * 0.25
    const reach = Math.min(short * 0.35, 0.59)
    const heel = edge - sign * reach * 0.44
    const roll = axisAngle(set(axis, alongX ? 1 : 0, 0, alongX ? 0 : 1), 0.36, rotation)
    out.rotatedBox(
      alongX ? middle : heel,
      foot + 0.16 * reach,
      alongX ? heel : middle,
      alongX ? span * 0.8 : reach,
      0.082,
      alongX ? reach : span * 0.8,
      roll,
      finish[(h >>> 6) & 7],
      Material.Concrete,
    )
    const u = middle + sign * span * 0.28
    const v = middle + sign * span * 0.17
    const knee = sign * w * 0.43
    const level = y * 0.5 + 0.08
    const color = steel[(h >>> 13) & 3]
    set(start, alongX ? u : edge, foot, alongX ? edge : u)
    set(end, alongX ? knee : heel, level, alongX ? heel : knee)
    out.beamBetween(start, end, 0.055, color, Material.Metal, Shape.Box)
    set(
      start,
      alongX ? sign * w * 0.49 : heel,
      level + reach * 0.38,
      alongX ? heel : sign * w * 0.49,
    )
    out.beamBetween(end, start, 0.055, color, Material.Metal, Shape.Box)
    set(start, alongX ? v : edge, foot, alongX ? edge : v)
    set(end, alongX ? knee : edge, level - 0.14, alongX ? edge : knee)
    out.beamBetween(start, end, 0.047, color, Material.Metal, Shape.Box)
    return
  }
  const angle = 0.13 + (h >>> 24) * 0.0024
  const length = Math.min(short * 0.64, 0.74 + ((h >>> 4) & 7) * 0.042)
  const inset = Math.cos(angle) * length * (alongX ? 1 : -1)
  const lip = edge - inset * 0.5
  const lift = Math.sin(angle) * length
  const foot = y * 0.5 - 0.028
  const roll = axisAngle(set(axis, alongX ? 1 : 0, 0, alongX ? 0 : 1), angle, rotation)
  out.shape(
    Shape.Slab,
    alongX ? middle : lip,
    foot + lift * 0.5,
    alongX ? lip : middle,
    alongX ? span * 0.93 : length,
    0.047,
    alongX ? length : span * 0.93,
    glass[(h >>> 12) & 3],
    Material.Paint,
    roll,
  )
  const rail = h & 128 ? 0x333f42 : 0xbac9c7
  for (let side = -1; side <= 1; side += 2) {
    const post = middle + side * span * 0.36
    out.rotatedBox(
      alongX ? post : lip,
      foot + lift * 0.5,
      alongX ? lip : post,
      alongX ? 0.088 : length,
      0.089,
      alongX ? length : 0.088,
      roll,
      rail,
      Material.Metal,
    )
  }
  out.box(
    alongX ? middle : edge - inset,
    foot + lift,
    alongX ? edge - inset : middle,
    alongX ? span * 0.95 : 0.11,
    0.085,
    alongX ? 0.11 : span * 0.95,
    rail,
    Material.Metal,
  )
}

// A low, crushed extraction trunk. The flange and open outlet are sized
// in metres and stay on the unbroken corner of a broad membrane sheet.
function outlet(out: Batch, x: number, y: number, z: number, h: number): void {
  const u = -x * 0.2
  const v = z * 0.13
  const top = y * 0.5
  const zinc = h & 16 ? 0xa8b0b0 : 0x898a7d
  out.box(u, top + 0.036, v, 1.04, 0.13, 0.89, 0x514c46, Material.Rubber)
  out.box(u, top + 0.19, v, 0.88, 0.23, 0.73, zinc, Material.Metal)
  const roll = axisAngle(set(axis, 1, 0, 0), -0.16 - (h >>> 24) * 0.0008, rotation)
  out.rotatedBox(u, top + 0.36, v + 0.14, 0.91, 0.29, 0.94, roll, zinc, Material.Metal)
  out.rotatedBox(
    u,
    top + 0.36 - 0.48 * 2 * roll.w * roll.x,
    v + 0.14 + 0.48 * (1 - 2 * roll.x * roll.x),
    0.787,
    0.205,
    0.04,
    roll,
    0x242929,
    Material.Rubber,
  )
}

// Common ledges of the casting and Shape.Slab. Distances along the
// break run towards +X on a transverse plate and -Z on a long one.
// Stay off the straight -Z heel of the casting, which has no runout.
const cutAlongX = [-0.02, 0.085, 0.29]
const cutAlongZ = [0.35, 0.24, 0.07]
const crossZ = [-0.36, -0.13, 0.07]
const crossX = [-0.045, 0.081, 0.195]

function brokenEdge(
  out: Batch,
  x: number,
  y: number,
  z: number,
  h: number,
  road: boolean,
  first: number,
): void {
  const span = Math.max(x, z)
  const section = Math.min(x, z)
  const scale = Math.min(section * 0.57, y * 1.36, 0.86)
  if (scale < 0.12 || span < 0.91) return
  // Cast the tooth into the parent at full thickness and bevel it towards
  // the missing corner. Leave a step in both plan and section.
  const alongX = x > z
  const seams = alongX ? cutAlongX : cutAlongZ
  const sides = alongX ? crossZ : crossX
  const root = (h >>> 28) % 3
  const d = scale * (0.76 + ((h >>> 8) & 255) * 0.0016)
  const tint = (h >>> 14) & 7
  const a = seams[root] * span - d * 0.41
  const b = Math.min(span * 0.49, seams[root] * span + d * 0.93)
  const mid = (a + b) * (alongX ? 0.5 : -0.5)
  const side = section * sides[root]
  const inverted = h & 16
  const thick = Math.min(y * 0.94, d * 1.06)
  out.shape(
    Shape.Wedge,
    alongX ? mid : side,
    (y - thick) * (inverted ? 0.45 : -0.45),
    alongX ? side : mid,
    Math.min(section - 2 * Math.abs(side), d * 1.48),
    thick,
    b - a,
    road ? stone[tint] : split[tint & 3],
    Material.Ruin,
    alongX ? (inverted ? underX : cutX) : inverted ? underZ : cutZ,
  )
  if (road || span < 2.4 || section < 0.58 || (h & 7) < 4 || out.count - first > 5) return

  // Start the exposed bars on the *other* ledges, not inside that tooth.
  const bars = section > 1.5 && span > 3.6 && h & 64 ? 2 : 1
  const gauge = Math.min(0.056, y * 0.15)
  for (let i = 0; i < bars; i++) {
    const bits = hash32(h + 17 + i)
    const ledge = (root + 1 + i) % 3
    const cross = section * sides[ledge]
    const seam = seams[ledge] * span
    const length = Math.min(span * (0.1 + (bits >>> 24) * 0.00044), 0.76, span * 0.47 - seam)
    const sign = alongX ? 1 : -1
    const base = sign * (seam - Math.min(span * 0.12, 0.38))
    const offset = sign * (seam + length * 0.43)
    const level = y * (inverted ? -0.24 : 0.24)
    const tint = oxide[(bits >>> 8) & 3]
    set(start, alongX ? base : cross, level, alongX ? cross : base)
    set(end, alongX ? offset : cross, level, alongX ? cross : offset)
    out.beamBetween(start, end, gauge, tint, Material.Metal, Shape.Box)
    const turn = bits & 512 ? 1 : -1
    const bend = turn * Math.min(length * (0.26 + (bits & 255) * 0.0022), y * 0.38 - turn * level)
    const drift = (i ? 1 : -1) * Math.min(0.27 * length, section * 0.14 - gauge)
    set(
      start,
      end.x + (alongX ? length * 0.57 : drift),
      level + bend,
      end.z + (alongX ? drift : -length * 0.57),
    )
    out.beamBetween(end, start, gauge, tint, Material.Metal, Shape.Box)
  }
}

// Freeze the envelope before the split removes walls, roof or ownership.
// Two RGB444 swatches and one byte of section data travel with the chunk;
// no reference to a live building or per-fragment retained material table.
const FACING = 4
const GLAZED = 8
const ROOF = 16
const SERVICE = 32
const TANK = 64
const BURNT = 128
// A deck can carry a membrane OR a pool, never both. Reserve their
// combination for a free cassette, independent of its crushed proportions.
const CASSETTE = ROOF | TANK
const RETURN_LEFT = 4

function pigment(rgb: number): number {
  return ((rgb >>> 12) & 0xf00) | ((rgb >>> 8) & 0xf0) | ((rgb >>> 4) & 15)
}

function swatch(code: number): number {
  return (((code & 0xf00) << 8) | ((code & 0xf0) << 4) | (code & 15)) * 17
}

// The two surviving finishes are the extrusion and what it holds: cracked
// glazing, or the exposed sill/liner. An open truss has no liner at all.
export function cassetteStamp(spec: BuildingSpec, bay: Bay, side: number): number {
  const along = side < 2 ? bay.iz : bay.ix
  let code = CASSETTE | side | (bay.flags & CHARRED ? BURNT : 0)
  const glazed = !!(bay.glass & (1 << side))
  if (bay.lattice) {
    const paint = spec.style === 'gantry' ? quay[spec.id & 3] : 0x88492f
    if (!((bay.floor + along + side) & 1)) code |= RETURN_LEFT
    return code | SERVICE | (pigment(paint) << 20)
  }
  const corner = (bay.faces & 3) && (bay.faces & 12)
  const fold = corner ? (side & 1 ? 1 : -1) * (side < 2 ? -bay.z : bay.x) : 0
  const seed = hash32(Math.imul(spec.id, 0x9e3779b9) ^ (bay.ix << 8) ^ bay.iz ^ (bay.floor << 16))
  // Keep the last socket inboard on both legs of a return. On straight
  // runs choose the failed end by address, not by subsequent spawn order.
  if (fold ? fold < 0 : seed & (1 << side)) code |= RETURN_LEFT
  if (bay.skin) {
    const silo = spec.style === 'silo'
    const trim = silo ? (spec.id & 1 ? 0x728581 : 0xad6646) : 0x945235
    const panel = silo ? 0xc4baa7 : spec.style === 'station' ? 0xe1daca : 0x978f80
    // A spent clerestory is an opening, not another shutter.
    if (silo || !bay.floor) code |= SERVICE
    if (glazed) code |= GLAZED
    return code | (pigment(glazed ? 0x30525a : panel) << 8) | (pigment(trim) << 20)
  }
  const style = frontage(spec)
  const plan = buildingPlan(spec)
  const civic = spec.style && style !== Front.Marlin && style !== Front.Garage
  const stock = civic ? civicFinish(spec, plan) : finishes[style]
  const stair = side === 3 && bay.ix === stairIndex(spec)
  let trim: number = stock.trim
  let field: number = stock.stone
  if (style === Front.Garage) {
    trim = deckBands[(plan >>> 5) & 3]
    if (glazed) field = stair ? stock.glass : 0x26515c
  } else if (style === Front.Marlin && (stair || !spec.style || bay.floor >= podiumHeight(spec, plan))) {
    const service = bay.floor >= 2 && side === 2 && !bay.x
    field = !glazed
      ? trims[seed & 3]
      : stair ? 0x245064 : service ? 0x203337 : panes[(seed >>> (3 + 3 * side)) & 7]
  } else if (glazed) {
    const film = spec.style
      ? (((seed >>> (3 * side)) & 7) - 3) * 0x030504
      : (((seed >>> side) & 3) - 1) * 0x040605
    field = stock.glass + film
  }
  return code | (glazed ? GLAZED : 0) | (pigment(field) << 8) | (pigment(trim) << 20)
}

// Use the same stock as an attached cassette before shatter clears the
// face bit. Free glass needs just its coating, not the frame's finish.
export function paneTint(spec: BuildingSpec, bay: Bay, side: number): number {
  return swatch(cassetteStamp(spec, bay, side) >>> 8)
}

export function floorStamp(spec: BuildingSpec, bay: Bay, side?: number): number {
  const walls = bay.walls
  // Put the other surviving wall on the straight -X edge of the mould.
  const mask = walls || bay.faces
  const face = side ?? (mask & 8 ? (mask & 2 ? 1 : 3) : mask & 1 ? 0 : mask & 4 ? 2 : 1)
  const top = bay.floor === spec.floors - 1
  let code = face | (walls ? FACING : 0) | (bay.flags & CHARRED ? BURNT : 0)
  if (bay.skin) {
    // Service decks carry channel steel, not domestic tile or balcony glass.
    const silo = spec.style === 'silo'
    const paint = silo
      ? spec.id & 1 ? 0x728581 : 0xad6646
      : spec.style === 'gantry' ? 0xc85929 : 0x88492f
    return code | SERVICE | (pigment(silo ? 0xc4baa7 : 0xada28c) << 8) | (pigment(paint) << 20)
  }
  const style = frontage(spec)
  const garage = style === Front.Garage
  const civic = spec.style && style !== Front.Marlin && !garage
  const plan = civic ? buildingPlan(spec) : 0
  const stock = civic ? civicFinish(spec, plan) : finishes[style]
  let bed = stock.stone
  let trim = style === Front.Marlin ? 0x448986 : stock.trim
  if (garage) {
    code |= SERVICE
    bed = bay.faces ? 0x796f63 : 0x524f4d
  } else if (top && poolFit(spec, bay.ix, bay.iz) === 'pool') {
    code |= TANK
    bed = 0xb9c7bd
    trim = 0x225065
  } else if (top) {
    code |= ROOF
    bed = civic && spec.style !== 'spire' ? roofMembrane(spec, bay.ix, bay.iz, plan) : stock.roof
  }
  if (walls & bay.glass & (1 << face) && !garage) {
    code |= GLAZED
    // The rooftop return is the last pane in its own shoe; there is
    // no matching ceramic course on a membrane to inherit the trim.
    if (code & ROOF) trim = stock.glass
  }
  return code | (pigment(bed) << 8) | (pigment(trim) << 20)
}

// The split casting is built with its sound perimeter return on +Z.
// Turn the entire kit, including the buried ends of the bars, into the
// original bay frame once at fracture, not each time the body moves.
function orientFracture(out: Batch, first: number, face: number): void {
  if (face === 3) return
  // Only yaw changes. Apply it in place, keeping rotate's operation
  // order for the contact points on the exposed steel.
  const { y: s, w: c } = face === 0 ? lengthZ : face === 1 ? cutX : cutZ
  const d = out.data
  for (let i = first * out.stride; i < out.count * out.stride; i += out.stride) {
    const dx = 2 * s * d[i + 2]
    const dz = -2 * s * d[i]
    d[i] = d[i] + c * dx + s * dz
    d[i + 2] = d[i + 2] + c * dz - s * dx
    const x = d[i + 8], y = d[i + 9], z = d[i + 10], w = d[i + 11]
    d[i + 8] = c * x + s * z
    d[i + 9] = c * y + s * w
    d[i + 10] = c * z - s * x
    d[i + 11] = c * w - s * y
  }
  out.touch()
}

const acrossPane = quat(Math.SQRT1_2, 0, 0, Math.SQRT1_2)
const returnPane = quatMul(cutZ, acrossPane)

// Work in the same (right, up, out) basis as the standing face. The
// pocket and jamb stay together. The projecting head tears past the
// last fixing and folds down, leaving the far half of the light open.
function cassette(
  out: Batch,
  w: number,
  h: number,
  d: number,
  stamp: number,
  bits: number,
  steel: boolean,
): void {
  const hand = stamp & RETURN_LEFT ? -1 : 1
  const hot = stamp & BURNT
  const metal = Material.Metal
  const trim = hot ? 0x493e37 : swatch(stamp >>> 20)
  const zinc = hot ? 0x74645a : 0xbac9c7
  const field = swatch(stamp >>> 8)
  const truss = !field
  const glass = stamp & GLAZED
  const sheet = glass || ((stamp & SERVICE) && !truss)
  const section = Math.min(0.14, h * 0.19, w * 0.077)
  const cut = 0.54 + ((bits >>> 8) & 255) * 0.00079
  const joint = hand * (cut - 0.5) * w
  const post = -hand * 0.39 * w
  const top = (h - section) / 2
  const turn = hand > 0 ? acrossPane : returnPane

  // The broken precast toe exposes aggregate behind the continuous
  // channel. On a pulled frame only the channel and socket come away.
  if (!steel) {
    const face = hot ? 0x665950 : sheet || truss ? cement[bits & 3] : field
    const run = w * (0.88 + (bits >>> 24) * 0.00047)
    const spall = bits & 64
    out.shape(Shape.Mesh, hand * (run - w) * 0.5, -h * 0.34, -d * 0.06,
      run, spall ? h * 0.32 : d * 0.88, spall ? d * 0.88 : h * 0.32,
      face, Material.Ruin, spall ? (hand > 0 ? upsideDown : cutZ) : turn)
  }
  // Crushing can thicken the concrete toe, not the glazing extrusion.
  const track = Math.min(d, 0.22)
  const at = (d - track) / 2
  const sill = steel ? -top : -h * 0.2
  if (steel || sheet || truss)
    out.box(-hand * w * 0.065, sill, at + track * 0.105, w * 0.87, section, track * 0.79,
      truss && !hot ? 0x444849 : trim, metal)
  out.box(post, 0, at, section, h * 0.96, track * 0.92, trim, metal)
  out.box(hand * (cut - 1) * w * 0.5, top, at, cut * w, section, track * 0.82, trim, metal)
  set(start, joint, top, at + track * 0.11)
  set(end, hand * (w - section) * 0.5, h * (0.08 - (bits & 31) * 0.01), start.z)
  out.beamBetween(start, end, section * 0.78, zinc, metal, Shape.Box, 0, track * 0.53)

  if (sheet) {
    // Straight edge in the post, fractured edge out in the opening.
    // No emissive room shader on the piece of laminate in the shoe.
    out.shape(Shape.Mesh, (post + joint) / 2, (top + sill) / 2, at + track * 0.09,
      Math.abs(joint - post), Math.min(0.036, track * 0.28), top - sill,
      hot ? (glass ? 0x292725 : 0x675750) : field, glass ? Material.Paint : metal, turn)
  } else {
    // With the pane gone the sprung second jamb hangs from its head.
    // An industrial diagonal instead ties the two intact chord nodes.
    set(start, joint, top, at)
    set(end, truss ? post : joint - hand * h * 0.22, truss ? sill : sill + h * 0.18, at)
    out.beamBetween(start, end, section * 0.74, truss ? trim : zinc, metal, Shape.Box, 0, track * 0.61)
  }
  if (steel) {
    // The clamp wraps the jamb foot, not the missing sheet.
    out.box(post, sill + section * 0.2, at - track * 0.02,
      section * 1.95, section * 1.34, track * 0.96, zinc, metal)
  }
}

// Run tension steel along the span, whichever way the shear travelled.
// The crossed casting exchanges X and -Z: the first root must go all the
// way back to its .34 shoulder, not into the deep notch beside it.
function stirrup(
  out: Batch,
  x: number,
  y: number,
  z: number,
  grain: number,
  full: boolean,
  crossed: boolean,
): void {
  const alongX = x >= z
  const gauge = Math.min(0.059, y * 0.13)
  const line = (grain & 7) * 0.008
  const reach = 0.33 + ((grain >>> 6) & 31) * 0.004
  const lift = y * (0.23 + ((grain >>> 11) & 15) * 0.01)
  const tint = oxide[(grain >>> 17) & 3]
  const across = alongX ? -z * (0.39 + line) : x * ((crossed ? 0.315 : 0.17) + line)
  const heel = crossed ? -x * 0.34 : -x * 0.24
  const embed = crossed ? z * 0.18 : z * 0.07
  set(start, alongX ? heel : across, -y * 0.16, alongX ? across : embed)
  set(end, alongX ? x * reach * 0.66 : across, -y * 0.19, alongX ? across : -z * reach * 0.69)
  out.beamBetween(start, end, gauge, tint, Material.Metal, Shape.Box)
  const snapped = grain & 32
  set(
    start,
    x * (alongX ? reach : snapped ? 0.32 : 0.109),
    snapped ? -lift : lift,
    -z * (alongX ? (snapped ? 0.44 : 0.295) : reach),
  )
  out.beamBetween(end, start, gauge, 0xa45430, Material.Metal, Shape.Box)
  if (!full) return
  if (snapped) set(start, x * (alongX ? 0.26 : 0.046), lift, -z * (alongX ? 0.31 : 0.433))
  // Bury the return in the paste behind the second exposed nose.
  set(end, x * 0.026, y * (snapped ? -0.16 : 0.19), -z * (crossed ? 0.16 : 0.24))
  out.beamBetween(start, end, gauge, tint, Material.Metal, Shape.Box)
}

// The retained field and the broken last course part at a straight
// joint. Use the actual membrane on roofs, two ceramic leaves on room
// floors and an exposed wear band on service decks. All seat in the core.
function surface(
  out: Batch,
  x: number,
  top: number,
  z: number,
  cover: number,
  stamp: number,
  grain: number,
  bed: number,
  trim: number,
  peeled: boolean,
): void {
  const joint = -x * (0.165 + ((grain >>> 8) & 15) * 0.006)
  const edge = x * 0.486
  const roof = stamp & ROOF
  const service = stamp & SERVICE
  const level = top - cover * (roof || service ? 0.59 : 0.5)
  const mat = roof ? Material.Roof : service ? Material.Concrete : Material.Stone
  const seam = Math.min(0.047, cover * 0.68)
  const w = edge + joint - seam
  const left = -edge + w * 0.5
  // A snapped mat strips a course back from the free edge. A bonded
  // sheet can part across the bed instead of exactly following the core.
  const loss = grain & 32 ? Math.min(0.84, x * 0.17, z * 0.16) : 0
  const last = x * (0.32 + ((grain >>> 19) & 7) * 0.017) - loss
  const span = last - joint
  const length = z * (0.52 + ((grain >>> 22) & 15) * 0.012) - loss * 0.63
  const across = grain & 0x40000000
  const back = z * 0.394
  if (peeled) {
    // A triangular remnant of the last tile. Its square corner is still
    // against the bed joint; the broken diagonal opens up the cast face.
    out.shape(Shape.Wedge, joint + span * 0.5, level, back - length * 0.5,
      cover, length, span, bed, mat, acrossBed)
  } else {
    out.shape(Shape.Slab, joint + span * 0.5, level, back - length * 0.5,
      across ? length : span, cover, across ? span : length, bed, mat, across ? crossFloor : undefined)
  }
  if (roof || service) {
    out.box(left, level, 0, w, cover, z * 0.79, bed, mat)
    // Folded lead along a roof lap, or a painted channel on a works deck.
    out.box(
      joint - seam,
      top - cover * 0.69,
      z * 0.046,
      Math.min(service ? 0.19 : 0.115, w * 0.44),
      cover * 1.38,
      z * 0.704,
      roof ? 0x525958 : trim,
      roof ? Material.Metal : Material.Paint,
    )
    return
  }
  const split = z * (0.008 + ((grain >>> 15) & 15) * 0.009)
  const run = back - split
  out.box(left, level, back - run * 0.5, w, cover, run, bed, Material.Concrete)
  const leaf = split + z * 0.352 - seam
  out.box(left, level, split - seam - leaf * 0.5, w, cover, leaf, trim, Material.Paint)
}

const splitSide = quat(0, 0, Math.SQRT1_2, Math.SQRT1_2)

// Work in the casting's own X/Z section. Start a diagonal spall behind
// either the .07 shoulder or the -.13 re-entrant. Both cuts leave the
// low heel clear for the mat. Limit the breakout by cover depth in metres:
// a six metre floor doesn't grow a three metre knife edge.
function breakout(
  out: Batch,
  w: number,
  y: number,
  d: number,
  grain: number,
  crossed: boolean,
): void {
  const shoulder = grain & 128
  const rootX = shoulder ? w * 0.19 : -w * 0.025
  const rootZ = d * (shoulder ? 0.07 : -0.13)
  const run = Math.min(1.45, w * (shoulder ? 0.23 : 0.38), y * (1.38 + ((grain >>> 19) & 15) * 0.088))
  const rake = Math.min(d * (shoulder ? 0.17 : 0.09), run * (0.24 + ((grain >>> 23) & 7) * 0.09))
  const width = Math.min(1.08, d * 0.22, w * 0.18, y * 1.6)
  const u = rootX + run * 0.5
  const v = rootZ - rake * 0.5
  // A through shear leaves a deep key tapering in plan. A cover
  // failure instead tapers vertically down to the soffit bearing.
  const key = grain & 8
  const height = y * (key ? 0.7 : 0.5 + ((grain >>> 26) & 7) * 0.04)
  // Map the wedge's +Z tip to (run, -rake), or (rake, -run) across
  // the diagonal. Batch normalises the half-angle pair on submission.
  const length = Math.sqrt(run * run + rake * rake)
  rotation.x = rotation.z = 0
  rotation.y = length + (crossed ? run : rake)
  rotation.w = crossed ? rake : run
  out.shape(
    Shape.Wedge,
    crossed ? -v : u,
    (height - y) * 0.5 + y * 0.016,
    crossed ? -u : v,
    key ? height : width,
    key ? width : height,
    length,
    split[(grain >>> 12) & 3],
    Material.Ruin,
    key ? quatMul(rotation, splitSide, tilt) : rotation,
  )
}

// At most twelve records: core, downstand, torn tongue, soffit, three
// bars, three finishes and two folds. Thin strips shed the soffit and a
// leg of the stirrup before losing the underlying bonded finish.
function floor(out: Batch, x: number, y: number, z: number, stamp: number, grain: number): void {
  const full = x * z * y >= 5.4 && Math.min(x, z) >= 2.03
  const burnt = stamp & BURNT
  const bed = burnt ? 0x746459 : swatch(stamp >>> 8)
  const trim = burnt ? 0x493b32 : swatch(stamp >>> 20)
  const cover = Math.min(0.088, y * 0.16)
  // The shoe and its turned-up return occupy part of a folded deck's
  // own height. Don't hang a second thickness above its collision box.
  const rise = stamp & FACING ? Math.min(0.155, y * 0.15) : 0
  const top = y * 0.5 - rise
  const base = -y * (full ? 0.254 : 0.335)
  const cap = top - cover * 0.72
  // Either shear can release the same bay. Exchange the long and short
  // cheeks about the diagonal, leaving the -X/+Z formwork seat intact.
  const crossed = (grain & 0x80000000) !== 0
  // Recess the edge behind the attached sill. The shoe, not a second
  // coplanar face of concrete, owns the outermost plane of the fold.
  const seat = stamp & FACING ? 0.008 : 0
  const widthX = crossed ? z - seat : x
  const depthZ = crossed ? x : z - seat
  out.shape(
    Shape.Mesh,
    0,
    (cap + base) * 0.5,
    -seat * 0.5,
    widthX,
    cap - base,
    depthZ,
    burnt ? 0x666160 : cement[(grain >>> 27) & 3],
    Material.Ruin,
    crossed ? crossFloor : undefined,
  )

  // The rear rib and descending tongue remain at bearing height.
  const run = x * (0.79 + ((grain >>> 8) & 15) * 0.008)
  const channel = stamp & SERVICE
  out.shape(
    channel ? Shape.Box : Shape.Wedge,
    run * 0.5 - x * 0.49,
    -y * 0.322,
    z * 0.346,
    channel ? run : z * 0.21,
    y * 0.356,
    channel ? z * 0.21 : run,
    channel ? trim : burnt ? 0x625b54 : stained(plaster[grain & 3], grain >>> 15),
    channel ? Material.Metal : Material.Ruin,
    channel ? undefined : cutX,
  )
  breakout(out, widthX, y, depthZ, grain, crossed)
  if (full) {
    // The split travels along the bottom mat before tearing through
    // the soffit. This second contour beds into the core above the
    // steel line; its underside shares the rib's bearing at -y/2.
    const depth = z * (0.63 + ((grain >>> 19) & 15) * 0.006)
    const width = x * (0.82 + ((grain >>> 12) & 15) * 0.01)
    out.shape(Shape.Slab, width * 0.5 - x * 0.49, -y * 0.347, z * 0.238 - depth * 0.5,
      crossed ? depth : width, y * 0.306, crossed ? width : depth,
      burnt ? 0x50443c : stained(cement[(grain >>> 3) & 3], grain >>> 7),
      Material.Ruin, crossed ? crossFloor : undefined)
  }
  stirrup(out, x, y, z, grain, full, crossed)
  surface(out, x, top, z, cover, stamp, grain, bed, trim, full)

  if (stamp & FACING) {
    const h = Math.min(0.54, y * 0.74)
    const mid = run * 0.5 - x * 0.475
    out.box(
      mid,
      top - h / 2 - 0.009,
      z * 0.5 - 0.084,
      run,
      h,
      0.168,
      stamp & ROOF && !burnt ? 0xd8cbb7 : bed,
      Material.Concrete,
    )
    // The shoe remains inside the sill; the torn end of the return
    // rises into the light. The higher, glazed fold survives only on a
    // panel that hadn't already given up its glass to a separate body.
    const glazed = stamp & GLAZED
    const angle = (glazed ? 0.29 : 0.11) + (grain >>> 27) * 0.009
    const depth = Math.min(z * 0.31, glazed ? 0.79 : 0.48, rise / Math.sin(angle))
    const roll = axisAngle(set(axis, 1, 0, 0), angle, rotation)
    const gauge = Math.min(0.081, y * 0.12)
    out.shape(
      glazed ? Shape.Slab : Shape.Wedge,
      mid,
      top - gauge * 0.5 + depth * 0.5 * Math.sin(angle),
      z * 0.5 - 0.072 - depth * 0.5 * Math.cos(angle),
      run * 0.91,
      gauge,
      depth,
      trim,
      glazed ? Material.Paint : Material.Metal,
      glazed ? roll : quatMul(roll, cutZ, tilt),
    )
  } else if (full && !(stamp & (SERVICE | TANK))) {
    // Ceiling panel still caught by the rear rib. Its free corner peels
    // down, exposing the recessed bed and the torn edge from below.
    const roll = axisAngle(set(axis, 1, 0, 0), -Math.atan2(y * 0.13, z * 0.52), rotation)
    out.shape(
      Shape.Wedge,
      x * 0.083,
      -y * 0.398,
      z * 0.043,
      x * 0.57,
      y * 0.072,
      z * 0.52,
      burnt ? 0x605245 : 0xeadcc4,
      Material.Concrete,
      quatMul(roll, cutZ, tilt),
    )
  }
}

// Smaller pieces expose either nose of the same casting. Follow the
// height of the belt too: the second ledge is below the mid-plane.
function aggregate(out: Batch, x: number, y: number, z: number, grain: number): void {
  if (Math.min(x, z) < 1.35 || y < 0.42) return
  const upper = grain & 1
  const size = Math.min(0.43, x * 0.22, y * 0.67, z * 0.24)
  out.shape(
    Shape.Rock,
    x * (upper ? 0.36 : 0.154) - size * 0.08,
    y * (upper ? 0.04 : -0.15),
    z * (upper ? 0.07 : -0.24),
    size,
    size * 0.89,
    size * 1.32,
    gravel[(grain >>> 3) & 3],
    Material.Ruin,
  )
  if (grain & 4) stirrup(out, x, y, z, grain, false, false)
}

// A peeled plank splits along the grain. The two exposed fibres start in
// the dark stock and run out at different lengths inside the parent OBB.
function plank(out: Batch, x: number, y: number, z: number, h: number): void {
  const vertical = y > Math.max(x, z)
  const alongX = !vertical && x > z
  const run = vertical ? y : alongX ? x : z
  const width = alongX ? z : x
  const depth = vertical ? z : y
  const cut = 0.58 + (h >>> 24) * 0.00095
  const heel = (cut - 1) * run * 0.5
  out.box(
    alongX ? heel : 0,
    vertical ? heel : 0,
    vertical || alongX ? 0 : heel,
    alongX ? run * cut : x,
    vertical ? run * cut : y,
    vertical || alongX ? z : run * cut,
    timber[h & 3],
    Material.Wood,
  )
  const root = run * (cut - 0.56)
  for (let i = 0; i < 2; i++) {
    const tip = run * (i ? 0.33 + ((h >>> 10) & 15) * 0.009 : 0.5)
    const mid = (root + tip) * 0.5
    const side = width * (h & 16 ? -1 : 1) * (i ? 0.29 : -0.21)
    out.shape(
      Shape.Mesh,
      alongX ? mid : side,
      vertical ? mid : 0,
      vertical ? 0 : alongX ? side : mid,
      tip - root,
      vertical ? width * (i ? 0.4 : 0.56) : depth * (i ? 0.61 : 0.96),
      vertical ? depth * (i ? 0.61 : 0.96) : width * (i ? 0.4 : 0.56),
      i ? fibres[(h >>> 5) & 3] : timber[(h >>> 3) & 3],
      Material.Wood,
      vertical ? postEnd : alongX ? undefined : lengthZ,
    )
  }
}

// Append one rigid assembly to a local page bound to the split casting.
// Rods, skin, aggregate and fractured edge turn with the parent, even when
// a contact needs its actual steel before the first draw.
export function buildShard(
  out: Batch,
  material: DebrisSpawn['material'],
  size: V3,
  seed: number,
  fracture = 0,
): void {
  const first = out.count
  const x = size.x,
    y = size.y,
    z = size.z
  const h = hash32(seed)
  if ((fracture & CASSETTE) === CASSETTE && (material === 'steel' || material === 'concrete')) {
    const side = fracture & 3
    cassette(out, side < 2 ? z : x, y, side < 2 ? x : z, fracture, h, material === 'steel')
    orientFracture(out, first, side)
    return
  }
  const wide = Math.max(x, z),
    short = Math.min(x, z)
  const chip = Math.max(wide, y) < 1.25
  if (material === 'wood') {
    if (chip) out.shape(Shape.Slab, 0, 0, 0, x, y, z, fibres[h & 3], Material.Wood)
    else plank(out, x, y, z, h)
    return
  }
  if (material === 'steel') {
    const tint = steel[h & 3]
    const mat = Material.Metal
    if (chip) {
      out.shape(h & 4 ? Shape.Slab : Shape.Wedge, 0, 0, 0, x, y, z, tint, mat)
    } else if (wide > 2.2 && short < 0.32 && y > 0.16 && y < wide * 0.38) {
      foldedFrame(out, x, y, z, h)
    } else if (y > wide * 1.4) {
      // Torn I-section with a permanent kink in web and both flanges.
      const bend = (h & 8 ? -1 : 1) * (0.17 + (h >>> 24) * 0.0021)
      const cut = 0.55 + ((h >>> 8) & 255) * 0.0009
      const tail = y * (1 - cut)
      axisAngle(set(axis, 0, 0, 1), bend, rotation)
      const tipX = -Math.sin(bend) * tail * 0.5
      const tipY = y * (cut - 0.5) + Math.cos(bend) * tail * 0.5
      for (let i = -1; i <= 1; i++) {
        const width = i ? x : x * 0.17
        const depth = i ? z * 0.14 : z
        const color = i ? steel[(h >> 3) & 3] : tint
        out.box(0, -tail * 0.5, i * z * 0.43, width, y * cut, depth, color, mat)
        out.rotatedBox(tipX, tipY, i * z * 0.43, width, tail * 1.07, depth, rotation, color, mat)
      }
    } else pressing(out, x, y, z, h)
    return
  }
  if (material === 'glass') {
    // Only the opaque shoe belongs in the casting stream. The glass
    // itself has a thin, transmitting section independent of the shoe.
    const alongX = x > z
    if (!chip && wide > 0.78 && h & 4) {
      // The two surviving straight edges of this cut are the channel
      // seats. No room lighting or out-of-plane wedge on a thin pane.
      const jaw = Math.min(x, z) + 0.03
      const length = alongX ? x : z
      out.box(
        alongX ? -0.17 * x : 0,
        -y * 0.48,
        alongX ? 0 : z * 0.15,
        alongX ? length * 0.65 : jaw,
        0.064,
        alongX ? jaw : length * 0.69,
        0x8e9f9c,
        Material.Metal,
      )
    }
    return
  }

  const road = material === 'asphalt'
  if (chip) {
    // One record per small spall, with the fracture in the plane of
    // the parent. Even an undressed road chip keeps its binder edge.
    const coarse = wide > 0.64 && (h & 2) !== 0
    const shape = coarse ? Shape.Mesh : road || (h & 1) === 0 ? Shape.Slab : Shape.Rock
    const tint = (h >>> 8) & 7
    const color = road ? asphalt[tint & 3] : h & 16 ? stone[tint] : ballast[tint]
    // Free concrete chips have no retained edge. Keep their parent plane,
    // but let adjacent splinters show different cheeks of the same stone.
    const turn = road || fracture ? 0 : (h >>> 5) & 3
    out.shape(
      shape,
      0,
      0,
      0,
      turn & 1 ? z : x,
      y,
      turn & 1 ? x : z,
      color,
      road ? Material.Road : Material.Ruin,
      chipTurns[turn],
    )
    return
  }
  if (!road && wide > 1.42 && wide > 1.85 * y && y > 1.48 * short) {
    // A folded edge plate retains its whole section, unlike a light
    // wall return with the same aspect. The exposed end is across its span.
    if ((fracture & FACING) && short >= 0.58 && wide > 2.6) {
      const end = (x > z ? 0 : 2) | (h & 1)
      buildSection(out, size, end === (fracture & 3) ? end ^ 1 : end, Math.min(2, y / short), seed, fracture)
    } else wall(out, x, y, z, h, fracture)
    return
  }
  if (!road && (y > 1.85 * wide || (short > wide * 0.8 && y > wide * 1.3))) {
    pier(out, x, y, z, h, seed)
    return
  }

  // Crushing shortens the span before it thins the course. A short,
  // thick folded deck can still carry part of its screed or soffit.
  const slab = road || y < short * 0.64 || (wide > 1.08 && y < wide * 0.76 && y < short * 1.34)
  // The dark binder and the exposed broken course are separate from the
  // bright cast face. Don't key the core tint to the survival roll in h.
  if (fracture) {
    const face = fracture & 3
    const w = face < 2 ? z : x
    const d = face < 2 ? x : z
    if (short >= 1.6 && wide >= 2.4 && y >= 0.2) {
      floor(out, w, y, d, fracture, hash32(seed ^ 0x3972d6))
    } else {
      // A second break can reduce the deck to a narrow strip. Keep
      // the same bonded finish, never grow a new rail or roof fixture.
      const gauge = Math.min(0.074, y * 0.25)
      out.shape(Shape.Mesh, 0, -gauge * 0.36, 0, w, y - gauge * 0.72, d, cement[h & 3], Material.Ruin)
      out.shape(
        Shape.Slab,
        -w * 0.134,
        (y - gauge) * 0.5,
        d * 0.109,
        w * 0.69,
        gauge,
        d * 0.74,
        fracture & BURNT ? 0x746459 : swatch(fracture >>> 8),
        fracture & ROOF ? Material.Roof : Material.Stone,
      )
      brokenEdge(out, w, y, d, h, false, first)
    }
    orientFracture(out, first, face)
    return
  }
  const bits = hash32(h ^ 0xaace59)
  if (!road && slab && wide > short * 1.65 && (bits & 3) !== 0) {
    lintel(out, x, y, z, bits, seed)
    return
  }
  if (!road && slab && short >= 2.4 && wide >= 3.6 && y >= 0.28) {
    // Unstamped broad decks have no evidence of rooms, glazing or plant.
    const stock = SERVICE | (pigment(cement[bits & 3]) << 8) | (pigment(steel[h & 3]) << 20)
    floor(out, x, y, z, stock, hash32(seed ^ 0x3972d6))
    return
  }
  const tint = (bits >>> 21) & 7
  const dark = !road && bits & 0x10000
  const color = road ? stone[tint] : dark ? stained(cement[tint & 3], bits) : cement[tint & 3]
  const core = road ? Shape.Slab : slab ? Shape.Mesh : Shape.Rock
  out.shape(core, 0, 0, 0, x, y, z, color, Material.Ruin)
  if (road) roadSkin(out, x, y, z, h)
  if (!slab) {
    // A compact spall has no long formwork edge. Break up the aggregate
    // with a remnant of one cast face, inset through the parent stone.
    const side = h & 8 ? -1 : 1
    out.shape(
      h & 16 ? Shape.Wedge : Shape.Slab,
      -x * 0.09,
      y * side * 0.29,
      z * 0.03,
      x * (0.55 + (h >>> 24) * 0.0014),
      y * 0.36,
      z * 0.78,
      h & 32 ? plaster[h & 3] : h & 64 ? finish[(h >>> 8) & 7] : stone[(h >>> 8) & 7],
      h & 32 ? Material.Stone : h & 64 ? Material.Concrete : Material.Ruin,
      yawQuat(((h >>> 16) & 255) * 0.009, rotation),
    )
    return
  }
  const grain = hash32(seed ^ 0x3972d6)
  if (!road && short > 0.35 && wide > 1.56) {
    const profile = bits & 7
    const broad = wide > 2.47 && short > 0.87
    const membrane = profile === 7 && wide > 3.1 && short > 1.96
    const rim = broad && profile < 5
    const strip = !rim && !membrane && (profile < 3 || wide > short * 2.45)
    const face = membrane || rim || bits & 8 ? 1 : -1
    const cover = 0.52 + ((bits >>> 8) & 255) * 0.0017
    // The finish peels back farther across a narrow lintel than along
    // it. Keep its straight return keyed into the surviving -X/+Z corner.
    const alongX = x > z
    const fx = strip ? (alongX ? 0.95 : 0.43) : cover
    const fz = strip ? (alongX ? 0.43 : 0.95) : 0.63 + (bits >>> 24) * 0.00132
    const thickness = Math.min(y * 0.23, 0.072)
    const facing = (bits >>> 5) & 7
    let finishColor = rim || bits & 16 ? plaster[facing & 3] : finish[facing]
    if (membrane) finishColor = 0x6b6860
    else if (strip) finishColor = glass[facing & 3]
    else finishColor = stained(finishColor, grain >>> 8)
    out.shape(
      Shape.Slab,
      -x * (1 - fx) * 0.47,
      face * (y * 0.5 + thickness * 0.13),
      z * (1 - fz) * 0.47,
      x * fx,
      thickness,
      z * fz,
      finishColor,
      membrane ? Material.Roof : strip ? Material.Paint : Material.Stone,
    )
    if (rim) fascia(out, x, y, z, bits, profile)
    else if (membrane) outlet(out, x, y, z, bits)
    else if (strip) {
      const band = Math.min(0.14, short * 0.24)
      const depth = Math.min(0.21, y * 0.56)
      out.box(
        alongX ? -x * 0.18 : -x * 0.49,
        face * (y - depth) * 0.5,
        alongX ? z * 0.49 : z * 0.16,
        alongX ? x * 0.62 : band,
        depth,
        alongX ? band : z * 0.66,
        plaster[facing & 3],
        Material.Concrete,
      )
    }
  }
  brokenEdge(out, x, y, z, bits, road, first)
  if (!road && out.count > first + 1) aggregate(out, x, y, z, grain)
}
