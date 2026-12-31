// Fixed source clock, independent of the device. One curved channel:
// successive bends contribute different N-wave widths and arrival times.
// The long cloud roll and the street reflections are separate paths.
export const STROKE_HZ = 48000

export function returnStroke(data: Float32Array): void {
  const front = [0.0015, 0.0047, 0.011, 0.0187, 0.037, 0.044, 0.078, 0.13, 0.151, 0.219, 0.306]
  let random = 0x32fd19c7
  let edge = 0, air = 0, core = 0, pressure = 0, dc = 0
  let snap = 0, rip = 0, load = 0
  let pole = 0, smooth = 0
  for (let i = 0, k = 0; i < data.length; i++) {
    if (k < front.length && i >= front[k] * STROKE_HZ) {
      const level = (k === 0 ? 1 : 0.41 + 0.28 * (k % 3)) / (1 + 18 * front[k])
      const length = Math.round(STROKE_HZ * (0.0023 + 0.0015 * k))
      for (let j = 0; j < length; j++) data[i + j] += level * (1 - 2 * j / (length - 1))
      snap += level
      rip += 0.66 * level
      load += 0.51 * level
      k++
    }
    random ^= random << 13
    random ^= random >>> 17
    random ^= random << 5
    edge += (random / 0x80000000 - edge) * 0.6
    air += (edge - air) * 0.19
    core += (air - core) * 0.051
    pressure += (core - pressure) * 0.013
    // Independent absorption lengths: the teeth disappear in milliseconds,
    // leaving a short, turbulent pressure wake, not a pitched bass note.
    const p =
      data[i] + 1.35 * (edge - air) * snap + 1.2 * (air - core) * rip + 2.7 * (core - pressure) * load
    snap *= 0.9972
    rip *= 0.99933
    load *= 0.99986
    dc += (p - dc) * 0.006
    pole += (p - dc - pole) * 0.65
    smooth += (pole - smooth) * 0.65
    data[i] = smooth * 0.46
  }
}
