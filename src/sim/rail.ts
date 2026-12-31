import { northStop, railX, southStop } from '../city/freight-line'
import { damageWeight, segmentDistanceSq } from '../core/damage'
import { clamp, copy, cross, distanceSq, dot, length, scale, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { deckTop, gauge } from '../core/rail-stock'
import type { Railway } from '../core/rail-stock'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { PLAYER_ID, STEP } from '../core/world'
import type { BodyView, DamageCause, DamageEvent, DamageReceiver, DamageSink, Ray, RayHit, RaySource } from '../core/world'
import type { Slice } from '../play/slice'
import { interceptedImpulse } from './blast'
import { TUNING } from './combat'
import { Crossings } from './crossing'
import type { Volume } from './hulls'
import { Consist } from './rail-consist'
import type { Wagon } from './rail-consist'
import { RailContact, RailHull } from './rail-contact'
import type { Obstacle } from './rail-contact'
import { Release } from './rail-wreck'
import type { Traffic } from './traffic'

// One common right of way. The line can bear vertical and side loads only
// while the actual wheel contacts fit the grade; there is no capture radius
// to snap a torn-off body or its payload back onto the rails.
export class Rail implements Railway, RaySource, DamageReceiver {
  private readonly motive: Consist
  private readonly gates: Crossings
  private readonly release: Release
  readonly hulls: readonly RailHull[]
  private readonly solver = new RailContact()
  private readonly lever = v3()
  private readonly torque = v3()
  private readonly point = v3()
  private readonly outward = v3()
  private readonly push = v3()
  private readonly track = v3()
  private readonly bed = new Map<number, { id: number; instigator: number }>()
  private active!: Wagon
  private struck = 0
  private closing = 0
  private mass = 0
  private limb = false

  constructor(private readonly w: Slice, private readonly traffic: Traffic, particles: ParticleQueue) {
    this.motive = new Consist(w, particles)
    this.hulls = this.motive.cars.map(c => new RailHull(c))
    this.release = new Release(w, w.rubble)
    this.gates = new Crossings(w)
    this.gates.step(this.cars)
  }

  get cars() { return this.motive.cars }
  get crossings() { return this.gates.crossings }
  get wreck() { return this.release.wreck }

  nearby(center: V3, radius: number, visit: (body: BodyView) => void): void {
    if (center.x < -20 - radius || center.x > 13 + radius) return
    for (const c of this.cars) {
      if (c.alive && distanceSq(c.position, center) <= (c.radius + radius) ** 2) visit(c)
    }
  }

  trace(ray: Ray, nearest: RayHit): void {
    const x = ray.origin.x, dx = ray.direction.x * nearest.distance
    if (Math.min(x, x + dx) > 15 || Math.max(x, x + dx) < -22) return
    this.gates.trace(ray, nearest)
    for (const hull of this.hulls) this.solver.trace(hull, ray, nearest)
  }

  private derail(c: Wagon, at: V3, impulse: V3, work: number, onLoad: boolean): void {
    c.alive = false
    this.motive.sever(c)
    const behind = this.cars[c.index + 1]
    if (behind) this.motive.sever(behind)
    this.release.break(c, at, impulse, work, onLoad)
  }

  // A falling floor has already paid for one particular contact. Routing
  // that impulse back through a radial wave would hit adjacent cars too.
  strike(hull: RailHull, at: V3, j: V3, work: number, cause: DamageCause): void {
    const c = hull.car
    if (!c.alive) return
    c.cause.id = cause.id
    c.cause.instigator = cause.instigator
    this.receive(c, at, j, Math.min(140, Math.sqrt(work) * 1.41), work)
  }

  private receive(c: Wagon, at: V3, j: V3, damage: number, work: number): void {
    const { axes, mass } = c
    const lateral = dot(j, axes[0]), lift = dot(j, axes[1]), traction = dot(j, axes[2])
    // About the outside rail. Work to lift the inboard flange is modest
    // compared with overturning the whole car around the same contact.
    const r = sub(at, c.position, this.lever)
    const roll = dot(cross(r, j, this.torque), axes[2]) - c.half.y * lateral
    const light = Math.abs(lateral) + 0.58 * Math.abs(roll) / c.half.y + Math.max(0, lift)
    const compression = Math.max(0, -lift) / mass
    // Saddles and corner locks carry the payload, not the tare of
    // the car below them. Rail reactions still see the entire wagon.
    // Keep a point on the shared deck plane on the frame after rotation.
    const bearing = c.load && dot(r, axes[1]) > deckTop - c.half.y + 1e-6 ? c.load : undefined
    c.wear += damage / (56 + 0.64 * (bearing?.mass ?? mass)) + Math.max(0, compression - 1.7) * 0.29
    if (light > 1.96 * mass || Math.abs(traction) > 7.8 * mass || c.wear >= 1 ||
        c.heat > (c.fuel ? 31 : 72)) {
      this.derail(c, at, j, work, !!bearing)
      return
    }
    // The moving train carries a surviving axial impulse into its buffers;
    // lateral reaction goes into the gauge and is not saved for later.
    c.speed += traction / mass
    scale(axes[2], c.speed, c.velocity)
    if (light > mass * 0.45 || c.wear > 0.52 || c.heat > 15) this.motive.brake()
    if (light > mass * 0.22 && this.w.tick - c.lastTouch > 7)
      this.w.effects.burst('sparks', at, Math.min(1.2, light / mass), j)
  }

  private damageBed(e: DamageEvent): void {
    // Remember the cause, not a presumed break. Only the subsequently
    // solved ground heights beneath the wheels can take away their support.
    if (e.groundCoupling === 0 || e.amount < 12 || e.kind === 'thermal') return
    const end = e.to ?? e.from, r = Math.max(e.radius, e.endRadius)
    const lo = Math.max(northStop, Math.floor(Math.min(e.from.z, end.z) - r))
    const hi = Math.min(southStop, Math.ceil(Math.max(e.from.z, end.z) + r))
    for (let z = lo; z <= hi; z++) {
      const p = set(this.track, railX(z), 0, z)
      if (segmentDistanceSq(e.from, end, p) > (r + gauge / 2) ** 2 || !damageWeight(e, p, gauge / 2)) continue
      const cause = this.bed.get(z) ?? { id: 0, instigator: 0 }
      cause.id = e.id
      cause.instigator = e.instigator
      this.bed.set(z, cause)
    }
  }

  applyDamage(e: DamageEvent, sink: DamageSink): void {
    if (!e.impulse && !e.amount) return
    for (const fuel of this.release.fuel) fuel.receive(e)
    const end = e.to ?? e.from, r = Math.max(e.radius, e.endRadius)
    if (Math.min(e.from.x, end.x) > 15 + r || Math.max(e.from.x, end.x) < -22 - r) return
    this.gates.applyDamage(e, sink)
    this.damageBed(e)
    // Collapse transfers use the explicit floor/stock contact in strike.
    // Their radial skirt can still wash out the bed or knock down a gate.
    if (e.kind === 'kinetic' && this.w.structures.isImpact(e.id)) return
    for (const hull of this.hulls) {
      const c = hull.car
      if (!c.alive || c.id === e.source || (e.bearingId !== undefined && e.bearingId !== c.id)) continue
      const weight = this.solver.weight(hull, e)
      if (!weight) continue
      const { at, impulse: j } = this.solver
      const h = c.half
      const load = length(j)
      if (load) {
        const max = e.kind === 'blast' && !e.to
          ? interceptedImpulse(j, c.axes, h.x, h.y, h.z) : load
        scale(j, Math.min(max, load, 21 * c.mass) / load, j)
      }
      const amount = e.amount * weight
      c.cause.id = e.id
      c.cause.instigator = e.instigator
      const hot = e.kind === 'thermal' || e.kind === 'beam'
      if (hot || e.kind === 'blast') {
        const prev = c.heat
        c.heat += (hot ? 1 : 0.45) * amount
        if (c.fuel && prev < 14 && c.heat >= 14) this.w.effects.burst('fire', at, 0.7)
      }
      // A prescribed external impulse has no independent work limit;
      // transferred impacts arrive with the striker's remaining budget.
      const work = e.bearingWork ?? Infinity
      this.receive(c, at, j, hot || e.kind === 'roar' ? 0 : amount, work)
    }
  }

  private bedFailure(c: Wagon, p: V3): boolean {
    for (let side = -1; side <= 1; side += 2) {
      const x = p.x + side * gauge / 2, z = p.z
      const y = this.w.terrain.height(x, z)
      if (Math.abs(y) < 0.19) continue
      const cause = this.bed.get(Math.round(z))
      if (cause) {
        c.cause.id = cause.id
        c.cause.instigator = cause.instigator
      }
      // A berm arrests the wheel; over a hole the same velocity simply
      // continues until the free body finds a real supporting surface.
      const lost = y > 0 ? clamp(y * 0.6, 0.05, 0.48) : 0
      const j = scale(c.velocity, -lost * c.mass, this.push)
      this.derail(c, set(this.track, x, p.y, z), j,
        0.5 * c.mass * c.speed ** 2 * lost * (2 - lost), false)
      return true
    }
    return false
  }

  private candidate(id: number, mass: number, velocity: V3, limb = false, debris = false): void {
    const { normal, at } = this.solver
    const c = this.active
    const incident = dot(c.velocity, normal)
    const relative = incident - dot(velocity, normal)
    if (relative <= this.closing || relative < 0.42) return
    // A running foot, thrown plate or falling fragment already owns its
    // closing pass in Pilot or Rubble. Only the arriving consist can start
    // an independent hit against a slower skin here.
    if ((limb || debris) && (incident <= 0 || incident < relative * 0.5)) return
    if (c.contact === id && this.w.tick - c.lastTouch <= 8) return
    this.struck = id
    this.closing = relative
    this.mass = mass
    this.limb = limb
    copy(at, this.point)
    copy(normal, this.outward)
  }

  private readonly encounter = (b: BodyView): void => {
    if (b.kind !== 'car' && b.kind !== 'debris') return
    const c = this.active
    if (b.mass < 0.16 || distanceSq(b.position, c.position) > (b.radius + c.radius) ** 2) return
    const box = b as Obstacle
    if (!this.solver.box(c, box)) return
    this.candidate(b.id, b.mass, b.velocity, false, b.kind === 'debris')
  }

  private meetTitan(hull: RailHull, volumes: readonly Volume[], id: number, mass: number): void {
    for (const v of volumes) {
      if (v.center.y - v.radius > this.active.height + 0.4) continue
      if (!this.solver.sphere(hull, v.center, v.radius)) continue
      this.candidate(id, mass, v.velocity, true)
    }
  }

  private advance(hull: RailHull): void {
    const { w } = this
    const c = hull.car
    if (!c.alive) return
    for (const truck of c.trucks) if (this.bedFailure(c, truck.a) || this.bedFailure(c, truck.b)) return
    if (c.heat) c.heat = Math.max(0, c.heat - STEP * (w.options.light === 'storm' ? 3.2 : 1.3))
    this.active = c
    this.closing = 0
    this.struck = 0
    const p = c.position
    this.traffic.nearby(p, c.radius, this.encounter)
    if (w.rubble.count) w.rubble.nearby(p, c.radius, this.encounter)
    if (w.pilot && distanceSq(p, w.player.position) < 110 ** 2)
      this.meetTitan(hull, w.pilot.volumes, PLAYER_ID, w.pilot.body.mass)
    if (w.rival && distanceSq(p, w.rival.player.position) < 110 ** 2)
      this.meetTitan(hull, w.rival.volumes, w.rival.id, TUNING[w.rival.titan].mass)
    if (!this.struck) return
    const { closing, point, outward, mass, limb } = this
    const speed = Math.min(36, closing)
    const j = speed / (1 / c.mass + 1 / mass)
    const work = 0.5 * j * speed
    const amount = Math.min(140, Math.sqrt(work) * 1.41)
    c.contact = this.struck
    c.lastTouch = w.tick
    if (work > 8) this.motive.brake()
    const id = w.damage.enqueue({ source: c.id, kind: 'kinetic', from: point, direction: outward,
      radius: 0.88, impulse: j, amount, playerLimit: limb ? Math.min(9, work * 0.005) : 0,
      groundCoupling: 0 }, c.cause.id ? c.cause : undefined)
    c.cause.id = id
    if (!c.cause.instigator) c.cause.instigator = c.id
    this.receive(c, point, scale(outward, -j, this.push), amount, work)
    if (c.alive && work > 8) {
      w.effects.burst('sparks', point, Math.min(1.6, Math.sqrt(work) * 0.055), outward)
      w.effects.sound('crash', point, Math.min(1.3, Math.sqrt(work) * 0.095), 0.84)
    }
  }

  step(): void {
    this.motive.step()
    for (const hull of this.hulls) this.advance(hull)
    for (const f of this.release.fuel) f.step(this.w)
    this.gates.step(this.cars)
  }

  draw(frame: DrawFrame): void {
    this.motive.draw(frame)
    this.gates.draw(frame)
  }

  snapshot() {
    const e = this.wreck
    return {
      cars: this.cars.map(c => ({ id: c.id, role: c.role, position: copy(c.position),
        velocity: copy(c.velocity), mass: c.mass, heat: c.heat, alive: c.alive,
        braking: c.braking, speed: c.speed, attached: c.attached, s: c.s, wear: c.wear })),
      crossings: this.crossings.map(c => ({ z: c.z, x: c.x, arm: c.arm, active: c.active,
        occupied: c.occupied, distance: c.distance })),
      wreck: e && { ...e, axis: copy(e.axis), at: copy(e.at), velocity: copy(e.velocity) },
      fuel: this.release.fuel.map(f => f.snapshot()),
    }
  }
}
