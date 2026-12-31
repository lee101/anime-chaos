import { cross, dot, hash32, lengthSq, madd, normalize, scale, smoothstep, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind as P } from '../core/scene'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { STEP } from '../core/world'
import type { Titan, World } from '../core/world'
import { TUNING } from './combat'
import type { FrontView } from './pressure-lock'

const UP = v3(0, 1, 0)
const RIGHT = v3(1, 0, 0)
const CORONA = 0x9ed7ff
const STEAM = 0xc8ecff
const FILM_WIDTH = [0.84, 1.12, 0.69]

// High byte 010LLLCC: each lane's three chords share one moving gas
// patch. Lanes 0/1 are the compressed roots, 2–5 the two pairs of
// coloured films and 6/7 the incoming cut's mantle. No surface hit.
export function shearBand(frame: DrawFrame, a: V3, b: V3, width: number, tint: number, gain: number,
  lane: number, chord: number): void {
  frame.beams.add(a, b, width, 0x40000000 | (lane << 26) | (chord << 24) | tint, gain * gain)
}

function spit(titan: Titan): number {
  return titan === 'nacre' ? 0x42efff : titan === 'caldera' ? 0xffce64 : 0xff967f
}

// Two unequal outlets in a section normal to the *mouths*, not the lens.
// The attached folds are reconstructed at the recorded age; once torn off,
// each parcel carries its launch velocity and never follows a new aim.
export class ShearKnot {
  private readonly across = v3()
  private readonly up = v3()
  private readonly lag = v3()
  private readonly a = v3()
  private readonly b = v3()
  private readonly jet = v3()
  private phase = 0
  private bow = 0
  private span = 0

  private section(w: World, f: FrontView): void {
    const { axis, velocity, speed } = f
    const seed = hash32(f.start ^ w.options.seed)
    const x = cross(axis, Math.abs(axis.y) < 0.995 ? UP : RIGHT, this.across)
    normalize(x, x)
    cross(x, axis, this.up)
    if (seed & 1) scale(x, -1, x)
    this.phase = (seed >>> 8) * (2 * Math.PI / 16777216) + 13 * STEP * f.age
    this.span = f.radius * (0.78 + 0.78 * smoothstep(0, 18, f.age))
    // Axial momentum bows the hot root into the losing stream. Lateral
    // slip trails the older lip behind the moving stagnation point.
    this.bow = speed / Math.sqrt(28 * 28 + speed * speed)
    const lag = madd(velocity, axis, -dot(velocity, axis), this.lag)
    scale(lag, -0.45 / Math.sqrt(33 * 33 + lengthSq(lag)), lag)
  }

  // t is distance out along the sheet. The phase delay carries a fold
  // from throat to lip; the two faces separate in depth as it opens.
  private fold(f: FrontView, side: number, edge: number, t: number, out: V3): number {
    const wave = Math.sin(this.phase - 3.5 * t + 1.6 * side + 0.72 * edge)
    const ripple = Math.sin(1.83 * this.phase - 6.1 * t + 2.3 * edge - side)
    const flare = 0.28 + 0.13 * f.pressure
    // The impact wave travels out on both faces. At the free rim the
    // two streams peel back, carrying a faster, less coherent wrinkle.
    const angle = 0.99 + 0.11 * side + 0.36 * wave + t * (edge * flare + 0.135 * ripple)
    const reach = this.span * t * (0.98 + 0.18 * side) * (0.92 + 0.072 * wave + 0.06 * ripple + 0.03 * edge)
    const curl = edge * (0.16 + 0.23 * t) + side * 0.23 * wave + 0.16 * t * ripple + this.bow * (0.26 - 0.79 * t)
    madd(f.at, this.across, side * reach * Math.cos(angle), out)
    madd(out, this.up, side * reach * Math.sin(angle), out)
    madd(out, f.axis, reach * curl, out)
    madd(out, this.lag, reach * t, out)
    return wave
  }

  // Leave along a short chord of the emitting fold. Detached drops
  // retain outward momentum even where the thin rim rolls back.
  private launch(f: FrontView, side: number, edge: number, t: number, speed: number): void {
    this.fold(f, side, edge, t, this.a)
    this.fold(f, side, edge, t + 0.14, this.b)
    const jet = sub(this.b, this.a, this.jet)
    madd(jet, sub(this.a, f.at, this.b), 0.24, jet)
    normalize(jet, jet)
    scale(jet, speed, jet)
    madd(jet, f.velocity, 0.55, jet)
  }

  step(w: World, particles: ParticleQueue, front: FrontView): void {
    if (!front.active && w.tick !== front.end) return
    this.section(w, front)
    const { pressure, age } = front
    const seed = hash32(w.tick * 193 ^ w.options.seed)
    if (!front.active) {
      this.rupture(w, particles, front, seed)
      return
    }

    // Sample a different piece of one outlet each tick. Fast incandescent
    // spatter crosses the colder, slower condensate before it mixes out.
    const side = age & 1 ? 1 : -1
    const edge = (seed & 1023) / 512 - 1
    const t = 0.32 + 0.49 * ((seed >>> 10) & 255) / 255
    this.launch(front, side, edge, t, 34 + (3.6 + 1.4 * Math.abs(edge)) * this.span)
    const { a: source, jet } = this
    const titan = edge < 0 ? front.left : front.right
    particles.spawn(w.time, P.Spark, source, jet, 3 + Math.round(4 * pressure), seed,
      0.11 + 0.045 * pressure, 0.12 + 0.065 * pressure, 13, 0.28, 1.42, spit(titan))
    scale(jet, 0.36, jet)
    particles.spawn(w.time, P.Steam, source, jet, 1, hash32(~seed),
      1.45 + 0.19 * this.span, 0.29 + 0.1 * pressure, 4.6, 0.44, 0.27 + 0.16 * pressure, STEAM)
  }

  private rupture(w: World, particles: ParticleQueue, f: FrontView, seed: number): void {
    // No sustaining source after release. A slip vents through both lips;
    // on breakthrough the spray also travels along the winning channel.
    const load = Math.sqrt(f.pressure) * (f.winner ? 1 : 0.66)
    if (!load) return
    w.effects.flash(f.at, STEAM, 8 + 2.6 * f.radius, 22 * load, 0.18)
    for (let i = 0; i < 4; i++) {
      const side = i & 1 ? 1 : -1
      const edge = i < 2 ? -0.76 : 0.92
      const titan = i < 2 ? f.left : f.right
      this.launch(f, side, edge, 0.21, 32 + 49 * load)
      const { a: source, jet } = this
      madd(jet, f.axis, 46 * f.winner * load, jet)
      const key = hash32(seed + i)
      particles.spawn(w.time, P.Spark, source, jet, Math.ceil(15 * load), key,
        0.17, 0.31, 39, 0.63, 1.9 * load, spit(titan))
      scale(jet, 0.48, jet)
      particles.spawn(w.time, P.Steam, source, jet, Math.ceil(3 * load), hash32(key),
        2.2 + 0.35 * f.radius, 0.55, 13, 0.84, 0.63 * load, STEAM)
      if (titan !== 'nacre' && side > 0) {
        particles.spawn(w.time, P.Flame, source, jet, 1, hash32(~key),
          1.8 + 0.39 * f.radius, 0.16, 4, 0.17, 3.8 * load, spit(titan))
      }
    }
  }

  draw(w: World, frame: DrawFrame, front: FrontView): void {
    if (!front.active) return
    this.section(w, front)
    const { at, pressure, left, right } = front
    const pulse = 1 + 0.08 * Math.sin(this.phase * 2.7)
    // One unresolved disc at the clear stagnation point, not a light
    // per fold. The direct pool extends fourteen source radii: the hot
    // root spans about half the loaded sheet's reach in diameter. The
    // moving wrinkles modulate only a small part of its integrated flux.
    const radius = 14 + 2.8 * this.span
    const power = (8 + 11 * pressure) * (1 + 0.25 * (pulse - 1))
    frame.lights.add(at.x, at.y, at.z, radius, STEAM, power)
    for (let side = -1; side <= 1; side += 2) {
      this.ribbon(frame, front, side, 0, CORONA, pulse)
      this.ribbon(frame, front, side, -0.84, TUNING[left].rgb, pulse)
      this.ribbon(frame, front, side, 0.93, TUNING[right].rgb, pulse)
    }
  }

  private ribbon(frame: DrawFrame, f: FrontView, side: number, edge: number, tint: number, pulse: number): void {
    const body = edge === 0
    const lane = (body ? 0 : edge < 0 ? 2 : 4) + (side > 0 ? 1 : 0)
    const width = body ? 1.14 + 0.39 * this.span : 0.32 * this.span
    const gain = pulse * (0.74 + 0.26 * f.pressure)
    let prev = f.at, next = this.a
    for (let j = 0; j < 3; j++) {
      const t = (j + 1) / 3
      const ripple = this.fold(f, side, edge, t, next)
      // Compressed, nearly white throat; the coloured films widen as
      // they leave it, then pinch and shed the free parcels above.
      const aperture = body ? 1.18 - 0.48 * t : FILM_WIDTH[j]
      const load = body ? 1.55 - 1.1 * t : 1.12 - 0.47 * t
      shearBand(frame, prev, next, width * aperture, tint, gain * (load + 0.39 * ripple), lane, j)
      prev = next
      next = next === this.a ? this.b : this.a
    }
  }
}
