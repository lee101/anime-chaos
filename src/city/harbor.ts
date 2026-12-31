import { axisAngle, quatMul, rng, v3, yawQuat } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import { fixture, localToQuay } from './dressing'
import { ASPHALT, BRIDGE_Z, lamp, QUAY } from './streets'
import type { Gardens, Road } from './streets'

const chalk = 0xe4dcc8
const zinc = 0x8b938e
const iron = 0x474f52
const enamel = 0xeeeae2
const teak = 0xb99472
const paint = [0xf1e9d9, 0x35586f, 0xc7d7db, 0x243e50, 0xe1dbce, 0xebe7d5, 0x9e4337, 0x437770]

// beamBetween rotates local Y onto the road tangent, preserving Z across
// the span. Each road segment describes the running plane, not the girder.
function mouthBridge(out: Batch, roads: Road[], gardens: Gardens): void {
  const z = BRIDGE_Z
  function span(x0: number, y0: number, x1: number, y1: number): void {
    roads.push({ a: v3(x0, y0, z), b: v3(x1, y1, z), width: 15 })
    const slope = (y1 - y0) / (x1 - x0)
    const level = (x: number) => y0 + (x - x0) * slope
    const strip = (
      dy: number,
      offset: number,
      thickness: number,
      width: number,
      color: number,
      material = Material.Concrete,
      a = x0,
      b = x1,
    ) => {
      out.beamBetween(
        v3(a, level(a) + dy, z + offset),
        v3(b, level(b) + dy, z + offset),
        thickness,
        color,
        material,
        Shape.Box,
        0,
        width,
      )
    }
    strip(-0.52, 0, 0.89, 18.4, 0xc9bda6)
    strip(-0.04, 0, 0.1, 15.1, ASPHALT, Material.Road)
    for (const side of [-1, 1]) {
      strip(-1.13, side * 6.73, 0.57, 1.1, 0x978d7e)
      strip(0.04, side * 8.36, 0.33, 1.72, chalk)
      strip(0.44, side * 8.92, 0.56, 0.49, 0xede1c9)
      strip(1.21, side * 8.92, 0.11, 0.16, zinc, Material.Metal)
      strip(0.039, side * 0.15, 0.02, 0.12, 0xe7af4c, Material.Paint)
      strip(0.039, side * 7.18, 0.02, 0.15, enamel, Material.Paint)
      for (let x = x0; x < x1; x += 3) {
        out.box(x, level(x) + 0.92, z + side * 8.92, 0.16, 0.62, 0.16, zinc, Material.Metal)
        if ((x - x0) % 6 === 0)
          strip(0.039, side * 3.63, 0.02, 0.15, enamel, Material.Paint, x, Math.min(x1, x + 2.8))
      }
    }
  }
  span(66, 0, 114, 4.2)
  span(114, 4.2, 174, 4.2)
  span(174, 4.2, 222, 0)
  roads.push({ a: v3(222, 0, z), b: v3(245, 0, z), width: 15 })
  for (const side of [-1, 1]) {
    // Solid approach abutments, open central navigation channel.
    const x = side < 0 ? 78 : 208.5
    out.box(x, -0.66, z, side < 0 ? 24 : 27, 1.34, 17.9, 0xa7a08f)
    out.box(x - side * 9, 0.54, z, 6, 1.1, 17.84, 0xaaa38f)
    for (const station of [90, 195]) {
      const y = station === 90 ? 2.1 : 2.3625
      out.box(station, -3.4, z + side * 6, 3.1, 6.8 + y, 3.2, 0xb7af9b)
    }
    for (const station of [114, 174]) {
      const offset = z + side * 8.73
      out.box(station, -1.75, offset, 4.35, 10.6, 3.49, 0xbdb7a8)
      out.box(station, -1.65, offset, 5.23, 0.95, 4.18, 0x696958, Material.Stone)
      out.box(station, 5.15, offset, 3.72, 4.8, 2.28, chalk)
      out.box(station, 7.76, offset, 4.21, 0.53, 2.8, 0xf0e5cd)
      out.box(station, 8.21, offset, 3.32, 0.44, 2, 0xcab69b)
      out.box(station, 8.58, offset, 0.46, 0.38, 0.46, 0xe05230, Material.Glass, 0.52)
      for (let k = -1; k <= 1; k++) {
        out.box(
          station + k * 0.86,
          5.92,
          offset + side * 1.12,
          0.39,
          2.47,
          0.12,
          0x77766f,
          Material.Metal,
        )
      }
      for (const end of [-1, 1]) {
        out.beamBetween(
          v3(station, 0, offset),
          v3(station + end * 10.7, 3.39, offset),
          1.16,
          0xc7bda9,
          Material.Concrete,
          Shape.Box,
          0,
          1.13,
        )
      }
    }
    for (const x of [77, 100, 128, 155, 185, 211]) {
      const h = Math.min(4.2, (x - 66) * 0.0875, (222 - x) * 0.0875)
      lamp(out, gardens, x, z + side * 8.17, 0, -side, h)
    }
  }
  for (const x of [114, 174]) {
    out.box(x, 1.88, z, 3.24, 1.95, 16, 0xaaa38e)
    out.box(x, -1.83, z, 4.28, 0.69, 23.5, 0x5c5950, Material.Stone)
    for (const side of [-1, 1]) {
      out.box(x + side * 2.05, -1.3, z, 0.28, 0.37, 22, 0x383a3b, Material.Rubber)
    }
  }
}

const port = axisAngle(v3(0, 0, 1), Math.PI / 2)
const starboard = axisAngle(v3(0, 0, 1), -Math.PI / 2)

function launch(
  out: Batch,
  gardens: Gardens,
  x: number,
  z: number,
  heading: number,
  scale: number,
  hull: number,
  sail: boolean,
): void {
  const first = out.count
  const yaw = yawQuat(heading)
  const c = Math.cos(heading) * scale,
    s = Math.sin(heading) * scale
  const open = !sail && scale < 0.87
  const w = sail ? 3.05 : open ? 3.27 : 3.62
  const part = (
    y: number,
    dz: number,
    width: number,
    h: number,
    length: number,
    color: number,
    mat = Material.Paint,
    dx = 0,
  ) =>
    out.rotatedBox(
      x + dx * c - dz * s,
      -2 + y * scale,
      z + dx * s + dz * c,
      width * scale,
      h * scale,
      length * scale,
      yaw,
      color,
      mat,
    )

  // Both wedges of the stem, boot stripe, rigging and fittings share the
  // hull's heading. A boat always occupies one world-space range.
  part(0.22, -1.4, w, 1.37, 8, hull)
  part(0.38, -1.4, w + 0.07, 0.15, 8, iron, Material.Rubber)
  for (const side of [-1, 1]) {
    const dx = side * w * 0.25
    out.shape(
      Shape.Wedge,
      x + dx * c - 4 * s,
      -2 + 0.22 * scale,
      z + dx * s + 4 * c,
      1.37 * scale,
      0.5 * w * scale,
      2.8 * scale,
      hull,
      Material.Paint,
      quatMul(yaw, side < 0 ? port : starboard),
    )
    part(1.02, -1.38, 0.15, 0.34, 8.03, enamel, Material.Paint, side * (w * 0.5 - 0.05))
  }
  part(0.93, -1.42, w - 0.2, 0.13, 7.94, teak, Material.Wood)
  part(1.06, -4.86, w * 0.77, 0.45, 0.74, enamel)
  if (open) {
    part(1.3, 0.6, 2.2, 0.66, 1.02, enamel)
    part(1.82, 0.84, 2.4, 0.51, 0.16, 0x264861, Material.Glass)
    part(1.27, -2.54, 2.29, 0.58, 0.84, 0xbf8153, Material.Wood)
    part(1.31, -5.61, 0.91, 1.06, 0.67, iron, Material.Metal)
  } else {
    part(1.21, 0, w * 0.84, 0.55, 4.8, enamel)
    part(1.86, -0.22, w * 0.75, 0.81, 3.23, 0x234456, Material.Glass)
    part(2.4, -0.39, w * 0.84, 0.29, 3.84, enamel)
    if (sail) {
      part(7.83, 1.2, 0.12, 11.2, 0.12, enamel, Material.Metal)
      part(3.57, -0.83, 0.24, 0.34, 4.1, 0x264761)
      const mast = v3(x - s * 1.2, -2 + 13.36 * scale, z + c * 1.2)
      for (const end of [-4.8, 4.32])
        out.beamBetween(mast, v3(x - s * end, -2 + scale, z + c * end), 0.04, zinc)
    } else {
      part(2.81, -1.12, 1.02, 0.62, 1.19, enamel)
      part(3.64, -1.12, 0.1, 1.17, 0.1, iron, Material.Metal)
      for (const side of [-1, 1]) {
        part(0.74, -5.53, 0.52, 0.92, 0.71, iron, Material.Metal, side * 0.48)
        part(1.79, -3.54, 0.09, 1.65, 0.09, zinc, Material.Metal, side * 1.36)
      }
      part(2.54, -3.18, 2.93, 0.09, 1.81, scale > 1.05 ? 0xdfc194 : 0x294457)
    }
  }
  const mid = sail ? 6.48 : open ? 0.86 : 1.87
  fixture(
    gardens.fixtures,
    out,
    first,
    'wood',
    x,
    -2 + mid * scale,
    z,
    Math.hypot(mid + 0.48, 5.96) * scale,
  )
}

function pontoon(
  out: Batch,
  gardens: Gardens,
  r: () => number,
  x: number,
  z: number,
  dir: number,
  slips: number,
): void {
  const pitch = 6.88 + 0.49 * r()
  const first = out.count
  out.beamBetween(
    v3(x, 0.27, z),
    v3(x + dir * 7, -1.17, z),
    0.19,
    zinc,
    Material.Metal,
    Shape.Box,
    0,
    1.91,
  )
  for (const side of [-1, 1]) {
    const rail = z + side * 0.87
    out.beamBetween(v3(x, 1.17, rail), v3(x + dir * 7, -0.27, rail), 0.08, zinc)
    for (const t of [0, 0.5, 1])
      out.box(x + dir * 7 * t, 0.72 - t * 1.44, rail, 0.08, 0.91, 0.08, zinc, Material.Metal)
  }
  fixture(gardens.fixtures, out, first, 'steel', x + dir * 3.5, 0, z, 3.9)
  const missing = 1 + Math.floor(r() * (slips - 1))
  const quiet = r() < 0.5 ? 1 : -1
  const vacant = Math.floor(r() * slips)
  for (let i = 0; i <= slips; i++) {
    const cx = x + dir * (7 + pitch * i)
    if (i < slips) {
      const start = out.count,
        mid = cx + dir * pitch * 0.5
      out.box(mid, -1.47, z, pitch - 0.02, 0.44, 2.17, i % 2 ? teak : 0xb79979, Material.Wood)
      out.box(mid, -1.91, z, pitch, 0.47, 2.27, iron, Material.Rubber)
      if (i % 2 === 0) {
        out.box(cx + dir, -0.69, z + 0.51, 0.73, 1.15, 0.58, i ? 0xdb5338 : enamel, Material.Metal)
        out.box(cx + dir, -0.09, z + 0.51, 0.79, 0.08, 0.66, chalk, Material.Metal)
      }
      fixture(gardens.fixtures, out, start, 'wood', mid, -1.14, z, 3.94)
    }
    for (const side of [-1, 1]) {
      // Paired berths without a divider, and longer visitors' pontoons at
      // alternating ends. Neither an empty slip nor a skiff costs a cabin.
      if (i !== missing || side !== quiet) {
        const start = out.count
        const broad = i === slips && side === quiet
        const width = broad ? 2.16 : 0.83
        const length = broad ? 10.7 : 6.4 + r() * 2.65
        const tip = z + side * (1.08 + length)
        const dockX = broad ? cx + dir * 0.68 : cx
        const dockZ = tip - (side * length) / 2
        out.box(dockX, -1.51, dockZ, width, 0.5, length, 0xb5a088, Material.Wood)
        out.box(dockX, -1.88, dockZ, width + 0.09, 0.34, length, iron, Material.Rubber)
        out.shape(Shape.Cylinder, dockX, -1.19, tip, 0.36, 4.02, 0.36, 0x62534c, Material.Wood)
        out.shape(Shape.Cone, dockX, 0.96, tip, 0.41, 0.3, 0.41, chalk, Material.Paint)
        if (broad) {
          out.box(dockX, -0.47, dockZ, 1.26, 1.58, 1.63, chalk, Material.Metal)
          out.box(dockX, -0.6, dockZ + side * 1.61, 0.86, 1.32, 0.72, 0xb73720, Material.Metal)
        }
        fixture(
          gardens.fixtures,
          out,
          start,
          'wood',
          dockX,
          -1.05,
          dockZ,
          Math.hypot(length / 2 + 0.18, 2.16),
        )
      }
      if (i === slips || (side === quiet && i === vacant) || r() < 0.33) continue
      const size = 0.61 + r() * 0.58
      const facing = r() < 0.32 ? -side : side
      const angle = (facing < 0 ? Math.PI : 0) + (r() - 0.5) * (size > 1 ? 0.14 : 0.26)
      launch(
        out,
        gardens,
        cx + dir * (pitch / 2 + 0.48 * (r() - 0.5)),
        z + side * (1.53 + size * 5.93 + 0.72 * r()),
        angle,
        size,
        paint[Math.floor(r() * paint.length)],
        size > 0.8 && r() < 0.34,
      )
    }
  }
}

function esplanade(out: Batch, gardens: Gardens): void {
  // Break the seawall and its tide stain at both channel mouths. The
  // capstones stop with the quay; no submerged strip crosses the inlet.
  for (const [mid, length] of [
    [0, 288],
    [-250, 140],
    [250, 140],
  ]) {
    out.box(QUAY - 0.55, -4.56, mid, 1.42, 9.3, length, 0x9a9384, Material.Stone)
    out.box(QUAY - 0.33, -1.65, mid, 1.16, 0.94, length, 0x586557, Material.Stone)
    out.box(QUAY - 0.46, 0.12, mid, 1.53, 0.26, length, 0xe3cfb5)
  }
  for (let i = -42; i <= 42; i++) {
    const z = 6 * i
    if (Math.abs(z) > 144 && Math.abs(z) < 180) continue
    const fender = out.count
    out.box(QUAY + 0.26, -1.16, z, 0.31, 2.73, 0.37, iron, Material.Rubber)
    fixture(gardens.fixtures, out, fender, 'steel', QUAY + 0.26, -1.16, z, 1.4)
    if (Math.abs(z - BRIDGE_Z) < 11) continue
    const near = localToQuay(QUAY, z)
    const end = Math.abs(z) === 144 || Math.abs(z) === 180
    out.box(
      QUAY - 2.69,
      0.055,
      end ? z + Math.sign(z) * (near ? -1.5 : 1.5) : z,
      3.08,
      0.12,
      end ? 2.96 : 5.96,
      0xc8997c,
      near ? Material.Marking : Material.Stone,
    )
    if (end) continue
    const cleat = out.count
    out.box(QUAY - 0.65, 0.44, z + 1.68, 0.37, 0.42, 0.37, iron, Material.Metal)
    out.box(QUAY - 0.65, 0.66, z + 1.68, 0.41, 0.11, 0.69, iron, Material.Metal)
    fixture(gardens.fixtures, out, cleat, 'steel', QUAY - 0.65, 0.46, z + 1.68, 0.49)
    if (i % 2 === 0) gardens.palm(QUAY - 6.34, z)
    if ((i + 3) % 4 === 0) lamp(out, gardens, QUAY - 4.11, z, 1, 0)
    if (near && (i + 1) % 4 === 0) {
      const start = out.count
      out.box(85.47, 0.49, z, 0.68, 0.11, 2.18, teak, Material.Wood)
      out.box(85.17, 0.82, z, 0.09, 0.61, 2.16, teak, Material.Wood)
      for (const end of [-1, 1])
        out.box(85.41, 0.23, z + end * 0.77, 0.48, 0.45, 0.12, iron, Material.Metal)
      fixture(gardens.fixtures, out, start, 'wood', 85.47, 0.56, z, 1.31)
      gardens.hedge(83.96, z, 1.21, 4.87)
    }
  }
}

// The outer beach curls around the south end of the club, clear of the
// slips on the west wall. A low signal station marks the harbour entrance.
function southPoint(out: Batch): void {
  const q = yawQuat(0.43)
  out.shape(Shape.Cylinder, 260, -3.8, 61, 92, 5.7, 152, 0xcfb78f, Material.Sand, q)
  out.shape(Shape.Cylinder, 257, -3.4, 60, 78, 6.4, 135, 0x868166, Material.Leaf, q)
  out.shape(Shape.Cylinder, 275, -3.3, -48, 65, 5.37, 181, 0xcdba96, Material.Sand)
  out.shape(Shape.Cylinder, 273, -3.2, -51, 57, 5.85, 175, 0x687054, Material.Leaf)
  const r = rng(0x72656566)
  for (const [x, z, width, depth] of [
    [253, 86, 12, 18],
    [273, 60, 13, 17],
    [289, 16, 9, 21],
    [293, -47, 7, 36],
    [289, -105, 6, 13],
  ]) {
    // Windbreaks creep inland from the beach as low, overlapping sprays.
    // Their sheltered side carries the occasional taller, swept-back tip.
    for (let i = 0; i < 7; i++) {
      const angle = i * 2.4 + r() * 0.42
      const size = 4.1 + 3.8 * r()
      const cx = x + width * Math.cos(angle) * (0.34 + r() * 0.66)
      const cz = z + depth * Math.sin(angle) * (0.34 + r() * 0.66)
      out.shape(
        Shape.Mesh,
        cx,
        size * 0.17,
        cz,
        size * 1.72,
        size * 0.87,
        size * 1.05,
        i % 2 ? 0x414c37 : 0x596046,
        Material.Leaf,
        yawQuat(angle),
      )
      if (i % 2) continue
      out.shape(
        Shape.Mesh,
        cx - size * 0.41,
        size * 0.48,
        cz + r() * 2.4,
        size * 0.85,
        size * (0.94 + r() * 0.61),
        size * 0.93,
        0x465443,
        Material.Leaf,
        quatMul(yawQuat(angle + 1.3), axisAngle(v3(0, 0, 1), 0.32)),
      )
    }
  }
  out.box(240, -0.17, 76, 3.6, 0.45, 58, 0xc2a387, Material.Stone)
  out.shape(Shape.Cylinder, 240, -1.71, 108, 17, 4.1, 17, 0xb7a58d, Material.Stone)
  out.shape(Shape.Cylinder, 240, 4.83, 108, 5.7, 9, 5.7, chalk)
  out.shape(Shape.Cylinder, 240, 8.24, 108, 5.82, 1.81, 5.82, 0xb84129, Material.Paint)
  out.shape(Shape.Cylinder, 240, 9.5, 108, 7.22, 0.56, 7.22, enamel)
  out.shape(Shape.Cylinder, 240, 10.94, 108, 4.22, 2.41, 4.22, 0x395a64, Material.Glass)
  out.shape(Shape.Cone, 240, 12.96, 108, 5.78, 1.8, 5.78, 0xb44f38, Material.Metal)
  out.box(240, 15.27, 108, 0.15, 3.8, 0.15, iron, Material.Metal)
}

function yachtClub(out: Batch, gardens: Gardens): void {
  // The low eastern spit keeps the shipping channel and skyline visible.
  out.box(242, -5, -42, 94, 10, 192, 0xcabfac, Material.Stone)
  out.box(246, -5, -153, 70, 10, 30, 0xc6b89e, Material.Sand)
  out.box(234, -5, 65, 50, 10, 30, 0xc6b89e, Material.Sand)
  southPoint(out)
  out.box(195.1, -1.34, -42, 1.1, 3.18, 192, 0xaea391)
  out.box(245, -0.08, -42, 13, 0.2, 178, ASPHALT, Material.Road)
  out.box(233.5, -0.08, BRIDGE_Z, 23, 0.22, 15, ASPHALT, Material.Road)
  // Broadside views across the channel need a readable waterside walk and
  // slipside shade below the club. Leave the continuation of the road clear.
  out.box(199, 0.05, -42, 5.1, 0.12, 191, 0xbd9279, Material.Stone)
  for (const z of [-115, -90, -55, 3, 31]) {
    out.box(204.8, 2.96, z, 3.73, 0.31, 11.2, z < -50 ? 0x34625e : 0xbc5837, Material.Metal)
    for (const end of [-1, 1]) {
      out.box(203.32, 1.44, z + end * 5, 0.19, 2.89, 0.19, chalk)
      out.box(206.27, 1.44, z + end * 5, 0.19, 2.89, 0.19, chalk)
    }
    out.box(206, 0.5, z, 0.91, 1, 6.4, 0x856248, Material.Wood)
  }
  // Two fenced, regulation-length singles courts on the sheltered side.
  out.box(267, 0.032, -103, 28.6, 0.08, 38, 0x68856a, Material.Paint)
  for (const x of [260.3, 273.7]) {
    out.box(x, 0.091, -103, 11.7, 0.06, 29.3, 0x466976, Material.Paint)
    for (const side of [-1, 1]) {
      out.box(x + side * 4.115, 0.13, -103, 0.09, 0.02, 23.77, enamel, Material.Paint)
      for (const line of [6.4, 11.885])
        out.box(x, 0.13, -103 + side * line, 8.23, 0.02, 0.09, enamel, Material.Paint)
      out.box(x, 1.83, -103 + side * 18.82, 13.4, 3.65, 0.09, 0x35514b, Material.Metal)
    }
    out.box(x, 0.13, -103, 0.08, 0.02, 12.8, enamel, Material.Paint)
    out.box(x, 0.61, -103, 10.2, 0.98, 0.06, iron, Material.Metal)
    out.box(x, 1.11, -103, 10.25, 0.08, 0.09, enamel, Material.Paint)
  }
  for (const [x, z, width, depth] of [
    [222, -151, 16, 23],
    [266, -150, 19, 25],
    [217, -126, 25, 14],
    [266, -5, 22, 19],
    [267, 36, 28, 23],
    [225, 63, 22, 21],
  ]) {
    out.box(x, 0.053, z, width, 0.11, depth, 0x646d50, Material.Leaf)
    for (let i = 0; i < 5; i++) {
      const cx = x + Math.cos(i * 2.4) * width * 0.37,
        cz = z + Math.sin(i * 2.4) * depth * 0.37
      if (i % 2) gardens.palm(cx, cz)
      else gardens.grove(cx, cz, 2.68 + i * 0.32)
    }
  }
  out.box(267, 0.07, 13.6, 29.4, 0.1, 13.5, 0x94745e, Material.Stone)
  out.box(267, 0.14, 13.6, 25.8, 0.1, 9.09, 0xeaddc1)
  out.box(267, 0.22, 13.6, 25, 0.09, 8.4, 0x147b91, Material.Glass)
  for (let i = 0; i < 6; i++) {
    const x = 256.4 + i * 4.26
    out.box(x, 1.19, 19.2, 0.08, 2.38, 0.08, zinc, Material.Metal)
    out.shape(Shape.Cone, x, 2.6, 19.2, 2.64, 0.6, 2.64, chalk, Material.Paint)
  }
  for (let z = -125; z < 43; z += 10) {
    if (Math.abs(z - BRIDGE_Z) < 11) continue
    gardens.palm(202, z)
    gardens.palm(235, z + 1.3 + 2.2 * Math.sin(z))
    if (z < -91 || z > 19 || Math.cos(z) > 0) {
      gardens.grove(285 + Math.cos(z), z + 3, 2.62 + 0.68 * Math.sin(z))
      if (z < -91 || z > 19) gardens.grove(284, z + 6.2, 1.85)
    }
    out.box(245, 0.065, z, 0.18, 0.035, 4.42, chalk, Material.Paint)
  }
  for (const [x, z, w, d, h] of [
    [219, -83, 21, 58, 10.2],
    [266, -49, 22, 43, 6.8],
    [221, 22, 19, 31, 6.8],
  ]) {
    const clubhouse = h > 7
    const retreat = clubhouse ? 6 : 0
    const length = clubhouse ? d - 15 : d
    const cx = x + retreat / 2
    const cz = z - (d - length) / 2
    out.box(x, 1.7, z, w, 3.4, d, 0xddd2be, Material.Facade)
    out.box(x, 3.4, z, w + 2.4, 0.42, d + 1.6, chalk)
    out.box(cx, (h + 3.4) / 2, cz, w - retreat, h - 3.4, length, 0xddd2be, Material.Facade)
    for (let y = 6.8; y <= h + 0.1; y += 3.4)
      out.box(cx, y, cz, w - retreat + 2.4, 0.42, length + 1.6, chalk)
    if (clubhouse) {
      // The members' room ends in a glazed bow above a shaded verandah.
      const bow = cz + length / 2
      out.shape(Shape.Cylinder, cx, 6.8, bow, 15, 6.8, 15, 0x3e696a, Material.Facade)
      for (const y of [6.8, 10.2]) out.shape(Shape.Cylinder, cx, y, bow, 17.3, 0.46, 17.3, chalk)
      out.box(x - 8, 3.67, z, 4.6, 0.2, d - 1, teak, Material.Wood)
      out.box(x - 10.52, 4.09, z, 0.93, 1.15, d - 1, 0x4c6636, Material.Leaf)
      for (let t = -20; t < 21; t += 8.3) {
        out.box(x - 8.2, 4.93, z + t, 0.15, 2.54, 0.15, iron, Material.Metal)
        out.shape(Shape.Cone, x - 8.2, 6.36, z + t, 4.33, 0.98, 4.33, 0xe7d0a6, Material.Paint)
      }
    }
    out.box(
      cx,
      h + 0.25,
      cz,
      w - retreat - 0.76,
      0.25,
      length - 0.74,
      x === 266 ? 0xb0573a : 0xb39375,
      Material.Roof,
    )
    for (const side of [-1, 1]) {
      out.box(cx + (side * (w - retreat)) / 2, h + 0.44, cz, 0.25, 0.61, length + 0.48, chalk)
      if (!clubhouse || side < 0)
        out.box(cx, h + 0.44, cz + (side * length) / 2, w - retreat, 0.61, 0.25, chalk)
      out.box(
        x + side * (w / 2 + 0.97),
        2.88,
        z,
        2.34,
        0.26,
        d - 4,
        x === 219 ? 0xa94d35 : 0x2e5659,
        Material.Metal,
      )
    }
    for (let t = -d / 2 + 3; t < d / 2 - 2; t += 4.35) {
      out.box(x - w / 2 - 1.86, 1.43, z + t, 0.24, 2.86, 0.24, chalk)
      out.box(x + w / 2 + 1.86, 1.43, z + t, 0.24, 2.86, 0.24, chalk)
    }
    const side = x === 266 ? -1 : 1
    out.box(cx + side * 2.8, h + 1.8, cz - length * 0.2, 7.4, 3, 10, 0xf1e7d3)
    const units = clubhouse ? 4 : x === 266 ? 2 : 1
    const ductX = cx - side * 2.36
    const ductZ = cz - length * 0.2
    const reach = Math.max(ductZ + 0.01, cz + 2 * (units - 1))
    out.box(
      ductX,
      h + 0.76,
      (ductZ + reach) / 2,
      0.62,
      0.59,
      reach - ductZ + 0.6,
      zinc,
      Material.Metal,
    )
    out.box(cx, h + 0.76, ductZ, 5.18, 0.59, 0.64, zinc, Material.Metal)
    for (let i = 0; i < units; i++) {
      const vent = cz + 4 * (i - (units - 1) / 2)
      out.box(cx - side * 2.84, h + 0.76, vent, 0.97, 0.59, 0.61, zinc, Material.Metal)
      out.box(cx - side * 4, h + 1.05, vent, 2, 1.6, 3.6, 0xf6efe0, Material.Metal)
      out.shape(Shape.Cylinder, cx - side * 4, h + 1.92, vent, 1.4, 0.17, 1.4, iron, Material.Metal)
    }
  }
}

export function buildHarbor(roads: Road[], gardens: Gardens, seed: number): Batch {
  const out = new Batch(3400, gardens.plants.mesh)
  const r = rng(seed, 0x6d617374)
  esplanade(out, gardens)
  yachtClub(out, gardens)
  mouthBridge(out, roads, gardens)
  for (const [z, slips] of [
    [-241, 3],
    [-201, 5],
    [-128, 4],
    [-74, 5],
    [6, 3],
    [48, 6],
    [102, 4],
    [207, 5],
  ])
    pontoon(out, gardens, r, QUAY, z, 1, slips)
  for (const [z, slips] of [
    [-108, 5],
    [-66, 3],
    [9, 4],
  ])
    pontoon(out, gardens, r, 195, z, -1, slips)
  for (const [x, z, heading] of [
    [151, -147, -0.34],
    [143, 75, 0.58],
    [139, 125, 2.68],
    [154, 201, -0.83],
  ]) {
    launch(
      out,
      gardens,
      x,
      z,
      heading,
      1.25 + r() * 0.39,
      r() < 0.5 ? enamel : 0x31546a,
      r() < 0.48,
    )
  }
  return out
}
