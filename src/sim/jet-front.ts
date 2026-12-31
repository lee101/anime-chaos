import { clamp, cross, dot, hash32, length, lengthSq, madd, normalize, scale, smoothstep, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind as P } from '../core/scene'
import type { DrawFrame, ParticleQueue, SkinPose } from '../core/scene'
import { STEP, type World } from '../core/world'
import { TUNING } from './combat'
import { drawLaserFeed } from './laser'
import type { FrontView } from './pressure-lock'
import { shearBand } from './shear-knot'

const UP = v3(0, 1, 0)
const RIGHT = v3(1, 0, 0)
const CYAN = TUNING.nacre.rgb
const CRIMSON = 0xff2711

// A section belongs to one incident ray, not the line between heads. At a
// glancing lock even the two inward directions need not be antiparallel.
// No history here: only particles retain their launch pose across ticks.
export class JetFront {
  private readonly axis = v3()
  private readonly across = v3()
  private readonly up = v3()
  private readonly lag = v3()
  private readonly p = v3()
  private readonly q = v3()
  private readonly velocity = v3()
  private run = 0
  private advance = 0
  private flux = 0

  private section(mouth: V3, at: V3, velocity: V3, pressure: number): boolean {
    const { axis, across, up } = this
    this.run = length(sub(at, mouth, axis))
    if (this.run < 0.01) return false
    scale(axis, 1 / this.run, axis)
    cross(axis, Math.abs(axis.y) < 0.995 ? UP : RIGHT, across)
    normalize(across, across)
    cross(across, axis, up)
    this.advance = dot(velocity, axis)
    this.flux = 0.92 + 0.2 * pressure + 0.14 * clamp(this.advance / 24, -1, 1)
    // Only the slower mantle trails a lateral slip. Limit lag to a
    // fraction of the crossing time and pin both ends to the core.
    const lag = madd(velocity, axis, -this.advance, this.lag)
    scale(lag, -Math.min(0.055 * this.run, 2.4) / Math.sqrt(256 + lengthSq(lag)), lag)
    return true
  }

  private offset(mouth: V3, t: number, radius: number, angle: number, out: V3): V3 {
    madd(mouth, this.axis, t * this.run, out)
    madd(out, this.lag, 4 * t * (1 - t), out)
    madd(out, this.across, radius * Math.cos(angle), out)
    return madd(out, this.up, radius * Math.sin(angle), out)
  }

  step(w: World, particles: ParticleQueue, front: FrontView): void {
    const { tick, time } = w
    const { axis, across, up, p, velocity } = this
    for (let i = 0; i < 2; i++) {
      const mouth = i ? front.b : front.a
      const titan = i ? front.right : front.left
      if (titan === 'vesper' && ((tick + i) & 1)) continue
      if (!this.section(mouth, front.at, front.velocity, front.pressure) || this.run < 7) continue
      const { run, advance, flux } = this
      const seed = hash32((2 * tick + i + 0x1b37) ^ w.options.seed)
      const grain = seed / 4294967296
      const clock = time + i * 0.137
      const closing = Math.max(0, -advance)
      if (titan === 'caldera') {
        // The metered spine leaves the jaw. Cooler folds strip off the
        // confined column further downrange; they no longer steer with it.
        for (let band = 0; band < 2; band++) {
          const t = band ? 0.28 + 0.29 * grain : 0
          const room = (1 - t) * run
          const roll = Math.sin(20 * clock - 0.09 * t * run)
          const width = Math.min(room * 0.33, band ? 5.6 + 1.7 * grain : 6.2 + 0.61 * roll)
          const speed = band ? 157 + 11 * roll : 231 + 5 * roll
          // Reserve the growing prolate nose, including the approaching
          // seam's travel. The junction has its own independent discharge.
          const life = Math.min(band ? 0.16 : 0.34, (room - 1.04 * width) / (speed + closing + 2.85 * width))
          if (life < STEP) continue
          scale(axis, speed, velocity)
          const at = band ? this.offset(mouth, t, width * 0.32, 12 * clock, p) : mouth
          if (band) {
            madd(velocity, across, 17 * roll, velocity)
            madd(velocity, up, 8 + 11 * Math.cos(16 * clock), velocity)
          }
          particles.spawn(time, P.Breath, at, velocity, 1, seed ^ (band * 0xfa19), width, life, 0, 0,
            (band ? 0.57 + 0.21 * roll : 2.1 + 0.38 * roll) * flux, band ? 0xff922b : 0xffe9c1)
          if (!band && !((tick + i) & 1))
            particles.spawn(time, P.Spark, mouth, velocity, 3, seed ^ 0x32cd, 0.14, life, 6, 0.64, 1.8, 0xffcf76)
        }
      } else if (titan === 'nacre') {
        // Condensate is drawn back along the outside of the outgoing
        // pressure pulse. Give it the local tangent, not a radial blast.
        const t = 0.44 + 0.4 * grain
        const angle = this.fold(mouth, t, 1 + ((tick + i) & 1), clock, p)
        const speed = Math.min(115, run * 2.1)
        const life = Math.min(0.26, (run * t - 1) / (speed + 4))
        scale(axis, -speed, velocity)
        madd(velocity, across, 0.23 * speed * Math.sin(angle), velocity)
        madd(velocity, up, -0.23 * speed * Math.cos(angle), velocity)
        if ((tick + i) & 1)
          particles.spawn(time, P.Steam, p, velocity, 1, seed, 2.7, life, 1, 0.2, 0.32 * flux, 0xa3e8fb)
        else particles.spawn(time, P.Spark, p, velocity, 1, seed, 0.23, life, 2, 0, 2.1 * flux, 0x18bdff)
      } else {
        const t = 0.05 + 0.34 * grain
        const life = Math.min(0.22, (run * (1 - t) - 1) / (176 + closing))
        if (life < STEP) continue
        this.offset(mouth, t, 1.4, 21 * clock, p)
        scale(axis, 166, velocity)
        particles.spawn(time, P.Spark, p, velocity, 2, seed, 0.096, life, 7, 0.36, flux, 0xff4429)
      }
    }
  }

  // A shallow outgoing crest and two faster, counterflowing wakes. Keep
  // the middle open in end view and bring all three back to the real seam.
  private fold(mouth: V3, t: number, arm: number, clock: number, out: V3): number {
    const wave = Math.sin(9 * t + 11 * clock + 2.1 * arm)
    const angle = 2.19 * arm + (3.7 + 0.43 * arm) * t - 5.6 * clock + 0.18 * wave
    const width = Math.min(this.run * 0.135, 7.6) * (arm ? 1.18 - 0.21 * arm : 0.31)
    this.offset(mouth, t, width * (1 + 0.12 * wave) * 4 * t * (1 - t), angle, out)
    return angle
  }

  private vortex(frame: DrawFrame, mouth: V3, at: V3, clock: number): void {
    const { beams } = frame
    const { p, q, run, flux } = this
    const throat = madd(mouth, this.axis, Math.min(run, 4), p)
    beams.add(mouth, throat, 4.7, CYAN, 3.8 * flux)
    if (run <= 4) return
    const spread = smoothstep(7, 24, run)
    const arms = spread ? 3 : 1
    const spans = spread ? 7 : 1
    for (let arm = 0; arm < arms; arm++) {
      let prev = mouth, next = p
      for (let j = 1; j <= spans; j++) {
        const t = j / spans
        if (j < spans) this.fold(mouth, t, arm, clock, next)
        const end = j < spans ? next : at
        const crest = 0.5 + 0.5 * Math.cos(9.6 * t + (arm ? 17 : -21) * clock + 2.4 * arm)
        const gain = arm ? (0.15 + 0.48 * crest * crest) * spread : 0.63 + 0.26 * crest
        const width = (arm ? 1.03 : 2.05) + 0.71 * crest
        // The cold shader feathers the leading end. Reverse only the
        // outside filaments, matching the return direction of the spray.
        if (arm) beams.add(end, prev, width, arm === 1 ? 0x98faff : 0x18bdff, gain * gain * flux)
        else beams.add(prev, end, width, CYAN, gain * gain * flux)
        prev = end
        next = next === p ? q : p
      }
    }
  }

  private torch(frame: DrawFrame, mouth: V3, at: V3, clock: number, pulse: number): void {
    // The untagged torch feathers in air. Follow a thin hot ligament
    // through that mixing layer so a fast turn never loses the feed.
    const { p, flux, run } = this
    frame.beams.add(mouth, at, 6.25 + 0.46 * pulse, 0xff8b1e, (1.85 + 0.22 * pulse) * flux)
    const t = Math.max(0.22, 1 - 22 / run)
    this.offset(mouth, t, Math.min(0.72, run * 0.054), 16 * clock, p)
    frame.beams.add(p, at, 1.65 + 0.24 * pulse, 0xff7820, 0.23 * flux)
  }

  private laser(frame: DrawFrame, mouth: V3, at: V3, clock: number, skin: SkinPose): void {
    const { beams } = frame
    const { run, flux, p, q } = this
    const pulse = 1 + 0.065 * Math.sin(71 * clock)
    beams.add(mouth, at, 3.08 + 0.13 * Math.sin(33 * clock), CRIMSON, 13 * flux * pulse)
    drawLaserFeed(frame, skin, mouth, flux * pulse, p, q)
    // Brief strands shear off the mantle, then collapse back into the
    // coherent cut. Neither the moving lip nor the rear is an impact.
    if (run <= 10) return
    const span = Math.min(0.46, 21 / run)
    const spread = smoothstep(10, 20, run)
    const t = (2.23 * clock) % 1
    for (let i = 0; i < 2; i++) {
      // A travelling fold feeds a second, compressed one at the front.
      const roll = Math.sin(17 * clock + 2.4 * i)
      const tail = (i ? 1 : t) * (1 - span)
      const lift = (i ? 0.81 + 0.18 * roll : 4 * t * (1 - t)) * spread
      if (!lift) continue
      const radius = Math.min(run * 0.114, 3.94) * lift
      const angle = 4.6 * clock + i * 3.2 + 0.27 * roll
      const gain = lift * flux
      this.offset(mouth, tail, 0.64, angle, p)
      this.offset(mouth, tail + span * 0.36, 0.68 + 0.59 * radius, angle + 0.44, q)
      shearBand(frame, p, q, 1.62, CRIMSON, 0.61 * gain, 6 + i, 0)
      this.offset(mouth, tail + span * 0.74, 0.76 + radius, angle + 1.13, p)
      shearBand(frame, q, p, 2.47, CRIMSON, 1.13 * gain, 6 + i, 1)
      this.offset(mouth, tail + span, 0.89, angle + 1.75, q)
      shearBand(frame, p, q, 2.82, CRIMSON, 1.53 * gain, 6 + i, 2)
    }
  }

  draw(w: World, frame: DrawFrame, front: FrontView): void {
    const { lights } = frame
    const { p, axis } = this
    for (let i = 0; i < 2; i++) {
      const mouth = i ? front.b : front.a
      if (!this.section(mouth, front.at, front.velocity, front.pressure)) continue
      const { run, flux } = this
      const titan = i ? front.right : front.left
      const clock = w.time + i * 0.137
      const pulse = Math.sin(29 * clock) + 0.45 * Math.sin(47 * clock)
      const tint = titan === 'caldera' ? 0xff8a25 : titan === 'nacre' ? CYAN : CRIMSON
      lights.add(mouth.x, mouth.y, mouth.z, 17, tint, (13 + pulse) * flux)
      if (titan === 'nacre') this.vortex(frame, mouth, front.at, clock)
      else if (titan === 'vesper') this.laser(frame, mouth, front.at, clock, i ? frame.rival! : frame.skin!)
      else this.torch(frame, mouth, front.at, clock, pulse)
      // Integrate the free column between the jaw and the compressed
      // throat. Each sample stays at the centroid of its clear interval;
      // a retreating front drains the last interval without re-spacing the
      // others. Never put a lamp on a curled strand outside the traced ray.
      const span = run - 7 - (front.radius + 6)
      if (span <= 0) continue
      const pitch = Math.max(28, span / 3)
      const power = (titan === 'caldera' ? 15 : titan === 'nacre' ? 10 : 13) * flux
      const spill = titan === 'caldera' ? 0xffab59 : titan === 'nacre' ? CYAN : 0xff6c55
      for (let j = 0; j < 3; j++) {
        const start = j * pitch
        const length = Math.min(pitch, span - start)
        if (length <= 0) break
        const d = 7 + start + 0.5 * length
        const wave = Math.cos(0.17 * d + (titan === 'nacre' ? 14 : -22) * clock)
        madd(mouth, axis, d, p)
        const gain = Math.min(1, length / 28) * (1 + 0.08 * wave)
        lights.add(p.x, p.y, p.z, 29 + 3 * front.pressure, spill, power * gain)
      }
    }
  }
}
