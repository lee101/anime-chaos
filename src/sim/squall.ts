import { damageWeight } from '../core/damage'
import { clamp, hash32, lerp, rng, saturate, set, smoothstep, v3, type V3 } from '../core/math'
import { ParticleKind, type ParticleQueue } from '../core/scene'
import { sampleSpout, type Condensation } from '../core/squall'
import {
  BAY, RayHit, STEP, STOREY, TERRAIN_ID, waterLevel, wetSample,
  type DamageEvent, type DamageReceiver, type World,
} from '../core/world'

// A gravity well can spin up the inflow before the squall line arrives. Count
// work ACCEPTED by the water solver, never time on the trigger or VFX hits.
const NUCLEATION = 11500 // kJ
const RING = 23
const FETCH_HEIGHT = 0.46
// A four-square-metre patch at 3.35 kPa, 10% traction over two ticks,
// can kick about 12 kg of loose grit into a 3.7 m/s hop.
const SCOUR = 0.012 // tonnes
const GOLDEN = 2.399963229728653
const RIM = new Float64Array(16)
for (let i = 0; i < 8; i++) {
  const a = i * (Math.PI / 4)
  RIM[2 * i] = RING * Math.cos(a)
  RIM[2 * i + 1] = RING * Math.sin(a)
}

export class Squall implements DamageReceiver {
  private readonly random: () => number
  private readonly field: Condensation = {
    x: 0, z: 0, y: 0, radius: RING, speed: 0, wet: 0, descent: 0, phase: 0,
    shearX: 0, shearZ: 0, vx: 0, vz: 0,
    age: 0, heatX: 0, heatY: 0, heatZ: 0, flash: 0, shock: 0, depletion: 0,
  }
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly wall = new RayHit()
  private readonly water = wetSample()
  private readonly pressure = {
    kind: 'kinetic' as const, source: TERRAIN_ID, from: this.wall.point, radius: 0.52,
    amount: 0, playerLimit: 0, groundCoupling: 0,
  }
  private fetchX = 0
  private fetchZ = 0
  private fetchHead = 0
  private brakeX = 0
  private brakeZ = 0
  private packet = 0
  private frontage = 0
  private readonly velocity = v3()
  private readonly point = v3()
  private readonly seed = v3()
  private charge = 0
  private next = 0
  private birth = 0
  private lifetime = 0
  private cooling = 0
  private energy = 0
  private base = 0
  private inflow = 0
  private intensity = 0
  private heading = 0
  private kickX = 0
  private kickZ = 0
  private cloudX = 0
  private cloudZ = 0
  private broken = false
  private lifted = false

  constructor(
    private readonly world: World,
    private readonly wind: Readonly<V3>,
    private readonly particles: ParticleQueue,
  ) {
    this.random = rng(world.options.seed, 0x77696e64)
  }

  get column(): Readonly<Condensation> | undefined {
    return this.field.speed > 0 ? this.field : undefined
  }

  private openWater(x: number, z: number, water = waterLevel(this.world, x, z)): boolean {
    return water !== -Infinity && water > this.world.terrain.height(x, z) + 0.42 &&
      this.world.structures.supportHeight(x, z, 130) < water + 1
  }

  // Resolve the available inflow on the revolving rim: a narrow lock, a
  // bridge and a broad bay have very different supplies of warm spray.
  private ocean(x: number, z: number, needed = 0): number {
    let n = 8, dx = 0, dz = 0
    for (let i = 0; i < RIM.length; i += 2) {
      if (this.openWater(x + RIM[i], z + RIM[i + 1])) continue
      if (--n < needed) return 0
      dx += RIM[i]
      dz += RIM[i + 1]
    }
    // Only the live survey (not an offshore candidate) loads the foot.
    // Over rough ground brake the local tangential + converging stream.
    // Opposite shores cancel; one-sided landfall turns the foot under the
    // freely advecting cloud, with the same response time as a wind shift.
    if (!needed) {
      const drag = 0.055 / (8 * RING)
      this.brakeX = drag * (dz + 0.53 * dx)
      this.brakeZ = drag * (0.53 * dz - dx)
    }
    return n / 8
  }

  // Find a patch of sea upstream of the inhabited coast. Use the fighter's
  // position and course, not the eye: looking around must not move a storm.
  private offshore(): void {
    const { player, terrain } = this.world
    const p = player.position
    let best = -Infinity
    let supply = 0
    const turn = (this.random() - 0.5) * 0.27
    for (let i = 0; i < 55; i++) {
      const a = player.yaw + turn + ((i % 11) - 5) * 0.265
      const range = 104 + 36 * Math.floor(i / 11)
      const x = p.x + Math.sin(a) * range
      const z = p.z - Math.cos(a) * range
      if (Math.max(Math.abs(x), Math.abs(z)) > 354) continue
      // Bound the score before querying a water column, then before probing
      // its eight neighbours. Preserve the winner and original tie order.
      const alignment = Math.cos(a - player.yaw)
      if (2.3 + 0.55 * 3 + alignment - 0.003 * range <= best) continue
      const level = waterLevel(this.world, x, z)
      if (!this.openWater(x, z, level)) continue
      let land = 0
      for (let t = 7; t <= 17; t += 5) {
        if (terrain.height(x + t * this.wind.x, z + t * this.wind.z) >= -0.1) land++
      }
      let needed = 3
      while (needed <= 8 && 2.3 * (needed / 8) + 0.55 * land + alignment - 0.003 * range <= best)
        needed++
      if (needed > 8) continue
      const water = this.ocean(x, z, needed)
      if (!water) continue
      best = 2.3 * water + 0.55 * land + alignment - 0.003 * range
      supply = water
      set(this.seed, x, level, z)
    }
    if (supply) this.spawn(false, supply)
  }

  private spawn(forced: boolean, supply: number): void {
    const s = this.field
    s.x = this.cloudX = this.seed.x
    s.z = this.cloudZ = this.seed.z
    s.y = this.seed.y
    s.wet = this.inflow = supply
    this.fetchX = this.fetchZ = this.fetchHead = this.packet = this.frontage = 0
    this.brakeX = this.brakeZ = 0
    s.shearX = s.shearZ = s.descent = s.phase = 0
    s.age = s.heatX = s.heatY = s.heatZ = s.flash = s.shock = s.depletion = 0
    s.radius = this.base = RING + 6 * this.random()
    s.speed = forced ? 12 : 4
    this.heading = this.random() * 6.28
    this.intensity = 74 + 10 * this.random()
    s.vx = this.wind.x * 0.67
    s.vz = this.wind.z * 0.67
    this.lifetime = 20 + 8 * this.random()
    this.birth = this.world.tick
    this.cooling = this.energy = this.kickX = this.kickZ = this.charge = 0
    this.broken = false
    this.lifted = forced
  }

  drawIn(at: Readonly<V3>, work: number): void {
    if (work <= 0 || this.broken || this.world.tick < this.next) return
    const s = this.field
    if (s.speed > 0) {
      // Drag the foot toward a second real low-pressure patch. The upper
      // cloud continues along its original track and the connection leans.
      const dx = at.x - s.x, dz = at.z - s.z
      const pull = Math.min(1, work / 1800) * (1 - smoothstep(22, 92, Math.hypot(dx, dz)))
      this.kickX += pull * dx * 0.009
      this.kickZ += pull * dz * 0.009
      this.cooling = Math.max(0, this.cooling - 0.011 * pull)
      this.energy = Math.min(1, this.energy + 0.009 * pull)
      return
    }
    const p = this.seed
    const dx = at.x - p.x, dz = at.z - p.z
    this.charge *= 1 - smoothstep(9, 35, Math.hypot(dx, dz))
    this.charge += work
    p.x += dx * (work / this.charge)
    p.z += dz * (work / this.charge)
    if (this.charge < NUCLEATION) return
    p.y = waterLevel(this.world, p.x, p.z)
    if (!this.openWater(p.x, p.z, p.y)) return
    const supply = this.ocean(p.x, p.z, 2)
    if (supply) this.spawn(true, supply)
  }

  // Distance to the tilted axis along the *finite* mouth trace. A wall or
  // another body cuts the jet short even if the reticle is on the column.
  heat(from: Readonly<V3>, end: Readonly<V3>, dose: number): void {
    const s = this.field
    if (!s.speed || this.broken) return
    const x = from.x - s.x - (from.y - s.y) * s.shearX
    const z = from.z - s.z - (from.y - s.y) * s.shearZ
    const dy = end.y - from.y
    const dx = end.x - from.x - dy * s.shearX
    const dz = end.z - from.z - dy * s.shearZ
    // Clip to the cloud deck and sea *before* minimizing radius. A steep
    // trace can run through the rim but miss the axis until above the cloud.
    if (Math.max(from.y, end.y) < s.y || Math.min(from.y, end.y) > s.y + 255) return
    let t = saturate(-(x * dx + z * dz) / Math.max(1e-6, dx * dx + dz * dz))
    if (dy !== 0) {
      const a = (s.y - from.y) / dy, b = (s.y + 255 - from.y) / dy
      t = clamp(t, Math.min(a, b), Math.max(a, b))
    }
    const d = Math.hypot(x + t * dx, z + t * dz)
    if (d >= 1.6 * s.radius) return
    const loss = dose * (1 - smoothstep(0.45, 1.6, d / s.radius))
    this.cooling += loss * STEP
    const light = saturate(loss * 2.1)
    if (light >= s.flash) {
      s.heatX = lerp(from.x, end.x, t)
      s.heatY = lerp(from.y, end.y, t)
      s.heatZ = lerp(from.z, end.z, t)
      s.flash = light
    }
    if (this.world.tick % 5 || loss < 0.12) return
    const p = set(this.point, lerp(from.x, end.x, t), lerp(from.y, end.y, t), lerp(from.z, end.z, t))
    // Launch only the expansion velocity: the advector already integrates
    // the air's tangential speed over the parcel's lifetime.
    set(this.velocity, 0, 4.5 + 3 * light, 0)
    this.particles.spawn(this.world.time, ParticleKind.Steam, p, this.velocity, 5,
      hash32(this.world.tick), 3.2, 1.2, 5.5, 3.2, 0.82 * loss, 0xc9d5e1)
  }

  applyDamage(e: DamageEvent): void {
    const s = this.field
    if (!s.speed || this.broken || (e.kind !== 'roar' && e.kind !== 'blast')) return
    const h = clamp(e.from.y - s.y, 2, 130)
    const p = set(this.point, s.x + h * s.shearX, s.y + h, s.z + h * s.shearZ)
    const weight = damageWeight(e, p, s.radius)
    if (!weight) return
    const roar = e.kind === 'roar'
    const strength = weight * (roar ? 1 : Math.min(0.19, e.impulse * 0.00052))
    if (strength < 0.01) return
    const dx = p.x - e.from.x, dz = p.z - e.from.z
    const d = Math.hypot(dx, dz)
    if (roar && d > s.radius) {
      // A roof or intact facade can protect the inflow from the voice.
      const ray = this.ray
      set(ray.origin, e.from.x, e.from.y, e.from.z)
      set(ray.direction, dx / d, 0, dz / d)
      ray.range = d - s.radius
      if (this.world.raycast(ray, this.wall, 'architecture')) return
    }
    const push = 27 * strength / Math.max(6, d)
    this.kickX += push * dx
    this.kickZ += push * dz
    this.cooling += strength * (roar ? 1.9 : 0.76)
    s.shock = Math.max(s.shock, saturate(strength))
    if (roar) this.world.effects.shake(p, strength * 0.81)
  }

  // Sample one incident gust per interval. Plans only nominate a windward
  // face: a ray must cross open air and strike that actual skin, not a
  // neighbouring windbreak, a post behind a missing panel or a former site.
  private windward(): void {
    const { field: s, world: w, ray, wall, velocity: v } = this
    const sites = w.structures.buildings
    const limit = Math.min(32, sites.length)
    for (let i = 0; i < limit; i++) {
      if (this.frontage === sites.length) this.frontage = 0
      const b = sites[this.frontage++]
      const dx = s.x - b.x, dz = s.z - b.z
      const halfX = b.baysX * BAY / 2, halfZ = b.baysZ * BAY / 2
      if (b.style === 'bridge' ||
          dx * dx + dz * dz > (3 * s.radius + Math.max(halfX, halfZ)) ** 2) continue
      // Overtopping flow moves up and down the exposed upper courses
      // over a turn of the storm, not to an unrelated floor every tick.
      const band = 0.75 + 0.24 * Math.sin(0.5 * s.phase + b.id * GOLDEN)
      const y = b.baseY + (Math.floor(band * b.floors) + 0.55) * STOREY
      const c = Math.cos(b.yaw), t = -Math.sin(b.yaw) // yaw is about -Y
      // Probe near the exposed corner. The incident flow, not the vector
      // to the eye, chooses which side takes the load.
      const ex = dx + (y - s.y) * s.shearX, ez = dz + (y - s.y) * s.shearZ
      let x = clamp(ex * c - ez * t, BAY / 2 - halfX, halfX - BAY / 2)
      let z = clamp(ex * t + ez * c, BAY / 2 - halfZ, halfZ - BAY / 2)
      const p = set(ray.origin, b.x + x * c + z * t, y, b.z + z * c - x * t)
      if (!sampleSpout(s, p, v)) continue
      const alongX = (v.x + s.vx) * c - (v.z + s.vz) * t
      const alongZ = (v.x + s.vx) * t + (v.z + s.vz) * c
      if (Math.abs(alongX) > Math.abs(alongZ)) x = alongX > 0 ? -halfX : halfX
      else z = alongZ > 0 ? -halfZ : halfZ
      set(p, b.x + x * c + z * t, y, b.z + z * c - x * t)
      if (!sampleSpout(s, p, v)) continue
      const vx = v.x + s.vx, vz = v.z + s.vz
      const speed = Math.sqrt(vx * vx + vz * vz)
      if (speed < 39) continue
      const d = set(ray.direction, vx / speed, 0, vz / speed)
      p.x -= 16 * d.x
      p.z -= 16 * d.z
      ray.range = 18
      if (w.structures.supportHeight(p.x, p.z, 300) > y ||
          !w.raycast(ray, wall, 'architecture') || wall.id !== b.id || wall.distance < 16) return
      const n = wall.normal
      const closing = -n.x * (vx - wall.velocity.x) - n.z * (vz - wall.velocity.z)
      if (closing < 39) return
      // Peak pressure differential in kPa. A closed pane yields at 3;
      // lesser gusts load the same fixings again on the next pass.
      this.pressure.amount = 0.5 * 0.001225 * 1.48 * closing * closing
      w.damage.enqueue(this.pressure)
      return
    }
  }

  // A short bed-load hop in the direction of the incident stream. Fine
  // aggregate is finite; never mine intact pavement, bridge a gap or
  // transfer through the first wall. Return any off-grid share to its bed.
  private scour(gain: number): number {
    const { world: w, ray, wall } = this
    const p = ray.origin, d = ray.direction
    d.x = -d.x
    d.z = -d.z
    ray.range = 1.8 + 2.8 * gain
    const run = w.raycast(ray, wall, 'architecture') ? wall.distance - 1.5 : ray.range
    if (run < 1.6) return 0
    const x = p.x + run * d.x, z = p.z + run * d.z
    const bed = p.y - FETCH_HEIGHT
    if (Math.abs(w.terrain.height(x, z) - bed) > 0.52 ||
        Math.abs(w.terrain.height((x + p.x) / 2, (z + p.z) / 2) - bed) > 0.52) return 0
    const load = -w.terrain.transferRubble(p.x, p.z, -SCOUR * gain)
    if (!load) return 0
    const moved = w.terrain.transferRubble(x, z, load)
    if (moved < load) w.terrain.transferRubble(p.x, p.z, load - moved)
    return moved / SCOUR
  }

  private skirt(): void {
    const { world: w, field: s, velocity: v, ray, wall } = this
    if (s.speed <= 23) return
    if (w.tick & 1) {
      if (w.tick % 6 === 3 && s.speed > 39 && !this.broken) this.windward()
      return
    }
    const seed = hash32(w.tick + w.options.seed)
    // Follow a feeder in column space until it rolls up inside the wall.
    // Wide arcs arrive low and slowly; successive launches then bunch up
    // and climb. Use the surface layer even as the eye rises over a quay.
    if (this.fetchX ** 2 + this.fetchZ ** 2 < (0.77 * s.radius) ** 2) {
      const azimuth = this.heading + this.packet++ * GOLDEN + s.phase
      const r = s.radius * (1.34 + (seed & 255) * 0.005)
      this.fetchX = r * Math.cos(azimuth)
      this.fetchZ = r * Math.sin(azimuth)
      this.fetchHead = 0
    }
    const x = s.x + this.fetchX, z = s.z + this.fetchZ
    const p = set(this.point, x, s.y, z)
    if (!sampleSpout(s, p, v)) return
    this.fetchX += 2 * STEP * v.x
    this.fetchZ += 2 * STEP * v.z
    const previous = this.fetchHead
    this.fetchHead = 0
    const ground = w.terrain.height(x, z)
    const sea = w.hydraulics?.sample(x, z, this.water)
    const water = sea ? this.water.level : waterLevel(w, x, z)
    const top = w.structures.supportHeight(x, z, 300)
    const roof = top > Math.max(water, ground)
    // A moving slab screens the shore but doesn't carry a settled film.
    if (roof && w.structures.bearingHeight(x, z, 300) < top) return
    const y = Math.max(water, ground, top)
    if (y > s.y + 0.5 && !sampleSpout(s, set(p, x, y, z), v)) return
    v.x += s.vx
    v.z += s.vz
    const speed = Math.sqrt(v.x * v.x + v.z * v.z)
    if (speed <= 22) return
    // Screen the incident velocity *before* computing relative pressure.
    // The feeder loads over several metres of open fetch but is cut off
    // immediately behind a wall. Don't carry that head into the next arc.
    set(ray.origin, x, y + FETCH_HEIGHT, z)
    set(ray.direction, -v.x / speed, 0, -v.z / speed)
    ray.range = 15
    const fetch = w.raycast(ray, wall, 'architecture') && wall.kind !== 'water'
      ? smoothstep(2, ray.range, wall.distance) : 1
    if (!fetch) return
    const wet = !roof && water > ground + 0.05
    const vx = wet && sea ? this.water.vx : 0, vz = wet && sea ? this.water.vz : 0
    const slip2 = (fetch * v.x - vx) ** 2 + (fetch * v.z - vz) ** 2
    this.fetchHead = Math.min(slip2, lerp(previous, slip2, 0.35))
    const gain = smoothstep(22 ** 2, 74 ** 2, this.fetchHead)
    if (gain < 0.05) return

    // Tear short, fine streamers from the shallows. Only a deep breaking
    // crest throws heavy fingers; a retreating bore already has downwash.
    const pickup = fetch * (0.17 + 0.16 * gain)
    v.x = lerp(vx, v.x, pickup)
    v.z = lerp(vz, v.z, pickup)
    p.y = y + 0.16
    if (wet) {
      const depth = smoothstep(0.05, 1.25, water - ground)
      const foam = sea ? smoothstep(0, 0.35, this.water.foam) : 0
      const crest = gain * depth * (0.52 + 0.48 * foam)
      v.y = Math.max(0.5, 1.6 + 14 * crest + (sea ? clamp(this.water.rise, -3, 5) : 0))
      this.particles.spawn(w.time, ParticleKind.Spray, p, v, Math.ceil(4 + 10 * crest),
        seed, 0.34 + 0.42 * depth, 0.64 + crest, 1.6 + 3.4 * crest, 0.46,
        gain * (0.55 + 0.35 * foam), 0xd1e1ea)
      return
    }

    const surface = roof ? null : w.terrain.surface(x, z)
    const loose = surface === 'sand' || surface === 'earth' || surface === 'rubble'
    const damp = !roof && sea ? this.water.damp : 0
    if (loose && damp < 0.45) {
      let load = gain * (1 - 2 * damp)
      if (surface === 'rubble') load = this.scour(load)
      if (load < 0.05) return
      v.y = 1 + 5 * load
      this.particles.spawn(w.time, ParticleKind.Dust, p, v, 4, seed, 2.15,
        0.82 + 0.68 * load, 2, 0.4, load * 0.84, 0xa89987)
    } else {
      // Rain skims off surviving roofs and road decks, not the water or
      // dust beneath them. Leave entrainment to the airborne drop solver.
      v.y = 0.2 + 0.8 * gain
      this.particles.spawn(w.time, ParticleKind.Spray, p, v, Math.ceil(2 + 4 * gain),
        seed, 0.34, 0.36 + 0.32 * gain, 1.3, 0.18, gain * 0.72, 0xd1e1ea)
    }
  }

  step(flash: boolean): void {
    const { world: w, field: s, wind } = this
    if (!s.speed) {
      this.charge *= 1 - 0.77 * STEP
      if (flash && w.tick >= this.next) this.offshore()
      return
    }
    const age = (w.tick - this.birth) * STEP
    s.age = age
    s.shock = Math.max(0, s.shock - 1.32 * STEP)
    s.flash = Math.max(0, s.flash - 2.5 * STEP)
    // The cloud advects with the line. Ground friction and an intercepted
    // pressure wave can move the foot independently of the cloud base.
    const wander = Math.sin(this.heading + 0.73 * age) * 0.26
    const wx = wind.x - wind.z * wander, wz = wind.z + wind.x * wander
    this.cloudX += wx * STEP
    this.cloudZ += wz * STEP
    const vx = wx * (0.76 + 0.28 * s.wet) + s.speed * this.brakeX
    const vz = wz * (0.76 + 0.28 * s.wet) + s.speed * this.brakeZ
    s.vx = clamp(lerp(s.vx, vx, STEP * 0.84) + this.kickX, -28, 28)
    s.vz = clamp(lerp(s.vz, vz, STEP * 0.84) + this.kickZ, -28, 28)
    this.kickX = this.kickZ = 0
    s.x += STEP * s.vx
    s.z += STEP * s.vz
    s.shearX = clamp((this.cloudX - s.x) / 290, -0.29, 0.29)
    s.shearZ = clamp((this.cloudZ - s.z) / 290, -0.29, 0.29)
    const level = Math.max(w.terrain.height(s.x, s.z), waterLevel(w, s.x, s.z))
    s.y += clamp(level - s.y, -STEP * 4, STEP * 4)
    if (w.tick % 6 === 0) this.inflow = this.ocean(s.x, s.z)
    s.wet = lerp(s.wet, this.inflow, 2.6 * STEP)

    // Loss of marine inflow does not extinguish a tornadic circulation
    // immediately. It carries a finite reserve ashore. Sustained beam heat
    // dries the connection; a sufficiently close roar breaks it at once.
    const supply = 0.21 + 0.79 * s.wet
    const spinUp = smoothstep(0, this.lifted ? 2.5 : 4.3, age)
    if (age >= this.lifetime || this.cooling >= 1 || Math.max(Math.abs(s.x), Math.abs(s.z)) > 465)
      this.broken = true
    if (!this.broken) {
      this.cooling = Math.max(0, this.cooling - STEP * 0.054)
      this.lifetime -= STEP * 0.58 * (1 - s.wet)
      this.energy = lerp(this.energy, supply, STEP * (this.energy < supply ? 1.85 : 0.135))
    }
    s.depletion = saturate(this.cooling)
    const head = 1 - 0.48 * s.depletion
    const peak = this.intensity * Math.sqrt(this.energy) * head
    const target = this.broken ? 0 : lerp(this.lifted ? 12 : 4, peak, spinUp)
    s.speed = lerp(s.speed, target, STEP * (this.broken ? 1.54 : 2.35))
    s.radius = this.base * (0.72 + 0.34 * smoothstep(8, 75, s.speed))
    s.phase += (s.speed / s.radius) * STEP
    const connection = this.broken ? 0 : smoothstep(14, 54, s.speed)
    s.descent = lerp(s.descent, connection, STEP * (this.broken ? 2.17 : 1.72))
    if (this.broken && s.speed < 0.8) {
      this.next = w.tick + Math.round((12 + 9 * this.random()) / STEP)
      s.speed = 0
      this.broken = false
      return
    }
    this.skirt()
  }
}
