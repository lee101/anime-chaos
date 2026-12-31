import { axisAngle, quatMul, rng, TAU, v3, yawQuat } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import type { TerrainGrid } from '../core/scene'
import { STOREY } from '../core/world'
import { ASPHALT, BOULEVARD, BRIDGE_Z, pool, QUAY } from './streets'
import type { Gardens } from './streets'

const plaster = [0xece0cc, 0xc4b6a4, 0xf1e5d0, 0xa78d7a, 0xddd8cb, 0xdeae95, 0x9eafa9, 0xc4c1bd]
const curtain = [0x405966, 0x596e75, 0x78969a, 0x324f60, 0x77918c]
const foliage = [0x344438, 0x485039, 0x435743, 0x626041, 0x354842, 0x596348]
const understory = [0x2c3830, 0x363c2e, 0x374236, 0x474937]
const parked = [0xd4d1c7, 0x36464f, 0x9aabae, 0x753d34, 0x273037, 0xeae5d7]
const awning = [0x995045, 0xd1bd92, 0x326369, 0x42675b, 0xd6d1be]
const trim = 0xf0e8d6
const lawn = 0x666c54
const channel = 36
const stone = 0xbeb8a9
const aluminum = 0xe0e0d9
const zinc = 0xa5a7a3
const louver = 0x595c5f

function roofPlant(
  out: Batch,
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  serviceDepth: number,
  r: () => number,
): void {
  const plan = r()
  const side = plan < 0.5 ? -1 : 1
  const end = z < 0 ? -1 : 1
  const penthouse = 2.9 + 1.8 * plan
  const cx = x - side * w * (0.13 + 0.12 * plan),
    cz = z + end * d * (0.13 + 0.15 * plan)
  const width = Math.min(10, w * 0.37),
    depth = Math.min(8, d * 0.31)
  out.box(cx, y + penthouse / 2, cz, width, penthouse, depth, 0xd8d2c4)
  out.box(cx, y + penthouse, cz, width + 0.41, 0.27, depth + 0.47, trim)
  out.box(cx - 0.74, y + 1.18, cz - (end * depth) / 2, 1.31, 2.36, 0.13, 0x888e87, Material.Metal)
  const ac = x + side * w * 0.26
  // A long lower wing still needs cooling on a setback roof. Keep the
  // whole service bank behind the parapet even when that roof is shallow.
  const units = serviceDepth > 25 && r() < 0.6 ? 4 : plan < 0.32 ? 1 : 2
  const run = (units - 1) * 3.66
  const clearance = (d - run) / 2 - 2.14
  const start = z + end * Math.max(-clearance, (cz - z) * end - run * 0.75)
  out.box(ac, y + 0.09, start, 3.1, 0.21, run + 3.68, louver, Material.Roof)
  for (let i = 0; i < units; i++) {
    const fz = start + end * (3.66 * i - run * 0.5)
    out.box(ac, y + 0.78, fz, 2.37, 1.6, 3.24, aluminum, Material.Metal)
    out.box(ac + 1.18, y + 0.75, fz, 0.08, 1.25, 2.82, louver, Material.Metal)
    out.shape(Shape.Cylinder, ac, y + 1.61, fz, 1.86, 0.16, 1.86, louver, Material.Metal)
  }
  const duct = ac - side * 1.72
  const ductEnd = start - (end * run) / 2
  out.box(
    duct,
    y + 0.5,
    (cz + ductEnd) / 2,
    0.63,
    0.54,
    Math.abs(cz - ductEnd) + 1,
    zinc,
    Material.Metal,
  )
  out.box((cx + duct) / 2, y + 0.5, cz, Math.abs(cx - duct), 0.54, 0.65, zinc, Material.Metal)
  if (plan < 0.4) {
    for (let i = 0; i < 3; i++)
      out.box(cx, y + 0.34, z - end * (1 + i * 2), width, 0.62, 1.74, 0x395562, Material.Glass)
  } else {
    for (const s of [-1, 1])
      out.shape(
        Shape.Cylinder,
        cx + s * 1.1,
        y + 0.93,
        z - end * d * 0.31,
        1,
        1.88,
        1,
        aluminum,
        Material.Metal,
      )
  }
  if (r() > 0.53) {
    out.box(cx, y + penthouse + 3.23, cz, 0.17, 6.46, 0.17, louver, Material.Metal)
    out.box(cx, y + penthouse + 5.63, cz, 2.21, 0.11, 0.16, aluminum, Material.Metal)
  }
}

// The north mainland has two crossings of the older grid with the office
// spine. Reuse the actual parcels and their setbacks: the breaks between
// towers are streets, not gaps punched into a second row behind the city.
function businessLot(
  out: Batch,
  x: number,
  z: number,
  w: number,
  d: number,
  floors: number,
  plan: number,
  wall: number,
  tint: number,
): boolean {
  if (w < 17 || d < 18) return false
  const west = 1 - Math.abs(x + 396 - (z + 1510) * 0.46) / 235 - Math.abs(z + 1510) / 346
  const quay = 1 - Math.abs(x + 26 + (z + 2020) * 0.29) / 174 - Math.abs(z + 2020) / 394
  const lift = Math.max(west, quay)
  if (lift < 0.12 || (lift < 0.56 && plan < 0.48)) return false
  const top = Math.round(7 + (west > quay ? 43 : 52) * lift * (0.52 + 0.52 * plan))
  if (top <= floors || top < 13) return false
  const h = top * STOREY
  const base = STOREY * Math.min(8, floors)
  const side = plan > 0.65 ? 1 : -1
  const span = Math.min(36, w * 0.81)
  const depth = Math.min(37, d * 0.84)
  const u = x + side * (w - span) * 0.36
  const shaft = plan > 0.46 ? tint : wall
  out.box(x, base / 2, z, w, base, d, wall, Material.Facade)
  out.box(u, (base + h) / 2, z, span, h - base, depth, shaft, Material.Facade)
  if (plan > 0.72) {
    // The service blade is continuous down to the podium. One dark
    // double-height mechanical floor separates it from the pale roof.
    const core = u - side * span * 0.37
    out.box(core, (base + h) / 2 + 5, z, span * 0.23, h - base + 10, depth + 2, trim)
    out.box(u, h - 6, z, span + 0.8, 4.4, depth + 0.8, 0x273e4c, Material.Metal)
    out.box(u, h + 2, z, span + 1, 4, depth + 1, trim)
    if (top > 32) out.box(core, h + 21, z, 1.6, 22, 1.6, zinc, Material.Metal)
  } else {
    const step = STOREY * Math.ceil(top * 0.12)
    out.box(
      u + span * 0.12,
      h + step / 2,
      z,
      span * 0.74,
      step,
      depth * 0.8,
      shaft,
      Material.Facade,
    )
    out.box(
      u + span * 0.22,
      h + step + 3,
      z,
      span * 0.42,
      6,
      depth * 0.68,
      aluminum,
      Material.Metal,
    )
  }
  return true
}

// The three detail bands share floor lines, cap and stair-fin proportions.
// The façade shader supplies individual windows even on single-instance lots.
function hotel(
  out: Batch,
  r: () => number,
  x: number,
  z: number,
  w: number,
  d: number,
  floors: number,
  distance: number,
  baseFloors = 0,
): void {
  const color = plaster[Math.floor(r() * plaster.length)]
  const tint = curtain[Math.floor(r() * curtain.length)]
  const tall = floors > 11
  const glass = tall && r() < 0.35
  const base = glass ? tint : color
  const near = distance < 300
  const plan = r()
  const side = plan < 0.5 ? -1 : 1
  const front = z < 0 ? 1 : -1
  const height = (floors + baseFloors) * STOREY
  if (distance >= 680) {
    // The outer suburbs taper to one instance per lot. Keep the stepped
    // massing on the taller ridges where it still breaks the horizon.
    const angle = (2 * r() - 1) * Math.min(0.29, 5.8 / Math.max(w, d))
    const rise = tall ? STOREY * (1 + Math.floor(3 * r())) : 2.9
    if (
      z < -1160 &&
      z > -2414 &&
      x > -640 &&
      businessLot(out, x, z, w, d, floors, plan, color, tint)
    )
      return
    const q = yawQuat(angle)
    out.rotatedBox(x, height / 2, z, w, height, d, q, base, Material.Facade)
    if (tall || (distance < 880 && floors > 5)) {
      out.rotatedBox(
        x + side * w * 0.12,
        height + rise / 2,
        z,
        w * 0.54,
        rise,
        d * 0.61,
        q,
        tall ? base : 0xd1cebd,
        tall ? Material.Facade : Material.Concrete,
      )
      if (tall) out.rotatedBox(x, height, z, w + 0.88, 0.89, d + 0.88, q, trim)
    }
    return
  }

  // Cut an asymmetric terrace into the envelope, keeping the lower wing
  // on its parcel. All floor changes are integral so the windows line up.
  const stepped = w > 23 && d > 18 && floors >= 4 && r() < 0.57
  const deck = !glass && r() < 0.36
  const ledge = deck ? 2.36 : 0.52
  // Thin waterfront lots turn their setbacks along the street instead of
  // losing the terrace when there isn't room for two wings abreast.
  const setback = !stepped && floors >= 3 && plan < 0.72 && (w >= 25 || d >= 22)
  const podium = stepped ? Math.floor(floors * (0.37 + 0.29 * r())) : setback ? 1 : 0
  const shoulder = (baseFloors + podium) * STOREY
  const serviceDepth = stepped ? d * 0.79 : d
  if (podium) {
    const rise = podium * STOREY
    out.box(x, shoulder - rise / 2, z, w, rise, d, setback ? tint : color, Material.Facade)
    out.box(x, shoulder - 0.13, z, w + 1.4, 0.46, d + 1.4, trim)
    out.box(x, shoulder + 0.14, z, w - 0.5, 0.18, d - 0.5, 0xb1aba0, Material.Roof)
    const terrace = stepped ? w * 0.31 : w >= 25 ? Math.min(13, w - 16) : 0
    const retreat = stepped ? d - serviceDepth : terrace ? 0 : Math.min(9, d - 16)
    if (terrace) {
      const edge = x - side * (w / 2 - terrace * 0.43)
      if (terrace >= 10 && d > 21 && plan < 0.6) {
        out.box(edge, shoulder + 0.32, z, 6.9, 0.32, d * 0.59, trim)
        out.box(edge, shoulder + 0.51, z, 5.84, 0.09, d * 0.54, 0x19899b, Material.Glass)
      } else {
        out.box(edge, shoulder + 0.65, z, terrace * 0.4, 0.92, d * 0.72, 0x475d36, Material.Leaf)
      }
      if (d > 25 && floors >= 5) {
        // Return a lower wing across the garden end, leaving the view open.
        const wing = STOREY * Math.ceil((floors - podium) * 0.56)
        const wx = x - side * (w / 2 - terrace * 0.47)
        const wz = z - front * d * 0.398
        out.box(wx, shoulder + wing / 2, wz, terrace * 0.94, wing, d * 0.2, color, Material.Facade)
        out.box(wx, shoulder + wing, wz, terrace + 0.45, 0.44, d * 0.2 + 0.62, trim)
      }
    } else {
      const edge = z + front * (d / 2 - retreat * 0.41)
      out.box(x, shoulder + 0.35, edge, w * 0.91, 0.39, retreat * 0.74, 0xb78f73, Material.Wood)
      for (const s of [-1, 1])
        out.shape(
          Shape.Mesh,
          x + s * w * 0.34,
          shoulder + 1,
          edge,
          4.3,
          2.6,
          3.1,
          0x48543c,
          Material.Leaf,
        )
    }
    x += side * terrace * 0.42
    z -= front * retreat * 0.35
    w -= terrace
    d -= retreat
  }
  const h = height - shoulder
  const mid = shoulder + h / 2
  out.box(x, mid, z, w, h, d, base, Material.Facade)
  if (deck || (near && !glass && plan < 0.43)) {
    for (let i = baseFloors + podium + 1; i < baseFloors + floors; i++) {
      const y = i * STOREY
      out.box(x, y - 0.19, z, w + ledge, deck ? 0.48 : 0.31, d + ledge, color)
      if (deck && near)
        out.box(
          x,
          y + 0.64,
          z + (front * (d + ledge - 0.17)) / 2,
          w + ledge,
          0.58,
          0.15,
          zinc,
          Material.Metal,
        )
    }
  }
  if (glass || (tall && !deck)) {
    // Stone jambs and a deep glazed return at the stair core read vertically
    // against the shallow horizontal lines of the neighbouring balconies.
    for (const s of [-1, 1])
      out.box(x + s * w * 0.46, mid, z, w * 0.09, h, d + 0.95, glass ? trim : color)
    out.box(x - side * w * 0.31, mid, z, w * 0.116, h, d + 0.72, tint, Material.Facade)
  } else if (deck || near || baseFloors) {
    const fin = x + side * w * 0.29
    if (plan > 0.88 && w > 17 && floors > 7 && deck) {
      const nose = z + (front * d) / 2
      out.shape(Shape.Cylinder, fin, mid + 1.5, nose, 5.5, h + 3, 5.5, tint, Material.Facade)
      out.shape(Shape.Cylinder, fin, height + 3, nose, 5.91, 0.53, 5.91, trim)
    } else if (plan > 0.54) {
      const blade = w * (0.11 + 0.08 * plan)
      const rise = floors > 6 ? 4.9 : 1.55
      const edge = z + front * (d / 2 - 0.88)
      out.box(fin, mid + rise / 2, edge, blade, h + rise, 4.8, color)
      out.box(fin, height + rise, edge, blade + 0.6, 0.42, 5.4, trim)
      out.box(fin, mid, edge + front * 2.41, blade * 0.48, h, 0.12, tint, Material.Glass)
    } else if (plan < 0.26) out.box(fin, mid, z, w * 0.13, h, d + ledge + 0.21, color)
  }
  out.box(x, height, z, w + ledge, 0.51, d + ledge, trim)
  const roof = !tall && r() < 0.13 ? 0xa15742 : r() < 0.32 ? 0x898987 : 0xc8c1b6
  out.box(x, height + 0.28, z, w - 0.62, 0.14, d - 0.62, roof, Material.Roof)
  if (tall && glass) {
    out.box(x, height + 1.88, z, w * 0.78, 3.19, d * 0.79, tint, Material.Glass)
    if (plan < 0.41)
      out.shape(Shape.Wedge, x, height + 5.1, z, w * 0.83, 3.6, d * 0.85, aluminum, Material.Metal)
    else {
      out.box(x, height + 3.55, z, w * 0.85, 0.46, d * 0.87, trim)
      out.box(x + side * w * 0.2, height + 6, z, w * 0.32, 4.7, d * 0.65, zinc, Material.Metal)
    }
  } else if (near && w >= 16 && d >= 16) {
    roofPlant(out, x, height + 0.35, z, w, d, serviceDepth, r)
  } else {
    out.box(x + side * w * 0.19, height + 1.81, z - d * 0.13, w * 0.42, 3.06, d * 0.44, color)
    if (near || tall)
      out.box(
        x - side * w * 0.23,
        height + 1.19,
        z + d * 0.18,
        w * 0.22,
        1.71,
        d * 0.24,
        aluminum,
        Material.Metal,
      )
  }
  if (!near) return
  for (const s of [-1, 1]) {
    out.box(x + s * (w / 2 - 0.14), height + 0.61, z, 0.29, 0.77, d, trim)
    out.box(x, height + 0.61, z + s * (d / 2 - 0.14), w, 0.77, 0.29, trim)
  }
}

type Axis = [center: number, halfWidth: number]

// These runs are entirely on the far bank. Parked groups leave the through
// lane and a clear approach to each crossing, even on the narrow streets.
function frontage(
  out: Batch,
  gardens: Gardens,
  r: () => number,
  horizontal: boolean,
  axis: number,
  half: number,
  from: number,
  to: number,
): void {
  const mid = (from + to) / 2
  const boulevard = !horizontal && axis === BOULEVARD
  const close = Math.hypot(axis, mid) < 335
  const strip = (
    offset: number,
    s: number,
    w: number,
    len: number,
    color: number,
    h = 0.042,
    mat = Material.Paint,
  ) => {
    out.box(
      horizontal ? s : axis + offset,
      0.012 + h / 2,
      horizontal ? axis + offset : s,
      horizontal ? len : w,
      h,
      horizontal ? w : len,
      color,
      mat,
    )
  }
  const length = to - from
  for (const side of [-1, 1]) {
    strip(side * (half + 1.22), mid, 2.38, length, 0xc6987f, 0.11, Material.Stone)
    if (close) strip(side * (half + 0.16), mid, 0.32, length, trim, 0.158)
    const edge = side < 0 ? from : to
    if (close && !(horizontal && edge === QUAY - 4)) {
      for (let i = -half + 0.61; i < half - 0.2; i += 1.14)
        strip(i, edge - side * 1.84, 0.51, 2.85, 0xe9e5d8)
    }
    if (!boulevard && half >= 5.6 && length >= 28 && r() < 0.48) {
      const n = Math.min(2 + Math.floor(r() * 4), Math.floor((length - 14) / 5.8))
      const head = from + 9.9 + r() * (length - 14 - n * 5.8)
      for (let j = 0; j < n; j++) {
        const s = head + j * 5.8 + r() * 0.4
        const offset = side * (half - 1.19 - r() * 0.22)
        const color = parked[Math.floor(r() * parked.length)]
        const x = horizontal ? s : axis + offset
        const z = horizontal ? axis + offset : s
        out.box(
          x,
          0.54,
          z,
          horizontal ? 4.56 : 1.83,
          0.78,
          horizontal ? 1.83 : 4.56,
          color,
          Material.Paint,
        )
        out.box(
          x,
          1.17,
          z,
          horizontal ? 2.73 : 1.65,
          0.52,
          horizontal ? 1.65 : 2.73,
          0x33434b,
          Material.Glass,
        )
        if (close)
          out.box(
            x,
            1.46,
            z,
            horizontal ? 2 : 1.58,
            0.09,
            horizontal ? 1.58 : 2,
            color,
            Material.Paint,
          )
      }
    }
  }
  const start = from + 4.1
  const end = to - 4.1
  const center = (start + end) / 2
  const run = end - start
  if (boulevard) {
    strip(0, center, 2.4, run, trim, 0.17, Material.Stone)
    strip(0, center, 1.78, run, 0x697043, 0.198, Material.Leaf)
    for (let s = start + 3; s < end - 1; s += 11) gardens.palm(axis, s)
  }
  for (const side of [-1, 1]) {
    strip(side * (boulevard ? 1.39 : 0.16), center, 0.15, run, 0xe9ad4d)
    if (close || boulevard) strip(side * (half - 0.69), center, 0.15, run, 0xe9e5d8)
    if (half > 8 && (close || boulevard)) {
      for (let s = start + 1.5; s < end - 1; s += 6)
        strip(side * (boulevard ? 5.4 : 3.63), s, 0.16, 2.88, 0xe9e5d8)
    }
  }
}

// A wind-cut crown has a high tip, an unequal spreading fork and a dark
// skirt. Tilt and overlap the same scalloped sprays used by the street beds.
// No static planting goes into the interactive fixture index.
function copse(out: Batch, r: () => number, x: number, z: number, radius: number): void {
  const angle = r() * TAU
  const dx = Math.cos(angle) * radius,
    dz = Math.sin(angle) * radius
  const h = radius * (1.16 + 0.8 * r())
  out.beamBetween(
    v3(x, -0.25, z),
    v3(x + dx * 0.22, h, z + dz * 0.22),
    radius * 0.115,
    0x544737,
    Material.Wood,
    Shape.Box,
  )
  const count = radius > 4.3 ? 4 : 3
  for (let i = 0; i < count; i++) {
    const skirt = i === 1
    const along = i === 0 ? 0.26 : skirt ? -0.4 : i === 2 ? 0.68 : -0.08
    const across = i < 2 ? 0 : i === 2 ? -0.46 : 0.63
    const size = radius * (i ? 0.87 + 0.48 * r() : 1.54)
    const palette = skirt ? understory : foliage
    out.shape(
      Shape.Mesh,
      x + dx * along - dz * across,
      h + radius * ((i ? (skirt ? -0.42 : -0.17) : 0.16) + r() * 0.32),
      z + dz * along + dx * across,
      size * 1.14,
      size * (0.67 + 0.43 * r()),
      size * (0.74 + 0.39 * r()),
      palette[Math.floor(r() * palette.length)],
      Material.Leaf,
      quatMul(yawQuat(angle + i * 2.4), axisAngle(v3(0, 0, 1), r() * 0.82 - 0.41)),
    )
  }
}

// Broken runs of shade, rather than a tree on every bay. A low mass links
// the trunks at bed level; leave a real gap between neighbouring crowns.
function verge(
  out: Batch,
  r: () => number,
  horizontal: boolean,
  axis: number,
  from: number,
  to: number,
  inset = 0,
): void {
  // Compress the existing planting at a curb cut without advancing the
  // detail stream by a different number of trees on the following blocks.
  const cut = inset / (to - from)
  for (let s = from + 3 + r() * 7; s < to - 4;) {
    const end = Math.min(to - 2, s + 6 + 13 * r())
    const length = (end - s) * (1 - cut)
    const center = (s + end) / 2
    const mid = center + (to - center) * cut
    out.shape(
      Shape.Mesh,
      horizontal ? mid : axis,
      0.78,
      horizontal ? axis : mid,
      horizontal ? length + 4 : 3.4,
      2.6,
      horizontal ? 3.4 : length + 4,
      understory[Math.floor(r() * understory.length)],
      Material.Leaf,
    )
    do {
      const a = axis + (r() - 0.5) * 2.2
      const station = s + (to - s) * cut
      copse(out, r, horizontal ? station : a, horizontal ? a : station, 2.15 + r() * 2.66)
      s += 4.4 + r() * 3.3
    } while (s < end)
    s = end + 10 + r() * 15
  }
}

function arcade(out: Batch, r: () => number, x: number, z: number, w: number, d: number): void {
  const bays = Math.max(2, Math.floor(w / 6))
  const pitch = w / bays
  const dir = z < 0 ? 1 : -1
  const front = z + (dir * d) / 2
  const tint = awning[Math.floor(r() * awning.length)]
  out.box(x, 1.46, front, w - 0.25, 2.8, 0.29, 0x294549, Material.Glass)
  for (let i = 0; i < bays; i++) {
    const cx = x - w / 2 + (i + 0.5) * pitch
    out.box(
      cx,
      2.97,
      front + dir * 0.91,
      pitch - 0.12,
      0.34,
      2.13,
      i === 0 ? trim : tint,
      Material.Paint,
    )
    out.box(cx - pitch / 2 + 0.25, 1.5, front + dir * 1.58, 0.41, 3, 0.42, trim)
  }
  out.box(x + w / 2 - 0.25, 1.5, front + dir * 1.58, 0.41, 3, 0.42, trim)
}

// A split hotel block shares a parking structure. The two-storey datum
// carries across the parcel boundary, not across the surrounding pavements.
function motorCourt(out: Batch, x: number, z: number, w: number, d: number): void {
  const h = 2 * STOREY
  out.box(x, h / 2, z, w, h, d, 0x45494a, Material.Facade)
  for (let i = 1; i <= 2; i++) out.box(x, STOREY * i - 0.45, z, w + 1.4, 1.03, d + 1.4, trim)
  for (const s of [-1, 1]) {
    out.box(x + s * (w / 2 - 1.4), h / 2, z, 2.1, h, d + 0.7, stone)
    out.box(x + s * (w / 2 - 0.44), h + 0.53, z, 1.12, 1.13, d - 3, 0x536433, Material.Leaf)
  }
}

// A long street bar returns around a service court. The shorter return and
// arcade meet the bar at a party wall; its remaining roof is one clear yard.
function courtyard(
  out: Batch,
  r: () => number,
  x: number,
  z: number,
  w: number,
  d: number,
  floors: number,
  distance: number,
): void {
  const front = z < 0 ? 1 : -1
  const side = r() < 0.5 ? -1 : 1
  const rear = d * (0.32 + 0.15 * r())
  const depth = d - rear
  const width = w * (0.23 + 0.17 * r())
  const wingX = x + (side * (w - width)) / 2
  const wingZ = z + (front * rear) / 2
  const color = plaster[Math.floor(r() * plaster.length)]
  const base = distance < 440 && r() < 0.44 ? 2 : 1
  const deck = STOREY * base
  if (base === 2) motorCourt(out, x, z, w, d)
  else {
    out.box(x, deck / 2, z, w, deck, d, color, Material.Facade)
    out.box(x, deck, z, w + 0.9, 0.47, d + 0.9, trim)
  }
  const rise = STOREY * Math.max(1, Math.floor(floors * (0.4 + 0.47 * r())))
  out.box(wingX, deck + rise / 2, wingZ, width, rise, depth, color, Material.Facade)
  out.box(wingX, deck + rise, wingZ, width + 0.81, 0.51, depth + 0.68, trim)
  out.box(
    wingX,
    deck + rise + 0.28,
    wingZ,
    width - 0.68,
    0.14,
    depth - 0.55,
    0x9b9489,
    Material.Roof,
  )
  out.box(wingX, deck + rise + 1.4, wingZ + front * depth * 0.21, width * 0.51, 2.3, 5.4, color)
  const gardenX = x - (side * width) / 2
  const gardenW = w - width
  out.box(gardenX, deck + 0.28, wingZ, gardenW - 0.8, 0.17, depth - 0.9, 0x938476, Material.Roof)
  out.box(
    x - side * (w / 2 - 2.2),
    deck + 0.91,
    wingZ,
    2.8,
    1.17,
    depth - 3.9,
    0x47513c,
    Material.Leaf,
  )
  if (gardenW > 24 && depth > 21 && r() < 0.37) {
    out.box(gardenX, deck + 0.42, wingZ, 9.76, 0.16, depth * 0.73, trim)
    out.box(gardenX, deck + 0.52, wingZ, 8.45, 0.09, depth * 0.68, 0x247989, Material.Glass)
  } else {
    const cap = deck + STOREY
    const endZ = z + front * (d / 2 - 4.68)
    out.box(gardenX, cap - STOREY / 2, endZ, gardenW, STOREY, 9.36, 0x978d82, Material.Facade)
    out.box(gardenX, cap, endZ, gardenW + 0.42, 0.49, 10.13, trim)
  }
  hotel(out, r, x, z - (front * depth) / 2, w, rear, floors, distance, base)
  if (distance < 310) arcade(out, r, x, z, w, d)
}

// The land-side skirt belongs to the simulation. Paint grass into the grid,
// not onto a solid slab; every tree here is a normal damageable fixture.
function islandBeds(grid: TerrainGrid, gardens: Gardens, r: () => number): void {
  function bed(horizontal: boolean, axis: number, lo: number, hi: number): void {
    const start = lo + r() * 5
    const end = hi - r() * 3
    const half = 4 + r() * 3
    const left = horizontal ? start : axis - half
    const right = horizontal ? end : axis + half
    const north = horizontal ? axis - half : start
    const south = horizontal ? axis + half : end
    const i0 = Math.ceil((left - grid.x) / grid.step)
    const i1 = Math.floor((right - grid.x) / grid.step)
    const j0 = Math.ceil((north - grid.z) / grid.step)
    const j1 = Math.floor((south - grid.z) / grid.step)
    for (let j = j0; j <= j1; j++)
      grid.material.fill(Material.Leaf, j * grid.cols + i0, j * grid.cols + i1 + 1)
    for (let s = start + 1; s < end; s += 9 + 9 * r()) {
      const a = axis + (r() - 0.5) * half
      const x = horizontal ? s : a,
        z = horizontal ? a : s
      gardens.grove(x, z, 2.1 + 1.64 * r())
      if (r() < 0.51) gardens.grove(x + 2.5, z - 1.8, 1.55 + r())
      else gardens.palm(x - 1.8, z + 1.4, 8.2 + 4.8 * r())
    }
  }
  for (const sign of [-1, 1]) {
    bed(true, sign * 126, -115, -64)
    bed(true, sign * 132, -44, -17)
    bed(true, sign * 125, 2, 33)
    bed(true, sign * 130, 63, 80)
  }
  bed(false, -114, -83, -39)
  bed(false, -111, -15, 29)
  bed(false, -116, 51, 94)
}

// Three tidal cuts separate the working island from the mainland. Retaining
// walls start at the last terrain sample; only the outside bank carries a
// through road. A few staggered water-bus stages face the street ends.
function canal(
  out: Batch,
  r: () => number,
  horizontal: boolean,
  axis: number,
  from: number,
  to: number,
  station: number,
): void {
  const dir = Math.sign(axis)
  const strip = (
    offset: number,
    s: number,
    y: number,
    w: number,
    len: number,
    h: number,
    color: number,
    mat = Material.Stone,
  ) => {
    const line = axis + dir * offset
    out.box(
      horizontal ? s : line,
      y,
      horizontal ? line : s,
      horizontal ? len : w,
      h,
      horizontal ? w : len,
      color,
      mat,
    )
  }
  for (const mainland of [false, true]) {
    const side = mainland ? -1 : 1
    const edge = mainland ? channel : 0
    const start = mainland ? from - channel : from
    const end = mainland && !horizontal ? to + channel : to
    const mid = (start + end) / 2
    const length = end - start
    strip(edge + side * 0.61, mid, -2, 1.22, length, 4.2, 0x9b9180)
    strip(edge + side * 1.22, mid, -1.76, 0.13, length, 0.88, 0x4e5952)
    strip(edge + side * 0.65, mid, 0.18, 1.3, length, 0.26, 0xd3c3ad)
    if (mainland) {
      strip(edge + 2.73, mid, 0.033, 5.46, length, 0.11, 0xa68972)
      verge(out, r, horizontal, axis + dir * (edge + 3.3), start + 7, end - 6)
    }
  }
  const span = 18 + 7 * r()
  strip(3.4, station, -0.2, 6.8, span, 0.5, 0xaea08c)
  strip(7.94, station, -1.52, 2.4, span + 2, 0.52, 0xa48a70, Material.Wood)
  for (const sign of [-1, 1]) {
    strip(6.28, station + sign * (span / 2 - 1), -2.3, 0.71, 1.22, 4.8, louver)
    strip(9.15, station + (sign * span) / 2, -1.13, 0.47, 0.47, 4.2, 0x564839, Material.Wood)
    strip(3.53, station + sign * 5.5, 1.64, 0.24, 0.23, 3.33, zinc, Material.Metal)
  }
  strip(3.45, station, 3.33, 5.5, 13.4, 0.45, trim, Material.Metal)
  strip(3.45, station, 3.57, 4.7, 12.94, 0.12, 0x47716c, Material.Paint)
  strip(2.69, station, 0.51, 0.61, 8.17, 0.91, 0x835e43, Material.Wood)
  // A shallow-draught launch is moored alongside, not under the landing.
  if (axis > 0 || !horizontal) {
    strip(11.5, station, -1.62, 3.72, 14.7, 1.61, 0x2c4553, Material.Metal)
    strip(11.5, station, -0.76, 3.97, 14.94, 0.23, trim)
    strip(11.5, station - 0.6, 0.22, 3.34, 10.6, 1.82, 0x335260, Material.Glass)
    strip(11.5, station - 0.6, 1.19, 3.96, 11.5, 0.34, trim)
    strip(11.5, station + 3.1, 1.68, 1.85, 2.86, 0.69, zinc, Material.Metal)
  }
}

function mainland(batches: Batch[], grid: TerrainGrid, gardens: Gardens, seed: number): Axis {
  const r = rng(seed, 0x6c616e64)
  const detail = rng(seed, 0x7061726b)
  const landscape = rng(seed, 0x73686f72)
  const traffic = rng(seed, 0x6c616e65)
  const ground = new Batch(2800),
    near = new Batch(4800, gardens.plants.mesh),
    middle = new Batch(5000, gardens.plants.mesh),
    far = new Batch(6200, gardens.plants.mesh),
    banks = new Batch(16, foreshore())
  banks.castShadow = false
  banks.bounds = { center: v3(225, -2, 45), radius: 670 }
  ground.castShadow = false
  far.castShadow = false
  near.bounds = { center: v3(0, 38, 0), radius: 376 }
  middle.bounds = { center: v3(0, 50, 0), radius: 760 }
  batches.push(ground, near, middle, far, banks)
  const south = grid.z + (grid.rows - 1) * grid.step
  const extent = 6700
  const westBank = grid.x - channel
  const outer = south + channel
  islandBeds(grid, gardens, landscape)
  canal(near, landscape, false, grid.x, -south, south, BRIDGE_Z)
  for (const sign of [-1, 1])
    canal(near, landscape, true, sign * south, grid.x, QUAY, sign < 0 ? BOULEVARD : -54)
  // The three mainland slabs abut the channel planes without covering them.
  ground.box(
    (westBank - extent) / 2,
    -5,
    0,
    extent + westBank,
    9.98,
    extent * 2,
    lawn,
    Material.Leaf,
  )
  for (const sign of [-1, 1]) {
    ground.box(
      (QUAY + westBank) / 2,
      -5,
      (sign * (outer + extent)) / 2,
      QUAY - westBank,
      9.98,
      extent - outer,
      lawn,
      Material.Leaf,
    )
  }
  // The older grid across the cut has wider parcels and does not line up
  // with the quay's approach roads. The first avenue follows the far bank.
  const west = westBank - 13
  const ring = outer + 14
  const cols: Axis[] = [
    [QUAY, 4],
    [BOULEVARD, 9],
    [-25, 5.8],
    [-89, 6.3],
    [west, 7],
  ]
  const rows: Axis[] = [
    [-ring, 7],
    [-116, 5.6],
    [-39, 6.5],
    [23, 5.4],
    [119, 6.4],
    [ring, 7],
  ]
  function extend(axes: Axis[], start: number, sign: number): void {
    for (let c = start; Math.abs(c) < 3050;) {
      const scale = Math.abs(c) > 1600 ? 1.86 : Math.abs(c) > 720 ? 1.47 : 1
      c += sign * scale * (64 + r() * 31)
      axes.push([c, 4.7 + 4.3 * r()])
    }
  }
  extend(cols, west, -1)
  extend(rows, -ring, -1)
  extend(rows, ring, 1)
  rows.sort((a, b) => a[0] - b[0])
  for (const [x, half] of cols) {
    if (x === QUAY) continue
    if (x <= west) {
      ground.box(x, -0.12, 0, half * 2, 0.26, 6300, ASPHALT, Material.Road)
    } else {
      for (const s of [-1, 1]) {
        ground.box(
          x,
          -0.12,
          (s * (3150 + ring)) / 2,
          half * 2,
          0.26,
          3150 - ring,
          ASPHALT,
          Material.Road,
        )
      }
    }
    if (x < -390) continue
    for (let j = 1; j < rows.length; j++) {
      const from = rows[j - 1][0] + rows[j - 1][1]
      const to = rows[j][0] - rows[j][1]
      if (x > west && from < outer && to > -outer) continue
      if (Math.abs(from + to) > (x === BOULEVARD ? 1180 : 780)) continue
      frontage(ground, gardens, traffic, false, x, half, from, to)
    }
  }
  for (const [z, half] of rows) {
    const end = Math.abs(z) < ring ? west : QUAY - 4
    ground.box((end - 3150) / 2, -0.11, z, end + 3150, 0.27, half * 2, ASPHALT, Material.Road)
    if (Math.abs(z) > 380) continue
    for (let i = 1; i < cols.length; i++) {
      const from = cols[i][0] + cols[i][1]
      const to = cols[i - 1][0] - cols[i - 1][1]
      if (from < -420) break
      if (to <= end) frontage(ground, gardens, traffic, true, z, half, from, to)
    }
  }
  for (let j = 1; j < rows.length; j++) {
    const z0 = rows[j - 1][0] + rows[j - 1][1],
      z1 = rows[j][0] - rows[j][1]
    for (let i = 1; i < cols.length; i++) {
      const left = cols[i][0] + cols[i][1],
        x1 = cols[i - 1][0] - cols[i - 1][1]
      if (left > west && z0 < outer && z1 > -outer) continue
      const width = x1 - left,
        depth = z1 - z0
      const cx = (left + x1) / 2,
        cz = (z0 + z1) / 2
      const distance = Math.hypot(cx, cz)
      const out = distance < 300 ? near : distance < 680 ? middle : far
      const coast = i === 1
      if (distance < 1200) {
        const grass = r() < 0.29
        ground.box(
          cx,
          -0.36,
          cz,
          width,
          0.85,
          depth,
          grass ? lawn : distance < 400 ? 0xb4ae9e : 0x8e897d,
          grass ? Material.Leaf : Material.Stone,
        )
      }
      if (distance > 1600 && r() < 0.18) continue
      // Break long blocks into unequal parcels; retain courtyards, parking
      // and a few green gaps between the more continuous hotel frontages.
      const splitX = width > 48 && r() < 0.67
      const splitZ = depth > 49 && (coast || r() < (splitX ? 0.31 : 0.76))
      const cutX = left + width * (0.43 + 0.14 * r()),
        cutZ = z0 + depth * (0.43 + 0.14 * r())
      const park = distance < 630 && depth > 40 && width > 26 && r() < 0.075
      if (park) {
        ground.box(cx, 0.06, cz, width - 5, 0.11, depth - 5, 0x5f6e49, Material.Leaf)
        ground.box(cx, 0.117, cz, 3, 0.05, depth - 4, 0xc9bdab, Material.Stone)
        if (distance < 320) {
          pool(near, cx, cz, 0.14, 21)
          near.box(cx, 1.83, cz - 14.6, 13, 3.6, 5.4, trim, Material.Facade)
          near.box(cx, 3.67, cz - 14.6, 14.4, 0.4, 6.9, 0xa25239, Material.Roof)
        }
        for (const side of [-1, 1])
          verge(out, detail, false, cx + side * (width / 2 - 4.5), z0 + 2, z1 - 2)
        if (distance >= 320) {
          const radius = Math.min(width, depth) * 0.33
          out.shape(Shape.Cylinder, cx, 0.27, cz, radius * 1.6, 0.36, radius * 1.6, stone)
          for (let k = 0; k < 5; k++) {
            const a = 2.4 * k
            copse(
              out,
              landscape,
              cx + Math.cos(a) * radius,
              cz + Math.sin(a) * radius,
              2.8 + landscape() * 2.2,
            )
          }
        }
      } else if (distance < 680 && width > 45 && depth > 41 && landscape() < 0.59) {
        const tall = cx < -125 && distance > 340 && r() < 0.22
        const floors = tall ? 11 + Math.floor(r() * 8) : 2 + Math.floor(r() * 5)
        const inset = 6 + r() * 6
        courtyard(out, detail, cx, cz, width - inset, depth - 7, floors, distance)
      } else {
        const resort =
          distance < 620 &&
          (splitZ || splitX) &&
          (coast || landscape() < (width > 35 ? 0.58 : 0.27))
        if (resort) motorCourt(out, cx, cz, width - 5.6, depth - 5.6)
        for (let row = 0; row <= Number(splitZ); row++) {
          for (let col = 0; col <= Number(splitX); col++) {
            const a = col ? cutX : left,
              b = splitX && !col ? cutX : x1
            const u = row ? cutZ : z0,
              v = splitZ && !row ? cutZ : z1
            const maxW = b - a - 6,
              maxD = v - u - 6
            const w = Math.min(maxW, distance < 700 ? 56 : 68) * (0.73 + 0.27 * r())
            const d = Math.min(maxD, distance < 700 ? 48 : 65) * (0.61 + 0.39 * r())
            const x = (a + b) / 2 + (maxW - w) * (r() - 0.5)
            const z = (u + v) / 2 + (maxD - d) * (r() - 0.5)
            const rise = r()
            // Mid-rise hotels concentrate on the northern ridge. Let the
            // intervening flats fall away to long, low residential roofs.
            const ridge = x < -30 && x > -195 && z < -285 && z > -650
            const center = Math.sin(x / 119) + Math.cos(z / 146) > 0.83
            let floors = Math.floor(2 + (center ? 7.5 : 4.7) * rise * rise)
            if (ridge) floors += Math.floor(r() * 11)
            if (distance > 390 && !coast && r() < (center ? 0.16 : 0.017))
              floors += Math.floor(6 + r() * 17)
            if (coast) floors = Math.min(floors, 5)
            hotel(out, detail, x, z, w, d, floors, distance, resort ? 2 : 0)
            if (distance < 305) {
              if (!resort) arcade(out, detail, x, z, w, d)
              else if (!splitZ || row === Number(cz < 0)) arcade(out, detail, x, cz, w, depth - 5.6)
              else {
                const shade = awning[Math.floor(detail() * awning.length)]
                const face = z - (Math.sign(z) * d) / 2
                out.box(
                  x,
                  2 * STOREY + 2.85,
                  face - Math.sign(z),
                  w,
                  0.37,
                  2.7,
                  shade,
                  Material.Paint,
                )
              }
            }
          }
        }
      }
      if (distance < 410) {
        if (!park) verge(out, detail, true, cz > 0 ? z0 + 2.2 : z1 - 2.2, left, x1)
        if (!park && depth > 35 && detail() < 0.59)
          verge(out, detail, false, cx < 0 ? x1 - 2.6 : left + 2.6, z0 + 3, z1 - 5)
      } else if (distance < 1030) {
        const edge = cz < 0 ? z1 - 3.3 : z0 + 3.3
        for (let x = left + 6; x < x1 - 3; x += 16 + 13 * detail()) {
          const size = 6 + 6 * landscape()
          for (const side of [-1, 1])
            out.shape(
              Shape.Mesh,
              x + side * 0.38 * size,
              size * (0.24 + 0.16 * detail()),
              edge + side * 2.5 * detail(),
              size * 1.41,
              size * (0.68 + detail() * 0.51),
              size,
              foliage[Math.floor(landscape() * foliage.length)],
              Material.Leaf,
              yawQuat(landscape() * TAU),
            )
        }
      }
    }
  }
  // Attach the ferry landings to actual cross streets, even if the block
  // spacing changes with the map seed.
  for (const target of [-500, 495]) {
    const [z, half] = rows.reduce((best, row) =>
      Math.abs(row[0] - target) < Math.abs(best[0] - target) ? row : best,
    )
    landing(middle, detail, z, half)
    shoreGarden(middle, banks, landscape, z)
  }
  eastBank(middle, banks, detail)
  soundKeys(middle, banks, landscape)
  return rows.reduce((best, row) => (Math.abs(row[0] + 850) < Math.abs(best[0] + 850) ? row : best))
}

// Two nested courses around the same 16-station survey as the retaining
// walls. Keep the upper rim regular under the coping, but let the foot run
// out farther on the exposed points. The last ring is always below water.
function foreshore(): IndexedMesh {
  const n = 16
  const mesh = new IndexedMesh(4 * n, 12 * n - 12)
  for (let i = 0; i < n; i++) {
    const a = (i * TAU) / n
    const x = Math.cos(a),
      z = -Math.sin(a)
    const r = 0.48 + 0.012 * Math.sin(3 * a) + 0.008 * Math.cos(5 * a)
    const slope = r - 0.38
    const k = mesh.vertex(x * r, -0.5, z * r, x, slope, z, i / n, 0)
    mesh.vertex(x * 0.38, 0.5, z * 0.38, x, slope, z, i / n, 1)
    mesh.vertex(x * r, -0.5, z * r, 0, -1, 0)
    mesh.vertex(x * 0.38, 0.5, z * 0.38, 0, 1, 0)
    const next = 4 * ((i + 1) % n)
    mesh.quad(k, next, next + 1, k + 1)
    if (i >= 2) {
      mesh.triangle(2, k + 2, k - 2)
      mesh.triangle(3, k - 1, k + 3)
    }
  }
  return mesh
}

function strand(banks: Batch, x: number, z: number, w: number, d: number, angle = 0): void {
  const q = yawQuat(angle)
  banks.shape(Shape.Mesh, x, -1.42, z, w * 1.29, 2.48, d * 1.29, 0xb6a584, Material.Sand, q)
  banks.shape(Shape.Mesh, x, -1.96, z, w * 1.39, 1.92, d * 1.39, 0x595b50, Material.Stone, q)
}

// A crescent of former tidal flats links each ferry plaza to the straight
// quay. The landward halves stay below street level, including cross roads.
// The polygonal edge, promenade and planting use the same ellipse stations.
function shoreGarden(out: Batch, banks: Batch, r: () => number, landingZ: number): void {
  const dir = Math.sign(landingZ)
  const start = 260
  const end = Math.abs(landingZ) - 72
  const z = (dir * (start + end)) / 2
  const rx = dir > 0 ? 66 : 39
  const rz = (end - start) / 2
  strand(banks, QUAY, z, 2 * rx, 2 * rz)
  out.shape(Shape.Cylinder, QUAY, -3.1, z, 2 * rx, 5.8, 2 * rz, 0x8b8879, Material.Stone)
  out.shape(Shape.Cylinder, QUAY, -2.1, z, 2 * rx - 11, 4, 2 * rz - 7, 0x677e44, Material.Leaf)
  let x0 = QUAY
  let z0 = z - rz + 3
  for (let i = 1; i <= 8; i++) {
    const a = (Math.PI * i) / 8
    const x1 = QUAY + Math.sin(a) * (rx - 3)
    const z1 = z - Math.cos(a) * (rz - 3)
    const run = Math.hypot(x1 - x0, z1 - z0)
    const q = yawQuat(Math.atan2(z1 - z0, x1 - x0))
    out.rotatedBox(
      (x0 + x1) / 2,
      -0.09,
      (z0 + z1) / 2,
      run + 1,
      0.36,
      4.4,
      q,
      0xd6c9ad,
      Material.Stone,
    )
    for (let s = 3; s < run; s += 6 + r() * 6) {
      const t = 0.55 + r() * 0.31
      copse(
        out,
        r,
        QUAY + t * (x0 - QUAY + ((x1 - x0) * s) / run),
        z + t * (z0 - z + ((z1 - z0) * s) / run),
        2.45 + r() * 2.6,
      )
    }
    x0 = x1
    z0 = z1
  }
  const pavilion = QUAY + rx * 0.36
  out.box(pavilion, 1.7, z, 14, 3.8, 23, 0x3d6666, Material.Glass)
  out.box(pavilion, 3.8, z, 18, 0.61, 27, trim)
  out.shape(Shape.Wedge, pavilion, 5.3, z, 15, 2.6, 22, 0x98644e, Material.Roof)
  out.box((pavilion + QUAY) / 2, 0, z, pavilion - QUAY, 0.24, 4, 0xc69772, Material.Stone)
}

// A low outer key screens the southern roadstead from the swell. Keep a
// channel between the western beach and the most seaward ferry finger.
function soundKeys(out: Batch, banks: Batch, r: () => number): void {
  for (const [x, z, w, d, angle, level] of [
    [295, 409, 69, 138, 0.22, 0.04],
    [322, 493, 126, 183, -0.36, 0.23],
    [369, 560, 144, 94, -0.23, 0.12],
  ]) {
    const q = yawQuat(angle)
    strand(banks, x, z, w, d, angle)
    out.shape(Shape.Cylinder, x, -3.4 + level, z, w, 6.8, d, 0x707943, Material.Leaf, q)
    for (let j = 0; j < 13; j++) {
      const a = ((j + r() * 0.88) * TAU) / 13
      const dx = Math.cos(a) * w * (0.36 + 0.08 * r())
      const dz = Math.sin(a) * d * (0.37 + 0.07 * r())
      const px = x + Math.cos(angle) * dx - Math.sin(angle) * dz
      const pz = z + Math.sin(angle) * dx + Math.cos(angle) * dz
      copse(out, r, px, pz, 3.1 + r() * 2.63)
      out.shape(
        Shape.Mesh,
        px,
        1.4,
        pz,
        19,
        5.1,
        9,
        0x424f36,
        Material.Leaf,
        yawQuat(a + angle + Math.PI / 2),
      )
    }
  }
  motorCourt(out, 322, 504, 77, 73)
  for (const [x, z, w, d, floors, base] of [
    [293, 392, 24, 32, 3, 0],
    [290, 433, 33, 36, 5, 0],
    [304, 485, 34, 31, 8, 2],
    [337, 516, 29, 42, 19, 2],
    [389, 559, 34, 37, 6, 0],
  ])
    hotel(out, r, x, z, w, d, floors, Math.hypot(x, z), base)
  // The long stair blade and short return mark the hotel above the palms.
  const top = STOREY * 21
  out.box(339, top / 2 + 6, 498, 5.3, top + 8, 13, trim)
  out.box(339, top + 13, 498, 4.9, 6, 6.4, 0x31616a, Material.Glass)
  out.box(339, top + 16, 498, 6.3, 0.83, 8.1, trim)
}

// The two landing stages sit on the west side of the channel. Slip roads
// end at shallow platforms; the slips between them are actual open water.
function landing(out: Batch, r: () => number, z: number, half: number): void {
  const dir = Math.sign(z)
  const x = QUAY
  const wide = dir > 0 ? 52 : 41
  out.box(x + wide / 2, -3, z, wide, 6, 144, stone, Material.Stone)
  out.box(x + wide + 11, -3, z + dir * 18, 22, 6, 82, stone, Material.Stone)
  out.box(x + wide * 0.5, -0.05, z, wide + 8, 0.2, 2 * half, ASPHALT, Material.Road)
  out.box(x + wide - 3, 0, z, 7, 0.08, 108, ASPHALT, Material.Road)
  out.box(x + wide * 0.5, 0.09, z, wide + 8, 0.03, 0.24, trim, Material.Paint)
  hotel(out, r, x + wide * 0.42, z + dir * 37, wide - 17, 42, dir < 0 ? 6 : 3, Math.abs(z))
  const depot = z - dir * 34
  out.box(x + 17, 3.4, depot, 25, 6.8, 34, 0xd7cdb5, Material.Facade)
  out.box(x + 17, 6.95, depot, 27, 0.49, 36, 0x959b9a, Material.Roof)
  for (const s of [-1, 1]) {
    out.box(x + 17, 7.51, depot + 7 * s, 18, 1.1, 3.3, 0x526570, Material.Metal)
    for (let i = 0; i < 4; i++) copse(out, r, x + 4 + i * 8, z + s * (64 + 3 * r()), 4.5 + r())
  }
  const stage = x + wide + 22
  out.box(stage - 11, 1.94, z + dir * 8, 13, 3.9, 48, 0x637778, Material.Facade)
  out.box(stage - 11, 4.11, z + dir * 8, 17, 0.61, 52, trim, Material.Roof)
  for (const s of [-1, 1]) {
    const berth = z + dir * (11 + 26 * s)
    const reach = s === dir ? 44 : 27
    out.box(stage + reach * 0.5, -1.1, berth, reach, 1.5, 4, 0xad9276, Material.Wood)
    for (let i = 4; i < reach; i += 9)
      out.box(stage + i, -1.1, berth + 1.82, 0.64, 5.6, 0.66, louver, Material.Wood)
    out.box(stage + reach - 1, -1, berth, 2.1, 1.9, 17.6, stone, Material.Wood)
    out.box(stage + reach - 1, 1.6, berth, 0.57, 3.3, 0.57, 0xaf4e3a, Material.Paint)
  }
  // White commuter catamaran tied up between the two fingers.
  const ferry = stage + 11
  const berth = z + dir * 9
  for (const s of [-1, 1])
    out.box(ferry + s * 3.65, -1.34, berth, 2.48, 3.08, 26, 0x364d61, Material.Metal)
  out.box(ferry, 0.36, berth, 10, 0.56, 26.6, trim)
  out.box(ferry, 1.8, berth, 8.6, 2.53, 22, 0x335368, Material.Glass)
  out.box(ferry, 3.32, berth, 9.2, 0.63, 23, aluminum)
  out.box(ferry, 4.61, berth + 5, 6.4, 2.4, 5, trim, Material.Facade)
  out.box(ferry, 7.71, berth + 4, 0.31, 4.44, 0.31, louver, Material.Metal)
}

// Continue the yacht-club road into a low, inhabited spit. Successive bites
// out of either bank leave a winding ribbon of water below the high-rises.
function eastBank(out: Batch, banks: Batch, r: () => number): void {
  for (const [south, north, west, east] of [
    [-168, -211, 211, 288],
    [-211, -274, 194, 325],
    [-274, -326, 209, 302],
    [-326, -401, 204, 364],
    [-401, -438, 227, 378],
    [-438, -474, 275, 359],
  ]) {
    const z = (south + north) / 2
    const length = south - north
    out.box((west + east) / 2, -4, z, east - west, 8, length, 0x807f60, Material.Leaf)
    for (const side of [-1, 1]) {
      const edge = side < 0 ? west : east
      // Open the seaward wall either side of the yacht-club road's turn.
      const cut = edge === 364 ? 22 : 0
      const stop = edge === 378 ? 12 : 0
      const mid = z + (cut - stop) / 2
      const run = length - cut - stop
      out.box(edge - side * 3, 0, mid, 6, 0.32, run, stone, Material.Stone)
      out.box(edge, -1.23, mid, 0.88, 3.19, run, 0x867f74, Material.Stone)
      verge(out, r, false, edge - side * 5.2 - stop / 2, north, south, cut)
    }
  }
  out.box(245, -0.08, -261, 13, 0.2, 260, ASPHALT, Material.Road)
  out.box(298, -0.06, -389, 109, 0.22, 13, ASPHALT, Material.Road)
  for (let z = -378; z < -131; z += 9) {
    out.box(245, 0.07, z, 0.21, 0.04, 4.4, trim, Material.Paint)
    if (r() < 0.51) copse(out, r, 253.2 + r(), z, 2.3 + r() * 1.6)
  }
  motorCourt(out, 302, -354, 91, 47)
  motorCourt(out, 286, -239, 58, 52)
  for (const [x, z, w, d, floors] of [
    [267, -188, 19, 26, 2],
    [221, -237, 26, 37, 4],
    [275, -243, 31, 44, 3],
    [306, -237, 14, 29, 2],
    [226, -301, 15, 33, 2],
    [274, -303, 28, 35, 6],
    [226, -357, 17, 34, 3],
    [275, -353, 30, 43, 5],
    [323, -354, 43, 37, 15],
    [255, -417, 30, 23, 3],
    [301, -419, 39, 27, 6],
    [344, -419, 28, 23, 4],
    [319, -453, 41, 19, 2],
  ]) {
    const linked = x > 250 && ((z < -330 && z > -380) || (z < -210 && z > -270))
    hotel(out, r, x, z, w, d, floors, Math.hypot(x, z), linked ? 2 : 0)
    if (z > -320) arcade(out, r, x, linked ? -239 : z, w, linked ? 52 : d)
  }
  // Beach coves feather the seaward retaining walls; the inner piers and
  // channel remain rectilinear where launches and ferries need to berth.
  for (const [x, z, w, d] of [
    [302, -248, 93, 132],
    [352, -382, 119, 155],
    [323, -449, 105, 95],
  ]) {
    strand(banks, x, z, w - 14, d - 16)
    out.shape(Shape.Cylinder, x, -2.3, z, w - 14, 4.31, d - 16, 0x68794d, Material.Leaf)
    for (let i = -3; i <= 3; i++) {
      const a = i * 0.38
      copse(out, r, x + Math.cos(a) * (w / 2 - 11), z + Math.sin(a) * (d / 2 - 12), 2.8 + 2.7 * r())
    }
  }
  for (const [x, z] of [
    [194, -227],
    [209, -307],
    [204, -337],
  ]) {
    const span = 19 + r() * 19
    out.box(x - span / 2, -1.2, z, span, 1.43, 2.62, 0xb19779, Material.Wood)
    out.box(x - span, -1.17, z, 2.49, 1.43, 16.1, 0xb19779, Material.Wood)
    for (const s of [-1, 1])
      out.box(x - span, -1, z + 7.7 * s, 0.53, 4.55, 0.53, louver, Material.Metal)
  }
}

// Chainage in metres from the start of a straight reach. Widths are
// measured out from the road centre; zero on both banks means open water.
type KeyStation = [
  start: number,
  left: number,
  right: number,
  leftFloors: number,
  rightFloors: number,
]

function keyReach(
  out: Batch,
  r: () => number,
  x: number,
  z: number,
  endX: number,
  endZ: number,
  level: number,
  stations: KeyStation[],
  terminal = false,
): void {
  const length = Math.hypot(endX - x, endZ - z)
  const u = (endX - x) / length
  const v = (endZ - z) / length
  const bearing = yawQuat(Math.atan2(v, u))
  const top = level - 0.16
  function place(
    s: number,
    offset: number,
    y: number,
    w: number,
    h: number,
    d: number,
    color: number,
    material: Material,
    shape = Shape.Box,
  ): void {
    out.shape(
      shape,
      x + u * s - v * offset,
      y,
      z + v * s + u * offset,
      w,
      h,
      d,
      color,
      material,
      bearing,
    )
  }

  function crossing(start: number, end: number): void {
    // Keep a clear centre span; supports at both changes of grade and
    // under the longer mainland approaches, never in the sailing line.
    const ramp = Math.min(80, (end - start) * 0.32)
    const rise = ramp * 0.0625
    const spans = Math.ceil(ramp / 40)
    function deck(a: number, b: number, low: number, high: number): void {
      const run = Math.hypot(b - a, high - low)
      const sin = (high - low) / run
      const cos = (b - a) / run
      const q = quatMul(bearing, axisAngle(v3(0, 0, 1), Math.atan2(high - low, b - a)))
      // Rotate about the running surface, not the middle of the girder.
      function layer(
        offset: number,
        y: number,
        h: number,
        d: number,
        color: number,
        mat: Material,
      ) {
        const s = (a + b) / 2 - y * sin
        out.rotatedBox(
          x + u * s - v * offset,
          level + (low + high) / 2 + y * cos,
          z + v * s + u * offset,
          run + 0.16,
          h,
          d,
          q,
          color,
          mat,
        )
      }
      layer(0, -0.86, 1.36, 15, stone, Material.Stone)
      layer(0, -0.09, 0.18, 13, ASPHALT, Material.Road)
      for (const side of [-1, 1]) layer(side * 7, 0.32, 1, 1, trim, Material.Concrete)
    }
    deck(start, start + ramp, 0, rise)
    deck(start + ramp, end - ramp, rise, rise)
    deck(end - ramp, end, rise, 0)
    for (let i = 1; i <= spans; i++) {
      const distance = (ramp * i) / spans
      const y = level + (rise * i) / spans - 1.45
      for (const s of [start + distance, end - distance]) {
        place(s, 0, y - 0.56, 3.6, 1.2, 13.5, stone, Material.Stone)
        place(s, 0, (y - 7) / 2, 2.8, y + 5, 7.6, zinc, Material.Concrete)
      }
    }
  }

  function frontage(start: number, end: number, side: number, width: number, floors: number): void {
    const run = end - start
    const mid = (start + end) / 2
    if (width < 30) return
    place(mid, side * (width - 1.6), top - 1.9, run, 4.1, 3.2, stone, Material.Stone)
    // Unequal groups of overlapping crowns between court gates. Roots
    // stay on the fill even where the bank steps back at the next lot.
    const count = Math.floor((run - 6) / 10)
    const gap = 3 + 5 * r()
    for (let i = 0; i < count; i++) {
      const size = 8 + 7 * r()
      const s = mid + (i - (count - 1) / 2) * 9 + (i < count / 2 ? -gap : gap) * 0.5
      place(
        s,
        side * (width - 6 - 2 * r()),
        top + size * 0.42,
        size * 1.43,
        size * 1.1,
        size * 0.91,
        foliage[Math.floor(r() * foliage.length)],
        Material.Leaf,
        Shape.Mesh,
      )
    }
    if (!floors) return
    // Street bar and a lower return sharing a party wall. The open side
    // looks down the bank; deep plots take a planted court behind the bar.
    const tall = floors > 5
    const span = Math.min(46, run - 12)
    const setback = 11 + 3 * r()
    const depth = Math.min(tall ? 22 : 13, (width - setback - 10) * 0.56)
    const back = width - setback - depth - 10
    const wing = span * 0.39
    const sign = r() < 0.5 ? -1 : 1
    const wall = plaster[Math.floor(r() * plaster.length)]
    const cap = r() < 0.38 ? 0xad6b50 : trim
    const height = floors * STOREY
    const lower = Math.min(4, Math.max(2, floors - 1)) * STOREY
    const offset = side * (setback + depth / 2)
    const flank = mid + (sign * (span - wing)) / 2
    place(mid, offset, top + height / 2, span, height, depth, wall, Material.Facade)
    place(mid, offset, top + height + 0.34, span + 1.2, 0.68, depth + 1.2, cap, Material.Roof)
    const wingOffset = side * (setback + depth + back / 2)
    place(flank, wingOffset, top + lower / 2, wing, lower, back, stone, Material.Facade)
    place(flank, wingOffset, top + lower + 0.32, wing + 0.8, 0.64, back, zinc, Material.Roof)
    if (back > 12) {
      place(
        mid - (sign * wing) / 2,
        wingOffset,
        top + 5,
        16,
        13,
        12,
        understory[1],
        Material.Leaf,
        Shape.Mesh,
      )
    }
    if (tall) {
      // Project the shared winter gardens over the slab ends. Large
      // divisions of the face survive when a single storey is subpixel.
      for (let floor = 5; floor < floors - 1; floor += 6) {
        place(
          mid,
          offset,
          top + floor * STOREY,
          span + 1.2,
          1.25,
          depth + 2.7,
          trim,
          Material.Concrete,
        )
      }
      place(
        mid - sign * span * 0.37,
        offset,
        top + height / 2,
        4,
        height,
        depth + 1,
        0x365563,
        Material.Facade,
      )
      place(flank, offset, top + height + 2.5, wing, 4, depth * 0.74, stone, Material.Facade)
      place(flank, offset, top + height + 4.9, wing + 1.4, 0.8, depth * 0.82, trim, Material.Roof)
      place(
        flank,
        side * (setback + depth + 1.7),
        top + height / 2,
        6,
        height + 2,
        3.4,
        trim,
        Material.Concrete,
      )
    }
  }

  let roadStart = -5
  for (let i = 0; i < stations.length; i++) {
    const [start, left, right, a, b] = stations[i]
    const end = stations[i + 1]?.[0] ?? length
    if (!left && !right) {
      place(
        (roadStart + start) / 2,
        0,
        level - 0.15,
        start - roadStart,
        0.3,
        13,
        ASPHALT,
        Material.Road,
      )
      crossing(start, end)
      roadStart = end
    } else {
      const from = i ? start : -6
      const to = end === length && !terminal ? end + 6 : end
      place(
        (from + to) / 2,
        (right - left) / 2,
        top - 3,
        to - from,
        6,
        left + right,
        lawn,
        Material.Leaf,
      )
      frontage(start, end, -1, left, a)
      frontage(start, end, 1, right, b)
    }
  }
  const roadEnd = length + (terminal ? -16 : 5)
  place(
    (roadStart + roadEnd) / 2,
    0,
    level - 0.15,
    roadEnd - roadStart,
    0.3,
    13,
    ASPHALT,
    Material.Road,
  )
  if (terminal) place(roadEnd, 0, level - 0.12, 22, 0.32, 20, ASPHALT, Material.Road)
}

function northKeys(batches: Batch[], gardens: Gardens, seed: number, [row, half]: Axis): void {
  const r = rng(seed, 0x6b657973)
  function page(x: number, z: number, radius: number, capacity = 256): Batch {
    const out = new Batch(capacity, gardens.plants.mesh)
    out.castShadow = false
    out.bounds = { center: v3(x, 36, z), radius }
    batches.push(out)
    return out
  }

  // Carry the last straight through the curb cut before turning north.
  const inlet = page(406, -614, 267)
  inlet.box(363.5, -3, -389, 23, 5.98, 22, lawn, Material.Leaf)
  inlet.box(363.5, -0.05, -389, 23, 0.24, 13, ASPHALT, Material.Road)
  keyReach(inlet, r, 375, -389, 426, -482, 0.1, [
    [0, 13, 24, 0, 0],
    [52, 17, 50, 0, 3],
    [92, 13, 28, 0, 0],
  ])
  keyReach(inlet, r, 426, -482, 395, -650, 0.14, [
    [0, 24, 36, 0, 0],
    [30, 48, 74, 2, 12],
    [93, 78, 44, 6, 2],
    [149, 38, 26, 0, 0],
  ])
  keyReach(inlet, r, 395, -650, 395, -850, 0.1, [
    [0, 26, 36, 0, 0],
    [16, 0, 0, 0, 0],
    [120, 28, 60, 0, 3],
    [156, 18, 18, 0, 0],
  ])

  // The mainland street ends four metres shy of QUAY. Its actual row
  // varies with the seed; only the island junction has a fixed northing.
  const channel = page(366, -896, 343)
  channel.box(QUAY + 2, -0.08, row, 12, 0.32, 2 * half, ASPHALT, Material.Road)
  keyReach(channel, r, QUAY, row, 395, -850, 0.13, [
    [0, 15, 15, 0, 0],
    [22, 0, 0, 0, 0],
    [239, 52, 36, 4, 0],
    [282, 22, 19, 0, 0],
  ])
  keyReach(channel, r, 395, -850, 620, -980, 0.07, [
    [0, 28, 17, 0, 0],
    [34, 74, 42, 18, 3],
    [100, 0, 0, 0, 0],
    [202, 47, 80, 3, 4],
    [250, 25, 25, 0, 0],
  ])

  const junction = page(700, -1126, 223)
  keyReach(junction, r, 620, -980, 784, -1128, 0.13, [
    [0, 30, 23, 0, 0],
    [22, 43, 56, 2, 3],
    [76, 65, 91, 9, 2],
    [145, 59, 42, 5, 4],
    [193, 33, 17, 0, 0],
  ])
  keyReach(
    junction,
    r,
    784,
    -1128,
    784,
    -1284,
    0.09,
    [
      [0, 16, 18, 0, 0],
      [48, 76, 22, 16, 0],
      [104, 53, 19, 4, 0],
    ],
    true,
  )
  const point = page(920, -1128, 184, 128)
  keyReach(
    point,
    r,
    784,
    -1128,
    1056,
    -1128,
    0.15,
    [
      [0, 60, 22, 0, 0],
      [30, 93, 65, 27, 4],
      [97, 73, 39, 16, 2],
      [146, 47, 72, 4, 3],
      [213, 34, 56, 0, 5],
    ],
    true,
  )

  // A final low tongue off the port ramp, behind the open cross-channel.
  const port = page(186, -1320, 172, 128)
  keyReach(port, r, 136.13, -1456.75, 182, -1392.5, 0.08, [[0, 16, 16, 0, 0]])
  keyReach(
    port,
    r,
    182,
    -1392.5,
    196,
    -1184,
    0.13,
    [
      [0, 46, 38, 0, 0],
      [32, 71, 52, 4, 3],
      [93, 48, 77, 2, 5],
      [154, 62, 35, 3, 0],
    ],
    true,
  )
}

// The shoreline limits the lots, not their roof heights. On the larger
// islands an oblique run of office blocks rises behind low waterfront lots.
function cluster(
  out: Batch,
  r: () => number,
  cx: number,
  cz: number,
  rx: number,
  rz: number,
  peak: number,
): void {
  const nx = Math.floor(rx / 72),
    nz = Math.floor(rz / 72)
  const station = Math.round(nx * (r() - 0.5))
  const slope = (r() - 0.5) * 0.76
  const blocks = 1.6 + 2 * r()
  for (let i = -nx; i <= nx; i++) {
    for (let j = -nz; j <= nz; j++) {
      const radius = Math.hypot((i * 72) / rx, (j * 72) / rz)
      const corner = i === station && !j
      if (radius > 0.89 || (!corner && radius > 0.31 && r() < 0.23)) continue
      const x = cx + i * 72 + (r() - 0.5) * 13,
        z = cz + j * 72 + (r() - 0.5) * 13
      const along = i - station
      const across = j - slope * along
      const avenue = Math.max(0, 1 - Math.abs(across) / blocks)
      const density = avenue * (0.81 - 0.33 * Math.min(1, Math.abs(along) / nx))
      const rise = corner ? peak : 7 + (12 + peak * density) * r()
      const h = STOREY * Math.floor(rise / STOREY)
      const w = 28 + 22 * r(),
        d = 28 + 23 * r()
      const style = r()
      const wall =
        style < 0.57
          ? curtain[Math.floor(r() * curtain.length)]
          : plaster[Math.floor(r() * plaster.length)]
      const q = yawQuat((r() - 0.5) * 0.4)
      const round = style < 0.12 && h > 62
      const shaft = round ? Shape.Cylinder : Shape.Box
      out.shape(shaft, x, h / 2, z, w, h, d, wall, Material.Facade, q)
      if (h > 74) {
        const crown = r()
        if (round) {
          out.shape(Shape.Cylinder, x, h + 2, z, w + 4, 4.1, d + 4, trim, Material.Concrete, q)
          if (crown < 0.39) {
            out.shape(Shape.Cone, x, h + 13, z, w * 0.93, 18, d * 0.93, 0x667478, Material.Metal, q)
          } else {
            out.shape(
              Shape.Cylinder,
              x,
              h + 9,
              z,
              w * 0.79,
              10,
              d * 0.79,
              0x345267,
              Material.Facade,
              q,
            )
            out.shape(Shape.Cylinder, x, h + 15, z, w * 0.92, 2, d * 0.92, trim, Material.Metal, q)
            out.box(x, h + 22, z, w * 0.31, 12, d * 0.35, zinc, Material.Metal)
          }
        } else if (crown < 0.25) {
          out.rotatedBox(x - w * 0.31, h * 0.545, z, w * 0.22, h * 1.09, d * 1.06, q, trim)
          out.rotatedBox(x + w * 0.15, h + 3, z, w * 0.53, 6, d * 0.95, q, zinc)
          out.box(x - w * 0.31, h * 1.15, z, 1.2, h * 0.13, 1.2, aluminum, Material.Metal)
        } else if (crown < 0.48) {
          out.rotatedBox(x, h + 1.6, z, w + 1.2, 3.2, d + 1.2, q, trim)
          out.shape(Shape.Wedge, x, h + 9, z, w * 0.84, 12, d * 0.89, aluminum, Material.Metal, q)
        } else {
          out.rotatedBox(x, h * 1.05, z, w * 0.83, h * 0.11, d * 0.83, q, wall, Material.Facade)
          out.rotatedBox(x, h * 1.12, z, w * 0.54, h * 0.05, d * 0.53, q, aluminum, Material.Metal)
          if (crown > 0.72) out.box(x, h * 1.2, z, 1.3, h * 0.16, 1.3, aluminum, Material.Metal)
        }
      } else if (h > 28) {
        if (style > 0.51)
          out.rotatedBox(x, h * 0.16, z, w + 13, h * 0.32, d + 11, q, 0xbfb59e, Material.Facade)
        else out.rotatedBox(x, h + 1.8, z, w * 0.61, 3.7, d * 0.54, q, stone)
      }
    }
  }
}

function headlands(seed: number): Batch {
  const r = rng(seed, 0x73616c74)
  const sides = 56,
    rings = 9
  const mesh = new IndexedMesh(sides * rings + 1, sides * 3 * (rings * 2 - 1))
  mesh.vertex(0, 0.35, 0, 0, 1, 0)
  for (let ring = 1; ring <= rings; ring++) {
    const t = ring / rings
    for (let i = 0; i < sides; i++) {
      const a = (TAU * i) / sides,
        x = Math.cos(a),
        z = Math.sin(a)
      const ridge = Math.sin(3 * a + t) + 0.47 * Math.cos(7 * a) + 0.19 * Math.sin(11 * a)
      const radius = (0.41 + ridge * 0.05) * t
      const spur = 0.55 * Math.sin(5 * a + 2 * t) + 0.45 * Math.cos(9 * a - t)
      const y = 0.35 - 0.64 * t * t + t * (ridge * 0.091 + spur * 0.084 + 0.13 * (r() - 0.5))
      mesh.vertex(x * radius, y, z * radius, 0, 1, 0, x * radius, z * radius)
      const a0 = 1 + (ring - 1) * sides + i,
        a1 = 1 + (ring - 1) * sides + ((i + 1) % sides)
      if (ring === 1) mesh.triangle(0, a1, a0)
      else mesh.quad(a0 - sides, a1 - sides, a1, a0)
    }
  }
  // Derive the slopes from the ridges rather than a spherical normal.
  // The shader applies each headland's actual vertical exaggeration.
  const vertices = mesh.data
  for (let ring = 0; ring < rings; ring++) {
    for (let i = 0; i < sides; i++) {
      const row = 1 + ring * sides
      const prev = (row + ((i + sides - 1) % sides)) * mesh.stride
      const next = (row + ((i + 1) % sides)) * mesh.stride
      const inner = (ring ? row + i - sides : 0) * mesh.stride
      const outer = (row + i + (ring + 1 === rings ? 0 : sides)) * mesh.stride
      const ax = vertices[next] - vertices[prev]
      const ay = vertices[next + 1] - vertices[prev + 1]
      const az = vertices[next + 2] - vertices[prev + 2]
      const bx = vertices[outer] - vertices[inner]
      const by = vertices[outer + 1] - vertices[inner + 1]
      const bz = vertices[outer + 2] - vertices[inner + 2]
      const normal = (row + i) * mesh.stride + 3
      const nx = ay * bz - az * by,
        ny = az * bx - ax * bz,
        nz = ax * by - ay * bx
      const length = Math.hypot(nx, ny, nz)
      vertices[normal] = nx / length
      vertices[normal + 1] = ny / length
      vertices[normal + 2] = nz / length
    }
  }
  const out = new Batch(48, mesh)
  out.castShadow = false
  for (const [x, z, w, h, d] of [
    // Keep the near sound flat. Even the foot of the distant ridge
    // belongs beyond the office shore and its container viaduct.
    [1060, -3390, 1380, 196, 825],
    [2430, -3970, 1380, 224, 1100],
    [3440, -3250, 1480, 98, 830],
    [4200, 1960, 2500, 150, 1210],
    [2100, 3020, 1750, 218, 1120],
    [160, 1730, 780, 82, 1780],
    [0, 885, 460, 57, 614],
  ]) {
    out.shape(Shape.Mesh, x, -3, z, w, h, d, 0x425944, Material.Leaf, yawQuat((r() - 0.5) * 0.9))
  }
  for (let i = 0; i < 27; i++) {
    const a = 1.15 + i * 0.154
    const distance = a > 4.55 ? 5200 : 4550
    out.shape(
      Shape.Mesh,
      Math.cos(a) * distance,
      -6,
      Math.sin(a) * distance,
      1670 + r() * 1650,
      190 + r() * 450,
      1780 + r() * 1800,
      0x5f7167,
      Material.Leaf,
      yawQuat(a),
    )
  }
  return out
}

// East-facing deepwater apron. Keep the western sheds and all three
// container runs clear of the diagonal ramp from the ferry road. The two
// ship loaders share rails; one boom is parked clear of the berth.
function containerQuay(out: Batch): void {
  out.box(182, -5, -1502, 184, 10, 219, 0x837f74, Material.Stone)
  out.box(272, -2.8, -1502, 5, 6, 219, stone, Material.Stone)
  for (let i = 0; i < 2; i++) {
    const z = -1579 + 54 * i
    out.box(119, 6, z, 44, 12, 48, 0x9c9d92, Material.Facade)
    out.box(119, 12.45, z, 46, 1, 50, trim, Material.Roof)
  }
  out.box(224, 0.15, -1463, 1.1, 0.35, 133, louver, Material.Metal)
  out.box(265, 0.15, -1463, 1.1, 0.35, 133, louver, Material.Metal)
  for (let i = 0; i < 3; i++) {
    const x = i === 0 ? 185 : i === 1 ? 202 : 244
    const inset = i === 0 ? 1 : 0
    for (let j = inset; j < 4 - inset; j++) {
      const h = (2 + ((i + 2 * j) % 3)) * 2.6
      out.box(
        x,
        h / 2,
        -1406 - j * 24,
        12,
        h,
        21,
        (i + j) % 2 ? 0x944533 : 0x455c6a,
        Material.Metal,
      )
    }
  }
  const orange = 0xb75839
  const a = v3(),
    b = v3()
  function girder(x: number, y: number, z: number, u: number, h: number, width: number): void {
    a.x = x
    a.y = y
    a.z = z
    b.x = u
    b.y = h
    b.z = z
    out.beamBetween(a, b, width, orange, Material.Metal, Shape.Box)
  }
  for (let i = 0; i < 2; i++) {
    const z = -1425 - i * 76
    const tip = i ? 294 : 340
    const high = i ? 103 : 44
    for (let side = -1; side <= 1; side += 2) {
      const v = z + side * 10
      girder(224, 0, v, 240, 41, 3.4)
      girder(265, 0, v, 260, 41, 3.4)
      girder(240, 41, v, 260, 78, 2.8)
      girder(260, 41, v, 260, 78, 2.8)
      girder(260, 78, v, 194, 44, 1.4)
      girder(260, 78, v, tip, high, 1.4)
      girder(270, 43, v, tip, high, 3.3)
    }
    out.box(232, 42, z, 79, 4.6, 23, orange, Material.Metal)
    out.box(213, 48, z, 22, 8, 18, 0xe0d5bd, Material.Facade)
    out.box(260, 78, z, 4, 3.1, 23, orange, Material.Metal)
    out.box(tip, high, z, 4, 4, 23, orange, Material.Metal)
  }
}

function outerBay(seed: number, gardens: Gardens): Batch {
  const out = new Batch(720, gardens.plants.mesh)
  out.castShadow = false
  const r = rng(seed, 0x62617973)
  // Only the two offshore business districts use the far skyline grammar.
  for (const [x, z, rx, rz, peak] of [
    [1105, -2330, 665, 347, 208],
    [1160, 2430, 605, 374, 160],
  ]) {
    out.shape(
      Shape.Cylinder,
      x,
      -7.86 + 0.13 * r(),
      z,
      2.17 * rx,
      16,
      2.17 * rz,
      0x797f60,
      Material.Leaf,
    )
    cluster(out, r, x, z, rx, rz, peak)
    // Lay the long axis of each sand spit along the local tangent.
    // Keep the crown roots on the solid bank, leaving a gap at the inlet.
    for (const side of [-1, 1]) {
      const a = side * (0.33 + 0.71 * r())
      const cx = x + Math.sin(a) * rx * 1.04
      const cz = z + Math.cos(a) * rz * 1.04
      const angle = Math.atan2(-Math.sin(a) * rz, Math.cos(a) * rx)
      const q = yawQuat(angle)
      const w = Math.min(rx * 0.64, 125)
      const d = 34 + 46 * r()
      out.shape(Shape.Mesh, cx, -1.63, cz, w, 5.5, d, 0xb5a888, Material.Sand, q)
      for (const offset of [-0.17, 0.14]) {
        out.shape(
          Shape.Mesh,
          cx + Math.cos(angle) * offset * w,
          1.6,
          cz + Math.sin(angle) * offset * w,
          w * 0.58,
          10 + r() * 9,
          d * 0.57,
          offset < 0 ? 0x405043 : 0x526044,
          Material.Leaf,
          q,
        )
      }
    }
  }
  containerQuay(out)
  // Viaduct from the container piers to the financial peninsula.
  const dx = 617,
    dz = -575
  const bearing = yawQuat(Math.atan2(dz, dx))
  out.rotatedBox(204 + dx / 2, 6, -1520 + dz / 2, Math.hypot(dx, dz), 3.4, 18, bearing, stone)
  for (let i = 0; i <= 19; i++)
    out.box(204 + (dx * i) / 19, -1, -1520 + (dz * i) / 19, 4, 12, 5, stone)
  for (const end of [-1, 1]) {
    const t = (end + 1) / 2 + end * 0.055
    const grade = axisAngle(v3(0, 0, 1), -end * Math.atan2(7.7, 0.11 * Math.hypot(dx, dz)))
    out.rotatedBox(
      204 + dx * t,
      2.15,
      -1520 + dz * t,
      93.8,
      3.4,
      18,
      quatMul(bearing, grade),
      stone,
    )
  }
  for (const [x, z, scale] of [
    [537, -733, 0.41],
    [1620, -732, 0.89],
    [2150, -2080, 1.1],
    [740, 575, 0.46],
    [1690, 1130, 1.2],
    [2650, -810, 0.92],
    [3540, 120, 1.4],
  ]) {
    const deck = -2 + 6.4 * scale
    out.box(x, deck - 5.5 * scale, z, 136 * scale, 11 * scale, 23 * scale, 0x34434b, Material.Metal)
    out.box(
      x - 48 * scale,
      deck + 7 * scale,
      z,
      23 * scale,
      14 * scale,
      21 * scale,
      trim,
      Material.Facade,
    )
    out.box(
      x - 51 * scale,
      deck + 18 * scale,
      z,
      6 * scale,
      11 * scale,
      8 * scale,
      0x9c5034,
      Material.Metal,
    )
    for (let j = 0; j < 6; j++) {
      const height = (6 + Math.floor(r() * 3) * 2.6) * scale
      out.box(
        x + (j * 15 - 24) * scale,
        deck + height / 2,
        z,
        14 * scale,
        height,
        18 * scale,
        j % 3 ? 0x975c49 : 0x556c76,
        Material.Metal,
      )
    }
  }
  return out
}

export function buildSkyline(grid: TerrainGrid, gardens: Gardens, seed: number): Batch[] {
  const batches: Batch[] = []
  const approach = mainland(batches, grid, gardens, seed)
  batches.push(outerBay(seed, gardens), headlands(seed))
  northKeys(batches, gardens, seed, approach)
  return batches
}
