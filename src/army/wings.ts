import {
  TAU,
  add,
  angleDelta,
  axisAngle,
  clamp,
  copy,
  distance,
  forward,
  length,
  madd,
  normalize,
  quat,
  quatMul,
  rotate,
  scale,
  set,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { V3 } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { GRAVITY, RayHit, STEP } from '../core/world'
import type { World } from '../core/world'
import { Airspace, AttackRun } from './attack-run'
import { airLoad, Clearance, wreckLoad } from './crosswind'
import type { ResponseContext, Unit } from './squad'

const X = v3(1, 0, 0),
  Z = v3(0, 0, 1)
const CHIN = v3(0, -1, -3.6)
const MUZZLE = 1.1
const SHOT_SPEED = 435
const ROUND_TICKS = Math.round(0.1 / STEP)
const SHOT_RANGE = 195
const FIRE_INTERVAL = Math.round(5 / STEP)
const JET_INTERVAL = Math.round(9 / STEP)
const ADVANCE_DELAY = Math.round(7 / STEP)
const ROTOR_LEAD = Math.round(0.5 / STEP)

class Round {
  readonly origin = v3()
  readonly direction = v3()
  readonly velocity = v3()
  readonly tail = v3()
  ignore = -1
  range = 0
  left = 0
}

// The stream outlives the gunship. Ray starts at last tick's nose of the
// tracer, not at the moving weapon or beyond any foreground obstruction.
class Tracers {
  private readonly rounds = [new Round(), new Round(), new Round()]
  private readonly hit = new RayHit()
  private readonly contact = {
    kind: 'kinetic' as const,
    source: 0,
    from: this.hit.point,
    radius: 0.22,
    direction: v3(),
    amount: 4,
    impulse: 1.6,
    falloff: 'flat' as const,
  }
  private cursor = 0

  fire(world: World, u: Unit, pivot: V3, axis: V3): V3 {
    const round = this.rounds[this.cursor]
    this.cursor = (this.cursor + 1) % this.rounds.length
    madd(pivot, axis, MUZZLE, round.origin)
    scale(axis, SHOT_SPEED, round.velocity)
    round.ignore = u.id
    round.left = SHOT_RANGE
    u.flash = 0.064
    world.effects.flash(round.origin, 0xffc16a, 7, 4.2, u.flash)
    return round.origin
  }

  step(world: World): void {
    for (const r of this.rounds) {
      if (r.left <= 0) continue
      r.velocity.y -= GRAVITY * STEP
      const speed = length(r.velocity)
      scale(r.velocity, 1 / speed, r.direction)
      r.range = Math.min(r.left, speed * STEP)
      copy(r.origin, r.tail)
      if (world.raycast(r, this.hit)) {
        this.contact.source = r.ignore
        copy(r.direction, this.contact.direction)
        world.damage.enqueue(this.contact)
        world.effects.burst(
          this.hit.kind === 'water' ? 'splash' : 'sparks',
          this.hit.point,
          0.34,
          this.hit.normal,
        )
        r.left = 0
      } else {
        madd(r.origin, r.direction, r.range, r.origin)
        r.left -= r.range
      }
    }
  }

  draw(frame: DrawFrame): void {
    for (const r of this.rounds) {
      if (r.left <= 0) continue
      frame.dynamic.beamBetween(
        r.tail,
        r.origin,
        0.16,
        0xff9a38,
        Material.Metal,
        Shape.Cylinder,
        16,
      )
    }
  }
}

// Blade collective follows the commanded vertical load, including the loss
// of vertical thrust with bank. The existing flight law owns velocity.
function lift(u: Unit, acceleration: number): void {
  u.velocity.y += acceleration * STEP
  const normal = Math.cos(u.roll) * Math.cos(u.pitch)
  const demand = clamp((GRAVITY + acceleration) / (2.6 * GRAVITY * normal), 0, 1)
  u.flap += clamp(demand - u.flap, -3.4 * STEP, 3.4 * STEP)
}

class Gunship {
  private readonly clearance = new Clearance()
  private readonly body = quat()
  private readonly local = quat()
  private readonly pivot = v3()
  private readonly axis = v3()
  private readonly target = v3()
  private readonly sight = { origin: this.pivot, direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private roof = 0
  private blocked = false
  private nextScan = 0
  private rounds = 0
  private fireAt = 0
  private ready = false

  constructor(
    readonly unit: Unit,
    readonly side: number,
  ) {
    unit.mode = 'pursue'
    this.sight.ignore = unit.id
  }

  // Look ahead of the disc as well as the fuselage. The centre and edges
  // sample the current decks (including moving ones), not authored heights.
  private survey(world: World, ux: number, uz: number, speed: number): void {
    const { position: p } = this.unit
    const buildings = world.structures
    let roof = buildings.supportHeight(p.x, p.z, Infinity)
    const reach = 16 + 2.4 * speed
    for (let i = 8; i < reach; i += 11) {
      const x = p.x + ux * i,
        z = p.z + uz * i
      roof = Math.max(
        roof,
        buildings.supportHeight(x, z, Infinity),
        buildings.supportHeight(x - uz * 8, z + ux * 8, Infinity),
        buildings.supportHeight(x + uz * 8, z - ux * 8, Infinity),
      )
    }
    this.roof = roof
  }

  private fly(world: World, scan: boolean): void {
    const u = this.unit,
      p = u.position,
      v = u.velocity,
      player = world.player
    const dx = player.position.x - p.x,
      dz = player.position.z - p.z
    const range = Math.max(1, Math.hypot(dx, dz))
    const nx = dx / range,
      nz = dz / range
    const radial = clamp((range - 96 - this.side * 13) * 0.72, -17, 23)
    const avoid = this.clearance
    avoid.scan(world, u)
    const tangent = this.blocked ? 22 : 15
    const slip = avoid.turn && (avoid.turn * 16) / Math.max(4, Math.hypot(v.x, v.z))
    let vx = nx * radial - nz * tangent + player.velocity.x * 0.74 - v.z * slip
    let vz = nz * radial + nx * tangent + player.velocity.z * 0.74 + v.x * slip
    const speed = Math.max(1, Math.hypot(vx, vz))
    if (scan) this.survey(world, vx / speed, vz / speed, Math.min(speed, 30))
    const shoulder = 50 + this.side * 4
    const floor = this.roof + 11
    const altitude = Math.max(floor, shoulder + (this.blocked ? 20 : 0)) + 18 * avoid.rise
    const limit = clamp((p.y - floor + 14) * 2.3, 0, 30)
    const speedScale = Math.min(1, limit / speed)
    vx *= speedScale
    vz *= speedScale
    const ax = clamp((vx - v.x) * 1.7, -14, 14)
    const az = clamp((vz - v.z) * 1.7, -14, 14)
    v.x += ax * STEP
    v.z += az * STEP
    lift(u, clamp((altitude - p.y) * 2.4 - v.y * 2.3, -12, 16))
    const gust = airLoad(world, u)
    madd(p, v, STEP, p)
    u.yaw += clamp(angleDelta(u.yaw, Math.atan2(dx, -dz)), -1.7 * STEP, 1.7 * STEP)
    // The camera can see the pilot yawing before the disc catches up.
    // Resolve cyclic in the actual body frame, not the desired sightline.
    const s = Math.sin(u.yaw),
      c = Math.cos(u.yaw)
    const pitch = clamp((az * c - ax * s) * 0.026 - 0.05, -0.36, 0.29)
    const roll = clamp(-(ax * c + az * s) * 0.032, -0.48, 0.48) + gust
    u.pitch += (pitch - u.pitch) * 4 * STEP
    u.roll += (roll - u.roll) * 4 * STEP
    u.throttle = clamp(0.75 + v.y / 50, 0.5, 1)
    u.rotor = (u.rotor + STEP * 34) % TAU
  }

  private aim(world: World, scan: boolean): void {
    const u = this.unit,
      { body, local, sight, axis, pivot, target } = this
    // The director publishes the body quaternion after the brains have
    // moved. Compose the current pose here so the rendered chin and physical
    // firing point agree even in a hard bank.
    yawQuat(u.yaw, body)
    quatMul(body, axisAngle(X, u.pitch, local), body)
    quatMul(body, axisAngle(Z, u.roll, local), body)
    rotate(body, CHIN, pivot)
    add(u.position, pivot, pivot)
    const { position, velocity } = world.player
    set(target, position.x, position.y + 38, position.z)
    const flight = distance(pivot, target) / SHOT_SPEED
    madd(target, velocity, flight, target)
    target.y += 0.5 * GRAVITY * flight * flight
    sight.range = distance(pivot, target)
    normalize(sub(target, pivot, sight.direction), sight.direction)
    if (scan || this.rounds > 0) {
      this.blocked = world.raycast(sight, this.hit) && this.hit.kind !== 'player'
    }
    local.x = -body.x
    local.y = -body.y
    local.z = -body.z
    local.w = body.w
    rotate(local, sight.direction, axis)
    const yaw = Math.atan2(axis.x, -axis.z),
      pitch = Math.asin(clamp(axis.y, -1, 1))
    u.turret += clamp(clamp(yaw, -1.2, 1.2) - u.turret, -2.4 * STEP, 2.4 * STEP)
    u.gun += clamp(clamp(pitch, -0.98, 0.48) - u.gun, -2.4 * STEP, 2.4 * STEP)
    rotate(body, forward(u.turret, -u.gun, axis), axis)
    this.ready =
      !this.blocked &&
      sight.range < SHOT_RANGE - 5 &&
      Math.abs(yaw - u.turret) < 0.018 &&
      Math.abs(pitch - u.gun) < 0.018
  }

  startBurst(tick: number): boolean {
    if (!this.ready) return false
    this.unit.mode = 'aim'
    this.unit.entered = tick
    this.fireAt = tick + Math.round(0.42 / STEP)
    this.rounds = 3
    return true
  }

  step(world: World, tracers: Tracers): void {
    const scan = world.tick >= this.nextScan
    if (scan) this.nextScan = world.tick + 12
    this.fly(world, scan)
    this.aim(world, scan)
    const u = this.unit
    if (this.rounds > 0) {
      if (world.tick < this.fireAt) return
      if (this.ready) {
        const muzzle = tracers.fire(world, u, this.pivot, this.axis)
        if (this.rounds === 3) {
          u.mode = 'strafe'
          u.entered = world.tick
          // The recording contains the whole burst, not one tracer.
          world.effects.sound('salvo', muzzle, 0.91, 1.06 + this.side * 0.04)
        }
        this.fireAt += ROUND_TICKS
        this.rounds--
        return
      }
      this.rounds = 0
    }
    const mode = this.blocked ? 'evade' : this.sight.range > 133 ? 'pursue' : 'orbit'
    if (mode !== u.mode) {
      u.mode = mode
      u.entered = world.tick
    }
  }
}

export class Wings {
  private readonly air: Airspace
  private readonly east
  private readonly jets: (AttackRun | null)[] = [null, null]
  private readonly helicopters: (Gunship | null)[] = [null, null]
  private readonly tracers = new Tracers()
  private readonly spawn = v3()
  private nextJet = 0
  private lead = 0
  private rotorEntry = -1
  private nextRotor = 0
  private rotorEnd = 0
  private nextBurst = 0
  private gunner = 0

  constructor(private readonly ctx: ResponseContext) {
    this.air = new Airspace(ctx.world)
    this.east = ctx.mission.relays.find((site) => site.key === 'east')
  }

  // Explicit entries use exactly the same live controllers, but bypass the
  // campaign's dispatch clocks. Other externally deployed units are not ours.
  approach(at: V3, heading: number): Unit {
    const run = new AttackRun(this.ctx, this.air, at, heading)
    const slot = this.jets.indexOf(null)
    this.jets[slot < 0 ? this.jets.length : slot] = run
    return run.unit
  }

  // Split about the titan-to-hull axis. Choose the side the aircraft can
  // reach with its momentum, not the direction its guns were pointing.
  private outbound(u: Unit, deck?: Readonly<V3>): number {
    const player = this.ctx.world.player.position,
      v = u.velocity
    const dx = u.position.x - player.x,
      dz = u.position.z - player.z
    const closing = dx * v.x + dz * v.z < 0
    const rangeSq = dx * dx + dz * dz
    if (!closing && rangeSq > 210 * 210) return u.yaw
    // A jet already on the close crossing must clear the shoulder before
    // banking. Pull up along the surveyed lane until abeam.
    const jet = u.kind === 'jet'
    if (jet && closing && rangeSq < 120 * 120) return u.yaw
    const lead = jet ? 1.25 : 0.6
    let x = dx + v.x * lead,
      z = dz + v.z * lead
    if (deck) {
      const nx = player.z - deck.z,
        nz = deck.x - player.x
      const span = Math.hypot(nx, nz)
      if (span > 1) {
        const side = x * nx + z * nz < 0 ? -1 : 1
        const peel = (side * Math.max(110, Math.hypot(x, z))) / span
        x += nx * peel
        z += nz * peel
      }
    }
    return x || z ? Math.atan2(x, -z) : u.yaw
  }

  // Command velocity only: Response integrates once, inside the same swept
  // airframe collision step as a live pass. No firing or recircuit here.
  withdraw(u: Unit, deck?: Readonly<V3>): void {
    const heading = this.outbound(u, deck)
    const v = u.velocity
    const rise = this.air.gate.y - u.position.y
    const delta = angleDelta(u.yaw, heading)
    const gust = airLoad(this.ctx.world, u)
    if (u.kind === 'jet') {
      const turn = clamp(delta, -0.65 * STEP, 0.65 * STEP)
      const bank = -Math.atan((110 * turn) / (GRAVITY * STEP))
      u.yaw += turn
      u.roll += clamp(clamp(bank + gust, -1.27, 1.27) - u.roll, -2.6 * STEP, 2.6 * STEP)
      u.pitch += clamp(clamp((rise + 42) / 105, 0, 0.58) - u.pitch, -0.84 * STEP, 0.94 * STEP)
      u.throttle = 1
      const horizontal = 110 * Math.cos(u.pitch)
      v.x += (horizontal * Math.sin(u.yaw) - v.x) * 6 * STEP
      v.y += (110 * Math.sin(u.pitch) - v.y) * 6 * STEP
      v.z += (-horizontal * Math.cos(u.yaw) - v.z) * 6 * STEP
      return
    }

    // A gunship can accelerate sideways while yawing away. Tilt the disc
    // with the actual acceleration instead of driving forward at the titan.
    const ax = 43 * Math.sin(heading) - v.x,
      az = -43 * Math.cos(heading) - v.z
    const gain = 14 / Math.max(8, Math.hypot(ax, az))
    v.x += ax * gain * STEP
    v.z += az * gain * STEP
    lift(u, clamp((clamp(rise, 0, 16) - v.y) * 2, -12, 16))
    u.yaw += clamp(delta, -1.7 * STEP, 1.7 * STEP)
    const s = Math.sin(u.yaw),
      c = Math.cos(u.yaw)
    const pitch = (az * c - ax * s) * gain * 0.026 - 0.05
    const roll = -(ax * c + az * s) * gain * 0.032 + gust
    u.pitch += (pitch - u.pitch) * 4 * STEP
    u.roll += (roll - u.roll) * 4 * STEP
    u.throttle = clamp(0.75 + v.y / 50, 0.5, 1)
    u.rotor = (u.rotor + STEP * 34) % TAU
    u.gun += clamp(-u.gun, -2.4 * STEP, 2.4 * STEP)
    u.turret += clamp(-u.turret, -2.4 * STEP, 2.4 * STEP)
  }

  // Reserve the less crowded side of the sight for the incoming section.
  // A gunship across town or behind the pilot is not a reason to turn away.
  private approachSide(): number {
    const { units, world } = this.ctx
    const p = world.player.position,
      c = Math.cos(world.aim.yaw),
      s = Math.sin(world.aim.yaw)
    let side = this.lead ? 1 : -1
    let nearest = 290
    for (const u of units) {
      if (u.hp <= 0 || (u.kind !== 'helicopter' && u.kind !== 'bastion')) continue
      const x = u.position.x + 2 * u.velocity.x - p.x,
        z = u.position.z + 2 * u.velocity.z - p.z
      const along = x * s - z * c,
        across = x * c + z * s
      if (along <= 0 || along >= nearest || Math.abs(across) > along + u.radius) continue
      side = across > 0 ? -1 : 1
      nearest = along
    }
    return side
  }

  // Share one rotor bed across the section. Re-select the nearest live
  // disc at each seam; account for both pitch and the change in air path
  // so an approaching helicopter doesn't double its own blade beats.
  private rotorSound(world: World): void {
    if (world.time + 1 < this.rotorEnd) return
    let nearest: Gunship | undefined
    let range = 270
    for (const heli of this.helicopters) {
      if (!heli) continue
      const d = distance(heli.unit.position, world.effects.listener)
      if (d < range) {
        range = d
        nearest = heli
      }
    }
    const arrival = world.time + range / 343
    if (!nearest || arrival < this.rotorEnd) return
    const { unit, side } = nearest
    const rate = 1 + side * 0.035 + (unit.throttle - 0.75) * 0.12
    world.effects.sound('rotor', unit.position, 0.65 + unit.throttle * 0.3, rate)
    this.rotorEnd = arrival + 6.05 / rate
  }

  private dispatch(): void {
    const { mission, world } = this.ctx,
      { tick } = world
    const tier = mission.tier
    if (tier < 2) return

    // The first crew is already en route. Losing B grounds the other crew
    // and all replacements, even if the first gunship has since been lost.
    const first = this.rotorEntry < 0
    if (first || (tier === 2 && tick >= this.nextRotor && this.east && this.east.hp > 0)) {
      const i = this.helicopters.indexOf(null)
      if (i >= 0) {
        const side = i ? -1 : 1,
          angle = world.aim.yaw + side * 0.69
        const p = world.player.position
        const at = set(this.spawn, p.x + 155 * Math.sin(angle), 117, p.z - 155 * Math.cos(angle))
        const unit = this.ctx.deploy('helicopter', at, angle + Math.PI)
        this.helicopters[i] = new Gunship(unit, side)
        this.nextRotor = tick + Math.round((first ? 2 : 12) / STEP)
        if (first) {
          this.rotorEntry = tick
          this.nextBurst = tick + Math.round(3 / STEP)
        }
      }
    }

    // One advance pass if the ground wave stalls. Even a single large
    // collapse jumping tiers must give the first rotor a head start.
    if (tick < this.nextJet) return
    const opening = !this.nextJet
    if (opening && tick - this.rotorEntry < (tier === 2 ? ADVANCE_DELAY : ROTOR_LEAD)) return

    // Keep both nine-second slots running through casualties and holds.
    // A surviving pilot flies the circuit back to its own slot, never the
    // wingman's, even if tier III arrives partway through a turn.
    if ((opening || tier >= 3) && !this.jets[this.lead]) {
      const yaw = this.air.vector(this.approachSide())
      this.jets[this.lead] = new AttackRun(this.ctx, this.air, this.air.gate, yaw)
    }
    this.nextJet = tick + JET_INTERVAL
    this.lead ^= 1
  }

  step(): void {
    const { world } = this.ctx
    if (world.run.phase !== 'playing') return
    if (world.spout) {
      for (const u of this.ctx.units) {
        if (u.mode === 'fall' && (u.kind === 'jet' || u.kind === 'helicopter'))
          wreckLoad(world.spout, u)
      }
    }
    for (let i = 0; i < this.jets.length; i++) {
      const run = this.jets[i]
      if (run && run.unit.hp <= 0) this.jets[i] = null
    }
    for (let i = 0; i < this.helicopters.length; i++) {
      const heli = this.helicopters[i]
      if (heli && heli.unit.hp <= 0) this.helicopters[i] = null
    }
    if (world.options.scene === 'play') this.dispatch()
    for (const run of this.jets) run?.step()
    for (const heli of this.helicopters) heli?.step(world, this.tracers)
    if (this.rotorEntry >= 0) this.rotorSound(world)
    if (this.nextBurst && world.tick >= this.nextBurst) {
      if (this.helicopters[this.gunner]?.startBurst(world.tick)) {
        this.gunner ^= 1
        this.nextBurst = world.tick + FIRE_INTERVAL
      } else if (this.helicopters[1 - this.gunner]?.startBurst(world.tick)) {
        this.nextBurst = world.tick + FIRE_INTERVAL
      } else this.nextBurst = world.tick + 15
    }
    this.tracers.step(world)
  }

  draw(frame: DrawFrame): void {
    const phase = this.ctx.world.run.phase
    if (phase === 'playing' || phase === 'paused') this.tracers.draw(frame)
  }
}
