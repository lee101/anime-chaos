// Contact pickup at a charged head, not another copy of the airborne
// N-wave. A few irregular restrikes excite a fast surface discharge and
// a slower vibration through the jaw. Fixed 48 kHz source clock.
export function contactArc(data: Float32Array): void {
  const darts = [0, 103, 292, 686, 861, 1331, 2041, 2245, 3392, 3934, 4718]
  let random = 0x45cee86
  let front = 0, skin = 0, body = 0, core = 0
  let hiss = 0, jaw = 0
  for (let i = 0, k = 0; i < data.length; i++) {
    if (i === darts[k]) {
      const level = (k === 0 ? 1 : k % 3 === 0 ? 0.91 : 0.54) / (1 + i / 2450)
      hiss += level
      jaw += 0.94 * level
      k++
    }
    random ^= random << 13
    random ^= random >>> 17
    random ^= random << 5
    front += (random / 0x80000000 - front) * 0.68
    skin += (front - skin) * 0.4
    body += (skin - body) * 0.091
    core += (body - core) * 0.022
    const p = 1.35 * (front - skin) * hiss + (skin - body + 1.85 * (body - core)) * jaw
    data[i] = 0.49 * Math.tanh(p)
    hiss *= 0.991
    jaw *= 0.9981
  }
}
