// A cut through a solid, not three overlapping projected patterns. Signed
// RGB is the height differential in voxel units; A is the exposed relief.
// Both must integrate to zero as the footprint outgrows the inclusions.
export const SCUTE_SIDE = 32
const side = SCUTE_SIDE
const plane = side * side
const count = plane * side

function downsample(src: Int8Array, n: number): Int8Array<ArrayBuffer> {
  const row = 4 * n
  const slice = row * n
  const dst = new Int8Array(src.length / 8)
  let next = 0
  for (let z = 0; z < n; z += 2) {
    for (let y = 0; y < n; y += 2) {
      for (let x = 0; x < n; x += 2) {
        const at = slice * z + row * y + 4 * x
        for (let i = at; i < at + 4; i++) {
          const j = i + slice
          const sum = src[i] + src[i + 4] + src[i + row] + src[i + row + 4] +
            src[j] + src[j + 4] + src[j + row] + src[j + row + 4]
          dst[next++] = (sum + (sum < 0 ? -4 : 4)) / 8
        }
      }
    }
  }
  return dst
}

export function scuteVolume(seed: number): Int8Array<ArrayBuffer>[] {
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296 - 0.5
  }
  // Wrap the address, never the distance. The local 8³ cell guarantees
  // d1 <= sqrt(3)*(4+2.75); only d2-d1 < 3.2 can cut a joint.
  const radius = 15
  const first = new Float32Array(count).fill(radius * radius)
  const second = new Float32Array(count).fill(radius * radius)
  const height = new Float32Array(count)
  const mask = side - 1
  for (let k = 4; k < side; k += 8) {
    for (let j = 4; j < side; j += 8) {
      for (let i = 4; i < side; i += 8) {
        const cx = i + 5.5 * random()
        const cy = j + 5.5 * random()
        const cz = k + 5.5 * random()
        const level = 0.23 * random()
        for (let z = Math.ceil(cz - radius); z < cz + radius; z++) {
          const dz = (z - cz) ** 2
          for (let y = Math.ceil(cy - radius); y < cy + radius; y++) {
            const yz = dz + (y - cy) ** 2
            if (yz >= radius * radius) continue
            const row = (z & mask) * plane + (y & mask) * side
            for (let x = Math.ceil(cx - radius); x < cx + radius; x++) {
              const d = yz + (x - cx) ** 2
              const at = row + (x & mask)
              if (d >= second[at]) continue
              if (d < first[at]) {
                second[at] = first[at]
                first[at] = d
                height[at] = level
              } else second[at] = d
            }
          }
        }
      }
    }
  }
  // The distance difference rounds the courses round each growth centre.
  // Leave room on the bank for several accretion fronts before the joint
  // steepens. Site offsets stagger adjacent plates without losing the bed.
  let mean = 0
  for (let i = 0; i < count; i++) {
    const joint = Math.max(0, 1 - (Math.sqrt(second[i]) - Math.sqrt(first[i])) / 3.2)
    height[i] += 0.09 * random() - 0.003 * first[i] - 0.89 * joint * (0.58 + 0.42 * joint + 0.09 * random())
    mean += height[i]
  }
  mean /= count
  const volume = new Int8Array(4 * count)
  for (let i = 0; i < count; i++) {
    volume[4 * i + 3] = Math.round(127 * Math.max(-1, Math.min(1, height[i] - mean)))
  }
  for (let axis = 0, step = 1; axis < 3; axis++, step *= side) {
    const bits = mask * step
    for (let i = 0; i < count; i++) {
      const a = (i & ~bits) | ((i - step) & bits)
      const b = (i & ~bits) | ((i + step) & bits)
      // Round symmetrically; rounding all half steps towards +infinity
      // leaves a preferred direction even in the coarsest mip.
      const delta = volume[4 * b + 3] - volume[4 * a + 3]
      volume[4 * i + axis] = (delta + Math.sign(delta)) / 2
    }
  }
  const levels = [volume]
  for (let n = side; n > 1; n >>= 1) levels.push(downsample(levels[levels.length - 1], n))
  return levels
}
