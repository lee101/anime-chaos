import { TAU, hash32, madd, saturate, set, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind } from '../core/scene'
import type { ParticleQueue } from '../core/scene'
import { BAY, GRAVITY, PLAYER_ID, RayHit, STEP, waterLevel, wetSample } from '../core/world'
import type { RaySource, World } from '../core/world'

// Slab vents use the structural trace. Once in a lane, check actual vehicle
// and fixture shapes as well, without treating loose chips as solid walls.
export type EffectsWorld = World & { readonly structures: RaySource }

type Wave = 'blow' | 'plant' | 'crush' | 'channel'

class Front {
  readonly origin = v3()
  readonly direction = v3()
  readonly incident = v3()
  readonly ignoreDebris = true
  readonly ignore = PLAYER_ID
  clearAt = 0
  load = 0
  powder = 0
  outlet: object | undefined
  range = 0
  last = 0
  next = 0
  speed = 0
  scale = 0
  wave: Wave = 'blow'
  street = false
  forkAt = 0
  seed = 0
  turns = 0
  travel = 0
  fall = 0
  curl = 0
  // Transit of the entrained solids relative to the faster air pulse.
  lag = 0
  foldAt = 0
}

// A passing head rolls slower material off the bed it actually crossed.
// A later head can feed this fold, not restart its clock or its motion.
class Roll {
  readonly at = v3()
  readonly velocity = v3()
  due = 0
  cell = 0
  seed = 0
  size = 0
  life = 0
  density = 0
  powder = 0
  tint = 0
  bank = false
}

// A fraction of a stopped sheet climbs the windward face. It travels
// with the solids, not the air that has already turned the corner.
class Upwash {
  readonly foot = v3()
  readonly normal = v3()
  wall = -1
  due = 0
  seed = 0
  speed = 0
  powder = 0
}

const FRONTS = 48
const SPACING = 5
const MIN_STRIDE = 5

function cellAt(x: number, z: number): number {
  return ((Math.floor(x / SPACING) & 127) << 7) | (Math.floor(z / SPACING) & 127)
}

// Pool four folds per moving head. A dense bank can lag by more than
// one local turnover; at saturation leave the thin skin to carry the load.
const TURNOVER = 4 * MIN_STRIDE
// Probe perpendicular to the incoming pulse first, then fan 22.5° and
// 45° either way. A narrow side street need not be on the city grid.
const ALONG = [0, 0.38268343, -0.38268343, Math.SQRT1_2, -Math.SQRT1_2]
const ACROSS = [1, 0.92387953, 0.92387953, Math.SQRT1_2, Math.SQRT1_2]

export class DustFronts {
  private readonly fronts = Array.from({ length: FRONTS }, () => new Front())
  private readonly rolls = Array.from(
    { length: FRONTS * (TURNOVER / MIN_STRIDE) },
    () => new Roll(),
  )
  private readonly washes = Array.from({ length: 16 }, () => new Upwash())
  private washing = 0
  private readonly feeding = new Array<Roll | undefined>(128 * 128)
  private readonly recent = new Int32Array(128 * 128)
  private readonly hit = new RayHit()
  private readonly probe = new Front()
  private readonly picked = new Map<number, number>()
  private readonly wet = wetSample()
  private readonly velocity = v3()
  private readonly point = v3()
  private count = 0
  private running = false

  constructor(
    private readonly world: EffectsWorld,
    private readonly particles: ParticleQueue,
  ) {}

  // Protect the first traversal of a new source. Under continuous load
  // retire the least energetic tail, not all outlets of the next strike.
  private take(limit: number, parent?: Front): Front | undefined {
    let slot: Front | undefined
    for (let i = 0; i < this.fronts.length; i++) {
      const f = this.fronts[i]
      if (!f.speed) return f
      if (f === parent || !f.travel) continue
      // A spent chip impact should not evict a leading edge which has
      // already found a street, just because it split at the junction.
      const lane = f.street && (f.wave === 'crush' || f.wave === 'channel')
      const work = f.speed * f.speed * f.load * (lane ? 2.6 : f.street ? 1.4 : 1)
      if (work >= limit) continue
      limit = work
      slot = f
    }
    return slot
  }

  private launch(
    f: Front,
    wave: Wave,
    at: V3,
    x: number,
    z: number,
    speed: number,
    k: number,
    seed: number,
    delay: number,
    street: boolean,
  ): void {
    this.running = true
    set(f.origin, at.x, at.y, at.z)
    set(f.direction, x, 0, z)
    f.last = this.world.tick + delay
    f.next = f.last + Math.max(MIN_STRIDE, Math.ceil(1.5 / (speed * STEP)))
    f.speed = speed
    f.scale = k
    f.wave = wave
    f.outlet = undefined
    f.street = street
    // An incoming front can split at the first kerb. One born in the
    // road must advance beyond the source cell before turning.
    f.forkAt = street ? SPACING : 1
    f.seed = seed
    f.turns = f.travel = f.fall = f.clearAt = f.curl = 0
    f.lag = f.foldAt = 0
  }

  // Successive packets mix by momentum while still in the first chord.
  // Do not restart its transit clock or feed around an intervening wall.
  discharge(outlet: object, at: V3, d: V3, volume: number, speed: number, kg: number): number {
    const horizontal = Math.sqrt(d.x * d.x + d.z * d.z)
    const run = speed * horizontal
    if (run < 7) return 0
    const x = d.x / horizontal,
      z = d.z / horizontal
    const load = volume / 8
    for (const f of this.fronts) {
      if (f.outlet !== outlet || !f.speed || f.turns || f.travel >= SPACING) continue
      if (f.direction.x * x + f.direction.z * z < 0.94) continue
      const p = f.origin
      const dx = p.x - at.x,
        dy = p.y - at.y,
        dz = p.z - at.z
      const gap = dx * dx + dy * dy + dz * dz
      if (gap > BAY * BAY) continue
      if (gap > 0.12 * 0.12) {
        // A moving lip may have crossed a pier or dropped a storey since
        // the last packet. Only overlapping charges can exchange momentum.
        const reach = Math.cbrt((6 / Math.PI) * f.load) + Math.cbrt((6 / Math.PI) * load)
        if (gap > reach * reach) continue
        const probe = this.probe
        probe.range = Math.sqrt(gap)
        set(probe.origin, at.x, at.y, at.z)
        set(probe.direction, dx / probe.range, dy / probe.range, dz / probe.range)
        probe.street = false
        this.trace(probe)
        if (this.hit.id !== -1) continue
      }
      const share = load / (f.load + load)
      const vx = f.direction.x * f.speed * (1 - share) + run * x * share
      const vz = f.direction.z * f.speed * (1 - share) + run * z * share
      f.speed = Math.sqrt(vx * vx + vz * vz)
      set(f.direction, vx / f.speed, 0, vz / f.speed)
      f.fall += (-speed * d.y - f.fall) * share
      f.load += load
      f.powder += kg
      f.scale = Math.min(2, Math.sqrt(f.load * 4))
      return kg
    }
    const f = this.take(run * run * load)
    if (!f) return 0
    const seed = hash32(
      this.world.tick ^ Math.imul(Math.floor(at.x * 8), 73856093) ^ Math.floor(at.z * 8),
    )
    this.launch(f, 'crush', at, x, z, run, Math.min(2, Math.sqrt(load * 4)), seed, 0, false)
    f.fall = -speed * d.y
    f.load = load
    f.powder = kg
    f.outlet = outlet
    return kg
  }

  burst(at: V3, k: number, d: V3, collapse: boolean, seed: number): void {
    const { terrain } = this.world
    const plant = !collapse && d.y > Math.SQRT1_2 && k >= Math.sqrt(1.4)
    const floor = terrain.height(at.x, at.z)
    const street = terrain.surface(at.x, at.z) === 'road'
    const wave = collapse ? 'crush' : plant ? 'plant' : 'blow'
    const count = plant ? Math.ceil(7 + 4 * k) : collapse && k >= 1.2 ? 5 : 3
    const heading = d.x * d.x + d.z * d.z > 0.01 ? Math.atan2(d.z, d.x) : seed * (TAU / 4294967296)
    const launchSpeed = plant ? 32 + 17 * k : collapse ? 17 + 13 * k : 10 + 8 * k
    // A plate vents through the free lip, not through its rear wall.
    // Partition the same load among a fast tongue and slower, peeling
    // shoulders. Their transit delays follow the longer oblique runs.
    for (let i = 0; i < count; i++) {
      const noise = hash32(seed + i)
      const scatter = (noise & 255) / 256 - 0.5
      const skirt = i > 2
      const side = i === 0 ? 0 : i & 1 ? 1 : -1
      const angle = collapse
        ? side * ((skirt ? 1.19 : 0.53) + scatter * 0.29)
        : ((i + 0.94 * scatter) * TAU) / count
      const bias = collapse ? 0 : 0.47
      const x = Math.cos(heading + angle) + d.x * bias
      const z = Math.sin(heading + angle) + d.z * bias
      const length = Math.sqrt(x * x + z * z)
      const speed = collapse
        ? launchSpeed * (skirt ? 0.83 : i ? 0.97 : 1.12)
        : launchSpeed * (0.79 + ((noise >>> 8) & 255) / 750) * length
      const share = count === 5 ? (skirt ? 0.12 : i ? 0.2 : 0.36) : i ? 0.27 : 0.46
      const load = collapse ? k * k * share : (k * k) / count
      const work = speed * speed * load
      const f = this.take(i ? work * 0.42 : collapse || plant ? Infinity : work)
      if (!f) continue
      const delay = collapse ? Math.round(((skirt ? 1.12 : 0.78) * BAY) / (speed * STEP)) : 0
      this.launch(f, wave, at, x / length, z / length, speed, k, noise, delay, street)
      f.load = load
      f.powder = 1.5 * load
      f.origin.y = Math.max(floor + 1.12, at.y + 0.45)
      // A splayed sector sheds a vortex of its own handedness. Retain
      // that sign across successive chords until a corner turns the flow.
      f.curl = collapse ? side * (skirt ? 0.74 : 0.38) : 2 * scatter
    }
  }

  // Pressure arriving broadside at an avenue divides at the kerb. Find a
  // genuine lateral run, including diagonal streets, before feeding a second
  // slower roll into it. It still has to clear every subsequent wall trace.
  private channel(front: Front): void {
    const { terrain } = this.world
    const { origin: p, direction: d, seed } = front
    // A pulse can enter the avenue well before the next junction. A
    // failed search spends distance, not the only chance to branch.
    front.forkAt = front.travel + 8
    const turn = seed & 1 ? 1 : -1
    for (let i = 0; i < ALONG.length; i++) {
      for (let side = 1; side >= -1; side -= 2) {
        const across = ACROSS[i] * turn * side
        const x = d.x * ALONG[i] - d.z * across
        const z = d.z * ALONG[i] + d.x * across
        if (
          terrain.surface(p.x + x * 8, p.z + z * 8) !== 'road' ||
          terrain.surface(p.x + x * 19, p.z + z * 19) !== 'road' ||
          !this.clear(front, x, z, SPACING)
        )
          continue
        const speed = Math.min(39, front.speed * 0.94)
        const branch = this.take(speed * speed * front.load * 0.42, front)
        if (!branch) return
        this.launch(
          branch,
          'channel',
          p,
          x,
          z,
          speed,
          front.scale,
          hash32(seed),
          Math.ceil(2 / (speed * STEP)),
          true,
        )
        // The branch takes part of the original load and inherits all
        // distance and drop already spent getting to the junction.
        branch.travel = front.travel
        branch.fall = front.fall
        branch.lag = front.lag
        branch.foldAt = front.foldAt
        branch.curl = across
        branch.load = front.load * 0.42
        front.load -= branch.load
        branch.powder = front.powder * 0.42
        front.powder -= branch.powder
        front.forkAt = Infinity
        front.speed *= 0.93
        return
      }
    }
  }

  private trace(front: Front): void {
    const hit = this.hit
    if (front.street) {
      this.world.raycast(front, hit)
      return
    }
    hit.distance = Infinity
    hit.id = -1
    hit.kind = 'miss'
    this.world.structures.trace(front, hit)
  }

  private clear(front: Front, x: number, z: number, range: number): boolean {
    const { origin: p } = front
    const probe = this.probe
    set(probe.origin, p.x, p.y, p.z)
    set(probe.direction, x, 0, z)
    probe.street = front.street
    probe.range = range
    this.trace(probe)
    return this.hit.id === -1
  }

  private arrest(front: Front, pressure: number): void {
    const { hit } = this
    if (
      hit.kind !== 'structure' ||
      !hit.distance ||
      Math.abs(hit.normal.y) > 0.2 ||
      this.washing === this.washes.length
    )
      return
    const { direction: d, origin: p, travel, lag } = front
    const inv = 1 / Math.sqrt(1 - hit.normal.y * hit.normal.y)
    const nx = hit.normal.x * inv,
      nz = hit.normal.z * inv
    const cosine = -(nx * d.x + nz * d.z)
    if (cosine < 0.48) return
    // Pay for lift out of the normal component lost in the turn, before
    // sharing the remaining powder between the two lateral outlets.
    const speed = Math.min(13, 0.38 * front.speed * cosine)
    const powder = front.powder * 0.34 * cosine * cosine * pressure
    if (speed < 4 || powder < 0.026) return
    for (let i = 0; i < this.washing; i++) {
      const other = this.washes[i]
      if (other.wall !== hit.id) continue
      const a = other.foot
      if ((a.x - p.x) ** 2 + (a.y - p.y) ** 2 + (a.z - p.z) ** 2 < 12) return
    }
    const wash = this.washes[this.washing++]
    const gap = Math.min(hit.distance, 0.48)
    set(wash.foot, p.x + d.x * gap + nx * 0.44, p.y, p.z + d.z * gap + nz * 0.44)
    set(wash.normal, nx, 0, nz)
    wash.wall = hit.id
    wash.speed = speed
    wash.seed = hash32(front.seed ^ hit.id)
    const slip = Math.max(lag, travel / (18 + 12 * pressure))
    wash.due = this.world.tick + Math.ceil((slip + 1.2 / speed) / STEP)
    wash.powder = powder / (1 + slip * slip)
    front.powder -= powder
  }

  private release(wash: Upwash): void {
    const { foot, normal, wall, powder, speed } = wash
    if (this.flooded(foot.x, foot.z, foot.y)) return
    const { terrain, structures } = this.world
    const bed = Math.max(
      terrain.height(foot.x, foot.z),
      structures.supportHeight(foot.x, foot.z, foot.y),
    )
    if (foot.y <= bed || foot.y > bed + 1.45) return
    // The shock may have opened the shopfront by the time the powder
    // gets there. Require the same windward face, not the back of the room.
    const { probe, hit } = this
    set(probe.origin, foot.x, foot.y, foot.z)
    set(probe.direction, -normal.x, 0, -normal.z)
    probe.range = 0.84
    probe.street = false
    this.trace(probe)
    if (
      hit.id !== wall ||
      hit.distance < 0.2 ||
      hit.normal.x * normal.x + hit.normal.z * normal.z < 0.9
    )
      return
    // A projecting slab turns the climb back into the street below it.
    // Limit the return to the live opening; don't vent through a second wall.
    set(probe.direction, 0, 1, 0)
    probe.range = speed + 0.6
    this.trace(probe)
    const rise = Math.min(speed, Math.max(0, hit.distance - 0.6))
    const out = 0.16 * speed + 0.46 * (speed - rise)
    set(probe.direction, normal.x, 0, normal.z)
    probe.range = out + 0.4
    this.trace(probe)
    const kick = Math.min(out, Math.max(0, hit.distance - 0.4))
    const width = Math.min(4.8, Math.cbrt(195 * powder))
    const density = saturate((86 * powder) / (width * width)) * (1 - 0.82 * this.damp(foot))
    set(this.velocity, normal.x * kick, rise, normal.z * kick)
    this.particles.spawn(
      this.world.time, ParticleKind.Dust, foot, this.velocity, 1, wash.seed, width,
      1.16 + 0.085 * speed, 0.42, 0.13, density, 0xf1e8da,
    )
  }

  private turn(front: Front, dx: number, dz: number): void {
    const { hit } = this
    const { origin: p, direction: d } = front
    const width = Math.hypot(hit.normal.x, hit.normal.z)
    if (!hit.distance || width < 0.35) {
      front.speed = 0
      return
    }
    const x = hit.normal.z / width,
      z = -hit.normal.x / width
    const along = dx * x + dz * z
    const obstacle = hit.kind === 'car' || hit.kind === 'prop' || hit.kind === 'tank'
    const offset = (p.x - hit.center.x) * x + (p.z - hit.center.z) * z
    let side = Math.sign(obstacle && Math.abs(along) < 0.15 ? offset : along) || 1
    const range = obstacle ? 1.2 : 2.5
    const near = this.clear(front, x * side, z * side, range)
    const far =
      (!near || (!obstacle && Math.abs(along) < 0.35)) &&
      this.clear(front, -x * side, -z * side, range)
    if (!near && !far) {
      front.speed = 0
      return
    }
    if (!near) side = -side
    front.turns++
    set(front.incident, dx, 0, dz)
    front.clearAt = front.travel + range
    set(d, x * side, 0, z * side)
    // The wall removes normal momentum. A glancing stream already
    // parallel to the facade loses little beyond its usual bed drag.
    const retain = obstacle ? 0.79 : 0.66
    front.speed *=
      front.wave === 'crush' || front.wave === 'channel'
        ? Math.sqrt(retain * retain + (1 - retain * retain) * along * along)
        : retain + 0.16 * Math.abs(along)
    if (!near || !far || front.speed < 7) return
    // Broadside stagnation redirects both ways only if both paths clear.
    // Momentum along the wall biases the division of the finite load.
    const share = 0.5 * (1 - Math.abs(along))
    const branch = this.take(front.speed ** 2 * front.load * share, front)
    if (!branch) return
    this.launch(
      branch,
      front.wave,
      p,
      -d.x,
      -d.z,
      front.speed,
      front.scale,
      hash32(front.seed),
      0,
      front.street,
    )
    branch.turns = front.turns
    branch.lag = front.lag
    branch.foldAt = front.foldAt
    branch.travel = front.travel
    branch.fall = front.fall
    branch.clearAt = front.clearAt
    branch.curl = dz * d.x - dx * d.z
    set(branch.incident, dx, 0, dz)
    branch.load = front.load * share
    branch.powder = front.powder * share
    front.load -= branch.load
    front.powder -= branch.powder
  }

  // Replace the skin (or a fold caught during its slip delay). Entrained
  // droplets carry part of the incoming slip relative to the moving face.
  // The short mist foot stays in the depth-sorted, lit volume pass.
  private skim(
    x: number,
    z: number,
    vx: number,
    vz: number,
    fall: number,
    size: number,
    load: number,
    seed: number,
    grit: boolean,
  ): void {
    const water = this.wet
    const dx = vx - water.vx
    const dz = vz - water.vz
    const speed = Math.sqrt(dx * dx + dz * dz)
    const shear = saturate((speed + Math.max(0, fall + water.rise)) / 22)
    const weight = saturate(load * (0.28 + 0.72 * shear)) * saturate(water.depth / 0.16)
    if (!weight) return
    const at = set(this.point, x, water.level + 0.12, z)
    const slip = 0.53 / (1 + speed * 0.041)
    const v = set(
      this.velocity,
      water.vx + dx * slip,
      0.45 + 1.45 * shear + Math.min(1.3, Math.max(0, water.rise)),
      water.vz + dz * slip,
    )
    const width = Math.min(4.4, size * (0.48 + 0.24 * weight))
    this.particles.spawn(
      this.world.time,
      ParticleKind.Steam,
      at,
      v,
      1,
      seed,
      width,
      0.43 + 0.39 * weight,
      0.85,
      0.25,
      0.54 * weight,
      0xcde0e3,
    )
    if (!grit || weight < 0.38) return
    v.y += 1.8 * weight
    this.particles.spawn(
      this.world.time,
      ParticleKind.Spray,
      at,
      v,
      3 + (seed & 3),
      hash32(seed + 1),
      0.12 + 0.05 * weight,
      0.74,
      2.4 * weight,
      0.46,
      0.75 * weight,
      0xe3f4fb,
    )
  }

  // Outside the dynamic patch sample() returns false even over a calm
  // basin. Require an actual height intersection and no intervening deck.
  private flooded(x: number, z: number, y: number): boolean {
    const { hydraulics, terrain, structures } = this.world
    const wet = this.wet
    if (!hydraulics?.active || !hydraulics.sample(x, z, wet)) {
      wet.level = terrain.water(x, z)
      if (y > wet.level + 1.42) return false
      wet.depth = wet.level - terrain.height(x, z)
      wet.vx = wet.vz = wet.rise = 0
    }
    return y <= wet.level + 1.42 && wet.depth > 0 && structures.supportHeight(x, z, y) < wet.level
  }

  // The ray runs above the road. A shallow bore can pass underneath it
  // and be narrower than one sweep. Probe the cleared chord, including
  // the previous foot in case the water caught up between samples.
  private intercepted(front: Front, distance: number): boolean {
    const { tick } = this.world
    const { origin: p, direction: d, speed, load, scale, seed } = front
    const steps = Math.ceil(distance / 1.5)
    for (let i = 0; i <= steps; i++) {
      const run = i ? (distance * i) / steps : 0
      const x = p.x + d.x * run
      const z = p.z + d.z * run
      const t = run / speed
      const y = p.y - (front.fall + 0.5 * GRAVITY * t) * t
      if (!this.flooded(x, z, y)) continue
      const cell = cellAt(x, z)
      if (tick >= this.recent[cell] && !this.feeding[cell]) {
        this.recent[cell] = tick + TURNOVER
        const strength = Math.min(1, Math.sqrt(load * 4))
        this.skim(
          x,
          z,
          d.x * speed,
          d.z * speed,
          front.fall + GRAVITY * t,
          3.6 + 1.28 * scale,
          strength,
          seed,
          true,
        )
      }
      return true
    }
    return false
  }

  // Only powder picked up from exposed ground clumps. Neither a raised
  // slab nor a cloud in free flight draws moisture from the street below.
  private damp(at: V3): number {
    const { hydraulics, terrain, structures } = this.world
    if (!hydraulics?.active) return 0
    const film = hydraulics.film(at.x, at.z)
    if (!film) return 0
    const floor = terrain.height(at.x, at.z)
    if (at.y > floor + 1.42 || structures.supportHeight(at.x, at.z, at.y) > floor) return 0
    return film
  }

  private sweep(front: Front): void {
    const { tick, terrain, structures } = this.world
    const { origin: p, direction: d, wave, scale: k } = front
    const plant = wave === 'plant'
    const heavy = wave === 'crush' || wave === 'channel'
    const hit = this.hit
    const dt = (tick - front.last) * STEP
    const incoming = front.speed
    front.range = incoming * dt
    front.last = tick
    const noise = (front.seed = hash32(front.seed + 1))
    const dx = d.x
    const dz = d.z
    if (front.outlet && (front.fall || !front.street)) {
      // A road beneath an elevated opening does not level its jet.
      // Trace the same gravitational drop used for material transport.
      const slope = -(front.fall + 0.5 * GRAVITY * dt) / incoming
      const length = Math.sqrt(1 + slope * slope)
      const probe = this.probe
      set(probe.origin, p.x, p.y, p.z)
      set(probe.direction, dx / length, slope / length, dz / length)
      probe.street = front.street
      probe.range = front.range * length
      this.trace(probe)
      hit.distance /= length
    } else this.trace(front)
    if (hit.distance === 0 && !front.travel && !front.outlet && hit.kind === 'structure') {
      // A compressed lip can envelop the initial sample. Probe above it,
      // or under a raised slab, without starting below the moving bed.
      p.y += p.y > terrain.height(p.x, p.z) + 3 ? -1.55 : 1.3
      this.trace(front)
    }
    const struckWater = hit.id !== -1 && hit.kind === 'water'
    const blocked = hit.id !== -1 && !struckWater
    const distance = blocked
      ? Math.max(0, hit.distance - 0.48)
      : struckWater
        ? hit.distance
        : front.range
    const wet = this.intercepted(front, distance) || struckWater
    const startY = p.y
    madd(p, d, distance, p)
    front.travel += distance
    const floor = terrain.height(p.x, p.z)
    // A standing bridge shields the wet surface. Beyond a broken span
    // the head can fall to the water and shed its load as a skim.
    const water = waterLevel(this.world, p.x, p.z)
    const deck =
      p.y > floor + 3 || water > floor ? structures.supportHeight(p.x, p.z, p.y) : -Infinity
    // A fast front can cross several metres in one sample. After passing
    // a lip the drop depends on flight time, not horizontal distance.
    const bed = Math.max(floor + 1.12, deck + 0.65, water > deck ? water + 1.12 : -Infinity)
    const flight = blocked && front.outlet ? distance / incoming : dt
    p.y = Math.max(bed, p.y - (front.fall + 0.5 * GRAVITY * flight) * flight)
    front.fall = p.y > bed ? front.fall + GRAVITY * flight : 0
    const material = terrain.surface(p.x, p.z)
    const street = material === 'road'
    const curb = street !== front.street
    front.street = street
    const rough = material === 'rubble' || material === 'earth' || material === 'sand'
    const grounded = p.y <= bed + 0.3
    let mixed = 0
    if (heavy && !grounded && !wet && distance > 0) {
      // In free air the jet entrains still air on every side. Grow the
      // mixed radius along the actual chord (load is in units of 8 m³).
      // Momentum, including the upward component of a tilted discharge,
      // is shared by the enlarged parcel, not dragged by the road below.
      const drop = startY - p.y
      const radius = Math.cbrt((6 / Math.PI) * front.load)
      const next = radius + 0.08 * Math.sqrt(distance * distance + drop * drop)
      const load = (Math.PI / 6) * next * next * next
      const retain = front.load / load
      mixed = load - front.load
      front.load = load
      front.speed *= retain
      front.fall *= retain
    } else {
      const drag = heavy ? (street ? 0.011 : rough ? 0.036 : 0.024) : plant ? 0.057 : 0.073
      front.speed /= 1 + distance * (wet ? 0.085 : drag)
      if (wet) front.powder /= 1 + distance * 0.65
    }
    const pressure = saturate((front.speed * Math.min(1, Math.sqrt(front.load * 4))) / 32)
    // Publish the incident motion, not the tangent after a collision or
    // the visibility of its powder. Never deposit at a stationary contact.
    if (distance > 0 && grounded) {
      const radius = blocked ? 2 + 0.5 * distance : 2.8 + 3.7 * pressure + 0.5 * k
      const at = blocked ? madd(p, d, -0.5 * distance, this.point) : p
      this.world.draft?.gust(at, d, pressure, Math.min(10, radius))
    }
    // A pressure signal can race ahead of its suspended bed load. Integrate
    // the extra transit time along the cleared path, including turns. The
    // dense toe travels at 1 / (1 / air speed + 1 / entrainment speed).
    const bank = heavy && grounded && p.y <= floor + 1.42 && deck <= floor
    const slipTime = bank && !wet ? distance / (10 + 8 * pressure) : 0
    front.lag += slipTime
    if (blocked) {
      if (grounded && !wet && front.travel >= 1) this.arrest(front, pressure)
      this.turn(front, dx, dz)
    } else if (front.clearAt && front.travel >= front.clearAt) {
      // Keep running tangent until the incident direction actually clears
      // the corner. A long blank wall must not exhaust a fixed turn count.
      const incident = front.incident
      const x = incident.x + d.x * 0.38
      const z = incident.z + d.z * 0.38
      const inv = 1 / Math.sqrt(x * x + z * z)
      if (this.clear(front, x * inv, z * inv, SPACING)) {
        set(d, x * inv, 0, z * inv)
        front.clearAt = 0
      } else front.clearAt = front.travel + SPACING / 2
    } else if (street && heavy && !front.clearAt) {
      // Steer only where one flank runs out of road. Carry momentum
      // straight through an open junction or across broken asphalt.
      const x = p.x + d.x * 7
      const z = p.z + d.z * 7
      const left = terrain.surface(x - d.z * 5, z + d.x * 5) === 'road'
      const right = terrain.surface(x + d.z * 5, z - d.x * 5) === 'road'
      if (left !== right) {
        const side = left ? 0.42 : -0.42
        const inv = 1 / Math.sqrt(1 + side * side)
        set(d, (d.x - side * d.z) * inv, 0, (d.z + side * d.x) * inv)
      }
    }
    // A turn leaves signed circulation in the sheet. Carry it around
    // the corner instead of picking a new sideways kick every sample.
    const shear = dx * d.z - dz * d.x
    front.curl = Math.max(-1, Math.min(1, shear + front.curl / (1 + distance * 0.09)))
    const outgoing = front.speed
    const travel = front.travel
    const runout = heavy && street && (wave === 'channel' || travel > 14)
    const reach = runout ? 56 + 15 * k : heavy ? 58 : plant ? 23 : 15
    if (front.speed < (heavy ? 7 : 8) || travel > reach) front.speed = 0
    if (
      wave === 'crush' &&
      grounded &&
      !wet &&
      !front.clearAt &&
      street &&
      !blocked &&
      travel >= front.forkAt &&
      front.speed > 14 &&
      k >= 1
    )
      this.channel(front)

    // Turn and split before cosmetics. Sampling approximately one vehicle
    // length per sweep keeps a continuous path without retracing slow tails.
    if (front.speed) {
      const stride = Math.round((front.clearAt ? 3.3 : 5.1) / (front.speed * STEP))
      front.next = tick + Math.max(MIN_STRIDE, Math.min(17, stride))
    }
    if (distance <= 0 || travel < 1 || wet) return
    // Keep the skin on the cleared chord. A falling sheet can reach
    // grade just at its far end; don't place the foot back in midair.
    const back = bank && startY > floor + 1.42 ? 0 : bank && blocked ? 0.35 : 0.81
    const offset = back * distance
    const root = set(this.point, p.x - dx * offset, p.y + (startY - p.y) * back, p.z - dz * offset)
    // Several sectors can still share a lip after the pressure heads
    // have crossed into different cells. Merge at the actual bearing.
    const cell = bank ? cellAt(root.x, root.z) : cellAt(p.x, p.z)
    const feeding = this.feeding[cell]
    if (grounded && feeding) {
      if (Math.abs(feeding.at.y - p.y) < 1.8 && front.powder > 0) {
        const added = bank
          ? (front.powder * distance) / (12 + distance)
          : Math.min(front.powder, 0.04 * pressure)
        front.powder -= added
        feeding.powder += added
        if (bank && feeding.bank) {
          // Co-flow thickens an existing crest. Opposed streams pay
          // for lift out of their lost horizontal kinetic energy.
          const v = feeding.velocity
          const share = added / feeding.powder
          const slip = Math.min(6, distance * 0.71, 7 * pressure)
          const x = dx * slip - v.x,
            z = dz * slip - v.z
          v.x += share * x
          v.z += share * z
          v.y = Math.sqrt((1 - share) * (v.y * v.y + share * (x * x + z * z)))
          // Combine volumes: a trace of fines cannot inflate a stalled
          // wisp into a full-width roll merely by doubling its mass.
          feeding.size = Math.min(10, Math.cbrt(feeding.size ** 3 + 370 * added))
        }
        feeding.density = Math.min(2, feeding.density + 6 * added)
      }
      return
    }
    if (grounded && tick < this.recent[cell]) return

    const first = travel === distance
    const spread = (noise >>> 24) / 256
    const relief = blocked || curb || Math.abs(startY - p.y) > 0.55
    const rootFloor = grounded ? terrain.height(root.x, root.z) : -Infinity
    if (grounded && this.flooded(root.x, root.z, root.y)) return
    const damp = grounded ? this.damp(root) : 0
    // The surface layer is a finite store per actual five-metre patch,
    // independent of the wrapping short-lived fold cache. An airborne jet
    // may shed its own suspended load, never harvest the road below it.
    let pickup = 0
    let surface = material
    if (grounded && root.y <= rootFloor + 1.42 && deck <= floor) {
      const key = Math.floor(root.x / SPACING) + 65536 * Math.floor(root.z / SPACING)
      const used = this.picked.get(key) ?? 0
      surface = terrain.surface(root.x, root.z)
      const supply = surface === 'road' ? 0.9 : surface === 'concrete' ? 1.4 : 2.5
      const shear = pressure * pressure * (1 - damp)
      pickup = Math.min(Math.max(0, supply - used), 0.23 * shear * distance)
      if (pickup) {
        this.picked.set(key, used + pickup)
        front.powder += pickup
      }
    }
    // Sort the newly lifted grains from the suspended mineral flour.
    // A jet over a beach isn't a sand jet until it scours the beach.
    const fraction = pickup ? pickup / front.powder : 0
    const sand = surface === 'sand'
    const soil = surface === 'earth'
    const asphalt = surface === 'road'
    const coarse = fraction * (sand ? 1 : soil ? 0.72 : surface === 'rubble' ? 0.51 : 0.19)
    let tint = 0xfffbf3
    if (fraction >= 0.18) {
      if (asphalt) tint = 0xc2c4c7
      else if (soil) tint = 0xdfb38c
      else if (sand) tint = 0xffdfae
      else tint = surface === 'rubble' ? 0xe0caba : 0xece6db
    }
    // The skin can strip a little powder between crests. Keep the rest
    // moving until there is room for a new overturning lobe, or a collision
    // spends the remaining run. No extra parcels for a longer transit.
    const onBed = bank && root.y <= rootFloor + 1.42
    const fold = onBed && (travel >= front.foldAt || blocked || !front.speed)
    const shed = !front.speed
      ? front.powder
      : mixed
        ? front.powder * (mixed / front.load)
        : (front.powder * distance) / ((bank && !fold ? 48 : 12) + distance)
    front.powder -= shed
    if (!shed) return
    if (grounded) this.recent[cell] = tick + (heavy ? 32 : 19)
    if (pickup && offset && (first || relief) && pressure > 0.38) {
      const life = 0.19 + 0.16 * spread
      const kick = Math.min(24 * pressure, (0.79 * offset) / life)
      set(this.velocity, dx * kick, 1.1 + 2.9 * pressure, dz * kick)
      this.particles.spawn(
        this.world.time,
        ParticleKind.Debris,
        root,
        this.velocity,
        3 + (noise & 3),
        hash32(noise + 1),
        0.12 + 0.066 * k,
        life,
        0.21 * kick,
        0.22,
        1,
        asphalt ? 0x797570 : sand ? 0xddbd88 : soil ? 0x906e54 : 0xb69d83,
      )
    }

    // The bed load has both a fast, shallow skin and a slower overturning
    // mass. Use the incoming chord for the skin, even at a corner.
    const rim = saturate((travel - 3) / 15)
    // Only a sheet running on grade can build the broad street bank.
    // Gas crossing a gap upstairs stays a thin, fast jet. Scale optical
    // depth by the mass shed per projected area, not by source count.
    const fill = bank ? shed / (0.15 + shed) : 0
    // The airborne wake occupies only the air entrained on this chord.
    // At grade, skin thickness builds with swept bed and downstream fetch.
    const width = mixed
      ? Math.cbrt((48 / Math.PI) * mixed)
      : bank
        ? (1.8 + 0.16 * distance + 0.82 * rim + 1.32 * fill + 0.42 * pressure) *
          (0.91 + 0.17 * spread)
        : (heavy ? 2.4 + 0.86 * k : 2.7 + 1.24 * k) * (0.8 + 0.34 * spread)
    const density = bank ? saturate((76 * shed) / (width * width)) : saturate(shed * 16)
    const drive = mixed
      ? Math.min(0.62 * outgoing, 1.8 * offset)
      : bank
        ? Math.min(0.63 * incoming, offset * 2)
        : Math.min((plant ? 24 : 19) * pressure, distance * 1.35)
    const lift = grounded
      ? (0.32 + 0.8 * spread) * (1 - 0.52 * coarse)
      : mixed
        ? ((p.y - startY) * drive) / distance
        : -front.fall * 0.62
    if (onBed) root.y = rootFloor + 0.58
    set(this.velocity, dx * drive, lift * (1 - 0.65 * damp), dz * drive)
    this.particles.spawn(
      this.world.time,
      ParticleKind.Dust,
      root,
      this.velocity,
      1,
      noise,
      width,
      (bank ? 0.38 + 0.29 * pressure : 0.56 + 0.41 * pressure) * (1 - 0.32 * coarse),
      bank ? 0.72 : 1.2,
      bank ? 0.24 : 0.41,
      (bank ? 0.34 + 0.64 * pressure : 0.58 + 0.98 * pressure) * (1 - 0.82 * damp) * density,
      tint,
    )
    if (!grounded || (bank && !fold) || this.count === this.rolls.length) return

    // Delay is the slip between the front and the bed load; a pile-up
    // overturns sooner than a sheet running free on smooth pavement.
    // Deceleration supplies the overturning velocity. Do not count
    // expiry at maximum range or a branch's diverted flow as a stall.
    const brake = Math.sqrt(Math.max(0, incoming * incoming - outgoing * outgoing))
    // Use transit to this root, not the end of the pressure trace. Coarse
    // grains drop out en route. A trace of suspended fines can't inflate
    // a full-width bank just because the air pulse reached a long avenue.
    const lag = front.lag - back * slipTime
    const powder = bank ? shed / (1 + lag * lag * (0.38 + coarse)) : shed
    if (bank && powder < 0.055) return
    const slip = bank
      ? lag + 0.06 + 0.28 / (1 + 0.11 * brake)
      : 0.09 + (relief ? 0.08 : 0.21) * rim + 0.06 * pressure
    const roll = this.rolls[this.count++]
    this.feeding[cell] = roll
    roll.bank = bank
    roll.cell = cell
    roll.due = tick + Math.round(slip / STEP)
    roll.seed = hash32(noise)
    roll.tint = 0xfffbf2
    if (fraction >= 0.38)
      roll.tint = sand ? 0xffe9c8 : soil ? 0xf1cba7 : asphalt ? 0xe1e2e5 : 0xfbf0e1
    roll.powder = powder
    // A heavy, braked tongue rolls up into a persistent lobe. Weak
    // shoulders and wet or coarse grains settle in the intervening gaps.
    const tumble = saturate(brake / 23) * pressure * (1 - coarse * 0.64)
    const suspend = (1 - 0.36 * coarse) * (1 - 0.42 * damp)
    set(roll.at, root.x, bank ? root.y : p.y, root.z)
    if (bank) {
      // Volume grows with the surviving charge; extinction follows its
      // projected column. Leave a longer gap behind a broad, loaded head.
      const size = Math.min(10, Math.cbrt(370 * powder))
      front.foldAt = travel + 0.97 * size
      roll.size = size
      roll.life = (2.6 + 0.27 * size + 0.34 * tumble) * suspend
      // The low skin runs ahead. The denser crest stalls, climbs and
      // leans into the turn; the shader then advects and settles it.
      // Most bed friction heats or accelerates grit horizontally. A wall
      // can do appreciably more vertical work, while the surviving stream
      // draws the slower crest along its cleared tangent.
      const turn = blocked ? 0.36 : rough ? 0.28 : 0.21
      const rise = (0.42 + turn * brake * (0.32 + 0.68 * fill)) * (1 - 0.48 * coarse)
      const drift = Math.min(offset * 0.94, (4 + 4 * fill) * pressure)
      const lean = front.curl * Math.min(3.1, 0.4 * rise)
      const carry = blocked ? 0.14 * outgoing : 0
      roll.density =
        saturate((82 * powder) / (size * size)) * (0.81 + 0.7 * pressure + 0.31 * tumble)
      set(
        roll.velocity,
        dx * drift - dz * lean + d.x * carry,
        rise,
        dz * drift + dx * lean + d.z * carry,
      )
    } else {
      roll.size = width * (heavy ? 0.85 : 0.6 + 0.25 * tumble)
      roll.life =
        (heavy ? 1.73 + 0.62 * rim : (plant ? 1.72 : 1.08) + 0.46 * spread + 1.13 * tumble) *
        suspend
      roll.density =
        density * (heavy ? 0.62 + 0.69 * pressure + 0.19 * rim : 0.38 + 0.46 * pressure)
      const dragOut = Math.min(distance * 0.71, (heavy ? 7 : 5) * pressure)
      const eddy = front.curl * (0.61 + 0.64 * dragOut)
      const rise =
        ((relief ? 2.6 : 0.8) + (heavy ? 2.2 : 1.1) * pressure + 3.4 * tumble) *
        (1 - 0.48 * coarse)
      set(roll.velocity, dx * dragOut - dz * eddy, rise, dz * dragOut + dx * eddy)
    }
  }

  step(entrain?: (at: V3, velocity: V3) => void): void {
    for (let i = this.washing - 1; i >= 0; i--) {
      const wash = this.washes[i]
      if (this.world.tick < wash.due) continue
      this.washes[i] = this.washes[--this.washing]
      this.washes[this.washing] = wash
      this.release(wash)
    }
    for (let i = this.count - 1; i >= 0; i--) {
      const roll = this.rolls[i]
      if (this.world.tick < roll.due) continue
      this.feeding[roll.cell] = undefined
      this.rolls[i] = this.rolls[--this.count]
      this.rolls[this.count] = roll
      const { at, velocity } = roll
      if (roll.bank) {
        // A crater or fresh pile may have removed the bearing while
        // the slower solids were still on the way.
        const y = this.world.terrain.height(at.x, at.z) + 0.58
        if (Math.abs(y - at.y) > 1.1) continue
        at.y = y
      }
      if (this.flooded(at.x, at.z, at.y)) {
        this.skim(at.x, at.z, velocity.x, velocity.z, 0, roll.size, roll.density, roll.seed, false)
        continue
      }
      const damp = this.damp(at)
      entrain?.(at, velocity)
      velocity.y *= 1 - 0.65 * damp
      this.particles.spawn(
        this.world.time,
        ParticleKind.Dust,
        roll.at,
        roll.velocity,
        1,
        roll.seed,
        roll.size,
        roll.life,
        roll.bank ? 0.68 : 1.16,
        roll.bank ? 0.26 : 0.52,
        roll.density * (1 - 0.82 * damp),
        roll.tint,
      )
    }
    if (!this.running) return
    this.running = false
    for (let i = 0; i < this.fronts.length; i++) {
      const front = this.fronts[i]
      if (front.speed && this.world.tick >= front.next) this.sweep(front)
      if (front.speed) this.running = true
    }
  }
}
