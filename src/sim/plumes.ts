import {
  TAU,
  copy,
  distanceSq,
  dot,
  hash32,
  lengthSq,
  madd,
  normalize,
  saturate,
  scale,
  set,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind as P } from '../core/scene'
import type { ParticleQueue, PointLights } from '../core/scene'
import { BAY, GRAVITY, RayHit, STEP, waterLevel, wetSample } from '../core/world'
import type { Burst, Effects } from '../core/world'
import { DustFronts } from './front'
import type { EffectsWorld } from './front'

// Retain only the last freely rising packet, never gas stopped by a
// soffit. Predict its centre over one shedding interval (<0.4 s) with
// the mean soot drag. The actual particles keep their own immutable paths.
class Wake {
  readonly at = v3()
  private readonly velocity = v3()
  open = false

  release(p: V3, v: V3, limit: number): void {
    this.open = limit === Infinity
    if (!this.open) return
    copy(p, this.at)
    copy(v, this.velocity)
  }

  advance(t: number, wind: V3): V3 {
    const { at, velocity: v } = this
    const decay = Math.exp(-1.18 * t)
    const travel = (1 - decay) / 1.18
    const drift = 0.71 + (0.34 * t) / (1.8 + t)
    const hot = 9.4 * saturate((v.y - 2.6) / 10.4) + 3.8 * saturate((v.y - 8) / 13)
    const lift = 6.1 + hot / (1 + 0.32 * t)
    madd(at, v, travel, at)
    madd(at, wind, (t - travel) * drift, at)
    at.y += (t - travel) * lift
    const mix = (1 - decay) * drift
    return set(v, v.x * decay + wind.x * mix, lift + (v.y - lift) * decay, v.z * decay + wind.z * mix)
  }
}

class Jet {
  readonly velocity = v3()
  readonly rim = new Wake()
  opening = 0
  launch = 0
  next = 0
  drag = 0
  life = 0
}

class Ignition {
  readonly origin = v3()
  readonly at = v3()
  readonly normal = v3()
  readonly axis = v3()
  readonly outflow = v3()
  readonly lift = v3()
  readonly jets = [new Jet(), new Jet(), new Jet()]
  born = -Infinity
  fed = -Infinity
  beam = false
  pool = false
  scale = 0
  angle = 0
  fall = 0
  floor = -Infinity
  duration = 0
  nextFold = 0
  eruption = 0
  smoulder = 0

  // Distinct streams for the feeder, crown and return lip. The GPU
  // checks separation as well, since a rupture slot can be reused.
  constructor(readonly stream: number) {}
}

// Only sources persist on the CPU. GPU particles are independent of source
// recycling and retain the original simulation timestamp through frame skips.
export class Plumes {
  private readonly hot = Array.from({ length: 12 }, (_, i) => new Ignition(64 + 3 * i))
  private readonly wicks = Array.from({ length: 16 }, (_, i) => ({
    stream: (100 + i) << 24,
    at: v3(),
    drift: v3(),
    wake: new Wake(),
    tick: -Infinity,
    phase: 0,
    peak: 0,
    scale: 0,
  }))
  // The same eight slots track falling spall or the trailing fold of
  // an elevated jet. Neither can launch a second pressure front.
  private readonly spalls = Array.from({ length: 8 }, () => ({
    origin: v3(),
    vx: 0,
    vz: 0,
    born: -Infinity,
    width: 0,
    seed: 0,
    foldLife: 0,
  }))
  private nextSpall = 0
  private readonly fronts: DustFronts
  private readonly velocity = v3()
  private readonly position = v3()
  private readonly surface = v3()
  private readonly wet = wetSample()
  private readonly escape = v3()
  private readonly draft = v3()
  private readonly vent = { origin: v3(), direction: v3(), range: 0, ignoreDebris: true }
  private readonly hit = new RayHit()
  private serial = 0

  constructor(
    private readonly world: EffectsWorld,
    private readonly particles: ParticleQueue,
    private readonly fx: Effects,
    private readonly wind: Readonly<V3>,
  ) {
    this.fronts = new DustFronts(world, particles)
  }

  private seed(): number {
    return hash32(this.world.options.seed ^ Math.imul(++this.serial, 0x9e3779b1))
  }

  private emit(
    kind: P,
    at: V3,
    count: number,
    size: number,
    life: number,
    jitter: number,
    radius: number,
    intensity = 1,
    tint = 0xffffff,
    seed = this.seed(),
  ): void {
    this.particles.spawn(
      this.world.time,
      kind,
      at,
      this.velocity,
      Math.ceil(count),
      seed,
      size,
      life,
      jitter,
      radius,
      intensity,
      tint,
    )
  }

  discharge(
    outlet: object,
    at: V3,
    d: V3,
    volume: number,
    speed: number,
    kg: number,
    pressure = 0,
  ): void {
    const { world, velocity: v, vent, hit } = this
    if (at.y <= waterLevel(world, at.x, at.z)) {
      if (speed > 0 && world.hydraulics?.sample(at.x, at.z, this.wet))
        this.wash(at, Math.cbrt(volume), d.x * speed, d.y * speed, d.z * speed)
      return
    }
    // Keep the narrow sheet inside its cleared run. A reversing throat
    // draws a short tongue inward, never a second travelling pressure head.
    const sign = Math.sign(speed)
    set(vent.origin, at.x, at.y, at.z)
    set(vent.direction, sign * d.x, sign * d.y, sign * d.z)
    vent.range = speed > 0 ? BAY * 2 : BAY / 2
    hit.id = -1
    hit.distance = Infinity
    world.structures.trace(vent, hit)
    const run = Math.min(hit.distance, vent.range)
    if (run <= 0) return
    // A pinched throat can read high static pressure with almost no work
    // left. Only the dynamic head (kPa) can strip fines into the free jet.
    // A stalled packet spends its entire powder share here at the lip.
    const head = Math.min(pressure, 0.0006 * speed * speed)
    const strip = head / (head + 0.42)
    const carried =
      speed > 0
        ? this.fronts.discharge(outlet, at, d, volume, speed, kg * (0.54 + 0.36 * strip))
        : 0
    if (kg <= 0) return
    // Bellows supplies a packet volume, not the size of the whole room.
    // Use its equivalent diameter and spread only over the jet's free run.
    // The heavier residue follows the gas less readily than stripped fines.
    const diameter = Math.cbrt((6 * volume) / Math.PI)
    const life = Math.min(0.76, 0.26 + 0.018 * Math.abs(speed))
    // Match the mean drag of the free jet. A wide-open throat can
    // sustain a train of fast, narrow streaks. At a pinched outlet
    // the same residue stalls, spreads and falls out close to the wall.
    const slip = Math.abs(speed) * (0.32 + 0.42 * strip)
    const dragTime = (1 - Math.exp(-1.18 * life)) / 1.18
    const travel = Math.min(run, slip * dragTime)
    const width = diameter + 0.08 * travel
    const drive = (sign * travel) / dragTime
    const spent = slip - Math.abs(drive)
    set(v, d.x * drive, d.y * drive - Math.min(3, 0.16 * spent), d.z * drive)
    const density = 1.85 * saturate((180 * (kg - carried)) / (width * width))
    this.emit(P.Dust, at, 1, width, life, 0.74, 0.21, density, 0xfff5e4)
  }

  trigger(kind: Burst, at: V3, strength: number, d: V3): void {
    const k = Math.sqrt(strength)
    const v = this.velocity
    const water = this.world.hydraulics
    if (
      water?.active &&
      at.y <= water.high &&
      (kind === 'fire' || kind === 'smoke' || kind === 'sparks') &&
      water.sample(at.x, at.z, this.wet) &&
      at.y <= this.wet.level
    )
      return
    switch (kind) {
      case 'collapse':
        this.fracture(at, k, normalize(d, this.surface), kind, d)
        break
      case 'dust':
        this.fracture(at, k, d, kind)
        break
      case 'glass':
        set(v, d.x * 7 * k, d.y * 5 * k + 1.5, d.z * 7 * k)
        this.emit(P.Glass, at, 33 * k, 0.26 * k, 4.4, 8 * k, 1.6 * k, 1, 0xaed8d9)
        this.emit(P.Glass, at, 10 * k, 0.55 * k, 4.9, 5 * k, 1.3 * k, 1, 0x6caaaf)
        break
      case 'chips':
        set(v, d.x * 6 * k, 2.8 * k + d.y * 5, d.z * 6 * k)
        this.emit(P.Debris, at, 19 * k, 0.31 * k, 4.6, 9 * k, 1.3 * k, 1, 0xd9caba)
        this.emit(P.Debris, at, 7 * k, 0.53 * k, 4.8, 6 * k, k, 1, 0x89847f)
        break
      case 'sparks':
        this.sparks(at, k, d)
        break
      case 'blast':
      case 'beamHit':
        this.ignite(at, k, d, kind === 'beamHit')
        break
      case 'fire':
        this.fire(at, k, d)
        break
      case 'smoke':
        if (lengthSq(d)) {
          // Directed engine exhaust. Successive positions describe the path;
          // don't give individual puffs the aircraft's translation as well.
          set(v, d.x * 8, d.y * 8, d.z * 8)
          this.emit(P.SmokeTrail, at, 1, 2.5 * k, 2.1, 0.65, 0.12 * k, 0.6)
        } else {
          // Smoke from a wound can precede visible flame. A hot neighbour
          // draws it across the gap; a cold outlet yields to the crosswind.
          set(v, 0, 2.8 + 3.6 * k, 0)
          const pull = this.entrain(at)
          const p = copy(at, this.position)
          this.fold(at, p, (5.7 + pull) * k, 4.8 + 2.8 * k, 1.1, 0.6 * k, 0.66, 0xd7dee6)
        }
        break
      case 'steam':
        set(v, d.x * 6, 5 + d.y * 6, d.z * 6)
        this.emit(P.Steam, at, 3 * k, 4.4 * k, 2.6, 3.3 * k, 1.3 * k, 0.65)
        break
      case 'splash':
        this.splash(at, k, d)
        break
      case 'shockwave':
        this.ring(at, 41 * k, 0.6, 0.48)
        this.fx.shake(at, strength * 0.65)
        break
    }
  }

  // Fines burn out close to the strike. A few slivers skid tangentially
  // along the broken face, with a much shorter fan on the opposite side.
  private sparks(at: V3, k: number, d: V3): void {
    const noise = this.seed()
    const a = d.x * d.x + d.z * d.z > 0.04 ? Math.atan2(d.z, d.x) : noise * (TAU / 4294967296)
    const x = Math.cos(a),
      z = Math.sin(a)
    const side = (noise & 1 ? -1 : 1) * (17 + (noise >>> 24) / 14) * k
    const rise = (4 + d.y * 12) * k
    const v = this.velocity
    set(v, d.x * 9 * k, rise, d.z * 9 * k)
    this.emit(P.Spark, at, 8 * k, 0.043, 0.24, 13 * k, 0.42 * k, 1.23, 0xffcd8b)
    set(v, x * 15 * k - z * side, rise + ((noise >>> 8) & 15) - 5, z * 15 * k + x * side)
    this.emit(P.Spark, at, 2 * k, 0.094, 0.63 + ((noise >>> 16) & 31) / 60, 7 * k, 0.21 * k, 1.75)
    set(v, x * 11 * k + z * side * 0.46, rise * 0.57, z * 11 * k - x * side * 0.46)
    this.emit(P.Spark, at, 3 * k, 0.059, 0.36, 10 * k, 0.34 * k, 1.38, 0xffebca)
  }

  private splash(at: V3, k: number, d: V3): void {
    const ground = this.world.terrain
    const { hydraulics, structures } = this.world
    const water = waterLevel(this.world, at.x, at.z)
    const floor = ground.height(at.x, at.z)
    const level = Math.max(floor, water)
    const v = this.velocity
    if (at.y > level + 2) {
      // Overflow inherits the deck's downhill motion. No surface shock
      // ring or upward fountain suspended in the air above a moving roof.
      set(v, d.x * 11, Math.min(0, d.y) * 11 - 3, d.z * 11)
      this.emit(P.Spray, at, 34 * k, 0.095, 2.5, 4.3 * k, 1.3 * k, 0.58, 0xa4c7d1)
      this.emit(P.Steam, at, 5 * k, 3.6 * k, 1.36, 4.8, 1.5 * k, 0.38, 0xbad4d9)
      return
    }
    // The lane holds the incoming direction, not the velocity of the
    // advancing crest. Resolve the root again after the hydraulic step.
    let flowX = 0
    let flowZ = 0
    let up = 0
    if (hydraulics?.active && hydraulics.sample(at.x, at.z, this.wet)) {
      if (water <= floor || structures.bearingHeight(at.x, at.z, at.y) > water) return
      at = set(this.surface, at.x, water + 0.12, at.z)
      flowX = this.wet.vx
      flowZ = this.wet.vz
      up = Math.max(-2, Math.min(2, this.wet.rise))
    }
    const normal = Math.abs(d.y)
    const load = saturate((k - 0.88) * 1.8)
    const lift = (9 + 3 * normal + load * (3 + 4 * normal)) * k
    const push = (5 + 7 * load) * k
    set(v, d.x * push + 0.38 * flowX, lift + up, d.z * push + 0.38 * flowZ)
    this.emit(P.Spray, at, (39 + 26 * load) * k, 0.16 * k, 1.2 + k, 8 * k, 1.5 * k, 1, 0xe6f5ff)
    set(v, d.x * 3 + 0.73 * flowX, 4 * k + up, d.z * 3 + 0.73 * flowZ)
    this.emit(P.Steam, at, 3 * k, 4.5 * k, 1.8, 4 * k, 2.3 * k, 0.67, 0xe2f3ff)
    if (!load) return

    // A glancing hull ploughs a long V. On a steep plunge the faster
    // upward sheet breaks into fingers along both sides of the footprint.
    // The surface already carries the travelling pressure wave.
    const seed = this.seed()
    const run = Math.sqrt(d.x * d.x + d.z * d.z)
    const angle = run > 0.02 ? Math.atan2(d.z, d.x) : seed * (TAU / 4294967296)
    const x = Math.cos(angle),
      z = Math.sin(angle)
    const list = (seed & 1 ? -1 : 1) * (0.12 + (seed >>> 24) / 1400)
    const p = this.position
    for (let side = -1; side <= 1; side += 2) {
      const scale = 1 + side * list
      const across = side * (1.1 + 1.7 * load) * k
      const along = side * list * 4 * k
      set(p, at.x + x * along - z * across, at.y, at.z + z * along + x * across)
      const sea = waterLevel(this.world, p.x, p.z)
      if (sea <= ground.height(p.x, p.z)) continue
      if (this.world.structures.bearingHeight(p.x, p.z, sea + 4) > sea) continue
      p.y = sea + 0.18
      const lateral = side * (6 + 5 * load) * k * scale
      const forward = (run * push + list * side * 8) * 0.92
      let vx = x * forward - z * lateral
      let vz = z * forward + x * lateral
      let rise = (lift * (0.55 + load * 0.42)) / scale
      if (hydraulics?.active && hydraulics.sample(p.x, p.z, this.wet)) {
        vx += 0.48 * this.wet.vx
        vz += 0.48 * this.wet.vz
        rise += Math.max(-2, Math.min(2, this.wet.rise))
      }
      set(v, vx, rise, vz)
      this.emit(P.Spray, p, 48 * k * load, 0.23 * k, 1.1 + k, 6 * k, 1.25 * k, 1.14, 0xf1fcff)
      // Atomised water loses momentum quickly. Keep a dense broad foot
      // under the thin ballistic crest instead of suspending a tall puff.
      set(v, vx * 0.76, rise * 0.48, vz * 0.76)
      this.emit(P.Steam, p, 3 * load, 4.8 * k, 1.3 + 0.41 * scale, 3 * k, k, 0.88, 0xf5fcff)
      set(v, vx * 0.47, rise * 0.84, vz * 0.47)
      this.emit(P.Steam, p, 2 * load, 3.3 * k, 1.28, 2.2 * k, k, 0.71, 0xf1fcff)
    }
  }

  private ring(at: V3, diameter: number, life: number, intensity: number, airborne = false): void {
    set(this.velocity, 0, 0, 0)
    if (!airborne) {
      this.emit(P.ShockRing, at, 1, diameter, life, 0, 0, intensity)
      return
    }
    // No pavement decal or extra random draw for an airborne detonation.
    this.particles.spawn(
      this.world.time,
      P.Airburst,
      at,
      this.velocity,
      1,
      0,
      diameter,
      life,
      0,
      0,
      intensity,
    )
  }

  // Combine the near-field inflow of neighbouring fires before the GPU
  // takes over wind transport. Only the small fixed set of live outlets
  // participates, never the particles that have already left a vent.
  private readonly pullRoll = (at: V3, velocity: V3): void => {
    this.entrain(at, velocity)
    // A later pulse can cross the bed during the slip delay. Mix with
    // the local stream rather than accelerating twice in a co-flow.
    const gust = this.world.draft?.sample(at, this.draft) ?? 0
    if (gust) {
      const share = 0.37 * gust
      velocity.x += (this.draft.x * 7 - velocity.x) * share
      velocity.z += (this.draft.z * 7 - velocity.z) * share
    }
    // The head cleared this chord *before* the bed lifted. A planted
    // leg, passing vehicle or settling wall can now cut across the roll.
    // Probe once at release, not per frame or per suspended particle.
    const speed2 = velocity.x * velocity.x + velocity.z * velocity.z
    if (speed2 < 1) return
    const { vent, hit } = this
    const speed = Math.sqrt(speed2)
    set(vent.origin, at.x, at.y, at.z)
    set(vent.direction, velocity.x / speed, 0, velocity.z / speed)
    // Integrated travel under the particle drag, plus the leading lip.
    vent.range = Math.min(8, 0.85 * speed + 1.4)
    if (!this.world.raycast(vent, hit) || hit.kind === 'water') return
    const n = hit.normal
    const nxz = n.x * n.x + n.z * n.z
    if (nxz < 0.16) return
    // Stagnation in the moving surface frame. Retain tangential slip;
    // only the arrested part of the flow can turn up over the obstacle.
    const inv = 1 / Math.sqrt(nxz)
    const nx = n.x * inv
    const nz = n.z * inv
    const closing = (hit.velocity.x - velocity.x) * nx + (hit.velocity.z - velocity.z) * nz
    if (closing <= 0) return
    // Under launch drag the centre can coast for almost one second
    // of equivalent free travel. Spend only the normal momentum that
    // won't fit before the barrier, leaving room for the leading lip.
    const approach = Math.max(0, -(velocity.x * nx + velocity.z * nz)) / speed
    const room = Math.max(0, hit.distance - 0.64) * approach
    const lost = Math.min(speed + 3, Math.max(0, closing - room / 0.97))
    velocity.x += nx * lost
    velocity.z += nz * lost
    velocity.y = Math.sqrt(velocity.y * velocity.y + 0.34 * lost * lost)
    if (hit.kind === 'car' || hit.kind === 'police' || hit.kind === 'tank' || hit.kind === 'train') {
      // A crossing vehicle also drags a thin layer along its flank.
      // Use the live surface velocity, not the incident pressure axis.
      const slip = (hit.velocity.z - velocity.z) * nx - (hit.velocity.x - velocity.x) * nz
      const carry = (slip * lost) / (4 + lost + 0.25 * Math.abs(slip))
      velocity.x -= nz * carry
      velocity.z += nx * carry
    }
  }

  private entrain(at: V3, v = this.velocity): number {
    const { tick, time } = this.world
    let x = 0,
      z = 0,
      weight = 0,
      core = 0
    const n = this.wicks.length
    for (let i = 0; i < n + this.hot.length; i++) {
      let p: V3, heat: number
      if (i < n) {
        const wick = this.wicks[i]
        const age = tick - wick.tick
        if (age >= 24) continue
        p = wick.at
        heat = wick.scale * wick.scale * (1 - age / 24)
      } else {
        const site = this.hot[i - n]
        const age = tick - site.fed
        if (age >= site.duration || (site.beam && v !== this.velocity)) continue
        p = site.at
        heat = site.scale * site.scale * (1 - age / site.duration)
        // A moving bore has no reservoir of liquid fuel. Its flash
        // draws gas briefly, not the slower mineral current on grade.
        if (site.beam) heat *= 0.67 * saturate(1 - age / 42)
      }
      const dx = p.x - at.x,
        dz = p.z - at.z
      const dy = p.y - at.y
      const r2 = dx * dx + dz * dz + 4 * dy * dy
      // Inflow cancels at the centre of a line of ruptures; buoyancy
      // does not. Sum the nearby heat *before* rejecting the self term
      // for horizontal attraction. A rising cap soon leaves this core.
      if (r2 < 576) core += (heat * (1 - r2 / 576) ** 2) / (1 + r2 / 64)
      if (r2 < 4 || r2 >= 3600) continue
      const w = (heat * (1 - r2 / 3600)) / (1 + r2 / 256)
      x += dx * w
      z += dz * w
      weight += w
    }
    if (!weight && !core && v !== this.velocity) return 0
    const length = Math.sqrt(x * x + z * z)
    const flow = 0.48 / (0.12 + weight + 0.034 * length)
    const pull = (length * flow) / 14.2
    const phase = at.x * 0.13 - at.z * 0.094 + at.y * 0.049 - time * 1.2
    const shear = Math.sin(phase)
    const column = core / (core + 2)
    const lean = 1 - 0.58 * column
    const wind = 0.65 + 0.34 * shear
    const vx = x * flow + lean * (this.wind.x * wind - 1.8 * shear)
    const vz = z * flow + lean * (this.wind.z * wind + 1.8 * Math.cos(phase))
    const vy = 1.6 * shear * lean + 2.2 * pull + 5.4 * column
    if (v !== this.velocity) {
      // A rolling bed load is not hot exhaust. Mix with the local draw
      // instead of adding the entire updraft to every departing crest.
      const draw = pull + column * 0.62
      const share = draw / (1 + draw + 0.025 * lengthSq(v))
      v.x += (vx - v.x) * share
      v.z += (vz - v.z) * share
      v.y += (vy - v.y) * share
    } else {
      v.x += vx
      v.z += vz
      v.y += vy + 4.8 * column
    }
    return pull
  }

  // One obstruction chord per release, never one per particle in flight.
  // Probe from the seat: the predicted crest may already be beyond a slab.
  private blocked(seat: V3, p: V3): boolean {
    const { vent, hit } = this
    const d = sub(p, seat, vent.direction)
    // About two thirds of a second under the mean soot drag.
    madd(d, this.velocity, 0.46, d)
    madd(d, this.wind, 0.16, d)
    d.y += 1.1
    vent.range = Math.sqrt(lengthSq(d))
    if (vent.range <= 0.15) return false
    copy(seat, vent.origin)
    scale(d, 1 / vent.range, d)
    if (!this.world.raycast(vent, hit) || hit.kind === 'water' || hit.kind === 'terrain') return false
    if (hit.distance > 0 || hit.kind === 'structure') return true
    // An engine or fuel cell emits from *inside* its carrier. The zero
    // entry normal is not a ceiling; a real deck above it still is.
    hit.id = -1
    hit.distance = Infinity
    this.world.structures.trace(vent, hit)
    return hit.id !== -1
  }

  // Limit the tongue to the same aperture as its smoke. Leave the turned
  // flow in v for the hot gas; an open stream still has its own slip.
  private fold(
    seat: V3,
    p: V3,
    width: number,
    life: number,
    jitter: number,
    radius: number,
    load: number,
    tint: number,
  ): number {
    if (!this.blocked(seat, p)) {
      this.emit(P.Soot, p, 1, width, life, jitter, radius, load, tint)
      return Infinity
    }
    const { hit, velocity: v } = this
    const n = hit.normal
    const body = hit.velocity
    const gap = Math.max(0, -dot(this.vent.direction, n)) * hit.distance
    const closing = dot(body, n) - dot(v, n)
    // Keep the new fold on the near side. Only arrest the part of its
    // relative velocity that won't fit before the moving barrier.
    const clearance = dot(sub(p, hit.point, this.escape), n)
    const setback = Math.min(gap, 0.19 * width) - clearance
    if (setback > 0) madd(p, n, setback, p)
    const room = Math.max(0, clearance - 0.19 * width)
    const lost = Math.min(28, Math.max(0, closing - room / 0.68))
    madd(v, n, lost, v)
    // The passing flank drags a boundary layer along its actual tangent.
    // A fixed wall turns the arrested flow up without adding translation.
    const carry = 0.56 * saturate(1 - gap / (width + 1))
    const tangent = dot(body, n)
    v.x += (body.x - n.x * tangent) * carry
    v.z += (body.z - n.z * tangent) * carry
    if (n.y < -0.54) {
      // Spread under the soffit, not above it. Recheck at every release:
      // as soon as the deck tears, a fresh fold can rise through the gap.
      const height = Math.max(0, hit.point.y - seat.y)
      width = Math.min(width, height * 0.71)
      if (width < 0.18) return 0
      p.y = Math.min(p.y, seat.y + height * 0.45)
      const lateral = Math.sqrt(v.x * v.x + v.z * v.z)
      const speed = Math.min(19, lateral + 0.6 * lost)
      life = Math.min(life, 0.18 + 0.07 * height)
      if (lateral > 0.1) {
        const x = v.x / lateral
        const z = v.z / lateral
        const run = this.clearance(p, x, z, speed * life)
        v.x = x * (run / life)
        v.z = z * (run / life)
      }
      v.y = Math.min(0.12, v.y)
      radius = Math.min(radius, 0.08 * width)
      jitter *= 0.3
    } else v.y += 0.48 * lost
    this.emit(P.Soot, p, 1, width, life, jitter, radius, load, tint)
    return width
  }

  // One moving light per burning engine, not a trail of overlapping flashes.
  private fire(at: V3, k: number, d: V3): void {
    const tick = this.world.tick
    let wick = this.wicks[0]
    let nearest = Infinity
    for (let i = 0; i < this.wicks.length; i++) {
      const other = this.wicks[i]
      const age = tick - other.tick
      const distance = age < 24 ? distanceSq(other.at, at) : Infinity
      // A fast engine can cover more than a bay between successive feeds.
      // Match like-sized, recent feeds within its flight envelope rather
      // than detonating afresh every time it leaves the old 7 m footprint.
      const run = age <= 8 && k === other.scale ? Math.max(7, age * 2.2) : 7
      if (distance < nearest && distance < run * run) {
        nearest = distance
        wick = other
      } else if (nearest === Infinity && other.tick < wick.tick) wick = other
    }
    const flying = nearest >= 49 && nearest < Infinity
    const { drift, wake } = wick
    const dt = (tick - wick.tick) * STEP
    if (nearest === Infinity) {
      set(drift, 0, 0, 0)
      wick.peak = k
      wick.phase = tick * 0.127 + at.x * 0.43 + at.z * 0.38
      wake.open = false
    } else if (dt > 0) {
      // Follow a translating wound, not the last flickering flame tip.
      // Only a fraction of the outlet velocity stays in the rising gas.
      const carry = 0.13 / Math.max(dt, Math.sqrt(nearest) / 95)
      drift.x = drift.x * 0.45 + (at.x - wick.at.x) * carry
      drift.y = drift.y * 0.45 + (at.y - wick.at.y) * carry
      drift.z = drift.z * 0.45 + (at.z - wick.at.z) * carry
      // Gravity time of the previous burning footprint, not a global
      // flicker. A shrinking patch pinches off progressively faster.
      wick.phase += Math.PI * dt * Math.sqrt(GRAVITY / Math.max(0.45, 2.7 * wick.scale))
    }
    wick.peak = Math.max(wick.peak, k)
    const feed = k / wick.peak
    if (flying) sub(wick.at, at, this.velocity)
    set(wick.at, at.x, at.y, at.z)
    wick.tick = tick
    wick.scale = k
    const x = Math.cos(wick.phase),
      z = Math.sin(wick.phase)
    const p = set(this.position, at.x + 0.55 * x * k, at.y + 0.55 * k, at.z + 0.55 * z * k)
    const v = this.velocity
    const gust = this.world.draft?.sample(at, this.draft) ?? 0
    if (flying) {
      // The moving outlet already lays down a continuous hot core. Peel
      // one short tongue and a few cinders back into its own slipstream.
      wake.open = false
      set(v, v.x * 2, v.y * 2 + 1.4, v.z * 2)
      if (gust) madd(v, this.draft, gust * 8, v)
      this.emit(P.Flame, p, 1, (3.2 + 0.7 * x) * k, 0.31 + 0.06 * z, 2, 0.5 * k, 1.1, 0xffba6c)
      this.emit(P.Spark, p, 4 * k, 0.052, 0.48, 9, k)
      return
    }
    if (nearest === Infinity && k > 0.4) {
      this.fx.flash(p, 0xffb561, 20 * k, 16, 0.18)
      set(v, d.x * 9, 6 + d.y * 9, d.z * 9)
      if (gust) madd(v, this.draft, gust * 8, v)
      this.emit(P.Spark, p, 14 * k, 0.062, 0.54, 17 * k, k, 1.52)
      this.emit(P.Flame, p, 2, 5.9 * k, 0.48, 4, k, 1.9)
    }
    // A moving wound leaves both phases in the same stream. The liquid
    // keeps more of the body's momentum than the entrained smoke does.
    set(v, drift.x + 2 * d.x + x, 3.7 + 2.1 * k + drift.y * 0.55, drift.z + 2 * d.z + z)
    const pull = this.entrain(p)
    // New gas is drawn up under the last roll only while the two
    // footprints overlap. A car moving out from under its plume leaves
    // that plume behind, even when it is still the nearest fire.
    let draw = 0
    if (wake.open && dt > 0) {
      const rise = wake.advance(dt, this.wind).y
      const dx = wake.at.x - p.x
      const dz = wake.at.z - p.z
      const share = saturate(1 - distanceSq(wake.at, p) / (0.6 + 21 * k * k))
      draw = share * feed * saturate((wake.at.y - p.y) / (0.5 + k))
      v.x += draw * (1.9 * dx - 0.29 * v.x)
      v.z += draw * (1.9 * dz - 0.29 * v.z)
      v.y += draw * (0.36 * (rise - v.y) + 3.8 * z)
    }
    if (gust) madd(v, this.draft, gust * 8, v)
    const limit = this.fold(
      at,
      p,
      (4.4 + 0.73 * z + pull - 1.85 * z * draw) * k,
      4.3 + 1.9 * k,
      0.61,
      0.29 * k,
      0.85 * feed,
      wick.stream | 0xd7dee6,
    )
    wake.release(p, v, limit)
    if (!limit) return
    if (limit === Infinity) {
      set(
        v,
        v.x * 0.58 + drift.x + 2 * d.x - z,
        0.5 * v.y + d.y * 3,
        v.z * 0.58 + drift.z + 2 * d.z + x,
      )
    }
    // A slender tongue catches the rising gas; the broad heel stays
    // low. Carbon outlasts the volatile fraction as the tank runs dry.
    const tongue = limit === Infinity ? draw * (0.5 + 0.5 * z) : 0
    v.y *= 1 + 0.86 * tongue
    const width = Math.min(limit, (4.7 + 0.9 * x - 1.6 * tongue) * k)
    const life = Math.min(0.74 * (0.55 + 0.45 * feed), 0.2 * limit)
    const heat = feed * feed
    this.emit(P.Flame, p, 1, width, life, 1.5, 0.11 * width, 1.3 * heat, 0xffc176)
    const flight = Math.min((1.2 + 0.32 * z) * feed, 0.14 * limit)
    this.emit(P.Spark, p, 3 * k, 0.065, flight, Math.min(6, limit), Math.min(k, 0.1 * limit), heat)
  }

  // Horizontal free run through the actually remaining structural bays.
  private clearance(p: V3, x: number, z: number, range: number): number {
    const { vent, hit } = this
    set(vent.origin, p.x, p.y, p.z)
    set(vent.direction, x, 0, z)
    vent.range = range
    hit.distance = Infinity
    hit.id = -1
    this.world.structures.trace(vent, hit)
    return Math.min(hit.distance, range)
  }

  private ignite(at: V3, k: number, d: V3, beam: boolean): void {
    const tick = this.world.tick
    let site = this.hot[0]
    let cost = Infinity
    let nearest = 9
    let recent = false
    for (let i = 0; i < this.hot.length; i++) {
      const other = this.hot[i]
      const since = tick - other.fed
      if (since < 126) {
        const dist = distanceSq(at, other.origin)
        // The moving bore can't spend the flash of an actual explosion.
        if (other.beam === beam && dist < 25 * 25) recent = true
        // Measure travel from a fixed patch, not the previous sample: a slow
        // sweep leaves hot edges, even when the ray reaches the rear wall.
        if (beam && other.beam && since <= 18 && dist < nearest) {
          site = other
          nearest = dist
        }
      }
      if (nearest < 9) continue
      const remaining =
        since < other.duration
          ? other.scale * (1 - since / other.duration)
          : Math.max(
              other.eruption * saturate(1 - (tick - other.born) / 90),
              0.00001 * Math.max(0, other.smoulder - since),
            )
      if (remaining < cost) {
        cost = remaining
        site = other
      }
    }
    // A weak reheat can reach the new bay before its delayed breach. Let
    // the first strong pulse open that site, never restart an active roll.
    const strong = k >= Math.sqrt(1.15)
    const refresh = nearest < 9 && (!strong || site.eruption > 0)
    const s = k * (beam ? 0.81 : recent ? 0.8 : 1)
    const n = site.normal
    if (beam) {
      // Hot ejecta escape back up the bore, even on a grazing hit against
      // a horizontal interior slab. The actual strike still owns the heat.
      normalize(sub(this.world.player.mouth, at, n), n)
      normalize(madd(n, d, 0.65, n), n)
      if (!refresh) set(site.origin, at.x, at.y, at.z)
    } else {
      set(n, d.x, d.y, d.z)
      madd(at, d, 0.9 * s, site.origin)
      site.origin.y += 0.5 * s
    }
    madd(at, d, beam ? -0.45 : -1.1, site.at)
    site.at.y = at.y + 0.35
    site.scale = s
    site.fed = tick
    site.fall = 0
    site.floor = -Infinity
    if (beam) this.cut(site)
    if (refresh) return

    site.born = tick
    site.angle = this.seed() * (TAU / 4294967296)
    site.beam = beam
    site.pool = false
    site.duration = beam ? 148 : 126 + 210 * s
    site.nextFold = tick + (beam ? 14 : Math.round(17 + 4 / s))
    // Only a large fuel load can leave a smoking seat after flame-out.
    // It has no heat, light or damage, and yields to fresh ignitions.
    site.smoulder = !beam && s >= 1.5 ? Math.round(((s * s - 1.5) * 42) / STEP) : 0
    this.fx.shake(at, k * k * (beam ? 0.55 : 1.2))
    // Freeze launch energy and outlet independently of a moving heat spot.
    // The laser reserves full-strength contacts for fresh penetrations.
    // A nearby breach gets its own small roll, not another broad whiteout.
    const breach = beam && recent
    const launch = breach ? (strong ? 0.86 * s : 0) : s
    site.eruption = launch
    // A weak reheat has no jet of its own. It still vents downwind,
    // never through the last occupant of this slot's burnt-out opening.
    if (beam) set(site.outflow, this.wind.x, 0, this.wind.z)
    if (!launch) return
    const p = site.origin
    const v = this.velocity
    this.fan(site)
    this.sparks(p, launch, n)
    // The pressure pulse leaves before the fuel cloud has filled. Give
    // the fast core the same measured outlet as the slivers, not their
    // full ballistic speed. The other part burns back at the rupture.
    const { velocity: jet, opening } = site.jets[1]
    const slip = 0.26 * opening
    set(v, n.x * 15 + jet.x * slip, 7 * launch + n.y * 15 + jet.y * slip, n.z * 15 + jet.z * slip)
    // The high byte 255 marks a finite charge, never a fed pool. Its
    // initial radius is the throat, not the diameter of the burnt gas.
    const width = (recent ? 7.2 : 8.7) * launch
    this.emit(P.Flame, p, 2, width, 0.15, 5 * launch, 0.36 * launch, 4.2, 0xffffffff)
    this.fx.sound('blast', at, breach ? 0.55 * k : k, 1.08 - 0.11 * launch)
    if (beam) {
      if (breach) this.fx.flash(p, 0xffb869, 22 * launch, 14, 0.18)
      return
    }
    // Neighbouring fuel cells retain their orange spill, not stacked wash.
    this.fx.flash(
      p,
      recent ? 0xffad54 : 0xffdaa0,
      recent ? 21 * s : 34 * s,
      recent ? 13 : 34,
      0.16,
    )
    const airborne = at.y - this.world.terrain.height(at.x, at.z) >= 4
    this.ring(p, 33 * s, 0.43, 0.4, airborne)
    if (!airborne) this.fracture(at, s, d, 'blast')
  }

  private cut(site: Ignition): void {
    const { at, normal: n, scale: s } = site
    const p = madd(at, n, 2.3 * s, this.position)
    const v = this.velocity
    const noise = this.seed()
    const side = (noise & 1 ? 1 : -1) * (21 + (noise >>> 24) / 16)
    const up = ((noise >>> 8) & 255) / 12 - 9
    set(v, n.x * 29 + n.z * side, n.y * 19 + up, n.z * 29 - n.x * side)
    this.emit(P.Spark, p, 3 * s, 0.088, 0.84 + up * 0.024, 17, 0.5 * s, 1.86)
    set(v, n.x * 13, 4 + n.y * 8, n.z * 13)
    this.emit(P.Spark, p, 16 * s, 0.051, 0.52, 28 * s, s, 1.42)
    this.emit(P.Flame, p, 1, 6.9 * s, 0.39, 3 * s, 0.65 * s, 1.8, 0xffd898)
  }

  // In each sector keep the clearest outlet rather than averaging opposite
  // openings into a vertical spray. The same three jets feed the cinder arcs.
  private fan(site: Ignition): void {
    const { origin: at, angle, eruption: s, normal: n, axis, jets } = site
    const v = this.velocity
    const directed = n.x * n.x + n.z * n.z > 0.25
    const heading = directed ? Math.atan2(n.z, n.x) : angle
    const step = (directed ? 2.95 : TAU) / 9
    let outlet = 0
    let dx = 0,
      dz = 0
    for (let i = 0; i < jets.length; i++) {
      const arc = jets[i]
      const jet = arc.velocity
      const noise = this.seed()
      let best = -1
      for (let j = 0; j < 3; j++) {
        const a = heading + (3 * i + j - 4 + (noise & 255) / 320 - 0.4) * step
        const x = Math.cos(a),
          z = Math.sin(a)
        const open = this.clearance(at, x, z, 3 * BAY) / (3 * BAY)
        // Prefer the middle of the sector on an unobstructed street.
        if (open > best || (open === best && j === 1)) {
          set(jet, x, 0, z)
          best = open
        }
      }
      // Fold smoke from both sides of a cut into one open, downwind
      // stream across the torn edge. Don't send it straight up the bore
      // with the sparks, obscuring the entire sliding block.
      if (site.beam) {
        const across = Math.abs(jet.x * n.z - jet.z * n.x)
        const wind = jet.x * this.wind.x + jet.z * this.wind.z
        const score = best * (1 + 0.78 * across + 0.09 * wind)
        if (score > outlet) {
          outlet = score
          const speed = 3 * BAY * best
          set(site.outflow, jet.x * speed, 0, jet.z * speed)
        }
      } else if (!directed) {
        // An intact ceiling can trap a cap even above an open street.
        const run = Math.min(1.5, best * 3) * BAY
        const deck = this.world.structures.supportHeight(
          at.x + jet.x * run,
          at.z + jet.z * run,
          at.y + 2 * BAY,
        )
        const weight = deck > at.y ? 0.12 * best : best
        dx += jet.x * weight
        dz += jet.z * weight
      }
      // The forward jet carries the largest drops. The oblique outlets
      // can throw low skipping fragments or a shorter, steep rising arc.
      const lead = i === 1
      arc.opening = best
      const speed = ((lead ? 77 : 43) + (noise >>> 24) / 7) * Math.sqrt(s) * (0.23 + 0.77 * best)
      const up = (lead ? 0.09 : -0.08) + ((noise >>> 8) & 255) / (lead ? 870 : 320) + n.y * 0.2
      set(jet, jet.x * speed, up * speed, jet.z * speed)
      const late = i === (angle < Math.PI ? 0 : 2)
      arc.next = arc.launch = (lead ? 0 : late ? 16 : 4) + ((noise >>> 16) & 3)
      arc.drag = (lead ? 0.53 : 0.63) + ((noise >>> 18) & 15) / 58
      arc.life = (lead ? 1.22 : 0.82) + ((noise >>> 12) & 31) / 54
    }
    if (directed) set(axis, n.x, 0, n.z)
    else if (dx * dx + dz * dz > 0.04) set(axis, dx, 0, dz)
    else set(axis, Math.cos(angle), 0, Math.sin(angle))
    normalize(axis, axis)
    if (!lengthSq(n)) set(n, axis.x, 0, axis.z)
    set(v, 10 * n.x, 13 * s, 10 * n.z)
    this.emit(P.Debris, at, 22 * s, 0.51 * s, 4.3, 16 * s, 1.6 * s, 1, 0x584e47)
    const lead = jets[1].velocity
    set(v, lead.x * 0.39, 7 + lead.y * 0.55, lead.z * 0.39)
    this.emit(P.Debris, at, 7 * s, 0.48, 4.1, 13 * s, s, 1, 0x352f2b)
  }

  // Follow the mean flame trajectory used by the GPU. Each roll deposits
  // soot just above the last hot fold, with a fresh tongue curling under it.
  // Keep both heads close enough to share a throat, but not a common crest.
  private head(site: Ignition, age: number, high: boolean): void {
    if (age !== 0 && age !== 10 && age !== 24 && age !== 43) return
    const { origin: at, eruption: s, axis, angle, jets, beam } = site
    const shear = Math.sin(angle * 3.7)
    // The most open side outlet takes the lower roll. The other head
    // climbs in the faster central stream; a blocked throat vents upward.
    const flank =
      jets[0].opening === jets[2].opening ? angle < Math.PI : jets[0].opening > jets[2].opening
    const jet = high ? jets[1] : jets[flank ? 0 : 2]
    const side = (flank ? 1 : -1) * (high ? 1 : -1)
    const reach = (high ? 0.28 : 0.38) * jet.opening
    const spread = side * (0.14 + 0.12 * jet.opening)
    // Ballistic slivers can outrun the gas by many diameters. Limit
    // entrainment by the open throat, so the two buoyant heads share
    // a stem instead of following detached sparks across the street.
    const carry =
      (high ? 0.88 : 0.76) / Math.max(high ? 116 : 84, Math.hypot(jet.velocity.x, jet.velocity.z))
    const x = axis.x * reach - axis.z * spread + jet.velocity.x * carry
    const z = axis.z * reach + axis.x * spread + jet.velocity.z * carry
    const lift = (high ? 23 + shear * 4 : 9 - shear * 2) * s * (beam ? 0.62 : 1)
    const t = age * STEP
    const decay = Math.exp(-1.94 * t)
    const travel = (1 - decay) / 1.94
    const drive = (high ? 14 : 17) * s
    const radius = 1.3 * s + drive * travel
    const height = 0.7 * s + lift * travel + 4.2 * (t - travel)
    // Charge scales as s². The free gas takes a volume, not a disc:
    // large detonations grow as the cube root of that charge.
    const gas = beam ? 0.78 * s : s > 1 ? Math.cbrt(s * s) : s
    const width = (high ? 11.4 + 1.5 * shear : 9.6 - 1.8 * shear) * gas
    const p = set(this.position, at.x + x * radius, at.y + height, at.z + z * radius)
    madd(p, this.wind, 0.91 * (t - travel), p)
    const speed = drive * decay
    const rise = 4.2 + (lift - 4.2) * decay
    const v = this.velocity
    if (!age) {
      set(v, x * speed, rise, z * speed)
      if (high) set(site.lift, v.x, v.y, v.z)
      this.emit(P.Flame, p, 1, width, high ? 1.04 : 0.95, 3.7 * s, 1.7 * s, 2.24)
      // Concentrate the white-hot gas in moving cores only. Separate
      // them from the orange shells before the dark caps overtake them.
      set(v, x * speed + z * side * 5, rise * 0.74, z * speed - x * side * 5)
      this.emit(P.Flame, p, 1, width * 0.61, high ? 0.53 : 0.42, 2.1 * s, s, 3.72, 0xfff9ef)
      return
    }
    // A falling seat cannot feed its old airborne head indefinitely.
    // Oxygen enters around a thinning hot core; its spent cap keeps
    // rising at full size while the return tongue narrows and cools.
    const separation = Math.max(0, p.y - site.at.y) / width
    const feed = beam
      ? saturate(1 - (this.world.tick - site.fed) / 36)
      : 1 / (1 + 0.85 * separation * separation)
    const stream = (site.stream + (high ? 1 : 2)) << 24
    const turn = side * (age === 10 ? 2.8 : -1.9) * s
    const size = width * (age === 24 ? 1 : 0.84)
    let limit: number
    if (beam) {
      const { outflow } = site
      // A pressure-fed column: turn the fast central jet up above the
      // breach. The slower heel continues down the traced side opening.
      const slip = high ? 0.42 : 0.78
      const climb = high ? rise + speed : 0.67 * rise + 0.42 * speed
      set(v, outflow.x * slip - z * turn, climb, outflow.z * slip + x * turn)
      this.entrain(p)
      limit = this.fold(at, p, size * 0.71, 3.8, 0.86, 0.5 * s, high ? 1.26 : 0.89, stream | 0xd6dfe9)
      if (!feed) return
    } else {
      // Sample the overturning head at its crown, outboard lip and
      // returning heel. The last fold is still buoyant but loses height
      // relative to the crest and draws back towards the hot stem.
      const outward = age === 10 ? -0.09 : age === 24 ? 0.12 : 0.16
      const upward = age === 10 ? 0.19 : age === 24 ? 0.13 : -0.11
      const roll = age === 10 ? speed : age === 24 ? 0.64 * speed + 1.8 * s : -3.6 * s
      const climb = age === 10 ? rise + (high ? 4.7 : 3.6) : age === 24 ? rise + 3.8 : 0.71 * rise
      set(v, x * roll - z * turn, climb, z * roll + x * turn)
      // The spent heel is the first part of the free head to rejoin
      // the inflow. Keep the hot leading rim on its ballistic path.
      if (age === 43) this.entrain(p)
      else madd(v, this.wind, 0.91 * (1 - decay), v)
      const density = age === 10 ? 0.93 : age === 24 ? 1.62 : 1.26
      const cap = Math.min(12.8, size * (high ? 0.87 : 0.73))
      const lip = this.surface
      set(lip, p.x + x * width * outward, p.y + width * upward, p.z + z * width * outward)
      // The last fold belongs to the underside of the *moving* rim,
      // not to another ball at the end of the original ballistic arc.
      // Turn inward towards the fuel while retaining vertical momentum.
      const rim = jet.rim
      if (age === 43 && rim.open && site.fed >= site.born) {
        const carry = rim.advance(19 * STEP, this.wind)
        const back = sub(site.at, rim.at, this.escape)
        const reach = Math.min(0.52, (0.63 * cap) / Math.sqrt(1 + lengthSq(back)))
        madd(rim.at, back, reach, lip)
        // The return is relative to the drifting rim. Reversing in the
        // street frame would tear the heel off a fast lateral discharge.
        v.x += 0.78 * (carry.x - v.x)
        v.y += 0.62 * (carry.y - v.y)
        v.z += 0.78 * (carry.z - v.z)
        // Feed from below the heel, never teleport the fuel to the crest.
        p.x = 0.5 * (p.x + lip.x)
        p.y = Math.min(p.y, lip.y)
        p.z = 0.5 * (p.z + lip.z)
      }
      limit = this.fold(at, lip, cap, high ? 7.6 : 6.1, 0.93, 0.48 * s, density, stream | 0xd6dfe9)
      if (age === 24) rim.release(lip, v, limit)
      if (limit !== Infinity) copy(lip, p)
      else {
        p.x += x * width * 0.08
        p.z += z * width * 0.08
        p.y += width * 0.18
        if (age === 24) {
          // Break through one side, not the entire luminous front. A
          // narrow lick climbs from the throat under the outboard lip.
          const across = side * width * 0.18
          set(
            lip,
            0.6 * p.x + 0.4 * at.x + z * across,
            0.6 * p.y + 0.4 * at.y,
            0.6 * p.z + 0.4 * at.z - x * across,
          )
          set(v, x * speed - 4 * z * side, rise * 1.24, z * speed + 4 * x * side)
          madd(v, this.wind, 0.91 * (1 - decay), v)
          this.emit(
            P.Flame,
            lip,
            1,
            width * (0.21 + 0.27 * feed),
            0.38 + 0.24 * feed,
            2,
            0.6 * s,
            1.84,
            0xffda94,
          )
        }
      }
    }
    if (limit !== Infinity) {
      if (limit) {
        const life = Math.min(0.35, 0.16 * limit)
        this.emit(P.Flame, p, 1, 0.75 * limit, life, 1, 0.08 * limit, 1.6 * feed, 0xffda94)
      }
      return
    }
    // The lip rolls forward while the cooler crust rises behind it.
    p.y -= width * (beam ? 0.19 : 0.32)
    set(v, x * (speed + s) + z * turn, rise * 0.62, z * (speed + s) - x * turn)
    madd(v, this.wind, 0.91 * (1 - decay), v)
    const core = age === 10 && !beam
    this.emit(
      P.Flame,
      p,
      1,
      size * (0.29 + 0.44 * feed),
      (0.79 - t * 0.24) * (0.45 + 0.55 * feed),
      2.2,
      s,
      core ? 2.48 : beam ? 1.84 * feed : 0.77 + 1.06 * feed,
      core ? 0xfff6e1 : 0xffda94,
    )
    this.emit(P.Spark, p, 2 * s, 0.048, 0.72 - t * 0.43, 15, 1.8 * s, 1.3, 0xffb064)
  }

  // A broken skirt of hot fuel strips off at the mouth of each outlet,
  // below the climbing heads. Stagger these short fans so there is no
  // second full-size flash and no continuous ring around the explosion.
  private skirt(site: Ignition, age: number): void {
    const { origin: at, jets, eruption: s, angle } = site
    const first = angle < Math.PI ? 0 : 2
    const i = age === 9 ? first : age === 17 ? 1 : 2 - first
    const { velocity: jet, opening } = jets[i]
    const noise = this.seed()
    const side = (i === 1 ? (noise & 1 ? 1 : -1) : i - 1) * (0.15 + (noise >>> 24) / 760)
    const drive = 0.53 + 0.25 * opening
    // Even the fast centre arc sheds its fuel close to the breach.
    const slip = Math.min(1, (21 + 17 * s) / Math.hypot(jet.x, jet.z))
    const x = (jet.x * drive - jet.z * side) * slip
    const z = (jet.z * drive + jet.x * side) * slip
    const run = 0.08 + 0.04 * s
    const p = set(this.position, at.x + x * run, at.y, at.z + z * run)
    const { terrain } = this.world
    const floor = Math.max(terrain.height(p.x, p.z), waterLevel(this.world, p.x, p.z))
    if (p.y <= floor) return
    const drop = Math.min(1.7 * s, Math.max(0, at.y - floor - 1.1))
    p.y -= drop * (0.3 + ((noise >>> 8) & 255) / 370)
    const down = Math.min(14 * s, (p.y - floor) * 2.3)
    const v = this.velocity
    const size = (3.2 + (noise & 255) / 165) * s
    set(v, x * 0.14, 1.7 - drop, z * 0.14)
    this.emit(P.Flame, p, 1, size, 0.32, 2.1, 0.48 * s, 3.85, 0xfff6dc)
    set(v, x * 0.36 + z * side, 2.3, z * 0.36 - x * side)
    this.emit(P.Flame, p, 1, size * 0.64, 0.43, 3, s, 3.18, 0xffde93)
    // Hot, heavier slivers fall beneath the broken slab. Finer fragments
    // skim out to the side and burn away before the longer parent arcs.
    set(v, x * 0.32, 1.2 - down, z * 0.32)
    this.emit(P.Spark, p, 3 * s, 0.127, 0.37, 9 * s, 0.63 * s, 2.3, 0xfff4d5)
    set(v, x * 0.69 + z * side, 3 - down * 0.25, z * 0.69 - x * side)
    this.emit(P.Spark, p, 4 * s, 0.094, 0.26, 8 * s, 0.74 * s, 2.06, 0xffe3a5)
  }
  private roll(site: Ignition, age: number): void {
    const { origin: at, eruption: s, jets, axis } = site
    const v = this.velocity
    const p = this.position
    this.head(site, age - 2, true)
    this.head(site, age - 10, false)
    if (!site.beam && s > 1 && (age === 9 || age === 17 || age === 27)) this.skirt(site, age)
    if (age === 42 && s > 1 && !site.beam && site.fed >= site.born) {
      // A late lick of fuel catches below the rising caps, spilling light
      // across the ejecta without repeating the ignition's white wash.
      const side = Math.sin(site.angle) * 9
      const x = axis.x * 12 - axis.z * side
      const z = axis.z * 12 + axis.x * side
      set(p, at.x + x * 0.16 * s, at.y, at.z + z * 0.16 * s)
      set(v, x, 3.5, z)
      this.emit(P.Flame, p, 1, 5.2 * s, 0.56, 3, s, 2.36, 0xffdfaf)
      this.emit(P.Spark, p, 6 * s, 0.058, 0.46, 17, s, 1.5)
      set(v, z * 0.58, 7.5, -x * 0.58)
      this.emit(P.Flame, at, 1, 4.8 * s, 0.55, 4, s, 1.74, 0xffab50)
      this.fx.flash(p, 0xffad52, 18 * s, 13, 0.19)
    }
    for (let i = 0; i < jets.length; i++) {
      const arc = jets[i]
      if (age !== arc.next) continue
      const t = (age - arc.launch) * STEP
      if (t >= arc.life) continue
      const noise = this.seed()
      arc.next += t ? 3 + ((noise >>> 8) % 9) : 7 + ((noise >>> 8) % 5)
      const { x, y, z } = arc.velocity
      if (!t) {
        // A bundle of molten slivers travels well beyond the visible
        // gas. A shorter, wider fan cools off near the edge of the roll.
        const lead = i === 1
        const fan = (noise & 1 ? -1 : 1) * (0.09 + (noise >>> 24) / 1170)
        const spread = Math.sqrt(s) * (0.5 + 0.5 * arc.opening)
        set(v, x, y, z)
        this.emit(
          P.Spark,
          at,
          lead ? 2 : 1,
          lead ? 0.142 : 0.095,
          arc.life * (lead ? 0.74 : 0.56),
          (lead ? 8 : 15) * spread,
          0.24 * s,
          2.3,
        )
        const slip = 0.53 + ((noise >>> 12) & 255) / 930
        set(v, x * slip - z * fan, y * slip + fan * 17, z * slip + x * fan)
        const count = lead ? 7 : arc.launch < 8 ? 2 : 4
        this.emit(
          P.Spark,
          at,
          count * s,
          lead ? 0.089 : 0.067,
          arc.life * 0.43,
          (lead ? 13 : 23) * spread,
          s,
          1.95,
          0xffdc99,
        )
        if (!site.beam) {
          set(v, x * 0.36 + z * fan, 7 + y * 0.56, z * 0.36 - x * fan)
          this.emit(P.Debris, at, 2 * s, 0.61 * spread, 3.1, 8 * spread, s, 1, 0x403934)
        }
        continue
      }
      // Shed increasingly small, cool fragments at irregular intervals.
      // Integrate the parent under gravity and drag, not a straight ray.
      const decay = Math.exp(-arc.drag * t)
      const travel = (1 - decay) / arc.drag
      const terminal = GRAVITY / arc.drag
      madd(at, arc.velocity, travel, p)
      p.y -= terminal * (t - travel)
      const ground = this.world.terrain
      const floor = ground.height(p.x, p.z)
      const water = waterLevel(this.world, p.x, p.z)
      const heat = 1 - t / arc.life
      if (p.y <= Math.max(floor, water)) {
        arc.next = Infinity
        if (floor >= water) {
          p.y = floor + 0.08
          set(v, x * decay * 0.42, 1.9, z * decay * 0.42)
          this.emit(P.Spark, p, 5, 0.057, 0.32, 4.1, 0.16, 1.23 * heat, 0xffaf58)
        }
        continue
      }
      // Late fuel and fragments blow out through the same opening after
      // the initial flash. The off-axis stream peels away from the parent.
      if (t < 0.2 && !site.beam && arc.opening > 0.4) {
        arc.next = Math.max(arc.next, arc.launch + 13)
        const spin = i === 0 ? 1 : -1
        set(v, x * 0.63 + z * spin * 0.24, y * 0.65 + 8, z * 0.63 - x * spin * 0.24)
        this.emit(P.Spark, p, 2 * s, 0.116, 0.52, 9 * s, 0.6 * s, 2.05, 0xffedc8)
        set(v, x * 0.16, 3 + y * 0.21, z * 0.16)
        this.emit(P.Flame, p, 1, 3.2 * s, 0.41, 2, s, 2.94, 0xffdea1)
      }
      const slip = decay * (0.38 + (noise >>> 24) / 500)
      const fork = decay * (noise & 1 ? 1 : -1) * (0.09 + ((noise >>> 16) & 255) / 670)
      set(
        v,
        x * slip - z * fork,
        (y + terminal) * decay - terminal + fork * 12,
        z * slip + x * fork,
      )
      const life = 0.18 + (noise & 255) / 620
      const size = 0.033 + heat * 0.059
      const tint = heat > 0.48 ? 0xffddac : 0xff853b
      this.emit(P.Spark, p, 1 + ((noise >>> 16) & 3), size, life, 6, 0.34, 1.8 * heat, tint)
    }
  }

  private burn(site: Ignition, age: number): void {
    const { at, scale: s, beam } = site
    const { terrain, structures, tick } = this.world
    const since = tick - site.fed
    if (since % 5 === 0) {
      site.floor = Math.max(
        terrain.height(at.x, at.z),
        structures.supportHeight(at.x, at.z, at.y + 0.2),
      )
    }
    site.fall += GRAVITY * STEP
    at.y -= site.fall * STEP
    if (at.y <= site.floor + 0.32) {
      at.y = site.floor + 0.32
      site.fall = 0
    }
    if (at.y <= waterLevel(this.world, at.x, at.z)) {
      site.fed = -Infinity
      return
    }
    if (tick < site.nextFold) return
    const fuel = 1 - since / site.duration
    // A falling seat stretches its fuel into a thinner stream. Both the
    // flame and the soot inherit this smaller burning area until impact.
    const neck = 1 / (1 + 0.053 * site.fall)
    const v = this.velocity
    const n = site.normal
    const p = this.source(site)
    const gust = this.world.draft?.sample(at, this.draft) ?? 0
    // Puff period scales with the gravity time of the burning patch.
    // Gas at the waist accelerates, then rolls out into a denser shoulder.
    const a = site.angle + age * (beam ? 0.095 : 0.118 / Math.sqrt(Math.max(0.45, s)))
    const x = Math.cos(a),
      z = Math.sin(a)
    let width: number
    let density: number
    if (!beam) {
      // The jet momentum runs down well before the reservoir does.
      // A pool draws back towards the seat rather than launching a new
      // horizontal jet every fold for the entire duration of the burn.
      const drive = s * (1.2 + 5.4 / (1 + (since / 57) ** 2))
      const lift = 4.4 + (2.6 + 1.75 * z + 2 * fuel) * s
      set(v, n.x * drive + 1.45 * x, lift, n.z * drive + 1.45 * z)
      width = (3.5 + fuel * 1.96 - 0.91 * z) * Math.min(s, 1.5) * neck
      density = (0.34 + fuel * fuel) * (1.03 + 0.21 * z)
    } else {
      const { outflow } = site
      const drive = 0.37 + 0.22 * fuel
      set(v, outflow.x * drive + x, (4.2 + 1.1 * z + 4 * fuel) * s, outflow.z * drive + z)
      width = (3.1 + fuel * 1.34 + 0.51 * x) * s * neck
      density = 0.27 + fuel * 0.49
    }
    const pull = this.entrain(p)
    if (gust) madd(v, this.draft, 8 * gust, v)
    v.y -= 0.39 * site.fall
    site.nextFold = tick + (beam ? 14 : Math.round(17 - 5 * fuel - 2 * pull - Math.min(2, s)))
    const limit = this.fold(
      at,
      p,
      width,
      beam ? 4.4 : 3.8 + 2.1 * fuel,
      0.72,
      0.44 * s * neck,
      density,
      (site.stream << 24) | (beam ? 0xffffff : 0xd4dfea),
    )
    const hot = beam ? saturate(1 - since / 39) : fuel
    site.pool = !beam && !site.fall && limit === Infinity && hot >= 0.1
    if (hot < 0.1 || !limit) return
    let tint = 0xffbd61
    if (limit === Infinity) {
      // In an open pool the narrowing soot throat (positive z) draws
      // fuel up its centre. Between puffs the toe spreads out again.
      // Crossflow and loss of heat break down this organised motion.
      let pinch = 0
      if (site.pool) {
        const up = Math.max(0, v.y)
        pinch = (z * hot * up * up) / (lengthSq(v) + GRAVITY * s)
        // Signed strain about 128; reserve 0 and 255 for free gas.
        tint |= Math.min(254, 128 + Math.round(127 * pinch)) << 24
      }
      const carry = 0.54 + 0.28 * pinch
      const skirt = 1.6 * (1 - 0.75 * pinch)
      set(
        v,
        carry * v.x - skirt * z,
        (0.51 + 0.4 * pinch) * v.y - 0.45 * site.fall,
        carry * v.z + skirt * x,
      )
    }
    if (site.fall > 4 || (beam && since > 6)) {
      this.emit(P.Spark, p, 3, 0.068, 0.81 + 0.26 * x, 6, s, fuel * 1.7, 0xffac59)
    }
    const size = (beam ? 4.6 : 3.5) + hot * 2.9 + x
    const tongue = Math.min(limit, size * s * neck)
    // Plant the open tongue at its actual bearing, even above grade.
    if (!beam && !site.fall) {
      copy(at, p)
      if (limit === Infinity) p.y = site.floor + 0.055
    }
    const life = Math.min(beam ? 0.47 : 0.74, 0.19 * limit)
    this.emit(P.Flame, p, 1, tongue, life, 1.4, 0.1 * tongue, 1.68 * hot, tint)
  }

  // A residue on a real bearing feeds infrequent, cooling folds. Keep the
  // last deposited smoke in the wind, but never keep emitting from a void,
  // newly buried wreck or submerged deck after the hot phase has ended.
  private smoke(site: Ignition, since: number): void {
    const { at, scale: s } = site
    const { terrain, structures } = this.world
    const floor = Math.max(
      terrain.height(at.x, at.z),
      structures.bearingHeight(at.x, at.z, at.y + 0.35),
    )
    if (Math.abs(at.y - floor) > 0.65 || floor < waterLevel(this.world, at.x, at.z)) {
      site.smoulder = 0
      return
    }
    const fuel = 1 - since / site.smoulder
    const a = site.angle + since * 0.019
    const x = Math.cos(a),
      z = Math.sin(a)
    set(this.velocity, 1.6 * x, 3.4 + 2.7 * fuel + z, 1.6 * z)
    this.entrain(at)
    this.fold(
      at,
      copy(at, this.position),
      (4.4 + x + fuel) * s,
      11 + 6 * fuel,
      0.73,
      s,
      0.72 * fuel,
      (site.stream << 24) | 0xd5ddea,
    )
  }

  // The light and the base of the plume share the same moving anchor.
  private source(site: Ignition): V3 {
    const { at, normal, scale, beam } = site
    const p = madd(at, normal, (beam ? 2.3 : 0.75) * scale, this.position)
    p.y = at.y + scale * (0.6 + Math.max(0, normal.y))
    return p
  }

  // Return folds clear sooner than falling rubble; an occupied slot
  // at the cursor does not mean the other seven are still in flight.
  private freeSpall(): number {
    for (let i = 0; i < this.spalls.length; i++) {
      const slot = (this.nextSpall + i) % this.spalls.length
      if (this.world.tick - this.spalls[slot].born > 49) return slot
    }
    return -1
  }

  // Air swept over the head strips off a dilute shoulder. Estimate the
  // fraction mixed over half a second of slip in diameters. This is the
  // launch mixture only; in-flight drag and cyclone lift belong to the GPU.
  private peel(at: V3, width: number): number {
    const { velocity: v, draft, wind } = this
    const gust = this.world.draft?.sample(at, draft) ?? 0
    const dx = wind.x + gust * (7 * draft.x - wind.x) - v.x
    const dz = wind.z + gust * (7 * draft.z - wind.z) - v.z
    const slip = Math.sqrt(dx * dx + dz * dz)
    const mixed = slip / (slip + 2 * width)
    v.x += 0.58 * mixed * dx
    v.z += 0.58 * mixed * dz
    v.y += 0.18 * Math.min(slip, Math.sqrt(GRAVITY * width)) * mixed
    return mixed
  }

  private shear(
    at: V3,
    lip: V3,
    axis: V3,
    k: number,
    run: number,
    scatter: number,
    seed: number,
  ): void {
    // Keep the root at the actual contact while the thin outer tongue
    // crosses the open bay. A pinched joint still exhales locally.
    const v = this.velocity
    const width = 1.48 + 1.38 * k
    const speed = Math.min(16 + 13 * k, 2.3 * run)
    const pressure = speed * 0.2
    set(v, axis.x * pressure, -0.85, axis.z * pressure)
    this.emit(P.Dust, at, 1, width * 0.82, 0.42, 0.86, 0.18 * k, 1.54, 0xfffcf8, seed)
    if (run < 1.5) return
    const cross = (scatter - 0.5) * 0.49 * speed
    set(v, axis.x * speed, 0.42 + 0.75 * scatter, axis.z * speed)
    this.emit(P.Dust, lip, 1, width, 0.46, 1.5, 0.4, 2.5, 0xffffff, seed + 1)
    set(v, axis.x * speed * 0.61 - axis.z * cross, -3.8, axis.z * speed * 0.61 + axis.x * cross)
    this.emit(P.Dust, lip, 1, width * 0.83, 0.58, 2, 0.54, 1.72, 0xfff8ed, seed + 2)
    const kick = Math.min(17 + 3 * k, 0.98 * (run - 0.6))
    set(v, axis.x * kick, 1.2, axis.z * kick)
    this.emit(P.Debris, lip, 9 * k, 0.38 * k, 0.71, 0.34 * kick, 0.54, 1, 0xdbcebf, seed + 3)

    const free = this.freeSpall()
    const slot = free < 0 ? this.nextSpall : free
    const spall = this.spalls[slot]
    this.nextSpall = (slot + 1) % this.spalls.length
    set(spall.origin, lip.x, lip.y, lip.z)
    const speedOut = Math.min(7 + 3 * k, run * 0.83)
    spall.vx = axis.x * speedOut
    spall.vz = axis.z * speedOut
    spall.foldLife = 0
    spall.seed = hash32(seed)
    spall.born = this.world.tick
    spall.width = width
  }

  // A flooded contact spends its powder birth here. Model the light
  // entrained fraction only; the striking body owns any displacement.
  private wash(at: V3, width: number, vx: number, vy: number, vz: number): void {
    const water = this.wet
    const dx = vx - water.vx
    const dz = vz - water.vz
    const down = Math.max(0, water.rise - vy)
    const slip = Math.sqrt(dx * dx + dz * dz + down * down)
    const lift = saturate(slip / 12)
    const share = 0.46 / (1 + slip * 0.05)
    const p = set(this.surface, at.x, water.level + 0.12, at.z)
    set(this.velocity, water.vx + dx * share, 0.6 + 2.2 * lift, water.vz + dz * share)
    const density = (0.18 + 0.36 * lift) * saturate(water.depth / 0.14)
    this.emit(
      P.Steam,
      p,
      1,
      Math.min(4.2, width * 0.73),
      0.52 + 0.34 * lift,
      1.1,
      0.24,
      density,
      0xcadfe4,
    )
  }

  private fallout(): void {
    const { tick, structures, terrain } = this.world
    for (let i = 0; i < this.spalls.length; i++) {
      const spall = this.spalls[i]
      const age = tick - spall.born
      const { origin, vx, vz, width, foldLife, seed } = spall
      if (foldLife) {
        if (age !== 0) continue
        spall.born = -Infinity
        spall.foldLife = 0
        // The fines separated from the falling lip. Check the bay and
        // sample the air at turnover, not at the original impact.
        const { x, y, z } = origin
        const water = waterLevel(this.world, x, z)
        const bed = Math.max(terrain.height(x, z), structures.supportHeight(x, z, y + width * 0.5))
        if (y <= bed) continue
        if (y <= water) {
          const flow = this.world.hydraulics
          if (flow?.active && flow.sample(x, z, this.wet)) this.wash(origin, width, vx, -1, vz)
          continue
        }
        set(this.velocity, vx, 0.9, vz)
        const mix = this.peel(origin, width)
        this.emit(P.Dust, origin, 1, width, foldLife, 1.1, 0.4, 0.94 - 0.43 * mix, 0xf9fbff, seed)
        continue
      }
      if (age !== 13 && age !== 32 && age !== 49) continue
      // The shader entrains suspended dust in the wind. Sample the
      // ballistic spall separately, until a lower roof intercepts it.
      const t = age * STEP
      const p = set(
        this.position,
        origin.x + vx * t,
        origin.y - (1.6 + 0.5 * GRAVITY * t) * t,
        origin.z + vz * t,
      )
      const floor = terrain.height(p.x, p.z)
      const water = waterLevel(this.world, p.x, p.z)
      const deck = structures.supportHeight(p.x, p.z, origin.y)
      if (p.y <= Math.max(floor, water, deck)) {
        spall.born = -Infinity
        // A travelling crest can intercept the fall between releases.
        // Spend this release at the surface, never the ones still to come.
        const flow = this.world.hydraulics
        if (water > Math.max(deck, floor) && flow?.active && flow.sample(p.x, p.z, this.wet))
          this.wash(p, width, vx, -1.6 - GRAVITY * t, vz)
        continue
      }
      set(this.velocity, vx * 0.45, -1.6 - GRAVITY * t, vz * 0.45)
      this.emit(P.Dust, p, 1, width * 0.87, 0.96, 1.6, 0.66, 1.14 - t, 0xeeeae6, seed + age)
    }
  }
  private fracture(
    at: V3,
    k: number,
    d: V3,
    kind: 'collapse' | 'dust' | 'blast',
    motion?: V3,
  ): void {
    const collapse = kind === 'collapse'
    const descent = motion ? Math.max(0, -motion.y) : 0
    const ground = this.world.terrain
    const floor = ground.height(at.x, at.z)
    const gap = at.y - floor
    const low = gap <= 4
    // The pressure solver also classifies low-deck impacts as landings.
    // Only material in the contact layer can carry the dense bed load.
    const contact = gap <= 0.65
    const v = this.velocity
    const { hydraulics, structures } = this.world
    const water = waterLevel(this.world, at.x, at.z)
    let powder = 1
    if (hydraulics?.active) {
      // Boot rims and thrown grit originate slightly above their bearing.
      // Film belongs to that bearing, not an overlying slab or vent.
      const grade =
        Math.abs(at.y - floor) <= 0.3 && structures.supportHeight(at.x, at.z, at.y) <= floor
      if (water > floor && (at.y <= water || grade) && hydraulics.sample(at.x, at.z, this.wet)) {
        const speed = 8 * k
        this.wash(at, 4.4 * k, d.x * speed, d.y * speed, d.z * speed)
        return
      }
      if (grade && water <= floor) powder -= 0.82 * hydraulics.film(at.x, at.z)
    }
    // Vent geometry and pressure must not depend on how many visual
    // samples were emitted by a different source earlier in the step.
    const bedSeed = hash32(
      this.world.options.seed ^
        Math.imul(Math.floor(at.x * 4), 73856093) ^
        Math.imul(Math.floor(at.z * 4), 19349663) ^
        Math.floor(at.y * 4),
    )
    const scatter = (bedSeed >>> 24) / 256
    // A lateral hit transfers little vertical work, so the contact solver
    // reports powder rather than a landing. Give a hard airborne strike
    // its own outward vent, never a second pressure front on the pavement.
    // Match the bearing-height split in structural transfer. A strike
    // three storeys up is a shear, not a second landing on the street.
    const high = at.y > floor + BAY * 1.4
    const impact = !collapse && high && k >= 1.15 && Math.abs(d.y) < 0.2
    const direct = impact && lengthSq(d) > 0
    if (collapse || impact) {
      // Keep the outlet fixed, but vary the grains on successive strikes.
      // The GPU expands each packet from seed + index; reserve disjoint
      // ranges per layer, independent of neighbouring releases and FX.
      const seed = hash32(bedSeed ^ Math.imul(this.world.tick, 0x9e3779b1) ^ (collapse ? 1 : 0))
      // Look for an outlet along the moving floor, then to either side.
      // Only the air that can reach a free lip carries a long lateral jet.
      const heading = d.x * d.x + d.z * d.z > 0.01 ? Math.atan2(d.z, d.x) : scatter * TAU
      const edge = k >= Math.sqrt(0.55) && d.y > 0.2
      const crush = d.y < -0.3
      const landing = crush && !high
      const elevated = high && k >= 0.72
      const p = set(this.position, at.x, Math.max(floor + 0.9, at.y + 0.7), at.z)
      // The ejecting lip can be almost coplanar with the next tilted bay.
      // Start the clearance trace just outside the vent, not inside its skin.
      if (edge || direct) madd(p, d, 0.58, p)
      const axis = set(this.escape, Math.cos(heading), 0, Math.sin(heading))
      const reach = elevated ? 2.6 * BAY : 1.5 * BAY
      let run = this.clearance(p, axis.x, axis.z, reach)
      // A head strike can put the outlet *inside* a moving slab. Repeating
      // horizontal traces from there always returns zero. Sample the air
      // on the other side of the joint, no more than half a storey away.
      if (run === 0 && (edge || crush || elevated)) {
        const y = p.y
        p.y += y > floor + 2.4 ? -1.5 : 1.3
        run = this.clearance(p, axis.x, axis.z, reach)
        // A sliding cap can pinch the source against the deck below it.
        // Give that joint one chance to vent over the broken upper edge.
        if (!run && elevated && (crush || edge || impact)) {
          p.y = y + 1.35
          run = this.clearance(p, axis.x, axis.z, reach)
        }
        if (!run) p.y = y
      }
      if (direct && !run) {
        // At first contact both solids may cover the point. Sample the
        // outside of the crushed joint along the supplied escape vector,
        // not the street or a different storey.
        madd(p, axis, 1.5, p)
        run = this.clearance(p, axis.x, axis.z, reach)
      }
      if (run > 0 && run < reach) {
        const spread = crush || elevated ? 1.48 : 1.19
        const side = scatter > 0.5 ? spread : -spread
        for (let i = 0; i < (crush || impact ? 3 : 2); i++) {
          const a = heading + (i === 0 ? side : i === 1 ? -side : Math.PI)
          const x = Math.cos(a),
            z = Math.sin(a)
          const span = this.clearance(p, x, z, reach)
          if (span > run) {
            run = span
            set(axis, x, 0, z)
          }
          if (span === reach) break
        }
      }
      // Equal work can mean a crawling heavy plate or a fast light one.
      // Only the closing stroke and slip towards this outlet drive a
      // squeeze jet. A severed seam supplies a face normal, not a stroke.
      const drive =
        crush && motion ? 4 + 1.26 * descent + 0.55 * Math.max(0, dot(motion, axis)) : Infinity
      const speed = Math.min(drive, 3 + 2.9 * run, (13 + 13 * k) * (0.8 + 0.2 * scatter))
      // The free lip can lie below the source after clearing a slab.
      // A submerged outlet cannot seed either a spall or a street head.
      if (
        hydraulics?.active &&
        p.y <= hydraulics.high &&
        hydraulics.sample(p.x, p.z, this.wet) &&
        p.y <= this.wet.level
      ) {
        this.wash(p, 4.4 * k, axis.x * speed, d.y * speed, axis.z * speed)
        return
      }
      if (direct) {
        this.shear(at, p, axis, k, run, scatter, seed)
        return
      }
      // A seam feeds a confined sheet, not a sphere the size of the
      // plate. Free shear widens it on the way to the next obstruction;
      // only a bearing strike can also sweep up the loose bed.
      const width = 1.15 + (landing ? 1.82 : 1.06) * k + 0.075 * run
      if (elevated && run > 2) {
        // Compare inherited fall speed with the gravity speed over one
        // diameter. Transfer lifetime from fast fallout to the fines.
        const load = edge || crush || impact
        const plume = width * (load ? 1.08 : 1)
        const down = 4.7 + 0.63 * descent
        const sorting = (0.48 * down) / (down + Math.sqrt(GRAVITY * plume))
        const rise = edge ? 0.9 + d.y * speed * 0.17 : 1 + 1.8 * scatter - 0.32 * descent
        set(v, axis.x * speed, rise, axis.z * speed)
        const mix = load ? 0 : this.peel(p, plume)
        this.emit(
          P.Dust,
          p,
          1,
          load ? plume : 0.86 * plume,
          0.52 + 0.22 * scatter + (load ? 0 : sorting),
          load ? 2.4 : 1.3,
          0.43 * k,
          load ? 2.1 : 1.13 - 0.45 * mix,
          0xffffff,
          seed,
        )
        // Spall trails just below the dust. Chips have no horizontal
        // drag, so budget the spawn radius and scatter inside the free run.
        const life = load ? 0.93 : 1.75
        const radius = 0.42 * k
        const throwSpeed = ((run - radius) * 0.69) / life
        set(v, axis.x * throwSpeed, rise * 0.69 - 0.36 * descent, axis.z * throwSpeed)
        this.emit(
          P.Debris,
          p,
          (load ? 10 : 8) * k,
          (load ? 0.46 : 0.32) * k,
          life,
          throwSpeed * 0.36,
          radius,
          1,
          0xb4a695,
          seed + 3,
        )
        const shear = (scatter - 0.5) * 0.38 * speed
        const drift = speed * 0.56
        // Start below the suspension threshold so the GPU applies
        // gravity to this layer even with launch scatter.
        set(v, axis.x * drift - axis.z * shear, -down, axis.z * drift + axis.x * shear)
        const fallLife = 1.1 + scatter * 0.6 - sorting
        this.emit(P.Dust, p, 1, plume * 0.91, fallLife, 1.6, k, 0.96, 0xede7df, seed + 1)
        if (load) {
          // The fast sheet must clear roughly its own diameter before
          // the slower return fold becomes exposed. Reserve its seed
          // now but launch at turnover, never backdate the GPU queue.
          const slot = this.freeSpall()
          const vx = axis.x * drift + axis.z * shear
          const vz = axis.z * drift - axis.x * shear
          if (slot >= 0) {
            const fold = this.spalls[slot]
            this.nextSpall = (slot + 1) % this.spalls.length
            const delay = Math.round(Math.min(0.36, plume / speed) / STEP)
            const t = delay * STEP
            const advance = Math.min(0.46 * run, 0.39 * speed * t)
            madd(p, axis, advance, fold.origin)
            fold.origin.y += (rise * 0.4 - 0.5 * GRAVITY * t) * t
            fold.born = this.world.tick + delay
            fold.width = plume * 0.71
            fold.vx = vx * 0.68
            fold.vz = vz * 0.68
            fold.foldLife = 1.13 + sorting
            fold.seed = seed + 2
          } else {
            set(v, vx, 0.9, vz)
            const mixed = this.peel(p, plume * 0.71)
            const life = 0.66 + scatter * 0.42 + sorting
            this.emit(P.Dust, p, 1, plume * 0.71, life, 1.1, k, 0.94 - 0.43 * mixed, 0xf9fbff, seed + 2)
          }
        }
        return
      }
      if (elevated) {
        // The strike is still enclosed. Keep a local deposit of dust;
        // don't send another spray of chips through the intact wall.
        set(v, axis.x * run, -1.8 - descent * 0.52, axis.z * run)
        this.emit(P.Dust, p, 2, width, 1.5 + scatter, 2.1, k, 0.74, 0xfffaf3, seed)
        return
      }
      if (edge || crush) {
        // Short lifetime gives the lip a fast attack. A slower, broader
        // jet below it links the breaking row to the moving street bank.
        // If the closing slab seals the bed, a higher escape probe
        // found only an airborne seam, not a second ground source.
        const bearing = landing && contact && run > 0.48 && p.y <= floor + 1.42
        const squeeze = bearing ? saturate(descent / 14) * saturate(run / BAY) : 0
        const lift = edge ? 2 + d.y * speed * 0.42 : bearing ? 0.5 + 0.04 * speed : -0.18 * descent
        const jet = Math.min(speed, run * 1.95)
        set(v, axis.x * jet, lift, axis.z * jet)
        this.emit(
          P.Dust,
          p,
          1,
          width * (bearing ? 0.84 : 1),
          0.44 + 0.22 * scatter,
          1.5,
          0.24 * k,
          1.55 * powder,
          0xfffefd,
          seed,
        )
        // Air displaced over the head lifts a pale shoulder behind
        // the fast undercut. Borrow half a gravity turnover from the
        // bank's lifetime; strong mixing dilutes this shoulder sooner.
        const skid = Math.min(speed * 0.63, 1.45 * run)
        const turn = bearing ? 0.5 * Math.min(1, Math.sqrt(width / GRAVITY)) : 0
        const shoulder = bearing ? 0.6 + Math.min(0.26 * skid, 0.54 * GRAVITY * turn) : lift * 0.32
        set(v, axis.x * skid, shoulder, axis.z * skid)
        const mix = bearing ? this.peel(p, width) : 0
        this.emit(
          P.Dust,
          p,
          1,
          width * (bearing ? 0.79 : 0.91),
          0.91 + 0.36 * scatter + turn * (1 - 0.65 * mix),
          1.1,
          0.48,
          (bearing ? 0.86 - 0.42 * mix : 1.14) * powder,
          bearing ? 0xf9fbff : 0xfffcf5,
          seed + 1,
        )
        // A closing plate expels its last storey at grade. The long
        // fold inherits part of the descent as horizontal motion, but
        // only over the run cleared by the lip. No second front source.
        const wake = skid * (0.32 + 0.25 * squeeze)
        const rise = bearing ? 0.62 + 0.14 * skid : low && !landing ? 1.9 : -2.9 - 0.44 * descent
        set(v, axis.x * wake, rise, axis.z * wake)
        this.emit(
          P.Dust,
          p,
          1,
          width * (bearing ? 1.01 + 0.13 * squeeze : 0.83),
          bearing ? 3.3 + 0.5 * squeeze - turn : 1.8,
          0.85,
          0.34,
          (bearing ? 0.92 + 0.58 * squeeze : 0.44) * powder,
          bearing ? 0xf2eae0 : 0xfaf6ef,
          seed + 2,
        )
        if (run > 1) {
          // Short skips beat the rolling mass to the outlet. Budget the
          // ballistic travel against the same clear path as the vent.
          const life = 0.28 + scatter * 0.15
          const kick = Math.min(speed, ((run - 0.6) * 0.73) / life)
          set(v, axis.x * kick, 1.7 + k, axis.z * kick)
          this.emit(P.Debris, p, 6 * k, 0.25 * k, life, kick * 0.28, 0.38, 1, 0x877d70, seed + 3)
        }
      } else {
        // A separation without a compressive impact sheds fines, but
        // never the sustained opaque roll of a whole floor landing.
        set(v, axis.x * speed, low ? 1.2 : -1.9, axis.z * speed)
        this.emit(
          P.Dust,
          p,
          1.2 * k,
          width,
          0.97 + 0.57 * scatter,
          3.8 * k,
          k,
          0.83 * powder,
          0xfffaf1,
          seed,
        )
        set(v, axis.x * speed * 0.44, low ? 1.8 : -3.4, axis.z * speed * 0.44)
        const mixed = run > 2 ? this.peel(p, width) : 0
        const life = 1.9 + scatter - 0.48 * mixed
        this.emit(P.Dust, p, 1, width * 0.91, life, 1.7, 1.4 * k, 0.27 * powder, 0xfffbf6, seed + 8)
        // The separated rigid members already own the large ballistic
        // pieces. Keep the loose grit attached to the falling seam.
        set(v, axis.x * run * 0.45, -1.8, axis.z * run * 0.45)
        this.emit(P.Debris, p, 8 * k, 0.21 * k, 0.98, 0.28 * run, 0.43 * k, 1, 0x877d70, seed + 9)
      }
      // Only a bearing strike with an open escape path drives a ground
      // sheet. Room air enters separately through its measured outlet.
      if (!landing || run <= 0.48) return
      if (water > floor && structures.supportHeight(at.x, at.z, p.y) <= water) return
      madd(p, axis, Math.min(2.8, 0.6 * run), p)
      this.fronts.burst(p, k, axis, true, bedSeed)
      return
    }

    // A low rupture strips fines from the bearing, not the centre of the
    // tank. An intervening deck shields the street; water has no dry bed.
    const scour =
      kind === 'blast' &&
      gap < 1.4 * k &&
      water <= floor &&
      structures.supportHeight(at.x, at.z, at.y) <= floor + 0.1
        ? saturate(1 - gap / (1.4 * k))
        : 0
    const source = scour
      ? set(this.position, at.x, at.y + (0.18 - gap) * scour * (2 - scour), at.z)
      : at
    const surface = contact || scour ? ground.surface(at.x, at.z) : 'concrete'
    let tint = 0xfffaf3
    if (surface === 'earth') tint = 0xe5c9ae
    else if (surface === 'sand') tint = 0xffe1b7
    else if (surface === 'rubble') tint = 0xe9d5c3
    else if (surface === 'road') tint = 0xd3d2cf
    const width = Math.min(5.4, 4.4 * k)
    const slab = kind === 'dust' && contact && k > 1.05 && !lengthSq(d)
    set(v, d.x * 6 * k, (1.2 + 2.2 * d.y) * k * (1 - 0.78 * scour), d.z * 6 * k)
    const life = (slab ? 3.6 : low ? 1.5 : 1) + scatter
    // With no preferred outlet the broadside of a fallen slab spreads
    // laterally. Use its existing packet, not a second crush or gust.
    const load = slab ? saturate((k - 1.05) / 0.36) : 0
    this.emit(
      P.Dust,
      source,
      1.3 * k,
      width,
      life,
      (4 + 3 * load - 1.9 * scour) * k,
      (1.4 - 0.83 * scour) * k,
      (slab ? 0.66 + 0.54 * load : 0.43 + 0.36 * scour) * powder,
      tint,
    )
    if (!low || k < 1.05) return
    this.fx.shake(at, 0.55 * k * k)
    if (water <= floor) this.fronts.burst(at, k, d, false, bedSeed)
  }

  step(): void {
    const tick = this.world.tick
    for (let i = 0; i < this.hot.length; i++) {
      const site = this.hot[i]
      // Quenching the wick cannot recall gas or fragments already lofted.
      const age = tick - site.born
      if (site.eruption && age <= 125) this.roll(site, age)
      const since = tick - site.fed
      if (since < site.duration) this.burn(site, age)
      else if (since < site.smoulder && since % 35 === 0) this.smoke(site, since)
    }
    this.fallout()
    this.fronts.step(this.pullRoll)
  }

  draw(lights: PointLights): void {
    const { tick, time } = this.world
    for (let i = 0; i < this.wicks.length; i++) {
      const { at, tick: fed, scale, peak, wake } = this.wicks[i]
      const heat = saturate((24 - (tick - fed)) / 15)
      if (heat > 0) {
        // Raise the existing lamp into the luminous throat, not into
        // a deck or the wake of a fast vehicle. Keep its cutoff fixed.
        const feed = (scale / peak) * heat
        const mantle = wake.open ? feed : 0
        const wave = Math.sin(at.x + 0.71 * at.z + time * 23)
        const power = scale * feed * (5.6 + 3.8 * mantle + 0.78 * wave)
        const color = 0xff772a + (Math.round(43 * mantle) << 8) + Math.round(28 * mantle)
        lights.add(at.x, at.y + 1.1 * scale * mantle, at.z, 14 * scale, color, power)
      }
    }
    for (let i = 0; i < this.hot.length; i++) {
      const site = this.hot[i]
      const age = tick - site.fed
      if (age >= site.duration) continue
      const { origin, scale: s, beam } = site
      const glow = 1 - age / (beam ? 39 : site.duration)
      if (glow <= 0) continue
      const flicker = 1 + 0.13 * Math.sin(time * 31 + site.angle)
      const p = this.source(site)
      // The initial pulse stays at the breach. Carry this lamp with
      // the leading tongue, transferring it back to the fuel as it cools.
      // Only an open, grounded feed can sustain the bright mantle.
      const hot = beam ? 0 : saturate((33 - age) / 27)
      const mantle = site.pool && !site.fall ? glow * (1 - hot) : 0
      p.y += (0.55 + 0.46 * mantle) * s
      if (hot) {
        const t = Math.max(0, age - 2) * STEP
        const travel = (1 - Math.exp(-1.94 * t)) / 1.94
        const head = madd(origin, site.lift, travel, this.surface)
        madd(head, this.wind, 0.91 * (t - travel), head)
        head.y += s + 4.2 * (t - travel)
        madd(p, sub(head, p, head), 0.62 * hot * hot * (3 - 2 * hot), p)
      }
      const power = beam ? 7.8 * glow * (0.65 + 0.35 * glow) : (5.7 * glow + 6.8 * mantle) * glow + 7.2 * hot
      const color = 0xff5919 + (Math.round(79 * hot + 74 * mantle) << 8) + Math.round(46 * hot + 39 * mantle)
      lights.add(
        p.x,
        p.y,
        p.z,
        (beam ? 12 + 7 * glow : 8 + glow * 8 + hot * 6) * s,
        beam ? 0xff792b : color,
        power * flicker,
      )
    }
  }
}
