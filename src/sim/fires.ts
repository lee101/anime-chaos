import { copy, distanceSq, dot, hash32, madd, saturate, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { BAY, GRAVITY, PLAYER_ID, RayHit, STEP, STOREY } from '../core/world'
import type { BodyView, DamageCause, DamageEvent, DamageReceiver, DamageSink } from '../core/world'
import { Conduction, Seat } from './conduction'
import type { FireWorld } from './conduction'
import { CraterField } from './crater'
import { DECK } from './support'
import type { Traffic } from './traffic'
import { GasLayer } from './ventilation'

const CAPACITY = 48
const COATING = Math.round(4 / STEP)
const PULSE = 12
const EXCHANGE = 24
const LIGHTS = 10
// At full output at most one in three releases carries dense soot.
const EXHAUST = 240

type Fuel = 'contents' | 'coating' | 'vehicle' | 'spill' | 'road'

class Fire extends Seat {
  readonly gas = new GasLayer()
  readonly cause = { id: 0, instigator: 0 }
  readonly link = { id: 0, instigator: 0 }
  readonly start = v3()
  readonly velocity = v3()
  readonly wick = v3()
  readonly heatedSpot = v3()
  readonly outlet = v3()
  readonly jet = v3()
  readonly hearth = v3()
  indoor = false
  intake = 1
  air = 1
  exhausted = -Infinity
  wetted = -Infinity
  mounted: BodyView['kind'] | undefined
  glow = 0
  char = 0
  layer = 0
  fuel: Fuel = 'road'
  remaining = 0
  duration = 0
  born = 0
  coated = 0
  dose = 0
  heat = 0
  anchor = false
  moving = false
  carrier = -1
  supplier = -1
  fromBlock = -1
  hops = 0
  windows = 0
  preheat = 0
  reach = 0
  vent = false
  candidate = -1
  compartment = -1
  exposure = 0
  exchanged = false
  next = 0
  puffs = 0
  width = 0
  puffRate = 0
  phase = 0

  // The high byte of a soot tint identifies a continuous stream through
  // the particle queue and footage. 1–48 are seats; 64+ are ruptures.
  constructor(readonly stream: number) {
    super()
  }

  // The hit can be on the OUTSIDE of the shutter. Take the hot gas
  // sample between the post and glazing on the struck side, not on the
  // street. The original contact still receives every damage payment.
  seatRoom(): void {
    const { rest, start, block } = this
    const style = block?.spec.style
    this.indoor = this.fuel === 'contents' && style !== 'garage' && start.y < rest.y - DECK
    if (!this.indoor) return
    const dx = start.x - rest.x
    const dz = start.z - rest.z
    const radius = style === 'hall' || style === 'station' || style === 'plant' ? 1.85 : 1.08
    const distance = Math.sqrt(dx * dx + dz * dz)
    const scale = distance ? radius / distance : 0
    set(
      this.hearth,
      rest.x + (distance ? dx * scale : block!.c * radius),
      Math.min(rest.y - DECK - 1.05, Math.max(rest.y - STOREY + 0.32, start.y)),
      rest.z + (distance ? dz * scale : block!.s * radius),
    )
  }

  get contents(): boolean {
    return this.indoor || (this.fuel === 'contents' && (!this.anchor || this.moving))
  }

  // A carbon bed cools more slowly than its volatile flame. As oxygen
  // runs out the surviving light comes from the bed, not a yellow plume.
  radiance(): number {
    const flame = this.glow * this.air
    return this.contents ? flame + 0.22 * this.char * (1 - flame) : flame
  }

  // Puffing frequency ≈ 0.5 √(g/D) Hz. The source diameter is the
  // footprint of the burning patch, not the width of its expanded smoke.
  surge(tick: number): number {
    return Math.sin(this.phase + (tick - this.born) * this.puffRate)
  }
}

// Traffic and Fixtures own their fuel, fuses and explosions. Fires never
// detonates a vehicle: it transmits heat through the normal damage wave and
// listens for the resulting burns. One sender identifies our own pulses even
// if the slot that produced one has already retired before the next dispatch.
export class Fires implements DamageReceiver {
  private readonly network: Conduction
  private readonly traffic: Pick<Traffic, 'nearby'> | null | undefined
  private readonly fires = Array.from({ length: CAPACITY }, (_, i) => new Fire((i + 1) << 24))
  private readonly exhausts = Array.from({ length: EXHAUST }, () => ({
    at: v3(),
    velocity: v3(),
    tick: -Infinity,
    width: 0,
    life: 0,
    load: 0,
    lift: 0,
  }))
  private exhaustCursor = 0
  private readonly ray = {
    origin: v3(),
    direction: v3(),
    range: 0,
    ignore: PLAYER_ID,
    ignoreDebris: true,
  }
  private readonly hit = new RayHit()
  private readonly pulse = {
    kind: 'thermal' as const,
    source: -1,
    from: v3(),
    to: undefined as V3 | undefined,
    radius: 0,
    endRadius: 0,
    amount: 0,
    groundCoupling: 0,
    falloff: 'flat' as 'flat' | 'linear',
  }
  private readonly previous = v3()
  private readonly nozzle = v3()
  private readonly joint = v3()
  private readonly drift = v3()
  private readonly gust = v3()
  private readonly bore = v3()
  private boreTick = -Infinity
  private boreHeat = 0
  private readonly tracked = v3()
  private readonly speed = v3()
  private wanted = -1
  private mountedFire: Fire | undefined
  private found = false
  private radiator: Fire | null = null
  private closest = Infinity
  private readonly exposed = v3()
  private readonly lights = new Int32Array(LIGHTS)
  private readonly weights = new Float64Array(LIGHTS)
  private cursor = 0
  private active = 0
  private peak = 0
  private lit = 0
  private spread = 0
  private crossings = 0
  private readonly lastCrossing = { from: -1, to: -1, tick: 0, event: 0, instigator: -1 }
  private quenched = 0
  private wet = 0
  private damp = 0
  private consumed = 0
  private exchanged = 0
  readonly backdraft = { tick: -Infinity, lip: v3(), axis: v3(), strength: 0 }

  constructor(private readonly world: FireWorld) {
    this.network = new Conduction(world)
    const scene: FireWorld & { readonly traffic?: Pick<Traffic, 'nearby'> | null } = world
    this.traffic = scene.traffic
  }

  get count(): number {
    return this.active
  }

  // Sample the mean flight of actual exhaust packets, including those
  // already clear of a quenched or moving seat. No dependence on the
  // camera, GPU readback or selection of lights. See fxSootFlow/fxEvaluate.
  smokeAhead(at: V3, away: V3): number {
    const { tick, frame } = this.world
    const wind = frame.sky.wind
    let risk = 0
    let x = 0
    let z = 0
    let index = this.exhaustCursor
    for (let n = 0; n < EXHAUST; n++) {
      if (index === 0) index = EXHAUST
      const puff = this.exhausts[--index]
      const t = (tick - puff.tick) * STEP
      if (t >= 4.8) break
      const dy = at.y - puff.at.y
      if (dy < -puff.width || dy > puff.width + Math.max(0, puff.velocity.y) + 13 * t) continue
      const u = t / puff.life
      const travel = (1 - Math.exp(-1.18 * t)) / 1.18
      const rise = 6.1 - 2.42 * u + puff.lift / (1 + 0.32 * t)
      const ry = dy - puff.velocity.y * travel - rise * (t - travel)
      const radius = puff.width * (0.49 + (1.63 * u) / (1 + 1.7 * u))
      if (Math.abs(ry) >= radius) continue
      const drift = (t - travel) * (0.71 + (0.34 * t) / (1.8 + t))
      const rx = at.x - puff.at.x - puff.velocity.x * travel - wind.x * drift
      const rz = at.z - puff.at.z - puff.velocity.z * travel - wind.z * drift
      const r2 = rx * rx + rz * rz + ry * ry
      const density = (puff.load * (1 - r2 / (radius * radius))) / (1 + 1.7 * u * u)
      if (density <= risk) continue
      risk = density
      x = rx
      z = rz
    }
    const inv = x || z ? 1 / Math.sqrt(x * x + z * z) : 0
    set(away, x * inv, 0, z * inv)
    return saturate(risk)
  }

  private readonly locate = (body: BodyView): void => {
    if (body.id !== this.wanted) return
    this.found = true
    copy(body.position, this.tracked)
    copy(body.velocity, this.speed)
    const f = this.mountedFire
    if (!f) return
    // A fixture's origin can be at the foot of the trunk, metres below
    // the burning fronds. Carry the strike with the fixture, not its foot.
    if (body.kind === 'prop' || body.kind === 'boat') {
      if (!f.mounted) {
        sub(f.at, body.position, f.local)
        f.mounted = body.kind
      }
      madd(this.tracked, f.local, 1, this.tracked)
      return
    }
    if (
      body.kind !== 'car' ||
      !('axes' in body && Array.isArray(body.axes)) ||
      !('height' in body && typeof body.height === 'number')
    )
      return
    // Save the hood, ruptured tank or actual spray contact in chassis space.
    // Normalise the height so a crumpling roof carries the seat down with it.
    const [x, y, z]: readonly V3[] = body.axes
    const arm = f.local
    if (!f.mounted) {
      sub(f.at, body.position, arm)
      set(arm, dot(arm, x), dot(arm, y) / body.height, dot(arm, z))
      f.mounted = body.kind
    }
    madd(this.tracked, x, arm.x, this.tracked)
    madd(this.tracked, y, arm.y * body.height, this.tracked)
    madd(this.tracked, z, arm.z, this.tracked)
  }

  private track(id: number, p: V3, fire?: Fire): boolean {
    this.wanted = id
    this.mountedFire = fire
    this.found = false
    // A mounted seat has an immutable vehicle ID. Skip querying every
    // fixture, pilot and fleet shape on each subsequent chassis update.
    if (fire?.mounted === 'car' && this.traffic) this.traffic.nearby(p, 3.5, this.locate)
    else this.world.nearby(p, 3.5, this.locate, 'targets')
    return this.found
  }

  private level(x: number, z: number): number {
    const { hydraulics, terrain } = this.world
    return hydraulics ? hydraulics.level(x, z) : terrain.water(x, z)
  }

  // Film is on the bed, never a second water plane. Allow a centimetre
  // for the difference between a traced contact and the ground triangle.
  private filmed(p: V3, bed?: number): boolean {
    const { hydraulics, terrain } = this.world
    return (
      !!hydraulics &&
      hydraulics.film(p.x, p.z) > 0 &&
      p.y <= (bed ?? terrain.height(p.x, p.z)) + 0.01
    )
  }

  private suppress(submerged: boolean): void {
    if (submerged) this.wet++
    else this.damp++
  }

  private blocked(p: V3, water = this.level(p.x, p.z)): boolean {
    const submerged = p.y <= water
    if (!submerged && !this.filmed(p)) return false
    this.suppress(submerged)
    return true
  }

  // Ground already delivered this wave's heat. Bake oily soot into the same
  // affected, dirty posts only; no second damage sphere, impulse, excavation
  // or bed revision. Later fines can blanket the stain normally.
  private carbonize(e: DamageEvent, ground: number): void {
    const { terrain, structures, hydraulics } = this.world
    const p = e.from
    if (
      !(terrain instanceof CraterField) ||
      e.to ||
      p.y > ground + 2.5 ||
      p.y < ground - 0.45 ||
      (p.y > ground + 0.15 && structures.supportHeight(p.x, p.z, p.y) > ground + 0.1)
    )
      return
    const g = terrain.grid
    const radius = Math.min(e.radius, 8)
    const x0 = Math.max(0, Math.ceil((p.x - radius - g.x) / g.step))
    const x1 = Math.min(g.cols - 1, Math.floor((p.x + radius - g.x) / g.step))
    const z0 = Math.max(0, Math.ceil((p.z - radius - g.z) / g.step))
    const z1 = Math.min(g.rows - 1, Math.floor((p.z + radius - g.z) / g.step))
    const dose = Math.min(245, e.amount * (e.kind === 'blast' ? 17 : 6))
    const r2 = radius * radius
    for (let z = z0; z <= z1; z++) {
      const dz = g.z + z * g.step - p.z
      for (let x = x0; x <= x1; x++) {
        const i = x + z * g.cols
        const old = g.scorch[i]
        if (!old || old === 255) continue
        const px = g.x + x * g.step
        const dx = px - p.x
        const dy = g.heights[i] - p.y
        const d2 = dx * dx + dz * dz + dy * dy
        if (d2 >= r2) continue
        if (hydraulics?.active) {
          const pz = g.z + z * g.step
          if (hydraulics.level(px, pz) > g.heights[i] || hydraulics.film(px, pz) > 0) continue
        } else if (g.wetness[i] === 255) continue
        const grain = 0.75 + (hash32(i ^ e.source) & 255) / 510
        g.scorch[i] = Math.min(255, old + Math.round(dose * grain * (1 - d2 / r2)))
      }
    }
  }

  applyDamage(e: DamageEvent, _sink: DamageSink): void {
    if (e.source === this.pulse.source || e.amount <= 0) return
    const { tick, terrain } = this.world
    const p = e.from
    const beam = e.kind === 'beam'
    if (e.kind === 'blast') {
      // Charge cuts and kinetic collapses are not fuel. Only secondary
      // explosions throw a burning spill into the next wave.
      if (!e.parentId || e.to || e.amount < 12) return
    } else if (!beam && e.kind !== 'thermal') return
    const water = this.level(p.x, p.z)
    if (this.blocked(p, water)) {
      if (beam) this.boreHeat = 0
      return
    }
    if (beam) {
      // A quick cut already has an incandescent wake. Only a sustained bore
      // gets through to furnishings; passing over a roof is not enough.
      if (tick - this.boreTick > 4 || distanceSq(this.bore, p) > 25) {
        this.boreHeat = 0
        copy(p, this.bore)
      }
      this.boreTick = tick
      this.boreHeat += e.amount
      if (this.boreHeat < 48) return
      this.boreHeat = 0
    }

    const direct = e.kind === 'thermal' && (e.source === PLAYER_ID || !e.parentId)
    if (!direct && !beam) {
      // Even when all seats are occupied, real fuel delivery leaves a mark.
      const ground = terrain.height(p.x, p.z)
      const dry = water <= ground && !this.world.hydraulics?.film(p.x, p.z)
      if (dry) this.carbonize(e, ground)
      // A hood moves with the chassis, while a ruptured fixed vessel's
      // supplier has already gone. The latter settles into its own crater.
      for (const fire of this.fires) {
        if (!fire.remaining || (fire.supplier !== e.source && fire.carrier !== e.source)) continue
        if (fire.carrier < 0 && !dry) {
          return this.suppress(water > ground)
        }
        fire.remaining = Math.max(fire.remaining, 90)
        if (e.kind === 'blast') fire.reach = Math.max(fire.reach, Math.min(36, e.radius * 1.8))
        else if (fire.carrier >= 0) {
          copy(p, fire.at)
          fire.mounted = undefined
        }
        copy(p, fire.wick)
        fire.wetted = dry ? tick : -Infinity
        return
      }
      const mobile = this.track(e.source, p)
      if (mobile && distanceSq(this.tracked, p) < 100) {
        this.start(
          null,
          p,
          'vehicle',
          e,
          false,
          e.source,
          e.source,
          1,
          undefined,
          Math.max(21, Math.min(36, e.radius * 1.8)),
        )
        return
      }
      if (p.y > ground + 2.5) return
      if (!dry) return this.suppress(water > ground)
      this.start(null, set(this.tracked, p.x, ground, p.z), 'spill', e, false, -1, e.source, 1)
      return
    }

    // Reacquire the precise contact, not every broad-phase sphere in the
    // cone. This also covers the staggered off-axis rays, not just aim.hit.
    // Aircraft may have advanced between the mouth trace and dispatch.
    // Retain the core's exact ID; the lateral samples use a short local ray.
    const core = this.world.aim.hit
    const hit = core.kind !== 'miss' && distanceSq(core.point, p) < 1e-8 ? core : this.hit
    if (hit === this.hit) {
      const { ray } = this
      if (e.direction) copy(e.direction, ray.direction)
      else set(ray.direction, 0, -1, 0)
      madd(p, ray.direction, -0.45, ray.origin)
      ray.range = 1.65
      this.world.raycast(ray, hit)
    }
    if (hit.kind === 'water') return this.suppress(true)
    if (hit.kind === 'missile' || hit.kind === 'debris') return
    if (hit.kind !== 'miss' && hit.kind !== 'structure' && hit.kind !== 'terrain') {
      if (direct && this.track(hit.id, p)) {
        this.start(null, p, 'vehicle', e, true, hit.id, hit.id, 1)
      }
      return
    }
    let seat = hit.kind === 'structure' ? this.network.contact(hit.point, hit.id, hit.part) : null
    if (!seat && (hit.kind !== 'terrain' || !e.direction))
      seat = this.network.closest(p, Math.min(3, e.radius))
    if (seat) {
      const block = seat.block!
      const contents = block.combustible && !block.spent[seat.part]
      if (!contents && !direct) return
      this.start(
        seat,
        seat.at,
        contents ? 'contents' : 'coating',
        e,
        direct,
        -1,
        -1,
        contents && !block.spec.objective ? (direct ? 2 : 1) : 0,
      )
    } else if (direct && Math.abs(p.y - terrain.height(p.x, p.z)) < 1.6) {
      if (hit.kind === 'terrain' && this.blocked(hit.point)) return
      this.start(null, p, 'road', e, true, -1, -1, 0)
    }
  }

  private start(
    seat: Seat | null,
    at: V3,
    fuel: Fuel,
    cause: DamageCause,
    sticky: boolean,
    carrier: number,
    supplier: number,
    hops: number,
    parent?: Fire,
    reach = fuel === 'vehicle' ? 21 : fuel === 'spill' ? 32 : 36,
  ): boolean {
    // Reacquisition, a vent or a street crossing can land away from the
    // incident point. Never spend the room's fuel on a drowned contact.
    if (seat && this.blocked(at)) return false
    const { tick, effects } = this.world
    const block = seat?.block ?? null
    // Only an adjacent room receives its own fuel without a street hop.
    // A new coating still merges into one patch, even across a sill.
    const adjacent = block && parent && parent.block === block && !hops
    let slot: Fire | undefined
    let sharedFloor = false
    let local = 0,
      streets = 0
    for (const fire of this.fires) {
      if (!fire.remaining) {
        slot ??= fire
        continue
      }
      if (fire.fuel === 'road') streets++
      if (carrier >= 0 ? fire.carrier !== carrier : fire.carrier >= 0 || fire.block !== block)
        continue
      if (block) {
        local++
        if (fire.rest.y === seat!.rest.y) sharedFloor = true
      }
      if (
        carrier < 0 &&
        !(block && fire.part === seat!.part) &&
        (adjacent || distanceSq(at, fire.at) > 49)
      )
        continue
      if (sticky) {
        fire.coated = tick + COATING
        fire.remaining = Math.max(fire.remaining, COATING)
        fire.hops = Math.max(fire.hops, hops)
      }
      return false
    }
    // Reserve capacity for chemical fuel and moving targets even during
    // a long sweep over featureless tarmac. Never evict a live distant fire.
    if (
      !slot ||
      (fuel === 'road' && streets >= 12) ||
      (block && local >= 4 && !parent) ||
      (adjacent && local >= 12)
    )
      return false
    const f = slot
    if (seat) f.take(seat)
    else {
      f.block = null
      f.part = -1
      copy(at, f.at)
    }
    f.anchor = !!seat
    f.moving = false
    f.mounted = undefined
    if (!seat) {
      copy(at, f.wick)
      f.wetted = tick
    } else f.wetted = -Infinity
    f.carrier = carrier
    f.supplier = supplier
    f.fromBlock = parent?.block?.spec.id ?? -1
    // A contact can start on an already displaced, even sleeping, section.
    // Compare against the original room transform, not the first hit pose:
    // a displaced source must never heat the joint at its old address.
    if (block) {
      const { spec, c, s } = block
      const { x, y, z } = f.local
      set(f.start, spec.x + x * c - z * s, spec.baseY + y, spec.z + x * s + z * c)
    }
    set(f.velocity, 0, 0, 0)
    f.fuel = fuel
    f.cause.id = f.link.id = cause.id
    f.cause.instigator = f.link.instigator = cause.instigator
    f.born = tick
    f.coated = sticky ? tick + COATING : 0
    f.hops = hops
    f.windows = adjacent
      ? parent.windows - 1
      : sticky && fuel === 'contents' && !block?.spec.objective
        ? 4
        : 0
    f.reach = reach
    f.vent = !!block && parent?.block === block
    f.candidate = -1
    f.exchanged = false
    f.exposure = f.dose = f.puffs = 0
    f.exhausted = -Infinity
    f.seatRoom()
    f.air = f.intake = block ? 0.61 : 1
    set(f.jet, 0, 0, 0)
    const noise = hash32(cause.id + this.world.options.seed)
    f.preheat = 3.6 + ((noise >>> 8) & 255) * 0.005
    f.next = tick
    f.width =
      fuel === 'contents'
        ? 1.16 + (noise & 31) * 0.009
        : fuel === 'vehicle'
          ? 0.53
          : fuel === 'spill'
            ? 0.87
            : 0.69
    f.puffRate = Math.PI * STEP * Math.sqrt(GRAVITY / (3.5 * f.width))
    f.phase = noise * ((2 * Math.PI) / 4294967296)
    f.remaining = f.duration =
      fuel === 'contents'
        ? 1440 + (noise % 301)
        : fuel === 'spill' || (fuel === 'vehicle' && !sticky)
          ? 510
          : COATING
    f.glow = f.heat = 0.5
    f.char = f.layer = 0
    // A connected floor has one atmosphere, not one charge per impact.
    f.gas.reset()
    if (!sharedFloor && fuel === 'contents') f.gas.bind(this.world, f)
    if (block) {
      if (fuel === 'contents') block.spent[f.part] = 1
      if (parent && !f.vent) {
        this.spread++
        if (parent.block) {
          this.crossings++
          const crossing = this.lastCrossing
          crossing.from = parent.block.spec.id
          crossing.to = block.spec.id
          crossing.tick = tick
          crossing.event = cause.id
          crossing.instigator = cause.instigator
        }
      }
      block.lit = true
    }
    this.lit++
    this.peak = Math.max(this.peak, ++this.active)
    if (fuel === 'contents') effects.sound('fire', at, 0.72, 0.89 + (noise & 7) * 0.025)
    return true
  }

  private support(f: Fire): boolean {
    const { terrain, structures } = this.world
    const p = f.at
    let bed: number | undefined
    if (f.carrier >= 0) {
      if (!this.track(f.carrier, p, f)) return false
      copy(this.tracked, p)
      copy(this.speed, f.velocity)
    } else {
      if (f.anchor) {
        copy(p, this.previous)
        if (this.network.follow(f)) {
          const v = sub(p, this.previous, f.velocity)
          set(v, v.x / STEP, v.y / STEP, v.z / STEP)
          f.moving ||= distanceSq(p, f.start) > 0.01
        } else f.anchor = false
      }
      if (!f.anchor) {
        // The carrier broke up. Hot contents inherit its last velocity
        // and fall until they meet a real lower deck, rubble bed or tide.
        const ceiling = p.y + 0.08
        f.velocity.y -= GRAVITY * STEP
        madd(p, f.velocity, STEP, p)
        bed = terrain.height(p.x, p.z)
        const floor = Math.max(bed, structures.supportHeight(p.x, p.z, ceiling))
        if (p.y <= floor) {
          p.y = floor
          set(f.velocity, 0, 0, 0)
        }
      }
    }
    const water = this.level(p.x, p.z)
    bed ??= terrain.height(p.x, p.z)
    if (p.y <= water || this.filmed(p, bed)) {
      // Only liquid reaching a live fire flashes. Drying ground neither
      // boils again nor lets the unflushed fraction of its dose escape.
      if (p.y <= water)
        this.world.effects.burst('steam', set(this.nozzle, p.x, water, p.z), f.width)
      this.quenched++
      return false
    }
    return p.y >= bed - 0.45
  }

  private readonly findFuel = (body: BodyView): void => {
    // The fixtures keep the actual litres on the fixture, not on the broad
    // sphere. A lamp or a tree must not intercept this search as a tank.
    if (
      body.kind !== 'car' &&
      !(
        body.kind === 'prop' &&
        'fixture' in body &&
        body.fixture &&
        typeof body.fixture === 'object' &&
        'fuel' in body.fixture &&
        body.fixture.fuel
      )
    )
      return
    // Don't spend the one transfer on a car that is already burning or spent.
    if (
      body.kind === 'car' &&
      (('spent' in body && body.spent) ||
        ('burn' in body && body.burn) ||
        ('wet' in body && body.wet) ||
        ('buried' in body && body.buried))
    )
      return
    const f = this.radiator!
    const d = distanceSq(body.position, f.at)
    if (d >= this.closest) return
    const ignore = f.anchor && !f.moving ? f.block!.spec.id : -1
    const next = madd(body.position, body.velocity, STEP, this.nozzle)
    if (!this.network.clear(f.at, next, ignore, body.id)) return
    this.closest = d
    copy(next, this.exposed)
  }

  private deliver(f: Fire, at: V3, amount: number, radius: number, flat: boolean, to?: V3): void {
    const { pulse, world } = this
    if (pulse.source < 0) pulse.source = world.allocateId()
    copy(at, pulse.from)
    pulse.to = to
    pulse.amount = amount
    pulse.radius = radius
    pulse.endRadius = to ? 2.9 : radius
    pulse.falloff = flat ? 'flat' : 'linear'
    f.link.id = world.damage.enqueue(pulse, f.cause)
  }

  // The outside plume heats a single adjoining compartment. It consumes
  // that room's own fuel, not another sticky dose or another street hop.
  private lap(f: Fire): void {
    const { wind, rain } = this.world.frame.sky
    f.preheat -= (EXCHANGE * STEP * f.heat * f.width) / (1 + 0.4 * rain)
    if (f.preheat > 0) return
    const block = f.block!
    const part = block.window(f, wind, this.nozzle)
    if (part >= 0) {
      const seat = this.network.contact(this.nozzle, block.spec.id, part)
      if (seat) this.start(seat, seat.at, 'contents', f.link, false, -1, -1, 0, f)
    }
    f.windows = 0
  }

  private exchange(f: Fire): void {
    const { world, network } = this
    const { block, at } = f
    const rooted = f.anchor && !f.moving
    if (rooted && f.windows) this.lap(f)
    if (
      !f.exchanged &&
      f.hops &&
      (f.fuel === 'contents' || f.fuel === 'spill') &&
      world.tick - f.born > 105 &&
      at.y < world.terrain.height(at.x, at.z) + 10
    ) {
      this.closest = 17 * 17
      this.radiator = f
      world.nearby(at, 17, this.findFuel, 'targets')
      if (this.closest < 17 * 17) {
        // One radiant flash, not a repeating explosion or a second fuse.
        this.deliver(f, this.exposed, 14, 1.3, true)
        f.exchanged = true
        this.exchanged++
      }
    }
    if (!f.hops || block?.sent || f.remaining < 60) return
    if (!network.route(f, rooted, f.reach) || (f.vent && network.internal)) {
      f.exposure = Math.max(0, f.exposure - STEP * EXCHANGE)
      return
    }
    const seat = network.landing
    if (seat.at.y <= this.level(seat.at.x, seat.at.z) || this.filmed(seat.at)) {
      f.exposure = 0
      return
    }
    const candidate = seat.block!.spec.id
    // Radiation falls on a patch, not a single coordinate. A burning
    // sill settling by a few centimetres across a storey boundary still
    // illuminates both sides. Only their shared area keeps the heat.
    if (candidate !== f.candidate) f.exposure = 0
    else if (seat.part !== f.compartment) {
      const diameter = 2 * f.width + 0.22 * Math.sqrt(distanceSq(at, seat.at))
      f.exposure *= Math.max(0, 1 - Math.sqrt(distanceSq(f.heatedSpot, seat.at)) / diameter)
    }
    f.candidate = candidate
    f.compartment = seat.part
    copy(seat.at, f.heatedSpot)
    f.exposure += STEP * EXCHANGE * f.heat
    if (f.exposure < network.delay) return
    if (
      this.start(
        seat,
        seat.at,
        'contents',
        f.link,
        false,
        -1,
        -1,
        f.hops - (network.internal ? 0 : 1),
        f,
      )
    ) {
      if (block && !network.internal) block.sent = true
      f.hops = 0
    }
  }

  step(): void {
    const { tick, hydraulics } = this.world
    // A water hit need not dispatch a beam event. Don't keep the old
    // partial bore warm across a brief inundation between strikes.
    if (this.boreHeat && tick - this.boreTick <= 4 && hydraulics?.active) {
      const p = this.bore
      if (p.y <= hydraulics.level(p.x, p.z) || this.filmed(p)) this.boreHeat = 0
    }
    if (!this.active) return
    for (let i = 0; i < CAPACITY; i++) {
      const f = this.fires[i]
      if (!f.remaining) continue
      if (!this.support(f)) {
        f.gas.reset()
        f.remaining = 0
        this.active--
        continue
      }
      if (f.indoor && (!f.anchor || f.moving)) {
        // The old cavity no longer feeds this section. Carry its actual
        // contact, not a lamp or an active outlet at the old address.
        f.indoor = false
        f.intake = 1
        f.exhausted = -Infinity
      }
      // A separate lick on the road can wash out under a still-burning
      // hood. Only a fresh fuel delivery can restart its 72-tick window.
      if (hydraulics?.active && tick - f.wetted < 72 && f.carrier >= 0) {
        const { x, z } = f.wick
        if (hydraulics.level(x, z) > -Infinity || hydraulics.film(x, z) > 0) f.wetted = -Infinity
      }
      const age = tick - f.born
      const sticky = tick < f.coated
      const phase = tick + i * 7
      const fade = saturate(f.remaining / (0.32 * f.duration))
      f.heat = fade * (0.52 + 0.48 * saturate(age / (sticky ? 12 : 72)))
      // A renewed fuel pulse does not instantaneously relight the whole pool.
      // Smooth only luminosity, never the dose, ignition delay or lifetime.
      f.glow = Math.min(2 * f.heat, f.glow + (f.heat - f.glow) * 0.09)
      if (f.block) {
        // Hot vapour burns promptly; solid contents must heat through
        // before the room fills with carbon. A thin coating has little
        // stock. Measure the ceiling layer in seconds of full output;
        // trapped smoke deposits even between visits of the emitter.
        f.char += (f.heat - f.char) * (0.15 * f.puffRate)
        const yieldRate = f.fuel === 'contents' ? 1 : 0.29
        f.layer += STEP * (yieldRate * f.char * f.char - 0.38 * f.layer)
      }
      // Integrate exactly one refreshed coating. Stagger deliveries over
      // twelve ticks, flushing the fractional final pulse before retirement.
      const rooted = f.fuel === 'contents' && f.anchor && !f.moving
      const room = !sticky && rooted
      const gas = f.gas
      if (sticky || f.fuel === 'contents') {
        let dose = sticky ? 50 * STEP : (room ? 22 : 14) * f.width * STEP * f.heat
        if (gas.active) {
          if (!rooted) gas.reset()
          else {
            const cold = !gas.strength
            const sealed = gas.confined
            dose = gas.burn(this.world, f, dose, this.pulse.source)
            if (sealed && gas.active && !gas.confined) f.next = tick
            if (cold && gas.strength) {
              const vent = this.backdraft
              if (vent.tick !== tick || gas.strength > vent.strength) {
                vent.tick = tick
                vent.strength = gas.strength
                copy(gas.lip, vent.lip)
                copy(gas.axis, vent.axis)
              }
              // The actual front replaces the one-off transfer to a
              // nearby tank. No extra flash under the nearest car.
              f.exchanged = true
              f.next = tick
            }
          }
        }
        f.dose += dose
      }
      if (f.contents) {
        // A filled ceiling consumes the available oxygen. During mixing
        // the fresh air feeds the front first. The bed relights gradually
        // only after an exhaust path has been measured through the ruins.
        const supply = gas.active ? 0 : f.intake
        f.air += (supply - f.air) * (gas.strength ? 0.18 : 0.023 + 0.012 * f.char)
      }
      if (f.dose && (!(phase % PULSE) || tick + 1 === f.coated || f.remaining === 1)) {
        const p = madd(f.at, f.velocity, STEP, this.nozzle)
        if (room) {
          // A hot ceiling layer runs back from the vent to the beam/post
          // joint. One tapered dose, not two overlapping damage spheres.
          // Once released, contents radiate only at their moving position.
          const joint = copy(f.rest, this.joint)
          joint.y -= 0.85
          this.deliver(f, p, f.dose, 4.8, false, joint)
        } else this.deliver(f, p, f.dose, f.carrier >= 0 ? 1.1 : sticky ? 2.75 : 5.8, sticky)
        f.dose = 0
      }
      if ((f.hops || f.windows) && !(phase % EXCHANGE) && age >= EXCHANGE && !gas.active)
        this.exchange(f)
      if (!--f.remaining) {
        this.consumed++
        this.active--
      }
    }
    // Max 150 volume particles/s in aggregate, round-robin even at capacity.
    // Suppressing presentation or looking away cannot suspend the simulation.
    let budget = 2 + (tick & 1)
    for (let n = 0; n < CAPACITY && budget; n++) {
      const f = this.fires[this.cursor]
      this.cursor = (this.cursor + 1) % CAPACITY
      if (!f.remaining || tick < f.next) continue
      this.emit(f)
      budget--
    }
  }

  // The rising column strikes a soffit and fans out under it. Only a
  // cleared horizontal run can empty the hot layer. Recheck at release:
  // once a bay peels away, its stored smoke can escape through the breach.
  private exhaust(f: Fire, p: V3, v: V3): number {
    set(f.jet, 0, 0, 0)
    if (!f.anchor || f.moving) return 1
    const gas = f.gas
    if (gas.confined) return 0
    if (gas.strength) {
      copy(gas.head, p)
      const speed = Math.min(gas.clearance, 9 * gas.strength)
      set(v, gas.axis.x * speed, 9 + 4 * gas.strength, gas.axis.z * speed)
      return 1
    }
    const { ray, hit, world } = this
    const b = f.block!
    const o = ray.origin
    if (f.indoor) {
      // follow() already verified the actual overhead deck this tick.
      set(o, f.hearth.x, f.rest.y - DECK - 0.94, f.hearth.z)
    } else {
      copy(f.at, o)
      o.y += 0.14
      set(ray.direction, 0, 1, 0)
      ray.range = STOREY
      hit.id = -1
      hit.distance = Infinity
      world.structures.trace(ray, hit)
      if (hit.id === -1) return 1
      if (hit.distance < 0.32) return 0
      o.y += Math.max(0, hit.distance - 0.94)
    }
    const wind = world.frame.sky.wind
    const { c, s, hx, hz, spec } = b
    const x = (o.x - spec.x) * c + (o.z - spec.z) * s
    const z = (o.z - spec.z) * c - (o.x - spec.x) * s
    let best = 0
    let run = 0
    let path = 0
    let dx = 0
    let dz = 0
    ray.range = BAY * 2
    for (let i = 0; i < 4; i++) {
      const sign = i < 2 ? 1 : -1
      const side = i & 1
      const d = set(ray.direction, sign * (side ? -s : c), 0, sign * (side ? c : s))
      hit.id = -1
      hit.distance = Infinity
      world.structures.trace(ray, hit)
      const clear = Math.min(ray.range, hit.distance)
      const edge = Math.max(0, side ? hz - sign * z : hx - sign * x)
      const draft = d.x * wind.x + d.z * wind.z
      const score = (clear * (1 + 0.38 * saturate(0.5 + draft / 12))) / (BAY + edge)
      if (score <= best || clear < 0.6) continue
      // A clear corridor isn't an outlet. Check for an open column
      // just beyond the facade or at the actual break in the floor.
      const reach = Math.min(edge + 0.86, clear - 0.42)
      const lip = madd(o, d, reach, this.joint)
      if (world.structures.supportHeight(lip.x, lip.z, lip.y + STOREY) > lip.y) continue
      if (lip.y <= this.level(lip.x, lip.z)) continue
      best = score
      run = clear
      path = reach
      dx = d.x
      dz = d.z
    }
    const opening = saturate((run - 0.6) / BAY)
    if (!opening) return 0
    // Convert vertical momentum into slip, bounded by the traced run
    // under the gas drag. Keep the throat inside the cleared chord.
    const speed = Math.min(1.12 * (run - path), (gas.active ? 0.35 : 0.88) * v.y)
    set(p, o.x + dx * path, o.y, o.z + dz * path)
    set(f.jet, dx * speed, 0, dz * speed)
    set(v, f.jet.x, (gas.active ? 0.18 : 0.36) * v.y, f.jet.z)
    return opening
  }

  // Only known, recently flowing outlets draw air. Using the fire seats
  // here would pull smoke back through the wall towards a sealed room.
  private updraft(f: Fire, p: V3, v: V3, tick: number): number {
    let x = 0,
      z = 0,
      heat = 0
    for (let i = 0; i < CAPACITY; i++) {
      const other = this.fires[i]
      const lag = tick - other.exhausted
      if (other === f || lag >= 90 || !other.remaining) continue
      const dx = other.outlet.x - p.x
      const dz = other.outlet.z - p.z
      const dy = other.outlet.y - p.y
      const d2 = dx * dx + dz * dz + 4 * dy * dy
      if (d2 >= 576) continue
      const flux = other.glow * other.width * (1 - lag / 90) * (1 - d2 / 576) ** 2
      x += dx * flux
      z += dz * flux
      heat += flux
    }
    // The plume rises fastest where opposing horizontal inflows cancel.
    const share = 1 / (0.64 + heat)
    v.x += 0.51 * x * share
    v.z += 0.51 * z * share
    v.y += 9.6 * heat * share
    return heat * share
  }

  private emit(f: Fire): void {
    const { time, frame, tick } = this.world
    const { particles } = frame
    const noise = hash32(f.cause.id ^ Math.imul(++f.puffs, 0x9e3779b1))
    f.next = tick + (f.vent ? 7 : 5) + (noise % 3)
    const surge = f.surge(tick)
    const a = time * 2.3 + f.phase + (noise & 255) * 0.009
    const x = Math.cos(a),
      z = Math.sin(a)
    // Keep neighbouring outlets distinct; their rising soot joins above
    // the fire floor rather than blacking out the peeling facade.
    const k = f.width * (0.56 + 0.44 * f.glow) * (f.vent ? 0.76 : 1)
    // The intake narrows before a hot column breaks free. A passing
    // street front sweeps only new releases, never the whole smoke trail.
    const throat = k * (0.83 - 0.27 * surge)
    const p = set(this.nozzle, f.at.x + x * throat, f.at.y + 0.52 * k, f.at.z + z * throat)
    const v = this.drift
    const gas = f.gas
    // A pressure head already carries the velocity of its own draft.
    const gust = gas.strength ? 0 : this.world.draft?.sample(f.at, this.gust) ?? 0
    // The first packet has only a door's worth of air. Let it roll
    // out and widen downstream, never a full fireball through the wall.
    const free = gas.strength ? saturate(distanceSq(gas.lip, gas.head) / (BAY * BAY)) : 0
    if (gas.strength) {
      f.next = tick + 3
      if (!free || f.puffs % 3 || f.layer < 0.026) {
        const speed = Math.min(2.3 * gas.clearance, 14 + 11 * gas.strength)
        const side = 2.8 * x * free
        // The pressure head outruns its fuel. Air entering under the
        // tongue strips the tail off into a rising, cooler return fold.
        // Keep its origin on the same cleared chord as the pressure wave.
        const strip = free * (1 - gas.strength)
        const slip = speed * (1 - 0.57 * strip)
        madd(gas.head, gas.axis, -strip * 0.65 * BAY, p)
        set(
          v,
          gas.axis.x * slip - gas.axis.z * side,
          1.1 + free * (2.8 + 2.2 * z) + 5.4 * strip,
          gas.axis.z * slip + gas.axis.x * side,
        )
        particles.spawn(
          time,
          ParticleKind.Flame,
          p,
          v,
          1,
          noise,
          Math.min(2 * gas.clearance, 3.1 + (4.8 + x) * free * gas.strength),
          0.42 + 0.15 * free + 0.08 * x,
          0.86,
          0.18 + 0.26 * free,
          (2.3 + 0.46 * z) * gas.strength,
          x > 0 ? 0xffab46 : 0xff7824,
        )
        // Only the first, freshly probed opening can scour hot char
        // from the sill. Throw it from the lip, not the advancing head;
        // reserve the end of the run for scatter and ballistic drift.
        if (!free && gas.clearance > 1) {
          const flight = Math.min(0.51, (gas.clearance - 0.35) / (speed + 5))
          set(v, gas.axis.x * speed, 2.7, gas.axis.z * speed)
          particles.spawn(
            time,
            ParticleKind.Spark,
            gas.lip,
            v,
            4,
            noise ^ 0xf517,
            0.105,
            flight,
            2.6,
            0.13,
            2.45 * f.char * gas.strength,
            0xffcf83,
          )
        }
        return
      }
    }
    // As air enters below the hot layer, a small dark spill precedes
    // ignition. Spend the stored soot through the traced opening only.
    const mixing = gas.active && !gas.confined && !gas.strength
    if (mixing || f.puffs % 3 === 0 || f.glow < 0.16) {
      const lift = 5.7 + 3.4 * k + 2.1 * surge + 0.9 * z
      set(v, 1.8 * x, lift, 1.8 * z)
      let load = f.glow
      if (f.block) {
        if (f.layer < 0.026) return
        const opening = this.exhaust(f, p, v)
        const released = Math.min(f.layer, (mixing ? 0.14 : 0.73) * opening)
        f.layer -= released
        // A trapped ceiling layer starves the seat even while the dose
        // keeps cooking the room. A breach admits air on the next draw.
        if (f.contents) f.intake = gas.active ? 0 : opening / (1 + 1.8 * f.layer)
        else f.air = 0.29 + (0.71 * opening) / (1 + 1.8 * f.layer)
        if (!released) return
        load = 2.58 * released
      } else f.air = 1
      copy(p, f.outlet)
      f.exhausted = tick
      // A ceiling jet must first clear its traced horizontal run.
      const shared = this.active > 1 && v.y === lift ? this.updraft(f, p, v, tick) : 0
      f.air *= 1 - 0.32 * shared
      // An unconfined outlet has no ceiling jet. Retain its free draw
      // before adding the independent carrier motion and pressure gust.
      if (!f.anchor) copy(v, f.jet)
      madd(v, f.velocity, 0.14, v)
      if (gust) madd(v, this.gust, 8 * gust, v)
      const width = (7.3 + 0.68 * x) * k * (gas.active ? 0.46 + 0.54 * free : 1)
      const life = 7.8 + 1.5 * z
      const strength = (0.82 + 0.24 * surge) * load * (1 + 0.33 * shared)
      if (strength > 0.16) {
        const puff = this.exhausts[this.exhaustCursor]
        this.exhaustCursor = (this.exhaustCursor + 1) % EXHAUST
        copy(p, puff.at)
        copy(v, puff.velocity)
        puff.tick = tick
        puff.width = width
        puff.life = life
        puff.load = strength
        puff.lift =
          9.4 * saturate((v.y - 2.6) / 10.4) * saturate((strength - 0.19) / 0.49) +
          3.8 * saturate((v.y - 8) / 13)
      }
      particles.spawn(
        time,
        ParticleKind.Soot,
        p,
        v,
        1,
        noise,
        width,
        life,
        0.81,
        (gas.active ? 0.16 : 0.44) * k,
        strength,
        f.stream | (f.fuel === 'spill' || f.fuel === 'vehicle' ? 0xbcb7b3 : 0xdcd4ce),
      )
    } else {
      // Use one of the regular flame samples at the last real spill. A car
      // can roll on, leaving a short low lick behind on the newly burnt bed.
      let pool = false
      if (f.puffs % 3 === 2 && tick - f.wetted < 72) {
        const { terrain } = this.world
        const w = f.wick
        const y = terrain.height(w.x, w.z)
        if (
          w.y >= y - 0.35 &&
          w.y < y + 1.8 &&
          this.level(w.x, w.z) <= y &&
          !this.world.hydraulics?.film(w.x, w.z) &&
          this.world.structures.supportHeight(w.x, w.z, w.y) <= y + 0.1
        ) {
          pool = true
          set(p, w.x + x * k, y + 0.14, w.z + z * k)
        }
      }
      // Unburnt vapour meets fresh air at the cleared lip. Spend one
      // of the two flame releases there, not an extra fire on the wall.
      const window =
        f.puffs % 3 === 1 &&
        f.anchor &&
        !f.moving &&
        !gas.active &&
        f.char > 0.21 &&
        tick - f.exhausted < 20 &&
        (f.jet.x !== 0 || f.jet.z !== 0)
      if (window) {
        if (f.indoor) {
          // A falling panel may have closed the throat since the soot
          // release. Test the same chord at the actual spill height.
          const { ray, hit } = this
          set(ray.origin, f.hearth.x, f.outlet.y, f.hearth.z)
          const d = sub(f.outlet, ray.origin, ray.direction)
          ray.range = Math.sqrt(dot(d, d))
          set(d, d.x / ray.range, 0, d.z / ray.range)
          hit.id = -1
          hit.distance = Infinity
          this.world.structures.trace(ray, hit)
          if (hit.id !== -1) return
        }
        copy(f.outlet, p)
        if (!f.indoor) p.y = Math.max(f.at.y, p.y - 0.38)
        if (p.y <= this.level(p.x, p.z)) return
        set(v, f.jet.x * 0.67, 1.3 + 1.7 * f.char, f.jet.z * 0.67)
        if (gust) madd(v, this.gust, 6 * gust, v)
      } else if (f.indoor) {
        if (f.air < 0.08) return
        copy(f.hearth, p)
        set(v, 0.52 * z, 0.58 + 0.52 * surge, -0.52 * x)
      }
      if (f.indoor) {
        const burn = window ? (0.48 + 0.52 * f.air) * f.char : f.air
        particles.spawn(
          time,
          ParticleKind.Flame,
          p,
          v,
          1,
          noise,
          (window ? 3.62 + 0.68 * surge : 1.56 + 0.24 * z) * k * (0.61 + 0.39 * burn),
          window ? 0.46 + 0.09 * z : 0.21 + 0.05 * x,
          0.36,
          0.13 * k,
          (1.8 + 0.38 * surge) * f.glow * burn,
          window && burn > 0.62 ? 0xffad52 : 0xff651e,
        )
        return
      }
      const air = window ? 0.74 + 0.26 * f.air : f.air
      let draw = 0
      if (pool) set(v, 1.7 * x, 0.55 * k, 1.7 * z)
      else if (!window) {
        // A fast, narrow filament feeds the last rising roll. Do not
        // keep drawing at a stale outlet after a chassis has moved on.
        if (!f.anchor && f.jet.y > 0 && tick - f.exhausted < 20) {
          const overlap = saturate(1 - distanceSq(f.at, f.outlet) / (7 * k * k))
          draw = overlap * air * f.glow * (0.56 + 0.44 * surge)
        }
        p.y = f.at.y + 0.08 * k
        set(
          v,
          2.1 * z + 0.25 * f.velocity.x + draw * 0.61 * f.jet.x,
          (4.4 + 2.3 * surge) * k + 0.45 * f.velocity.y + draw * 0.53 * f.jet.y,
          -2.1 * x + 0.25 * f.velocity.z + draw * 0.61 * f.jet.z,
        )
      }
      if (gust && !window) madd(v, this.gust, 6 * gust, v)
      // A peeling floor sheds burning contents over its fall path,
      // not a succession of full-width pools suspended at every floor.
      const descent = pool ? 0 : Math.max(0, -f.velocity.y)
      const span = window ? 3.65 + 0.52 * surge : pool ? 5.8 + x : 5.7 + 1.2 * z
      const width = (span * k * (0.56 + 0.44 * air) * (1 - 0.31 * draw)) / (1 + 0.064 * descent)
      particles.spawn(
        time,
        ParticleKind.Flame,
        p,
        v,
        1,
        noise,
        width,
        window ? 0.48 + 0.12 * z : pool ? 0.78 + 0.13 * z : (0.76 + 0.19 * x) / (1 + 0.035 * descent),
        pool || window ? 0.65 : 1.8,
        k * (window ? 0.24 : 0.77),
        (1.63 + 0.36 * surge) * f.glow * air * (window ? 1.32 * f.char : 1),
        window ? 0xffdd91 : pool || f.glow * air < 0.42 ? 0xff8034 : 0xffc479,
      )
      if ((noise & 3) === 0) {
        v.y += 6.2
        particles.spawn(
          time,
          ParticleKind.Spark,
          p,
          v,
          6,
          noise,
          0.054,
          1.3 + 0.4 * z,
          5.8,
          k,
          1.4 * f.glow * air,
          0xffac56,
        )
      }
    }
  }

  draw(frame: DrawFrame): void {
    if (!this.active) return
    const { lights, weights } = this
    let used = 0
    for (let i = 0; i < CAPACITY; i++) {
      const f = this.fires[i]
      if (!f.remaining) continue
      const score = f.gas.strength
        ? (5 * f.gas.strength) / (1600 + distanceSq(frame.camera.eye, f.gas.head))
        : (f.width * f.radiance()) / (1600 + distanceSq(frame.camera.eye, f.at))
      let j = used
      while (j && weights[j - 1] < score) {
        if (j < LIGHTS) {
          lights[j] = lights[j - 1]
          weights[j] = weights[j - 1]
        }
        j--
      }
      if (j < LIGHTS) {
        weights[j] = score
        lights[j] = i
        used = Math.min(LIGHTS, used + 1)
      }
    }
    for (let i = 0; i < used; i++) {
      const f = this.fires[lights[i]]
      const gas = f.gas
      if (gas.strength) {
        const { x, y, z } = gas.head
        const free = saturate(distanceSq(gas.lip, gas.head) / (BAY * BAY))
        frame.lights.add(
          x,
          y,
          z,
          4 + (2 + 7 * free) * gas.strength,
          0xff8329,
          (4.8 + 6.8 * free) * gas.strength,
        )
        continue
      }
      const { x, y, z } = f.at
      // Keep the lamp in the luminous base, leaning with the gas rather
      // than following a vehicle upwind or pulsing every seat in sync.
      const surge = f.surge(this.world.tick)
      const wave = 0.86 + 0.21 * surge + 0.08 * Math.sin(frame.time * 21 + f.phase)
      if (f.contents) {
        const light = f.radiance()
        const flame = f.glow * f.air
        const at = f.indoor ? f.hearth : f.at
        frame.lights.add(
          at.x,
          at.y + 0.37 * flame,
          at.z,
          2.7 + 3.8 * flame,
          0xff3909 + (Math.round(72 * flame) << 8) + Math.round(31 * flame),
          4.3 * light * (1 + (wave - 1) * flame),
          f.indoor ? f.block!.firstRoom + f.part : 0,
          f.indoor ? f.layer : 0,
        )
        continue
      }
      const cooling = saturate(1 - f.glow * f.air * (1.1 + 0.23 * surge))
      const color = 0xff892e - (Math.round(60 * cooling) << 8) - Math.round(26 * cooling)
      const lean = 0.062 * f.width
      const wind = frame.sky.wind
      frame.lights.add(
        x + lean * (wind.x - f.velocity.x),
        y + f.width * (1.35 + 0.52 * surge),
        z + lean * (wind.z - f.velocity.z),
        14 * f.width,
        color,
        wave * 6.5 * f.glow * f.air,
      )
    }
  }

  floodSnapshot() {
    const { quenched, wet, damp } = this
    return { quenched, suppressed: wet + damp, wet, damp }
  }

  snapshot() {
    return {
      active: this.active,
      peak: this.peak,
      ignitions: this.lit,
      spread: this.spread,
      crossings: this.crossings,
      lastCrossing: this.crossings ? { ...this.lastCrossing } : null,
      fuelTransfers: this.exchanged,
      backdraft: this.backdraft.tick > 0 ? {
        tick: this.backdraft.tick, lip: copy(this.backdraft.lip), axis: copy(this.backdraft.axis),
        strength: this.backdraft.strength,
      } : undefined,
      consumed: this.consumed,
      quenched: this.quenched,
      sites: this.fires
        .filter((f) => f.remaining)
        .map((f) => ({
          fuel: f.fuel,
          at: copy(f.at),
          building: f.block?.spec.id ?? -1,
          part: f.part,
          fromBuilding: f.fromBlock,
          carrier: f.carrier,
          attached: f.anchor,
          born: f.born,
          remaining: f.remaining * STEP,
          coating: Math.max(0, f.coated - this.world.tick) * STEP,
          cause: { ...f.cause },
          heat: f.heat,
        })),
    }
  }
}
