import {
  damageWeight,
  rayBox,
  raySphere,
  recordHit,
  segmentDistanceSq,
  segmentT,
} from '../core/damage'
import {
  add,
  alignY,
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  lengthSq,
  lerp3,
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
import type { Quat, V3 } from '../core/math'
import { PLAYER_ID, STEP } from '../core/world'
import type {
  BodyView,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  Ray,
  RayHit,
  RaySource,
} from '../core/world'
import type { ResponseContext, Unit, UnitKind } from './squad'

type Mount = 'turret' | 'gun' | 'rotor'
interface Panel {
  min: V3
  max: V3
  mount?: Mount
}
interface Engine {
  center: V3
  radius: number
}
type Part = Panel | Engine

function box(x: number, y: number, z: number, width: number, height: number, depth: number): Panel {
  return {
    min: v3(x - width / 2, y - height / 2, z - depth / 2),
    max: v3(x + width / 2, y + height / 2, z + depth / 2),
  }
}

// Indices are permanent part IDs. In particular the two nacelles are separate
// from the armoured wing roots; there is open air fore and aft of each one.
const shapes: Record<UnitKind, readonly Part[]> = {
  police: [box(0, -0.28, 0, 2, 1.14, 4.8), box(0, 0.51, 0.19, 1.65, 0.68, 2.55)],
  tank: [
    box(0, -0.48, 0, 3.8, 1.84, 8.4),
    { ...box(0, 0, 0.65, 3.1, 1.4, 3.9), mount: 'turret' },
    { ...box(0, 0, -3.4, 0.34, 0.34, 4.8), mount: 'gun' },
  ],
  helicopter: [
    box(0, 0, -0.55, 3.4, 3.1, 6.9),
    box(0, -0.25, -4, 2.7, 2.3, 2.2),
    box(0, 0.35, 4.05, 1, 1, 3.1),
    box(0, 0.74, 6.85, 0.55, 0.7, 2.7),
    box(0, 1.12, 7.93, 0.35, 2.1, 1.02),
    box(0, 1.9, 0, 0.53, 0.9, 0.53),
    { ...box(0, 0, 0, 14.6, 0.1, 0.34), mount: 'rotor' },
    { ...box(0, 0, 0, 0.34, 0.1, 14.6), mount: 'rotor' },
  ],
  jet: [
    box(0, 0, 0.8, 2.35, 1.9, 10.6),
    box(0, 0, -5.35, 1.44, 1.4, 2.3),
    box(0, -0.13, -7.22, 0.72, 0.68, 1.56),
    box(0, 0.94, -3.04, 1.29, 1.15, 3.46),
    box(0, -0.23, 3.23, 3.32, 1.46, 8.56),
    box(-2.36, 0, 0.83, 2.6, 0.52, 5.1),
    box(2.36, 0, 0.83, 2.6, 0.52, 5.1),
    box(-4.55, 0, 2.06, 1.9, 0.32, 2.48),
    box(4.55, 0, 2.06, 1.9, 0.32, 2.48),
    box(0, 0.13, 6.24, 6.4, 0.31, 1.97),
    box(-1.28, 1.25, 5.98, 0.32, 2.45, 2.3),
    box(1.28, 1.25, 5.98, 0.32, 2.45, 2.3),
  ],
  bastion: [
    box(0, -2, 2, 28, 12, 36),
    { center: v3(-31, 0, 4), radius: 8 },
    { center: v3(31, 0, 4), radius: 8 },
    box(0, 3, 0, 28, 2, 60),
    box(0, -1.5, -19, 26, 8, 6),
    box(0, 0.4, -25, 24, 4, 6),
    box(0, -1, 23, 26, 9, 6),
    box(0, 0.8, 27.5, 23, 3, 3),
    box(-18.5, 0.5, 4, 9, 5, 14),
    box(18.5, 0.5, 4, 9, 5, 14),
    box(10, 6.5, 4, 5, 5, 12),
  ],
}

export function isBastionEngine(part: number): boolean {
  return part >= 0 && 'center' in shapes.bastion[part]
}

const X = v3(1),
  trunnion = v3(0, 0.95, -0.65),
  mast = v3(0, 2.35, 0)

// Principal inverse moments per unit mass. Keep spin in world space so a
// banked jet carries the angular impulse through the handoff to free flight.
function inertia(w: number, h: number, d: number): V3 {
  return v3(12 / (h * h + d * d), 12 / (w * w + d * d), 12 / (w * w + h * h))
}
const angular: Record<UnitKind, V3> = {
  police: inertia(2, 1.7, 4.8),
  tank: inertia(3.8, 3.1, 8.4),
  helicopter: inertia(3.4, 3.1, 14),
  jet: inertia(11, 4, 16),
  bastion: inertia(82, 18, 60),
}

function inverse(q: Quat, out: Quat): Quat {
  set(out, -q.x, -q.y, -q.z)
  out.w = q.w
  return out
}

// The targeting boxes are intentionally coarse. Snap a contact to the
// nearest visible sheet, not to a corner in open air or inside the keel.
// Symmetry is about X=0; U runs along the sheet, V across it.
function sheet(at: V3, normal: V3, width: number, depth: number) {
  const n = normalize(normal)
  const u = n.x === 0 ? X : v3(0, 0, 1)
  return { at, n, u, v: cross(n, u), width, depth }
}
const skin = [
  sheet(v3(0, 4.08, 0), v3(0, 1), 13.6, 28.8),
  sheet(v3(0, -8.62, 2), v3(0, -1), 7.8, 17),
  sheet(v3(0, -3.1, -22.6), v3(0, -13.2, -10.4), 8.3, 8.1),
  sheet(v3(0, -3.1, 24.5), v3(0, -9, 10.4), 8.3, 6.6),
  sheet(v3(13.1, -1.65, 2), v3(1, -0.277), 17.5, 2.85),
  sheet(v3(11.47, -6.94, 2), v3(1, -0.627), 17.3, 1.5),
  sheet(v3(14.9, 3.2, 0), v3(1), 24, 0.65),
  sheet(v3(18.3, 2.97, 4), v3(0, 1), 2.95, 6.6),
  sheet(v3(17.55, -1.17, 4), v3(0, -1), 3.6, 6.3),
]
const island = sheet(v3(10.4, 7.04, 4), v3(0, 1), 2.5, 5.3)

function hullSkin(p: V3, normal: V3, scratch: V3): void {
  const sign = p.x < 0 ? -1 : 1
  p.x *= sign
  let best = Infinity
  let winner = skin[0]
  const count = skin.length + (sign > 0 ? 1 : 0)
  for (let i = 0; i < count; i++) {
    const face = i === skin.length ? island : skin[i]
    const { at, u, v, width, depth } = face
    sub(p, at, scratch)
    const a = clamp(dot(u, scratch), -width, width)
    const b = clamp(dot(v, scratch), -depth, depth)
    madd(madd(at, u, a, scratch), v, b, scratch)
    const d = distanceSq(p, scratch)
    if (d >= best) continue
    best = d
    winner = face
    copy(scratch, normal)
  }
  set(p, normal.x * sign, normal.y, normal.z)
  set(normal, sign * winner.n.x, winner.n.y, winner.n.z)
  if (winner === skin[0]) {
    if (p.x * p.x + (p.z - 14) ** 2 < 48) p.y = 5.21
    else if (Math.abs(p.x) < 10 && Math.abs(p.z + 13) < 5) p.y = 4.61
  }
}

// A damage sweep in the part's frame uses direction = end - start, not a
// unit vector. Minimize distance to the occupied surface divided by radius.
// For convex parts, d'(t)r(t) - d(t)r'(t) is monotone even on a tapered fan.
// Test the caps first; only a sweep straddling the minimum needs subdivision.
function closest(part: Part, ray: Ray, event: DamageEvent, out: V3): void {
  const { origin, direction } = ray
  const dr = event.endRadius - event.radius
  let lo = 0,
    hi = 1,
    t = 0
  for (let i = 0; i < 20; i++) {
    const x = origin.x + direction.x * t
    const y = origin.y + direction.y * t
    const z = origin.z + direction.z * t
    if ('center' in part) {
      const { center, radius } = part
      set(out, x - center.x, y - center.y, z - center.z)
      const d2 = lengthSq(out)
      if (d2 <= radius * radius) {
        set(out, x, y, z)
        return
      }
      madd(center, out, radius / Math.sqrt(d2), out)
    } else {
      const { min, max } = part
      set(out, clamp(x, min.x, max.x), clamp(y, min.y, max.y), clamp(z, min.z, max.z))
    }
    if (!event.to) return
    const dx = x - out.x,
      dy = y - out.y,
      dz = z - out.z
    const slope =
      (dx * direction.x + dy * direction.y + dz * direction.z) * (event.radius + dr * t) -
      (dx * dx + dy * dy + dz * dz) * dr
    if (slope === 0) return
    if (slope < 0) lo = t
    else hi = t
    if (lo === hi) return
    t = i === 0 ? 1 : (lo + hi) * 0.5
  }
}

// A two-handed smash and a fan of fire can each deposit several independent
// local events. Keep their footprints for the city but not extra hits on a
// single vehicle. Weak keys let the manager retire wrecks without a second list.
class Exposure {
  readonly shove = { id: 0, instigator: 0 }
  stroke = -Infinity
  power = 0
  peak = 0
  tick = -Infinity
  fuel = 0
  spent = 0
  heat = 0
}

export class Hulls implements RaySource, DamageReceiver {
  private readonly exposure = new WeakMap<Unit, Exposure>()
  private readonly local = { origin: v3(), direction: v3(), range: 0 }
  private readonly joint = { origin: v3(), direction: v3(), range: 0 }
  private readonly inv = quat()
  private readonly pose = quat()
  private readonly pitch = quat()
  private readonly normal = v3()
  private readonly point = v3()
  private readonly contact = v3()
  private readonly delta = v3()
  private readonly force = v3()
  private impulseShare = 1
  private motorHit = false
  private rayContact = false

  constructor(private readonly ctx: ResponseContext) {}

  nearby(center: Readonly<V3>, radius: number, visit: (b: BodyView) => void): void {
    for (const u of this.ctx.units) {
      if (u.mode !== 'scrap' && distanceSq(center, u.position) <= (radius + u.radius) ** 2) visit(u)
    }
  }

  private localize(u: Unit, origin: Readonly<V3>, direction: Readonly<V3>): void {
    const q = inverse(u.orientation, this.inv),
      r = this.local
    rotate(q, sub(origin, u.position, r.origin), r.origin)
    rotate(q, direction, r.direction)
  }

  private articulate(u: Unit, mount: Mount): Ray {
    const { pose, local, joint } = this
    const rotor = mount === 'rotor'
    yawQuat(rotor ? u.rotor : u.turret, pose)
    if (mount === 'gun') quatMul(pose, axisAngle(X, u.gun, this.pitch), pose)
    const q = inverse(pose, this.inv)
    rotate(q, sub(local.origin, rotor ? mast : trunnion, joint.origin), joint.origin)
    rotate(q, local.direction, joint.direction)
    joint.range = local.range
    return joint
  }

  trace(ray: Ray, nearest: RayHit): void {
    const { normal, local } = this
    for (const u of this.ctx.units) {
      if (u.id === ray.ignore || u.mode === 'scrap') continue
      const entry = raySphere(ray, u.position, u.radius)
      if (entry === Infinity || entry > nearest.distance) continue
      this.localize(u, ray.origin, ray.direction)
      const parts = shapes[u.kind]
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        local.range = Math.min(ray.range, nearest.distance)
        let distance: number
        if ('center' in part) distance = raySphere(local, part.center, part.radius, normal)
        else {
          const r = part.mount ? this.articulate(u, part.mount) : local
          distance = rayBox(r, part.min, part.max, normal)
          if (distance !== Infinity && part.mount) rotate(this.pose, normal, normal)
        }
        if (distance !== Infinity)
          recordHit(
            ray,
            nearest,
            distance,
            u.id,
            u.kind,
            i,
            rotate(u.orientation, normal, normal),
            u,
          )
      }
    }
  }

  // Return one winning weight, retaining its point and the unamplified force.
  // Mouth rays resolve before aircraft movement; keep that exact contact
  // even if a thin wing has crossed the cut by the time the FIFO is drained.
  private impact(u: Unit, e: DamageEvent): number {
    const { world } = this.ctx
    const { contact, point, local, delta } = this
    const parts = shapes[u.kind]
    this.rayContact = false
    if ((e.kind === 'beam' || e.kind === 'thermal') && e.source === PLAYER_ID && e.amount > 0) {
      const { hit } = world.aim
      if (hit.id === u.id && distanceSq(hit.point, e.from) < 1e-8) {
        copy(e.from, contact)
        this.rayContact = true
        this.motorHit = u.kind === 'bastion' && isBastionEngine(hit.part)
        return this.motorHit ? 2 : 1
      }
    }
    const d2 = e.to ? segmentDistanceSq(e.from, e.to, u.position) : distanceSq(e.from, u.position)
    if (d2 > (u.radius + Math.max(e.radius, e.endRadius)) ** 2) return 0
    this.localize(u, e.from, sub(e.to ?? e.from, e.from, delta))
    let peak = 0
    for (const part of parts) {
      const engine = 'center' in part
      if (!engine && peak >= 1) continue
      const mount = !engine && part.mount
      closest(part, mount ? this.articulate(u, mount) : local, e, point)
      if (mount) add(rotate(this.pose, point, point), mount === 'rotor' ? mast : trunnion, point)
      add(rotate(u.orientation, point, point), u.position, point)
      const weight = damageWeight(e, point) * (engine ? 2 : 1)
      if (weight <= peak) continue
      peak = weight
      this.motorHit = engine
      copy(point, contact)
      if (peak === 2 || (peak === 1 && u.kind !== 'bastion')) break
    }
    return peak
  }

  // Deposit only the winning, post-deduplication loss. Scanning a cut
  // leaves a chain of independent punctures; dwelling deepens one hole.
  private scar(u: Unit, damage: number, kind: DamageEvent['kind']): void {
    const scars = u.scars!
    const { point, normal, delta } = this
    const { tick, time, aim } = this.ctx.world
    const origin = this.rayContact ? aim.hit.center : u.position
    rotate(inverse(u.orientation, this.inv), sub(this.contact, origin, point), point)
    let motor = -1
    if (this.motorHit) {
      motor = (point.x < 0 ? 0 : 2) + (Math.abs(point.x) > 31 ? 1 : 0)
      const fan = scars.motors[motor]
      fan.loss = Math.min(1, fan.loss + damage / 185)
      sub(point, fan.pivot, point)
      rotate(axisAngle(X, -0.12 - 1.14 * u.flap, this.pitch), point, point)
      const r = Math.hypot(point.x, point.y)
      if (Math.abs(point.z) > 5.9 && r < 4.8) {
        const end = Math.sign(point.z)
        set(normal, 0, 0, end)
        set(point, point.x * 0.61, point.y * 0.61, end * 7.71)
      } else {
        if (r > 0) set(normal, point.x / r, point.y / r, 0)
        else set(normal, 0, 1, 0)
        set(point, normal.x * 4.2, normal.y * 4.2, clamp(point.z, -5.6, 5.6))
      }
    } else hullSkin(point, normal, delta)

    let index = -1,
      weakest = 0
    let best = motor < 0 ? 3.5 ** 2 : 2.5 ** 2
    for (let i = 0; i < scars.count; i++) {
      const site = scars.sites[i]
      if (site.damage < scars.sites[weakest].damage) weakest = i
      if (site.motor !== motor) continue
      const d = distanceSq(point, site.at)
      if (d >= best) continue
      best = d
      index = i
    }
    if (index < 0) {
      index = scars.count < scars.sites.length ? scars.count++ : weakest
      const site = scars.sites[index]
      site.motor = motor
      site.damage = 0
      site.hotUntil = 0
      site.next = tick
      copy(point, site.at)
      alignY(normal.x, normal.y, normal.z, site.face)
      // Cant the fracture within its tangent plane, never out of the skin.
      const skew = 0.52 * Math.sin(point.x * 7.6 + point.y + point.z * 3.7)
      quatMul(site.face, yawQuat(skew, this.pitch), site.face)
    }
    const site = scars.sites[index]
    site.damage += damage
    site.struck = tick
    // Mechanical tears spark briefly; they don't anneal a plate like a
    // sustained beam. A subsequent cold strike can't chill hot metal.
    const hot = kind === 'thermal' || kind === 'beam' || kind === 'blast'
    const duration = hot ? 1.42 + Math.min(3, site.damage * 0.021) : motor < 0 ? 0.46 : 1.15
    site.hotUntil = Math.max(site.hotUntil, time + duration)
  }

  private history(u: Unit): Exposure {
    let a = this.exposure.get(u)
    if (!a) this.exposure.set(u, (a = new Exposure()))
    return a
  }

  private kick(u: Unit, e: DamageEvent): void {
    const { force, contact, delta, normal } = this
    const weight = damageWeight(e, contact, 0, force)
    if (!e.direction && segmentDistanceSq(e.from, e.to ?? e.from, contact) < 1e-12) {
      // A blast inside the hull has no surface normal. Use the centre's
      // side of the sweep, preserving the sign of an implosion pull.
      const end = e.to ?? e.from
      lerp3(e.from, end, segmentT(e.from, end, u.position), force)
      sub(u.position, force, force)
      const d2 = lengthSq(force)
      if (!d2) return
      scale(force, (weight * e.impulse) / Math.sqrt(d2), force)
    }
    // Plastic yielding limits the transferred delta-v, not inherited speed.
    const max = e.kind === 'kinetic' && e.parentId !== 0 ? 13 : 32
    scale(force, this.impulseShare / Math.max(u.mass, Math.sqrt(lengthSq(force)) / max), force)
    add(u.velocity, force, u.velocity)
    // Patrol retains the root of a displacement into water or a roadblock.
    // Subsequent hits on the falling wreck must never rewrite its kill.
    if (u.hp > 0 && (u.kind === 'police' || u.kind === 'tank') && lengthSq(force) > 0.25 ** 2) {
      const { shove } = this.history(u)
      shove.id = e.id
      shove.instigator = e.instigator
      u.cause = shove
    }
    cross(sub(contact, u.position, delta), force, normal)
    rotate(inverse(u.orientation, this.inv), normal, normal)
    const k = angular[u.kind]
    set(normal, normal.x * k.x, normal.y * k.y, normal.z * k.z)
    add(u.spin, rotate(u.orientation, normal, normal), u.spin)
    const spin2 = lengthSq(u.spin)
    if (spin2 > 36) scale(u.spin, 6 / Math.sqrt(spin2), u.spin)
  }

  private loss(u: Unit, e: DamageEvent, weight: number): number {
    const raw = e.amount * weight
    if (e.kind === 'beam' && u.kind === 'jet') return raw * 4
    if (e.kind === 'thermal' && u.kind === 'tank') weight *= 0.72
    const stroke = e.kind === 'kinetic' && e.falloff === 'flat' && e.direction
    if (e.source !== PLAYER_ID || (!stroke && e.kind !== 'thermal')) return e.amount * weight
    const { tick } = this.ctx.world
    const a = this.history(u)
    if (stroke) {
      // Tail contacts can span half a second. A new claw starts at least
      // .65 s later. Only upgrade an earlier hull hit to the engine bonus.
      if (tick - a.stroke > 0.55 / STEP || a.power !== e.amount) {
        a.stroke = tick
        a.power = e.amount
        a.peak = 0
      }
      const previous = a.peak
      if (previous) this.impulseShare = 0 // A second fist can upgrade damage, not launch twice.
      a.peak = Math.max(raw, previous)
      return a.peak - previous
    }
    // Furnace samples the outer fan every six ticks. Bank that much heat,
    // never a full tank's worth of missed ticks on a newly acquired target.
    if (a.tick !== tick) {
      a.fuel = Math.min(15, a.fuel - a.spent + (tick - a.tick) * 150 * STEP)
      a.spent = a.heat = 0
      a.tick = tick
    }
    const deposit = Math.min(a.fuel, e.amount)
    this.impulseShare = Math.max(0, deposit - a.spent) / e.amount
    a.spent = Math.max(a.spent, deposit)
    const previous = a.heat
    a.heat = Math.max(previous, deposit * weight)
    return a.heat - previous
  }

  applyDamage(event: DamageEvent, _sink: DamageSink): void {
    if (!event.amount && !event.impulse) return
    for (const u of this.ctx.units) {
      if (u.mode === 'scrap' || u.id === event.source || (!u.hp && !event.impulse)) continue
      const weight = this.impact(u, event)
      if (!weight) continue
      this.impulseShare = 1
      const damage = event.kind === 'roar' || !event.amount ? 0 : this.loss(u, event, weight)
      if (event.impulse && this.impulseShare) this.kick(u, event)
      if (u.hp <= 0 || damage <= 0) continue
      if (u.scars) this.scar(u, damage, event.kind)
      u.hurt = 0.14
      u.hp = Math.max(0, u.hp - damage)
      if (!u.hp) {
        u.cause = { id: event.id, instigator: event.instigator }
        this.ctx.mission.down(u)
      }
    }
  }
}
