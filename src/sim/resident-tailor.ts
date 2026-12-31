import { TAU } from '../core/math'
import { IndexedMesh } from '../core/scene'

// A single pattern for the street batch. Cut from the narrow cuff towards
// the shoulder (or ankle to knee), with a folded return, a fuller upper
// third and a rounded cap to bridge a bent joint. Heights and diameters
// are fractions of the fitted garment; -Z is the front of the shirt.
function pattern(): IndexedMesh {
  const rows = [
    [0, 0.748], [0.067, 0.794], [0.127, 0.683], [0.222, 0.811],
    [0.455, 0.846], [0.781, 1], [0.932, 0.728],
  ]
  // Trade one ring for a ninth meridian. A ridge down the sternum
  // leaves two different light planes instead of a flat rectangular bib.
  const sides = 9
  const mesh = new IndexedMesh(rows.length * sides + 2, 6 * rows.length * sides)
  const bottom = mesh.vertex(0, -0.5, 0, 0, -1, 0)
  const top = mesh.vertex(0, 0.5, 0, 0, 1, 0)
  for (let j = 0; j < rows.length; j++) {
    const [height, width] = rows[j]
    const [lo, lower] = j ? rows[j - 1] : [-0.02, 0.42]
    const [hi, upper] = rows[j + 1] ?? [1, 0]
    // A centred difference erases the reverse fold where the two slopes
    // cancel. Follow the inward slope at the lip and outward at the return.
    const slope = j > 0 && j < 4 ? (width - upper) / (2 * (hi - height))
      : (lower - upper) / (2 * (hi - lo))
    const base = mesh.count
    for (let i = 0; i < sides; i++) {
      const a = TAU * i / sides
      const x = -Math.sin(a), z = -Math.cos(a)
      // Fan the returns out from one side seam, then release the cloth
      // over the shoulder. No shelf across the top of the deltoid.
      const pull = j === 1 ? 0.028 : j === 2 ? 0.062 : j === 3 ? 0.108 : j === 4 ? 0.073 : 0
      const crease = pull * (x * (0.76 - 0.38 * z) + 0.22 * z)
      const radius = width * (0.51 + (j === 2 ? 0.055 : j === 3 ? -0.046 : 0) * x * z)
      const nx = x * (1 + 0.29 * x * x) - 1.4 * slope * pull * (0.76 - 0.38 * z)
      const nz = z * (1 + 0.29 * z * z) - 1.4 * slope * pull * (0.22 - 0.38 * x)
      const ny = 1.14 * slope
      const normal = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz)
      mesh.vertex(x * radius * (1 + 0.092 * z * z), height + crease - 0.5,
        z * radius * (1 + 0.092 * x * x), normal * nx, normal * ny, normal * nz, i / sides, height)
      const k = base + i, next = base + (i + 1) % sides
      if (j) mesh.quad(k - sides, next - sides, next, k)
      else mesh.triangle(bottom, next, k)
      if (j === rows.length - 1) mesh.triangle(k, next, top)
    }
  }
  return mesh
}

export const tailoring = pattern()
