import { ARC_TINT, strokeFlux } from '../core/arc'
import { damageWeight, segmentT } from '../core/damage'
import { clamp, copy, hash32, madd, set, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { FEED_SIDE, FEED_STEP } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { BAY, PLAYER_ID, RayHit, STEP, STOREY, waterLevel } from '../core/world'
import type {
  BuildingSpec,
  DamageCause,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  World,
} from '../core/world'

const SIZE = FEED_SIDE * FEED_SIDE
const HALF = FEED_SIDE / 2
const REACH = 4 * FEED_STEP
const SAG = [132, 82, 48, 113, 144, 62, 19]
const ARC = ARC_TINT & 0xffffff
const OPEN = 5
const RESTART = 22

class Bus {
  readonly cells: number[] = []
  readonly members: Service[] = []
  readonly ties: { next: Bus; delay: number }[] = []
  readonly contact = v3()
  readonly cause = { id: 0, instigator: 0 }
  load: number
  volts = 255
  supply = 255
  surge = 0
  locked = false
  start = Infinity
  restore = 0
  travel = Infinity
  fault?: Service

  constructor(readonly main: Service) {
    const { baysX, baysZ, floors } = main.spec
    this.load = baysX * baysZ * floors
  }

  link(next: Bus, delay: number): void {
    for (const tie of this.ties) {
      if (tie.next !== next) continue
      tie.delay = Math.min(tie.delay, delay)
      return
    }
    this.ties.push({ next, delay })
  }

  // A strike can arrive between a collapse and the staggered audit.
  // Check the whole bonded parcel, but only for ties reached by the surge.
  live(w: World): boolean {
    if (!this.cells.length || this.locked || !this.volts || this.start <= w.tick) return false
    for (const site of this.members) if (site.broken(w)) return false
    return true
  }

  // A broken primary leaves its neighbours sharing the remaining ties. A
  // failed consumer doesn't reduce generation, but can still strand a spur.
  backup(): number {
    if (this.locked) return 0
    let live = 0,
      lost = 0
    for (const { next } of this.ties) {
      if (next.locked) lost += next.main.rank
      else live++
    }
    if (!live) return this.ties.length ? 0 : 255
    return Math.round((255 * live) / (live + lost * 0.55))
  }
}

class Service {
  readonly c: number
  readonly s: number
  readonly hx: number
  readonly hz: number
  readonly dx: number
  readonly dz: number
  readonly rank: number
  bus: Bus
  heat = 0
  heated = 0

  constructor(readonly spec: BuildingSpec) {
    const { yaw, baysX, baysZ, style } = spec
    this.c = Math.cos(yaw)
    this.s = Math.sin(yaw)
    this.hx = (baysX * BAY) / 2
    this.hz = (baysZ * BAY) / 2
    this.dx = Math.abs(this.c) * this.hx + Math.abs(this.s) * this.hz
    this.dz = Math.abs(this.s) * this.hx + Math.abs(this.c) * this.hz
    this.rank =
      style === 'station' ? 3 : style === 'plant' ? 2 : style === 'garage' || style === 'gantry' ? 1 : 0
    this.bus = new Bus(this)
  }

  broken(w: World): boolean {
    return w.structures.detachedFraction(this.spec.id) >= (this.rank ? 0.32 : 0.48)
  }

  // The service entrance and its apron occupy only the foot of the frame.
  // For a rake or a bore, alternate projections onto the swept axis and the
  // rotated envelope. Let the shared damage model price taper and cover.
  dose(e: DamageEvent, p: V3): number {
    const { spec, s, c, hx, hz } = this
    const a = e.from,
      b = e.to ?? a
    const r = Math.max(e.radius, e.endRadius)
    const high = spec.baseY + STOREY * Math.min(spec.floors, this.rank ? 2 : 1.5)
    if (
      Math.min(a.y, b.y) > high + r ||
      Math.max(a.y, b.y) < spec.baseY - r ||
      Math.min(a.x, b.x) > spec.x + this.dx + r ||
      Math.max(a.x, b.x) < spec.x - this.dx - r ||
      Math.min(a.z, b.z) > spec.z + this.dz + r ||
      Math.max(a.z, b.z) < spec.z - this.dz - r
    ) return 0
    set(p, spec.x, spec.baseY + STOREY, spec.z)
    for (let i = 0; i < (e.to ? 3 : 1); i++) {
      const t = e.to ? segmentT(a, b, p) : 0
      const x = a.x + (b.x - a.x) * t - spec.x
      const z = a.z + (b.z - a.z) * t - spec.z
      const u = clamp(x * c + z * s, -hx, hx)
      const v = clamp(z * c - x * s, -hz, hz)
      set(
        p,
        spec.x + u * c - v * s,
        clamp(a.y + (b.y - a.y) * t, spec.baseY, high),
        spec.z + u * s + v * c,
      )
    }
    return e.amount * damageWeight(e, p)
  }
}

// Bond buildings sharing any part of a sample, even a thin rotated corner.
// Otherwise a whole stack of windows could belong to the opposite street.
function bond(sites: Service[], a: Bus, b: Bus): void {
  if (a === b) return
  if (a.main.rank < b.main.rank || (a.main.rank === b.main.rank && a.load < b.load)) {
    const swap = a
    a = b
    b = swap
  }
  a.load += b.load
  for (const site of sites) if (site.bus === b) site.bus = a
}

function wire(sites: Service[], owner: (Service | undefined)[]): Bus[] {
  const distance = new Float32Array(SIZE).fill(REACH)
  for (const site of sites) {
    const { spec, c, s, hx, hz, dx, dz } = site
    const pad = FEED_STEP / 2 + 0.5
    const localPad = pad * (Math.abs(c) + Math.abs(s))
    const left = Math.max(0, Math.floor((spec.x - dx - REACH) / FEED_STEP + HALF))
    const top = Math.max(0, Math.floor((spec.z - dz - REACH) / FEED_STEP + HALF))
    const right = Math.min(FEED_SIDE, Math.ceil((spec.x + dx + REACH) / FEED_STEP + HALF))
    const bottom = Math.min(FEED_SIDE, Math.ceil((spec.z + dz + REACH) / FEED_STEP + HALF))
    for (let iz = top; iz < bottom; iz++) {
      const z = (iz + 0.5 - HALF) * FEED_STEP - spec.z
      for (let ix = left; ix < right; ix++) {
        const x = (ix + 0.5 - HALF) * FEED_STEP - spec.x
        const u = Math.abs(x * c + z * s) - hx,
          v = Math.abs(z * c - x * s) - hz
        const k = ix + iz * FEED_SIDE
        const occupied =
          u < localPad && v < localPad && Math.abs(x) < dx + pad && Math.abs(z) < dz + pad
        const d = occupied ? -1 : Math.sqrt(Math.max(0, u) ** 2 + Math.max(0, v) ** 2)
        if (occupied && distance[k] < 0) bond(sites, site.bus, owner[k]!.bus)
        if (d >= distance[k]) continue
        distance[k] = d
        owner[k] = site
      }
    }
  }

  // Street lights take the nearest service. Only territories sharing an
  // edge can transfer load; the shortest corridor sets the relay grading.
  const join = (k: number, j: number, bus: Bus) => {
    const other = owner[j]?.bus
    if (!other || other === bus) return
    const delay = 10 + Math.round(0.17 * (FEED_STEP + distance[k] + distance[j]))
    bus.link(other, delay)
    other.link(bus, delay)
  }
  const buses: Bus[] = []
  for (let k = 0; k < SIZE; k++) {
    const bus = owner[k]?.bus
    if (!bus) continue
    if (!bus.cells.length) buses.push(bus)
    bus.cells.push(k)
    if (k % FEED_SIDE) join(k, k - 1, bus)
    if (k >= FEED_SIDE) join(k, k - FEED_SIDE, bus)
  }
  for (const site of sites) site.bus.members.push(site)
  return buses
}

class Arc {
  readonly head = v3()
  readonly foot = v3()
  readonly fork = v3()
  readonly lift = v3()
  tracking = false
  tick = -Infinity
  seed = 0
  scale = 0
}

export class Feeders implements DamageReceiver {
  private readonly sites: Service[] = []
  private readonly owner = new Array<Service | undefined>(SIZE)
  private readonly buses: Bus[]
  private readonly reached: Bus[] = []
  private readonly sample = v3()
  private readonly discharge = {
    kind: 'blast' as const,
    source: 0,
    from: this.sample,
    amount: 0,
    impulse: 0,
    radius: 0,
    groundCoupling: 0,
    playerLimit: 0,
  }
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly hit = new RayHit()
  private readonly arcs = Array.from({ length: 8 }, () => new Arc())
  private readonly a = v3()
  private readonly b = v3()
  private readonly split = v3()
  private readonly last = { tick: 0, id: 0, x: 0, z: 0 }
  private field?: Uint8Array
  private cursor = 0
  private faults = 0
  private switching = false

  constructor(private readonly w: World) {
    for (const spec of w.structures.buildings) {
      if (spec.style !== 'bridge') this.sites.push(new Service(spec))
    }
    this.buses = wire(this.sites, this.owner)
  }

  get voltage(): Uint8Array | undefined {
    return this.field
  }

  // The lamp's feed is the very same cell that supplies its light. The
  // pole is a shunt to earth, not a direct hit on the utility transformer.
  tap(lamp: V3, socket: V3, strength: number, cause: DamageCause): boolean {
    const x = Math.floor(lamp.x / FEED_STEP + HALF), z = Math.floor(lamp.z / FEED_STEP + HALF)
    if (x < 0 || x >= FEED_SIDE || z < 0 || z >= FEED_SIDE) return false
    const site = this.owner[x + z * FEED_SIDE]
    if (!site) return false
    const run = Math.hypot(site.spec.x - socket.x, site.spec.z - socket.z)
    const load = strength * site.bus.volts / (255 * (1 + 0.014 * run))
    if (load < 0.26) return false
    copy(socket, this.sample)
    return this.trip(site, load, cause, true)
  }

  // Only the original, still bonded frame can feed the service. A loose
  // compound cannot conduct back home, even directly over its old parcel.
  surge(id: number, at: Readonly<V3>, strength: number, cause: DamageCause): boolean {
    for (const site of this.sites) {
      if (site.spec.id !== id) continue
      const { bus, c, s } = site
      if (!bus.cells.length || bus.locked || !bus.volts || bus.start <= this.w.tick) return false
      // Recover the struck face, not the nominal roof. The short sweeps
      // straddle a deck, post or infill even in a partially stripped bay.
      const { ray, hit, w } = this
      ray.range = 0.44
      for (let axis = 0; axis < 3; axis++) {
        const dx = axis === 0 ? 0 : axis === 1 ? c : -s
        const dy = axis === 0 ? 1 : 0
        const dz = axis === 0 ? 0 : axis === 1 ? s : c
        for (let sign = 1; sign >= -1; sign -= 2) {
          set(ray.direction, -dx * sign, -dy * sign, -dz * sign)
          madd(at, ray.direction, -ray.range * 0.5, ray.origin)
          if (!w.raycast(ray, hit, 'architecture') || hit.id !== id || !hit.distance) continue
          copy(at, this.sample)
          if (!this.trip(site, strength, cause, true)) return false
          this.track(site, at, hit.normal, strength)
          return true
        }
      }
      return false
    }
    return false
  }

  applyDamage(e: DamageEvent, _damage: DamageSink): void {
    // A fire's afterburn, unit death and this network's own discharges are
    // not new weapon contacts. They can still bring down a real foundation.
    const w: World & { readonly rival?: { readonly id: number } | null } = this.w
    if (e.parentId || (e.source !== PLAYER_ID && e.source !== w.rival?.id)) return
    const hot = e.kind === 'thermal' || e.kind === 'beam'
    if (hot ? e.amount < 1 : (e.kind !== 'blast' && e.kind !== 'kinetic') || e.amount < 75) return
    for (const site of this.sites) {
      const bus = site.bus
      if (bus.locked) continue
      const dose = site.dose(e, this.sample)
      if (dose < (hot ? 0.8 : 75)) continue
      let load = dose / (site.rank ? 86 : 103)
      if (hot) {
        // Integrate delivered heat, cooling only when the next real contact
        // arrives. A single glancing tongue can't trip on a later idle tick.
        site.heat = Math.max(0, site.heat - (w.tick - site.heated) * 0.54) + dose
        site.heated = w.tick
        load = site.heat / (site.rank ? 17 : 23)
      }
      if (load < 1) continue
      site.heat = 0
      if (bus.fault && w.tick < bus.restore) {
        bus.restore = Math.max(bus.restore, w.tick + 2 / STEP)
        continue
      }
      this.trip(site, load, e)
    }
  }

  private trip(site: Service, load: number, e?: DamageCause, stroke = false): boolean {
    if (!this.shed(site, load, stroke)) return false
    const { tick } = this.w
    const root = site.bus
    root.fault = site
    if (e) {
      copy(this.sample, root.contact)
      root.cause.id = e.id
      root.cause.instigator = e.instigator
    } else {
      set(root.contact, site.spec.x, site.spec.baseY, site.spec.z)
      root.cause.id = 0
      root.cause.instigator = site.spec.id
    }
    this.last.tick = tick
    this.last.id = site.spec.id
    this.last.x = root.contact.x
    this.last.z = root.contact.z
    this.faults++
    this.field ??= new Uint8Array(SIZE).fill(255)
    return true
  }

  // Grade protection by cable run and the size of the lost supply. Only
  // traverse a live tie once, along its earliest route. Longer routes run
  // out of overload margin; the outer switches close first on the return.
  private shed(site: Service, load: number, stroke = false): boolean {
    const { tick } = this.w
    const root = site.bus
    const margin = stroke
      ? Math.round(5 + load * (14 + site.rank * 5))
      : 25 + site.rank * 6 + Math.round(8 * Math.min(1, load - 1))
    if (stroke && !root.live(this.w)) return false
    const reached = this.reached
    this.switching = true
    root.travel = 0
    reached.push(root)
    for (let i = 0; i < reached.length; i++) {
      let first = i
      for (let j = i + 1; j < reached.length; j++) {
        if (reached[j].travel < reached[first].travel) first = j
      }
      const next = reached[first]
      reached[first] = reached[i]
      reached[i] = next
      const cost = next.travel
      const start = tick + cost
      if (tick >= next.restore || start < next.start) {
        // A second fault on an isolated spur must not relight it, even
        // briefly, or spend charge that the first breaker already vented.
        next.supply = next.volts
        next.surge = stroke ? load * (1 - (0.65 * cost) / margin) : 0
        next.start = start
        if (next !== root) {
          next.fault = undefined
          if (!stroke) set(next.contact, site.spec.x, site.spec.baseY, site.spec.z)
        }
      }
      const pickup = Math.min(30, Math.round(next.load / 16))
      next.restore = Math.max(next.restore, tick + 2.5 / STEP + 3 * (margin - cost) + pickup)
      for (const { next: to, delay } of next.ties) {
        const arrival = cost + delay
        if (to.locked || arrival > margin || arrival >= to.travel) continue
        if (stroke) {
          if (tick + arrival >= to.start || (to.travel === Infinity && !to.live(this.w))) continue
          const upstream = next === root ? site.spec : next.main.spec
          set(to.contact, upstream.x, upstream.baseY, upstream.z)
        }
        if (to.travel === Infinity) reached.push(to)
        to.travel = arrival
      }
    }
    for (const bus of reached) bus.travel = Infinity
    reached.length = 0
    return true
  }

  step(): void {
    const { tick } = this.w
    // Stagger the fixed-deck audit. Loss may occur well after the strike,
    // including settlement under a neighbouring collapse with no new input.
    for (let i = tick & 7; i < this.sites.length; i += 8) {
      const site = this.sites[i]
      const bus = site.bus
      if (bus.locked || !site.broken(this.w)) continue
      bus.locked = true
      // If a short becomes a physical break, grade the new loss through
      // the surviving ties without a second discharge or a new attacker.
      if (bus.fault && tick < bus.restore) this.shed(site, 2)
      else this.trip(site, 2)
    }
    if (!this.switching) return
    this.switching = false
    for (const bus of this.buses) {
      if (bus.start === Infinity) continue
      const age = tick - bus.start
      const restart = tick - bus.restore
      if (age === OPEN && bus.volts) this.open(bus)
      if (restart >= RESTART || (bus.locked && age >= SAG.length)) {
        bus.start = Infinity
        bus.fault = undefined
      } else this.switching = true
      if (age < 0) continue
      let volts = 0
      if (age < SAG.length) volts = Math.round((SAG[age] * bus.supply) / 255)
      else if (restart >= 0) {
        const rise = smoothstep(0, RESTART, restart)
        volts = Math.round(bus.backup() * rise * (restart === 12 || restart === 13 ? 0.52 : 1))
      }
      if (bus.volts === volts) continue
      bus.volts = volts
      for (const k of bus.cells) this.field![k] = volts
    }
  }

  private arc(id: number, scale: number, tracking: boolean): Arc {
    const arc = this.arcs[this.cursor]
    this.cursor = (this.cursor + 1) % this.arcs.length
    arc.tick = this.w.tick
    arc.seed = hash32(id ^ arc.tick)
    arc.scale = scale
    arc.tracking = tracking
    return arc
  }

  // Short surface flashover at the attachment. Current travels inside the
  // bonded frame to the breaker; never draw a free-air bolt across town.
  private track(site: Service, at: Readonly<V3>, normal: V3, strength: number): void {
    const { spec, c, s } = site
    const arc = this.arc(spec.id, strength, true)
    copy(at, arc.head)
    const n = copy(normal, arc.lift)
    const horizontal = Math.abs(n.y) > 0.5
    const { ray, hit, w } = this
    set(ray.direction, -n.x, -n.y, -n.z)
    ray.range = 0.9
    for (let i = 0; i < 2; i++) {
      const end = i ? arc.fork : arc.foot
      const tangent = this.a
      if (horizontal) set(tangent, i ? -s : c, 0, i ? c : s)
      else if (i) set(tangent, -n.z, 0, n.x)
      else set(tangent, 0, at.y < spec.baseY + 1 ? 1 : -1, 0)
      const inward = (spec.x - at.x) * tangent.x + (spec.z - at.z) * tangent.z
      const sign = inward < 0 ? -1 : 1
      madd(at, tangent, (i ? 1.5 : 2.6) * strength * sign, end)
      madd(end, n, 0.5, ray.origin)
      if (w.raycast(ray, hit, 'architecture') && hit.id === spec.id) copy(hit.point, end)
      else {
        // The neighbouring panel is gone: leave only a short corona tip.
        madd(at, tangent, 0.4 * sign, end)
        madd(end, n, 0.3, end)
      }
    }
    w.effects.flash(at, ARC, 5 + strength * 3, 8 * strength, 0.09)
    w.effects.burst('sparks', at, strength, n)
  }

  private open(bus: Bus): void {
    const w = this.w
    const { spec, hx, hz, c, s, rank } = bus.fault ?? bus.main
    const x = bus.contact.x - spec.x,
      z = bus.contact.z - spec.z
    let u = x * c + z * s,
      v = z * c - x * s
    const side = Math.abs(u) - hx > Math.abs(v) - hz
    const sign = (side ? u : v) < 0 ? -1 : 1
    u = side ? sign * hx : clamp(u, 1 - hx, hx - 1)
    v = side ? clamp(v, 1 - hz, hz - 1) : sign * hz
    const nx = sign * (side ? c : -s),
      nz = sign * (side ? s : c)
    const px = spec.x + u * c - v * s,
      pz = spec.z + u * s + v * c
    const charge = (((bus.fault ? 1 : 0.57) + rank * 0.12) * bus.supply) / 255
    const arc = this.arc(spec.id, charge * (bus.surge || 1), false)
    const { head, foot, fork, scale } = arc
    set(arc.lift, 0, 1, 0)
    const span = bus.surge ? 1.4 + scale * 1.6 : 1.9 + scale * 2.8
    const ground = w.terrain.height(px, pz)
    // Terminate on surviving steel, not the nominal face of a fallen bay.
    const ray = this.ray
    const terminal = bus.surge ? spec.baseY + STOREY - 0.12 : ground + 2.5 + 3 * scale
    set(ray.origin, px + nx * span, terminal, pz + nz * span)
    set(ray.direction, -nx, 0, -nz)
    ray.range = span + BAY / 2
    const attached = w.raycast(ray, this.hit, 'architecture') && this.hit.id === spec.id
    if (attached) copy(this.hit.point, head)
    else set(head, px, ground + 0.3, pz)
    set(foot, px + nx * span - nz * 1.8, 0, pz + nz * span + nx * 1.8)
    set(fork, px + nx * 1.6 + nz * span, 0, pz + nz * 1.6 - nx * span)
    foot.y = Math.max(w.terrain.height(foot.x, foot.z), waterLevel(w, foot.x, foot.z)) + 0.08
    fork.y = Math.max(w.terrain.height(fork.x, fork.z), waterLevel(w, fork.x, fork.z)) + 0.08
    const at = set(this.sample, px + nx * 1.4, 0, pz + nz * 1.4)
    at.y = w.terrain.height(at.x, at.z) + 1.7
    const level = waterLevel(w, at.x, at.z)
    const wet = level >= at.y
    if (wet) {
      arc.scale = 0
      at.y = level
    }
    if (bus.surge) {
      // Flash at the steel service head, washing the first bays just as
      // the room lights cut. A submerged or missing panel vents below.
      const light = attached && !wet
        ? set(this.b, head.x + 0.6 * nx, head.y, head.z + 0.6 * nz) : at
      w.effects.flash(light, ARC, 6 + 8 * scale, 5 + 21 * scale, 0.12)
    } else w.effects.flash(at, ARC, 12 + 18 * scale, 6 + 29 * scale * scale, 0.17)
    w.effects.burst(wet ? 'steam' : 'sparks', at, 2.4 * scale, set(this.a, nx, 1.65, nz))
    w.effects.sound('rebar', at, 0.68 * scale, 1.56 - rank * 0.1)
    if (!bus.fault) return
    w.effects.sound('chain', at, 0.84, 1.35)
    // Stored charge vents once at the damaged transformer. Transfer impulse
    // to exposed loose material without a fuel ignition, HP hit or crater.
    const discharge = this.discharge
    discharge.source = spec.id
    discharge.impulse = 14 * scale
    discharge.radius = 5 + 2 * scale
    w.damage.enqueue(discharge, bus.cause)
  }

  draw(frame: DrawFrame): void {
    if (!this.field) return
    for (const arc of this.arcs) {
      const age = this.w.tick - arc.tick
      if (age >= 10 || !arc.scale) continue
      const seed = arc.seed ^ ((age >> 1) * 271)
      const flux = arc.scale * (arc.tracking ? strokeFlux(age) : (1 - age / 10) ** 2)
      if (flux < 0.08) continue
      this.channel(frame, arc.head, arc.foot, arc.lift, seed, flux, 7)
      if (flux > 0.16) this.channel(frame, this.split, arc.fork, arc.lift, seed ^ 717, flux * 0.56, 4)
    }
  }

  // Tracer cylinders provide the same depth test and smoke extinction as
  // weapon fire. Jitter is tick-addressed: duplicate draws consume no RNG.
  private channel(
    frame: DrawFrame,
    from: V3,
    to: V3,
    lift: V3,
    seed: number,
    flux: number,
    count: number,
  ): void {
    let a = copy(from, this.a),
      b = this.b
    for (let i = 1; i <= count; i++) {
      const t = i / count
      const noise = hash32(seed + i)
      const bow = t * (1 - t)
      const rise = 1.1 + (noise >>> 24) * 0.005
      b.x = from.x + (to.x - from.x) * t + bow * (lift.x * rise + ((noise & 255) - 128) * 0.007)
      b.y = from.y + (to.y - from.y) * t + bow * (lift.y * rise + (((noise >>> 8) & 255) - 128) * 0.007)
      b.z = from.z + (to.z - from.z) * t + bow * (lift.z * rise + (((noise >>> 16) & 255) - 128) * 0.007)
      const width = Math.min(0.16, 0.045 + flux * (0.082 - 0.023 * t))
      frame.beams.add(a, b, width, ARC_TINT, Math.min(6, 0.5 + 4 * flux))
      if (i === 3 && count === 7) copy(b, this.split)
      const swap = a
      a = b
      b = swap
    }
  }

  snapshot() {
    const districts = this.buses
      .filter((b) => b.volts < 255)
      .map((b) => ({ id: b.main.spec.id, volts: b.volts, locked: b.locked }))
    const p = this.w.player.position
    const sites = this.sites.filter((s) => s.rank && !s.bus.locked).map((s) => s.spec)
    sites.sort(
      (a, b) =>
        (a.x - p.x) ** 2 + (a.z - p.z) ** 2 - (b.x - p.x) ** 2 - (b.z - p.z) ** 2,
    )
    return {
      faults: this.faults,
      source: this.faults ? { ...this.last } : null,
      active: districts.length,
      districts,
      sites: sites.slice(0, 3).map(({ id, style, x, z, baseY }) => ({
        id,
        style,
        x,
        y: baseY + STOREY,
        z,
      })),
    }
  }
}
