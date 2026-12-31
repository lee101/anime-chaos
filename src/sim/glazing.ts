import { axisAngle, cross, hash32, normalize, quat, quatMul, set, sub, v3, yawQuat, type V3 } from '../core/math'
import { IndexedMesh, Material, Shape, UNPOWERED_GLASS, type Batch } from '../core/scene'
import { STOREY } from '../core/world'
import type { Face } from './hotel-detail'

const turn = quat(), tilt = quat(), flip = quat(1, 0, 0, 0), invert = quat(0, 0, 1, 0)
const a = v3(), b = v3()

// A free light represents the whole bay's fallout, not a solid block of
// glass filling the contact envelope. 160 kg over a 6 x 1.8 m ribbon at
// 2500 kg/m³ is about 6 mm of float. Keep this gauge inside the 80 mm
// shoe. Adjacent splinters hinge along the same radial cut in the film.
function brokenLight(): IndexedMesh {
  const rim = [
    v3(-0.5, -0.5, 0), v3(0.19, -0.5, 0), v3(0.5, -0.28, 0.28),
    v3(0.24, -0.14, 0.08), v3(0.39, 0.16, -0.31), v3(0.092, 0.102, -0.18),
    v3(0.168, 0.426, 0.39), v3(-0.22, 0.339, -0.24),
    v3(-0.5, 0.5, -0.18), v3(-0.5, -0.012, 0.37),
  ]
  // The long radial crack forks before it reaches the re-entrant
  // notch. The smaller fan retains its own fold, not a second body.
  const root = v3(-0.108, -0.174, 0.026), fork = v3(0.097, -0.148, 0.12)
  const mesh = new IndexedMesh(10 * rim.length + 12, 12 * rim.length + 12)
  const half = 0.003 / 0.08
  function corner(p: V3, n: V3, dz: number, u: number, v: number): number {
    return mesh.vertex(p.x, p.y, p.z + dz, n.x, n.y, n.z, u, v)
  }
  function flake(origin: V3, p: V3, q: V3): void {
    const n = normalize(cross(sub(p, origin), sub(q, origin)))
    // Barycentrics on the two broad faces measure distance to a real
    // cut. A negative first coordinate identifies the exposed section.
    for (const side of [1, -1]) {
      const normal = v3(side * n.x, side * n.y, side * n.z)
      const i = corner(origin, normal, side * half, 0, 0)
      corner(p, normal, side * half, 1, 0)
      corner(q, normal, side * half, 0, 1)
      mesh.triangle(i, i + (side > 0 ? 1 : 2), i + (side > 0 ? 2 : 1))
    }
  }
  flake(root, rim[2], fork)
  flake(root, fork, rim[5])
  for (let k = 0; k < rim.length; k++) {
    const p = rim[k], q = rim[(k + 1) % rim.length]
    flake(k >= 2 && k < 5 ? fork : root, p, q)
    // The spoke is a closed seam; only the perimeter exposes a wall.
    const edge = normalize(v3(q.y - p.y, p.x - q.x, 0))
    const i = corner(p, edge, -half, -1, 0)
    corner(q, edge, -half, -1, 0)
    corner(q, edge, half, -1, 1)
    corner(p, edge, half, -1, 1)
    mesh.quad(i, i + 1, i + 2, i + 3)
  }
  return mesh
}

export const looseLight = brokenLight()

// Work on the fabricated light AFTER any return cut. The head might be
// recessed, a narrow stair slot or a clerestory. Never crack the balcony
// rail on the storey above, or put glass into an open drive aisle.
export function splitLight(
  out: Batch,
  first: number,
  f: Face,
  floorY: number,
  crazing: number,
  seed: number,
): void {
  const { data, words, stride } = out
  const axis = f.nx ? 2 : 0
  const end = crazing & (f.bit << 4) ? 1 : -1
  const rise = crazing & (f.bit << 8) ? 1 : -1
  let i = -1
  for (let j = first * stride; j < out.count * stride; j += stride) {
    if (words[j + 7] >>> 24 !== Material.Glass || data[j + 1] >= floorY + STOREY) continue
    // A door may have a separate sidelight at either jamb.
    if (i < 0 || (data[j + axis] - data[i + axis]) * end > 0) i = j
  }
  if (i < 0) return
  const width = data[i + 4 + axis], height = data[i + 5], depth = data[i + 6 - axis]
  const tint = words[i + 7] & 0xffffff
  const grain = hash32(seed ^ f.bit)
  // Match the original 1.5 m glazing modules. Cut the terminal module
  // out of the ribbon, then partition its loaded end into two prisms.
  const lights = Math.max(1, Math.round(width / 1.5))
  const span = width / lights
  const cut = Math.min(lights === 1 ? height / 2 : height, (1 + (grain & 31) * 0.005) * Math.min(1, 1.8 / span))
  const x = data[i] + (f.nz ? end * (width - span) / 2 : 0)
  const z = data[i + 2] + (f.nx ? end * (width - span) / 2 : 0)
  const head = data[i + 1] + rise * height / 2
  const y = head - rise * cut / 2
  if (lights === 1) {
    data[i + 1] -= rise * cut / 2
    data[i + 5] = height - cut
  } else {
    data[i + axis] -= end * span / 2
    data[i + 4 + axis] = width - span
    if (height > cut)
      out.box(x, data[i + 1] - rise * cut / 2, z, f.nx ? depth : span, height - cut,
        f.nx ? span : depth, tint, Material.Glass, data[i + 3])
  }

  // Wedge's right angle is at local -Y,-Z. Opposite halves share
  // the same diagonal. One stays bedded, the other rolls on the gasket
  // at the compressed head or sill, exposing its fresh laminate edge.
  yawQuat(f.nx ? (end > 0 ? Math.PI : 0) : end * Math.PI / 2, turn)
  if (rise > 0) quatMul(turn, invert, turn)
  out.shape(Shape.Wedge, x, y, z, depth, cut, span, tint, Material.Glass,
    quatMul(turn, flip, tilt), UNPOWERED_GLASS)
  const angle = 0.082 + ((grain >>> 5) & 31) * 0.002
  const lift = cut * Math.sin(angle), run = cut * Math.cos(angle)
  axisAngle(set(a, f.nz, 0, -f.nx), -rise * angle, tilt)
  out.shape(Shape.Wedge, x + f.nx * lift / 2, head - rise * run / 2, z + f.nz * lift / 2,
    depth, cut, span, 0x94c1c2, Material.Glass, quatMul(tilt, turn, turn), UNPOWERED_GLASS)
  const dx = f.nz ? end * span / 2 : 0, dz = f.nx ? end * span / 2 : 0
  const lip = depth / 2
  set(a, x - dx + f.nx * lip, head, z - dz + f.nz * lip)
  set(b, x + dx + f.nx * (lip + lift), head - rise * run, z + dz + f.nz * (lip + lift))
  out.beamBetween(a, b, 0.033, 0xcde2db, Material.Glass, Shape.Box, UNPOWERED_GLASS)

  // Two arrested forks on the bedded triangle. The fracture faces scatter
  // skylight; they don't transmit the room light or cross a mullion. Work
  // in the surviving pane's own chart so a narrow stair slot clips them too.
  const reach = Math.min(height / cut, 1.55)
  const cheek = lip + 0.004
  for (let i = 0; i < 2; i++) {
    const u = 0.27 + i * 0.37 + ((grain >>> (10 + 4 * i)) & 15) * 0.008
    const toe = i ? 0.32 : 0
    const length = i ? reach : 0.69
    set(a, x + dx * (2 * u - 1) + f.nx * cheek, head - rise * cut * u, z + dz * (2 * u - 1) + f.nz * cheek)
    set(b, x + dx * (2 * toe - 1) + f.nx * cheek, head - rise * cut * length,
      z + dz * (2 * toe - 1) + f.nz * cheek)
    out.beamBetween(a, b, i ? 0.021 : 0.016, 0xb2d4d5, Material.Paint)
  }
}
