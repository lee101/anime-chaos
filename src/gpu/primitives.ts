import { TAU } from '../core/math'
import { IndexedMesh, Shape } from '../core/scene'

type Point = [number, number, number]

// Corners run counterclockwise from the lower left, looking at the outside.
// Split hard edges, including the UV seam between adjacent sheets of glass.
function face(mesh: IndexedMesh, a: Point, b: Point, c: Point, d?: Point): void {
  const ux = b[0] - a[0],
    uy = b[1] - a[1],
    uz = b[2] - a[2]
  const vx = c[0] - a[0],
    vy = c[1] - a[1],
    vz = c[2] - a[2]
  const x = uy * vz - uz * vy,
    y = uz * vx - ux * vz,
    z = ux * vy - uy * vx
  const inv = 1 / Math.hypot(x, y, z)
  const n: Point = [x * inv, y * inv, z * inv]
  const i = mesh.vertex(...a, ...n, 0, 0)
  mesh.vertex(...b, ...n, 1, 0)
  mesh.vertex(...c, ...n, d ? 1 : 0.5, 1)
  if (d) {
    mesh.vertex(...d, ...n, 0, 1)
    mesh.quad(i, i + 1, i + 2, i + 3)
  } else mesh.triangle(i, i + 1, i + 2)
}

function block(wedge: boolean): IndexedMesh {
  const mesh = new IndexedMesh(24, 36)
  const a: Point = [-0.5, -0.5, 0.5],
    b: Point = [0.5, -0.5, 0.5]
  const c: Point = [0.5, -0.5, -0.5],
    d: Point = [-0.5, -0.5, -0.5]
  const e: Point = [-0.5, 0.5, 0.5],
    f: Point = [0.5, 0.5, 0.5]
  const g: Point = [0.5, 0.5, -0.5],
    h: Point = [-0.5, 0.5, -0.5]
  face(mesh, c, d, h, g)
  face(mesh, d, c, b, a)
  if (wedge) {
    face(mesh, a, b, g, h)
    face(mesh, b, c, g)
    face(mesh, d, a, h)
  } else {
    face(mesh, a, b, f, e)
    face(mesh, b, c, g, f)
    face(mesh, d, a, e, h)
    face(mesh, e, f, g, h)
  }
  return mesh
}

function sheet(): IndexedMesh {
  const mesh = new IndexedMesh(6, 6)
  const left: Point = [-0.5, 0, -0.5],
    right: Point = [0.5, 0, -0.5],
    tip: Point = [0, 0, 0.5]
  face(mesh, right, left, tip)
  face(mesh, left, right, tip)
  return mesh
}

// Revolve a profile about +Y. The longitude tangent at +X points toward -Z;
// tangent cross meridian therefore points out. Cap rims have axial normals.
function lathe(shape: Shape): IndexedMesh {
  const sphere = shape === Shape.Ellipsoid,
    cone = shape === Shape.Cone
  const sides = 16,
    rows = sphere ? 8 : 1
  const mesh = new IndexedMesh(
    (sides + 1) * (rows + 1) + (sphere ? 0 : 2 * sides),
    6 * sides * rows,
  )
  for (let row = 0; row <= rows; row++) {
    const v = row / rows,
      phi = (v - 0.5) * Math.PI
    const pole = sphere && (row === 0 || row === rows)
    const radius = sphere ? (pole ? 0 : Math.cos(phi)) : cone ? 1 - v : 1
    const y = sphere ? 0.5 * Math.sin(phi) : v - 0.5
    const ny = sphere ? Math.sin(phi) : cone ? 1 / Math.sqrt(5) : 0
    const radialNormal = sphere ? radius : cone ? 2 / Math.sqrt(5) : 1
    for (let j = 0; j <= sides; j++) {
      const u = j / sides,
        theta = j === sides ? 0 : u * TAU
      const x = Math.cos(theta),
        z = -Math.sin(theta)
      const i = mesh.vertex(
        x * radius * 0.5,
        y,
        z * radius * 0.5,
        x * radialNormal,
        ny,
        z * radialNormal,
        u,
        v,
      )
      if (!row || !j) continue
      const a = i - sides - 2
      if (!sphere || row !== 1) mesh.triangle(a, a + 1, i)
      if (radius !== 0) mesh.triangle(a, i, i - 1)
    }
  }
  if (!sphere) {
    for (let sign = -1; sign <= (cone ? -1 : 1); sign += 2) {
      const start = mesh.count
      for (let j = 0; j < sides; j++) {
        const theta = (j * TAU) / sides
        const x = 0.5 * Math.cos(theta),
          z = -0.5 * Math.sin(theta) * sign
        const i = mesh.vertex(x, 0.5 * sign, z, 0, sign, 0, 0.5 + x, 0.5 - z * sign)
        if (j >= 2) mesh.triangle(start, i - 1, i)
      }
    }
  }
  return mesh
}

// Two straight formwork edges survive at the +Z/-X corner. The oblique
// shear on the opposite side splits around an aggregate pocket; offset
// outlines expose triangular spalls instead of a uniform extruded rim.
function slab(): IndexedMesh {
  const upper: Point[] = [
    [-0.5, 0.5, 0.5],
    [0.12, 0.5, 0.5],
    [0.15, 0.5, 0.36],
    [0.3, 0.5, 0.415],
    [0.5, 0.5, 0.31],
    [0.23, 0.5, -0.095],
    [0.075, 0.5, -0.08],
    [0.115, 0.5, -0.25],
    [-0.116, 0.5, -0.5],
    [-0.457, 0.5, -0.41],
    [-0.5, 0.5, -0.25],
  ]
  const lower: Point[] = [
    [-0.5, -0.5, 0.5],
    [0.14, -0.5, 0.5],
    [0.23, -0.5, 0.455],
    [0.3, -0.5, 0.47],
    [0.46, -0.5, 0.25],
    [0.275, -0.5, -0.068],
    [0.18, -0.5, -0.1],
    [0.14, -0.5, -0.2],
    [-0.092, -0.5, -0.475],
    [-0.5, -0.5, -0.47],
    [-0.5, -0.5, -0.125],
  ]
  const n = upper.length
  const mesh = new IndexedMesh(2 + 8 * n, 12 * n)
  // Both contours are star-shaped about this point. Share the planar UVs
  // across each cap, but split the broken edges for hard facet normals.
  const top = mesh.vertex(-0.1, 0.5, 0, 0, 1, 0, 0.4, 0.5)
  for (const [x, y, z] of upper) mesh.vertex(x, y, z, 0, 1, 0, x + 0.5, 0.5 - z)
  const bottom = mesh.vertex(-0.1, -0.5, 0, 0, -1, 0, 0.4, 0.5)
  for (const [x, y, z] of lower) mesh.vertex(x, y, z, 0, -1, 0, x + 0.5, 0.5 + z)
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    mesh.triangle(top, top + 1 + i, top + 1 + j)
    mesh.triangle(bottom, bottom + 1 + j, bottom + 1 + i)
    face(mesh, lower[i], lower[j], upper[j])
    face(mesh, lower[i], upper[j], upper[i])
  }
  return mesh
}

// Stone has a separate belt of fracture planes between its chipped poles.
function rock(): IndexedMesh {
  const mesh = new IndexedMesh(126, 126)
  const rim: Point[] = [
    [-0.31, 0.06, 0.5],
    [0.19, -0.18, 0.48],
    [0.5, 0.21, 0.32],
    [0.45, -0.07, -0.36],
    [0.1, 0.16, -0.5],
    [-0.41, -0.11, -0.42],
    [-0.5, 0.24, 0.13],
  ]
  const top: Point = [0.09, 0.5, -0.13],
    bottom: Point = [-0.15, -0.5, 0.03]
  const upper: Point[] = [],
    lower: Point[] = []
  for (const [x, y, z] of rim) {
    const a = 0.63 + y
    const b = 0.57 - y
    upper.push([a * x + 0.0085, 0.36 + y * 0.35, a * z - 0.01])
    lower.push([b * x - 0.035, -0.32 + y * 0.6, b * z + 0.018])
  }
  for (let i = 0; i < rim.length; i++) {
    const j = (i + 1) % rim.length
    face(mesh, top, upper[i], upper[j])
    face(mesh, bottom, lower[j], lower[i])
    face(mesh, lower[i], lower[j], rim[i])
    face(mesh, rim[i], lower[j], rim[j])
    face(mesh, rim[i], rim[j], upper[j])
    face(mesh, rim[i], upper[j], upper[i])
  }
  return mesh
}

// The high nibble of a Batch record is the draw bucket, except for custom
// meshes, which get one additional bucket per IndexedMesh identity.
export function primitives(): IndexedMesh[] {
  const meshes: IndexedMesh[] = []
  meshes[Shape.Box] = block(false)
  meshes[Shape.Cylinder] = lathe(Shape.Cylinder)
  meshes[Shape.Cone] = lathe(Shape.Cone)
  meshes[Shape.Ellipsoid] = lathe(Shape.Ellipsoid)
  meshes[Shape.Rock] = rock()
  meshes[Shape.Slab] = slab()
  meshes[Shape.Wedge] = block(true)
  meshes[Shape.Triangle] = sheet()
  return meshes
}
