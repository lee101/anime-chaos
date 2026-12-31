import { add, axisAngle, distanceSq, normalizeQuat, quat, quatMul, rotate, set, v3 } from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, contactFinish, IndexedMesh, INSTANCE_WORDS, MachineFinish, Material, PointLights, renderView, Shape } from '../core/scene'
import type { Cabin, DrawFrame } from '../core/scene'
import { beginCars, type CarTake } from './car-film'
import { Cockpit } from './cabin'

export enum Vehicle {
  Sedan,
  Bus,
  Tanker,
  Van,
}

// Axles are measured from the middle of the wheelbase envelope. Front is -Z.
export const specs = [
  { width: 1.84, height: 1.48, length: 4.5, mass: 1.55, tire: 0.33, axles: [-1.39, 1.36] },
  { width: 2.48, height: 3.15, length: 10.8, mass: 10.8, tire: 0.49, axles: [-3.15, 3.1] },
  {
    width: 2.5,
    height: 3.48,
    length: 12.4,
    mass: 18.6,
    tire: 0.51,
    axles: [-4.87, -2.38, 3.93, 5.19],
  },
  { width: 2.04, height: 2.46, length: 5.58, mass: 2.83, tire: 0.38, axles: [-1.82, 1.66] },
] as const

export const paints = [
  0xe4e3de, 0xf2ede1, 0xc2cacf, 0x78838a, 0xd3c9b6, 0x4a5b69, 0x232d37, 0x353639, 0x1b3b56,
  0x597980, 0x923438, 0xa72724, 0xca9141,
] as const

const black = 0x1c2023,
  rubber = 0x161719,
  steel = 0xa6a8a5,
  chrome = 0xd2d5d0,
  tints = [0x3c686b, 0x325c73, 0x406464, 0x285062],
  soot = 0x423d37,
  X = v3(1, 0, 0),
  Y = v3(0, 1, 0),
  Z = v3(0, 0, 1),
  tireAxis = axisAngle(Z, Math.PI / 2),
  tankAxis = axisAngle(X, Math.PI / 2)

// Distances from the outer side sheet to the hub centre, in rolling radii.
const trackInset = 0.415

// Draw the station tables in vehicle metres, then pack each part in its own
// unit box. The same local origin drives both normal travel and crush travel.
type Station = [y: number, halfWidth: number, front: number, rear: number, cut: number]
function coach(type: Vehicle, stations: Station[], sill?: number) {
  const glass = sill === undefined
  const [belt, w, front, rear, cut] = stations[0]
  const bottom = sill ?? belt
  const height = stations[stations.length - 1][0] - bottom
  const width = 2 * w,
    length = rear - front,
    y = bottom + height / 2,
    z = (front + rear) / 2
  const mesh = glass ? new IndexedMesh(48, 84) : new IndexedMesh(640, 960)
  const point = (x: number, h: number, d: number) =>
    v3(x / width, (h - y) / height, (d - z) / length)
  const ring = ([h, x, f, r, c]: Station) => [
    point(c - x, h, f),
    point(x - c, h, f),
    point(x, h, f + c),
    point(x, h, r - c),
    point(x - c, h, r),
    point(c - x, h, r),
    point(-x, h, r - c),
    point(-x, h, f + c),
  ]
  const face = (a: V3, b: V3, c: V3, d: V3, pane = 0) => {
    const nx = (b.y - a.y) * (d.z - a.z) - (b.z - a.z) * (d.y - a.y)
    const ny = (b.z - a.z) * (d.x - a.x) - (b.x - a.x) * (d.z - a.z)
    const nz = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x)
    const k = 1 / Math.hypot(nx, ny, nz)
    const base = mesh.count
    for (const p of [a, b, c, d]) {
      // Glass UV islands: 1 windscreen, 2 backlight, 3 either flank,
      // 4 sealed returns. Even a long bus cap must never light as a room.
      // Project in car space, not quad space: the oblique posts must not
      // shear a seat or split it across the diagonal of a trapezoid.
      const u = pane
        ? 2 * pane + 0.5 + (pane === 3 ? p.z : p.x)
        : (glass ? 8 : 0) + +(p === c || p === d)
      const v = pane ? 2 * type + p.y + 0.5 : +(p === b || p === c)
      mesh.vertex(p.x, p.y, p.z, nx * k, ny * k, nz * k, u, v)
    }
    mesh.quad(base, base + 1, base + 2, base + 3)
  }

  let prev = ring(stations[0])
  let floor = prev
  if (!glass) {
    // The skin turns under into each arch, then down the inner tub behind
    // the tyre. Keep the lip on the sprung body, not on the rotating gear.
    const { tire, axles } = specs[type]
    const inner = w - 0.73 * tire
    const radius = 1.19 * tire
    floor = ring([bottom, inner, front + 0.046, rear - 0.046, cut - 0.046])
    const skirt = ring([bottom + 0.038, w - 0.055, front + 0.046, rear - 0.046, cut - 0.046])
    for (let i = 0; i < 8; i++) {
      const j = (i + 1) % 8
      if (i !== 2 && i !== 6) {
        face(skirt[i], prev[i], prev[j], skirt[j])
        face(floor[i], skirt[i], skirt[j], floor[j])
        continue
      }
      const side = i === 2 ? 1 : -1
      let low = floor[i],
        lip = skirt[i],
        high = prev[i]
      const section = (d: number, h: number, x: number) => {
        const a = point(side * inner, bottom, d)
        const b = point(side * x, h, d)
        const c = point(side * w, belt, d)
        const bed = point(side * inner, h, d)
        const last = point(side * inner, bottom + (lip.y + 0.5) * height, z + lip.z * length)
        face(low, last, bed, a)
        face(last, lip, b, bed)
        face(lip, high, c, b)
        low = a
        lip = b
        high = c
      }
      for (let n = 0; n < axles.length; n++) {
        const axle = axles[side === 1 ? n : axles.length - 1 - n]
        if (axle - radius < front + cut || axle + radius > rear - cut) continue
        section(axle - side * (radius + 0.035), bottom + 0.038, w - 0.016)
        for (let step = 0; step <= 4; step++) {
          const theta = (step * Math.PI) / 4
          section(
            axle - side * radius * Math.cos(theta),
            tire + radius * Math.sin(theta),
            w - 0.008,
          )
        }
        section(axle + side * (radius + 0.035), bottom + 0.038, w - 0.016)
      }
      section(side === 1 ? rear - cut : front + cut, bottom + 0.038, w - 0.055)
    }
  }
  for (let s = 1; s < stations.length; s++) {
    const next = ring(stations[s])
    for (let i = 0; i < 8; i++) {
      const j = (i + 1) % 8
      const pane = !glass || i % 2 ? 0 : i === 0 ? 1 : i === 4 ? 2 : 3
      face(prev[i], next[i], next[j], prev[j], pane)
    }
    prev = next
  }
  for (const cap of [floor, prev]) {
    const top = cap === prev
    const base = mesh.count
    for (const p of cap)
      mesh.vertex(p.x, p.y, p.z, 0, top ? 1 : -1, 0, p.x + (glass ? 8.5 : 0.5), p.z + 0.5)
    for (let i = 1; i < 7; i++) {
      if (top) mesh.triangle(base, base + i + 1, base + i)
      else mesh.triangle(base, base + i, base + i + 1)
    }
  }
  return { mesh, width, height, length, y, z }
}

// The light and detailed shells share stations and pivots. In particular the
// short tractor body ends behind the steering axle, not at the trailer tail.
const sills = [0.195, 0.31, 0.385, 0.257]
const decks: Station[][] = [
  [
    [0.755, 0.92, -2.241, 2.233, 0.197],
    [0.81, 0.907, -2.158, 2.204, 0.178],
    [0.863, 0.875, -1.872, 2.109, 0.157],
    [0.906, 0.842, -1.436, 1.65, 0.125],
  ],
  [
    [1.126, 1.24, -5.36, 5.36, 0.159],
    [1.408, 1.207, -5.319, 5.31, 0.131],
  ],
  [
    [1.174, 1.235, -6.177, -3.681, 0.221],
    [1.414, 1.212, -6.134, -3.686, 0.184],
    [1.61, 1.154, -5.731, -3.726, 0.128],
    [1.914, 1.159, -5.677, -3.736, 0.106],
  ],
  [
    [0.903, 1.02, -2.779, 2.776, 0.156],
    [1.147, 1.006, -2.741, 2.756, 0.132],
    [1.317, 0.971, -2.539, 2.73, 0.121],
  ],
]
const lights: Station[][] = [
  [
    [0.875, 0.866, -1.415, 1.597, 0.131],
    [1.403, 0.698, -0.56, 0.96, 0.078],
  ],
  [
    [1.39, 1.214, -5.342, 5.324, 0.128],
    [2.65, 1.193, -5.251, 5.285, 0.117],
  ],
  [
    [1.884, 1.145, -5.673, -3.75, 0.115],
    [2.875, 1.064, -5.443, -3.797, 0.098],
  ],
  [
    [1.29, 0.963, -2.552, -1.087, 0.094],
    [2.135, 0.916, -2.188, -1.113, 0.081],
  ],
]
const shells = decks.map((deck, type) => coach(type, deck, sills[type]))
const cabins = lights.map((glass, type) => coach(type, glass))
type Part = (typeof shells)[number]

const mix = (a: number, b: number, t: number) => a + t * (b - a)

// Tooling used once per coach, never during draw. Work in metres and share
// indices across a roll, but split at folded seams and chart boundaries.
// Rows cross columns gives the outward normal before mirroring.
class Sheet extends IndexedMesh {
  patch(rows: V3[][], flip = false, loop = false, pane = 0, type = Vehicle.Sedan) {
    const start = this.count
    const n = rows[0].length
    const bounds = cabins[type]
    for (let i = 0; i < rows.length; i++) {
      for (let j = 0; j < n; j++) {
        const p = rows[i][j]
        const u = pane
          ? 2 * pane + 0.5 + (pane === 3 ? (p.z - bounds.z) / bounds.length : p.x / bounds.width)
          : j / (n - 1)
        const v = pane ? 2 * type + 0.5 + (p.y - bounds.y) / bounds.height : i / (rows.length - 1)
        this.vertex(p.x, p.y, p.z, 0, 0, 0, u, v)
      }
      if (!i) continue
      const base = start + (i - 1) * n
      for (let j = 0; j < (loop ? n : n - 1); j++) {
        const a = base + j,
          b = a + n,
          d = base + ((j + 1) % n),
          c = d + n
        if (flip) this.quad(a, d, c, b)
        else this.quad(a, b, c, d)
        // Equal-weight adjacent facets: a long sill must not flatten the
        // short bend at its end. Use both diagonals of the ruled patch.
        const data = this.data
        const ux = data[c * 8] - data[a * 8],
          uy = data[c * 8 + 1] - data[a * 8 + 1],
          uz = data[c * 8 + 2] - data[a * 8 + 2]
        const vx = data[d * 8] - data[b * 8],
          vy = data[d * 8 + 1] - data[b * 8 + 1],
          vz = data[d * 8 + 2] - data[b * 8 + 2]
        const x = uy * vz - uz * vy,
          y = uz * vx - ux * vz,
          z = ux * vy - uy * vx
        const k = (flip ? -1 : 1) / Math.hypot(x, y, z)
        for (const index of [a, b, c, d]) {
          data[8 * index + 3] += x * k
          data[8 * index + 4] += y * k
          data[8 * index + 5] += z * k
        }
      }
    }
  }

  // Sweep a rail between two bearing points. Across the section, U × V
  // faces the far end. Round stock shares its circumference; bends in
  // stamped channels get separate normals on opposite sides of a fold.
  member(a: V3, b: V3, width: number, depth = 0) {
    const x = b.x - a.x,
      y = b.y - a.y,
      z = b.z - a.z
    const length = Math.hypot(x, y, z)
    const radial = Math.hypot(x, z)
    const u = radial ? v3(z / radial, 0, -x / radial) : v3(1, 0, 0)
    const v = v3((y * u.z) / length, (z * u.x - x * u.z) / length, (-y * u.x) / length)
    const sides = depth ? 4 : 10
    const rim = (p: V3) => {
      const points: V3[] = []
      for (let i = 0; i < sides; i++) {
        const a = (2 * i * Math.PI) / sides
        const du = 0.5 * width * (depth ? (i === 0 || i === 3 ? 1 : -1) : Math.cos(a))
        const dv = 0.5 * (depth ? depth * (i < 2 ? 1 : -1) : width * Math.sin(a))
        points.push(v3(p.x + du * u.x + dv * v.x, p.y + dv * v.y, p.z + du * u.z + dv * v.z))
      }
      const start = this.count
      const sign = p === a ? -1 : 1
      for (const q of points) {
        this.vertex(q.x, q.y, q.z, sign * x, sign * y, sign * z, 0.5 + q.x - p.x, 0.5 + q.y - p.y)
      }
      for (let j = 2; j < sides; j++) {
        if (sign > 0) this.triangle(start, start + j - 1, start + j)
        else this.triangle(start, start + j, start + j - 1)
      }
      return points
    }
    const low = rim(a),
      high = rim(b)
    if (!depth) this.patch([low, high], true, true)
    else
      for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4
        this.patch(
          [
            [low[i], low[j]],
            [high[i], high[j]],
          ],
          true,
        )
      }
  }

  cap(ring: V3[], up: boolean, pane = 0) {
    const first = this.count
    const x = ring[3].x,
      front = ring[0].z,
      length = ring[7].z - front
    for (const p of ring)
      this.vertex(
        p.x,
        p.y,
        p.z,
        0,
        up ? 1 : -1,
        0,
        2 * pane + 0.5 + p.x / (2 * x),
        (p.z - front) / length,
      )
    for (let j = 2; j < ring.length; j++) {
      if (up) this.triangle(first, first + j, first + j - 1)
      else this.triangle(first, first + j - 1, first + j)
    }
  }

  pack({ width, height, length, y, z }: Part) {
    const d = this.data
    for (let i = 0; i < this.count * 8; i += 8) {
      d[i] /= width
      d[i + 1] = (d[i + 1] - y) / height
      d[i + 2] = (d[i + 2] - z) / length
      // geoVertex applies the inverse transpose of instance dimensions.
      const nx = d[i + 3] * width,
        ny = d[i + 4] * height,
        nz = d[i + 5] * length
      const inv = 1 / Math.hypot(nx, ny, nz)
      d[i + 3] = nx * inv
      d[i + 4] = ny * inv
      d[i + 5] = nz * inv
    }
    return this
  }
}

// Four quarter-circles, traversed from the right of the windscreen around
// the outside. The last sample of each quadrant starts a straight flank.
function corner([h, w, f, r, cut]: Station, i: number): V3[] {
  const x = i < 2 ? 1 : -1
  const z = i === 1 || i === 2 ? 1 : -1
  const points: V3[] = []
  for (let j = 0; j <= 3; j++) {
    const a = ((i & 1 ? 3 - j : j) * Math.PI) / 6
    points.push(
      v3(x * (w - cut + cut * Math.sin(a)), h, (z < 0 ? f : r) + z * cut * (Math.cos(a) - 1)),
    )
  }
  return points
}
function outline(station: Station) {
  return [0, 1, 2, 3].flatMap((i) => corner(station, i))
}

const crowns: Station[][] = [
  [
    [1.429, 0.692, -0.529, 0.941, 0.105],
    [1.455, 0.645, -0.453, 0.89, 0.146],
    [1.475, 0.482, -0.291, 0.756, 0.185],
    [1.48, 0.274, -0.159, 0.579, 0.157],
  ],
  [
    [2.775, 1.188, -5.23, 5.271, 0.155],
    [2.871, 1.126, -5.172, 5.215, 0.19],
    [2.916, 0.964, -5.01, 5.072, 0.229],
  ],
  [
    [2.985, 1.081, -5.471, -3.789, 0.128],
    [3.103, 1.012, -5.386, -3.876, 0.148],
    [3.175, 0.88, -5.213, -4.013, 0.183],
  ],
  [
    [2.251, 0.917, -2.125, -1.102, 0.115],
    [2.356, 0.877, -1.96, -1.107, 0.127],
    [2.405, 0.79, -1.692, -1.116, 0.128],
  ],
]

// One die per strike station. Use the same displacement for every material
// at a seam, including the returns inside the lamp and wheel openings.
class Fold {
  readonly chips = new Sheet(320, 540)

  constructor(readonly end: number, readonly side: number) {}

  press(sheet: Sheet) {
    const { end, side } = this
    const d = sheet.data
    for (let i = 0; i < sheet.count * 8; i += 8) {
      const x = d[i], y = d[i + 1], z = d[i + 2]
      const cross = side ? Math.max(0, 0.52 + side * x * 0.54) : 1 - 0.39 * Math.abs(x)
      const roof = Math.max(0, y - 0.875) / 0.605
      if (end) {
        // The bumper retreats below the lights. The deck concertinas up
        // over the strut towers, then returns to the cowl at the belt.
        const run = end * z
        const crush = cross * Math.max(0, run - 1.38)
        const crest = Math.max(0, 1 - Math.abs(run - 1.874) / 0.299)
        const edge = Math.max(0, 1 - Math.abs(y - 0.55) / 0.202)
        const rake = cross * roof * Math.max(0, run + 0.294)
        d[i] += x * crush * (0.137 * edge - 0.068) - side * 0.051 * rake
        d[i + 1] += cross * crest * Math.max(0, y - 0.36) * 0.55 - 0.14 * crush - 0.127 * rake
        d[i + 2] -= end * (crush * (0.36 + 0.16 * edge) + 0.111 * rake)
      } else {
        // A door hit kinks around the intrusion bar. A square roof hit
        // instead dishes the centre between the two surviving cantrails.
        const bay = Math.max(0, 1 - Math.abs(z - 0.103) / 1.175)
        const post = Math.max(0, 1 - Math.abs(y - 0.632) / 0.427)
        const load = cross * (0.26 + 0.74 * bay)
        d[i] -= side * load * (0.279 * post + 0.246 * roof + 0.065)
        d[i + 1] -= load * (roof * (side ? 0.342 : 0.427) + (side ? 0.052 * post : 0))
        d[i + 2] += load * roof * 0.086
      }
      d[i + 3] = d[i + 4] = d[i + 5] = 0
    }
    // Refit the specular normals on each original smoothing island,
    // never welding across cut edges or averaging opposite faces.
    const indices = sheet.indices
    for (let i = 0; i < sheet.indexCount; i += 3) {
      const a = indices[i] * 8, b = indices[i + 1] * 8, c = indices[i + 2] * 8
      const ux = d[b] - d[a], uy = d[b + 1] - d[a + 1], uz = d[b + 2] - d[a + 2]
      const vx = d[c] - d[a], vy = d[c + 1] - d[a + 1], vz = d[c + 2] - d[a + 2]
      const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx
      const inv = 1 / Math.hypot(x, y, z)
      for (let j = i; j < i + 3; j++) {
        const k = 8 * indices[j]
        d[k + 3] += x * inv
        d[k + 4] += y * inv
        d[k + 5] += z * inv
      }
    }
  }

  // Tempered door and rear lights granulate back to the weatherstrip.
  // The laminated windscreen hangs together around a much smaller hole.
  // Follow the actual seal perimeter, with independently hinged facets
  // and a polished cut edge turned back into the opening.
  fracture(glass: Sheet, ring: V3[], flip: boolean, sign: number, flank: boolean) {
    const laminated = !flank && sign < 0
    const focus = v3()
    const u = flank ? 0.5 + this.end * 0.21 : 0.43 + this.side * 0.23
    const v = this.end ? 0.41 : 0.71
    for (const axis of ['x', 'y', 'z'] as const)
      focus[axis] = mix(mix(ring[0][axis], ring[4][axis], u), mix(ring[12][axis], ring[8][axis], u), v)
    const axis = flank ? 'x' : 'z'
    focus[axis] -= sign * 0.072
    const pull = (p: V3, t: number) =>
      v3(mix(p.x, focus.x, t), mix(p.y, focus.y, t), mix(p.z, focus.z, t))
    const teeth = [0.14, 0.29, 0.035, 0.16, 0.46, 0.09, 0.25, 0.065, 0.31, 0.067, 0.12, 0.03, 0.4, 0.19, 0.072, 0.21]
    for (let j = 0; j < ring.length; j++) {
      const a = ring[j], b = ring[(j + 1) % ring.length]
      const tooth = teeth[(j + (flank ? 5 : 1) + 3 * sign + 16) % 16]
      const t = laminated ? 0.79 + tooth * 0.41 : tooth
      const p = pull(a, t), q = pull(b, t * (laminated ? 0.93 : 0.43))
      p[axis] += sign * (tooth - 0.17) * 0.098
      glass.patch([[a, b], [p, q]], flip, false, 4)
      this.chips.patch([[p, q], [pull(p, 0.049), pull(q, 0.049)]], flip)
      if (laminated) {
        const start = pull(a, 0.23 + tooth)
        this.chips.member(start, p, 0.009, 0.006)
        if (j % 3) this.chips.member(start, pull(b, 0.33 + tooth), 0.006, 0.006)
      }
    }
  }
}

function greenhouse(type: Vehicle, glass: Sheet, paint: Sheet, seals: Sheet, hatch = false, fold?: Fold) {
  const [base, header] = lights[type]
  // Extend the D-post and rear header together, keeping the bottom rail
  // and the seat chart fixed. The rear glass now looks through the cabin
  // instead of into another opaque pane a few centimetres behind it.
  const extend = (station: Station): Station => {
    if (!hatch) return station
    const [h, w, front, rear, cut] = station
    return [h, w, front, rear + 0.441, cut]
  }
  const top = extend(header)
  const roof = [top, ...crowns[type].map(extend)].map(outline)
  if (fold) {
    // Carry the break in the B pillar across the header. The uninterrupted
    // strip on an intact car would bridge right over the fallen mullion.
    for (let i = 0; i < roof.length; i++) {
      const row = roof[i]
      roof[i] = [
        ...row.slice(0, 4), v3(row[3].x, row[3].y, 0.164),
        ...row.slice(4, 12), v3(row[11].x, row[11].y, 0.164), ...row.slice(12),
      ]
    }
  }
  paint.patch(roof, false, true)
  paint.cap(roof[roof.length - 1], true)
  for (let i = 0; i < 4; i++) {
    seals.patch([corner(base, i), corner(top, i)])
    const post = (station: Station) =>
      corner(station, i).map((p) => {
        p.x += Math.sign(p.x) * 0.006
        p.z += i === 0 || i === 3 ? -0.006 : 0.006
        return p
      })
    const foot = post(base),
      head = post(top)
    paint.patch([corner(base, i), foot, head, corner(top, i)])
  }
  const sedan = type === Vehicle.Sedan
  // Separate each light at a real mullion. The shader's seating coordinates
  // are still relative to the entire cabin rather than each little opening.
  for (const flank of [false, true]) {
    for (const sign of [-1, 1]) {
      const panes = flank ? (sedan ? 2 : type === Vehicle.Bus ? 8 : 1) : 1
      const flip = flank ? sign < 0 : sign > 0
      for (let j = 0; j < panes; j++) {
        const edge = (s: Station, index: number) => {
          if (!flank) return (index ? 1 : -1) * (s[1] - s[4])
          if (sedan && index === 1) return s === base ? 0.106 : 0.164
          return mix(s[2] + s[4], s[3] - s[4], index / panes)
        }
        const left = edge(base, j),
          right = edge(base, j + 1)
        const lTop = edge(top, j),
          rTop = edge(top, j + 1)
        const span = Math.min(right - left, rTop - lTop)
        const gap = (flank && panes > 1 ? 0.038 : 0.022) / span
        const inset = (sedan ? 0.024 : 0.039) / (top[0] - base[0])
        const point = (u: number, v: number, depth: number) => {
          const h = mix(base[0], top[0], v)
          const across = mix(mix(left, right, u), mix(lTop, rTop, u), v)
          const axis = flank ? 1 : sign > 0 ? 3 : 2
          const curve = 16 * u * (1 - u) * v * (1 - v) * (flank ? 0.024 : 0.066)
          const outward = sign * (curve + depth)
          const along = mix(base[axis], top[axis], v)
          return flank ? v3(sign * along + outward, h, across) : v3(across, h, along + outward)
        }
        // The corner shoulder on the pane leaves an unbroken seal around
        // the top of the sloping A post and a longer return at the C post.
        const rows = (outside: boolean) => {
          const a = outside ? 0 : inset
          const b = outside ? 0 : gap
          return [a, a + 0.068, 0.5, 0.932 - a, 1 - a].map((v, row) => {
            const radius = !outside && (row === 0 || row === 4) ? (sedan ? 0.043 : 0.068) / span : 0
            const start = b + radius
            // The quarter light pinches into the sail rather than
            // continuing as a rectangular window under a second skin.
            const sail = flank && sedan && j === 1 && !outside ? 0.031 + 0.117 * v * v : 0
            const end = 1 - b - radius - sail
            return [start, mix(start, end, 0.13), 0.5, mix(start, end, 0.87), end].map((u) =>
              point(u, v, outside ? 0 : -0.008),
            )
          })
        }
        const inside = rows(false)
        const boundary = (grid: V3[][]) => [
          ...grid[0],
          grid[1][4],
          grid[2][4],
          grid[3][4],
          ...grid[4].slice().reverse(),
          grid[3][0],
          grid[2][0],
          grid[1][0],
        ]
        const outer = boundary(rows(true))
        const opening = boundary(inside)
        if (flank && (sedan || type === Vehicle.Van)) {
          // Roll the roof edge out over the black weatherstrip. Turn
          // the same pressing down the sail at the back of the saloon.
          // Share its inner edge with the seal; no hidden glass or trim.
          const start = sedan && j === 1 ? 4 : 8
          const rail = outer.slice(start, 13)
          const bead = rail.map((p, i) => {
            const q = opening[start + i]
            const t = i + start < 9 && start === 4 ? 0.61 : 0.48
            return v3(mix(p.x, q.x, t) + sign * 0.012, mix(p.y, q.y, t), mix(p.z, q.z, t))
          })
          // The van can lose its painted crown separately from its
          // windows. Keep its rain channel with the surviving frame.
          const channel = sedan ? paint : seals
          const first = channel.count
          channel.patch([rail, bead], flip)
          // Return each end to the neighbouring post with one triangle;
          // the rest of the seal meets the bead without any overlap.
          for (const i of [0, rail.length - 1]) {
            const p = outer[start + i + (i ? 1 : -1)]
            const a = first + i, b = a + rail.length, c = channel.count
            channel.vertex(p.x, p.y, p.z, sign, 0, 0)
            if (flip === (i === 0)) channel.triangle(c, a, b)
            else channel.triangle(c, b, a)
          }
          outer.splice(start, rail.length, ...bead)
        }
        seals.patch([outer, opening], flip, true)
        const broken = fold && (flank
          ? (!fold.side || sign === fold.side) && (!fold.end || j === +(fold.end > 0))
          : !fold.end || sign === fold.end)
        if (broken) fold.fracture(glass, opening, flip, sign, flank)
        else glass.patch(inside, flip, false, flank ? 3 : sign < 0 ? 1 : 2, type)
        if (flank && type === Vehicle.Bus && (sign < 0 || (j !== 0 && j !== 4))) {
          // Top-hung ventilators. Follow each bowed side light from
          // post to post; the catches turn back onto its lower channel.
          seals.patch(
            [0.758, 0.769, 0.791].map((v) =>
              [0.015, 0.15, 0.5, 0.85, 0.985].map((u) => point(u, v, v === 0.769 ? 0.023 : 0.005)),
            ), flip,
          )
          seals.member(point(0.446, 0.816, 0.007), point(0.554, 0.816, 0.007), 0.035, 0.041)
        }
        if (sedan && flank && j === 1) {
          // The lowering glass stops at the rear door shut line. A narrow
          // rubber channel follows its bow, leaving a fixed quarter light.
          seals.patch(
            [0, 0.12, 0.5, 0.88, 1].map((v) => {
              const u = mix(0.73, 0.762, v)
              const half = 0.016 / mix(right - left, rTop - lTop, v)
              return [point(u - half, v, 0), point(u, v, 0.009), point(u + half, v, 0)]
            }),
            flip,
          )
        }
        if (!flank && sign > 0 && hatch) {
          seals.member(point(0.57, 0.024, 0.031), point(0.41, 0.169, 0.048), 0.032, 0.021)
          seals.patch(
            [0.142, 0.183].map((v) =>
              [0.19, 0.32, 0.45, 0.58, 0.71].map((u) => point(u, v, 0.022)),
            ),
            true,
          )
        }
        if (!flank && sign < 0) {
          // The two blades follow the bow of the screen. Park the driven
          // links below them, with one long overlap on the driver's side.
          for (const u of [0.267, 0.73]) {
            const h = u < 0.5 ? 0.122 : 0.086
            const arm = point(u + 0.156, 0.023, 0.016)
            const joint = point(u, h, 0.014)
            seals.member(arm, joint, 0.014, 0.016)
            seals.patch(
              [0, 0.018 / (top[0] - base[0])].map((dv) =>
                [-0.204, -0.102, 0, 0.102, 0.204].map((du) =>
                  point(u + du, h + dv - du * 0.114, 0.008),
                ),
              ),
            )
          }
        }
      }
    }
  }
}

// Mirror pods are part of the moving window frame. Run from the nose of
// the moulding to a rolled seal around the recessed, slightly toed-in lens.
function mirrors(type: Vehicle, paint: Sheet, seals: Sheet, glass: Sheet, fold?: Fold) {
  const sedan = type === Vehicle.Sedan
  const [base, top] = lights[type]
  const h = sedan ? 0.996 : type === Vehicle.Van ? 1.63 : 2.36
  const z = sedan ? -0.906 : type === Vehicle.Van ? -2.08 : type === Vehicle.Bus ? -5.21 : -5.359
  const x = specs[type].width / 2 + (sedan ? 0.076 : 0.113)
  const ry = sedan ? 0.066 : 0.205
  for (const side of [-1, 1]) {
    const root = mix(base[1], top[1], (h - base[0] - ry) / (top[0] - base[0]))
    if (side === fold?.side && fold.end <= 0) continue
    seals.member(
      v3(side * (root - 0.022), h - ry, z - 0.054),
      v3(side * (x - 0.042), h - ry * 0.44, z),
      sedan ? 0.049 : 0.066,
      sedan ? 0.035 : 0.072,
    )
    const ring = (size: number, depth: number) => {
      const row: V3[] = []
      for (let j = 0; j < 12; j++) {
        const a = (j * Math.PI) / 6
        const u = Math.cos(a),
          v = Math.sin(a)
        const dx = size * u * (0.119 + 0.032 * v * v)
        row.push(v3(side * (x + dx), h + size * ry * v * (1 + 0.31 * u * u), z + depth + dx * 0.19))
      }
      return row
    }
    const back = ring(0.145, -0.094),
      seam = ring(1, 0.023)
    const bezel = ring(0.865, 0.063),
      lens = ring(0.843, 0.056)
    // The crown can tear away. Close the dark socket behind its painted
    // cover so a rolled car doesn't leave a floating lens and stalk.
    seals.patch([back, ring(0.84, -0.036), seam, ring(0.98, 0.059), bezel, lens], side > 0, true)
    paint.patch([back, ring(0.75, -0.068), ring(0.966, -0.022), seam], side > 0, true)
    for (const edge of [back, lens]) {
      const mirror = edge === lens
      const sheet = mirror ? glass : seals
      const start = sheet.count,
        sign = mirror ? 1 : -1
      for (const p of edge)
        sheet.vertex(
          p.x,
          p.y,
          p.z,
          -0.19 * side * sign,
          0,
          sign,
          (mirror ? 8.5 : 0.5) + (p.x - side * x) / 0.25,
          0.5 + (p.y - h) / (2 * ry),
        )
      for (let j = 2; j < edge.length; j++) {
        if (side === sign) sheet.triangle(start, start + j - 1, start + j)
        else sheet.triangle(start, start + j, start + j - 1)
      }
    }
  }
}

// Half track of the dipped projectors, in mm. Also the optical centres
// used to reconstruct the two banks of sources at the road receiver.
const lampTrack = [635, 990, 930, 775]

// An actual break in the bumper, not a decal or a box over a complete end
// panel. A compliant reveal folds inward to the reflector and outer marker.
function apron(
  type: Vehicle,
  sign: number,
  deck: Station,
  low: number,
  paint: Sheet,
  dark: Sheet,
  lens: Sheet | null,
  marker: Sheet,
  bright: Sheet,
) {
  const [high, w, f, r, radius] = deck
  const end = sign < 0 ? f : r
  const sedan = type === Vehicle.Sedan
  const trailer = type === Vehicle.Tanker && sign > 0
  const centre = sedan ? (sign > 0 ? 0.664 : 0.645) : trailer ? 0.694 : 0.736
  const size = sedan ? 0.061 : trailer ? 0.108 : 0.136
  for (const side of [-1, 1]) {
    const flip = sign === side
    const edge = w - radius
    const start = edge - (sedan ? 0.32 : 0.388)
    const face = (col: number, h: number, recess = 0, shift = 0) => {
      const alpha = (Math.max(0, col - 3) * Math.PI) / 6 + (col >= 4 ? shift / radius : 0)
      const x = col === 0 ? 0 : col === 1 ? start + shift : col === 2 ? start + 0.056 : edge
      const tuck = Math.max(0, 1 - (h - low) / (centre - size - low))
      const arc = radius + recess - 0.046 * tuck
      return v3(
        side * (x + arc * Math.sin(alpha) - (0.009 * tuck * x) / edge),
        h,
        end + sign * (arc * Math.cos(alpha) - radius),
      )
    }
    const columns = [0, 1, 2, 3, 4, 5, 6]
    const bottom = columns.map((i) => face(i, low))
    const top = columns.map((i) => face(i, high))
    if (!lens) {
      paint.patch([bottom, top], flip)
      continue
    }
    const row = (v: number, inner: boolean) =>
      columns.map((i) => {
        const taper = i === 1 ? 0.56 : i === 5 ? 0.52 : i === 2 ? 0.86 : 1
        const drift = i < 3 ? -0.017 : i === 4 || i === 5 ? 0.026 : 0
        const h = centre + drift + v * (size * taper - (inner ? 0.015 : 0))
        return face(
          i,
          h,
          inner ? (v ? -0.008 : 0.004) : 0,
          inner ? (i === 1 ? 0.019 : i === 4 ? -0.17 * radius : i === 5 ? -0.019 : 0) : 0,
        )
      })
    const lower = row(-1, false),
      upper = row(1, false)
    // A shallow bumper roll continues around the corner into the sill.
    const roll = columns.map((i) => face(i, mix(low, lower[i].y, 0.31), i === 6 ? 0 : 0.021))
    const crease = columns.map((i) => face(i, mix(low, lower[i].y, 0.69), i === 6 ? 0 : 0.016))
    if (sedan && sign > 0) {
      // Roll out over the impact beam and break back under the boot lip.
      // Keep the join to the wheel opening and the plate land unchanged.
      const step = columns.map((i) =>
        face(i, mix(low, lower[i].y, 0.57), i === 6 ? 0 : i < 3 ? 0.042 : 0.028),
      )
      paint.patch([bottom, roll, step], flip)
      paint.patch([step, crease, lower], flip)
    } else paint.patch([bottom, roll, crease, lower], flip)
    paint.patch([upper, top], flip)
    paint.patch([lower.slice(0, 2), upper.slice(0, 2)], flip)
    paint.patch([lower.slice(5), upper.slice(5)], flip)
    const a = row(-1, true),
      b = row(0, true),
      c = row(1, true)
    const ring = (lo: V3[], mid: V3[], hi: V3[]) => [
      ...lo.slice(1, 6),
      mid[5],
      ...hi.slice(1, 6).reverse(),
      mid[1],
    ]
    dark.patch([ring(lower, row(0, false), upper), ring(a, b, c)], flip, true)
    if (lens === dark) {
      // The electrical cassette is gone. Close the folded aperture with
      // the broken pan rather than pressing two intact black projectors.
      dark.patch([a.slice(1, 6), b.slice(1, 6), c.slice(1, 6)], flip)
      continue
    }
    marker.patch([a.slice(4, 6), b.slice(4, 6), c.slice(4, 6)], flip)
    // Use the curved socket itself as the stencil. Split the emitting
    // surface rather than painting lines on a solid luminous rectangle.
    const socket = (row: V3[], u: number) => {
      const left = Math.min(3, Math.floor(u))
      const p = row[left], q = row[left + 1]
      return v3(mix(p.x, q.x, u - left), mix(p.y, q.y, u - left), mix(p.z, q.z, u - left))
    }
    // Rows: height across the opening, relief in metres, transmission.
    // The last glass chart carries optical gain instead of a seat chart.
    const chamber = (sheet: Sheet, cols: number[], rows: number[][]) => {
      const first = sheet.count
      sheet.patch(
        rows.map(([h, relief]) => cols.map((u) => {
          const p = socket(b, u), q = socket(h < 0 ? a : c, u)
          // The split at the reversing reflector has different flutes
          // on either side, but one straight divider down to the seal.
          const depth = u === 2.23 ? -0.007 * (h + 1) / 0.87 : relief
          const roll = u === 1 || u === 4 ? 0 : sign * depth
          return v3(mix(p.x, q.x, Math.abs(h)), mix(p.y, q.y, Math.abs(h)), mix(p.z, q.z, Math.abs(h)) + roll)
        })),
        flip,
      )
      if (sheet === lens)
        for (let j = first; j < sheet.count; j++) {
          const i = j - first, u = cols[i % cols.length]
          const falloff = u === 1 || u === 4 ? 0.23 : u === 2 ? 0.63 : 1
          sheet.data[j * 8 + 6] = 10 + falloff * rows[Math.floor(i / cols.length)][2]
        }
    }
    if (sign > 0) {
      // A swept top light pipe, two red flutes under its projecting lip
      // and the white reversing reflector in the inboard corner.
      const across = [1, 2, 2.69, 3, 4]
      chamber(lens, across, [[0.07, -0.009, 0.27], [0.46, 0.004, 1], [0.79, 0.003, 0.89], [1, 0, 0.28]])
      chamber(dark, across, [[-0.13, -0.007], [0, 0.004], [0.07, -0.009]])
      chamber(bright, [1, 2, 2.23], [[-1, 0], [-0.6, -0.009], [-0.13, -0.007]])
      const bank = [2.23, 2.69, 3, 4]
      chamber(lens, bank, [[-1, 0, 0.11], [-0.76, -0.003, 0.46], [-0.59, -0.01, 0.11],
        [-0.36, 0.002, 0.95], [-0.13, -0.007, 0.37]])
    } else {
      const across = [1, 2, 3, 4]
      chamber(lens, across, [[0.55, 0, 0.18], [0.79, 0.005, 0.71], [1, 0, 0.38]])
      chamber(dark, across, [[-1, 0], [-0.74, -0.028], [0, -0.034], [0.55, 0]])
      // The larger outboard projector sits in a rolled reflector. The
      // neighbouring city optic shares the socket, not its beam intensity.
      for (const dipped of [false, true]) {
        const x = lampTrack[type] * 0.001 - (dipped ? 0 : sedan ? 0.119 : 0.149)
        const pivot = socket(b, 2 + (x - start - 0.056) / (edge - start - 0.056))
        const rx = (sedan ? 0.063 : 0.081) * (dipped ? 1 : 0.74)
        const ry = size * (dipped ? 0.52 : 0.38)
        const ring = (scale: number, depth: number) =>
          Array.from({ length: 8 }, (_, i) => {
            const angle = (i * Math.PI) / 4
            return v3(
              pivot.x + side * rx * scale * Math.cos(angle),
              pivot.y - size * 0.134 + ry * scale * Math.sin(angle),
              pivot.z - depth,
            )
          })
        const rim = ring(0.82, -0.005)
        bright.patch([ring(1, -0.024), ring(0.94, 0.003), rim], side < 0, true)
        const centre = ring(0.52, 0.004)
        const first = lens.count
        lens.patch([rim, centre], side < 0, true)
        for (let j = first; j < lens.count; j++)
          lens.data[j * 8 + 6] = 10 + (j < first + rim.length ? 0.22 : 0.97) * (dipped ? 1 : 0.32)
        const tip = lens.vertex(pivot.x, pivot.y - size * 0.134, pivot.z - 0.008, 0, 0, -1, dipped ? 11 : 10.45, 0.5)
        for (let i = 0; i < centre.length; i++) {
          const j = tip - centre.length + i, k = i === centre.length - 1 ? tip - centre.length : j + 1
          if (side > 0) lens.triangle(tip, k, j)
          else lens.triangle(tip, j, k)
        }
      }
    }
  }
}

// Static gear above the springs, in two finishes. Sweep it once rather
// than transforming dozens of step, strap and chassis records per truck.
function chassis(type: Vehicle, dark: Sheet, bright: Sheet) {
  const { axles, length, tire, width } = specs[type]
  const end = length * 0.5,
    h = sills[type],
    nose = axles[0]
  if (type !== Vehicle.Tanker) {
    const light = type !== Vehicle.Bus
    const rail = width * 0.5 - tire * 1.28
    for (const side of [-1, 1]) {
      const x = side * rail
      dark.member(v3(x, h, 0.29 - end), v3(x, h, end - 0.29), 0.117, light ? 0.084 : 0.138)
      const seam = side * (rail - 0.114)
      dark.member(v3(seam, h - 0.011, 0.39 - end), v3(seam, h - 0.011, end - 0.39), 0.068, 0.035)
    }
    dark.member(v3(0, h, nose - 0.34), v3(0, h, nose + 0.155), 0.56, 0.132)
    for (const z of [nose - 0.41, nose + 0.345, axles[1] - 0.256])
      dark.member(v3(-rail, h, z), v3(rail, h, z), 0.125, 0.104)
    const pipe = [
      v3(0.116, h - 0.031, nose),
      v3(0.116, h - 0.031, 0.45),
      v3(rail * 0.61, h - 0.031, axles[1] - 0.25),
      v3(rail * 0.61, h - 0.031, end - 0.021),
    ]
    // Sweep the continuous exhaust rather than sealing both ends of
    // every bend. Roll the tip back around a dark, open throat.
    const radius = light ? 0.028 : 0.046
    const tube = (p: V3, angle: number, r: number) =>
      Array.from({ length: 8 }, (_, j) => {
        const a = j * Math.PI / 4, u = r * Math.cos(a)
        return v3(p.x + u * Math.cos(angle), p.y + r * Math.sin(a), p.z - u * Math.sin(angle))
      })
    const turn = 0.5 * Math.atan2(pipe[2].x - pipe[1].x, pipe[2].z - pipe[1].z)
    bright.patch([
      tube(pipe[0], 0, radius), tube(pipe[1], turn, radius),
      tube(pipe[2], turn, radius), tube(pipe[3], 0, radius), tube(pipe[3], 0, 0.78 * radius),
    ], true, true)
    bright.member(v3(rail * 0.61, h, end - 0.754), v3(rail * 0.61, h, end - 0.212), 0.234, 0.147)
    return
  }
  for (const side of [-1, 1]) {
    const x = side * 0.511
    dark.member(v3(x, 0.864, -5.88), v3(x, 0.864, 6.04), 0.142, 0.254)
    dark.member(v3(x, 0.744, -5.85), v3(x, 0.744, 6.04), 0.193, 0.038)
    for (const z of [-2.37, 0.06, 3.47, 5.33])
      bright.member(v3(side * 0.454, 0.98, z), v3(side * 0.798, 1.216, z), 0.207, 0.173)
    const tank = side * 0.888
    bright.member(v3(tank, 0.727, -3.96), v3(tank, 0.727, -3.02), 0.53)
    for (const z of [-3.79, -3.19]) {
      dark.member(v3(tank, 0.727, z - 0.032), v3(tank, 0.727, z + 0.032), 0.565)
      dark.member(v3(x, 0.757, z), v3(tank, 0.529, z), 0.077, 0.08)
    }
    for (const step of [0.423, 0.628])
      bright.member(v3(side * 1.105, step, -3.977), v3(side * 1.105, step, -3.229), 0.235, 0.058)
    for (const z of [-3.924, -3.293])
      dark.member(v3(side * 1.033, 0.401, z), v3(side * 1.033, 0.682, z), 0.063, 0.078)
    for (let i = 1; i < axles.length; i++) {
      const z = axles[i],
        outer = side * 0.924
      bright.member(v3(outer, 1.109, z - 0.446), v3(outer, 1.109, z + 0.446), 0.554, 0.045)
      for (const dir of [-1, 1])
        bright.member(
          v3(outer, 1.11, z + dir * 0.436),
          v3(outer, 0.951, z + dir * 0.565),
          0.554,
          0.046,
        )
      dark.member(v3(x, 0.925, z), v3(outer, 1.109, z), 0.098, 0.125)
    }
    dark.member(v3(x, 0.52, 5.965), v3(x, 0.896, 5.965), 0.118, 0.226)
    dark.member(v3(side * 0.988, 0.284, 5.776), v3(side * 0.988, 0.998, 5.776), 0.46, 0.045)
    for (const z of [-1.196, 2.594])
      bright.member(v3(x, 0.92, z), v3(side * 1.009, 0.414, z), 0.069, 0.069)
    for (const y of [0.446, 0.633])
      bright.member(
        v3(side * 1.016, y, -1.248),
        v3(side * 1.016, y, 2.646),
        0.073,
        y < 0.5 ? 0.109 : 0.072,
      )
    const stack = side * 1.037
    bright.member(v3(stack, 1.065, -3.524), v3(stack, 3.393, -3.524), 0.143)
    bright.member(v3(stack, 1.166, -3.524), v3(stack, 2.46, -3.524), 0.184)
    for (const h of [1.303, 2.387])
      dark.member(v3(stack, h, -3.79), v3(stack, h, -3.486), 0.21, 0.061)
    dark.member(v3(x, 0.832, -3.596), v3(stack, 1.148, -3.524), 0.132)
  }
  for (const z of [-3.48, -2.37, 0.06, 3.47, 5.33, 5.94])
    dark.member(v3(-0.628, 0.962, z), v3(0.628, 0.962, z), 0.162, 0.168)
  dark.member(v3(-1.201, 0.684, 6.092), v3(1.201, 0.684, 6.092), 0.11, 0.27)
}

// Form the intake, brightwork and working fittings in the same dies as
// the shell. No extra instance transforms, even on a whole line of trucks.
function fittings(type: Vehicle, dark: Sheet, bright: Sheet, markers: Sheet, fold?: Fold) {
  const sedan = type === Vehicle.Sedan,
    truck = type === Vehicle.Tanker
  const [belt, w, front] = decks[type][0]
  // A pressed repeater wraps back into the body. No hidden caps, inside
  // face or separate instance per lens along a bus or trailer.
  const repeater = (x: number, y: number, z: number, half: number, height: number) => {
    const side = Math.sign(x)
    markers.patch(
      [-1, -0.65, 0.65, 1].map((v) => {
        const out = x + side * (Math.abs(v) === 1 ? -0.011 : 0.016)
        const h = y + v * height
        const reach = half - (Math.abs(v) === 1 ? 0.012 : 0)
        return [v3(out, h, z - reach), v3(out, h, z + reach)]
      }),
      side < 0,
    )
  }
  // Lower cooling slot with a projecting brow and tucked bottom edge.
  // Continue the cheek mouldings below the corners of the grille.
  if (!truck) {
    const y = sedan ? 0.347 : 0.466
    const span = sedan ? 0.49 : 0.85
    dark.patch(
      [[-0.061, 0], [-0.043, 0.024], [0.049, 0.027], [0.072, 0.041]].map(([dy, relief]) =>
        [-1, -0.64, 0.64, 1].map((u) => v3(u * (span + dy * 0.55), y + dy, front - relief)),
      ),
    )
    for (const side of [-1, 1]) {
      bright.patch([0, 0.018].map((dy) => [
        v3(side * span * 0.42, y + dy, front - 0.028),
        v3(side * span, y + dy, front - 0.036),
      ]), side < 0)
    }
  }
  // Stamp the recessed plate carrier into the bumper. The plate remains
  // separate; this frees a fitting for the second crossbar on a short roof.
  if (sedan) {
    dark.member(v3(-0.279, 0.564, 2.228), v3(0.279, 0.564, 2.228), 0.087, 0.189)
    bright.member(v3(-0.295, 0.676, 2.25), v3(0.295, 0.676, 2.25), 0.046, 0.034)
  }
  if (type !== Vehicle.Bus) {
    const width = sedan ? 0.38 : truck ? 0.683 : 0.496
    const low = sedan ? 0.424 : 0.636,
      high = sedan ? 0.668 : truck ? 1.39 : 1.104
    const throat = (v: number, rim: number, depth: number) => {
      const x = width * (1 - 0.11 * (1 - v)) + rim
      const y = mix(low - rim, high + rim, v)
      return [-1, -0.82, 0, 0.82, 1].map((u) => v3(u * x, y, front - depth - 0.023 * (1 - u * u)))
    }
    const rows = [0, 0.084, 0.916, 1]
    const boundary = (rim: number, d: number) => {
      const p = rows.map((v) => throat(v, rim, d))
      return [...p[0], p[1][4], p[2][4], ...p[3].reverse(), p[2][0], p[1][0]]
    }
    dark.patch(rows.map((v) => throat(v, 0, 0.012)))
    bright.patch([boundary(0.024, -0.002), boundary(0.015, 0.039), boundary(0, 0.025)], false, true)
    const slats = truck ? 5 : sedan ? 2 : 3
    for (let j = 1; j <= slats; j++) {
      const v = j / (slats + 1)
      bright.patch([throat(v - 0.024, 0, 0.027), throat(v + 0.024, 0, 0.033)])
    }
  }
  for (const side of [-1, 1]) {
    if (sedan) {
      // The shut line runs round both lamp recesses and up onto the lid.
      dark.patch(
        [
          [0, 0.454, 2.272], [0.311, 0.454, 2.272], [0.368, 0.498, 2.249],
          [0.384, 0.738, 2.237], [0.518, 0.771, 2.229], [0.54, 0.812, 2.207],
          [0.586, 0.865, 2.11], [0.627, 0.903, 1.698],
        ].map(([x, h, z], i) => [
          v3(side * x, h, z),
          v3(side * (x + (i > 1 ? 0.011 : 0)), h - (i < 3 ? 0.011 : 0), z),
        ]),
        side > 0,
      )
      dark.member(v3(side * 0.698, 0.263, 2.229), v3(side * 0.322, 0.263, 2.229), 0.048, 0.061)
      bright.member(v3(side * 0.688, 0.256, 2.252), v3(side * 0.372, 0.256, 2.252), 0.013, 0.018)
      // Shut lines follow the actual roll over the shoulder. Keep the
      // outer contact faces of both handles clear of their finger cups.
      const seam = (foot: number, waist: number) => {
        const path = [
          [0.337, 0.917, foot],
          [0.401, 0.92, foot],
          [0.596, 0.927, mix(foot, waist, 0.51)],
          [belt, 0.924, waist],
          [0.81, 0.911, waist],
          [0.863, 0.879, waist],
        ]
        dark.patch(
          path.map(([y, x, z]) => [v3(side * x, y, z - 0.0045), v3(side * x, y, z + 0.0045)]),
          side < 0,
        )
      }
      seam(-0.921, -1.017)
      seam(0.87, 1.096)
      for (const z of [-0.099, 0.899]) {
        dark.patch(
          [-1, -0.58, 0, 0.58, 1].map((v) => {
            const x = side * (0.922 - Math.max(0, v) * 0.009)
            const half = (Math.abs(v) === 1 ? 0.054 : 0.108) - 0.015 * v * v
            return [v3(x, 0.754 + 0.048 * v, z - half), v3(x, 0.754 + 0.048 * v, z + half)]
          }),
          side < 0,
        )
      }
      if (fold && (!fold.side || fold.side === side)) {
        const gap = fold.end * 0.77
        bright.member(v3(side * 0.878, 0.865, -1.243), v3(side * 0.943, 0.819, gap - 0.18), 0.031, 0.023)
        bright.member(v3(side * 0.974, 0.932, gap + 0.069), v3(side * 0.878, 0.865, 1.426), 0.031, 0.023)
      } else bright.member(v3(side * 0.878, 0.865, -1.243), v3(side * 0.878, 0.865, 1.426), 0.031, 0.023)
      dark.patch(
        [
          [0.278, 0.918],
          [0.315, 0.926],
          [0.346, 0.921],
        ].map(([y, x]) => [v3(side * x, y, -0.943), v3(side * x, y, 0.915)]),
        side < 0,
      )
      bright.member(v3(side * 0.922, 0.325, -0.92), v3(side * 0.922, 0.325, 0.894), 0.012, 0.011)
      repeater(side * 0.924, 0.683, -1.802, 0.053, 0.017)
      dark.patch(
        [0, 0.035, 0.094].map((dy) =>
          [0, 0.54, 0.706, 0.766].map((x) =>
            v3(side * x * (1 - dy * 0.46), 0.321 + dy, 2.254 + dy * 0.061 - (x > 0.71 ? 0.019 : 0)),
          ),
        ),
        side > 0,
      )
    } else if (truck) {
      for (const [x, y, a, b, width] of [
        [1.149, 1.852, -5.599, -3.851, 0.067],
        [1.113, 2.874, -5.567, -3.737, 0.053],
      ])
        bright.member(v3(side * x, y, a), v3(side * x, y, b), width, width)
      bright.member(v3(side * 0.266, 0.845, 6.13), v3(side * 0.266, 3.396, 6.13), 0.047, 0.049)
      bright.member(v3(side * 1.05, 0.82, -3.37), v3(side * 1.05, 3.42, -3.37), 0.116, 0.139)
      for (const z of [-1.168, 0.706, 2.584, 3.93, 5.19]) {
        const x = z > 3 ? 1.207 : 1.059,
          h = z > 3 ? 1.105 : 0.627
        repeater(side * x, h, z, 0.077, 0.031)
      }
      dark.member(v3(side * 0.984, 0.232, -1.803), v3(side * 0.984, 0.96, -1.838), 0.448, 0.045)
    } else if (type === Vehicle.Bus) {
      for (let j = 0; j < 5; j++) {
        const y = 0.56 + j * 0.102
        dark.patch(
          [
            [0, 0.003],
            [0.04, 0.021],
            [0.063, 0.002],
          ].map(([dy, dx]) => [
            v3(side * (w + dx), y + dy, 3.715),
            v3(side * (w + dx), y + dy, 5.125),
          ]),
          side < 0,
        )
      }
      // The rear splash curtain hangs from the trailing arch lip. Return
      // its lower edge behind the tread, short of even a loaded stop.
      dark.patch(
        [[0.142, 3.799], [0.185, 3.775], [0.361, 3.733]].map(([h, z]) =>
          [0.795, 1.107, 1.218].map((x) => v3(side * x, h, z + 0.027 * (x - 1))),
        ), side > 0,
      )
      for (const z of [-4.952, -2.23, 0, 2.22, 4.934])
        repeater(side * 1.25, 0.452, z, 0.083, 0.032)
      if (side > 0)
        for (const z of [-4.36, 0.8]) {
          dark.member(v3(1.255, 0.303, z), v3(1.255, 2.601, z), 0.038, 0.048)
          bright.member(v3(1.256, 0.307, z - 0.582), v3(1.256, 0.307, z + 0.582), 0.081, 0.047)
        }
    } else {
      // Slider channel, reveal and recessed pull. The rail runs beyond
      // the trailing shut line to bear the weight of the opened leaf.
      const x = side * 1.011
      // The cab door wraps over the steering arch. Follow the shoulder
      // up into the window frame, and terminate the sill at the arch lip.
      for (const path of [
        [[0.487, 1.022, -1.183], [0.903, 1.024, -1.183],
          [1.147, 1.01, -1.183], [1.317, 0.975, -1.183]],
        [[0.673, 1.025, -2.195], [0.903, 1.024, -2.351],
          [1.147, 1.01, -2.423], [1.317, 0.975, -2.44]],
      ]) dark.patch(path.map(([h, w, z]) => [
        v3(side * w, h, z - 0.007), v3(side * w, h, z + 0.007),
      ]), side < 0)
      // Draw the grab cup into the belt and bridge it with a pressed
      // pull. The two heels turn into the door, not the cargo rail.
      dark.patch([-1, -0.7, 0.7, 1].map((v) => {
        const r = Math.abs(v) === 1 ? 0.088 : 0.132
        const x = side * (1.018 - 0.004 * v)
        return [v3(x, 1.019 + 0.069 * v, -1.36 - r), v3(x, 1.019 + 0.069 * v, -1.36 + r)]
      }), side < 0)
      bright.patch([[-0.102, 1.008], [-0.084, 1.053], [0.084, 1.053], [0.102, 1.008]].map(
        ([dz, w]) => [v3(side * w, 1.007, -1.36 + dz), v3(side * (w + 0.005), 1.042, -1.36 + dz),
          v3(side * (w - 0.014), 1.051, -1.36 + dz)]), side > 0)
      for (const z of [-1.053, 1.075])
        dark.patch([1.232, 2.264].map((y) => [v3(x, y, z - 0.008), v3(x, y, z + 0.008)]), side < 0)
      dark.patch([2.256, 2.27].map((y) => [v3(x, y, -1.053), v3(x, y, 1.075)]), side < 0)
      dark.patch([1.433, 1.502].map((y) => [v3(x, y, 1.075), v3(x, y, 2.596)]), side < 0)
      bright.patch([[1.47, 1.021], [1.508, 1.022], [1.519, 1]].map(([y, xx]) =>
        [v3(side * xx, y, 1.075), v3(side * xx, y, 2.596)]), side < 0)
      dark.member(v3(x, 1.338, -0.814), v3(x, 1.338, -0.583), 0.039, 0.094)
      if (side > 0) {
        // Only the first opening leaf carries the recessed cargo latch.
        dark.member(v3(0.093, 1.302, 2.787), v3(0.365, 1.302, 2.787), 0.042, 0.138)
        bright.member(v3(0.121, 1.323, 2.843), v3(0.337, 1.323, 2.843), 0.032, 0.038)
        for (const end of [0.121, 0.337])
          bright.member(v3(end, 1.323, 2.801), v3(end, 1.323, 2.858), 0.031, 0.038)
      }
      for (const y of [1.276, 2.107])
        bright.member(v3(side * 0.842, y, 2.789), v3(side * 0.952, y, 2.789), 0.063, 0.089)
      for (const z of [-2.536, 2.524])
        repeater(side * 1.021, 0.472, z, 0.067, 0.021)
    }
  }
  if (truck)
    for (let i = 0; i < 9; i++) {
      const y = 0.926 + i * 0.309
      bright.member(v3(-0.266, y, 6.128), v3(0.266, y, 6.128), 0.04, 0.04)
    }
}

// A flush hinged leaf, measured on the actual section through the coach.
// The seal descends into the rebate. The edge of the door rises back out
// of it, with the broad painted face on a separate smoothing island.
function leaf(body: Sheet, dark: Sheet, side: number, frame: V3[][], bow = 0) {
  const rim = (rows: V3[][]) => [
    ...rows.map((row) => row[1]), ...rows.map((row) => row[0]).reverse(),
  ]
  const inset = (gap: number, depth: number) => frame.map((row, i) => row.map((p, j) => {
    const next = i === 0 ? frame[1][j] : frame[i - 1][j]
    const dy = i === 0 ? gap : i === frame.length - 1 ? -gap : 0
    const x = p.x + dy * (next.x - p.x) / (next.y - p.y)
    return v3(x - side * depth, p.y + dy, p.z + (j ? -gap : gap))
  }))
  const root = rim(inset(0.007, 0.012))
  const panel = inset(0.021, 0)
  if (bow) for (const p of panel[1]) p.x += side * bow
  dark.patch([rim(frame), root], side < 0, true)
  body.patch([root, rim(panel)], side < 0, true)
  body.patch(panel, side < 0)
}

// The tractor cab door starts above the front wheelhouse, not at the
// step. Follow both turns of the apron up to the existing window channel.
function cabDoors(rows: V3[][], body: Sheet, dark: Sheet) {
  for (const start of [4, 12])
    body.patch(rows.map((row) => Array.from({ length: 8 }, (_, j) => row[(start + j) % 16])))
  for (const side of [-1, 1]) {
    const edge = rows.map((row) => side > 0 ? [row[3], row[4]] : [row[12], row[11]])
    const opening = edge.map(([p], i) => {
      const dy = i === 0 ? 0.066 : i === 3 ? -0.063 : 0
      const q = edge[i === 0 ? 1 : i - 1][0]
      const x = p.x + dy * (q.x - p.x) / (q.y - p.y)
      return [v3(x, p.y + dy, -5.224 - i * 0.084), v3(x, p.y + dy, -4.098)]
    })
    for (const j of [0, 1])
      body.patch(edge.map((pair, i) => [pair[j], opening[i][j]]), j ? side > 0 : side < 0)
    body.patch([edge[0], opening[0]], side < 0)
    body.patch([opening[3], edge[3]], side < 0)
    leaf(body, dark, side, opening)
  }
}

// Space service bays between the two wheelhouses. The boarding side
// gives one full bay to the existing double door and its step well.
function busSkirt(body: Sheet, dark: Sheet, bright: Sheet, side: number,
                  flare: V3[], waist: V3[], first: number, last: number) {
  body.patch([flare.slice(0, first + 1), waist.slice(0, first + 1)], side < 0)
  body.patch([flare.slice(last), waist.slice(last)], side < 0)
  for (let i = first; i < last; i++) {
    const frame = [[flare[i], flare[i + 1]], [waist[i], waist[i + 1]]]
    const z = 0.5 * (flare[i].z + flare[i + 1].z)
    if (side > 0 && Math.abs(z - 0.8) < 0.585) {
      body.patch(frame, false)
      continue
    }
    // Spring the unsupported skirt out between hinge and lock. Carry the
    // same course through the returns so the ends cannot open at grazing.
    frame.splice(1, 0, frame[0].map((p, j) => {
      const q = frame[1][j]
      return v3(mix(p.x, q.x, 0.56), mix(p.y, q.y, 0.56), p.z)
    }))
    leaf(body, dark, side, frame, 0.009)
    // The lever bridges a rubber palm pocket. Turn its top back into
    // the panel and leave the lower edge clear for a gloved hand.
    dark.patch([[0.486, 1.233], [0.503, 1.251], [0.575, 1.254], [0.59, 1.238]].map(([h, x]) =>
      [-0.096, -0.081, 0.081, 0.096].map((dz) =>
        v3(side * (x - (Math.abs(dz) > 0.09 ? 0.019 : 0)), h, z + dz))), side < 0)
    bright.patch([[0.535, 1.268], [0.558, 1.264], [0.568, 1.25]].map(([h, x]) =>
      [v3(side * x, h, z - 0.067), v3(side * x, h, z + 0.067)]), side < 0)
  }
}

const jointOffsets = [-0.018, -0.0045, 0.0045, 0.018]
const doorStations = [-0.73, -0.26, ...jointOffsets.map((dz) => 0.106 + dz), 0.42, 0.77]
const rockers = new Sheet(224, 624)
function closeCoach(deck: Station[], type: Vehicle, fold?: Fold) {
  const tractor = type === Vehicle.Tanker
  const body = new Sheet(type === Vehicle.Sedan ? 1184 : type === Vehicle.Bus ? 960 : 720, 3960),
    dark = new Sheet(tractor ? 1792 : 1536, 4200)
  const glass = new Sheet(160, 700),
    crown = new Sheet(132, 540),
    seals = new Sheet(224, 700)
  const head = fold ? dark : new Sheet(),
    tail = fold ? dark : new Sheet(),
    marker = fold ? dark : new Sheet()
  const steelwork = new Sheet(256, 600)
  const [belt, w, front, rear, cut] = deck[0]
  const { tire, axles } = specs[type]
  const sill = sills[type],
    low = sill + 0.038
  const inside = w - tire * 0.86
  const shoulder = deck.map(outline)
  let lid = shoulder[shoulder.length - 1]
  if (type === Vehicle.Sedan) {
    // Crown the bonnet and deck lid between the corner radii. Both ends
    // flatten again on the exact apron and glass rails. Keep the cap's
    // original perimeter to avoid collinear triangles at those rails.
    for (let i = 0; i < shoulder.length; i++) {
      const row = shoulder[i]
      const bow = i === 1 ? 0.014 : i === 2 ? 0.027 : 0
      const panel = (edge: V3, rake: number) =>
        [0.79, 0.58, 0, -0.58, -0.79].map((u) => {
          const press = bow * (1 - u * u)
          return v3(u * edge.x, edge.y + press, edge.z + rake * press)
        })
      const waist = (p: V3) => fold && !fold.end && fold.side
        ? doorStations.map((z, j) => v3(p.x, p.y, p.x > 0 ? z : doorStations[doorStations.length - 1 - j]))
        : []
      const right = waist(row[3]), left = waist(row[11])
      shoulder[i] = [
        ...row.slice(0, 4), ...right, ...row.slice(4, 8), ...panel(row[7], -0.74),
        ...row.slice(8, 12), ...left, ...row.slice(12), ...panel(row[15], -1.16),
      ]
      if (row === lid && right.length)
        lid = [...row.slice(0, 4), ...right, ...row.slice(4, 12), ...left, ...row.slice(12)]
    }
  }
  if (tractor) cabDoors(shoulder, body, dark)
  else body.patch(shoulder, false, true)
  body.cap(lid, true)
  apron(type, -1, deck[0], low, body, dark, head, marker, steelwork)
  apron(type, 1, deck[0], low, body, dark, tractor ? null : tail, marker, steelwork)
  if (tractor) apron(type, 1, [0.84, 1.22, 6.04, 6.195, 0.135], 0.55, dark, dark, tail, marker, steelwork)

  // Draw the lip in concentric courses. A return across the full width
  // of the tread joins a vertical liner behind the wheel, then the floor.
  for (const side of [-1, 1]) {
    const floor: V3[] = [],
      tub: V3[] = [],
      lip: V3[] = [],
      roll: V3[] = []
    const flare: V3[] = [],
      waist: V3[] = [],
      shoulder: V3[] = []
    const section = (z: number, h: number, dz: number, dh: number, arch: number) => {
      const x = w - 0.055 + arch * 0.053
      floor.push(v3(side * inside, sill, z))
      tub.push(v3(side * inside, h, z))
      lip.push(v3(side * x, h, z))
      const end = z === front + cut || z === rear - cut
      // Return to the exact vertical end seam at the end of each rocker.
      if (end) {
        const depth =
          type === Vehicle.Sedan
            ? z < 0
              ? 0.584
              : 0.603
            : tractor && z === rear - cut
              ? belt
              : 0.6
        const rise = depth - low
        roll.push(v3(side * (x + (0.055 * 0.014) / rise), h + 0.014, z))
        // Split at the bumper crease instead of bridging the tangent break.
        flare.push(
          depth < belt
            ? v3(side * w, depth, z)
            : v3(side * (x + (0.055 * 0.037) / rise), h + 0.037, z),
        )
      } else {
        roll.push(v3(side * (x + 0.01), h + 0.014 * dh, z + 0.014 * dz))
        flare.push(v3(side * (w - 0.008), h + 0.037 * dh, z + 0.037 * dz))
      }
      const root = flare[flare.length - 1]
      waist.push(v3(side * (w + (end ? 0 : 0.003)), mix(root.y, belt, 0.64), root.z))
      shoulder.push(v3(side * w, belt, z + 0.037 * dz))
    }
    section(front + cut, low, 0, 1, 0)
    let joint = 0, firstBay = 0, lastBay = 0
    for (const axle of axles) {
      const radius = 1.15 * tire
      if (axle - radius < front + cut || axle + radius > rear - cut) continue
      section(axle - radius - 0.088, low, 0, 1, 0)
      section(axle - radius - 0.027, low, -0.8, 0.7, 0.7)
      for (let j = 0; j <= 16; j++) {
        const a = (j * Math.PI) / 16
        const dz = -Math.cos(a),
          dh = Math.sin(a)
        section(axle + radius * dz, tire + radius * dh, dz, dh, 1)
      }
      section(axle + radius + 0.027, low, 0.8, 0.7, 0.7)
      section(axle + radius + 0.088, low, 0, 1, 0)
      if (axle !== axles[0]) continue
      if (type === Vehicle.Bus) {
        firstBay = flare.length - 1
        for (const z of side > 0 ? [-1.247, 0.215, 1.385] : [-1.305, 0, 1.305])
          section(z, low, 0, 1, 0)
        lastBay = flare.length
      } else if (type === Vehicle.Sedan) {
        joint = flare.length + doorStations.length / 2 - 1
        for (const station of doorStations)
          section(station - (Math.abs(station - 0.106) < 0.02 ? 0.05 : 0), low, 0, 1, 0)
      }
    }
    section(rear - cut, low, 0, 1, 0)
    dark.patch([floor, tub], side < 0)
    dark.patch([tub, lip], side < 0)
    // A charcoal welt turns over the rolled steel edge. Its outer return
    // catches a narrow sky reflection over the shadow of the wheel well.
    dark.patch([lip, roll], side < 0)
    body.patch([roll, flare], side < 0)
    if (type === Vehicle.Sedan) {
      // Split the actual stamping, not a second surface over the paint.
      // Spray climbs the trailing lip of each arch and fans onto the sill.
      const edge = flare.map((p, i) => {
        const run = p.z - axles[p.z < 0.6 ? 0 : 1]
        const plume = Math.max(0, 1 - Math.abs(run - 0.46) * 1.79)
        const stain = 0.12 + 0.49 * plume + 0.061 * Math.sin(p.z * 23 + side)
        const q = waist[i]
        return v3(mix(p.x, q.x, stain), mix(p.y, q.y, stain), p.z)
      })
      // Reverse the draw below the shoulder. The die fades out over the
      // arch, where the rolled lip already carries the section stiffness.
      // A separate tangent above the swage gives it a sharp sky break.
      const rib = waist.map((p, i) => {
        const draw = Math.min(1, Math.max(0, (0.951 - Math.abs(p.z)) / 0.218))
        edge[i].x += side * 0.008 * draw
        p.x -= side * 0.019 * draw
        const x = mix(p.x, shoulder[i].x, 0.43) + side * 0.014 * draw
        return v3(x, mix(p.y, belt, 0.43), p.z)
      })
      // Hem each door separately into the nine-millimetre joint. Continue
      // the shut line over the belt to the actual foot of the B pillar.
      // These same vertices travel through the intrusion-bar die.
      const rows = [edge, waist, rib, shoulder]
      const seal = rows.map((row) => {
        for (let i = joint - 1; i <= joint + 2; i++) {
          const p = row[i]
          p.z += 0.05 * Math.max(0, (p.y - 0.337) / (belt - 0.337))
          if (row !== shoulder && (i === joint || i === joint + 1)) p.x -= side * 0.009
        }
        return [row[joint], row[joint + 1]]
      })
      for (const [y, x] of [[0.81, 0.911], [0.863, 0.879]])
        seal.push([v3(side * x, y, 0.106 + jointOffsets[1]), v3(side * x, y, 0.106 + jointOffsets[2])])
      dark.patch(seal, side < 0)
      const sill = fold ? dark : rockers
      sill.patch([flare, edge], side < 0)
      for (const rear of [false, true]) {
        const panel = rows.map((row) => rear ? row.slice(joint + 1) : row.slice(0, joint + 1))
        body.patch(panel.slice(0, 3), side < 0)
        body.patch(panel.slice(2), side < 0)
      }
    } else if (type === Vehicle.Bus) {
      busSkirt(body, dark, steelwork, side, flare, waist, firstBay, lastBay)
      body.patch([waist, shoulder], side < 0)
    } else body.patch([flare, waist, shoulder], side < 0)
  }
  const bottom: Station = [low, w - 0.055, front + 0.046, rear - 0.046, cut - 0.046]
  const pan: Station = [sill, inside, front + 0.108, rear - 0.108, cut - 0.108]
  dark.cap(outline(pan), false)
  for (const sign of [-1, 1]) {
    const ends = (s: Station) =>
      sign < 0 ? [...corner(s, 3), ...corner(s, 0)] : [...corner(s, 1), ...corner(s, 2)]
    dark.patch([ends(pan), ends(bottom)])
  }
  chassis(type, dark, steelwork)
  greenhouse(type, glass, crown, seals, false, fold)
  fittings(type, dark, steelwork, marker, fold)
  mirrors(type, crown, seals, glass, fold)
  if (fold) {
    // Door openings expose the parcel shelf and the backs of the seats.
    seals.member(v3(-0.75, 0.921, 0.1), v3(0.75, 0.921, 0.1), 2.19, 0.048)
    for (const x of [-0.371, 0.371]) {
      for (const z of [0.02, 0.779]) {
        seals.member(v3(x, 0.912, z), v3(x, 1.107, z + 0.064), 0.48, 0.126)
        seals.member(v3(x, 1.096, z + 0.064), v3(x, 1.252, z + 0.097), 0.243, 0.104)
      }
    }
    for (const sheet of [body, dark, steelwork, crown, seals, glass, fold.chips]) fold.press(sheet)
  }
  if (type === Vehicle.Van) {
    const cargo: Station[] = [
      [1.184, 1.005, -1.154, 2.775, 0.083],
      [2.268, 1.002, -1.154, 2.775, 0.102],
      [2.376, 0.961, -1.131, 2.756, 0.123],
      [2.44, 0.866, -1.092, 2.677, 0.162],
      [2.46, 0.631, -1.006, 2.55, 0.185],
    ]
    const box = cargo.map(outline)
    // Deep draw each side between the corner posts. The upper stampings
    // stiffen the cargo panels; the second pressing stops above the rail.
    crown.patch(box.slice(1), false, true)
    for (const start of [4, 12])
      crown.patch(box.slice(0, 2).map((row) =>
        Array.from({ length: 8 }, (_, j) => row[(start + j) % 16])))
    for (const side of [-1, 1]) {
      const at = (u: number, v: number, inset = 0) => {
        const x = side * (mix(1.005, 1.002, v) - inset)
        return v3(x, mix(1.184, 2.268, v), mix(mix(-1.071, -1.052, v), mix(2.692, 2.673, v), u))
      }
      for (const end of [false, true]) {
        const lo = end ? 0.57 : 0, hi = end ? 1 : 0.57
        const edge = (pad: number, depth: number) =>
          [0, 0.89, 1].map((v) => {
            const y = mix(pad ? (end ? 0.34 : 0.27) + pad : 0, 1 - pad, v)
            const margin = pad ? pad * 0.32 + (v === 1 ? 0.02 : 0) : 0
            return [at(lo + margin, y, depth), at(hi - margin, y, depth)]
          })
        const rim = ([a, b, c]: V3[][]) => [a[0], b[0], c[0], c[1], b[1], a[1]]
        const inner = edge(0.092, 0.028)
        crown.patch([rim(edge(0, 0)), rim(edge(0.065, 0)), rim(inner)], side > 0, true)
        crown.patch(inner, side < 0)
      }
    }
    crown.cap(box[0], false)
    crown.cap(box[box.length - 1], true)
    for (const side of [-1, 1]) {
      const pane = (padding: number, z: number) =>
        [0, 0.1, 0.9, 1].map((v) => {
          const w = 0.38 + padding - (v === 0 || v === 1 ? 0.065 : 0)
          const h = 1.84 + (v - 0.5) * (0.73 + padding * 2)
          return [v3(side * 0.47 - w, h, z), v3(side * 0.47 + w, h, z)]
        })
      // Chart 4, row 3: paired door panes looking into the freight bay.
      glass.patch(pane(0, 2.788), true, false, 4, type)
      seals.patch(pane(0.022, 2.781), true)
    }
  }
  return {
    body: body.pack(shells[type]),
    steel: steelwork.pack(shells[type]),
    glass: glass.pack(cabins[type]),
    seals: seals.pack(cabins[type]),
    crown: crown.pack(cabins[type]),
    dark: dark.pack(shells[type]),
    head: fold ? dark : head.pack(shells[type]),
    tail: fold ? dark : tail.pack(shells[type]),
    marker: fold ? dark : marker.pack(shells[type]),
  }
}

const coaches = decks.map((deck, type) => closeCoach(deck, type))
rockers.pack(shells[Vehicle.Sedan])
// Shared by live and film. Never remesh a moving wreck, or keep a copy of
// its topology in the reel. Only occupied dies have draw instances.
const wrecks = Array.from({ length: 9 }, (_, i) => {
  const fold = new Fold(Math.floor(i / 3) - 1, (i % 3) - 1)
  const kit = closeCoach(decks[Vehicle.Sedan], Vehicle.Sedan, fold)
  return { ...kit, chips: fold.chips.pack(cabins[Vehicle.Sedan]) }
})

function hatchback() {
  const glass = new Sheet(174, 636), crown = new Sheet(276, 1122), seals = new Sheet(570, 1800)
  greenhouse(Vehicle.Sedan, glass, crown, seals, true)
  mirrors(Vehicle.Sedan, crown, seals, glass)
  const bounds = cabins[Vehicle.Sedan]
  return { glass: glass.pack(bounds), seals: seals.pack(bounds), crown: crown.pack(bounds) }
}
const hatch = hatchback()

// The sliding panel alone uses the closed canopy chart, not a seat row.
const skylight = new Sheet(48, 138)
const canopy = [
  outline([-0.5, 0.5, -0.5, 0.5, 0.105]),
  outline([0.28, 0.474, -0.47, 0.47, 0.119]),
  outline([0.5, 0.379, -0.35, 0.35, 0.128]),
]
skylight.patch(canopy, false, true, 4)
skylight.cap(canopy[2], true, 4)
skylight.pack({ mesh: skylight, width: 1, height: 1, length: 1, y: 0, z: 0 })

// Unit rolling radius about X; +X faces the kerb. Fix the footprint to
// the unsprung support plane. Only the ventilated bowl turns, so a spoke
// passing six o'clock cannot lift the tyre or rotate its contact patch.
const brokenCamber = 0.53
const flatSupport = 0.764
const knuckleSlip = 0.062
function runningGear() {
  const tire = new Sheet(636, 3372),
    flat = new Sheet(636, 3372),
    brake = new Sheet(228, 1080)
  const road = new Sheet(208, 1044)
  const sides = 28
  // Keep the two contact stations 0.41 rolling radii apart. Uniform
  // subdivision halves the bearing length when the close mesh replaces
  // the road mesh. Neither the rim nor a loose bead uses this spacing.
  const contactAngle = 0.204
  const at = (angle: number, x: number, r: number) =>
    v3(x, r * Math.cos(angle), r * Math.sin(angle))
  // Compress the tread flat against the bed and move the displaced
  // rubber into the lower sidewall, not through the knuckle or rim.
  const bulge = (height: number) => 0.038 * Math.max(0, Math.min(1, (height - 0.71) / 0.245))
  const lathe = (sheet: Sheet, profile: number[][], n = sides) => {
    const rings = profile.map(([x, r]) => {
      const ring: V3[] = []
      for (let i = 0; i < n; i++) {
        const step = i + 0.5 - n / 2
        const contact = sheet === tire && Math.abs(step) === 0.5
        const angle = contact ? Math.PI + 2 * step * contactAngle : (2 * Math.PI * (i + 0.5)) / n
        const p = at(angle, x, r)
        if (sheet === flat) {
          // A lost bead folds the carcass over the inboard rim. Press in
          // the tilted wheel's ground frame, not towards the hub centre.
          const s = Math.sin(brokenCamber), c = Math.cos(brokenCamber)
          const squash = Math.max(0, -flatSupport - (p.x * s + p.y * c))
          const spread = Math.sign(x) * 0.38 * squash
          p.x += squash * s + spread * c
          p.y += squash * c - spread * s
        } else if (sheet === tire || sheet === road) {
          p.y = Math.max(-1, p.y)
          if (Math.abs(x) > 0.27) p.x += Math.sign(x) * bulge(-p.y)
        }
        ring.push(p)
      }
      return ring
    })
    sheet.patch(rings, true, true)
  }
  const cap = (sheet: Sheet, x: number, r: number, sign: number, n: number) => {
    const start = sheet.count
    for (let j = 0; j < n; j++) {
      const p = at((sign * (j + 0.5) * Math.PI * 2) / n, x, r)
      sheet.vertex(x, p.y, p.z, sign, 0, 0, 0.5 + p.y * 0.85, 0.5 + p.z * 0.85)
      if (j >= 2) sheet.triangle(start, start + j - 1, start + j)
    }
  }
  // The carcass swells below the shoulder, then breaks over the edge
  // of the two recessed water channels. Keep a full-width contact flat.
  const shoulder = [
    [-0.343, 0.55],
    [-0.373, 0.801],
    [-0.334, 0.937],
    [-0.286, 0.996],
    [-0.226, 1.027],
  ]
  const profile = [
    ...shoulder,
    [-0.134, 1.027],
    [-0.111, 0.982],
    [-0.088, 1.027],
    [0.088, 1.027],
    [0.111, 0.982],
    [0.134, 1.027],
    [0.226, 1.027],
    [0.286, 0.996],
    [0.334, 0.937],
    [0.373, 0.801],
    [0.368, 0.755],
    [0.382, 0.73],
    [0.365, 0.708],
    [0.336, 0.598],
    [0.079, 0.55],
  ]
  for (const sheet of [tire, flat]) {
    lathe(sheet, profile)
    cap(sheet, 0.079, 0.55, 1, sides)
    cap(sheet, -0.343, 0.55, -1, sides)
  }
  // Below 32 pixels across, the two drainage grooves are subpixel.
  // Keep the same bead, contact plane and rim cavity, not a cylinder.
  lathe(
    road,
    [
      ...shoulder,
      [0.226, 1.027],
      [0.286, 0.996],
      [0.334, 0.937],
      [0.373, 0.801],
      [0.336, 0.598],
      [0.079, 0.55],
    ],
    16,
  )
  cap(road, 0.079, 0.55, 1, 16)
  cap(road, -0.343, 0.55, -1, 16)
  // Compute the two support functions from the actual inner shoulder.
  // For a bent axle the road sees the inner sidewall before the outer one.
  const bottom = Math.cos(contactAngle)
  const support = shoulder.map(([x, r]) => [
    -x + (x < -0.27 ? bulge(r * bottom) : 0),
    Math.min(1, r * bottom),
  ])
  // A fixed calliper bridges the swept ring. Its back is in the same
  // charcoal casting as the backing plate, not part of the spinning hub.
  const calliper = [
    [0.271, 0.168],
    [0.32, 0.192],
    [0.462, 0.189],
    [0.491, 0.101],
  ].map(([r, x]) =>
    [-0.41, -0.33, 0.33, 0.41].map((a) => at(a, Math.abs(a) > 0.4 ? 0.094 : x, r)),
  )
  tire.patch(calliper)
  flat.patch(calliper)
  lathe(
    brake,
    [
      [0.089, 0.439],
      [0.124, 0.46],
      [0.149, 0.434],
      [0.149, 0.298],
      [0.125, 0.277],
      [0.132, 0.24],
      [0.271, 0.178],
    ],
    24,
  )
  // Five opposed studs on the bolt circle, behind which both the cast
  // saloon wheel and the commercial pressed wheel have the same flange.
  for (let j = 0; j < 5; j++) {
    const p = at(((j + 0.5) * 2 * Math.PI) / 5, 0, 0.146)
    const start = brake.count
    for (const x of [0.331, 0.381])
      for (let i = 0; i < 6; i++) {
        const q = at((i * Math.PI) / 3, x, 0.031)
        brake.vertex(x, q.y + p.y, q.z + p.z, 0.025, q.y, q.z)
        if (x > 0.36) {
          const a = start + i,
            b = start + ((i + 1) % 6)
          brake.quad(a, b, b + 6, a + 6)
          if (i >= 2) brake.triangle(start + 6, a + 5, a + 6)
        }
      }
  }
  const unit = { width: 1, height: 1, length: 1, y: 0, z: 0, mesh: tire }
  // At street distance the bolt heads are subpixel and the disc reads
  // as a shadow behind the moving spokes. Keep an actual spinning face
  // and open vents, but don't submit the full rotor and two turned hubs.
  const roadRim = new Sheet(128, 450)
  lathe(roadRim, [[0.30, 0.625], [0.376, 0.614], [0.332, 0.534]], 16)
  cap(roadRim, 0.353, 0.223, 1, 12)
  for (let i = 0; i < 6; i++) {
    const angle = (i * Math.PI) / 3
    roadRim.patch(
      [[0.175, 0.34, 0.36], [0.381, 0.281, 0.13], [0.581, 0.343, 0.204]].map(
        ([r, x, arc]) => [at(angle - arc, x, r), at(angle, x + 0.017, r), at(angle + arc, x, r)],
      ),
    )
  }
  const wheel = (pressed: boolean) => {
    const rim = new Sheet(460, 1960)
    lathe(rim, [
      [0.315, 0.622],
      [0.361, 0.638],
      [0.377, 0.607],
      [0.351, 0.563],
      [0.127, 0.521],
    ])
    const count = pressed ? 10 : 5
    for (let j = 0; j < count; j++) {
      const a = (j * 2 * Math.PI) / count
      const spoke = (x: number, r: number, arc: number) => [
        at(a - arc, x - 0.045, r),
        at(a - arc, x - 0.012, r),
        at(a, x, r),
        at(a + arc, x - 0.012, r),
        at(a + arc, x - 0.045, r),
      ]
      rim.patch(
        pressed
          ? [
              spoke(0.327, 0.202, 0.313),
              spoke(0.26, 0.388, 0.168),
              spoke(0.296, 0.477, 0.181),
              spoke(0.312, 0.566, 0.314),
            ]
          : [
              spoke(0.337, 0.167, 0.436),
              spoke(0.276, 0.361, 0.137),
              spoke(0.297, 0.479, 0.154),
              spoke(0.33, 0.576, 0.234),
            ],
      )
    }
    lathe(
      rim,
      [
        [0.228, 0.185],
        [0.311, pressed ? 0.257 : 0.21],
        [0.351, 0.184],
        [0.351, 0.101],
        [0.383, 0.084],
      ],
      20,
    )
    cap(rim, 0.383, 0.084, 1, 20)
    return rim.pack(unit)
  }
  return {
    tire: tire.pack(unit),
    flat: flat.pack(unit),
    road: road.pack(unit),
    roadRim: roadRim.pack(unit),
    rim: wheel(false),
    pressed: wheel(true),
    brake: brake.pack(unit),
    support,
  }
}
const gear = runningGear()

export interface CarPose {
  type: Vehicle
  paint: number
  position: V3
  rotation: Quat
  wheel: number
  readonly curvature?: number // signed path curvature at the rack, per metre
  dive: number // sprung body pitch relative to the rolling gear
  glance?: number // signed driver attention, -31 (left) to 31 (right)
  dipper?: number // nonzero during a headlamp warning
  dust: number // clean, road dust, collapse deposit
  stage: number // intact, buckled, pancaked
  scorch: number // clean, smoke-stained, charred
  buckle: number // -1 hood, 0 roof, +1 rear
  struckSide: number // -1 left, 0 centre, +1 right
  height: number
  brake: boolean
  flash?: number // nonzero while stopped with hazards; brake carries the relay phase
  parked: boolean
  wet: boolean
  revision: number
}

// Fleet serial is independent of the live LOD buckets. The optional-light
// bit still pays for at most one accessory. Keep the taxi sign on bare steel.
enum Coach {
  Stock,
  Saloon,
  Vinyl,
  Estate,
  Liftback,
  Rack,
  Sliding,
  Cab,
}
function coachwork(c: CarPose, serial: number): Coach {
  if (c.type !== Vehicle.Sedan) return Coach.Stock
  if (c.paint === 0xca9141) return Coach.Cab
  const trim = serial + (c.paint >>> 8) + (serial >>> 2)
  return c.paint & 1 ? Coach.Estate + (trim & 3) : Coach.Saloon + (trim & 1)
}

// Scale the upper pressing about the sill and the actual door division.
// Even the longest roof stays between the -1.15 and +1.35 hit stations.
function roofForm(run: number, rise: number, span: number) {
  const z = (p: number) => 0.106 + (p - 0.106) * run
  const h = (p: number) => 0.875 + (p - 0.875) * rise
  return { run, rise, span, z, h }
}
const forms = {
  [Coach.Stock]: roofForm(1, 1, 1),
  [Coach.Saloon]: roofForm(0.823, 0.902, 0.953),
  [Coach.Vinyl]: roofForm(0.734, 0.985, 0.923),
  [Coach.Estate]: roofForm(0.812, 1, 0.974),
  [Coach.Liftback]: roofForm(0.821, 0.901, 0.957),
  [Coach.Rack]: roofForm(0.739, 0.936, 0.93),
  [Coach.Sliding]: roofForm(0.79, 0.951, 0.949),
  [Coach.Cab]: roofForm(0.78, 0.958, 0.957),
}
const graphite = 0x252b30

// The same paint survives under a thin brown deposit. A sustained burn
// leaves only a trace of its pigment beneath the carbonized surface.
function finish(c: CarPose, pigment = c.paint): number {
  if (!c.scorch) {
    if (!c.dust) return pigment
    return c.dust === 1
      ? ((pigment & 0xfcfcfc) >>> 2) * 3 + 0x2e2b25
      : ((pigment & 0xfefefe) >>> 1) + 0x5f594e
  }
  return c.scorch === 1
    ? ((pigment & 0xfefefe) >>> 1) + 0x261e18
    : ((pigment & 0xf8f8f8) >>> 3) + 0x292420
}

function glazingColor(c: CarPose, slot: number, fractured = false): number {
  if (c.stage && !fractured) return 0x12191e
  if (c.scorch) return 0x212324
  // The first coat of road dust must sit above the entire clean tint
  // range in linear red. The shader uses that channel for extinction.
  if (c.dust) return c.dust === 2 ? 0x6d716d : 0x575c5b
  return tints[(slot + (c.paint >>> 8)) & 3]
}

// Low twelve bits of the occupied glazing tag. The same lateral glance
// and belt load survive projection from any camera, including a promotion
// from a distant recording. Leave empty and burnt-out cabins unoccupied.
function cabinTag(c: CarPose, extended: boolean): number {
  const tag = extended ? -0.125 : 0
  if (c.parked || c.scorch) return tag
  const look = Math.round(Math.max(-31, Math.min(31, (c.glance ?? 0) + (c.curvature ?? 0) * 82)))
  const load = Math.round(Math.min(63, Math.max(0, -c.dive * 1450)))
  const pose = (load << 6) | (look < 0 ? 32 - look : look)
  return tag - 0.25 - pose / 32768
}

// The local compound is immutable between damage transitions. Small trim is
// a suffix so distance LOD never has to rebuild a vehicle or swap its shell.
class Trim extends Batch {
  far = 0
  lit = 0
  gearEnd = 0
  mid = 0
  rear = -1
  hazard = -1
  plate = -1

  readonly coat: number
  readonly roof: number

  constructor(
    c: CarPose,
    close: boolean,
    readonly model: Coach,
    readonly key: number,
  ) {
    super(c.type === Vehicle.Sedan ? 48 : 96)
    const sedan = c.type === Vehicle.Sedan
    const spec = specs[c.type]
    const damaged = c.stage > 0,
      crushed = c.stage === 2
    const form = forms[model]
    const longRoof = model === Coach.Estate || model === Coach.Liftback
    // Chalked enamel and a contrasting top on older cars, under the
    // same dirt and burn history as the doors and fenders.
    const old = model === Coach.Vinyl || model === Coach.Rack
    const pigment = old ? ((c.paint & 0xf8f8f8) >>> 3) * 7 + 0x1c1a16 : c.paint
    const coat = finish(c, pigment)
    const color = (this.coat = crushed && !c.scorch ? ((coat & 0xfefefe) >>> 1) + 0x352f29 : coat)
    const twoTone = model === Coach.Vinyl || model === Coach.Liftback
    const roof = (this.roof =
      sedan && c.scorch
        ? soot
        : twoTone
          ? finish(c, model === Coach.Vinyl && pigment < 0x787878 ? 0xe3d8bf : graphite)
          : model === Coach.Cab
            ? finish(c, 0xf4d188)
            : color)
    const folded = sedan && close && damaged
    const endHit = c.buckle,
      sideHit = c.struckSide,
      roofHit = damaged && !endHit
    const k = c.height / spec.height,
      y = -c.height * 0.5
    const w = spec.width / 2,
      end = spec.length / 2,
      tire = spec.tire
    const window = glazingColor(c, 0)
    const glazing = damaged || c.scorch === 2 ? Material.Rubber : Material.Glass
    const paint = Material.Paint,
      metal = Material.Metal
    const box = (
      x: number,
      h: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
      rgb: number,
      mat: Material = paint,
      glow = 0,
    ) => this.box(x, y + h * k, z, sx, k * sy, sz, rgb, mat, glow)
    const brace = (
      x: number,
      h: number,
      z: number,
      x1: number,
      h1: number,
      z1: number,
      width: number,
      rgb: number,
    ) => this.beamBetween(v3(x, y + h * k, z), v3(x1, y + h1 * k, z1), width, rgb, paint, Shape.Box)
    const tank = (z: number, length: number, diameter: number, rgb: number) => {
      this.shape(
        Shape.Cylinder,
        0,
        y + 2.17 * k,
        z,
        diameter,
        length,
        diameter * k,
        rgb,
        metal,
        tankAxis,
      )
    }
    if (!close && c.type === Vehicle.Tanker) {
      for (const side of [-1, 1]) box(side * 0.511, 0.88, 0.08, 0.142, 0.29, 11.92, black, metal)
      for (const z of [-2.37, 3.47, 5.33]) box(0, 0.962, z, 1.255, 0.168, 0.162, black, metal)
    }
    if (sedan) {
      if (damaged && !close) {
        // Fold the struck roof rail inboard, or leave a central valley
        // on a square roof landing. Keep the intact end's original profile.
        const drop = roofHit ? (crushed ? 0.136 : 0.104) : 0.048
        for (const side of [-1, 1]) {
          const hit = side === sideHit
          this.rotatedBox(
            side * 0.333 * form.span - 0.064 * sideHit,
            y + form.h(1.392) * k - (hit ? drop : sideHit ? 0 : drop * 0.5),
            form.z(0.14) - endHit * 0.09,
            0.72 * form.span,
            0.082,
            1.58 * form.run,
            axisAngle(Z, sideHit ? -sideHit * (hit ? 0.25 : 0.068) : side * drop * 1.5),
            color,
            metal,
          )
          if (endHit) {
            this.rotatedBox(
              -0.07 * sideHit,
              y + 1.04 * k,
              endHit * (1.684 + side * 0.218),
              1.54,
              0.059,
              0.51,
              axisAngle(X, endHit * side * (crushed ? 0.48 : 0.32)),
              side < 0 ? color : coat,
              metal,
            )
          }
        }
        if (endHit) {
          box(0, 0.893, endHit * 1.87, 1.48, 0.094, 0.49, black, Material.Rubber)
          this.rotatedBox(
            -sideHit * 0.087,
            y + 0.415 * k,
            endHit * (2.19 - c.stage * 0.085),
            1.68,
            0.128,
            0.16,
            axisAngle(Z, -0.124 * sideHit),
            soot,
            metal,
          )
        } else {
          box(-sideHit * 0.19, form.h(1.31), form.z(0.14), 0.34, 0.09, 1.65 * form.run, soot, metal)
          brace(-0.69, form.h(1.35), form.z(-0.61), 0.67, form.h(1.18), form.z(-0.79), 0.078, steel)
        }
      } else if (!close) {
        box(
          0,
          form.h(1.426),
          form.z(longRoof ? 0.42 : 0.2),
          1.37 * form.span,
          0.091 * form.rise,
          (longRoof ? 1.96 : 1.52) * form.run,
          roof,
        )
        if (longRoof)
          box(0, form.h(1.15), form.z(1.09), 1.4 * form.span, 0.49 * form.rise, 0.56 * form.run, window, glazing)
      }
    } else if (c.type === Vehicle.Van) {
      if (!close || damaged) box(0, 1.77, 0.81, 2.01, 1.17, 3.93, color)
      if (!close || damaged)
        this.rotatedBox(
          0,
          y + 2.22 * k,
          -1.48,
          1.98,
          0.24 * k,
          1.55,
          axisAngle(X, damaged && endHit < 0 ? -0.24 : -0.09),
          color,
          paint,
        )
      if (crushed) {
        for (const end of [-1, 1]) {
          this.rotatedBox(
            0,
            y + 2.29 * k,
            0.78 + end * 0.97,
            1.96,
            0.19 * k,
            1.96,
            axisAngle(X, end * 0.096),
            end === endHit ? soot : color,
            metal,
          )
        }
      } else if (!close || damaged) box(0, 2.36, 0.78, 1.96, 0.19, 3.9, color)
      box(0, 1.12, 0.83, 2.054, 0.23, 3.8, damaged || c.scorch ? soot : 0x2a6c7e)
    } else if (c.type === Vehicle.Bus) {
      if (damaged) {
        for (const side of [-1, 1]) {
          this.rotatedBox(
            0,
            y + (side === endHit ? 2.52 : 2.79) * k,
            2.66 * side,
            2.48,
            0.28 * k,
            5.37,
            axisAngle(X, side * (side === endHit ? 0.1 : -0.032) * k),
            color,
            metal,
          )
        }
      } else if (!close) box(0, 2.77, 0, 2.48, 0.28, 10.72, color)
      box(0, 1.21, 0, 2.495, 0.3, 10.74, damaged || c.scorch ? soot : 0x17686b)
      box(0, 3.01, 1.2, 1.85, 0.24, 3.86, damaged || c.scorch ? soot : 0xb4bab9, metal)
      for (const z of [0.46, 1.94]) {
        this.shape(Shape.Cylinder, 0, y + 3.14 * k, z, 1.13, 0.02, 1.13, 0x4d5659, metal)
      }
    } else {
      if (!close || damaged) box(0, 2.978, -4.659, 2.232, 0.231, 1.92, color)
      tank(1.46, 8.56, 2.32, c.scorch === 2 ? soot : damaged || c.scorch ? 0x807872 : 0xcfcbc1)
      if (damaged) {
        this.rotatedBox(
          0.23,
          y + 3.305 * k,
          1.46 + endHit * 2.49,
          1.21,
          0.086,
          2.18,
          axisAngle(roofHit ? Z : X, (roofHit ? -sideHit : endHit) * 0.15),
          soot,
          metal,
        )
      }
      for (const sign of [-1, 1]) {
        this.shape(
          Shape.Ellipsoid,
          0,
          y + 2.17 * k,
          1.46 + sign * 4.27,
          2.31,
          2.31 * k,
          0.82,
          damaged || c.scorch ? soot : steel,
          metal,
        )
      }
      box(0, 3.34, 1.46, 0.66, 0.13, 8.35, damaged ? black : steel, metal)
    }
    if (damaged && !folded) {
      // Folded seams catch the sun even when carbon and grit have killed
      // the paint. Recess the cavity behind the exposed reinforcement.
      const raw = c.scorch === 2 ? 0x978c7a : 0xe3dac6
      if (endHit) {
        const edge = endHit * (end - (sedan ? 0.071 * c.stage : 0))
        const h = sedan ? 0.72 : 1.03
        box(sideHit * w * 0.24, h, edge, w * 1.32, 0.42, 0.1, black, Material.Rubber)
        this.rotatedBox(
          sideHit * w * 0.16,
          y + h * k,
          edge + endHit * 0.063,
          1.57 * w,
          0.107,
          0.11,
          axisAngle(Z, (sideHit || endHit) * (crushed ? -0.24 : -0.13)),
          raw,
          metal,
        )
        if (sedan) {
          const z = endHit * 1.68
          brace(-0.7, 1.19, z, 0.74, 1.19, z, 0.078, raw)
        }
      } else if (sideHit) {
        const panel = sideHit * (w - (sedan ? c.stage * 0.11 : 0))
        const h = sedan ? 0.67 : 1.28
        box(panel, h, 0.05, 0.09, sedan ? 0.47 : 0.92, 1.49, black, Material.Rubber)
        brace(panel + sideHit * 0.066, h - 0.17, -0.71, sideHit * w, h + 0.17, 0.06, 0.091, raw)
        brace(sideHit * w, h + 0.17, 0.06, panel + sideHit * 0.066, h, 0.81, 0.068, steel)
      }
    }
    if (sedan && !damaged && c.paint === 0xca9141)
      box(0, form.h(1.506), 0.22, 0.62, 0.12, 0.21, 0xffdb93, paint, c.parked ? 0 : 1.25)
    this.far = this.count

    // Brake lenses are adjacent in the local record stream; their gain can
    // change independently for each copy of the same paint scheme.
    this.rear = this.count
    const tailZ = end - (sedan && endHit > 0 ? 0.107 * c.stage : 0)
    const lampX = lampTrack[c.type] * 0.001
    const lampWidth = sedan ? (c.paint & 2 ? 0.325 : 0.399) : 0.415
    if (close && !damaged && c.type !== Vehicle.Tanker) {
      // The centre stop is dark during normal running. Seat its leading
      // edge on the bowed glass, matching the rake of this particular die.
      if (sedan) {
        const rake = longRoof ? 0.196 : 0.637
        this.rotatedBox(
          0, y + form.h(1.35) * k, form.z(1.597 - 0.90 * rake + 0.034),
          0.39, 0.047, 0.029, axisAngle(X, -Math.atan2(rake * form.run, 0.528 * form.rise)),
          0xba1614, paint,
        )
      } else {
        const van = c.type === Vehicle.Van
        box(0, van ? 2.293 : 2.718, van ? 2.775 : 5.285, 0.43, 0.063, 0.034, 0xba1614)
      }
    } else if (!close) {
      for (const side of [-1, 1])
        box(
          side * lampX,
          0.694,
          tailZ - 0.021,
          lampWidth,
          sedan ? 0.109 : 0.16,
          0.107,
          damaged ? black : 0xdf2117,
        )
      for (const side of [-1, 1])
        box(
          side * lampX,
          0.652,
          -end + 0.042 + (sedan && endHit < 0 ? 0.107 * c.stage : 0),
          sedan ? 0.43 : 0.49,
          sedan ? 0.157 : 0.221,
          0.16,
          damaged ? soot : 0xfff2d2,
        )
    }
    this.lit = this.count
    // Axle centres and the differential follow the wheel plane, not pitch
    // dive. Give the spring hangers enough travel to reach the ladder rails.
    const r = Math.min(tire, c.height * 0.42)
    for (const axle of spec.axles) {
      const h = y + r
      const hitAxle = damaged && (endHit ? axle * endHit > 0 : !!sideHit)
      if (close) {
        if (hitAxle) {
          // Follow the displaced hub up to the inner CV joint. A straight
          // shaft across the full track would pierce the folded sidewall.
          for (const side of [-1, 1]) {
            const bent = !sideHit || sideHit === side
            const x = side * (w - tire * trackInset + (bent ? 0.067 : 0))
            const z = axle - (bent ? endHit * c.stage * knuckleSlip : 0)
            const hub = bent && crushed ? y + tire * flatSupport : h
            this.beamBetween(v3(0, h, axle), v3(x, hub, z), tire * 0.36, black, metal, Shape.Cylinder)
          }
        } else this.shape(
          Shape.Cylinder,
          0,
          h,
          axle,
          tire * 0.36,
          spec.width - tire * 0.86,
          tire * 0.36,
          black,
          metal,
          tireAxis,
        )
        this.box(0, h, axle, 0.73 * tire, 0.59 * tire, 0.76 * tire, soot, metal)
        if (c.type === Vehicle.Tanker) {
          for (const side of [-1, 1]) {
            this.box(side * 0.511, h + 0.145, axle, 0.148, 0.356, 0.195, black, metal)
            this.box(side * 0.511, h + 0.112, axle, 0.159, 0.068, 0.879, soot, metal)
          }
        }
        continue
      }
      this.box(0, h, axle, spec.width - tire * 0.86, tire * 0.36, tire * 0.36, black, metal)
      for (const side of [-1, 1]) {
        const bent = hitAxle && (!sideHit || sideHit === side)
        const camber = bent ? side * (crushed ? brokenCamber : 0.24) : 0
        const axis = bent ? axisAngle(Z, Math.PI / 2 + camber) : tireAxis
        const x = side * (w - tire * trackInset + (bent ? 0.067 : 0))
        const half = tire * 0.36
        const centre = r * Math.cos(camber) + half * Math.abs(Math.sin(camber))
        const hub = side * (half + 0.004)
        this.shape(
          Shape.Cylinder,
          x,
          y + centre,
          axle,
          r * 2.04,
          half * 2,
          tire * 2,
          rubber,
          Material.Rubber,
          axis,
        )
        this.shape(
          Shape.Cylinder,
          x + hub * Math.cos(camber),
          y + centre + hub * Math.sin(camber),
          axle,
          r * 1.18,
          0.018,
          tire * 1.18,
          damaged ? 0x786f62 : steel,
          metal,
          axis,
        )
      }
    }
    this.gearEnd = this.count
    for (const side of [-1, 1]) {
      if (sedan) {
        if (!close) {
          const top = form.h(damaged && side === sideHit ? 1.17 : 1.42)
          const x = side * form.span
          brace(x * 0.871, 0.88, 0.106, x * 0.7, top, form.z(0.164), 0.082, black)
          brace(x * 0.821, 0.877, form.z(-1.353), x * 0.668, top, form.z(-0.526), 0.081, roof)
          brace(x * 0.824, 0.88, form.z(1.52), x * 0.669, top, form.z(longRoof ? 1.366 : 0.925), 0.156, roof)
        }
        if (damaged && !close && (side !== sideHit || !sideHit)) {
          const z = endHit * 0.74
          this.rotatedBox(
            side * 0.929,
            y + 0.653 * k,
            z,
            0.046,
            0.426 * k,
            1.16,
            axisAngle(Y, side * (endHit || 1) * (roofHit ? 0.26 : 0.18)),
            color,
            metal,
          )
          brace(side * 0.95, 0.524, z - 0.45, side * 1.01, 0.75, z + 0.34, 0.052, steel)
        }
      }
    }
    if (c.type === Vehicle.Bus) {
      if (!close)
        for (let i = 0; i <= 8; i++) box(0, 2.02, (i - 4) * 1.31, 2.452, 1.27, 0.094, black)
      box(0, 2.56, -5.34, 2.18, 0.29, 0.06, black)
      box(0, 2.56, -5.377, 1.1, 0.072, 0.02, damaged ? black : 0xe6ac62, paint, damaged ? 0 : 1.3)
      for (const z of [-4.36, 0.8]) {
        box(1.226, 0.832, z, 0.046, 1.192, 1.17, black)
        if (!close) box(1.226, 2.035, z, 0.046, 1.23, 1.17, window, glazing)
      }
    } else if (c.type === Vehicle.Tanker) {
      for (const z of [-2.48, -0.62, 1.41, 3.49, 5.42])
        tank(z, 0.089, 2.37, damaged ? black : 0x696c6a)
      if (!close) {
        box(0, 0.69, 6.1, 2.47, 0.27, 0.16, black, metal)
        box(0, 1.012, -6.154, 1.49, 0.776, 0.076, black, metal)
      }
      box(0, 0.476, -6.137, 2.41, 0.187, 0.141, steel, metal)
      box(0, 2.863, -5.56, 2.28, 0.119, 0.353, color, metal)
      if (!close || damaged) box(0, 3.124, -4.582, 2.01, 0.105, 1.51, color)
      for (const side of [-1, 1]) {
        if (!close || damaged)
          brace(side * 1.112, 1.88, -5.611, side * 1.027, 2.914, -5.412, 0.127, color)
        box(side * 1.083, 2.373, -3.908, 0.151, 1.024, 0.384, color)
        if (!close) box(side * 1.149, 1.852, -4.725, 0.068, 0.09, 1.748, steel, metal)
        box(side * 1.121, 2.18, 1.46, 0.092, 0.28, 8.45, damaged ? black : 0x983b29)
        if (!close) {
          box(side * 1.016, 0.585, 0.69, 0.1, 0.129, 3.92, steel, metal)
          for (const z of [-1.196, 2.594])
            brace(side * 0.511, 0.92, z, side * 1.016, 0.585, z, 0.079, steel)
        }
      }
    } else {
      if (sedan) {
        if (!close) {
          box(0, 0.545, -2.227, 0.803, 0.209, 0.08, black, Material.Rubber)
          box(0, 0.374, 2.203, 1.45, 0.14, 0.056, black, Material.Rubber)
        }
        if (close && !damaged) {
          if (old) {
            box(0, 0.737, 2.234, 1.42, 0.026, 0.023, chrome, metal)
          } else if (longRoof) {
            box(0, 0.8, 2.184, 1.361, 0.048, 0.073, roof)
          }
        }
        if (!damaged && c.paint === 0xca9141) {
          box(0, 0.77, 0.03, 1.849, 0.102, 2.95, black)
          box(0, 0.77, 0.03, 1.854, 0.046, 2.96, 0xf4d188)
        }
      } else {
        if (!close) box(0, 0.92, -2.77, 0.98, 0.53, 0.04, black, Material.Rubber)
        box(0, 0.418, 0, 2.017, 0.19, 2.56, black, Material.Rubber)
        box(0, 1.49, 2.777, 0.03, 1.71, 0.02, black)
        for (const side of [-1, 1]) {
          if (!close || damaged)
            brace(side * 0.974, 1.26, -2.56, side * 0.96, 2.07, -2.2, 0.091, color)
          box(side * 0.365, 2.45, 0.8, 0.072, 0.025, 3.6, steel, metal)
          if (!close) box(side * 0.47, 1.84, 2.77, 0.76, 0.73, 0.036, window, glazing)
        }
      }
    }
    // The coarse lenses still need a backing; close ones occupy cut-outs.
    if (!close)
      for (const side of [-1, 1]) {
        box(
          side * lampX,
          0.67,
          tailZ - 0.047,
          lampWidth + 0.072,
          sedan ? 0.194 : 0.254,
          0.126,
          damaged ? soot : 0x381e20,
          Material.Rubber,
        )
      }
    this.mid = this.count

    if (!sedan || !close) box(0, 0.564, tailZ - 0.032, 0.558, 0.184, 0.074, black, Material.Rubber)
    if (!folded || endHit <= 0) {
      if (!damaged || folded) this.plate = this.count
      box(0, 0.557, tailZ + 0.012, 0.426, 0.123, 0.023, damaged && !folded ? black : 0xe1d8bc, metal)
    }
    if (!close && !damaged) {
      // Adjacent low strips in the coarse tail cluster. Their inboard
      // sections are masked by the two reversing-light reflectors.
      this.hazard = this.count
      for (const side of [-1, 1])
        box(side * lampX, sedan ? 0.61 : 0.585, tailZ + 0.017, lampWidth, 0.036, 0.014, 0xe17a24)
    }
    for (const side of [-1, 1]) {
      if (!close) {
        const mirrorZ = sedan
          ? form.z(-0.906)
          : c.type === Vehicle.Van
            ? -2.08
            : c.type === Vehicle.Tanker
              ? -5.359
              : -end + 0.19
        const mirrorH = sedan ? form.h(0.996) : c.type === Vehicle.Van ? 1.63 : 2.36
        const mirrorX = side * (sedan ? 0.996 * form.span : w + 0.113)
        const mirrorHeight = sedan ? 0.118 : 0.406
        brace(
          side * (w - 0.116) * form.span,
          mirrorH - 0.085,
          mirrorZ - 0.054,
          mirrorX,
          mirrorH - 0.034,
          mirrorZ,
          sedan ? 0.052 : 0.073,
          black,
        )
        box(mirrorX, mirrorH, mirrorZ, 0.202, mirrorHeight, 0.143, damaged ? soot : color)
        box(
          mirrorX,
          mirrorH,
          mirrorZ + 0.074,
          0.169,
          mirrorHeight - 0.029,
          0.014,
          damaged ? black : 0x81969c,
          metal,
        )
      }
      if (!damaged && !close) {
        box(
          side * (lampX - lampWidth * 0.32),
          sedan ? 0.61 : 0.585,
          tailZ + 0.027,
          lampWidth * 0.34,
          0.037,
          0.011,
          0xd7cec4,
          metal,
        )
      }
      if (sedan) {
        if (!damaged) {
          if (model === Coach.Rack)
            box(
              0,
              form.h(1.484),
              form.z(0.19 + side * 0.482),
              1.39,
              0.061,
              0.107,
              c.scorch ? soot : black,
              metal,
            )
          if (!close) {
            box(
              side * 0.699 * form.span,
              form.h(1.409),
              form.z(0.201),
              0.057,
              0.056,
              1.51 * form.run,
              roof,
            )
            if (model !== Coach.Rack)
              box(
                side * 0.718 * form.span,
                form.h(1.378),
                form.z(0.201),
                0.028,
                0.024,
                1.445 * form.run,
                chrome,
                metal,
              )
          }
          if (!close) box(side * 0.894, 0.327, -0.015, 0.041, 0.086, 1.89, black)
          for (const z of [-0.099, 0.899]) {
            const handle = contactFinish(side > 0 ? 1 : 2, c.paint ^ (z < 0 ? 23 : 0))
            box(side * 0.915, 0.769, z, 0.03, 0.05, 0.206, steel, metal, handle)
          }
          if (!close) box(side * 0.878, 0.865, 0.09, 0.036, 0.036, 2.63, chrome, metal)
          if (!close)
            this.rotatedBox(
              side * 0.835,
              y + 0.684 * k,
              2.133,
              0.065,
              0.114 * k,
              0.276,
              axisAngle(Y, -side * 0.78),
              0x991d16,
              paint,
            )
        }
      } else if (c.type === Vehicle.Bus) {
        box(side * 1.245, 0.988, 0, 0.02, 0.06, 10.41, 0xbc753c)
        if (!close)
          for (let j = 0; j < 5; j++)
            box(side * 1.246, 0.56 + j * 0.102, 4.42, 0.025, 0.06, 1.41, black)
      } else if (c.type === Vehicle.Van) {
        if (!close) box(side * 1.01, 1.58, 0.33, 0.032, 0.04, 2.87, steel, metal)
        if (!close) box(side * 1.03, 1.02, -1.36, 0.043, 0.09, 0.24, black)
      } else if (!close) {
        box(side * 0.266, 2.12, 6.13, 0.047, 2.55, 0.049, steel, metal)
        box(side * 1.05, 2.12, -3.37, 0.116, 2.6, 0.139, steel, metal)
      }
    }
    if (c.type === Vehicle.Tanker) {
      if (!close) {
        for (let i = 0; i < 9; i++)
          box(0, 0.926 + i * 0.309, 6.128, 0.54, 0.04, 0.04, chrome, metal)
        for (let i = 0; i < 5; i++)
          box(0, 0.776 + i * 0.137, -6.193, 1.435, 0.036, 0.037, steel, metal)
      }
      for (const side of [-1, 1]) {
        if (!close) box(side * 1.113, 2.874, -4.652, 0.054, 0.069, 1.83, steel, metal)
        box(side * 1.145, 1.698, -4.327, 0.072, 0.073, 0.273, black)
        if (!close) {
          box(side * 1.089, 0.61, -3.983, 0.38, 0.106, 0.568, steel, metal)
          box(side * 1.111, 1.996, -3.565, 0.128, 2.741, 0.139, chrome, metal)
        }
      }
      for (const z of [-1.34, 1.46, 4.22]) {
        this.shape(Shape.Cylinder, 0, y + 3.43 * k, z, 0.54, 0.096, 0.54, black, metal)
      }
    }
  }
}

const leftWheel = axisAngle(Y, Math.PI)

enum Tier {
  Distant,
  Street,
  Mirrors,
  Spokes,
  Close,
  Tread,
}

// Nominal broadside length at 1080 lines. During replay use the recorded
// side of the hysteresis band, never the order in which shots were viewed.
function level(c: CarPose, d2: number, focal: number, close: boolean): Tier {
  const spec = specs[c.type]
  const limit = (spec.length * focal) / (close ? 80 : 96)
  if (d2 < limit * limit) {
    const radius = Math.min(spec.tire, c.height * 0.42)
    return c.stage || d2 < ((radius * focal) / 16) ** 2 ? Tier.Tread : Tier.Close
  }
  if (d2 <= 81 ** 2 && !c.stage) return Tier.Spokes
  return d2 < 110 ** 2 ? Tier.Mirrors : d2 < 255 ** 2 ? Tier.Street : Tier.Distant
}

function darkness({ sky }: DrawFrame): number {
  return Math.max(sky.night, sky.dusk * 0.55, sky.rain * 0.32)
}

function headGain(c: CarPose, dark: number): number {
  // Leave the peak within the road receiver's unsigned 4.4 gain.
  return c.dipper ? 15.8 : 3.15 + dark * 11.2
}

function tailGain(c: CarPose, dark: number): number {
  // The brake stays applied in the off half of the hazard relay. Nose
  // dive measures load transfer; a light tap isn't an emergency stop.
  if (!c.brake && !c.flash) return 0.34 + dark * 1.85
  return 7.6 + dark * 4.8 + 2 * Math.min(1, Math.max(0, -c.dive * 48 - 0.52))
}

// The renderer's reserved tail of the light list has one record per
// vehicle, not one per bulb. Never put camera-selected lamps on the tape.
const lamps = new WeakMap<DrawFrame, LampList>()
class LampList extends PointLights {
  private readonly rank = new Float64Array(8)
  private readonly view = new Float32Array(16)
  private readonly pitch = quat()
  private readonly point = v3()
  private tx = 0
  private ty = 0
  private dark = 0
  time = 0
  camera?: DrawFrame['camera']

  constructor() {
    super(8)
  }

  start(frame: DrawFrame, focal: number, dark: number) {
    this.camera = frame.camera
    this.time = frame.time
    this.count = 0
    this.dark = dark
    this.ty = 540 / focal
    this.tx = this.ty * frame.camera.aspect
    if (dark) renderView(frame.camera, this.view)
  }

  offer(c: CarPose, d2: number, occupied?: Cabin) {
    if (!this.dark || d2 >= 96 ** 2 || c.parked || c.stage || c.wet || c.scorch === 2) return
    const { x, y, z } = (occupied ?? c).position, v = this.view
    const depth = -(x * v[2] + y * v[6] + z * v[10] + v[14])
    const half = specs[c.type].length * 0.5
    const margin = half + 0.6
    if (depth < -margin) return
    const across = x * v[0] + y * v[4] + z * v[8] + v[12]
    const above = x * v[1] + y * v[5] + z * v[9] + v[13]
    if (Math.abs(across) > depth * this.tx + margin || Math.abs(above) > depth * this.ty + margin) return

    const score = d2 + across * across + above * above
    let slot = this.count
    if (slot === this.rank.length) {
      slot = 0
      for (let i = 1; i < this.count; i++) if (this.rank[i] > this.rank[slot]) slot = i
      if (this.rank[slot] <= score) return
    } else this.count++
    this.rank[slot] = score

    // pos = centre at lens height; radius = half length. Forward occupies
    // power and pad.xy (Y, X, Z). Pack mm and two 4.4 gains into color.
    // On a held street exposure the sprung bonnet follows the lens,
    // including dive, even though the recorded car slot hasn't changed.
    const q = occupied?.rotation ??
      (c.dive ? quatMul(c.rotation, axisAngle(X, c.dive, this.pitch), this.pitch) : c.rotation)
    const h = (c.type === Vehicle.Sedan ? 0.647 : 0.721) - c.height * 0.5
    const p = rotate(q, set(this.point, 0, h, 0), this.point)
    const i = slot * 8, data = this.data
    data[i] = x + p.x
    data[i + 1] = y + p.y
    data[i + 2] = z + p.z
    data[i + 3] = half
    const fade = Math.min(1, (96 ** 2 - d2) / (96 ** 2 - 72 ** 2)) * 16
    this.words[i + 4] = lampTrack[c.type] | (Math.round(headGain(c, this.dark) * fade) << 16) |
      (Math.round(tailGain(c, this.dark) * fade) << 24)
    rotate(q, Z, p)
    data[i + 5] = -p.y
    data[i + 6] = -p.x
    data[i + 7] = -p.z
  }
}

function startLamps(frame: DrawFrame, focal: number, dark: number): LampList {
  let list = lamps.get(frame)
  if (!list) lamps.set(frame, list = new LampList())
  list.start(frame, focal, dark)
  return list
}

export function carLights(frame: DrawFrame): PointLights | undefined {
  const list = lamps.get(frame)
  // Playback borrows the frame but assigns a fresh camera on every cut.
  if (list?.count && list.camera === frame.camera && list.time === frame.time) return list
}

const FILM_TRIMS = 96

// Meshes cut from the same pressing share all ten transform components.
// Prepare the pose once, not once per finish. Keep the unit rotation
// separate from the unrounded parent used for offsets and wheel travel.
class MeshMount {
  private readonly center = v3()
  private readonly size = v3()
  readonly rotation = quat()

  place(p: V3, offset: V3, sx: number, sy: number, sz: number, q?: Quat) {
    add(p, offset, this.center)
    set(this.size, sx, sy, sz)
    if (q) normalizeQuat(q, this.rotation)
  }

  stampAt(batch: Batch, slot: number, color: number, material: Material, glow = 0) {
    const count = batch.count
    batch.count = slot
    this.stamp(batch, color, material, glow)
    if (count > batch.count) {
      batch.count = count
      batch.touch()
    }
  }

  stamp(batch: Batch, color: number, material: Material, glow = 0) {
    const i = batch.count * INSTANCE_WORDS
    if (i >= batch.data.length) batch.reserve(batch.count + 1)
    const d = batch.data, p = this.center, s = this.size, q = this.rotation
    d[i] = p.x
    d[i + 1] = p.y
    d[i + 2] = p.z
    d[i + 3] = glow
    d[i + 4] = s.x
    d[i + 5] = s.y
    d[i + 6] = s.z
    batch.words[i + 7] = (Shape.Mesh << 28) | (material << 24) | (color & 0xffffff)
    d[i + 8] = q.x
    d[i + 9] = q.y
    d[i + 10] = q.z
    d[i + 11] = q.w
    batch.count++
    batch.touch()
  }
}

// Live traffic and film share the exact coach builder, but never writable
// batches, slots, hysteresis or transforms.
class Bodywork {
  private readonly bodies = shells.map((part) => new Batch(32, part.mesh))
  private readonly windows = cabins.map((part) => new Batch(32, part.mesh))
  private readonly close = coaches.map((kit) => ({
    body: new Batch(8, kit.body),
    dark: new Batch(8, kit.dark),
    steel: new Batch(8, kit.steel),
    head: new Batch(8, kit.head),
    tail: new Batch(8, kit.tail),
    marker: new Batch(8, kit.marker),
    glass: new Batch(8, kit.glass),
    seals: new Batch(8, kit.seals),
    crown: new Batch(8, kit.crown),
  }))
  private readonly longRoof = {
    glass: new Batch(4, hatch.glass),
    seals: new Batch(4, hatch.seals),
    crown: new Batch(4, hatch.crown),
  }
  private readonly folded = wrecks.map((kit) => ({
    body: new Batch(2, kit.body),
    dark: new Batch(2, kit.dark),
    steel: new Batch(2, kit.steel),
    glass: new Batch(2, kit.glass),
    seals: new Batch(2, kit.seals),
    crown: new Batch(2, kit.crown),
    chips: new Batch(2, kit.chips),
  }))
  private readonly rockers = new Batch(8, rockers)
  private readonly flats = new Batch(8, gear.flat)
  private readonly roadRims = new Batch(48, gear.roadRim)
  private readonly tires = new Batch(48, gear.tire)
  private readonly roadTires = new Batch(48, gear.road)
  private readonly rims = new Batch(48, gear.rim)
  private readonly pressed = new Batch(32, gear.pressed)
  private readonly brakes = new Batch(48, gear.brake)
  private readonly sunroofs = new Batch(96, skylight)
  private readonly detail = [
    ...this.close.flatMap((kit) => Object.values(kit)),
    ...Object.values(this.longRoof),
    ...this.folded.flatMap((kit) => Object.values(kit)),
    this.flats,
    this.rockers,
    this.roadRims,
    this.tires,
    this.rims,
    this.pressed,
    this.brakes,
    this.roadTires,
    this.sunroofs,
  ]
  readonly batches = [
    ...this.bodies.flatMap((body, i) => [body, this.windows[i]]),
    ...this.detail,
  ]
  protected readonly slots = new Uint32Array(shells.length)
  protected readonly serial = new Uint32Array(shells.length)
  protected readonly trims = new Map<number, Trim>()
  private readonly fitted: Trim[] = []
  private readonly point = v3()
  private readonly turn = quat()
  private readonly sprung = quat()
  private readonly roll = quat()
  private readonly axle = quat()
  private readonly face = quat()
  private readonly mount = new MeshMount()

  private place(c: CarPose, q: Quat, slot: number, tint: number, head: number, tail: number, trim: Trim) {
    const near = slot < 0
    const kit = this.close[c.type]
    const body = near ? kit.body : this.bodies[c.type]
    const shell = shells[c.type]
    const sedan = c.type === Vehicle.Sedan
    const k = c.height / specs[c.type].height
    const dent = sedan ? c.buckle * c.stage : 0
    const lean = sedan ? -c.struckSide * c.stage : 0
    const inset = !dent && lean ? c.stage * 0.11 : 0
    const offset = set(
      this.point, -c.struckSide * inset * 0.5, shell.y * k - c.height * 0.5, shell.z - dent * 0.049,
    )
    rotate(q, offset, offset)
    const mount = this.mount
    mount.place(
      c.position, offset, shell.width - inset, shell.height * k,
      shell.length - (sedan ? c.stage * (dent ? 0.124 : 0.033) : 0),
      dent ? quatMul(q, axisAngle(X, dent * 0.022, this.turn), this.turn) : q,
    )
    mount.stampAt(body, near ? body.count : slot, trim.coat, Material.Paint)
    if (near) {
      const grime = c.scorch
        ? 0x211d19
        : c.wet
          ? 0x1c1e1f
          : c.dust === 2
            ? 0x685e4f
            : c.dust
              ? 0x443e36
              : 0x262627
      mount.stamp(kit.dark, grime, Material.Rubber)
      if (sedan) {
        const deposit = c.dust || c.scorch
          ? ((trim.coat & 0xfefefe) >>> 1) + ((grime & 0xfefefe) >>> 1)
          : ((trim.coat & 0xfcfcfc) >>> 2) * 3 + 0x0c0c0c
        mount.stamp(this.rockers, deposit, c.dust || c.scorch ? Material.Rubber : Material.Paint)
      }
      mount.stamp(kit.steel, c.scorch || c.stage ? soot : c.dust ? 0x938876 : steel, Material.Metal)
      const lens = c.stage ? Material.Rubber : Material.Glass
      mount.stamp(kit.head, c.stage ? soot : 0xfff2d2, lens, head)
      mount.stamp(kit.tail, c.stage ? black : 0xdf2117, lens, tail)
      mount.stamp(
        kit.marker,
        c.stage ? soot : 0xe17a24,
        Material.Paint,
        head && c.flash && c.brake ? 6.8 : head * 0.07,
      )
    }

    // The two pressings share the normalized parent unless a strike
    // twists one of them. Keep using the original q for the two offsets.
    const cabin = cabins[c.type]
    const form = forms[trim.model]
    set(
      offset, lean * 0.034,
      (sedan ? form.h(cabin.y) : cabin.y) * k - c.height * 0.5 - (sedan ? c.stage * (dent ? 0.017 : 0.047) : 0),
      (sedan ? form.z(cabin.z) : cabin.z) - dent * 0.08,
    )
    rotate(q, offset, offset)
    mount.place(
      c.position, offset, cabin.width * form.span, cabin.height * form.rise * k,
      cabin.length * form.run - (sedan ? c.stage * (dent ? 0.13 : 0.27) : 0),
      lean ? quatMul(q, axisAngle(Z, lean * 0.071, this.turn), this.turn) : dent ? q : undefined,
    )
    const extended = near && (trim.model === Coach.Estate || trim.model === Coach.Liftback)
    const frame = extended ? this.longRoof : kit
    const glass = near ? frame.glass : this.windows[c.type]
    const occupied = !c.stage && c.scorch !== 2
    mount.stampAt(
      glass, near ? glass.count : slot, glazingColor(c, tint),
      occupied ? Material.Glass : Material.Rubber,
      occupied ? cabinTag(c, extended) : 0,
    )
    if (near) {
      mount.stamp(frame.seals, rubber, Material.Rubber)
      if (!c.stage) mount.stamp(frame.crown, trim.roof, Material.Paint)
    }
  }

  private wreck(c: CarPose, q: Quat, trim: Trim, tint: number) {
    const kit = this.folded[4 + c.buckle * 3 + c.struckSide]
    const k = c.height / specs[Vehicle.Sedan].height
    const shell = shells[Vehicle.Sedan]
    const offset = rotate(q, set(this.point, 0, shell.y * k - c.height / 2, shell.z), this.point)
    const mount = this.mount
    mount.place(c.position, offset, shell.width, shell.height * k, shell.length, q)
    mount.stamp(kit.body, trim.coat, Material.Paint)
    mount.stamp(kit.dark, c.dust && !c.scorch ? 0x49443c : black, Material.Rubber)
    mount.stamp(kit.steel, c.scorch ? 0x756c61 : 0xaba393, Material.Metal)

    const form = forms[trim.model]
    const cabin = cabins[Vehicle.Sedan]
    const extended = trim.model === Coach.Estate || trim.model === Coach.Liftback
    // Extend the collapsed cage from the cowl, never from the rear axle.
    const extension = extended ? 0.28 * form.run : 0
    set(offset, 0, form.h(cabin.y) * k - c.height / 2, form.z(cabin.z) + extension / 2)
    rotate(q, offset, offset)
    mount.place(
      c.position, offset, cabin.width * form.span, cabin.height * form.rise * k,
      cabin.length * form.run + extension, q,
    )
    mount.stamp(kit.crown, trim.roof, Material.Paint)
    mount.stamp(kit.seals, rubber, Material.Rubber)
    mount.stamp(kit.glass, glazingColor(c, tint, true),
      c.scorch === 2 ? Material.Rubber : Material.Glass, extended ? -0.125 : 0)
    mount.stamp(kit.chips, c.scorch === 2 ? 0x7b7569 : c.dust ? 0xa9a595 : 0xb6d7d2, Material.Metal)
  }

  private canopy(c: CarPose, q: Quat, model: Coach, tint: number) {
    const form = forms[model]
    const k = c.height / specs[c.type].height
    const local = set(
      this.point,
      0,
      form.h(1.446) * k - c.height * 0.5,
      form.z(0.17),
    )
    rotate(q, local, local)
    this.mount.place(c.position, local, 1.09, 0.082 * form.rise * k, 0.84, q)
    this.mount.stamp(this.sunroofs, glazingColor(c, tint),
      c.scorch === 2 ? Material.Rubber : Material.Glass)
  }

  private wheels(c: CarPose, tier: Tier, model: Coach) {
    const { width, tire, axles } = specs[c.type]
    const radius = Math.min(tire, c.height * 0.42)
    const tires = tier === Tier.Tread ? this.tires : this.roadTires
    const curve = c.stage ? 0 : (c.curvature ?? 0)
    const track = width / 2 - tire * trackInset
    const cast =
      c.type === Vehicle.Sedan &&
      model !== Coach.Cab &&
      model !== Coach.Rack &&
      model !== Coach.Vinyl
    const rims = tier === Tier.Close ? this.roadRims : cast ? this.rims : this.pressed
    const alloy = c.stage || c.scorch ? 0x786f62 : c.dust ? 0x9b907d : cast ? 0xbfc3bf : 0x989992
    const tread =
      c.wet || c.scorch ? rubber : c.dust === 2 ? 0x504a40 : c.dust ? 0x38352f : 0x242426
    const mount = this.mount
    const brake = c.scorch ? soot : c.wet ? 0x64666a : c.dust ? 0x756755 : 0x737578
    axisAngle(X, -c.wheel, this.roll)
    for (const z of axles) {
      for (let s = -1; s <= 1; s += 2) {
        const bent = c.stage && (!c.struckSide || s === c.struckSide) &&
          (c.buckle ? z * c.buckle > 0 : s === c.struckSide)
        const flat = bent && c.stage === 2
        const angle = bent ? (flat ? brokenCamber : 0.24) : 0
        const r = flat ? tire : radius
        let wheel = c.rotation
        let height = radius
        if (angle) {
          wheel = quatMul(c.rotation, axisAngle(Z, s * angle, this.axle), this.axle)
          if (flat) height = flatSupport * tire
          else {
            const a = r * Math.cos(angle), b = tire * Math.sin(angle)
            height = 0
            for (const p of gear.support) height = Math.max(height, a * p[1] + b * p[0])
          }
        } else if (curve && z === axles[0]) {
          // Ackermann steering about the local kingpins, before roll.
          // The tanker steers on its tractor wheelbase, not the trailer.
          const tangent = (curve * (axles[1] - z)) / Math.max(0.1, 1 - s * track * curve)
          const lock = Math.max(-0.51, Math.min(0.51, Math.atan(tangent)))
          wheel = quatMul(c.rotation, axisAngle(Y, -lock, this.axle), this.axle)
        }
        const setback = bent ? c.buckle * c.stage * knuckleSlip : 0
        const offset = set(this.point, s * (track + (bent ? 0.067 : 0)), height - 0.5 * c.height, z - setback)
        rotate(c.rotation, offset, offset)
        const side = s < 0 ? quatMul(wheel, leftWheel, this.face) : wheel
        mount.place(c.position, offset, tire, r, r, side)
        mount.stamp(flat ? this.flats : tires, tread, Material.Rubber)
        const spin = quatMul(wheel, this.roll, this.turn)
        if (s < 0) quatMul(spin, leftWheel, spin)
        normalizeQuat(spin, mount.rotation)
        mount.stamp(rims, bent ? 0x60584e : alloy, Material.Metal)
        if (tier !== Tier.Close) mount.stamp(this.brakes, brake, Material.Metal)
      }
    }
  }

  protected begin(): void {
    for (const batch of this.detail) batch.clear()
    this.slots.fill(0)
    this.serial.fill(0)
  }

  protected emit(
    out: Batch | undefined,
    c: CarPose,
    tint: number,
    tier: Tier,
    dark: number,
    slot: number,
    updateShell: boolean,
    liveIndex = -1,
  ): void {
    const q = c.dive
      ? quatMul(c.rotation, axisAngle(X, c.dive, this.sprung), this.sprung)
      : c.rotation
    const near = tier >= Tier.Close
    const live = !c.parked && !c.stage && c.scorch !== 2 && !c.wet
    const head = live ? headGain(c, dark) : 0
    const tail = live ? tailGain(c, dark) : 0
    const model = coachwork(c, tint)
    // Keep the full paint and strike-zone keys; add the coach above
    // both LOD ranges, never inside the truncated bitwise fields.
    const finishKey =
      c.paint | (c.type << 24) | (c.stage << 26) | (+c.parked << 28) | (c.scorch << 29)
    const key =
      finishKey +
      (9 * c.dust + 3 * c.buckle + c.struckSide + (near ? 32 : 0) + model * 64) * 0x80000000
    // Most vehicles keep their pressing between frames. Keep one pointer
    // per live slot, never pin a template from the bounded playback cache.
    const liveFrame = liveIndex >= 0
    let trim = liveFrame ? this.fitted[liveIndex] : undefined
    if (trim?.key !== key) {
      trim = this.trims.get(key)
      if (!trim) {
        if (!liveFrame && this.trims.size === FILM_TRIMS)
          this.trims.delete(this.trims.keys().next().value!)
        trim = new Trim(c, near, model, key)
        this.trims.set(key, trim)
      }
      if (liveFrame) this.fitted[liveIndex] = trim
    }
    if (near) {
      if (c.stage && c.type === Vehicle.Sedan) this.wreck(c, q, trim, tint)
      else this.place(c, q, slot, tint, head, tail, trim)
      this.wheels(c, tier, model)
    } else if (updateShell) this.place(c, q, slot, tint, head, tail, trim)
    if (liveFrame && !c.stage && model === Coach.Sliding) this.canopy(c, q, model, tint)
    if (!out) return
    // Preserve all four lenses beyond wheel LOD in low light. Only edit
    // the newly appended copy; coats of the same colour share a trim.
    const far = (dark || c.brake || c.flash || c.dipper) && live ? trim.lit : trim.far
    const n = tier >= Tier.Mirrors ? trim.count : tier === Tier.Street ? trim.mid : far
    const start = out.count
    // An intact distant sedan has only aligned boxes before the axles.
    // Reuse the cabin's full-precision sprung rotation on a shell update.
    if (tier === Tier.Distant && !c.stage && c.type === Vehicle.Sedan) {
      const unit = updateShell ? this.mount.rotation : normalizeQuat(q, this.turn)
      out.appendAlignedBoxes(trim, c.position, unit, n)
    } else if (!c.dive || n <= trim.lit) out.appendTransformed(trim, c.position, q, 0, n)
    else {
      out.appendTransformed(trim, c.position, q, 0, trim.lit)
      out.appendTransformed(trim, c.position, c.rotation, trim.lit, trim.gearEnd - trim.lit)
      out.appendTransformed(trim, c.position, q, trim.gearEnd, n - trim.gearEnd)
    }
    // The template can serve a whole queue of identical vans. Issue
    // the plate on the copy, never on a tier-dependent slot or a mesh.
    if (trim.plate >= 0 && trim.plate < n) {
      const order = (tint << 2) | c.type
      out.data[(start + trim.plate) * INSTANCE_WORDS + 3] =
        MachineFinish.Registration - (order & 4095) / 65536
    }
    if (near) {
      if ((c.brake || c.flash) && trim.lit > trim.rear) out.data[(start + trim.rear) * INSTANCE_WORDS + 3] = tail
      return
    }
    if (live && n >= trim.lit) {
      const light = (start + trim.rear) * INSTANCE_WORDS + 3
      out.data[light] = out.data[light + INSTANCE_WORDS] = tail
      out.data[light + 2 * INSTANCE_WORDS] = out.data[light + 3 * INSTANCE_WORDS] = head
      if (c.flash && c.brake && tier >= Tier.Mirrors) {
        const lamp = (start + trim.hazard) * INSTANCE_WORDS + 3
        out.data[lamp] = out.data[lamp + INSTANCE_WORDS] = 6.8
      }
    }
    if (tier !== Tier.Spokes) return
    const spec = specs[c.type]
    const turn = quatMul(c.rotation, axisAngle(X, -c.wheel, this.turn), this.turn)
    for (const z of spec.axles) {
      for (let s = -1; s <= 1; s += 2) {
        const p = set(
          this.point,
          s * (spec.width * 0.5 + spec.tire * (0.36 - trackInset) + 0.018),
          spec.tire - c.height * 0.5,
          z,
        )
        rotate(c.rotation, p, p)
        const x = p.x + c.position.x,
          y = p.y + c.position.y,
          az = p.z + c.position.z
        out.rotatedBox(x, y, az, 0.012, spec.tire * 0.98, 0.05, turn, 0x484e52, Material.Metal)
        out.rotatedBox(x, y, az, 0.014, 0.053, spec.tire * 0.98, turn, 0x484e52, Material.Metal)
      }
    }
  }

  protected finish(): void {
    for (let i = 0; i < shells.length; i++) {
      const n = this.slots[i]
      if (this.bodies[i].count === n) continue
      this.bodies[i].count = this.windows[i].count = n
      this.bodies[i].touch()
      this.windows[i].touch()
    }
  }
}

// Permanent buckets with compact live prefixes. Revision-cached distant
// records remain untouched unless a tier crossing actually shifts a slot.
export class Cars extends Bodywork {
  private readonly revisions: number[] = []
  private readonly previous: number[] = []

  draw(frame: DrawFrame, fleet: readonly CarPose[]): void {
    let first = frame.retained.indexOf(this.batches[0])
    if (first < 0) {
      first = frame.retained.length
      frame.retained.push(...this.batches)
    }
    this.begin()
    const take = beginCars(frame, first, fleet.length)
    const focal = 540 / Math.tan(frame.camera.fovY * 0.5)
    const dark = darkness(frame)
    const sources = startLamps(frame, focal, dark)
    for (let i = 0; i < fleet.length; i++) {
      const c = fleet[i]
      const d2 = distanceSq(frame.camera.eye, c.position)
      const tier = level(c, d2, focal, this.previous[i] === -1)
      sources.offer(c, d2)
      const slot = tier >= Tier.Close ? -1 : this.slots[c.type]++
      const update = this.revisions[i] !== c.revision || this.previous[i] !== slot
      this.emit(frame.dynamic, c, this.serial[c.type]++, tier, dark, slot, update, i)
      this.previous[i] = slot
      this.revisions[i] = c.revision
      take.store(i, c, tier, frame.dynamic.count)
    }
    this.finish()
  }
}

interface FilmPage extends Pick<Batch, 'words' | 'count'> {
  bind(batch: Batch, scratch?: Batch): Batch
}

export class CarPlayback extends Bodywork {
  readonly dynamic = new Batch(0)
  private readonly sourceSlots = new Uint32Array(shells.length)
  private cockpit?: Cockpit
  private seatStart = 0
  private seatFinish = 0
  private seatTime = -1
  private openRoof = false
  private tiers = new Uint8Array(0)
  private readonly car = {
    type: Vehicle.Sedan,
    paint: 0,
    position: v3(),
    rotation: quat(),
    wheel: 0,
    curvature: 0,
    dive: 0,
    glance: 0,
    dipper: 0,
    dust: 0,
    stage: 0,
    scorch: 0,
    buckle: 0,
    struckSide: 0,
    height: 0,
    brake: false,
    flash: 0,
    parked: false,
    wet: false,
    revision: 0,
  }
  active?: CarTake
  dynamicChanged = false
  meshesChanged = false

  // Allow for doubling on growth of the dynamic stream, up to 128 trim
  // records per vehicle and all retained makes (including both wheel sets).
  // The template cache is bounded independently of the length of the reel.
  static allowance(count: number, dynamic: number): number {
    return 1024 * 1024 + 2 * INSTANCE_WORDS * 4 * (dynamic + 216 * count)
  }

  get bytes(): number {
    let bytes = this.dynamic.words.byteLength + this.tiers.byteLength
    if (this.cockpit) bytes += this.cockpit.words.byteLength
    for (const batch of this.batches) bytes += batch.words.byteLength
    for (const trim of this.trims.values()) bytes += trim.words.byteLength
    return bytes
  }

  private copyRun(src: FilmPage, from: number, to: number): void {
    if (to === from) return
    const out = this.dynamic
    const end = out.count + to - from
    out.reserve(end)
    out.words.set(
      src.words.subarray(from * INSTANCE_WORDS, to * INSTANCE_WORDS),
      out.count * INSTANCE_WORDS,
    )
    out.count = end
  }

  // The sliding light is the only accessory on its own, non-LOD plate.
  // Bind its compacted prefix here; an ordinary cut must put the original
  // plate back even if no other car has changed tier on this exposure.
  private roof(frame: DrawFrame, take: CarTake, pages: readonly FilmPage[], omit: number): void {
    const scratch = this.batches[this.batches.length - 1]
    const index = take.first + this.batches.length - 1
    const page = pages[index + 1]
    this.openRoof = omit >= 0
    if (this.openRoof) {
      const src = page.words
      scratch.reserve(page.count - 1)
      for (let i = 0; i < page.count; i++) {
        if (i === omit) continue
        const start = scratch.count++ * INSTANCE_WORDS
        for (let j = 0; j < INSTANCE_WORDS; j++)
          scratch.words[start + j] = src[i * INSTANCE_WORDS + j]
      }
      scratch.touch()
    }
    page.bind(frame.retained[index], this.openRoof ? scratch : undefined)
  }

  // Return false when a held exposure and moving eye still need the exact
  // same geometry. In particular, don't dirty GPU pages during slow motion.
  project(frame: DrawFrame, take: CarTake, pages: readonly FilmPage[]): boolean {
    const c = this.car
    const cab = frame.camera.cab
    // A distinct projection, not a distance tier. Switching to/from it is
    // a cut even if every car, including this one, was already at tread LOD.
    const interior = Tier.Tread + 1
    if (this.tiers.length < take.count) this.tiers = new Uint8Array(take.count)
    const focal = 540 / Math.tan(frame.camera.fovY * 0.5)
    const dark = darkness(frame)
    const sources = startLamps(frame, focal, dark)
    let changed = this.active !== take
    let dynamic = false
    let meshes = false
    for (let i = 0; i < take.count; i++) {
      const old = take.read(i, c)
      const occupied = i === cab?.index && c.type === Vehicle.Sedan ? cab : undefined
      const d2 = distanceSq(frame.camera.eye, (occupied ?? c).position)
      sources.offer(c, d2, occupied)
      const tier = occupied ? interior : level(c, d2, focal, old >= Tier.Close)
      if (tier !== this.tiers[i]) changed = true
      this.tiers[i] = tier
      if (tier === old) continue
      if (tier >= Tier.Close || old >= Tier.Close) meshes = true
      if (tier === interior || tier < Tier.Close || old < Tier.Close) dynamic = true
    }
    if (!changed) {
      if (cab && cab.time !== this.seatTime) {
        // Only the cabin moved between exposures. Rewrite its fixed span
        // in the already-bound scratch; don't copy traffic or rebind the
        // meshes for a subframe. A dent can resize it only on a new take.
        const out = frame.dynamic, end = out.count
        out.count = this.seatStart
        this.cockpit!.draw(out, cab, this.seatFinish)
        out.count = end
        out.touch()
        this.seatTime = cab.time
      }
      return false
    }
    this.active = take
    this.dynamicChanged = dynamic
    this.meshesChanged = meshes
    if (!dynamic && !meshes) {
      if (this.openRoof) this.roof(frame, take, pages, -1)
      return true
    }

    this.begin()
    let sliding = 0, omit = -1
    this.sourceSlots.fill(0)
    const out = this.dynamic
    out.clear()
    if (dynamic) out.reserve(pages[0].count)
    if (meshes) {
      for (let i = 0; i < shells.length * 2; i++) this.batches[i].clear()
    }
    // Splice in place of each changed run. Unchanged vehicles, plus the
    // unrelated prefix and suffix, travel in contiguous word-for-word runs.
    let from = 0
    for (let i = 0; i < take.count; i++) {
      const old = take.read(i, c)
      const tier = this.tiers[i]
      const tint = this.serial[c.type]++
      if (cab && i <= cab.index && !c.stage && coachwork(c, tint) === Coach.Sliding) {
        if (i === cab.index) omit = sliding
        sliding++
      }
      const slot = tier >= Tier.Close ? -1 : this.slots[c.type]++
      if (meshes && old < Tier.Close) {
        const source = this.sourceSlots[c.type]++
        if (slot >= 0) {
          // Retained low shells don't depend on the lens. Compact their
          // recorded slots around promotions without recomposing any poses.
          for (let j = 2 * c.type; j < 2 * c.type + 2; j++) {
            const batch = this.batches[j]
            const words = pages[take.first + 1 + j].words
            batch.reserve(slot + 1)
            for (let k = 0; k < INSTANCE_WORDS; k++)
              batch.words[slot * INSTANCE_WORDS + k] = words[source * INSTANCE_WORDS + k]
            batch.count = slot + 1
          }
        }
      }
      if (tier === old && (!meshes || tier < Tier.Close)) continue
      if (dynamic) {
        this.copyRun(pages[0], from, i ? take.end(i - 1) : take.start)
        from = take.end(i)
      }
      if (tier === interior && cab) {
        this.seatStart = out.count
        this.seatFinish = finish(c)
        this.seatTime = cab.time
        this.cockpit ??= new Cockpit()
        this.cockpit.draw(out, cab, this.seatFinish)
      } else this.emit(dynamic ? out : undefined, c, tint, tier, dark, slot, old >= Tier.Close)
    }
    if (omit >= 0 || this.openRoof) this.roof(frame, take, pages, omit)
    if (dynamic) this.copyRun(pages[0], from, pages[0].count)
    return true
  }
}
