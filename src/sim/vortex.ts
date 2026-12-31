import {
  TAU,
  copy,
  cross,
  dot,
  hash32,
  lerp3,
  madd,
  normalize,
  scale,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { ParticleKind } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { sampleSpout } from '../core/squall'
import { STEP, wetSample } from '../core/world'
import { TUNING } from './combat'
import type { WeaponView } from './combat'

const CYAN = TUNING.nacre.rgb
const ICE = 0x98faff
const DEEP = 0x18bdff
// Bright leading edge followed by a long, broken wake. Sample in material
// coordinates so the highlights travel with the air, not along fixed dashes.
const CREST = [1, 0.79, 0.52, 0.32, 0.19, 0.08, 0]
const SPANS = 9
const UP = v3(0, 1, 0)
const RIGHT = v3(1, 0, 0)
// Raised rear lips, in the same bind space and charge order as the skin mask.
const SOCKETS = [v3(0.23, 43.45, 20.7), v3(0.23, 48.6, 20.37), v3(0.23, 53.4, 19.12)]

function ring(
  s: WeaponView,
  at: V3,
  normal: V3,
  diameter: number,
  life: number,
  gain: number,
): void {
  const { time, tick } = s.world
  s.particles.spawn(
    time,
    ParticleKind.Pressure,
    at,
    normal,
    1,
    hash32(tick * 103 + Math.round(diameter)),
    diameter,
    life,
    0,
    0,
    gain,
    gain > 1 ? ICE : CYAN,
  )
}

// A local orthonormal section through the *mouth ray*, never a camera-facing
// sprite. Keep the same handedness over roofs, on vertical faces and in air.
export class Vortex {
  private readonly across = v3()
  private readonly up = v3()
  private readonly spot = v3()
  private readonly start = v3()
  private readonly flash = v3()
  private readonly flashAxis = v3()
  private flashTick = -Infinity
  private readonly wet = wetSample()
  private readonly gust = v3()
  private readonly intake = v3()
  private readonly spill = v3()
  private lastDraw = -Infinity
  private gathered = 0
  private spillTick = -Infinity
  private spillLoad = 0
  private spread = 0
  private roll = 0

  private section(axis: V3): void {
    const x = cross(axis, Math.abs(axis.y) < 0.995 ? UP : RIGHT, this.across)
    normalize(x, x)
    cross(x, axis, this.up)
  }

  charge(s: WeaponView): void {
    const { player, tick } = s.world
    if (player.power !== 'charging') return
    // Catch the travelling front once per socket, not once per draw.
    const lead = 1.08 * s.wave - 0.04
    for (const socket of SOCKETS) {
      const gap = lead - (socket.y - 27) / 36
      if (gap < 0 || gap >= (1.08 * STEP) / TUNING.nacre.charge) continue
      const at = s.pose.point(B.Chest, socket, this.spot)
      const normal = sub(at, s.pose.pivots[B.Chest], this.up)
      ring(s, at, normalize(normal, normal), 6.6, 0.135, 0.45)
    }
    if (s.wave > 0.72 && tick % 7 === 0) {
      const at = madd(player.mouth, s.axis, 1.7, this.spot)
      ring(s, at, s.axis, 13, 0.14, -0.58)
    }
  }

  pull(
    s: WeaponView,
    tick: number,
    phase: number,
    sink: V3,
    radius: number,
    waterWork: number,
  ): void {
    const { axis, world: w } = s
    const { mouth } = w.player
    if (waterWork > 0) {
      // Only work on the same patch feeds this jet. A fast sweep still
      // leaves the old water moving, but cannot carry its spray to a
      // different berth. Nothing here applies force to the simulation.
      const at = w.aim.hit.point
      const gap = sub(at, this.intake, this.spot)
      this.gathered = waterWork + this.gathered * (36 / (36 + dot(gap, gap)))
      this.lastDraw = w.tick
      copy(at, this.intake)
    }
    if (!tick) {
      w.effects.sound('pull', mouth, 1.2)
      w.effects.flash(mouth, CYAN, 24, 9, 0.14)
      w.effects.shake(mouth, 0.48)
    }
    const depth = dot(sub(sink, mouth, this.spot), axis)
    if (depth <= 3) return
    const compression = smoothstep(0.45, 1, phase)
    this.section(axis)
    this.roll = -TAU * (0.29 * phase + 0.13 * phase * phase)
    this.spread = Math.min(depth * 0.21, radius * (0.68 - 0.32 * compression))
    if (depth < 12) return
    this.condense(s, sink, depth, phase, compression, radius)
    const hit = w.aim.hit
    if (hit.kind === 'miss' || tick % 4) return
    // A fleck and its cyan glint start together on the exposed surface.
    // Their different drag separates them on the return trip. Both coast
    // in world space even if the next ray goes through a newly opened bay.
    const turn = this.roll + tick * 0.57
    const speed = Math.min(224, (hit.distance - 5) * 1.63)
    const swirl = Math.min(23, speed * 0.16)
    const v = scale(axis, -speed, this.start)
    madd(v, this.across, swirl * Math.cos(turn), v)
    madd(v, this.up, swirl * Math.sin(turn), v)
    const seed = hash32(w.tick ^ hit.id)
    s.particles.spawn(
      w.time,
      ParticleKind.Spark,
      hit.point,
      v,
      1,
      seed,
      0.31,
      0.52,
      2,
      0,
      2.6,
      DEEP,
    )
    if (waterWork > 0) {
      // The draw lifts a torn sheet toward the moving eye. Keep the
      // actual surface velocity and let wind and gravity take it from here.
      const load = Math.sqrt(waterWork / (waterWork + 260))
      const flow = w.hydraulics!.sample(hit.point.x, hit.point.z, this.wet)
      sub(sink, hit.point, v)
      scale(v, 1.45 * load, v)
      if (flow) madd(v, this.wetVelocity(), 0.67, v)
      v.y += 6 * load
      s.particles.spawn(
        w.time,
        ParticleKind.Spray,
        hit.point,
        v,
        Math.ceil(11 * load),
        hash32(~seed),
        this.dropSize(s, hit.point, v, 0.27),
        1.45,
        4.2,
        1.3,
        load,
        0xe3f9ff,
      )
    } else if (hit.kind === 'structure' || hit.kind === 'prop' || hit.kind === 'terrain')
      s.particles.spawn(
        w.time,
        ParticleKind.Debris,
        hit.point,
        v,
        1,
        seed,
        0.86,
        0.5,
        2,
        0,
        1,
        hit.kind === 'terrain' ? 0x918573 : 0xa5b5bb,
      )
  }

  // t runs from the posed jaw to the open rim of the rolling suction centre.
  // Each fold has its own pitch and radius; increasing phase and decreasing
  // t both turn in the same sense as the loaded strips in Tide.
  private fold(mouth: V3, sink: V3, arm: number, t: number, out: V3): V3 {
    const eddy = Math.sin(11 * t - 4 * this.roll + 2.6 * arm)
    const angle = this.roll + 2.27 * arm + (2.8 + 0.46 * arm) * (t - 1) + 0.12 * eddy
    const r = this.spread * t * (1.38 - 0.38 * t) * (1 - 0.16 * arm + 0.09 * eddy)
    lerp3(mouth, sink, t, out)
    madd(out, this.across, r * Math.cos(angle), out)
    return madd(out, this.up, r * Math.sin(angle), out)
  }

  private filaments(
    frame: DrawFrame,
    mouth: V3,
    sink: V3,
    phase: number,
    depth: number,
    coast = 0,
  ): void {
    const scale = smoothstep(3, 22, depth) * (1 - 1.65 * coast)
    const width = (0.45 + 0.72 * scale) * (1 + 0.5 * smoothstep(80, 220, depth))
    // Slide the actual chord ends, clipping the two partial chords at the
    // lip and jaw. No closing circles, axial core or per-segment lights.
    const arms = coast ? 2 : 3
    for (let arm = 0; arm < arms; arm++) {
      const slide = (14.6 + arm * 1.1) * phase + arm * 2.37
      const whole = Math.floor(slide)
      const shift = slide - whole
      // After rupture the last two thin wakes travel on toward the jaw.
      // Clip their far ends in material coordinates: no new contact or
      // pressure front is drawn during the unloaded part of the cycle.
      const end = 1 - coast * (1.52 + 0.22 * arm)
      let prev = this.fold(mouth, sink, arm, end, this.start)
      let next = this.spot
      for (let j = 0; j <= SPANS; j++) {
        const t = Math.max(0, 1 - (j + shift) / SPANS)
        if (t >= end) continue
        this.fold(mouth, sink, arm, t, next)
        const crest = CREST[(whole - j + 2 * CREST.length) % CREST.length]
        const fraction = Math.min((end - t) * SPANS, j === SPANS ? 1 - shift : 1)
        const gain = (0.09 + 0.45 * crest) * scale * Math.min(1, 3 * fraction)
        if (crest && gain) {
          frame.beams.add(
            prev,
            next,
            width * (0.51 + 0.65 * crest + 0.32 * t),
            arm === 1 ? ICE : DEEP,
            gain * gain,
          )
        }
        const swap = prev
        prev = next
        next = swap
      }
    }
  }

  // Seed two ragged folds of condensation in the same clockwise flow as
  // the torn skin. A parcel coasts down a short chord and evaporates; it
  // never pivots in world space to follow the player's next aim sample.
  private condense(
    s: WeaponView,
    sink: V3,
    depth: number,
    phase: number,
    compression: number,
    radius: number,
  ): void {
    const { axis, world: w } = s
    const { mouth } = w.player
    const roll = this.roll
    const width = Math.min(depth * 0.32, radius * (0.76 - 0.53 * compression))
    const shift = (w.tick * 0.618034) % 1
    const fold = (w.tick & 1) * Math.PI
    const reach = Math.min(depth * 0.36, 15)
    for (let i = 0; i < 3; i++) {
      const t = (i + shift) / 3
      const angle = roll + fold + 3.65 * (t - 1)
      const x = Math.cos(angle),
        y = Math.sin(angle)
      const band = 0.19 + 0.81 * t
      const r = width * band * (0.93 + 0.12 * Math.sin(3 * angle + phase))
      const at = madd(sink, axis, -reach * (1 - t), this.spot)
      madd(at, this.across, r * x, at)
      madd(at, this.up, r * y, at)
      const v = scale(axis, -reach * (0.55 + 1.3 * t), this.start)
      madd(v, this.across, r * (2.35 * y - 3.1 * x), v)
      madd(v, this.up, -r * (2.35 * x + 3.1 * y), v)
      s.particles.spawn(
        w.time,
        ParticleKind.Steam,
        at,
        v,
        1,
        hash32(4 * w.tick + i),
        1.75 + 0.19 * r,
        0.3,
        2.2,
        0.45,
        // Droplets centrifuge into the outer fold. As the eye contracts
        // don't superpose three full columns of mist over the intake.
        (0.64 - 0.23 * t) * (0.45 + 0.55 * smoothstep(0.18, 0.78, band)),
        0xabe0ec,
      )
    }

    // Shed mist and glints down a short chord of the same moving fold.
    // The contact can change next tick; these parcels keep their velocity.
    const arm = w.tick % 3
    const t = 0.22 + 0.78 * shift
    const at = this.fold(mouth, sink, arm, t, this.spot)
    const v = this.fold(mouth, sink, arm, t - Math.min(0.22, 0.54 * t), this.start)
    sub(v, at, v)
    scale(v, 1 / 0.16, v)
    s.particles.spawn(
      w.time,
      ParticleKind.Spark,
      at,
      v,
      3,
      hash32(~w.tick),
      0.23 + 0.1 * t,
      0.17,
      8,
      1.1,
      1.6,
      0x56bcff,
    )
    s.particles.spawn(
      w.time,
      ParticleKind.Steam,
      at,
      scale(v, 0.67, v),
      1,
      hash32(4 * w.tick + 3),
      Math.min(2.5 + 2.8 * t, depth * t * 0.6),
      0.28,
      2.5,
      0.55,
      0.6,
      0xade4ff,
    )
  }

  // Headwind shreds the water skin into faster-responding drops. Leave
  // the launch momentum alone: the advector already integrates the gust.
  private dropSize(s: WeaponView, at: V3, v: V3, size: number): number {
    const spout = s.world.spout
    const air = this.gust
    if (!spout || !sampleSpout(spout, at, air)) return size
    const wind = smoothstep(0, 24 ** 2, dot(air, air))
    sub(air, v, air)
    return size * (1 - 0.43 * wind * smoothstep(24 ** 2, 82 ** 2, dot(air, air)))
  }

  private wetVelocity(): V3 {
    const { vx, vz, rise } = this.wet
    const v = this.spot
    v.x = vx
    v.y = Math.max(-3, Math.min(5, rise))
    v.z = vz
    return v
  }

  breaker(s: WeaponView, at: V3, x: number, z: number, speed: number, seed: number): void {
    const { world: w, particles } = s
    const v = this.start
    // The outer skirt shears low and wide. These heavy drops are
    // already falling as the higher central rebound starts to open.
    const lift = 0.41 + ((seed >>> 8) & 255) / 720
    v.x = (0.89 * x - 0.18 * z) * speed
    v.y = lift * speed
    v.z = (0.89 * z + 0.18 * x) * speed
    if (w.hydraulics!.sample(at.x, at.z, this.wet)) madd(v, this.wetVelocity(), 0.52, v)
    const strength = Math.min(1, speed / 12)
    particles.spawn(
      w.time,
      ParticleKind.Spray,
      at,
      v,
      Math.ceil(1.9 * speed),
      seed,
      this.dropSize(s, at, v, 0.62),
      2.6,
      0.38 * speed,
      1.8,
      1.62 * strength,
      0xeffaff,
    )
    // A broad, slower fan of atomised water under the ballistic fingers.
    scale(v, 0.46, v)
    particles.spawn(
      w.time,
      ParticleKind.Steam,
      at,
      v,
      3,
      hash32(~seed),
      5.2,
      1.12,
      4.5,
      1.6,
      0.72 * strength,
      0xe4f5f9,
    )
  }

  // The channel can be released part-way through a pull. The surge
  // already in the basin then breaks without a detonation. Keep the
  // previous outlet alive while the next stroke gathers elsewhere.
  wash(s: WeaponView): void {
    const { world: w } = s
    if (this.gathered && w.tick > this.lastDraw + 1) {
      copy(this.intake, this.spill)
      this.spillTick = this.lastDraw + 1
      this.spillLoad = Math.sqrt(this.gathered / (this.gathered + 4800))
      this.gathered = 0
    }
    const ticks = w.tick - this.spillTick
    if (ticks < 5 || ticks > 87 || ticks % 3) return
    const t = ticks * STEP
    const pressure = this.spillLoad * smoothstep(0.04, 0.23, t) * (1 - smoothstep(0.54, 1.46, t))
    const sea = w.hydraulics!
    const seed = hash32(w.tick * 293)
    const angle = seed * (TAU / 4294967296)
    const dx = Math.cos(angle)
    const dz = Math.sin(angle)
    const wet = this.wet
    // Sample a rising central finger and two shoulders of the outgoing
    // bore. This is only a search window: spray needs a real mobile,
    // aerated column, with clearance, at its current measured height.
    for (let side = -1; side <= 1; side++) {
      const radius = side ? side * (8 + 8.3 * t) : 1.2 + ((seed >>> 8) & 255) / 88
      const x = this.spill.x + radius * dx
      const z = this.spill.z + radius * dz
      if (!sea.sample(x, z, wet) || wet.depth < 0.1 || wet.foam <= 0) continue
      const datum = w.terrain.water(x, z)
      const head = datum === -Infinity ? 0 : Math.max(0, wet.level - datum)
      const outward = side * (wet.vx * dx + wet.vz * dz)
      const run = Math.max(0, wet.rise + outward) + 0.95 * head
      const load = pressure * smoothstep(0.06, 1.85, run) * smoothstep(0, 0.14, wet.foam)
      if (load < 0.07 || w.structures.bearingHeight(x, z, wet.level + 6) > wet.level) continue
      const at = this.start
      at.x = x
      at.y = wet.level + 0.1
      at.z = z
      const v = this.wetVelocity()
      const speed = (side ? 11 : 32) * load
      const push = side ? 11 * side : 6
      v.x += (dx * push - 3 * dz) * load
      v.y = Math.max(2, v.y + speed)
      v.z += (dz * push + 3 * dx) * load
      s.particles.spawn(
        w.time,
        ParticleKind.Spray,
        at,
        v,
        Math.ceil((side ? 12 : 24) * load),
        hash32(seed + side),
        this.dropSize(s, at, v, side ? 0.51 : 0.86),
        1.3 + 0.09 * speed,
        1.5 + 0.31 * speed,
        side ? 1.5 : 2.6,
        (side ? 1.55 : 2.15) * load,
        0xf4fcff,
      )
      if (!side) {
        // A compact, slower mist foot connects the successive torn sheets
        // to the crest. Only the ballistic drops reach the crown.
        scale(v, 0.45, v)
        s.particles.spawn(
          w.time,
          ParticleKind.Steam,
          at,
          v,
          3,
          hash32(~seed),
          6.5,
          0.95,
          3.2,
          2.2,
          0.97 * load,
          0xe5f4fc,
        )
      }
    }
  }

  burst(s: WeaponView, radius: number, immersion: number): void {
    const { axis, world: w, particles } = s
    const { hit } = w.aim
    const normal = hit.kind === 'miss' ? scale(axis, -1, this.up) : hit.normal
    const at = madd(hit.point, normal, hit.kind === 'miss' ? 0 : 0.85, this.flash)
    copy(axis, this.flashAxis)
    this.flashTick = w.tick
    if (immersion && !this.gathered) {
      // A hull can intercept the mouth ray while the shell still strikes
      // exposed water on its flanks.
      this.spillLoad = immersion
      this.spillTick = w.tick
      copy(hit.point, this.spill)
    }
    // A compression front travels across the exposed face, not a disc
    // normal to the viewer. Water takes part of its energy into the bore.
    ring(s, at, normal, 2 * radius, 0.24, 0.37 - 0.26 * immersion)
    const velocity = madd(scale(axis, -9, this.start), normal, 12, this.start)
    particles.spawn(
      w.time,
      ParticleKind.Spark,
      at,
      velocity,
      34,
      hash32(w.tick),
      0.17,
      0.29,
      90,
      1.8,
      1.25,
      0x12deff,
    )
    particles.spawn(
      w.time,
      ParticleKind.Steam,
      at,
      velocity,
      13,
      hash32(~w.tick),
      5.8,
      0.43,
      59,
      2.7,
      0.49,
      ICE,
    )
    w.effects.flash(at, ICE, 37, 23 - 8 * immersion, 0.21)
    w.effects.shake(at, 2.8)
    w.effects.sound('blast', at, 1.15, 0.84)
  }

  draw(s: WeaponView, frame: DrawFrame, phase: number, sink: V3): void {
    const { world: w, axis, wave, glow } = s
    const { lights, beams } = frame
    const { spot, start } = this
    // A completed shell survives release. Its hot centre does not follow the
    // next aim sample, nor does it depend on a nearby wall to catch the light.
    const age = (w.tick - this.flashTick) * STEP
    if (age < 0.145) {
      const heat = 1 - age / 0.145
      madd(this.flash, this.flashAxis, -2 * heat, start)
      beams.add(start, this.flash, 4 + 7 * heat, CYAN, 11 * heat * heat)
    }
    if (!glow) return
    const lead = 1.08 * wave - 0.04
    for (const socket of SOCKETS) {
      const gap = lead - (socket.y - 27) / 36
      if (gap < -0.04) break
      const strength = smoothstep(-0.04, 0.035, gap) * (1.7 + 4 * (1 - smoothstep(0, 0.18, gap)))
      s.pose.point(B.Chest, socket, spot)
      lights.add(spot.x, spot.y, spot.z, 8.4, CYAN, strength * glow)
    }
    const power = glow * smoothstep(0.63, 1, wave)
    if (!power) return
    const { mouth } = w.player
    const { point, distance } = w.aim.hit
    const loaded = phase > 0 && phase < 1
    const pulse = 1 + 0.1 * Math.cos(loaded ? TAU * 7 * phase : 47 * w.time)
    lights.add(mouth.x, mouth.y, mouth.z, 18, CYAN, (loaded ? 12 : 5) * power * pulse)
    if (distance <= 0.01) return
    madd(mouth, axis, Math.min(distance, loaded ? 4 : 1.7), spot)
    beams.add(mouth, spot, (loaded ? 4.7 : 3.1) * power, CYAN, power * pulse * 4)
    if (!phase) return
    const depth = dot(sub(sink, mouth, spot), axis)
    if (!loaded) {
      if (depth > 3) this.filaments(frame, mouth, sink, phase, depth, age)
      return
    }
    const squeeze = smoothstep(0.45, 1, phase)
    // Light the actual vapour and fragments from behind. The eye and lip
    // converge while the pulses run back down the throat toward the jaw.
    lights.add(sink.x, sink.y, sink.z, 25 - 4 * squeeze, CYAN, (6 + 5 * squeeze) * pulse)
    const contact = lerp3(point, sink, 0.25, spot)
    beams.add(contact, point, 1.7 + squeeze, CYAN, 1.1 + 1.9 * squeeze)
    if (depth > 3) this.filaments(frame, mouth, sink, phase, depth)
    if (depth < 12) return
    const eye = madd(sink, axis, -Math.min(depth * 0.33, 14 - 7 * squeeze), spot)
    lights.add(eye.x, eye.y, eye.z, 21 - 6 * squeeze, CYAN, (5 + 3 * squeeze) * pulse)
    // Keep spill on the two returning fronts, not a chain of lamps along
    // the axis. Crossfade each before it re-enters at the far end.
    if (depth > 36) {
      for (let i = 0; i < 2; i++) {
        const t = 1 - ((1.7 * phase + 0.5 * i) % 1)
        const envelope = smoothstep(0, 0.18, t) * (1 - smoothstep(0.79, 1, t))
        if (envelope < 0.01) continue
        const at = this.fold(mouth, sink, i, t, spot)
        lights.add(at.x, at.y, at.z, 23, DEEP, 6.4 * envelope)
      }
    }
  }
}
