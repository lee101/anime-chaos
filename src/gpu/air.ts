import { ParticleKind } from '../core/scene'
import type { ParticleQueue } from '../core/scene'
import { STEP } from '../core/world'

// Keep the 48 impact / fighter lanes. A tenth-second intake window plus
// seven windows of turnover bounds the extra live field to eight records.
const INTAKE = 6
const TURN = 7 * INTAKE
export const AIR_SOURCES = 48 + 1 + TURN / INTAKE
const WORDS = 12

// FxAir: bounding sphere, swept axis and half-length, release parameters.
// Keep launch order through expiry, including a single upload of many ticks.
export class AirField {
  readonly data = new Float32Array(AIR_SOURCES * WORDS)
  count = 0
  dirty = false

  get words(): number {
    return this.count * WORDS
  }

  expire(time: number): void {
    const a = this.data
    let dst = 0
    for (let i = 0; i < this.words; i += WORDS) {
      if (Math.fround(a[i + 8] + a[i + 9]) <= time) continue
      if (dst !== i) {
        a.copyWithin(dst, i, i + WORDS)
        this.dirty = true
      }
      dst += WORDS
    }
    this.count = dst / WORDS
  }

  append(queue: ParticleQueue, i: number, time: number): void {
    const d = queue.data
    const born = d[i + 12],
      life = d[i + 14]
    const kind = queue.words[i + 8]
    if (kind === ParticleKind.Soot) {
      // Only a traced, freely rising exhaust can pump a thermal. A short
      // ceiling jet, a dying engine or untagged weapons smoke cannot.
      const rise = d[i + 5],
        width = d[i + 13],
        load = d[i + 15]
      if (!(queue.words[i + 11] >>> 24) || life < 1 || rise <= 4 || load <= 0.3) return
      // Close the intake before applying any draw. Presentation skips and
      // seeks then choose the same highest-flux packet, with no mid-roll
      // switches. Its actual launch lives longer than this whole interval.
      const tick = Math.round(born / STEP)
      const close = tick - (tick % INTAKE) + INTAKE
      const start = Math.fround(close * STEP)
      const end = Math.fround((close + TURN) * STEP)
      if (end <= time) return
      const a = this.data
      let j = this.words
      for (let k = j - WORDS; k >= 0; k -= WORDS) {
        if (a[k + 7] !== -2) continue
        if (a[k + 8] === start) j = k
        break
      }
      const speed = Math.min(18, 0.86 * (rise - 4)) * Math.min(1, load)
      const flux = Math.fround(width * width * speed)
      if (j !== this.words) {
        if (flux <= a[j + 3]) return
      } else {
        if (this.count === AIR_SOURCES) return
        this.count++
      }
      a[j] = d[i]
      a[j + 1] = d[i + 1]
      a[j + 2] = d[i + 2]
      a[j + 3] = flux
      a[j + 4] = d[i + 4]
      a[j + 5] = rise
      a[j + 6] = d[i + 6]
      a[j + 7] = -2
      a[j + 8] = start
      a[j + 9] = end - start
      a[j + 10] = Math.min(18, 2.2 * width)
      a[j + 11] = speed
      this.dirty = true
      return
    }
    if (Math.fround(born + life) <= time || this.count === AIR_SOURCES) return
    const sweep = kind === ParticleKind.Sweep
    const shell = kind === ParticleKind.Pressure
    const size = d[i + 13]
    // ShockRing draws its crest at about 90% of the disc radius. A pressure
    // shell is a flattened spheroid; its signed strength sets travel direction.
    const radius = sweep ? Math.min(26, 2.1 * size + 2.6) : size * (shell ? 0.5 : 0.45)
    const vx = d[i + 4],
      vy = d[i + 5],
      vz = d[i + 6]
    const speed = sweep ? Math.sqrt(vx * vx + vy * vy + vz * vz) : 1
    const back = sweep ? STEP * 0.5 : 0
    const span = speed * back
    const bound = radius + span
    const a = this.data,
      j = this.words
    a[j] = d[i] - vx * back
    a[j + 1] = d[i + 1] - vy * back
    a[j + 2] = d[i + 2] - vz * back
    a[j + 3] = bound * bound
    a[j + 4] = vx / speed
    a[j + 5] = vy / speed
    a[j + 6] = vz / speed
    a[j + 7] = shell ? -1 : span
    a[j + 8] = born
    a[j + 9] = life
    a[j + 10] = radius
    a[j + 11] = d[i + 15] * (sweep ? 1 : Math.min(15, 0.82 * radius))
    this.count++
    this.dirty = true
  }
}
