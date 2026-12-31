import {
  angleDelta,
  copy,
  cross,
  dot,
  forward,
  length,
  madd,
  normalize,
  scale,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { BAY, PLAYER_ID, RayHit, STEP, STOREY } from '../core/world'
import type { Ray, World } from '../core/world'
import { TUNING } from './combat'

const IMPULSE = 8
const YAW_LIMIT = 0.48
const KERF_RADIUS = 3.9
const VENT_LIFE = 0.6

// The orbit pick expresses intent. Only the posed emitter's ray can establish
// contact, including inside foreground cutaways. Nacre attracts loose shards
// to the surface behind them; a falling compound is still real cover.
export class MouthTrace {
  readonly axis = v3()
  protected readonly ray
  private readonly recoil = v3()
  private wanted = 0
  private limited = false

  constructor(protected readonly world: World) {
    const { titan } = world.options
    this.ray = {
      origin: world.player.mouth,
      direction: this.axis,
      range: TUNING[titan].reach,
      ignore: PLAYER_ID,
      ignoreDebris: titan === 'nacre',
    }
  }

  // Two opposed channels need both posed axes before either can spend
  // energy on a target. A sight query alone must not warm a contact.
  bearing(headYaw: number): V3 {
    const { aim } = this.world
    const dir = sub(aim.target, this.ray.origin, this.axis)
    this.wanted = length(dir)
    if (this.wanted > 1e-5) scale(dir, 1 / this.wanted, dir)
    else forward(aim.yaw, aim.pitch, dir)
    const kick = this.world.player.deflection
    if (kick) normalize(madd(dir, cross(kick, dir, this.recoil), 1, dir), dir)
    const error = angleDelta(headYaw, Math.atan2(dir.x, -dir.z))
    const yaw = Math.abs(error)
    this.limited = yaw > YAW_LIMIT && Math.abs(dir.y) < 1
    if (this.limited) {
      // Ease back to straight ahead at the rear seam rather than snapping
      // from one cheek to the other as the camera crosses ±pi.
      const bend = Math.sign(error) * Math.min(YAW_LIMIT, Math.PI - yaw)
      forward(headYaw + bend, -Math.asin(dir.y), dir)
    }
    return dir
  }

  cast(headYaw: number): void {
    this.bearing(headYaw)
    this.contact(this.ray)
  }

  protected contact(ray: Ray): boolean {
    const { aim } = this.world
    const found = this.world.raycast(ray, aim.hit)
    aim.obstructed = this.limited || (found && aim.hit.distance < this.wanted - 0.5)
    return found
  }
}

// Measure travel normal to the ray, not the distance to the next exposed
// surface. A brief interruption cools a bore; it doesn't move its entry point.
class Dwell {
  private readonly entry = v3()
  private tick = -Infinity
  private heat = 0
  private owner = -1
  sweep = 0

  feed(tick: number, hit: RayHit, axis: V3, power: number, owner = -1): number {
    const gap = (tick - this.tick - 1) * STEP
    let heat = this.owner === owner ? Math.max(0, this.heat - gap / 0.45) : 0
    if (heat) {
      const d = sub(this.entry, hit.point, this.entry)
      const along = dot(d, axis)
      heat = Math.max(0, heat - length(madd(d, axis, -along, d)) / BAY)
      // Signed travel across the channel over the last few hot ticks.
      // Going deeper, or aiming up a column, cannot pick a slip direction.
      if (owner >= 0)
        this.sweep = this.sweep * Math.max(0, 0.88 - gap * 6) + d.x * axis.z - d.z * axis.x
    }
    if (!heat) this.sweep = 0
    copy(hit.point, this.entry)
    this.tick = tick
    this.owner = owner
    this.heat = Math.min(1, heat + (STEP / 0.24) * power)
    return this.heat
  }
}

// Sample the underside inside the heated footprint, before the support
// solve. Only a change of ownership of this same face can vent the cut.
class Kerf {
  readonly origin = v3()
  readonly push = v3()
  owner = -1
  part = -1
  heat = 0
  tick = -Infinity
}

export class BeamTrace extends MouthTrace {
  private readonly channel = new Dwell()
  private readonly concrete = new Dwell()
  private readonly through
  private readonly interior
  private readonly stop = new RayHit()
  private readonly bore = v3()
  private readonly eject
  private readonly cut
  private lastSpark = -Infinity
  private readonly pockets = Array.from({ length: 6 }, () => new Kerf())
  private nextPocket = 0
  private sampled = -Infinity
  private readonly lip = {
    origin: v3(),
    direction: v3(0, 1, 0),
    range: KERF_RADIUS - 0.5,
    ignore: PLAYER_ID,
    ignoreDebris: true,
  }
  private readonly pressure = {
    kind: 'kinetic' as const,
    source: PLAYER_ID,
    amount: 0,
    radius: 0.12,
    from: v3(),
    direction: v3(),
    impulse: 0,
  }

  constructor(world: World) {
    super(world)
    const { origin } = this.ray
    this.through = { ...this.ray, ignoreDebris: true }
    this.interior = { ...this.through }
    this.eject = {
      kind: 'beam' as const,
      source: PLAYER_ID,
      from: origin,
      direction: v3(),
      radius: 0.8,
      amount: 0,
      impulse: 0,
    }
    this.cut = {
      kind: 'beam' as const,
      source: PLAYER_ID,
      from: origin,
      to: undefined as V3 | undefined,
      direction: this.axis,
      amount: 0,
      impulse: 0,
      radius: 0,
      endRadius: 0,
    }
  }

  private penetrate(power: number, heat: number): number {
    const w = this.world,
      { hit } = w.aim
    // A light shard yields in a tick or two. A slab takes longer, but the
    // intervening *air* after either one never costs penetration depth.
    // A radial blast at the entry would pin the plate to the floor. Drive
    // the actual intersected box sideways and away from the bore.
    const out = sub(hit.center, hit.point, this.eject.direction)
    madd(out, this.axis, -dot(out, this.axis), out)
    out.y = Math.max(0.4, out.y + 0.65)
    normalize(out, out)
    const resistance = Math.min(0.8, 0.06 + 0.06 * Math.sqrt(hit.mass))
    const open = heat >= resistance
    if (w.tick - this.lastSpark >= 5) {
      this.lastSpark = w.tick
      // A loose plate carries no stationary ignition. Shear the spray
      // across its exposed face opposite the actual lateral kick.
      const jet = madd(hit.normal, out, -0.83, this.bore)
      const spark = (0.45 + resistance + (open ? 0.35 : 0)) * power
      w.effects.burst('sparks', hit.point, spark, jet)
      w.effects.flash(hit.point, 0xffc878, 7, 8 * spark, 0.1)
    }
    const eject = this.eject
    eject.from = hit.point
    eject.impulse = power * (open ? 2.5 : IMPULSE)
    w.damage.enqueue(eject)
    if (!open) return 0

    // Trace again from the emitter, including any solid overlapping the
    // fragment. A clear exit into sky is a real miss, not an eternal spark
    // stop. Only this nearest non-loose surface receives thermal damage.
    if (!this.contact(this.through)) return 0
    return power * (1 - resistance * (1 - 0.85 * heat))
  }

  private chargeLip(hit: RayHit, heat: number, power: number): void {
    const { world: w, concrete, axis, lip, stop } = this
    if (w.tick - this.sampled < 6) return
    const charge =
      power * smoothstep(0.2, 0.85, heat) * smoothstep(0.3, 1.15, Math.abs(concrete.sweep))
    if (!charge) return
    this.sampled = w.tick
    // Clear the struck deck and sample just inboard of the skin. The
    // entire probe fits inside the entry sphere, even on a grazing cut.
    const p = lip.origin
    p.x = hit.point.x + 0.8 * axis.x
    p.y = hit.point.y + 0.35
    p.z = hit.point.z + 0.8 * axis.z
    if (!w.raycast(lip, stop) || stop.id !== hit.id) return
    const pocket = this.pockets[this.nextPocket]
    this.nextPocket = (this.nextPocket + 1) % this.pockets.length
    copy(p, pocket.origin)
    pocket.tick = w.tick
    pocket.owner = hit.id
    pocket.part = stop.part
    pocket.heat = charge
    // Gas escapes back down the opened seam. Recoil drives the lower
    // shoe with the sweep, leaving the upper storeys to turn by inertia.
    const sign = Math.sign(concrete.sweep)
    const push = pocket.push
    push.x = -axis.z * sign + axis.x * 0.18
    push.y = 0.27
    push.z = axis.x * sign + axis.z * 0.18
    normalize(push, push)
  }

  private vent(): void {
    const { world: w, lip, stop, pressure } = this
    // Adjacent pockets opening in the same support solve share an
    // exhaust. Only the hottest backed outlet delivers the pressure.
    let hottest = 0
    for (const pocket of this.pockets) {
      const age = (w.tick - pocket.tick) * STEP
      if (!pocket.heat || age >= VENT_LIFE) continue
      copy(pocket.origin, lip.origin)
      if (!w.raycast(lip, stop) || stop.kind !== 'structure' || stop.part !== pocket.part) {
        pocket.heat = 0
        continue
      }
      if (stop.id === pocket.owner) continue
      const heat = pocket.heat * (1 - smoothstep(0.12, VENT_LIFE, age))
      pocket.heat = 0
      const p = stop.point
      // No pressure across an open void or against a falling chip.
      if (
        heat <= hottest ||
        !stop.distance ||
        stop.center.y <= p.y ||
        w.structures.bearingHeight(p.x, p.z, lip.origin.y) < lip.origin.y - 0.35 - 2 * STOREY
      )
        continue
      // Limit both the expansion work (kJ) and the exit speed (m/s).
      const speed = 3.2 - dot(stop.velocity, pocket.push)
      if (speed <= 0) continue
      hottest = heat
      pressure.impulse = Math.min(stop.mass * speed, Math.sqrt(2 * stop.mass * 24000 * heat))
      copy(p, pressure.from)
      copy(pocket.push, pressure.direction)
    }
    if (!hottest) return
    w.damage.enqueue(pressure)
    const jet = scale(pressure.direction, -1, this.bore)
    w.effects.burst('sparks', pressure.from, 2.4 * hottest, jet)
    w.effects.flash(pressure.from, 0xffb84a, 10, 12 * hottest, 0.12)
  }

  private boreDepth(hit: RayHit, power: number): number {
    const heat = this.concrete.feed(this.world.tick, hit, this.axis, power, hit.id)
    const depth = Math.min(BAY * (0.4 + 1.6 * heat) * power, this.ray.range - hit.distance)
    // Clip conduction inside the struck compound before a different solid,
    // including a moving target just behind the wall.
    const probe = this.interior
    probe.origin = hit.point
    probe.ignore = hit.id
    probe.range = depth + this.cut.endRadius
    const clear = this.world.raycast(probe, this.stop)
      ? Math.max(0, this.stop.distance - this.cut.endRadius)
      : depth
    if (clear >= 0.8) this.chargeLip(hit, heat, power)
    return clear
  }

  // Trace even without power for sighting. Return the share reaching a real
  // surface for presentation; there is never a second damage deposit.
  resolve(headYaw: number, power: number): number {
    if ((this.world.tick - this.sampled) * STEP < VENT_LIFE) this.vent()
    this.cast(headYaw)
    const { world: w, axis: dir } = this
    const { hit } = w.aim
    let impulse = IMPULSE * power
    if (power && hit.kind !== 'miss') {
      const heat = this.channel.feed(w.tick, hit, dir, power)
      if (hit.kind === 'debris') {
        power = this.penetrate(power, heat)
        impulse -= this.eject.impulse
      }
    }
    if (!power || hit.kind === 'miss') return 0
    if (hit.kind === 'water') return power

    const cut = this.cut
    cut.radius = hit.kind === 'structure' ? KERF_RADIUS : 3.4
    cut.endRadius = hit.kind === 'structure' ? 3.2 : cut.radius
    const depth = hit.kind === 'structure' ? this.boreDepth(hit, power) : 0
    cut.from = hit.point
    cut.to = depth > 0 ? madd(hit.point, dir, depth, this.bore) : undefined
    cut.amount = 210 * STEP * power
    cut.impulse = impulse
    w.damage.enqueue(cut)
    return power
  }
}
