import type { Road } from '../city/streets'
import {
  add,
  angleDelta,
  axisAngle,
  clamp,
  copy,
  forward,
  length,
  madd,
  quat,
  quatMul,
  rotate,
  scale,
  set,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import { Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { GRAVITY, PLAYER_ID, RayHit, STEP } from '../core/world'
import { Approach, cannon, type Driver } from './approach'
import type { Relay, ResponseContext, Unit, UnitMode } from './squad'

const X = v3(1),
  Z = v3(0, 0, 1)
const rifle = {
  pivot: v3(0, 0.64, -0.5),
  barrel: 0.8,
  speed: 342,
  range: 136,
  hold: 22,
  reload: 192,
}

class Round {
  readonly at = v3()
  readonly velocity = v3()
  source = 0
  heavy = false
  age = 0
}

function mode(u: Unit, state: UnitMode, tick: number): void {
  if (u.mode === state) return
  u.mode = state
  u.entered = tick
}

export class Patrol {
  private readonly roads: Approach
  private readonly drivers: Driver[] = []
  private readonly dispatchAt = [0, 0]
  private fieldedTank = false
  private policeAt = 0
  private sirenAt = 0
  private readonly shots: Round[] = []
  private count = 0
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private readonly body = quat()
  private readonly local = quat()
  private readonly pivot = v3()
  private readonly muzzle = v3()
  private readonly axis = v3()
  private readonly point = v3()
  private readonly tail = v3()

  constructor(
    private readonly ctx: ResponseContext,
    roads: readonly Road[],
  ) {
    this.roads = new Approach(ctx, roads)
  }

  craneRoad(out: { depth: number; tanks: number; police: number }): void {
    this.roads.craneRoad(out)
  }

  private deploy(): void {
    const { mission, world } = this.ctx,
      { tick } = world
    let cars = 0,
      tanks = 0,
      live = 0
    for (const d of this.drivers) {
      if (d.unit.hp <= 0) continue
      this.drivers[live++] = d
      if (d.unit.kind === 'tank') tanks++
      else cars++
    }
    this.drivers.length = live
    if (mission.tier === 1 && cars < 4 && tick >= this.policeAt) {
      const first = !this.policeAt
      const limit = first ? 4 : cars + 1
      for (; cars < limit; cars++) {
        const d = this.roads.dispatch()
        if (!d) break
        d.fireAt = tick + 68 + 32 * cars
        this.drivers.push(d)
      }
      this.policeAt = tick + (cars < limit ? 60 : 720)
    }
    if (mission.tier < 2 || tanks >= 2 || (tick < this.dispatchAt[0] && tick < this.dispatchAt[1]))
      return
    // A commands both reserves. The two sites still mark the road turnouts,
    // but losing power at B doesn't close a street or cancel a tank order.
    let west: Relay | undefined, east: Relay | undefined
    for (const site of mission.relays) {
      if (site.key === 'west') west = site
      if (site.key === 'east') east = site
    }
    const powered = west && west.hp > 0
    if (!powered && this.fieldedTank) return
    // Without A, only the advance vehicle already on the eastern approach
    // can enter. Don't spend that one order until a turnout is actually free.
    const slots = powered ? 2 : 1
    for (let i = 0; i < slots && tanks < 2; i++) {
      if (tick < this.dispatchAt[i]) continue
      const first = powered && i === 0 ? west : east
      const other = first === west ? east : west
      const d = (first && this.roads.dispatch(first)) ?? (other && this.roads.dispatch(other))
      if (!d) {
        // Neither road has room; delay both probes, never shorten a refit.
        for (let j = 0; j < 2; j++) this.dispatchAt[j] = Math.max(this.dispatchAt[j], tick + 60)
        return
      }
      this.fieldedTank = true
      this.dispatchAt[i] = tick + 1500
      d.fireAt = tick + cannon.hold
      this.drivers.push(d)
      tanks++
    }
  }

  // Patrol runs before the manager refreshes orientations. Build this
  // tick's transform locally, with exactly the same axes as the model.
  private mount(u: Unit): void {
    const q = yawQuat(u.yaw, this.body)
    if (u.pitch) quatMul(q, axisAngle(X, u.pitch, this.local), q)
    if (u.roll) quatMul(q, axisAngle(Z, u.roll, this.local), q)
    const gun = u.kind === 'tank' ? cannon : rifle
    add(rotate(q, gun.pivot, this.pivot), u.position, this.pivot)
  }

  private barrel(u: Unit): void {
    const gun = u.kind === 'tank' ? cannon : rifle
    rotate(this.body, forward(u.turret, -u.gun, this.axis), this.axis)
    madd(this.pivot, this.axis, gun.barrel, this.muzzle)
  }

  private sight(d: Driver, distance: number): boolean {
    const { world } = this.ctx,
      { tick } = world
    const u = d.unit,
      heavy = u.kind === 'tank'
    if (distance > (heavy ? cannon.range : rifle.range)) return false
    if (tick >= d.sightAt) {
      this.mount(u)
      const { x, y, z } = this.pivot
      d.aimHeight = this.roads.targetHeight(x, y, z, u.id, heavy)
      d.sightAt = tick + 9 + (u.id % 5)
    }
    return d.aimHeight !== 0
  }

  private track(d: Driver, visible: boolean): void {
    const { world } = this.ctx,
      { tick, player } = world
    const u = d.unit,
      heavy = u.kind === 'tank',
      gun = heavy ? cannon : rifle
    const stopped = u.throttle < 0.012 && d.grounded
    if (!stopped) mode(u, 'converge', tick)
    else if (u.mode === 'converge') mode(u, 'stop', tick)
    if (!d.grounded) return
    this.mount(u)
    // A traverse followed by a stationary firing tell. Commit to the
    // solution shortly before firing; a late dodge or new cover works.
    const committed = u.mode === 'aim' && tick - u.entered >= (heavy ? 38 : 15)
    if (!committed) {
      const aim = sub(player.position, this.pivot, this.point)
      aim.y += d.aimHeight || 29
      const flight = Math.max(0, (length(aim) - gun.barrel) / gun.speed)
      madd(aim, player.velocity, flight * (heavy ? 0.76 : 0.45), aim)
      aim.y += 0.5 * GRAVITY * flight * flight
      const { x, y, z, w } = this.body
      set(this.local, -x, -y, -z)
      this.local.w = w
      rotate(this.local, aim, aim)
      const turn = angleDelta(u.turret, Math.atan2(aim.x, -aim.z))
      const lift = Math.atan2(aim.y, Math.hypot(aim.x, aim.z)) - u.gun
      const rate = (heavy ? 1.28 : 3.8) * STEP
      u.turret += clamp(turn, -rate, rate)
      u.gun = clamp(u.gun + clamp(lift, -rate, rate), -0.12, heavy ? 1.04 : 1.26)
      if (
        u.mode !== 'aim' &&
        stopped &&
        visible &&
        tick + gun.hold >= d.fireAt &&
        Math.abs(turn) < 0.035 &&
        Math.abs(lift) < 0.035
      )
        mode(u, 'aim', tick)
    }
    if (u.mode !== 'aim' || tick - u.entered < gun.hold) return
    this.barrel(u)
    // Also sweep from the trunnion. A falling obstruction wedged between
    // turret and muzzle must not be bypassed by the long tank barrel.
    const ray = this.ray
    copy(this.pivot, ray.origin)
    copy(this.axis, ray.direction)
    ray.range = gun.barrel
    ray.ignore = u.id
    const blocked = world.raycast(ray, this.hit)
    const shot = (this.shots[this.count++] ??= new Round())
    shot.source = u.id
    shot.heavy = heavy
    shot.age = 0
    copy(blocked ? this.hit.point : this.muzzle, shot.at)
    scale(this.axis, gun.speed, shot.velocity)
    u.flash = heavy ? 0.17 : 0.09
    world.effects.flash(shot.at, 0xffb149, heavy ? 19 : 7, heavy ? 12 : 4, u.flash)
    world.effects.sound('cannon', shot.at, heavy ? 1.1 : 0.15, heavy ? 0.96 : 1.65)
    if (heavy) {
      world.effects.burst('smoke', shot.at, 0.48, this.axis)
      world.effects.shake(shot.at, 0.42)
      madd(u.velocity, this.axis, -0.48, u.velocity)
      // Dust lifts at the loaded end of each planted tread, not the muzzle.
      const rear = Math.cos(u.turret)
      for (let side = -1; side <= 1; side += 2) {
        rotate(this.body, set(this.point, side * 1.6, -1.32, 2.9 * rear), this.point)
        add(this.point, u.position, this.point)
        rotate(this.body, set(this.tail, side * 0.68, 0.18, 0), this.tail)
        this.tail.x -= this.axis.x * 0.64
        this.tail.z -= this.axis.z * 0.64
        world.effects.burst('dust', this.point, 0.24, this.tail)
      }
    }
    if (blocked) {
      this.impact(shot)
      this.count--
    }
    d.fireAt = tick + gun.reload
    if (d.flank) d.replan = 0
    mode(u, 'stop', tick)
  }

  private impact(shot: Round): void {
    const { world } = this.ctx,
      { heavy, at } = shot
    if (this.hit.kind === 'water') {
      world.effects.burst('splash', at, heavy ? 1.1 : 0.18)
      return
    }
    world.damage.enqueue({
      kind: heavy ? 'blast' : 'kinetic',
      source: shot.source,
      from: at,
      radius: heavy ? 4.2 : 0.28,
      amount: heavy ? 30 : 1,
      falloff: 'flat',
      playerLimit: this.hit.id === PLAYER_ID ? (heavy ? 30 : 1) : 0,
      impulse: heavy ? 41 : 0.09,
      direction: heavy ? undefined : shot.velocity,
      groundCoupling: heavy ? 0.35 : 0,
    })
    world.effects.burst('sparks', at, heavy ? 0.88 : 0.14, this.hit.normal)
    if (heavy) {
      world.effects.burst('blast', at, 0.86, this.hit.normal)
      world.effects.shake(at, 0.75)
    }
  }

  private ballistics(): void {
    const ray = this.ray
    for (let i = this.count - 1; i >= 0; i--) {
      const shot = this.shots[i]
      copy(shot.at, ray.origin)
      copy(shot.velocity, ray.direction)
      ray.direction.y -= 0.5 * GRAVITY * STEP
      const speed = length(ray.direction)
      scale(ray.direction, 1 / speed, ray.direction)
      ray.range = STEP * speed
      ray.ignore = shot.source
      shot.velocity.y -= GRAVITY * STEP
      const struck = this.ctx.world.raycast(ray, this.hit)
      copy(this.hit.point, shot.at)
      shot.age++
      if (struck) this.impact(shot)
      else if (shot.age < (shot.heavy ? 165 : 48)) continue
      this.shots[i] = this.shots[--this.count]
      this.shots[this.count] = shot
    }
  }

  step(): void {
    this.deploy()
    const { world } = this.ctx,
      { tick, player } = world
    let siren: Unit | undefined,
      nearest = Infinity
    for (const d of this.drivers) {
      const u = d.unit,
        p = u.position
      const range = Math.hypot(player.position.x - p.x, player.position.z - p.z)
      const visible = this.sight(d, range)
      // Take the first usable lane across a basin, even on the far
      // bank. Losing that lane before the tell sends the driver on.
      const holdSight = range < 72 || (u.kind === 'tank' && !d.movingUp(tick))
      const halt = u.mode === 'aim' || (visible && holdSight) || range < 23
      this.roads.advance(d, halt)
      this.track(d, visible)
      // One approaching patrol calls out. A parked firing line shouldn't
      // keep restarting the siren throughout the air battle.
      if (
        tick >= this.sirenAt &&
        u.kind === 'police' &&
        d.grounded &&
        u.throttle > 0.12 &&
        range < nearest
      ) {
        nearest = range
        siren = u
      }
    }
    if (siren) {
      world.effects.sound('siren', siren.position, 0.85, 0.97 + 0.012 * (siren.id % 6))
      this.sirenAt = tick + Math.ceil(7 / STEP)
    }
    this.ballistics()
  }

  draw(frame: DrawFrame): void {
    const { world } = this.ctx
    if (world.run.phase === 'roam' || world.run.phase === 'victory') return
    for (const d of this.drivers) {
      const u = d.unit
      if (u.hp <= 0 || u.mode !== 'aim') continue
      this.mount(u)
      this.barrel(u)
      const heavy = u.kind === 'tank'
      const t = (world.tick - u.entered) / (heavy ? cannon.hold : rifle.hold)
      const radius = (heavy ? 0.48 : 0.23) * (1 + t)
      const { x, y, z } = this.muzzle
      frame.dynamic.shape(
        Shape.Ellipsoid,
        x,
        y,
        z,
        radius,
        radius,
        radius,
        0xff4318,
        Material.Metal,
        undefined,
        4 + 19 * t * t,
      )
      frame.lights.add(x, y, z, heavy ? 12 : 5, 0xff4a1c, 1 + 5 * t)
    }
    for (let i = 0; i < this.count; i++) {
      const { at, velocity, heavy, age } = this.shots[i]
      const trail = Math.min(age * STEP, heavy ? 0.105 : 0.068)
      madd(at, velocity, -trail, this.tail)
      this.tail.y -= 0.5 * GRAVITY * trail * trail
      if (heavy) {
        frame.beams.add(this.tail, at, 0.48, 0xff7016, 5.5)
        frame.lights.add(at.x, at.y, at.z, 9, 0xff8c32, 3.5)
      } else {
        // Tracer train, one grouped damage event per burst.
        for (let n = 0; n < 3; n++) {
          madd(at, velocity, (-trail * n) / 3, this.point)
          madd(this.point, velocity, -trail * 0.22, this.tail)
          frame.beams.add(this.tail, this.point, 0.21, 0xffb63c, 4.2)
        }
      }
    }
  }
}
