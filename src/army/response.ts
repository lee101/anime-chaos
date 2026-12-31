import { axisAngle, copy, lerp, madd, quat, quatMul, v3, yawQuat } from '../core/math'
import type { V3 } from '../core/math'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import type { BodyView, DamageEvent, DamageSink, Ray, RayHit, World } from '../core/world'
import type { Road } from '../city/streets'
import { Unit } from './squad'
import type { CombatBody, ResponseContext, UnitKind } from './squad'
import { Patrol } from './patrol'
import { Wings } from './wings'
import { Mission } from './mission'
import { Hulls } from './hulls'
import { Rockets } from './rockets'
import { Wrecks } from './wrecks'
import { Bastion } from './bastion'
import { drawFleet } from './fleet'
import { STEP } from '../core/world'

const X = v3(1, 0, 0),
  Z = v3(0, 0, 1)

// Only this owner can add or retire a military vehicle. AI steers live
// vehicles; the exact same body and velocity continue into the crash.
export class Response implements CombatBody, ResponseContext {
  readonly mission: Mission
  readonly units: Unit[] = []
  readonly wings: Wings
  readonly rockets: Rockets
  readonly bastion: Bastion
  private readonly patrol: Patrol
  private readonly bodies: Hulls
  private readonly wrecks: Wrecks
  private readonly temp = quat()

  constructor(
    readonly world: World,
    roads: readonly Road[],
    particles: ParticleQueue,
  ) {
    this.mission = new Mission(world)
    this.rockets = new Rockets(world, particles)
    this.bodies = new Hulls(this)
    this.wrecks = new Wrecks(this, particles)
    this.patrol = new Patrol(this, roads)
    this.wings = new Wings(this)
    this.bastion = new Bastion(this)
  }

  craneRoad(out: { depth: number; tanks: number; police: number }): void {
    this.patrol.craneRoad(out)
  }

  deploy(kind: UnitKind, at: Readonly<V3>, yaw: number): Unit {
    const u = new Unit(kind, this.world.allocateId())
    copy(at, u.position)
    u.yaw = yaw
    u.entered = this.world.tick
    yawQuat(yaw, u.orientation)
    this.units.push(u)
    return u
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    this.mission.nearby(center, radius, visit)
    this.bodies.nearby(center, radius, visit)
    this.rockets.nearby(center, radius, visit)
  }

  trace(ray: Ray, nearest: RayHit): void {
    this.mission.trace(ray, nearest)
    this.bodies.trace(ray, nearest)
    this.rockets.trace(ray, nearest)
  }

  applyDamage(event: DamageEvent, sink: DamageSink): void {
    this.mission.applyDamage(event, sink)
    this.bodies.applyDamage(event, sink)
    this.rockets.applyDamage(event, sink)
  }

  // The array is silent, but aircraft that survived its collapse still
  // have momentum. They break off over the sea instead of hanging there.
  private standDown(): void {
    const phase = this.world.run.phase
    const withdrawing = phase === 'victory' || phase === 'roam'
    const deck = this.deck?.position ?? this.bastion.unit?.position
    for (const u of this.units) {
      if (u.hp <= 0) continue
      if (u.kind === 'police' || u.kind === 'tank') {
        u.velocity.x = u.velocity.y = u.velocity.z = 0
        u.throttle = 0
        continue
      }
      if (u.kind === 'bastion') continue
      u.mode = 'escape'
      if (withdrawing) this.wings.withdraw(u, deck)
      else {
        // The array survived: finish the flyby on the original heading.
        const jet = u.kind === 'jet'
        const speed = jet ? 110 : 43
        u.pitch = lerp(u.pitch, jet ? 0.24 : 0.04, 0.036)
        u.roll *= 0.95
        u.rotor += STEP * 27
        const v = u.velocity
        v.x = lerp(v.x, Math.sin(u.yaw) * speed, 0.032)
        v.y = lerp(v.y, jet ? 26 : 11, 0.048)
        v.z = lerp(v.z, -Math.cos(u.yaw) * speed, 0.032)
      }
      madd(u.position, u.velocity, STEP, u.position)
      if (u.position.x * u.position.x + u.position.z * u.position.z > 2500 * 2500) u.mode = 'scrap'
    }
  }

  step(): void {
    const { units, world } = this
    for (const u of units) {
      if (u.flash > 0) u.flash = Math.max(0, u.flash - STEP)
      if (u.hurt > 0) u.hurt = Math.max(0, u.hurt - STEP)
    }
    this.wrecks.before()
    if (world.run.phase === 'playing') {
      if (world.options.scene === 'play') {
        this.patrol.step()
        this.bastion.step()
      }
      this.wings.step()
    } else this.standDown()
    for (const u of units) {
      if (u.hp <= 0) continue
      const q = yawQuat(u.yaw, u.orientation)
      if (u.pitch) quatMul(q, axisAngle(X, u.pitch, this.temp), q)
      if (u.roll) quatMul(q, axisAngle(Z, u.roll, this.temp), q)
    }
    this.wrecks.after()
    this.rockets.step()
  }

  // One damage wave has completed, and the affected decks have either
  // transferred their loads or torn away. The objective test must come last.
  settle(): void {
    let n = 0
    for (const u of this.units) {
      if (u.hp <= 0 && u.mode !== 'fall' && u.mode !== 'scrap') this.wrecks.disable(u)
      if (u.mode !== 'scrap') this.units[n++] = u
    }
    this.units.length = n
    this.mission.step()
    if (this.world.run.phase !== 'playing' || !this.bastion.unit?.hp) this.bastion.battery.cease()
  }

  draw(frame: DrawFrame): void {
    this.mission.draw(frame)
    this.rockets.draw(frame)
    this.patrol.draw(frame)
    this.wings.draw(frame)
    drawFleet(frame, this.units, this.world.time)
    const ship = this.bastion.unit
    if (ship) this.bastion.battery.draw(frame, ship, this.world.tick)
  }

  get deck() {
    return this.wrecks.deck
  }

  snapshot() {
    const { mission, rockets, units, bastion } = this
    const { battery } = bastion
    const deck = this.deck
    return {
      tier: mission.tier,
      suppressed: bastion.suppressed,
      launched: bastion.launched,
      battery: {
        mode: battery.mode,
        lock: copy(battery.lock),
        started: battery.started,
        fireAt: battery.fireAt,
        primaryEnd: battery.primaryEnd,
        primaryDanger: battery.primaryDanger,
        follow:
          battery.noted < 0
            ? undefined
            : {
                lock: copy(battery.cross),
                announced: battery.noted,
                fireAt: battery.crossAt,
                expires: battery.crossEnd,
                danger: battery.crossDanger,
              },
        expires: battery.expires,
        radius: battery.radius,
        danger: battery.danger,
        shots: battery.shots,
        hits: battery.hits,
        escaped: battery.escaped,
      },
      wreck: deck && { position: copy(deck.position), landed: deck.landed },
      requested: mission.requested,
      objectiveBonus: mission.payout.bastion.points,
      relays: mission.relays.map((b) => ({
        key: b.key,
        site: b.site,
        hp: b.hp,
        maxHp: b.maxHp,
        position: copy(b.position),
      })),
      units: units.map((u) => ({
        id: u.id,
        kind: u.kind,
        position: copy(u.position),
        velocity: copy(u.velocity),
        yaw: u.yaw,
        pitch: u.pitch,
        roll: u.roll,
        hp: u.hp,
        maxHp: u.maxHp,
        mode: u.mode,
        entered: u.entered,
        flash: u.flash,
        owner: u.cause?.instigator,
      })),
      missiles: rockets.inbound.map((m) => ({
        id: m.id,
        source: m.source,
        position: copy(m.position),
        velocity: copy(m.velocity),
        heading: copy(m.heading),
        locked: m.locked,
      })),
    }
  }
}
