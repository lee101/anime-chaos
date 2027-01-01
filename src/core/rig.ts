import { bindDigits } from './digits'
import { bucklers, flutes, handFolds, lips, type Margins } from './relief'

// BWT1 vertices: position, normal, UV, tangent (including handedness),
// uint8x4 joints, unorm8x4 weights, float mask, float dorsal order.
// UV.x >= 0 addresses the baked maps. Negative charts: -0.75 gular folds,
// -1 gums, -2 teeth, -3 cornea, -4 lid, -5 armour. Mask/order store local
// coordinates or enamel age/rise. UV.y is radius, course or growth.
export const RIG_VERTEX_STRIDE = 64

export interface Rig {
  readonly id: string
  readonly vertexCount: number
  readonly indexCount: number
  readonly boneCount: number
  /** Full joint tree when additional hinges are fitted to the baked skeleton. */
  readonly parents?: Int8Array
  /** Load-bearing prefix, including armour but not the thin hand coating. */
  readonly contactVertexCount?: number
  readonly contactIndexCount?: number
  /** Rest-space XYZ metres at 3 * bone, not offsets relative to the parent. */
  readonly pivots: Float32Array<ArrayBuffer>
  readonly vertices: Uint8Array<ArrayBuffer>
  readonly indices: Uint32Array<ArrayBuffer>
  readonly colorUrl: string
  readonly normalUrl: string
  readonly ormUrl: string
}

// All three baked skeletons have this order. Upper arms rotate at the
// shoulders, forearms at the elbows, claws at the wrists. Left is local -X.
export enum Bone {
  Pelvis,
  Spine,
  Chest,
  Neck,
  Nape,
  Head,
  Jaw,
  LeftUpperArm,
  LeftForearm,
  LeftClaw,
  RightUpperArm,
  RightForearm,
  RightClaw,
  LeftThigh,
  LeftShin,
  LeftFoot,
  LeftToes,
  RightThigh,
  RightShin,
  RightFoot,
  RightToes,
  Tail0,
  Tail1,
  Tail2,
  Tail3,
  Tail4,
  Tail5,
  Tail6,
  Tail7,
  Tail8,
  Tail9,
  Paddle,
}

const B = Bone

/** Parent before child. Compose posed pivot frames, then translate each by
 * its negative rest pivot to obtain the final world-space skin matrices. */
export const PARENTS = new Int8Array([
  -1,
  B.Pelvis,
  B.Spine,
  B.Chest,
  B.Neck,
  B.Nape,
  B.Head,
  B.Chest,
  B.LeftUpperArm,
  B.LeftForearm,
  B.Chest,
  B.RightUpperArm,
  B.RightForearm,
  B.Pelvis,
  B.LeftThigh,
  B.LeftShin,
  B.LeftFoot,
  B.Pelvis,
  B.RightThigh,
  B.RightShin,
  B.RightFoot,
  B.Pelvis,
  B.Tail0,
  B.Tail1,
  B.Tail2,
  B.Tail3,
  B.Tail4,
  B.Tail5,
  B.Tail6,
  B.Tail7,
  B.Tail8,
  B.Tail9,
])

/** Transform by the Head skin matrix, not the opening Jaw. */
export const VESPER_MOUTH = { x: 0, y: 50.9, z: -8.15 } as const

// The pale arris on the shoulder sail, outside the horn's return. A ram's
// triangular horn sheath: broad inner face, two growth checks on the long
// outer face, and a narrow, upturned end that turns back inboard.
const sails: Margins = {
  depth: 48,
  limit: 56,
  section: [
    [0, -0.57],
    [0.84, -0.21],
    [1, 0.12],
    [0.64, 0.47],
    [0.62, 0.58],
    [0.24, 0.93],
    [0.06, 1],
    [-0.11, 0.94],
    [-0.58, 0.38],
    [-1, 0.13],
    [-0.94, -0.19],
  ],
  paths: [
    [
      [7.36, 1.05, 0, -0.12, 0],
      [7.61, 1.62, 0.48, 0.32, 0.09],
      [7.98, 2.31, 0.84, 0.75, 0.28],
      [8.47, 3.12, 1.04, 1.03, 0.42],
      [8.68, 3.48, 0.89, 0.91, 0.48],
      [8.83, 3.75, 1.06, 1.17, 0.49],
      [9.33, 4.61, 1.12, 1.42, 0.62],
      [9.96, 5.64, 1.03, 1.58, 0.75],
      [10.12, 5.93, 0.84, 1.43, 0.73],
      [10.26, 6.21, 0.97, 1.67, 0.68],
      [10.76, 7.13, 0.86, 1.61, 0.57, 0.22, 0.11],
      [11.23, 7.97, 0.67, 1.27, 0.35, 0.62, 0.44],
      [11.57, 8.68, 0.43, 0.86, 0.06, 1.07, 0.98],
      [11.79, 9.04, 0.22, 0.41, -0.22, 1.59, 1.76],
      [11.92, 9.26, 0, 0.13, -0.64, 1.96, 2.62],
    ],
  ],
}

// Crocodilian osteoderms on the shoulder shield. Low sutured foot, two
// bevels on the eccentric keel. The high central plate runs out between
// the outer fault blocks, well clear of the open bores at |X| <= 8.
const shields: Margins = {
  depth: 36,
  limit: 58,
  section: [
    [0, -0.65],
    [0.93, -0.37],
    [1, 0.14],
    [0.82, 0.29],
    [0.51, 0.37],
    [0.28, 0.86],
    [0.15, 1],
    [-0.12, 0.95],
    [-0.34, 0.56],
    [-0.84, 0.24],
    [-1, -0.12],
  ],
  paths: [
    [
      [13.84, -18.6, 0, -0.2, 0],
      [14.35, -17.7, 0.98, 0.76, 0.14],
      [15.03, -16.4, 1.63, 1.33, 0.47],
      [15.81, -15.1, 1.91, 1.68, 0.63],
      [16.37, -14.2, 1.73, 1.76, 0.76],
      [16.69, -13.5, 1.32, 2.19, 0.91, 0.29],
      [16.94, -12.8, 0.83, 1.98, 0.61, 0.68],
      [17.04, -12.4, 0, 0.48, 0.25, 0.85],
    ],
    [
      [16.28, -13.2, 0, -0.11, 0],
      [16.55, -12.1, 1.33, 0.84, 0.21],
      [16.89, -10.8, 1.94, 1.51, 0.35],
      [17.26, -9.3, 2.13, 2.06, 0.64],
      [17.43, -8.4, 2.02, 2.51, 0.91],
      [17.51, -7.6, 1.68, 2.34, 0.93, 0.28],
      [17.46, -6.8, 1.57, 2.76, 0.85, 0.72],
      [17.32, -6.2, 1.23, 2.83, 0.66, 1.27, 0.14],
      [17.09, -5.8, 0.66, 1.88, 0.42, 1.52, 0.42],
      [16.98, -5.5, 0, 0.98, 0.21, 1.75],
    ],
    [
      [18.4, -15.1, 0, -0.31, 0],
      [19.1, -14.5, 0.86, 0.71, 0.05],
      [19.8, -13.4, 1.34, 1.12, 0.36],
      [20.3, -12.4, 1.49, 1.58, 0.63],
      [20.6, -11.3, 1.42, 1.71, 0.96, 0.15],
      [20.7, -10.5, 1.07, 1.94, 1.12, 0.61],
      [20.6, -9.9, 0.58, 1.46, 0.89, 0.94],
      [20.4, -9.4, 0, 0.23, 0.33, 1.15],
    ],
  ],
}

// Continue the ivory side of three arches beyond the whorl bake. Like
// abalone shell the thick old edge rolls underneath a thin flared lip.
// Leave the blue hollow and the lateral resonator behind each arch open.
const scallops: Margins = {
  rear: true,
  depth: 3,
  limit: 19,
  section: [
    [0, -0.52],
    [0.79, -0.23],
    [0.97, 0.22],
    [0.91, 0.46],
    [0.68, 0.69],
    [0.24, 0.91],
    [-0.18, 1],
    [-0.62, 0.96],
    [-0.94, 0.81],
    [-1, 0.61],
    [-0.86, 0.48],
    [-0.53, 0.42],
    [-0.48, 0.27],
    [-0.61, 0.05],
  ],
  paths: [
    [
      [7.58, 60.12, 0, -0.08, 0],
      [8.04, 60.19, 0.44, 0.68, 0.04],
      [8.53, 60.22, 0.71, 1.09, 0.19],
      [9.01, 60.15, 0.87, 1.31, 0.46, 0.1],
      [9.42, 60.04, 0.97, 1.26, 0.67, 0.34, 0.14],
      [9.66, 59.87, 0.83, 1.17, 0.54, 0.79, 0.37],
      [9.84, 59.62, 0.62, 0.83, 0.19, 1.25, 0.56],
      [9.95, 59.38, 0.39, 0.52, -0.14, 1.49, 0.58],
      [10.02, 59.18, 0, 0.48, -0.35, 1.54],
    ],
    [
      [8.61, 55.78, 0, -0.1, 0],
      [9.12, 55.89, 0.57, 0.83, 0.09],
      [9.78, 55.87, 0.89, 1.22, 0.21],
      [10.39, 55.74, 1.03, 1.44, 0.46],
      [10.91, 55.54, 1.16, 1.57, 0.52, 0.21, 0.09],
      [11.26, 55.31, 1.22, 1.54, 0.41, 0.68, 0.31],
      [11.54, 55.04, 1.06, 1.26, 0.28, 1.27, 0.73],
      [11.71, 54.72, 0.82, 1.02, -0.07, 1.89, 0.95],
      [11.78, 54.48, 0.58, 0.72, -0.34, 2.26, 1.04],
      [11.8, 54.21, 0, 0.72, -0.68, 2.47],
    ],
    [
      [7.19, 52.06, 0, -0.12, 0],
      [7.78, 52.04, 0.39, 0.56, 0.11],
      [8.39, 51.93, 0.68, 0.93, 0.29],
      [9.02, 51.64, 0.83, 1.23, 0.38],
      [9.56, 51.28, 0.89, 1.28, 0.34, 0.18],
      [10.02, 50.84, 0.88, 1.13, 0.21, 0.47, 0.23],
      [10.38, 50.33, 0.72, 0.93, 0.07, 0.93, 0.47],
      [10.62, 49.91, 0.44, 0.71, -0.28, 1.31, 0.58],
      [10.75, 49.56, 0, 0.64, -0.58, 1.48],
    ],
  ],
}

const stride = RIG_VERTEX_STRIDE / 4
const fittings: Record<string, readonly Margins[]> = {
  vesper: [sails, lips],
  caldera: [shields, bucklers],
  nacre: [scallops, flutes],
}

class Seat {
  z = -Infinity
  a = 0
  b = 0
  c = 0
  s = 0
  t = 0

  constructor(readonly x: number, readonly y: number, readonly lift = 0) {}
}

function project(rig: Rig, f: Float32Array, plan: Margins) {
  const axis = rig.id === 'nacre' ? 0.23 : 0
  const strips = []
  for (const side of [-1, 1]) {
    for (const path of plan.paths) {
      const seats = path.map((cut) => new Seat(axis + side * cut[0], cut[1]))
      strips.push({ side, seats, plan, path })
    }
  }
  cast(rig, f, strips, plan.rear ? 1 : 2, axis, plan.depth, plan.limit)

  // Keep a whole connected exposure or none of it. Don't bridge a hole in
  // a sail or follow an unsupported end down onto the upper arm.
  return strips.filter(({ seats }) =>
    seats.every((r, i) => {
      if (!Number.isFinite(r.z)) return false
      if (!i) return true
      const p = seats[i - 1]
      return Math.abs(p.z - r.z) < 1.1 + 2 * Math.hypot(p.x - r.x, p.y - r.y)
    }),
  )
}

function cast(
  rig: Rig, f: Float32Array, strips: { seats: Seat[] }[], v: number, axis: number,
  depth: number, limit: number, hand = false,
) {
  const d = 3 - v
  let minX = Infinity,
    maxX = 0,
    minV = Infinity,
    maxV = -Infinity
  for (const { seats } of strips) for (const r of seats) {
    minX = Math.min(minX, Math.abs(r.x - axis))
    maxX = Math.max(maxX, Math.abs(r.x - axis))
    minV = Math.min(minV, r.y)
    maxV = Math.max(maxV, r.y)
  }

  // Bin by metre and flank. The palm is denser than the spine; split
  // those rows again so a short nail edge never scans a whole knuckle.
  const pitch = hand ? 3 : 1
  const count = Math.floor((maxV - minV) * pitch) + 1
  const rows = Array.from({ length: 2 * count }, (): Seat[] => [])
  for (const { seats } of strips) for (const r of seats) {
    rows[Math.floor((r.y - minV) * pitch) + (r.x < axis ? 0 : count)].push(r)
  }

  // Intersect all the traces in a single pass. Use the original hide only:
  // a nearer vane, eye or buttress has no bearing on the attachment.
  for (let i = 0; i < rig.indexCount; i += 3) {
    const a = rig.indices[i] * stride,
      b = rig.indices[i + 1] * stride,
      c = rig.indices[i + 2] * stride
    if (hand) {
      const bone = rig.vertices[a * 4 + 48]
      if (bone !== B.LeftClaw && bone !== B.RightClaw) continue
    } else if (
      Math.max(f[a + d], f[b + d], f[c + d]) < depth ||
      Math.min(f[a + d], f[b + d], f[c + d]) > limit
    ) continue
    const y = f[a + v],
      lo = Math.min(y, f[b + v], f[c + v]),
      hi = Math.max(y, f[b + v], f[c + v])
    if (hi < minV || lo > maxV || f[a + 6] < 0 || f[b + 6] < 0 || f[c + 6] < 0) continue
    const x = f[a],
      left = Math.min(x, f[b], f[c]),
      right = Math.max(x, f[b], f[c])
    if (left > axis + maxX || right < axis - maxX || (left > axis - minX && right < axis + minX))
      continue
    const bx = f[b] - x,
      by = f[b + v] - y,
      cx = f[c] - x,
      cy = f[c + v] - y
    const det = bx * cy - by * cx
    if (Math.abs(det) < 1e-9) continue
    const first = Math.max(0, Math.floor((lo - minV) * pitch)) + (left < axis ? 0 : count)
    const last = Math.min(count - 1, Math.floor((hi - minV) * pitch)) + (right < axis ? 0 : count)
    for (let row = first; row <= last; row++) {
      for (const r of rows[row]) {
        if (r.x < left || r.x > right || r.y < lo || r.y > hi) continue
        const s = ((r.x - x) * cy - (r.y - y) * cx) / det
        const t = ((r.y - y) * bx - (r.x - x) * by) / det
        if (s < 0 || t < 0 || s + t > 1) continue
        const z = (1 - s - t) * f[a + d] + s * f[b + d] + t * f[c + d]
        const distance = hand ? -z : z
        if (distance <= r.z || distance < depth || distance > limit) continue
        r.z = distance
        r.a = a
        r.b = b
        r.c = c
        r.s = s
        r.t = t
      }
    }
  }
}

// A turned lip with a broad worn plane and a much steeper return. Project
// every rail, not only the centreline: the host facets can be a metre
// across, while the entire relief fits inside the 6 cm material band.
const roll = [[-1, -0.036], [-0.72, 0.025], [0.04, 0.041], [0.67, 0.037], [1, -0.036]]

function coat(rig: Rig, f: Float32Array, sole: boolean) {
  const folds = []
  for (const side of [-1, 1]) {
    for (const [grain, width, x, y, cx, cy, endX, endY] of handFolds(rig.id, side, sole)) {
      const dx = endX - x, dy = endY - y
      const length = Math.hypot(dx, dy)
      const steps = Math.ceil(length / (sole ? 0.23 : 0.17))
      const seats = []
      const chip = 0.49 + 0.23 * Math.sin(cx + side * y)
      for (let i = 0; i <= steps; i++) {
        const u = i / steps, t = 1 - u
        const px = t * t * x + 2 * t * u * cx + u * u * endX
        const py = t * t * y + 2 * t * u * cy + u * u * endY
        const notch = Math.max(0, 1 - Math.abs(u - chip) * 8)
        const taper = Math.sqrt(4 * u * t)
        const w = width * (0.16 + taper * (0.98 - 0.31 * u))
        for (const [a, h] of roll) {
          const offset = w * (a - 0.42 * notch * (1 + a)) / length
          const lift = h > 0 ? h * taper * (1 - 0.77 * notch) - 0.033 * (1 - taper) : h
          seats.push(new Seat(side * (px - dy * offset), py + dx * offset, lift))
        }
      }
      folds.push({ side, grain, seats, steps, sole })
    }
  }
  cast(rig, f, folds, sole ? 2 : 1, 0, -Infinity, Infinity, true)
  // No extension onto the other tine or the bending cuff. Every supporting
  // facet must ride the same rigid hand, including at both buried ends.
  const bytes = rig.vertices
  function anchored(p: number, bone: Bone) {
    return bytes[p * 4 + 48] === bone && bytes[p * 4 + 52] === 255
  }
  return folds.filter(({ side, seats }) => {
    const bone = side < 0 ? B.LeftClaw : B.RightClaw
    return seats.every((r, i) => {
      if (!Number.isFinite(r.z) || !anchored(r.a, bone) || !anchored(r.b, bone) || !anchored(r.c, bone))
        return false
      if (i % roll.length && Math.abs(r.z - seats[i - 1].z) > 0.35) return false
      return i < roll.length || Math.abs(r.z - seats[i - roll.length].z) < 0.55
    })
  })
}

// Palatal insertion: fraction of the rear gum span and snout length.
// The fan starts at ~0.37 snouts in front of the pivot. Stay on its
// forward side all the way to the cheek or the last pleat turns inside
// out as the mandible opens.
const arch = [
  [0, 0.412], [0.092, 0.376], [0.189, 0.342], [0.287, 0.322],
  [0.346, 0.319], [0.398, 0.319], [0.445, 0.314], [0.49, 0.302],
  [0.539, 0.276], [0.586, 0.243], [0.633, 0.206], [0.684, 0.167],
  [0.744, 0.128], [0.807, 0.096], [0.866, 0.07], [0.94, 0.043],
] as const
// Jaw weight and sagittal section. A recessed notch separates the
// folding palate from the tongue root. Both vanish into the side wall.
const palate = [
  [0, 0], [0.063, -0.006], [0.154, -0.03], [0.24, -0.079],
  [0.365, -0.128], [0.438, -0.183], [0.524, -0.165], [0.62, -0.076],
  [0.735, 0.033], [0.843, 0.079], [0.94, 0.045], [1, 0.012],
] as const

// The deltoid crosses several atlas cuts. Diffuse the arm's pull along
// the actual triangulated hide, not across the air between it and the ribs.
// Only the chest / humerus exchange load; the elbow and hand stay pinned.
function bindShoulders({ id, vertices: v, indices, pivots, vertexCount }: Rig, f: Float32Array) {
  const root = new Int32Array(vertexCount).fill(-1)
  const pull = new Float32Array(vertexCount)
  const weld = new Map<number, number>()
  const band: number[] = []
  for (let i = 0; i < vertexCount; i++) {
    const p = i * stride, start = i * RIG_VERTEX_STRIDE + 48
    const arm = f[p] < 0 ? B.LeftUpperArm : B.RightUpperArm
    let humerus = 0, chest = 0
    for (let j = start; j < start + 4 && v[j + 4]; j++) {
      if (v[j] === arm) humerus = j
      if (v[j] === B.Chest) chest = j
      // The forearm inherits all shoulder motion, even at the cuff.
      if (v[j] === arm || v[j] === arm + 1) pull[i] += v[j + 4]
    }
    if (!humerus || !chest) continue
    const elbow = pivots[3 * arm + 4]
    if (f[p + 1] < elbow + 0.2 * (pivots[3 * arm + 1] - elbow)) continue
    let key = f[p] + 3 * f[p + 1] + 5 * f[p + 2]
    while (weld.has(key)) {
      const q = weld.get(key)! * stride
      if (f[p] === f[q] && f[p + 1] === f[q + 1] && f[p + 2] === f[q + 2]) break
      key++
    }
    if (!weld.has(key)) weld.set(key, i)
    root[i] = weld.get(key)!
    band.push(i, humerus, chest, pull[i])
  }

  // Minimise squared change in pull per metre, so the shortest edges
  // don't have to take the whole turn. Keep just the directed half-edges
  // starting in the blend; single-bone banks are fixed boundary values.
  let count = 0
  for (let k = 0; k < indices.length; k++) if (root[indices[k]] >= 0) count++
  const links = new Float32Array(count * 3)
  const total = new Float32Array(vertexCount)
  const sum = new Float32Array(vertexCount)
  let next = 0
  for (let k = 0; k < indices.length; k++) {
    const i = root[indices[k]]
    if (i < 0) continue
    const other = indices[k % 3 === 2 ? k - 2 : k + 1]
    const j = root[other] < 0 ? other : root[other]
    const a = i * stride, b = j * stride
    const x = f[a] - f[b], y = f[a + 1] - f[b + 1], z = f[a + 2] - f[b + 2]
    const gain = 1 / (x * x + y * y + z * z)
    links[next++] = i
    links[next++] = j
    links[next++] = gain
    total[i] += gain
  }
  for (let pass = 0; pass < 12; pass++) {
    for (let k = 0; k < links.length; k += 3) sum[links[k]] += links[k + 2] * pull[links[k + 1]]
    for (const i of weld.values()) {
      pull[i] += 0.7 * (sum[i] / total[i] - pull[i])
      sum[i] = 0
    }
  }
  // Restore a little rigidity on the two projecting shoulder shells.
  // A partial smoothstep holds each bank without reintroducing a hard
  // join. Caldera's broad web takes the full elastic transition.
  const shell = id === 'caldera' ? 0 : 1 / 3
  for (let k = 0; k < band.length; k += 4) {
    const i = band[k], arm = band[k + 1], chest = band[k + 2]
    const start = i * RIG_VERTEX_STRIDE + 48
    const t = pull[root[i]] / 255
    const load = Math.round(255 * (t + shell * t * (1 - t) * (2 * t - 1)))
    const change = Math.max(1 - v[arm + 4], Math.min(v[chest + 4] - 1, load - band[k + 3]))
    if (!change) continue
    v[arm + 4] += change
    v[chest + 4] -= change
    // Preserve the dominant first link for contact queries and shading.
    for (let j = start + 1; j < start + 4; j++) {
      const joint = v[j], weight = v[j + 4]
      let at = j
      while (at > start && v[at + 3] < weight) {
        v[at] = v[at - 1]
        v[at + 4] = v[at + 3]
        at--
      }
      v[at] = joint
      v[at + 4] = weight
    }
  }
}

function fitMargins(rig: Rig): Rig {
  if (!Object.hasOwn(fittings, rig.id)) return rig
  const plans = fittings[rig.id]
  const f = new Float32Array(rig.vertices.buffer, rig.vertices.byteOffset, rig.vertexCount * stride)
  const spans = plans.flatMap((plan) => project(rig, f, plan))
  if (!spans.length) return rig
  // Projected armour must inherit the relaxed attachment, not its bake.
  bindShoulders(rig, f)
  let vertexCount = rig.vertexCount,
    indexCount = rig.indexCount
  for (const { seats, plan } of spans) {
    const spokes = plan.section.length
    const rings = seats.length - 2
    vertexCount += rings * spokes + 2
    indexCount += rings * spokes * 6
  }
  const contactVertexCount = vertexCount, contactIndexCount = indexCount
  const folds = coat(rig, f, false)
  if (rig.id === 'caldera') folds.push(...coat(rig, f, true))
  for (const { seats, steps } of folds) {
    vertexCount += seats.length
    indexCount += steps * (roll.length - 1) * 6
  }
  const archWidth = 2 * arch.length - 1
  vertexCount += archWidth * palate.length
  indexCount += (archWidth - 1) * (palate.length - 1) * 6
  // Keep the BWT1 layout and copy the two prefixes as bytes. The old
  // response can be collected, including the original 32-pivot view.
  const start = rig.vertices.byteOffset
  const split = start + vertexCount * RIG_VERTEX_STRIDE
  const data = new ArrayBuffer(split + indexCount * 4)
  new Uint8Array(data).set(new Uint8Array(f.buffer, 0, start + f.byteLength))
  const header = new DataView(data, 0, 16)
  header.setUint32(4, vertexCount, true)
  header.setUint32(8, indexCount, true)
  const pivots = new Float32Array(data, 16, rig.pivots.length)
  const vertices = new Uint8Array(data, start, split - start)
  const indices = new Uint32Array(data, split, indexCount)
  indices.set(rig.indices)
  const out = new Float32Array(data, start, vertexCount * stride)
  const packed = new Uint32Array(data, start, out.length)
  let vertex = rig.vertexCount,
    index = rig.indexCount

  // Sum by joint, not slot. Every section is rigid across its width, but
  // follows the actual chest / deltoid blend along the line of attachment.
  const weight = new Float64Array(rig.boneCount)
  function accumulate(a: number, fraction: number) {
    for (let k = a * 4 + 48; k < a * 4 + 52; k++) {
      weight[rig.vertices[k]] += fraction * rig.vertices[k + 4]
    }
  }
  function contact(r: Seat, fraction: number) {
    accumulate(r.a, fraction * (1 - r.s - r.t))
    accumulate(r.b, fraction * r.s)
    accumulate(r.c, fraction * r.t)
  }
  function bind(seats: Seat[], i: number, dest: number, harden: boolean) {
    weight.fill(0)
    if (harden) {
      // A keratin edge follows a broader patch of the hinge than one point.
      // Average in joint space before quantisation, including at both poles.
      contact(seats[Math.max(i - 1, 0)], 0.25)
      contact(seats[i], 0.5)
      contact(seats[Math.min(i + 1, seats.length - 1)], 0.25)
    } else contact(seats[i], 1)
    const p = dest * 4 + 48
    let count = 0
    for (let j = 0; j < weight.length; j++) {
      if (!weight[j]) continue
      let k = 0
      while (k < count && weight[vertices[p + k]] >= weight[j]) k++
      if (k === 4) continue
      count = Math.min(4, count + 1)
      for (let h = count - 1; h > k; h--) vertices[p + h] = vertices[p + h - 1]
      vertices[p + k] = j
    }
    let total = 0
    for (let k = 0; k < count; k++) total += weight[vertices[p + k]]
    let left = 255
    for (let k = count - 1; k > 0; k--) {
      const value = Math.round((255 * weight[vertices[p + k]]) / total)
      vertices[p + 4 + k] = value
      left -= value
    }
    vertices[p + 4] = left
  }

  function sample(r: Seat, field: number) {
    return (1 - r.s - r.t) * f[r.a + field] + r.s * f[r.b + field] + r.t * f[r.c + field]
  }

  for (const { side, seats, plan, path } of spans) {
    const rear = plan.rear
    const v = rear ? 1 : 2
    const d = rear ? 2 : 1
    const spokes = plan.section.length
    const last = seats.length - 1
    const dx = seats[last].x - seats[0].x,
      dy = seats[last].y - seats[0].y
    const length = Math.hypot(dx, dy)
    const ux = dx / length,
      uy = dy / length
    const ax = (rear ? -side : side) * uy,
      ay = (rear ? side : -side) * ux
    const first = vertex
    const end = first + 1 + (last - 1) * spokes
    // Alternate broken and tall free edges between flanks without moving
    // their sockets. The broader basal section is unaffected by wear.
    const harden = plan === lips || plan === bucklers
    const wear = harden ? 0.93 + 0.21 * Math.sin(dx + 1.34 * seats[0].y) : 1
    const maxBank = plan === bucklers ? 0.52 : 0.83
    for (let i = 0; i <= last; i++) {
      const r = seats[i]
      const [, , width, height, cant, reach = 0, lift = 0] = path[i]
      // Recover the cross-slope in the hit's tangent plane. Limit the
      // bank where the free edge rounds under; keep the cuts parallel in
      // projection so the inside of a tight turn cannot fold over itself.
      const nx = sample(r, 3),
        ny = sample(r, 3 + v),
        nz = sample(r, 3 + d)
      const tx = sample(r, 8),
        ty = sample(r, 8 + v),
        tz = sample(r, 8 + d)
      const bx = ny * tz - nz * ty,
        by = nz * tx - nx * tz,
        bz = nx * ty - ny * tx
      const t = ax * tx + ay * ty,
        b = ax * bx + ay * by
      const bank = Math.max(
        -maxBank,
        Math.min(maxBank, (t * tz + b * bz) / Math.max(0.25, t * t + b * b)),
      )
      const pole = i === 0 || i === last
      const base = vertex * stride
      bind(seats, i, base, harden)
      const progress = i / last
      const run = side < 0 ? 0.84 * reach : reach
      const crest = height * (1 + (wear - 1) * progress)
      const seat = r.z + lift * wear
      for (let j = 0; j < (pole ? 1 : spokes); j++) {
        const p = vertex++ * stride
        const a = pole ? 0 : plan.section[j][0]
        const h = pole ? 1 : plan.section[j][1]
        const across = width * a + cant * Math.max(0, h)
        const rise = h * (h < 0 ? Math.min(1, width) : crest)
        out[p] = r.x + ux * run + ax * across
        out[p + v] = r.y + uy * run + ay * across
        out[p + d] = seat + rise + bank * across
        out[p + 6] = -5
        const level = i === 0 ? 0 : Math.min(1, Math.max(0, 0.09 + 0.74 * h + 0.22 * run))
        out[p + 7] = level
        out[p + 11] = 1
        packed[p + 12] = packed[base + 12]
        packed[p + 13] = packed[base + 13]
        out[p + 14] = rig.id === 'nacre'
          ? 2 * progress - 1
          : rig.id === 'vesper'
            ? a * (1 - 2 * (level - 0.33) ** 2)
            : a
        out[p + 15] = rig.id === 'nacre' ? -a : 2 * progress - 1
        if (pole) {
          out[p + 3] = i ? ux : -ux
          out[p + 3 + v] = i ? uy : -uy
          out[p + 8] = ax
          out[p + 8 + v] = ay
        }
      }
    }

    // Ring tangent and longitudinal secant in the final rounded positions.
    // Reverse both winding and the cross product on the port side.
    for (let i = first + 1; i < end; i += spokes) {
      for (let j = 0; j < spokes; j++) {
        const a = i + j,
          b = i + ((j + 1) % spokes)
        const before = i === first + 1 ? first : a - spokes
        const after = i + spokes === end ? end : a + spokes
        const p = a * stride,
          q = b * stride,
          r = (i + ((j + spokes - 1) % spokes)) * stride
        let tx = out[q] - out[r],
          ty = out[q + 1] - out[r + 1],
          tz = out[q + 2] - out[r + 2]
        if (plan === bucklers) {
          // Bisect the corner: a broad slab beside a narrow bevel otherwise
          // dominates the secant and can shade the bevel as a back face.
          const x = out[p] - out[r],
            y = out[p + 1] - out[r + 1],
            z = out[p + 2] - out[r + 2]
          const scale = Math.hypot(tx - x, ty - y, tz - z) / Math.hypot(x, y, z) - 1
          tx += scale * x
          ty += scale * y
          tz += scale * z
        }
        const sx = out[after * stride] - out[before * stride]
        const sy = out[after * stride + 1] - out[before * stride + 1]
        const sz = out[after * stride + 2] - out[before * stride + 2]
        const nx = ty * sz - tz * sy,
          ny = tz * sx - tx * sz,
          nz = tx * sy - ty * sx
        const tn = 1 / Math.hypot(tx, ty, tz),
          nn = side / Math.hypot(nx, ny, nz)
        out[p + 3] = nx * nn
        out[p + 4] = ny * nn
        out[p + 5] = nz * nn
        out[p + 8] = tx * tn
        out[p + 9] = ty * tn
        out[p + 10] = tz * tn
        indices[index++] = a
        indices[index++] = side > 0 ? b : after
        indices[index++] = side > 0 ? after : b
        const previous = before === first ? first : b - spokes
        indices[index++] = b
        indices[index++] = side > 0 ? a : previous
        indices[index++] = side > 0 ? previous : a
      }
    }
  }

  // Tangent follows growth, bitangent crosses the lip. The flanks and
  // both ends run inside the original surface, not into a free end cap.
  function strip(first: number, cols: number, sign: number) {
    for (let i = first; i < vertex; i++) {
      const p = i * stride
      out[p + 11] = sign
      const col = (i - first) % cols
      const a = (i < first + cols ? i : i - cols) * stride
      const b = (i + cols < vertex ? i + cols : i) * stride
      const c = col ? p - stride : p
      const d = col + 1 < cols ? p + stride : p
      const tx = out[b] - out[a], ty = out[b + 1] - out[a + 1], tz = out[b + 2] - out[a + 2]
      const x = out[d] - out[c], y = out[d + 1] - out[c + 1], z = out[d + 2] - out[c + 2]
      const nx = ty * z - tz * y, ny = tz * x - tx * z, nz = tx * y - ty * x
      const nn = sign / Math.hypot(nx, ny, nz), tn = 1 / Math.hypot(tx, ty, tz)
      out[p + 3] = nx * nn
      out[p + 4] = ny * nn
      out[p + 5] = nz * nn
      out[p + 8] = tx * tn
      out[p + 9] = ty * tn
      out[p + 10] = tz * tn
      if (col + 1 === cols || i + cols >= vertex) continue
      const u = i + (sign > 0 ? cols : 1)
      const v = i + (sign > 0 ? 1 : cols)
      indices[index++] = i
      indices[index++] = u
      indices[index++] = v
      indices[index++] = v
      indices[index++] = u
      indices[index++] = i + cols + 1
    }
  }
  const cols = roll.length
  for (const { seats, grain, side, sole, steps } of folds) {
    const first = vertex
    for (let i = 0; i < seats.length; i++) {
      const r = seats[i], p = vertex++ * stride
      out[p] = r.x
      out[p + (sole ? 2 : 1)] = r.y
      out[p + (sole ? 1 : 2)] = -r.z - r.lift
      out[p + 6] = grain[0] + 0.012 * (Math.floor(i / cols) / steps - 0.5)
      out[p + 7] = grain[1] + 0.0029 * roll[i % cols][0]
      packed[p + 12] = packed[r.a + 12]
      packed[p + 13] = packed[r.a + 13]
      out[p + 14] = sample(r, 14)
      out[p + 15] = sample(r, 15)
    }
    strip(first, cols, sole ? side : -side)
  }

  // The dorsal fold pulls on the tongue as the mandible drops. Sightlines
  // between the front teeth stay open. No extra contact hull across a bite.
  const first = vertex, hinge = B.Jaw * 3
  const broad = rig.id === 'caldera', short = rig.id === 'vesper'
  const width = broad ? 8.235 : short ? 2.84 : 3.335
  const snout = broad ? 10.36 : short ? 4.21 : 6.97
  const tooth = broad ? 1.2 : short ? 0.56 : 0.65
  const pitch = broad ? 0.2 : short ? 0.36 : 0.5
  for (const [course, swell] of palate) {
    const jaw = Math.round(255 * course)
    const t = jaw / 255
    const slack = 4 * t * (1 - t)
    const ripple = 0.009 * Math.sin(11 * t) * slack
    const gather = 0.066 * Math.cos(9 * t) * slack
    const inset = 0.12 * Math.max(0, (t - 0.67) / 0.33)
    for (let j = 1 - arch.length; j < arch.length; j++) {
      const [x, z] = arch[Math.abs(j)]
      const front = snout * (z - 0.041 * t * (1 - x) + swell * Math.max(0, 1 - x / 0.72) + ripple * x)
      const rise = (1 - 2 * t) * (0.82 - 0.775 * x) + gather * (1 - 0.92 * x)
      // The lower ramus tightens behind the last tooth. Pull the
      // insertion inboard there, leaving both hinge corners seated.
      const ramus = Math.max(0, 1 - Math.abs(x - 0.6) / 0.31)
      const p = vertex++ * stride
      out[p] = pivots[hinge] + Math.sign(j) * width * x * (1 - inset * ramus ** 1.25)
      out[p + 1] = pivots[hinge + 1] - pitch * front + tooth * rise
      out[p + 2] = pivots[hinge + 2] - front
      out[p + 6] = -0.75
      out[p + 7] = x
      packed[p + 12] = B.Head | (B.Jaw << 8)
      packed[p + 13] = (255 - jaw) | (jaw << 8)
      out[p + 14] = Math.sign(j) * x * width * 1.36
      out[p + 15] = t * tooth * 3.4
    }
  }
  strip(first, archWidth, -1)
  return { ...rig, vertexCount, indexCount, vertices, indices, pivots, contactVertexCount, contactIndexCount }
}

/** One fetch. Pass the byte ranges rather than their shared backing buffer
 * to writeBuffer, including when the rig has no fitted margins. */
export async function loadRig(id: string): Promise<Rig> {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error(`Invalid model id: ${id}`)
  const base = `./models/${id}`
  const url = `${base}.bin`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${response.statusText}`)
  const data = await response.arrayBuffer()
  if (data.byteLength < 16) throw new Error(`${url}: truncated BWT1 header`)
  const header = new DataView(data, 0, 16)
  if (header.getUint32(0) !== 0x42575431) throw new Error(`${url}: expected BWT1 model`)
  const vertexCount = header.getUint32(4, true)
  const indexCount = header.getUint32(8, true)
  const boneCount = header.getUint32(12, true)
  if (!vertexCount || !indexCount || indexCount % 3 || !boneCount || boneCount > 256) {
    throw new Error(
      `${url}: invalid mesh counts (${vertexCount} vertices, ${indexCount} indices, ${boneCount} bones)`,
    )
  }
  if (boneCount !== PARENTS.length) {
    throw new Error(`${url}: expected ${PARENTS.length} bones, got ${boneCount}`)
  }
  const vertexOffset = 16 + 12 * boneCount
  const vertexBytes = RIG_VERTEX_STRIDE * vertexCount
  const indexOffset = vertexOffset + vertexBytes
  const expected = indexOffset + 4 * indexCount
  if (data.byteLength !== expected) {
    throw new Error(`${url}: expected ${expected} bytes, received ${data.byteLength}`)
  }
  return bindDigits(fitMargins({
    id,
    vertexCount,
    indexCount,
    boneCount,
    pivots: new Float32Array(data, 16, boneCount * 3),
    vertices: new Uint8Array(data, vertexOffset, vertexBytes),
    indices: new Uint32Array(data, indexOffset, indexCount),
    colorUrl: `${base}-color.webp`,
    normalUrl: `${base}-normal.webp`,
    ormUrl: `${base}-orm.webp`,
  }), PARENTS, B.LeftClaw, B.RightClaw, RIG_VERTEX_STRIDE)
}
