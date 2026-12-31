import { smoothstep } from './math'
import type { Rig } from './rig'

// Offsets from the two authored wrists, in metres (X points outboard).
// The centre of Caldera's right palm points a little further inboard.
const hooks = [1.17, -3.7, -2.9, 1.03, -10.5, -4.85, -1.5, -3.53, -3, -1.99, -5.9, -3.55]
const fork = [1.29, -3.5, -2.45, 1.1, -12, -4.74, -1.62, -3.31, -3.1, 0.53, -5.27, -0.83]
const port = [-4.08, -3.6, -1.4, 0.25, -3.75, -4.65, 3.14, -3.7, -3.41, 4.41, -3.43, -1.3]
const starboard = [-4.38, -3.54, -1.25, -0.19, -3.42, -4.6, 2.63, -3.5, -3.62, 4.6, -3.25, -1.12]

// Split only the wrist share. All six authored hands have at most one
// other influence (the forearm). Preserve it and the exact byte total.
function split(v: Uint8Array, i: number, a: number, b: number, gain: number, mix: number): void {
  const load = Math.round(gain * v[i + 4])
  if (!load) return
  const second = Math.round(load * mix)
  v[i + 4] -= load
  v[i + 2] = a
  v[i + 6] = load - second
  v[i + 3] = b
  v[i + 7] = second
  // The film, pressure surface and derivative baker expect a dominant
  // first link, with no holes in the weight list at welded UV seams.
  for (let k = i + 1; k <= i + 3; k++) {
    const w = v[k + 4], joint = v[k]
    let j = k
    while (j > i && w > v[j + 3]) {
      v[j + 4] = v[j + 3]
      v[j] = v[j - 1]
      --j
    }
    v[j] = joint
    v[j + 4] = w
  }
}

// Bind after the extra keratin charts have inherited the original skin.
// The file stays BWT1; only the in-memory palette gains the eight hinges.
export function bindDigits(rig: Rig, base: Int8Array, left: number, right: number, stride: number): Rig {
  const broad = rig.id === 'caldera', paired = rig.id === 'vesper'
  if (!broad && !paired && rig.id !== 'nacre') return rig
  const { vertices: v, boneCount: first } = rig
  const boneCount = first + 8
  const parents = new Int8Array(boneCount)
  parents.set(base)
  const pivots = new Float32Array(3 * boneCount)
  pivots.set(rig.pivots)
  for (let side = 0; side < 2; side++) {
    const claw = side ? right : left, root = first + 4 * side
    // The scythes have a distal joint. Vesper's short opposer has one
    // too; on Nacre the two short tines are independent at the palm.
    parents.fill(claw, root, root + 4)
    if (!broad) parents[root + 1] = root
    if (paired) parents[root + 3] = root + 2
    const fit = broad ? (side ? starboard : port) : paired ? hooks : fork
    for (let i = 0; i < 12; i++) {
      const k = i % 3
      pivots[3 * root + i] = pivots[3 * claw + k] + (k === 0 && !side ? -fit[i] : fit[i])
    }
  }
  const f = new Float32Array(v.buffer, v.byteOffset, v.byteLength / 4)
  for (let i = 48; i < v.length; i += stride) {
    const claw = v[i]
    if (claw !== left && claw !== right) continue
    const k = (i - 48) / 4, wrist = claw * 3
    const side = claw === right, root = first + (side ? 4 : 0)
    const x = (f[k] - pivots[wrist]) * (side ? 1 : -1)
    const down = pivots[wrist + 1] - f[k + 1], front = pivots[wrist + 2] - f[k + 2]
    if (broad) {
      // Polar seams follow the actual valleys of the splayed paw. Do
      // not curl the heel or the wrist as the foreclaws open under load.
      const arc = Math.atan2(x, front) + (side ? 0.14 : 0)
      const gain = smoothstep(3.8, 6.55, Math.sqrt(x * x + front * front)) *
        smoothstep(-0.15, 3, down) * (1 - smoothstep(1.48, 1.94, Math.abs(arc)))
      if (arc < 0.12) split(v, i, root, root + 1, gain, smoothstep(-0.53, -0.05, arc))
      else if (arc < 0.66) split(v, i, root + 1, root + 2, gain, smoothstep(0.28, 0.53, arc))
      else split(v, i, root + 2, root + 3, gain, smoothstep(0.77, 1.05, arc))
    } else if (paired) {
      const gain = smoothstep(1.6, 5, down)
      if (x < -1.03 && down < 9.4) {
        split(v, i, root + 2, root + 3, gain * smoothstep(0.83, 1.4, -x), smoothstep(4.45, 6.45, down))
      } else split(v, i, root, root + 1, gain, smoothstep(8.9, 12, down))
    } else {
      const gain = smoothstep(1.2, 4.7, down)
      if (front < 2.4 && down < 11.7)
        split(v, i, root, root + 3, gain, smoothstep(1.29, 2.74, 4.2 - front) * smoothstep(2.5, 5.5, down))
      else if (x < -0.55 && down < 9.2)
        split(v, i, root, root + 2, gain, smoothstep(0.63, 1.38, -x))
      else split(v, i, root, root + 1, gain, smoothstep(10, 15.8, down))
    }
  }
  return { ...rig, boneCount, parents, pivots }
}
