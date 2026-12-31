import { damageWeight, segmentT } from '../core/damage'
import {
  clamp, copy, cross, dot, lengthSq, lerp3, madd, quat, rotate, scale, set, sub, v3,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { deckTop, wheelRadius } from '../core/rail-stock'
import { Batch, INSTANCE_WORDS } from '../core/scene'
import { waterLevel } from '../core/world'
import type { DamageCause, DamageEvent, World } from '../core/world'
import type { Chunk, Rubble } from './debris'
import type { Wagon } from './rail-consist'

const still = quat()

function charred(skin: Batch): Batch {
  const out = new Batch(skin.count)
  out.appendTransformed(skin, v3(), still)
  for (let i = 0; i < out.count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
    const tag = out.words[i + 7]
    const u = out.data[i + 1], v = out.data[i + 2]
    // Topside sooting and heat paint loss leave the original striping on
    // the cooler ends. Never leave lit accessories on an overturned cab.
    const fraction = 0.19 + 0.29 * clamp(0.23 * Math.abs(v) - 0.3 * u, 0, 1)
    const r = 16 + fraction * ((tag >> 16) & 255)
    const g = 14 + fraction * ((tag >> 8) & 255)
    const b = 13 + fraction * (tag & 255)
    out.words[i + 7] = (tag & 0xff000000) | (r << 16) | (g << 8) | b
    if (out.data[i + 3] > 0) out.data[i + 3] = 0
  }
  out.touch()
  return out
}

// A parted tank is still an ordinary collidable, graspable steel body. A
// hot breach follows that exact body until it vents. A cold fall by itself
// is not an ignition source: it needs an energetic ground strike or heat.
export class RailFuel {
  private body?: Chunk
  private readonly cause = { id: 0, instigator: 0 }
  private readonly vent = v3()
  private readonly jet = v3()
  private readonly spill = v3()
  private readonly pin = v3()
  private fired = false
  private dose: number
  private fuse = 0
  private age = 0
  private readonly scale: number
  readonly at = v3()
  burst = 0
  spent = false

  constructor(readonly id: number, car: Wagon, origin: V3, strike: V3,
    private readonly rubble: Rubble) {
    this.scale = Math.cbrt(car.fuel / 46)
    this.dose = car.heat
    this.cause.id = car.cause.id
    this.cause.instigator = car.cause.instigator
    copy(origin, this.at)
    rubble.nearby(this.at, 0.2, this.identify)
    const a = this.body!
    const delta = sub(strike, this.at, this.jet)
    const z = clamp(dot(a.axes[2], delta), -a.half.z, a.half.z)
    const x = dot(a.axes[0], delta), y = dot(a.axes[1], delta)
    const r = Math.hypot(x, y)
    set(this.pin, r > 0 ? x * a.half.x / r : 0, r > 0 ? y * a.half.y / r : a.half.y, z)
  }

  private readonly identify = (a: Chunk): void => {
    if (a.id === this.id) this.body = a
  }

  receive(event: DamageEvent): void {
    const b = this.body
    if (this.spent || this.fired || !b || b.id !== this.id || event.source === this.id || event.id === this.cause.id) return
    const hot = event.kind === 'thermal' || event.kind === 'beam' || event.kind === 'blast'
    if (!hot) return
    // A flame may strike the end of a torn shell six metres from its
    // centre. Use a point on that moving shell, not the enclosing sphere.
    const p = copy(b.position, this.vent)
    for (let n = 0; n < (event.to ? 3 : 1); n++) {
      if (event.to) lerp3(event.from, event.to, segmentT(event.from, event.to, p), p)
      else copy(event.from, p)
      b.nearest(sub(p, b.position, this.jet), p, b.position)
    }
    const dose = damageWeight(event, p) * event.amount
    if (dose <= 0) return
    this.dose += dose
    if (!this.fuse) {
      this.cause.id = event.id
      this.cause.instigator = event.instigator
    }
  }

  step(w: World): void {
    if (this.spent) return
    const { effects, tick, damage, terrain } = w
    const k = this.scale
    if (this.fired) {
      // Liquid drains to the bed, detached from the moving steel shell.
      if (++this.age > 220 + 240 * k) this.spent = true
      else if (this.age % 10 === 1) {
        const p = this.spill
        p.y = Math.max(terrain.height(p.x, p.z), waterLevel(w, p.x, p.z)) + 0.24
        const f = clamp((220 + 240 * k - this.age) / 124, 0, 1)
        effects.burst('fire', p, (0.48 + 1.44 * k) * f)
        if (this.age % 40 === 1)
          damage.enqueue({kind: 'thermal', source: this.id, from: p, amount: 11 * f, radius: 4 + 5 * k}, this.cause)
      }
      return
    }
    const b = this.body
    if (!b || b.id !== this.id || !b.mass) {
      this.spent = true
      return
    }
    copy(b.position, this.at)
    const impact = this.rubble.impactBy(this.id)
    if (impact && impact.energy > b.mass * 42) {
      // Kinetic energy spent on crushing and sliding can strip a valve.
      // The carrier and its release can both change after the original tear.
      this.dose += Math.min(65, (impact.energy / b.mass - 42) * 0.35)
      this.cause.id = b.cause.id
      this.cause.instigator = b.cause.instigator
    }
    if (!this.fuse && this.dose < 14) return
    const p = rotate(b.rotation, this.pin, this.vent)
    const jet = madd(p, b.axes[2], -this.pin.z, this.jet)
    madd(p, this.at, 1, p)
    if (this.at.y + b.extent.y < waterLevel(w, p.x, p.z)) {
      effects.burst('steam', p, k)
      this.spent = true
      return
    }
    if (!this.fuse) {
      this.fuse = Math.round(20 + 44 / (1 + this.dose / 24))
      effects.sound('fire', p, 0.62 + 0.51 * k)
    }
    if (--this.fuse) {
      if (this.fuse % 6 === 0) {
        effects.burst('fire', p, 0.58 + 0.58 * k, jet)
        effects.flash(p, 0xff982f, 4 + 6 * k, 3.8, 0.13)
      }
      return
    }
    this.fired = true
    this.burst = tick
    copy(p, this.spill)
    // Only vapour participates in the fast event; a much longer tail of
    // pool combustion remains. Pressure occlusion is captured by the world.
    effects.burst('blast', p, 0.83 + 3.32 * k, jet)
    effects.flash(p, 0xffac51, 12 + 26 * k, 5 + 6 * k, 0.19)
    effects.shake(p, 0.8 + 1.52 * k)
    effects.sound('blast', p, 0.9 + 0.62 * k, 0.93 - 0.21 * k)
    this.cause.id = damage.enqueue({ source: this.id, kind: 'blast', from: p, amount: 147 * k,
      impulse: 126 * k, radius: 3.2 + 22.4 * k, groundCoupling: 0.09 }, this.cause)
  }

  snapshot() {
    return { id: this.id, at: copy(this.at), fuse: this.fuse, heat: this.dose, burst: this.burst,
      spent: this.spent, cause: { ...this.cause } }
  }
}

export interface RailWreck {
  tick: number
  at: V3
  axis: V3
  velocity: V3
  energy: number
  fuel: boolean
  car: number
}

// Inertia of the actual three/four pieces at parting, not of the empty
// envelope that contains them. Rotate each box and apply the parallel-axis
// theorem about the common centre; bogies can be pointing different ways.
class StockInertia {
  private xx = 0
  private yy = 0
  private zz = 0
  private xy = 0
  private xz = 0
  private yz = 0
  private readonly axis = v3()

  clear(): void {
    this.xx = this.yy = this.zz = this.xy = this.xz = this.yz = 0
  }

  private add(r: V3, m: number): void {
    const { x, y, z } = r
    this.xx += m * (y * y + z * z)
    this.yy += m * (x * x + z * z)
    this.zz += m * (x * x + y * y)
    this.xy -= m * x * y
    this.xz -= m * x * z
    this.yz -= m * y * z
  }

  part(mass: number, size: V3, rotation: Quat, p: V3, center: V3, cylindrical = false): void {
    const u = this.axis
    this.add(sub(p, center, u), mass)
    // In the transverse plane the variance of a uniform circular section
    // is D²/16 instead of the rectangular D²/12. Match the detached body.
    const transverse = mass / (cylindrical ? 16 : 12)
    this.add(rotate(rotation, set(u, size.x, 0, 0), u), transverse)
    this.add(rotate(rotation, set(u, 0, size.y, 0), u), transverse)
    this.add(rotate(rotation, set(u, 0, 0, size.z), u), mass / 12)
  }

  solve(t: V3, spin: V3): void {
    const { xx, yy, zz, xy, xz, yz } = this
    const a = yy * zz - yz * yz, b = xz * yz - xy * zz, c = xy * yz - xz * yy
    const d = xx * zz - xz * xz, e = xy * xz - xx * yz, f = xx * yy - xy * xy
    const k = 1 / (xx * a + xy * b + xz * c)
    set(spin, k * (a * t.x + b * t.y + c * t.z), k * (b * t.x + d * t.y + e * t.z),
      k * (c * t.x + e * t.y + f * t.z))
  }
}

// Free the bodies at their actual pivots. Uniform translation plus the
// angular velocity of the broken joint gives opposite end velocities. No
// random launch, second radial hit, or repeated mass for cosmetic fittings.
export class Release {
  readonly fuel: RailFuel[] = []
  wreck?: RailWreck
  private readonly spin = v3()
  private readonly arm = v3()
  private readonly torque = v3()
  private readonly velocity = v3()
  private readonly launch = v3()
  private readonly frame = v3()
  private readonly slip = v3()
  private readonly correction = v3()
  private readonly com = v3()
  private readonly base = v3()
  private readonly local = v3()
  private readonly chassis = v3()
  private readonly truckSize = v3(2.40, 0.92, 2.69)
  private readonly inertia = new StockInertia()

  constructor(private readonly w: World, private readonly rubble: Rubble) {}

  private free(skin: Batch, mass: number, position: V3, rotation: Quat, size: V3,
    cause: DamageCause, hot: boolean, fuel: boolean, lading?: 'tank' | 'flat'): number {
    const v = cross(this.spin, sub(position, this.com, this.arm), this.velocity)
    madd(this.frame, v, 1, v)
    if (lading) madd(v, this.slip, 1, v)
    return this.w.spawnDebris({ skin: hot ? charred(skin) : skin,
      scorchedSkin: !hot && fuel ? charred(skin) : undefined, material: 'steel',
      position, rotation, size, mass, velocity: v, spin: this.spin, cause, lading })
  }

  private centred(skin: Batch, y: number): Batch {
    const out = new Batch(skin.count)
    out.appendTransformed(skin, set(this.local, 0, -y, 0), still)
    return out
  }

  // Resolve a sheared restraint as a relative velocity across the deck.
  // A blow above the sill drives the cargo; a stopped underframe lets it
  // overrun. Compression alone can't pull the cargo through its bearing.
  private shear(car: Wagon, onLoad: boolean, impulse: V3, remaining: number): number {
    const { slip, frame, launch, arm, torque, correction, spin, com } = this
    copy(launch, frame)
    set(slip, 0, 0, 0)
    const { load, axes, freight, mass, spec } = car
    if (!load || remaining <= 0) return 0
    const drive = onLoad ? 1 / load.mass : -1 / spec.mass
    const lift = dot(impulse, axes[1]) * drive
    const speed = Math.sqrt(Math.max(0, lengthSq(impulse) * drive * drive - Math.min(0, lift) ** 2))
    // Effective yield speeds (m/s), not static lock ratings. Welded tank
    // saddles resist more than the four corner locks of a container.
    const yieldSpeed = car.role === 'tank' ? 1.8 : 0.9
    if (speed <= yieldSpeed) return 0
    scale(impulse, drive, slip)
    if (lift < 0) madd(slip, axes[1], -lift, slip)
    scale(slip, Math.min(5, speed - yieldSpeed) / speed, slip)

    // Project out rigid translation and rotation. The two mass groups
    // exchange equal impulses; their offset couple must also be removed.
    // This mode is then energy-orthogonal to the rigid launch.
    const fraction = load.mass / mass
    cross(sub(freight, com, arm), slip, torque)
    scale(torque, load.mass, torque)
    this.inertia.solve(torque, correction)
    const energy = 0.5 * (spec.mass * fraction * lengthSq(slip) - dot(torque, correction))
    let k = energy > remaining ? Math.sqrt(remaining / energy) : 1
    const a = lengthSq(correction), b = dot(spin, correction)
    const margin = Math.max(0, 3.6 ** 2 - lengthSq(spin))
    if (k * (a * k - 2 * b) > margin) k = (b + Math.sqrt(b * b + a * margin)) / a
    scale(slip, k, slip)
    madd(launch, slip, -fraction, frame)
    madd(spin, correction, -k, spin)
    return energy * k * k
  }

  break(car: Wagon, strike: V3, impulse: V3, work: number, onLoad: boolean): void {
    const { mass, spec, load, trucks, axes, cause } = car
    const { spin, torque, arm, launch, chassis, com, w } = this
    const truckMass = load ? 3.72 : 8.9
    const chassisMass = spec.mass - 2 * truckMass
    const bottom = 0.94
    const height = (load ? deckTop : spec.height) - bottom
    const y = bottom + height / 2
    const base = madd(car.origin, axes[1], y, this.base)
    scale(base, chassisMass / mass, com)
    for (const t of trucks) madd(com, t.anchor, truckMass / mass, com)
    if (load) madd(com, car.freight, load.mass / mass, com)
    set(chassis, spec.width, height, spec.length - 1.09)
    const { inertia } = this
    inertia.clear()
    inertia.part(chassisMass, chassis, car.rotation, base, com)
    for (const t of trucks) inertia.part(truckMass, this.truckSize, t.rotation, t.anchor, com)
    if (load) inertia.part(load.mass, load.size, car.rotation, car.freight, com, car.role === 'tank')
    cross(sub(strike, com, arm), impulse, torque)
    inertia.solve(torque, spin)
    madd(car.velocity, impulse, 1 / mass, launch)
    // Preserve net impulse. A crush at the far drawbar consumes torque
    // rather than converting the same work to translation AND rotation.
    const translation = 0.5 * mass * lengthSq(launch)
    const incoming = 0.5 * mass * lengthSq(car.velocity)
    const rotation = 0.5 * dot(spin, torque)
    const available = Math.max(0, incoming + work - translation)
    const limit = Math.max(1, lengthSq(spin) / (3.6 ** 2),
      rotation > available ? rotation / available : 1)
    if (limit > 1) scale(spin, 1 / Math.sqrt(limit), spin)
    const shear = this.shear(car, onLoad, impulse, available - rotation / limit)
    const hot = car.heat >= 14
    const truck = this.centred(car.gear, wheelRadius)
    for (const t of trucks)
      this.free(truck, truckMass, t.anchor, t.rotation, this.truckSize, cause, false, false)
    const body = this.free(this.centred(car.skin, y), chassisMass, base, car.rotation, chassis,
      cause, hot, !load)
    const payload = load ? this.free(load.skin, load.mass, car.freight, car.rotation, load.size,
      cause, hot, !!car.fuel, car.role === 'tank' ? 'tank' : 'flat') : body
    if (car.fuel) this.fuel.push(new RailFuel(payload, car, load ? car.freight : base, strike, this.rubble))
    const energy = Math.max(incoming, translation + rotation / limit + shear, work === Infinity ? 0 : work)
    const active = this.wreck
    const fuel = car.fuel > 0
    if (!active || active.tick !== w.tick || energy * (fuel ? 1.35 : 1) > active.energy * (active.fuel ? 1.35 : 1)) {
      this.wreck = { tick: w.tick, at: copy(strike), axis: copy(axes[2]), velocity: copy(launch),
        energy, fuel, car: car.id }
    }
    const strength = clamp(Math.sqrt(energy / 3000), 0.29, 2.38)
    w.effects.sound('girder', strike, Math.min(1.28, strength), 0.72)
    w.effects.sound('landing', strike, Math.min(1.35, strength), 0.85)
    w.effects.shake(strike, strength * 0.58)
    w.effects.burst('sparks', strike, strength, launch)
    w.effects.burst('dust', car.origin, strength * 0.6, car.velocity)
  }
}
