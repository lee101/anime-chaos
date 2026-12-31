import {
  TAU,
  cameraView,
  clamp,
  copy,
  distanceSq,
  dot,
  hash32,
  madd,
  normalize,
  saturate,
  set,
  smoothstep,
  sub,
  transformPoint,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind as P } from '../core/scene'
import type { CameraFrame, DrawFrame } from '../core/scene'
import { BAY, MAX_HP, RayHit, STEP, waterLevel } from '../core/world'
import type { BlastExposure, Burst, DamageRequest, Effects, SoundCue } from '../core/world'
import type { JetSink } from './bellows'
import type { EffectsWorld } from './front'
import { Plumes } from './plumes'

const THROAT_RADIUS_SQ = (5 * BAY) ** 2
const THROAT_QUIET = 108

class Contact {
  readonly at = v3()
  readonly direction = v3()
  strength = 0
  until = 0
}

// Give each material its own allowance. A wall of shattering windows cannot
// starve a fuel blast. Keep the strongest contact per neighbourhood, not one
// full particle system per damaged member or per solver tick.
class Lane {
  private readonly pending: Contact[]
  private readonly recent: Contact[]
  private readonly radiusSq: number
  private count = 0
  private cursor = 0
  private allowance: number

  constructor(
    readonly kind: Burst,
    capacity: number,
    private readonly perSecond: number,
    radius: number,
    private readonly cooldown: number,
  ) {
    this.radiusSq = radius * radius
    this.allowance = capacity
    this.pending = Array.from({ length: capacity }, () => new Contact())
    const history = cooldown ? capacity + Math.ceil(perSecond * cooldown * STEP) : 0
    this.recent = Array.from({ length: history }, () => new Contact())
  }

  push(at: Readonly<V3>, strength: number, direction?: Readonly<V3>): void {
    // flush borrows from the next tick for heavy contacts. An exhausted
    // lane discards its candidates, so don't search or normalise them.
    if (this.allowance + this.perSecond * STEP < 1) return
    let slot = this.pending[0]
    let found = false
    for (let i = 0; i < this.count; i++) {
      const other = this.pending[i]
      if (distanceSq(at, other.at) < this.radiusSq) {
        slot = other
        found = true
        break
      }
      if (other.strength < slot.strength) slot = other
    }
    // A hull entry and the displaced surface can report the same strike.
    // Use the stronger displacement but keep the angle of the incoming hull,
    // not the upward surface normal of its pressure wave.
    if (found && this.kind === 'splash') {
      if (slot.direction.y < 0 && (!direction || direction.y >= 0)) {
        slot.strength = Math.max(slot.strength, strength)
        return
      }
      if (direction && direction.y < 0 && slot.direction.y >= 0) {
        slot.strength = Math.max(slot.strength, strength)
        copy(at, slot.at)
        normalize(direction, slot.direction)
        return
      }
    }
    if (!found && this.count < this.pending.length) slot = this.pending[this.count++]
    else if (slot.strength >= strength) return
    slot.strength = strength
    copy(at, slot.at)
    // A landing supplies the velocity of the closing joint. Keep its
    // descent until the powder and the contact normal have been separated.
    if (!direction) set(slot.direction, 0, 0, 0)
    else if (this.kind === 'collapse') copy(direction, slot.direction)
    else normalize(direction, slot.direction)
  }

  // Only steer an uncommitted, radial ignition at this exact seat. A
  // contact normal supplied by a shell or an aircraft takes precedence.
  vent(from: Readonly<V3>, outward: V3): void {
    for (let i = 0; i < this.count; i++) {
      const { at, direction } = this.pending[i]
      if (distanceSq(at, from) < 0.01 && !dot(direction, direction)) copy(outward, direction)
    }
  }

  flush(tick: number, plumes: Plumes): void {
    this.allowance = Math.min(this.pending.length, this.allowance + this.perSecond * STEP)
    while (this.count && this.allowance >= 1) {
      let best = 0
      for (let i = 1; i < this.count; i++) {
        if (this.pending[i].strength > this.pending[best].strength) best = i
      }
      const event = this.pending[best]
      this.pending[best] = this.pending[--this.count]
      this.pending[this.count] = event
      if (this.cooldown) {
        let duplicate = false
        for (let i = 0; i < this.recent.length; i++) {
          const prior = this.recent[i]
          if (
            prior.until > tick &&
            event.strength <= prior.strength * 1.5 &&
            distanceSq(event.at, prior.at) < this.radiusSq
          ) {
            duplicate = true
            break
          }
        }
        if (duplicate) continue
        const sample = this.recent[this.cursor]
        this.cursor = (this.cursor + 1) % this.recent.length
        sample.until = tick + this.cooldown
        sample.strength = event.strength
        copy(event.at, sample.at)
      }
      plumes.trigger(this.kind, event.at, event.strength, event.direction)
      // Particle multiplicity scales with sqrt(strength). Borrow from the
      // next tick for heavy impacts rather than dropping part of a burst.
      this.allowance -= Math.max(1, Math.sqrt(event.strength))
    }
    this.count = 0
  }
}

// The queue is still capturing the field; the slot's exposure belongs
// to its previous use. Apply only free-space attenuation at this stage.
function incident(event: DamageRequest, distance: number): number {
  if (distance > event.radius) return 0
  if (event.falloff === 'flat') return 1
  const t = 1 - distance / event.radius
  return event.falloff === 'quadratic' ? t * t : t
}

// One patch swept by the pressure foot. The fast grains peel away
// first; the lighter suspension is drawn back in as the hot gas rises.
class Scour {
  readonly at = v3()
  readonly slip = v3()
  seed = 0
  tick = 0
  strength = 0
  tint = 0
  wet = false
  wall = false
  bearing = 0
  returning = false
}

class Pulse {
  readonly at = v3()
  color = 0
  radius = 0
  power = 0
  end = 0
  duration = 1
  hot = false

  intensity(now: number): number {
    // Brief white ignition, then a fast roll-off. Small lights (including
    // repeated contacts along a cut) start decaying immediately.
    const decay = !this.hot && this.power >= 24 ? this.duration * 0.72 : this.duration
    const remaining = saturate((this.end - now) / decay)
    const tail = remaining * remaining
    // A fuel flash runs out of white heat ahead of the orange spill.
    return this.power * tail * (this.hot ? 0.56 + 0.44 * tail * tail : 1)
  }
}

interface Voice {
  at: V3
  gain: number
  rate: number
  next: number
  loaded: boolean
}

export class Feedback implements Effects, JetSink {
  get listener(): Readonly<V3> {
    return this.frame.camera.eye
  }

  audio: ((cue: SoundCue, at: Readonly<V3>, gain: number, rate: number) => void) | null = null

  // Kind, peak events/tick, sustained events/s, merge radius (m), refractory ticks.
  private readonly lanes: Record<Burst, Lane> = {
    blast: new Lane('blast', 3, 5, 3.8, 16),
    beamHit: new Lane('beamHit', 2, 18, 3, 4),
    fire: new Lane('fire', 5, 24, 3, 6),
    sparks: new Lane('sparks', 6, 36, 3, 3),
    glass: new Lane('glass', 10, 52, 4, 7),
    chips: new Lane('chips', 9, 52, 4, 6),
    // Resolve consecutive storeys vertically, but don't keep pouring dust
    // out of the very same seam on every support correction.
    collapse: new Lane('collapse', 4, 7, 3.25, 21),
    dust: new Lane('dust', 7, 18, 5.5, 16),
    smoke: new Lane('smoke', 6, 120, 0.8, 0),
    splash: new Lane('splash', 6, 12, 4, 6),
    steam: new Lane('steam', 4, 12, 3, 6),
    shockwave: new Lane('shockwave', 3, 6, 6, 10),
  }
  // The base can be venting at full rate when the crown strikes the
  // neighbouring roof. Reserve outlets at both levels for each direction:
  // air expelled through an edge and the descending slab that squeezed it.
  private readonly vents = new Lane('collapse', 4, 9, 3, 13)
  private readonly upperVents = new Lane('collapse', 4, 9, 3, 13)
  private readonly crush = new Lane('collapse', 3, 6, 4.5, 14)
  private readonly shear = new Lane('collapse', 3, 4, 4.5, 14)
  // A horizontal blow into another building is neither a releasing floor
  // nor loose debris settling at its feet. Keep the first strike per storey.
  private readonly spall = new Lane('dust', 3, 8, 3, 12)
  // A heavy upward jet from a planted sole or newly torn pavement must
  // survive a simultaneous shower of undirected, settling fragment hits.
  private readonly ground = new Lane('dust', 2, 5, 7, 18)
  private readonly order = [
    this.ground,
    this.spall,
    this.upperVents,
    this.vents,
    this.crush,
    this.shear,
    ...Object.values(this.lanes),
  ]
  private readonly voices = new Map<SoundCue, Voice>()
  private readonly throats = Array.from({ length: 4 }, () => ({ at: v3(), flow: 0, until: 0 }))
  private airAfter = 0
  private flow = 0
  private readonly pulses = Array.from({ length: 12 }, () => new Pulse())
  private readonly scours = Array.from({ length: 16 }, () => new Scour())
  private readonly support = { bearingId: 0 }
  private active = 0
  private readonly plumes: Plumes
  private readonly view = new Float32Array(16)
  private readonly offset = v3()
  private readonly sight = { origin: v3(), direction: v3(), range: 0 }
  private readonly cover = new RayHit()
  private kick = 0
  private rumble = 0
  private hurt = 0
  private hp = MAX_HP

  constructor(
    private readonly world: EffectsWorld,
    private readonly frame: DrawFrame,
  ) {
    this.plumes = new Plumes(world, frame.particles, this, frame.sky.wind)
  }

  // Already integrated by connected lip. Lane's maximum and cooldown would
  // discard the contribution of every smaller, still closing tributary.
  discharge(
    outlet: object,
    at: V3,
    direction: V3,
    volume: number,
    speed: number,
    kg: number,
    pressure = 0,
  ): void {
    this.plumes.discharge(outlet, at, direction, volume, speed, kg, pressure)
    if (!this.audio || !pressure || Math.abs(speed) < 10) return
    const { tick } = this.world
    if (tick < this.airAfter) return

    // Air kinetic energy (kJ) limits the report even as a closing gap
    // drives pressure very high. A diffuse, low-head leak stays quiet.
    const drive = 0.0006 * volume * speed * speed * (pressure / (pressure + 0.6))
    if (drive < 0.65) return
    const d2 = distanceSq(at, this.listener)
    if (d2 >= 225 ** 2) return
    for (const prior of this.throats) {
      if (
        tick < prior.until &&
        speed * prior.flow > 0 &&
        distanceSq(at, prior.at) < THROAT_RADIUS_SQ
      ) {
        // A continuing sheet keeps its neighbourhood closed. A genuine
        // reversal can draw air back through the same broken windows.
        prior.until = tick + THROAT_QUIET
        return
      }
    }

    // The two short cloth takes are unvoiced air transients on the city
    // bus. Titan breaths would follow the player's hold and bypass delay.
    const load = Math.sqrt(drive / (drive + 3))
    const gain = load * (1 - d2 / 225 ** 2) * (speed > 0 ? 1.08 : 0.82)
    if (gain < 0.12 || at.y <= waterLevel(this.world, at.x, at.z)) return
    const rate = speed > 0 ? 1.31 + 0.0075 * speed : 1.02 + 0.005 * speed
    this.nominate('cloth', at, gain, rate, Math.sign(speed) * load, d2)
  }

  private breathe(tick: number): void {
    const { at } = this.voices.get('cloth')!
    let oldest = this.throats[0]
    for (const prior of this.throats) if (prior.until < oldest.until) oldest = prior
    copy(at, oldest.at)
    oldest.flow = this.flow
    oldest.until = tick + THROAT_QUIET

    // Seat a simultaneous, local release under the air transient. Never
    // restart a fracture or manufacture a landing for the low register.
    const bed = this.voices.get('collapse')
    if (bed?.gain && distanceSq(at, bed.at) < THROAT_RADIUS_SQ)
      bed.rate *= 1 - 0.13 * Math.abs(this.flow)
    this.flow = 0
  }

  burst(kind: Burst, at: Readonly<V3>, strength: number, direction?: Readonly<V3>): void {
    if (strength <= 0) return
    let lane = this.lanes[kind]
    if (direction && (kind === 'collapse' || kind === 'dust')) {
      const { x, y, z } = direction
      const horizontal = x * x + z * z
      if (kind === 'collapse') {
        // Classify by slope, independent of the speed of the moving joint.
        const vent = strength >= 0.55 && y > 0 && 24 * y * y > horizontal
        if (vent || (y < 0 && 10 * y * y > horizontal)) {
          const high = at.y - this.world.terrain.height(at.x, at.z) > BAY * 1.4
          if (vent) lane = high ? this.upperVents : this.vents
          else lane = high ? this.shear : this.crush
        }
      } else if (strength >= 1.4) {
        if (y > 0 && y * y > horizontal) lane = this.ground
        else if (
          24 * y * y < horizontal &&
          at.y - this.world.terrain.height(at.x, at.z) > BAY * 1.4
        )
          lane = this.spall
      }
    }
    lane.push(at, Math.min(5, strength), direction)
  }

  // Called during capture, while cover is intact. Copy only admitted
  // contacts; the next FIFO detonation immediately reuses the field.
  pressure(event: DamageRequest, field: BlastExposure, face: V3 | undefined, n: V3): void {
    const { from, radius } = event
    const { terrain, tick, hydraulics, structures } = this.world
    const seed = hash32(event.source ^ Math.imul(tick, 6151))
    if (face && face.y > waterLevel(this.world, face.x, face.z)) {
      const incoming = normalize(sub(face, from, this.offset), this.offset)
      const cosine = -dot(incoming, n)
      const distance = Math.sqrt(distanceSq(face, from))
      const weight = incident(event, distance) * cosine
      // A buried seat has no free run even on the nominal incident side.
      if (weight > 0.2 && field.transmission(n.x, n.y, n.z, 0) > 0.5) {
        if (weight > 0.55) this.lanes.blast.vent(from, n)
        const patch = this.patch(event, face, weight, distance, seed)
        if (patch) {
          patch.wall = true
          patch.tint = 0xfff4e5
          madd(face, n, 0.18, patch.at)
          // Keep tangential travel; return 45% of normal speed.
          madd(incoming, n, 1.45 * cosine, patch.slip)
        }
      }
    }
    if (radius < 5 || event.direction) return
    // The centre already owns its flash, ground crack and fountain.
    // Sample separated arcs of the outer skirt, not a second central
    // source. A blocked sector loses its share rather than rotating it.
    const angle = seed * (TAU / 4294967296)
    for (let i = 0; i < 4 && this.active < this.scours.length; i++) {
      const noise = hash32(seed + i)
      const a = angle + i * (Math.PI / 2) + ((noise & 255) - 128) / 420
      const dx = Math.cos(a),
        dz = Math.sin(a)
      const run = radius * (0.4 + (noise >>> 24) / 1240)
      const x = from.x + dx * run,
        z = from.z + dz * run
      const bed = terrain.height(x, z)
      const water = waterLevel(this.world, x, z)
      // Look down from the burst, not up from the pavement. The first
      // bearing can be a roof, including an intact bay beside a breach.
      const grade = Math.max(bed, water)
      const deck = structures.bearingHeight(x, z, Math.max(from.y, grade + 2), this.support)
      if (deck > from.y && deck > grade + 0.12) continue
      const y = Math.max(grade, deck)
      const at = set(this.offset, x, y, z)
      const distance = Math.sqrt(distanceSq(from, at))
      const w = incident(event, distance)
      if (w <= 0.09) continue
      const clear = field.transmission(x - from.x, y - from.y, z - from.z, 0)
      if (clear < 0.6) continue
      const patch = this.patch(event, at, w * clear, distance, noise)
      if (!patch) continue
      if (deck > grade) patch.bearing = this.support.bearingId
      const surface = patch.bearing ? 'concrete' : terrain.surface(x, z)
      patch.wet =
        this.world.options.light === 'storm' ||
        (!patch.bearing && (hydraulics?.film(x, z) ?? 0) > 0.48)
      patch.tint = surface === 'road' ? 0xc1bab1 : surface === 'concrete' ? 0xeee5d9 : 0xe5c4a4
      set(patch.slip, dx, patch.wet ? 0.24 : 0.12, dz)
    }
  }

  private patch(
    event: DamageRequest,
    at: V3,
    weight: number,
    distance: number,
    seed: number,
  ): Scour | undefined {
    const load = (event.impulse ?? 0) * weight
    if (load < 6 || this.active === this.scours.length) return
    for (let i = 0; i < this.active; i++)
      if (distanceSq(at, this.scours[i].at) < 8) return
    const p = this.scours[this.active++]
    copy(at, p.at)
    p.strength = Math.min(2.3, Math.sqrt(load / 22))
    p.seed = seed
    p.wet = p.wall = p.returning = false
    p.bearing = 0
    // The entrained grit trails the incident pressure, not the frame clock.
    const travel = distance / (48 + 22 * p.strength)
    p.tick = this.world.tick + Math.round(travel / STEP)
    return p
  }

  private seat(p: Scour): boolean {
    const { at, bearing } = p
    const { terrain, structures } = this.world
    const bed = terrain.height(at.x, at.z)
    const water = waterLevel(this.world, at.x, at.z)
    let y = bed
    if (bearing) {
      const deck = structures.bearingHeight(at.x, at.z, at.y + 0.25, this.support)
      if (this.support.bearingId !== bearing || Math.abs(deck - at.y) > 0.4 || deck < bed)
        return false
      y = deck
    }
    at.y = Math.max(y, water) + 0.1
    if (water > y) {
      p.wet = true
      p.slip.y = 0.66
    }
    return true
  }

  private retire(i: number): void {
    const patch = this.scours[i]
    this.scours[i] = this.scours[--this.active]
    this.scours[this.active] = patch
  }

  private scour(tick: number): void {
    const { particles } = this.frame
    const { time } = this.world
    const v = this.offset
    for (let i = this.active - 1; i >= 0; i--) {
      const p = this.scours[i]
      if (tick < p.tick) continue
      const { at, seed, slip, strength: k, wall } = p
      // The grade or the waterline can move between the front and the
      // return stroke. Launch at the live interface, not the old datum.
      if (!wall && !this.seat(p)) {
        this.retire(i)
        continue
      }
      const wet = p.wet
      const speed = (wall ? 14 : 10) * k
      if (!p.returning) {
        let run = speed
        if (!wall && !wet) {
          // Budget the hop and the skin against the same exposed run.
          const { sight, cover } = this
          copy(at, sight.origin)
          set(sight.direction, slip.x, 0, slip.z)
          sight.range = 0.54 * speed + 0.44
          cover.distance = Infinity
          cover.id = -1
          this.world.structures.trace(sight, cover)
          run = Math.min(speed, Math.max(0, cover.distance - 0.44) / 0.54)
          if (!run) {
            this.retire(i)
            continue
          }
        }
        set(v, run * slip.x, speed * slip.y, run * slip.z)
        particles.spawn(
          time, wet ? P.Spray : P.Debris, at, v, Math.ceil((wet ? 14 : 5) * k), seed,
          (wet ? 0.12 : 0.19) * k, wet ? 1.15 : 0.38, 3.5 * k * (run / speed),
          wall ? 0.12 : wet ? 0.6 : 0.32,
          1, wet ? 0xe4f2fd : 0x726960,
        )
        // Only loose fines remain to reverse. Water drops and face
        // spalls keep their momentum; their mist leaves with the sheet.
        if (!wall && !wet) {
          // Split the two dry parcels in time: a shallow outward streak
          // with the grit, then just the loose fraction in the inflow.
          set(v, 0.79 * run * slip.x, 0.52 * k, 0.79 * run * slip.z)
          particles.spawn(
            time, P.Dust, at, v, 1, hash32(seed + 1), (2.1 + 0.62 * k) * k,
            0.47, 0.64, 0.2, 0.82, p.tint,
          )
          p.returning = true
          p.tick += Math.round((0.08 + 0.04 * k) / STEP)
          continue
        }
      }
      const drift = speed * (p.returning ? -0.32 : 0.46)
      set(v, drift * slip.x, 2 * k + Math.max(0, slip.y * drift), drift * slip.z)
      particles.spawn(
        time, wet ? P.Steam : P.Dust, at, v, p.returning ? 1 : 2, hash32(seed), (2.9 + k) * k,
        wet ? 0.84 : 1.45, 1.9 * k, wall ? 0.14 : 0.74, 0.68,
        wet ? 0xd7e6ed : p.tint,
      )
      this.retire(i)
    }
  }

  flash(at: Readonly<V3>, rgb: number, radius: number, intensity: number, seconds: number): void {
    if (seconds <= 0 || radius <= 0 || intensity <= 0) return
    const now = this.world.time
    const hot = intensity >= 24 && (rgb >>> 16) > (rgb & 255)
    if (hot) {
      // Spray and flash-boiled film intercept the first radiation near
      // grade. An elevated charge above the same harbour stays brilliant.
      const { x, y, z } = at
      const sea = waterLevel(this.world, x, z)
      const bed = this.world.terrain.height(x, z)
      const rain = this.world.options.light === 'storm' ? 1 : 0
      const wet = sea > bed ? 1 : 0.42 * Math.max(rain, this.world.hydraulics?.film(x, z) ?? 0)
      const loss = wet * (1 - smoothstep(0.6, 4, y - Math.max(bed, sea)))
      intensity *= 1 - 0.32 * loss
      seconds *= 1 - 0.28 * loss
    }
    let chosen = this.pulses[0]
    let cost = Infinity
    for (let i = 0; i < this.pulses.length; i++) {
      const pulse = this.pulses[i]
      const power = pulse.intensity(now)
      if (power > 0 && distanceSq(at, pulse.at) < 9) {
        if (power > intensity) return
        chosen = pulse
        cost = 0
        break
      }
      const weight = power * pulse.radius * pulse.radius
      if (weight < cost) {
        cost = weight
        chosen = pulse
      }
    }
    if (intensity * radius * radius < cost) return
    copy(at, chosen.at)
    chosen.color = rgb
    chosen.hot = hot
    chosen.radius = radius
    chosen.power = intensity
    chosen.duration = seconds
    chosen.end = now + seconds
  }

  sound(cue: SoundCue, at: Readonly<V3>, gain = 1, rate = 1): void {
    this.nominate(cue, at, gain, rate, 0)
  }

  private nominate(
    cue: SoundCue,
    at: Readonly<V3>,
    gain: number,
    rate: number,
    flow: number,
    distance2?: number,
  ): void {
    if (!this.audio || gain <= 0) return
    let voice = this.voices.get(cue)
    if (!voice) {
      voice = { at: v3(), gain: 0, rate: 1, next: 0, loaded: false }
      this.voices.set(cue, voice)
    }
    // A low, loaded contact may take the slot from a scrape or a remote
    // building groan. Use source gain, not camera distance. Keep one winner
    // per cue and leave the full refractory period after the heavy contact.
    const loaded =
      rate <= 0.75 &&
      ((cue === 'chitin' && gain >= 0.56) ||
        (cue === 'stress' && gain >= 0.75) ||
        (cue === 'rebar' && gain >= 0.65))
    if (!voice.gain && this.world.tick < voice.next && (!loaded || voice.loaded)) return
    const heard = gain / Math.sqrt(1 + (distance2 ?? distanceSq(at, this.listener)) / (145 * 145))
    if (voice.gain && (loaded === voice.loaded ? heard <= voice.gain : !loaded)) return
    voice.loaded = loaded
    copy(at, voice.at)
    voice.gain = heard
    voice.rate = rate
    if (cue === 'cloth') this.flow = flow
  }

  shake(at: Readonly<V3>, strength: number): void {
    const amplitude =
      Math.min(5, strength) / (1 + distanceSq(at, this.frame.camera.eye) / (185 * 185))
    this.kick = Math.max(this.kick, amplitude)
    this.rumble = Math.max(this.rumble, amplitude)
  }

  step(): void {
    const { tick, player } = this.world
    for (let i = 0; i < this.order.length; i++) this.order[i].flush(tick, this.plumes)
    if (this.active) this.scour(tick)
    this.plumes.step()
    this.kick *= Math.exp(-11 * STEP)
    this.rumble *= Math.exp(-3.6 * STEP)
    this.hurt = saturate(this.hurt * Math.exp(-3 * STEP) + Math.max(0, this.hp - player.hp) / 160)
    this.hp = player.hp
    if (this.flow) this.breathe(tick)
    for (const [cue, voice] of this.voices) {
      if (!voice.gain) continue
      this.audio?.(cue, voice.at, voice.gain, voice.rate)
      voice.gain = 0
      voice.next = tick + 5
      if (cue === 'cloth') this.airAfter = tick + 44
    }
  }

  // Only the exposed part of a detonation can wash the lens. Keep point
  // lights independent: even an unseen flash can light a visible wall.
  private visibility(camera: CameraFrame, pulse: Pulse, tanHalfFov: number): number {
    const { eye, focus, cutawayRadius } = camera
    const { x, y, z } = transformPoint(this.view, pulse.at, this.offset)
    const depth = -z
    if (depth < camera.near || depth > camera.far) return 0
    const edge = Math.max(Math.abs(x) / camera.aspect, Math.abs(y)) / (depth * tanHalfFov)
    if (edge >= 1) return 0
    const distance2 = distanceSq(eye, pulse.at)
    const distance = Math.sqrt(distance2)
    const lens = (1 - smoothstep(0.72, 1, edge)) / (1 + distance2 / (240 * 240))

    // Match the renderer's shoulder-to-aim opening. Along one sightline
    // the separation from this cut grows linearly up to the focus plane.
    let start = 0
    if (cutawayRadius > 0) {
      const boom = transformPoint(this.view, focus, this.offset)
      const ratio = -boom.z / depth
      const side = x * ratio
      const gap = Math.abs(side - clamp(side, Math.min(0, boom.x), Math.max(0, boom.x)))
      if (ratio > 0) start = distance * ratio * Math.min(1, cutawayRadius / gap)
    }
    const { sight, cover } = this
    sight.range = distance - start
    // The emitter can sit inside the rupturing bay. A wall in its own
    // luminous core isn't intervening cover like the next street over.
    const core = pulse.hot ? Math.min(0.12 * pulse.radius, BAY) : 0.25 * pulse.radius
    if (sight.range <= core) return lens
    normalize(sub(pulse.at, eye, sight.direction), sight.direction)
    madd(eye, sight.direction, start, sight.origin)
    cover.distance = Infinity
    cover.id = -1
    this.world.structures.trace(sight, cover)
    return lens * (1 - smoothstep(core, 2.6 * core, sight.range - cover.distance))
  }

  draw(frame: DrawFrame): void {
    const { camera } = frame
    const t = this.world.time
    // Two damped bands: a short sharp displacement over a low rolling tremor.
    // Sampling from the simulation clock keeps repeated draws identical and
    // never alters the actual yaw, pitching limits or ray through the sight.
    const a = 0.0023 * this.kick
    const b = 0.0013 * this.rumble
    set(
      camera.shake,
      a * Math.sin(t * 87 + 1.5) + b * Math.sin(t * 32),
      a * 0.71 * Math.sin(t * 106) + b * Math.sin(t * 23 + 1),
      a * 0.34 * Math.sin(t * 73) + b * 0.8 * Math.sin(t * 27),
    )
    frame.damage = this.hurt
    this.plumes.draw(frame.lights)
    let tanHalfFov = 0
    let stops = 0
    for (let i = 0; i < this.pulses.length; i++) {
      const pulse = this.pulses[i]
      const power = pulse.intensity(t)
      if (power < 0.01) continue
      const { x, y, z } = pulse.at
      // A hot charge starts compact. Its orange spill reaches farther as
      // the flame expands, after the white core has spent most of its heat.
      // Keep the independent direct flash and its sightline below intact.
      const radius = pulse.hot
        ? pulse.radius * (1 - 0.4 * ((pulse.end - t) / pulse.duration) ** 2)
        : pulse.radius
      frame.lights.add(x, y, z, radius, pulse.color, power)
      // Only broad, bright flashes wash the lens. Use peak instead of summing
      // so overlapping fuel cells don't stack into a long white screen.
      if (pulse.power < 24 && !pulse.hot) continue
      const area = pulse.radius * Math.sqrt(power) - 110
      if (area <= 0) continue
      if (!tanHalfFov) {
        cameraView(camera.eye, camera.yaw, camera.pitch, camera.roll, this.view)
        tanHalfFov = Math.tan(camera.fovY * 0.5)
      }
      stops = Math.max(stops, (area * this.visibility(camera, pulse, tanHalfFov)) / 142)
    }
    // A smooth exposure shoulder leaves detail in nearby chain reactions
    // instead of holding the whole screen at peak wash for several ticks.
    frame.flash = stops / (1 + 0.64 * stops)
  }
}
