import { rng, TAU, type V3 } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'

// Keep the round post and rectangular limb records for impact tests and
// timber yield. The renderer substitutes one shared lathe for both. Only
// the wood boxes move out of the box draw; the stone troughs stay there.
export class Planting extends Batch {
  forks = 0

  fork(a: V3, b: V3, diameter: number): void {
    this.beamBetween(a, b, diameter, 0x685747, Material.Wood, Shape.Box)
    this.forks++
  }
}

// These are the only custom meshes that need holes in the sun depth pass.
export class SprayMesh extends IndexedMesh {
  blade(a: number, b: number, c: number): void {
    this.triangle(a, b, c)
    this.triangle(c, b, a)
  }

  // The fixture ray test needs the original open boughs, even in high
  // winds. The second XYZ supplied by the nursery is the gravity-loaded
  // pose. Fit both to the same clearance before adding any woody leader.
  settle(width: number, height: number, depth: number): void {
    const { data: d, stride, indices } = this
    const end = this.count * stride
    if (d[7] >= 0.5) dressPalm(this)
    for (let axis = 0; axis < 3; axis++) {
      const limit = axis === 0 ? width : axis === 1 ? height : depth
      let extent = 0
      for (let i = axis; i < end; i += stride) extent = Math.max(extent, Math.abs(d[i]))
      const scale = limit / extent
      for (let i = axis; i < end; i += stride) {
        d[i] *= scale
        d[i + 3] = Math.max(-limit, Math.min(limit, d[i + 3] * scale))
      }
    }

    // Give both wings equal weight along a folded rib: the longer face
    // must not pull the normal through its neighbour. Skip reversed copies.
    const normals = new Float32Array(this.count * 3)
    for (let j = 0; j < this.indexCount; j += 6) {
      const a = indices[j] * stride + 3
      const b = indices[j + 1] * stride + 3
      const c = indices[j + 2] * stride + 3
      const ux = d[b] - d[a], uy = d[b + 1] - d[a + 1], uz = d[b + 2] - d[a + 2]
      const vx = d[c] - d[a], vy = d[c + 1] - d[a + 1], vz = d[c + 2] - d[a + 2]
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
      const weight = 1 / Math.hypot(nx, ny, nz)
      for (let k = j; k < j + 3; k++) {
        const n = indices[k] * 3
        normals[n] += nx * weight
        normals[n + 1] += ny * weight
        normals[n + 2] += nz * weight
      }
    }
    // Integer part: bend relative to the fixture, rounded toward rest.
    // Fraction: unit normal / 4. geoProject unpacks before gust bending.
    for (let i = 0, n = 0; i < end; i += stride, n += 3) {
      const scale = 0.25 / Math.hypot(normals[n], normals[n + 1], normals[n + 2])
      for (let k = 0; k < 3; k++) {
        const bend = Math.trunc((d[i + 3 + k] - d[i + k]) * 32768)
        d[i + 3 + k] = bend + normals[n + k] * scale
      }
    }
  }
}

// The palm strips run from the newest spear to the spent skirt, with a
// margin, rib and opposite margin at each station. Shape only the loaded
// coordinates before fitting and computing normals. The unfolded fixture
// used for rays, bounds and storm loads keeps its original triangles.
function dressPalm(mesh: SprayMesh): void {
  const { data: d, stride } = mesh
  const random = rng(0x626f6f74)
  let rank = -1
  for (let i = 0; i < mesh.count * stride; i += 3 * stride) {
    const rib = i + stride
    const t = ((d[rib + 6] - plantChart) * 512 - 6) / 497
    if (t === 0) rank++
    const age = Math.max(0, Math.min(1, (rank - 1) / 14))
    const x = d[rib + 3], y = d[rib + 4], z = d[rib + 5]

    // A spiral of clasping leaf bases down the shaft, not a single hub.
    // Keep the arch of the emerging leaves. Draw the older ends back
    // under the arch; the lowest three already hang nearly vertically.
    const seat = 0.113 * age * age * (1 - t) ** 2
    const fall = 0.31 * age * (1 - age) * t * t
    const hook = 1 - 0.14 * age * t ** 3
    for (let j = i; j <= rib + stride; j += stride) {
      // Carry the bearing number in whole U tiles for geoFrond. Leave
      // the filtered atlas and its original length coordinate intact.
      d[j + 6] += rank + 2
      if (j === rib) continue

      // The combs fold in unequal groups. Wind tears the outer pinnae
      // first, leaving a short fringe along a continuous midrib.
      const ragged = age * random() ** 5
      const width = (rank < 2 ? 0.71 : 1.07) * (1 - 0.61 * ragged)
      const trail = (0.12 - 0.24 * random()) * t * (1 - t)
      d[j + 3] = x * (hook + trail) + (d[j + 3] - x) * width
      d[j + 4] = y - seat - fall + (d[j + 4] - y) * width * (0.81 + 0.47 * random())
      d[j + 5] = z * (hook + trail) + (d[j + 5] - z) * width
      // Wrap the wide basal fold in the solid, fibrous part of the
      // chart. Its margins open into the feather at the next station.
      // Keep the widest margin inside its own strip even at full
      // extension: geoFrond uses the strip centre for a snapped blade.
      d[j + 7] = d[rib + 7] + (d[j + 7] - d[rib + 7]) * (t === 0 ? 0.28 : 0.98)
    }
    d[rib + 3] = x * hook
    d[rib + 4] = y - seat - fall
    d[rib + 5] = z * hook
  }
}

// Both faces share the same fold, grain and cuts. U >= 8 identifies only
// planted sprays; rubble and the primitive Leaf surfaces have ordinary UVs.
export const plantChart = 8

// One shared mesh for planted street fixtures and the tubs on moving roofs.
export const leaves = foliage()

function foliage(): IndexedMesh {
  const mesh = new SprayMesh(76, 126 * 3)
  const r = rng(0x6c656166)
  // Keep the loaded crown independent of the fixture's ray sequence.
  const growth = rng(108)
  for (let i = 0; i < 10; i++) {
    const a = 2.4 * i + 0.41 * r()
    const c = Math.cos(a), s = Math.sin(a)
    const up = 0.94 - (1.8 * i) / 9
    const out = Math.sqrt(1 - up * up)
    const bank = 2.78 * (r() - 0.5)
    const roll = Math.sin(bank), side = Math.cos(bank)
    const mid = i % 2 ? 0.25 : 0.75
    const across = r() < 0.5 ? -0.245 : 0.245
    const length = 0.393 + 0.081 * r()
    const width = 0.249 + 0.061 * r()
    const twist = 0.62 * (r() - 0.5)

    // Each painted spray has a bare petiole, a fork and two ranks of
    // laterals. Let the stem turn at that fork. A long lateral pushes
    // past its opposite number, leaving shorter shoots in its shade.
    const age = (1 - up) * 0.5
    // Let the lateral arms climb over one another, leaving the steep
    // leaders near their original bearings.
    const pitch = 0.9 * up - 0.09 * age + 0.24 * (growth() - 0.5) +
      0.12 * Math.sin(TAU * age) + 0.37 * roll * out * out
    const spread = Math.sqrt(1 - pitch * pitch)
    const bearing = a + 1.36 * (growth() - 0.5)
    const dx = Math.cos(bearing), dz = Math.sin(bearing)
    const leader = 0.431 + 0.089 * growth()
    const bow = 0.103 + 0.09 * growth()
    const rake = 0.28 * (growth() - 0.5)
    const shoulder = 0.018 * (1 + age)
    function sprig(t: number, wing: number, lift: number, node = t, seam = 0): number {
      // Unloaded spread is also the ray mesh. No pose, angle or change of
      // lens should alter its triangles, surveyed extents or wind load.
      const along = t * length
      const breadth = width * wing * (0.86 + 0.2 * r())
      const curl = lift + breadth * twist * (2 * t - 1)
      const bend = curl * side + breadth * roll
      const radius = along * out - bend * up
      const offset = breadth * side - curl * roll

      // Bank each pair around the curved rib. The two sides differ in
      // both reach and depth but share one edge all the way to the tip.
      const station = wing ? 0.22 + t * 0.78 + wing * rake : node
      const fan = breadth * (0.39 + wing * rake + 0.19 * t)
      const trail = Math.abs(fan) * (0.48 + 0.16 * age + 0.18 * wing * roll)
      const arch = 4 * station * (1 - station) * bow - trail + fan * twist * (3 * t - 1)
      const banked = arch * side + fan * roll
      const span = 1.21 * fan * side - arch * roll + 0.36 * twist * station * station
      const reach = leader * station
      const raked = reach * spread - banked * pitch
      // Turn the margins away from the fork in opposite directions.
      // The long outer tips carry more of the twist than the inner pair.
      const fold = wing * roll * (0.16 * t - 0.064)
      const y = reach * pitch + banked * spread +
        shoulder * (wing ? -0.43 * t : 4 * station * (1 - station)) + fold

      const u = wing ? wing * across : seam / 512
      return mesh.vertex(
        radius * c - offset * s, along * up + bend * out, radius * s + offset * c,
        raked * dx - span * dz, y, raked * dz + span * dx,
        plantChart + mid + u, (1 + t * 252) / 512,
      )
    }
    // Both atlas stems lean left before the first split. Run the seam
    // through that painted wood, starting at texel 127 of each tile.
    // Keep V at the socket unchanged: its wind arm must be zero.
    const bud = 0.42 + 0.22 * growth()
    const fork = sprig(0.51, 0, 0.089, bud, i % 2 ? -10 : -6)
    sprig(0, 0, 0, 0, -1)
    sprig(0.23, -1, -0.048)
    sprig(0.74, -1, -0.035)
    sprig(1, 0, -0.076)
    sprig(0.74, 1, -0.044)
    sprig(0.23, 1, -0.028)
    for (let j = 0; j < 6; j++) mesh.blade(fork, fork + 1 + j, fork + 1 + ((j + 1) % 6))
  }
  mesh.settle(0.48598796, 0.42, 0.42941871)
  // The fine leader joins unsupported sprays to bearing wood. Only its
  // ring directions are shared; the sockets belong to the instance.
  for (let end = 0; end <= 1; end++) {
    for (let j = 0; j < 3; j++) {
      const theta = (j * TAU) / 3
      mesh.vertex(0, 0, 0, Math.cos(theta), 0, -Math.sin(theta), 9.5, end)
    }
  }
  for (let j = 0; j < 3; j++) {
    const k = mesh.count - 6
    const next = (j + 1) % 3
    mesh.quad(k + j, k + next, k + 3 + next, k + 3 + j)
  }
  return mesh
}

// Shared stations: root flare, shaft, branch collar, leader and growing
// tip. Store the three radius profiles in the normal channel; derive the
// radial normal in the shader. U + 10 marks the bark chart; V bends the
// shaft in units of its diameter, returning to zero at each socket.
export function stemMesh(): IndexedMesh {
  const sections = [
    // elevation, trunk, fork, palm, sweep
    [0, 0.5, 0.49, 0.49, 0],
    [0.102, 0.36, 0.427, 0.457, 0.086],
    // Counterbend into the swollen fork, then shed girth as the leader
    // turns back to its surveyed tip. Keep both bearing ends centred.
    [0.394, 0.281, 0.291, 0.389, -0.209],
    [0.558, 0.404, 0.23, 0.428, 0.082],
    [0.764, 0.17, 0.13, 0.391, 0.327],
    [1, 0.101, 0.056, 0.376, 0],
  ]
  const sides = 7
  const row = sides + 1
  const mesh = new IndexedMesh(row * sections.length + 2, 6 * sides * sections.length)
  for (const [t, trunk, fork, palm, sweep] of sections) {
    for (let j = 0; j <= sides; j++) {
      const a = TAU * (j % sides) / sides
      const theta = a + 0.26 * Math.sin(5 * t)
      const lobe = 0.955 + 0.045 * Math.cos(3 * a + t * 2.3)
      const i = mesh.vertex(
        Math.cos(theta) * lobe, t - 0.5, -Math.sin(theta) * lobe,
        trunk, fork, palm, 10 + j / sides, sweep,
      )
      if (t > 0 && j) mesh.quad(i - row - 1, i - row, i, i - 1)
    }
  }
  const top = mesh.count - row
  const base = mesh.vertex(0, -0.5, 0, 0, 0, 0, 10.5, 0)
  const tip = mesh.vertex(0, 0.5, 0, 0, 0, 0, 10.5, 0)
  for (let j = 0; j < sides; j++) {
    mesh.triangle(base, j + 1, j)
    mesh.triangle(tip, top + j, top + j + 1)
  }
  return mesh
}
