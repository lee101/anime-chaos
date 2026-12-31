import { RIG_VERTEX_STRIDE } from '../core/rig'
import type { Rig } from '../core/rig'

// Weld coincident atlas boundaries only for the rim measurement. The
// weight derivatives still live in the independent UV tangent frames.
function contourRoots(f: Float32Array, vertexCount: number): Uint32Array {
  const slots = new Uint32Array(2 ** Math.ceil(Math.log2(2 * vertexCount)))
  const mask = slots.length - 1
  const roots = new Uint32Array(vertexCount)
  const stride = RIG_VERTEX_STRIDE / 4
  for (let i = 0; i < vertexCount; i++) {
    const at = i * stride
    // Fitted charts are already closed and must not weld to their host.
    if (f[at + 6] < 0) {
      roots[i] = 3 * i
      continue
    }
    const x = f[at],
      y = f[at + 1],
      z = f[at + 2]
    const hash =
      Math.imul(x * 4096, 73856093) ^ Math.imul(y * 4096, 19349663) ^ Math.imul(z * 4096, 83492791)
    let slot = hash & mask
    while (slots[slot]) {
      const other = (slots[slot] - 1) * stride
      if (x === f[other] && y === f[other + 1] && z === f[other + 2]) break
      slot = (slot + 1) & mask
    }
    if (!slots[slot]) slots[slot] = i + 1
    roots[i] = 3 * (slots[slot] - 1)
  }
  return roots
}

// Least-squares surface derivative of each weight on the one-ring. The
// original baked vertices, UV seams, binding palette and index order remain
// intact. Each interior edge contributes twice, a boundary edge only once.
// d(w0) = -sum(d(w1..3)), so only three tangent-plane vectors are needed.
export function weightGradients({
  vertices,
  indices,
  vertexCount,
}: Pick<Rig, 'vertices' | 'indices' | 'vertexCount'>): Int16Array<ArrayBuffer> {
  const stride = RIG_VERTEX_STRIDE
  const f = new Float32Array(vertices.buffer, vertices.byteOffset, vertices.byteLength / 4)
  const gram = new Float32Array(9 * vertexCount)
  const roots = contourRoots(f, vertexCount)
  const turns = new Float32Array(3 * vertexCount)

  function slope(i: number, j: number, x: number, y: number, z: number): void {
    const a = stride * i,
      b = stride * j
    const r = a >> 2
    // The pleated arch (-0.75) opens between two moving bones. The
    // remaining inserted charts are rigid or have a separate deformation.
    if (f[r + 6] < -0.75) return
    const nx = f[r + 3],
      ny = f[r + 4],
      nz = f[r + 5]
    const tx = f[r + 8],
      ty = f[r + 9],
      tz = f[r + 10]
    const t = x * tx + y * ty + z * tz
    const h = x * (ny * tz - nz * ty) + y * (nz * tx - nx * tz) + z * (nx * ty - ny * tx)
    const at = 9 * i
    gram[at] += t * t
    gram[at + 1] += t * h
    gram[at + 2] += h * h
    for (let k = 1; k < 4; k++) {
      const own = vertices[a + 52 + k]
      if (!own) continue
      const joint = vertices[a + 48 + k]
      let delta = -own
      for (let n = 0; n < 4; n++) {
        if (vertices[b + 48 + n] === joint) delta += vertices[b + 52 + n]
      }
      gram[at + 1 + 2 * k] += t * delta
      gram[at + 2 + 2 * k] += h * delta
    }
  }

  function edge(i: number, j: number): void {
    const r = (stride * i) >> 2,
      s = (stride * j) >> 2
    const x = f[s] - f[r],
      y = f[s + 1] - f[r + 1],
      z = f[s + 2] - f[r + 2]
    if (vertices[stride * i + 53]) slope(i, j, x, y, z)
    if (vertices[stride * j + 53]) slope(j, i, -x, -y, -z)

    // Edge-length weighted normal turn. Keep outward and inward turns
    // separate: the corner of a plate can sit in a deep fold (a saddle).
    const turn = x * (f[s + 3] - f[r + 3]) + y * (f[s + 4] - f[r + 4]) + z * (f[s + 5] - f[r + 5])
    const length = Math.sqrt(x * x + y * y + z * z)
    const a = roots[i],
      b = roots[j]
    turns[a] += length
    turns[b] += length
    const outward = Math.abs(turn) + turn
    const inward = Math.abs(turn) - turn
    turns[a + 1] += outward
    turns[b + 1] += outward
    turns[a + 2] += inward
    turns[b + 2] += inward
  }

  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2]
    edge(a, b)
    edge(b, c)
    edge(c, a)
  }

  const out = new Int16Array(8 * vertexCount)
  for (let i = 0; i < vertexCount; i++) {
    const root = roots[i]
    if (turns[root] > 0) {
      // abs(t) ± t above is twice the contribution on the active side.
      const gain = 32767 / (2 * turns[root])
      out[8 * i + 6] = Math.min(32767, Math.round(turns[root + 1] * gain))
      out[8 * i + 7] = Math.min(32767, Math.round(turns[root + 2] * gain))
    }
    const at = 9 * i
    const a = gram[at],
      b = gram[at + 1],
      c = gram[at + 2]
    const det = a * c - b * b
    // Ignore a singular tangent patch. Pack slopes in inverse metres;
    // a 100% transfer within a metre is already a full hard crease.
    if (det <= 1e-6 * (a + c) ** 2) continue
    const scale = 32767 / (255 * det)
    for (let k = 0; k < 6; k += 2) {
      const x = gram[at + 3 + k],
        y = gram[at + 4 + k]
      out[8 * i + k] = Math.round(Math.max(-32767, Math.min(32767, (c * x - b * y) * scale)))
      out[8 * i + k + 1] = Math.round(Math.max(-32767, Math.min(32767, (a * y - b * x) * scale)))
    }
  }
  return out
}
