import { add, axisAngle, copy, quat, quatMul, rotate, set, sub, v3, yawQuat } from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, INSTANCE_WORDS, Material, Shape } from '../core/scene'
import { STEP, waterLevel } from '../core/world'
import type { BodyView, DamageCause, DebrisSpawn, World } from '../core/world'
import { Chunk } from '../sim/debris'
import { fighter } from './aircraft'
import { breachSkin, hotSection, motorPhase } from './flagship'
import { airframe, strippedMotor, tornBattery, yieldedRail } from './flight-deck'
import type { Unit } from './squad'

type Section = 'deck' | 'hold' | 'end' | 'island' | 'spar' | 'pod' | 'axle' | 'pad' | 'well'
export interface Panel {
  material?: DebrisSpawn['material']
  motor?: number
  foil?: 'flap' | 'fin' | 'tail'
  offset: V3
  size: V3
  weight: number
  loose: boolean
  section?: Section
  mount?: Quat
  tank?: 'engine' | 'wing'
  skin?: Batch
  carried?: Batch
  scorchedSkin?: Batch
  displacement?: number
  wound?: V3
  hotUntil?: number
}

// Bulkhead centres, not a voxelisation of the carrier. Dimensions leave a
// little clearance at each seam so touching parts don't explode apart when
// they first enter the rigid solver. Only sealed cells trap significant air.
export function carrierPlates(): Panel[] {
  const list: Panel[] = []
  function cell(
    section: Section,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    weight: number,
    displacement: number,
  ) {
    list.push({
      section,
      offset: v3(x, y, z),
      size: v3(w, h, d),
      weight,
      displacement,
      loose: section === 'axle',
      carried:
        section === 'deck' || section === 'hold' || section === 'spar' || section === 'end'
          ? new Batch(32)
          : undefined,
      skin:
        section === 'axle'
          ? airframe.cap
          : section === 'pod' || section === 'pad' || section === 'well'
            ? undefined
            : new Batch(64),
    })
  }
  for (const s of [-1, 1]) {
    // Two foam galleries survive at each threshold. Only one is continuous
    // through the magazines. Count their net cross section, not the torn
    // box surrounding them. An undamaged threshold floats nearly awash.
    for (let z = -24; z <= 24; z += 12) {
      const foam = Math.abs(z) === 24 ? 2.48 : z === s * 12 ? 2.28 : 0.81
      cell('deck', s * 7.18, 2.69, z, 14.23, 2.58, 11.84, 29, 3.75 + 11.84 * foam)
    }
    for (let z = -11.5; z <= 15.5; z += 9)
      cell('hold', s * 6.2, -3.68, z, 12.26, 9.42, 8.87, 72, z === 6.5 ? 21 : 13)
    cell('spar', s * 18.25, 0.8, 4, 7.42, 4.16, 14.15, 46, 18)
    for (const m of [-1, 1]) {
      cell('pod', s * (31 + m * 4.52), 0, 4, 8.45, 8.45, 15.31, 74, m < 0 ? 16 : 22)
      list.at(-1)!.motor = (s < 0 ? 0 : 2) + (m < 0 ? 0 : 1)
    }
    cell('axle', s * 40.35, 0, 4, 1.18, 4.55, 4.55, 2.9, 0.45)
    if (s < 0) list.at(-1)!.mount = yawQuat(Math.PI)
  }
  cell('pad', 0, airframe.padY(0), 14, 14.47, 1.33, 14.47, 14.4, 5)
  for (let x = -7; x <= 7; x += 7) cell('well', x, airframe.wellY(0), -13, 5.84, 0.58, 9.76, 5.2, 2)
  cell('end', 0, -3.3, -22.6, 17.46, 9.08, 12.98, 58, 15)
  cell('end', 0, -3.3, 24.5, 17.46, 9.08, 8.85, 52, 12)
  cell('island', 10.4, 6.04, 4, 5.27, 3.69, 11.62, 34, 9)
  return list
}

const identity = quat(),
  origin = v3(),
  X = v3(1),
  Z = v3(0, 0, 1)
const shaft = axisAngle(X, Math.PI / 2)
const q = quat(),
  inverse = quat(),
  pt = v3()
const iron = 0x343c3e,
  cut = 0x734937,
  steel = 0xa39c8e

// A through wound vents the trapped air, never the steel itself.
function flood(part: Panel, u: Unit, loss: number): number {
  const metal = (part.weight * u.mass) / 7.85
  return metal + (part.displacement! - metal) * (1 - loss)
}

function stained(rgb: number, k: number): number {
  return (((rgb >>> 16) * k + 7) << 16) | ((((rgb >>> 8) & 255) * k + 4) << 8) | ((rgb & 255) * k)
}

// The movable assemblies don't go through move(). Bake fouling into their
// released copy only. Soot collects at the shaft and between iris leaves;
// leave the outer blade edges and a few flecks of recognition paint.
function foul(skin: Batch, phase: number): void {
  const { data, words } = skin
  for (let i = 0; i < skin.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    const bits = words[i + 7]
    const rgb = bits & 0xffffff
    const x = data[i],
      z = data[i + 2]
    const patch = Math.sin(x * 0.87 + z * 1.22 + phase)
    const hub = bits >>> 28 === Shape.Cone || rgb >>> 16 > 240
    const shade = hub ? 0.28 : 0.55 + 0.19 * patch
    words[i + 7] = (bits & 0xff000000) | stained(rgb, shade)
  }
  skin.touch()
}

function railRoll(c: V3): number {
  return Math.sign(c.x) * (0.32 * Math.sin(c.z * 0.34 + c.x) - 0.12)
}

// Re-parent the actual paint, glass, blades and skin in local coordinates.
// Only the *interior* of the cut needs new geometry. Templates are immutable
// after construction and shared across all shots of this aircraft type.
function move(
  part: Panel,
  source: Batch,
  i: number,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
): void {
  const a = source.data,
    bits = source.words[i + 7],
    p = part.offset
  set(pt, x - p.x, y - p.y, z - p.z)
  set(q, a[i + 8], a[i + 9], a[i + 10])
  q.w = a[i + 11]
  const r = part.mount
  if (r) {
    set(inverse, -r.x, -r.y, -r.z)
    inverse.w = r.w
    rotate(inverse, pt, pt)
    quatMul(inverse, q, q)
  }
  let rgb = bits & 0xffffff
  // The same sheared planform tiles the original skin. Do not expose the
  // bent lips, black fracture webs or rolled paint until this bay releases.
  part.carried?.shape(bits >>> 28, pt.x, pt.y, pt.z, w, h, d, rgb, (bits >>> 24) & 15, q)
  if (part.section) {
    // Carry paint, louvres and joint covers through the same fold as
    // their mounting strip. Keep the threshold stencil on the flat run.
    const rail = part.section === 'deck' && Math.abs(x) >= 11 && y >= 2.8
    const vent = (rail || part.section === 'spar') && h < 0.2 && w > 2 && d > 0.4 && d < 1
    const warp = Math.sin(x * 0.9 + z * 0.35 + p.z)
    if (rail) {
      const hingeX = Math.sign(x) * 11 - p.x
      const hingeY = 3.44 - p.y
      axisAngle(Z, railRoll(p), inverse)
      pt.x -= hingeX
      pt.y -= hingeY
      rotate(inverse, pt, pt)
      pt.x += hingeX
      pt.y += hingeY
      quatMul(inverse, q, q)
    }
    if (vent) {
      const kink = Math.sin(z * 1.37 + x)
      quatMul(q, axisAngle(X, 0.56 * kink, inverse), q)
      quatMul(q, axisAngle(Z, 0.21 * kink, inverse), q)
    }
    const paint = h < 0.12 && y >= 4
    rgb = stained(rgb, (paint ? 0.79 : rail || vent ? 0.51 : 0.62) + 0.15 * warp)
  }
  part.skin!.shape(bits >>> 28, pt.x, pt.y, pt.z, w, h, d, rgb, (bits >>> 24) & 15, q)
}

// The plating shears along three longitudinal runs, then steps at the
// gunwale. Both neighbours use the same station in ship space; a tooth
// on one body takes its steel (and any paint on it) from the other.
const girders = [0, 3.38, 7.72, 11]

function seam(part: Panel, lane: number, side: number): number {
  const deck = part.section === 'deck'
  const station = part.offset.z + side * (deck ? 6 : 4.5)
  if (deck ? Math.abs(station) === 30 : station === -16 || station === 20) return station
  const phase = station * 0.37 + Math.sign(part.offset.x) * 1.81
  return station + (deck ? 1.12 : 0.83) * Math.sin(phase + lane * 2.37)
}

function splitStrip(
  part: Panel,
  source: Batch,
  i: number,
  lane: number,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
): void {
  const side = Math.sign(part.offset.x)
  const half = w * 0.5
  // Rolled armour and rails stay whole across their width. Only the
  // continuous sheets through the keel need dividing at the girders.
  let start = 0
  do {
    const end =
      !x && lane < (part.section === 'deck' ? 3 : 2) ? Math.min(half, girders[lane + 1]) : half
    const lo = Math.max(z - d * 0.5, seam(part, lane, -1))
    const hi = Math.min(z + d * 0.5, seam(part, lane, 1))
    if (hi - lo >= 0.005) {
      const cx = x || side * (start + end) * 0.5
      move(part, source, i, cx, y, (lo + hi) * 0.5, x ? w : end - start, h, hi - lo)
    }
    if (x) break
    start = end
    lane++
  } while (start < half)
}

// The raked stem and transom have a broad, formerly buried upper face.
// Crush their longitudinal bays about the last transverse frame. Each
// shortened wedge retains its rake, with a pulled stringer on the deck side.
function crumpleEnd(part: Panel, width: number, depth: number, rgb: number, rotation: Quat): void {
  const skin = part.skin!
  const s = Math.sign(part.offset.z)
  const root = -s * depth * 0.5
  const height = part.size.y
  const top = height * 0.5
  const bay = width / 5
  for (let j = -2; j <= 2; j++) {
    const x = j * bay
    const crush = 0.5 + 0.5 * Math.sin(j * 2.38 + s * 1.71)
    const length = depth * (0.99 - 0.24 * crush)
    const pitch = 0.035 + 0.19 * crush
    axisAngle(X, s * pitch, inverse)
    rotate(inverse, set(pt, 0, -top, s * length * 0.5), pt)
    skin.shape(
      Shape.Wedge,
      x,
      top + pt.y,
      root + pt.z,
      bay,
      height,
      length,
      stained(rgb, 0.66 - 0.37 * crush),
      Material.Metal,
      quatMul(inverse, rotation, inverse),
    )
    const edge = x + bay * 0.37
    const run = length * (0.76 + 0.2 * crush)
    set(socket, edge, top, root)
    set(elbow, edge, top - run * Math.sin(pitch), root + s * run * Math.cos(pitch))
    set(tip, edge + 0.7 * s, elbow.y + 0.25 + 0.94 * crush, elbow.z + s * 1.61)
    skin.beamBetween(socket, elbow, 0.51, carbon, Material.Ruin, Shape.Box)
    skin.beamBetween(elbow, tip, 0.32, j & 1 ? steel : cut, Material.Metal, Shape.Box)
  }
}

function panels(list: Panel[], source: Batch): void {
  const a = source.data
  for (let i = 0; i < source.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    const x = a[i],
      y = a[i + 1],
      z = a[i + 2],
      w = a[i + 4],
      h = a[i + 5],
      d = a[i + 6]
    const ax = Math.abs(x),
      shape = source.words[i + 7] >>> 28
    // Port/starboard sponsons meet the fan banks at a sacrificial axle.
    const group: Section =
      ax > 15
        ? 'spar'
        : y > 4.45 && x > 7 && z >= -2 && z <= 10
          ? 'island'
          : y >= 1.04
            ? 'deck'
            : z < -16 || z > 20
              ? 'end'
              : 'hold'
    const split = group === 'deck' || group === 'hold'
    // Longitudinally rolled plates still run parallel to the Z bulkheads.
    const strip = split && shape === Shape.Box && Math.abs(a[i + 8]) + Math.abs(a[i + 9]) < 0.0001
    const lane = ax >= girders[3] ? 3 : ax >= girders[2] ? 2 : ax >= girders[1] ? 1 : 0
    for (const part of list) {
      if (part.section !== group) continue
      const c = part.offset
      if ((group === 'end' && z * c.z < 0) || x * c.x < 0) continue
      if (strip) {
        splitStrip(part, source, i, lane, x, y, z, w, h, d)
        continue
      }
      if (split) {
        if (z < seam(part, lane, -1) || z >= seam(part, lane, 1) || (x === 0 && c.x < 0)) continue
      }
      if (group === 'end' && shape === Shape.Wedge && !x) {
        set(q, a[i + 8], a[i + 9], a[i + 10])
        q.w = a[i + 11]
        const bits = source.words[i + 7]
        part.carried!.shape(
          shape,
          x - c.x,
          y - c.y,
          z - c.z,
          w,
          h,
          d,
          bits & 0xffffff,
          (bits >>> 24) & 15,
          q,
        )
        crumpleEnd(part, w, d, source.words[i + 7] & 0xffffff, q)
      } else if (group === 'spar' && shape === Shape.Cylinder) {
        // The released swivel shears at the flange, not through the fan.
        move(part, source, i, Math.sign(x) * 19.25, y, z, w, 5.8, d)
      } else move(part, source, i, x, y, z, w, h, d)
    }
  }
}

const socket = v3(),
  elbow = v3(),
  tip = v3()
const carbon = 0x262224,
  oxide = 0x51413a

// The first length stays bolted to the frame. The return has pulled out
// of the next section; it follows this body even if it turns turtle.
function conduit(skin: Batch, x: number, y: number, z: number, dx: number, dz: number): void {
  set(socket, x, y, z)
  set(elbow, x + dx * 0.56 - dz * 0.19, y - 0.24, z + dz * 0.56 + dx * 0.19)
  set(tip, x + dx, y - 0.57 - 0.41 * Math.abs(dx), z + dz)
  skin.beamBetween(socket, elbow, 0.29, 0x807367, Material.Metal, Shape.Box)
  skin.beamBetween(elbow, tip, 0.21, cut, Material.Metal, Shape.Box)
}

function fractureEdges(part: Panel): void {
  const skin = part.skin
  if (!skin || part.section === 'axle' || part.section === 'island') return
  const c = part.offset
  const side = Math.sign(c.x)
  if (part.section === 'spar') {
    // The aerodynamic fore and aft lips are intact. Tear the wing root
    // instead, exposing the bus between the swivel and the engine room.
    const x = -side * 4.41
    skin.box(x, -0.19, 0, 1.02, 3.4, 12.91, carbon, Material.Ruin)
    for (let j = -2; j <= 2; j++) {
      const bend = 0.38 * Math.sin(j * 2 + side)
      skin.rotatedBox(
        x,
        0.49,
        j * 2.56,
        1.91,
        4.24,
        0.32,
        axisAngle(Z, bend, q),
        iron,
        Material.Metal,
      )
    }
    conduit(skin, x, 0.14, 1.14, -side * 2.15, -1.02)
    return
  }
  if (part.section === 'end') {
    const s = -Math.sign(c.z)
    const z = s * part.size.z * 0.5
    skin.box(0, 0, z, 16.96, 9.04, 0.51, carbon, Material.Ruin)
    for (let j = -2; j <= 2; j++) {
      const twist = Math.sin(2.7 * j + s)
      quatMul(axisAngle(X, twist * 0.19, q), axisAngle(Z, j * 0.073, inverse), q)
      skin.rotatedBox(j * 3.21, 0, z, 0.49, 9.31, 1.02, q, j & 1 ? steel : iron, Material.Metal)
    }
    skin.shape(
      Shape.Slab,
      0,
      4.54,
      z - s * 0.87,
      14.7,
      0.62,
      3.1,
      carbon,
      Material.Ruin,
      yawQuat(s * 0.12, q),
    )
    conduit(skin, 1.67, 2.66, z, -1.74, s * 1.61)
    return
  }
  const deck = part.section === 'deck'
  const top = (deck ? 4.05 : 1.29) - c.y
  const depth = deck ? 2.87 : 9.31
  for (const s of [-1, 1]) {
    if (deck && s * c.z === 24) continue
    for (let lane = 0; lane < (deck ? 4 : 3); lane++) {
      const face = seam(part, lane, s) - c.z
      const lo = girders[lane]
      const hi = lane < 2 ? girders[lane + 1] : deck ? (lane === 2 ? 11 : 14.98) : 11.8
      const width = hi - lo
      const x = side * (hi + lo) * 0.5 - c.x
      const twist = Math.sin(x + c.z * 1.7 + s * 1.9)
      // The outer galleries and the sloping chine are shallower than the
      // centre. Keep the broken web inside its own surviving cross section.
      const height = lane === 3 ? 1.16 : !deck && lane === 2 ? 5.9 : depth
      const roll = lane === 3 ? railRoll(c) : 0
      const lip = top + Math.sin(roll) * side * width * 0.5
      skin.rotatedBox(
        x,
        lip - height / 2,
        face,
        width,
        height,
        0.29,
        axisAngle(Z, roll, q),
        carbon,
        Material.Ruin,
      )
      quatMul(axisAngle(X, twist * 0.22, q), axisAngle(Z, roll + twist * 0.25, inverse), q)
      skin.rotatedBox(
        x + side * 0.29 * width,
        lip - height * 0.44,
        face + s * 0.1,
        0.37,
        height * 1.09,
        0.78,
        q,
        lane & 1 ? cut : steel,
        Material.Metal,
      )
      // A blackened shear line under a folded tongue. Seat the root
      // below the old coating. On a compressed run only the rib survives.
      const length = 2.67 + twist * 0.96
      quatMul(axisAngle(Z, roll, q), yawQuat(0.17 * twist, inverse), q)
      skin.shape(
        Shape.Slab,
        x,
        lip,
        face - s * length * 0.41,
        width * 1.15,
        0.32,
        length * 1.23,
        twist < 0 ? carbon : oxide,
        Material.Ruin,
        q,
      )
      if (twist > -0.66) {
        const pitch = 0.62 + 0.44 * Math.sin(c.x + face + lane)
        quatMul(q, axisAngle(X, -s * pitch, inverse), q)
        skin.shape(
          Shape.Slab,
          x,
          lip - 0.08 + 0.45 * length * Math.sin(pitch),
          face - s * 0.16,
          width * (0.69 + 0.29 * twist),
          0.31,
          length,
          twist < 0.5 ? 0x655955 : steel,
          Material.Metal,
          q,
        )
      }
      if (lane === (s * side > 0 ? 1 : 0))
        conduit(skin, x, lip - 0.68, face, twist * 1.46, s * (2.17 + twist * 0.81))
    }
  }
  // The centreline used to be a buried plane, not a painted exterior.
  // Expose a split keel and braces below the flight surface on either hand.
  const span = part.size.z
  const keel = -c.x
  const bottom = top - depth
  skin.box(keel, top - depth * 0.5, 0, 0.39, depth, span * 0.88, iron, Material.Metal)
  for (let j = -1; j <= 1; j++) {
    const tilt = Math.sin(c.z + side + j * 2.1)
    skin.rotatedBox(
      keel - side * 0.09,
      top - depth * 0.5,
      j * span * 0.32,
      0.75,
      depth * 1.06,
      0.34,
      axisAngle(X, tilt * 0.23, q),
      j ? cut : 0x71675b,
      Material.Metal,
    )
  }
  // The aft numeral is out on the sealed threshold, clear of the rip.
  const threshold = deck && c.z === 24
  const z = threshold ? -3.04 : Math.sin(c.x + c.z) * span * 0.19
  skin.shape(
    Shape.Slab,
    keel + side * 0.76,
    top,
    z,
    2.78,
    0.38,
    span * (threshold ? 0.37 : 0.63),
    carbon,
    Material.Ruin,
    yawQuat(0.23 * side, q),
  )
  skin.rotatedBox(
    keel + side * 1.84,
    bottom,
    0,
    3.82,
    0.48,
    span * 0.84,
    yawQuat(z * 0.071, q),
    carbon,
    Material.Ruin,
  )
  // A torn fastening strip on the underside, including the two exposed
  // studs. Anchor the returning flange in the keel rather than the water.
  const x = keel + side * 2.5
  set(socket, x, bottom, -span * 0.34)
  set(elbow, x + side * 0.29, bottom - 0.39, span * 0.13)
  set(tip, x + side * 1.3, bottom - 1.06, span * 0.41)
  skin.beamBetween(socket, elbow, 0.63, iron, Material.Metal, Shape.Box)
  skin.beamBetween(elbow, tip, 0.43, steel, Material.Metal, Shape.Box)
  skin.shape(Shape.Cylinder, x, bottom - 0.27, socket.z, 0.44, 0.83, 0.44, steel, Material.Metal)
  skin.shape(
    Shape.Cylinder,
    elbow.x,
    elbow.y,
    elbow.z,
    0.46,
    1.12,
    0.46,
    cut,
    Material.Metal,
    axisAngle(Z, side * 0.4, q),
  )
  conduit(skin, keel, bottom + 0.58, z, -side * 1.86, side * 1.94)
}

function jetPanels(jet: Panel[]): void {
  const src = fighter.body,
    a = src.data
  for (const p of jet) p.skin = new Batch(8)
  for (let i = 0; i < src.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    const x = a[i],
      y = a[i + 1],
      z = a[i + 2],
      w = a[i + 4],
      h = a[i + 5],
      d = a[i + 6],
      shape = src.words[i + 7] >>> 28
    let nearest = Infinity,
      selected = jet[0]
    // Keep the swept delta, its leading bar, bright wingtip and pylon on
    // the same spar. The smaller horizontal tail has its own attachment.
    const ax = Math.abs(x)
    const role =
      shape === Shape.Cylinder
        ? 'engine'
        : ax > 1.4 && y > 1
          ? 'fin'
          : ax > 1.4 && z > 4
            ? 'tail'
            : ax > 1.8
              ? 'wing'
              : undefined
    for (const p of jet) {
      if ((p.tank ?? p.foil) !== role) continue
      const c = p.offset
      if (c.x * x < 0) continue
      const dx = (x - c.x) / (0.6 + p.size.x),
        dy = (y - c.y) / (0.45 + p.size.y),
        dz = (z - c.z) / (0.52 + p.size.z)
      const e = dx * dx + dy * dy + dz * dz
      if (e < nearest) {
        nearest = e
        selected = p
      }
    }
    if (shape === Shape.Cylinder && h > 5) {
      const seam = 3.68
      move(selected, src, i, x, y, (seam + z + h / 2) * 0.5, w, z + h / 2 - seam, d)
      move(jet[3], src, i, x, y, (seam + z - h / 2) * 0.5, w, seam - z + h / 2, d)
      continue
    }
    if (x === 0 && d > 6) {
      // Split the long central fairings at the cockpit joint.
      for (const p of jet) {
        if (p.offset.x || p.offset.y > 0.5 || p.offset.z < -5) continue
        move(p, src, i, 0, y, p.offset.z, w, h, p.size.z)
      }
    } else move(selected, src, i, x, y, z, w, h, d)
  }
  for (const p of jet) {
    const b = p.skin!,
      s = p.size
    if (p.foil === 'flap') {
      b.box(0, 0, 0, 3.109, 0.143, 0.783, 0xbfc6ca, Material.Paint)
      b.box(0, 0, 0.368, 3.129, 0.156, 0.067, 0x41494f, Material.Metal)
    } else if (p.tank === 'engine') {
      b.shape(Shape.Cylinder, 0, 0, -1.76, 1.24, 0.18, 1.24, 0x302521, Material.Metal, shaft)
      for (let j = 0; j < 6; j++) {
        const t = (j * Math.PI) / 3
        b.box(Math.cos(t) * 0.46, Math.sin(t) * 0.46, -1.75, 0.12, 0.1, 0.66, cut, Material.Metal)
      }
    } else if (p.tank === 'wing') {
      const sign = Math.sign(p.offset.x)
      const root = -sign * s.x * 0.5
      b.box(root, 0, -0.37, 0.39, 0.32, 4.31, iron, Material.Metal)
      for (let j = -1; j <= 1; j++)
        b.rotatedBox(
          root - sign * 0.26,
          0,
          j - 0.51,
          0.84,
          0.13,
          0.16,
          axisAngle(Z, sign * (j * 0.55 + 0.21), q),
          cut,
          Material.Metal,
        )
      // The lower recognition flash remains visible in a cartwheel.
      b.box(sign * 1.28, -0.105, 1.29, 1.54, 0.039, 0.9, 0xe9361b, Material.Paint)
      b.box(sign * 0.42, 0.114, 1.44, 2.97, 0.04, 0.44, 0xe9361b, Material.Paint)
    }
    if (p.tank) p.scorchedSkin = scorched(p)
  }
}

// Build a second immutable finish for an actual ignition. The orange
// recognition paint survives towards the tips; the carbon and peeled ribs
// are concentrated at the open feed, wing root or bulkhead.
function scorched(p: Panel): Batch {
  const source = p.skin!
  const b = new Batch(source.count + 20)
  b.appendTransformed(source, origin, identity)
  const motor = p.motor !== undefined
  const sign = Math.sign(p.offset.x)
  const { data, words } = b
  for (let i = 0; i < b.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    const rgb = words[i + 7]
    const zone = motor
      ? Math.abs(data[i + 2]) / 7.6
      : p.tank === 'wing'
        ? (sign * data[i] + 2) * 0.25
        : 1 - Math.min(1, (Math.abs(data[i + 2]) * 2) / p.size.z)
    const k = Math.min(0.92, 0.31 + 0.54 * zone + 0.09 * Math.sin(i + p.offset.x))
    const r = ((rgb >>> 16) & 255) * k + 12
    const g = ((rgb >>> 8) & 255) * k + 6
    const blue = (rgb & 255) * k + 4
    words[i + 7] = (rgb & 0xff000000) | (r << 16) | (g << 8) | blue
  }
  b.touch()
  if (motor) {
    const offset = p.motor! * 1.7
    for (let j = 0; j < 9; j++) {
      const a = j * 0.698 + offset
      const c = Math.cos(a),
        s = Math.sin(a)
      const depth = 3 + 1.84 * Math.cos(4.1 * j + offset)
      axisAngle(Z, a, q)
      b.rotatedBox(c * 4.21, s * 4.21, -0.47, 0.22, 1.61, depth, q, 0x292222, Material.Ruin)
      quatMul(q, yawQuat(j & 1 ? -0.26 : 0.33, inverse), q)
      b.rotatedBox(
        c * 4.35,
        s * 4.35,
        -0.95,
        0.16,
        0.29,
        depth,
        q,
        j % 3 ? cut : iron,
        Material.Metal,
      )
    }
  } else if (p.section === 'deck' || p.section === 'spar') {
    for (const s of [-1, 1]) {
      if (p.section === 'deck' && p.offset.z * s === 24) continue
      const edge = s * (p.size.z * 0.5 - 0.77)
      const x = Math.sin(p.offset.z + s) * p.size.x * 0.2
      b.shape(
        Shape.Rock,
        x,
        p.size.y * 0.5,
        edge,
        p.size.x * 0.52,
        0.47,
        2.14,
        0x312725,
        Material.Ruin,
        yawQuat(0.17 * s, q),
      )
      b.shape(
        Shape.Wedge,
        x,
        p.size.y * 0.5 + 0.1,
        edge,
        2.72,
        0.28,
        1.53,
        0x554138,
        Material.Metal,
        axisAngle(X, -s * 0.53, q),
      )
    }
  }
  return b
}

export function clad(jet: Panel[], carrier: Panel[]): void {
  panels(carrier, airframe.hull)
  panels(carrier, airframe.fittings)
  for (const p of carrier) {
    fractureEdges(p)
    if (p.skin && p.section !== 'axle' && p.section !== 'island') p.scorchedSkin = scorched(p)
  }
  jetPanels(jet)
}

// Transfer at the actual last articulated pose, never by editing a shared
// template. The damaged jacket, coasted blades and antenna do not reset.
function released(base: Panel, u: Unit, time: number, charge: number): Panel {
  const section = base.section
  if (section === 'well' || section === 'pad') {
    const pad = section === 'pad'
    const y = pad ? airframe.padY(charge) : airframe.wellY(charge)
    const skin = new Batch(pad ? 48 : 24)
    const carried = new Batch(pad ? 48 : 24)
    if (pad) airframe.pad(carried, charge, 0, time)
    else airframe.well(carried, charge, 0)
    tornBattery(skin, charge, pad, base.offset.x)
    foul(skin, base.offset.x + base.offset.z)
    // Expose the severed power takeoff only after the unit lifts clear.
    const radius = base.size.x * 0.39
    skin.shape(Shape.Cylinder, 0, 4.02 - y, 0, radius * 2, 0.28, radius * 2, carbon, Material.Metal)
    for (const s of [-1, 1])
      skin.rotatedBox(
        s * radius * 0.42,
        3.91 - y,
        0,
        0.39,
        0.36,
        radius * 1.67,
        yawQuat(s * 0.21, q),
        iron,
        Material.Metal,
      )
    conduit(skin, 0, 4.01 - y, 0, 1.22, -radius * 0.73)
    const size = v3(base.size.x, 2 * (y - 4.05), base.size.z)
    return { ...base, carried, skin, size, offset: v3(base.offset.x, y, base.offset.z) }
  }
  if (base.motor !== undefined) {
    const i = base.motor
    const loss = u.scars!.motors[i].loss
    const failed = loss > 0.44
    const parts = failed ? strippedMotor : airframe
    const skin = new Batch(96)
    skin.appendTransformed(parts.pod, origin, identity)
    skin.appendTransformed(hotSection(0, 0, failed), origin, identity)
    const angle = motorPhase(u, i, time - u.entered * STEP)
    skin.appendTransformed(parts.fan, origin, axisAngle(Z, angle, q))
    const carried = new Batch(skin.count)
    carried.appendTransformed(skin, origin, identity)
    skin.shape(
      Shape.Cylinder,
      0,
      0,
      0,
      1.92,
      8.98,
      1.92,
      iron,
      Material.Metal,
      axisAngle(Z, Math.PI / 2, q),
    )
    foul(skin, i * 2.3)
    return { ...base, carried, skin, displacement: flood(base, u, 0.55 * loss) }
  }
  if (section === 'island') {
    const skin = new Batch(base.skin!.count + 4)
    skin.appendTransformed(base.skin!, origin, identity)
    skin.appendTransformed(
      airframe.aerial,
      set(pt, 0, 8.22 - base.offset.y, 0),
      yawQuat(1.87 * u.entered * STEP, q),
    )
    return { ...base, skin }
  }
  return base
}

// Unwounded bays share immutable templates across runs. Clone only the
// surfaces taking a permanent, ship-specific impression.
function marked(part: Panel): Panel {
  const skin = new Batch(part.skin!.count + 24)
  skin.appendTransformed(part.skin!, origin, identity)
  let carried: Batch | undefined
  if (part.carried) {
    carried = new Batch(part.carried.count + 24)
    carried.appendTransformed(part.carried, origin, identity)
  }
  return { ...part, skin, carried }
}

// The tall flooded holds are mostly open space. As their frames fold,
// shorten the actual shell and its released collision box together. Keep
// the bearing skin full height until rupture and retain every tonne of
// steel. Sealed flight-deck thresholds and solid engines don't concertina.
function crushHold(part: Panel, u: Unit): Panel {
  const arm = rotate(u.orientation, part.offset, pt)
  const down = -u.velocity.y - (u.spin.z * arm.x - u.spin.x * arm.z)
  const loss = Math.min(0.42, Math.max(0, (down - 5) * 0.019))
  if (!loss) return part
  const ratio = 1 - loss
  const skin = new Batch(part.skin!.count)
  skin.appendTransformed(part.skin!, origin, identity)
  const a = skin.data
  for (let i = 0; i < skin.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    a[i + 1] *= ratio
    // Contract along each member's upright projection; a horizontal
    // stringer keeps its length, even if it was rolled onto its edge.
    const x = a[i + 8],
      y = a[i + 9],
      z = a[i + 10],
      w = a[i + 11]
    const across = 2 * (x * y + w * z)
    const up = 1 - 2 * (x * x + z * z)
    const along = 2 * (y * z - w * x)
    a[i + 4] *= 1 - loss * across * across
    a[i + 5] *= 1 - loss * up * up
    a[i + 6] *= 1 - loss * along * along
  }
  skin.touch()
  if (part.wound) part.wound.y *= ratio
  return {
    ...part,
    skin,
    size: v3(part.size.x, part.size.y * ratio, part.size.z),
    displacement: flood(part, u, loss),
  }
}

function owner(panels: Panel[], at: V3, motor: number): number {
  let best = Infinity,
    index = -1
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i]
    if (motor >= 0) {
      if (p.motor === motor) return i
      continue
    }
    if (p.loose || p.motor !== undefined) continue
    const dx = Math.max(0, Math.abs(p.offset.x - at.x) - p.size.x * 0.5)
    const dy = Math.max(0, Math.abs(p.offset.y - at.y) - p.size.y * 0.5)
    const dz = Math.max(0, Math.abs(p.offset.z - at.z) - p.size.z * 0.5)
    const d = dx * dx + dy * dy + dz * dz
    if (d < best) {
      best = d
      index = i
    }
  }
  return index
}

// The discrete ignition and the short-lived vents share one spatial lookup.
// Retain IDs and local points only; never hang onto a recycled debris body.
export class Salvos {
  private readonly centre = v3()
  private readonly vent = v3()
  private readonly sites: { id: number; local: V3; fuse: number; end: number }[] = []
  private cause: DamageCause | null = null
  private tick = 0
  private next = 0
  private ignitions = 0
  private static readonly delays = [4, 15, 27, 44]
  constructor(private readonly world: World) {}

  ignite(u: Unit, templates: Panel[]): Panel[] {
    const { time, tick } = this.world
    this.tick = tick
    this.next = tick + 4
    this.cause = u.cause
    copy(u.position, this.centre)
    this.sites.length = 0
    this.ignitions = 0
    const charge = airframe.deployment(u, time)
    const parts = templates.map((p) => released(p, u, time, charge))
    const scars = u.scars!
    for (let i = 0; i < scars.count; i++) {
      const site = scars.sites[i]
      const j = owner(parts, site.at, site.motor)
      let p = parts[j]
      if (p === templates[j]) p = parts[j] = marked(p)
      if (site.motor >= 0) copy(site.at, pt)
      else sub(site.at, p.offset, pt)
      const breach = breachSkin(u, i, time)
      p.skin!.appendTransformed(breach, pt, site.face)
      p.carried?.appendTransformed(breach, pt, site.face)
      if (site.hotUntil > (p.hotUntil ?? time)) {
        p.wound = copy(pt, p.wound)
        p.hotUntil = site.hotUntil
      }
      if (site.damage > 80) p.displacement = flood(p, u, 0.35)
    }
    for (let i = 0; i < parts.length; i++) {
      let p = parts[i]
      if (p.section === 'deck') {
        const rail = yieldedRail(u, Math.sign(p.offset.x), p.offset.z, Infinity)
        if (rail) {
          if (p === templates[i]) p = parts[i] = marked(p)
          p.carried!.appendTransformed(rail, origin, identity)
          p.skin!.appendTransformed(rail, origin, identity)
        }
      }
      if (p.section === 'hold') p = parts[i] = crushHold(p, u)
      if (p !== templates[i]) p.scorchedSkin = scorched(p)
    }
    return parts
  }

  retain(id: number, part: Panel): void {
    const motor = part.motor
    if (motor !== undefined) {
      // Follow the actual order of severed feeds, not port-to-starboard
      // numbering. A second contact may have cut a distant engine early.
      const fuse = Math.max(this.world.tick + 1, this.tick + Salvos.delays[this.ignitions++])
      this.next = Math.min(this.next, fuse)
      const local = v3(Math.sign(part.offset.x) * 2.88, 3.04, -0.8)
      this.sites.push({ id, local, fuse, end: fuse + 161 })
    }
    if (part.wound && part.hotUntil! > this.world.time) {
      const end = Math.ceil(part.hotUntil! / STEP)
      this.sites.push({ id, local: part.wound, fuse: 0, end })
    }
  }

  step(): void {
    const tick = this.world.tick
    if (!this.cause || tick < this.next) return
    this.world.nearby(this.centre, 86 + (tick - this.tick) * STEP * 48, this.find, 'wreckage')
    this.next = Infinity
    for (const site of this.sites) {
      if (site.end <= tick) continue
      this.next = Math.min(this.next, site.fuse > tick ? site.fuse : tick + 5)
    }
    if (this.next === Infinity) this.cause = null
  }

  private readonly find = (b: BodyView): void => {
    if (!(b instanceof Chunk)) return
    const { tick, terrain, effects, damage } = this.world
    for (const site of this.sites) {
      if (site.id !== b.id || tick < site.fuse || tick > site.end) continue
      const at = add(b.position, rotate(b.rotation, site.local, this.vent), this.vent)
      const sea = waterLevel(this.world, at.x, at.z)
      if (tick === site.fuse) {
        const wet = at.y < sea
        damage.enqueue(
          {
            kind: 'blast',
            from: at,
            source: b.id,
            radius: wet ? 10 : 13,
            amount: wet ? 36 : 83,
            impulse: wet ? 234 : 98,
            groundCoupling: 0.09,
            playerLimit: 0,
          },
          this.cause!,
        )
        if (wet) {
          const depth = sea - at.y
          site.end = tick
          if (
            terrain.height(at.x, at.z) > at.y ||
            this.world.structures.bearingHeight(at.x, at.z, sea + 4) > at.y
          )
            continue
          at.y = sea
          // This is the ruptured fuel charge, not another hull entry.
          // Attenuate with the water column above the moving feed line.
          const jet = 1 / (1 + depth * 0.58)
          effects.burst('splash', at, 1.31 * jet, b.velocity)
          effects.burst('steam', at, 0.88 * jet)
          if (depth > 3) continue
        }
        effects.burst('blast', at, wet ? 1.8 : 2.6)
        effects.burst('sparks', at, 1.82)
        effects.flash(at, 0xffb252, 35, 31, 0.17)
      } else if (at.y <= Math.max(sea, terrain.height(at.x, at.z))) {
        site.end = tick
      } else {
        const k = Math.min(1, (site.end - tick) / 61)
        effects.burst('fire', at, k * (site.fuse ? 0.74 : 0.37))
        if (site.fuse && k > 0.2) effects.flash(at, 0xff6123, 11, 4 * k, 0.14)
        if ((tick + b.id) % 3 === 0) effects.burst('smoke', at, k * 0.29)
      }
    }
  }
}
