import { clamp, copy, distance, dot, length, lerp3, madd, scale, set, smoothstep, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone } from '../core/rig'
import type { DrawFrame } from '../core/scene'
import { Action, PLAYER_ID, RayHit, STEP, TERRAIN_ID, waterLevel } from '../core/world'
import type { Titan } from '../core/world'
import type { Slice } from '../play/slice'
import { TUNING } from './combat'
import { JetFront } from './jet-front'
import type { Rival } from './rival'
import { ShearKnot } from './shear-knot'

export interface FrontView {
  readonly at: V3
  readonly axis: V3
  readonly velocity: V3
  readonly a: V3
  readonly b: V3
  readonly left: Titan
  readonly right: Titan
  readonly start: number
  readonly age: number
  readonly pressure: number
  readonly speed: number
  readonly radius: number
  readonly active: boolean
  readonly end: number
  readonly winner: number
  readonly bracing: boolean
}

type Fighter = Rival['hero']

// A spreading hot plume catches a wider stream than a focused cut. The
// cooler inward flow around the gravity well has the shortest dense core.
const slope = { vesper: 0.026, caldera: 0.132, nacre: 0.066 }
const thrust = { vesper: 1.05, caldera: 1.16, nacre: 1.01 }
const RECOIL = 18500
const PERIOD = 18

function plant(f: Fighter): number {
  const { input, player } = f.world
  if (!(input.held & Action.Sprint) || input.moveForward || input.moveRight) return 0
  return f.poise.bearing * (1 - smoothstep(1.5, 8, Math.hypot(player.velocity.x, player.velocity.z)))
}

// No new target in the world. Solve on a moving plane normal to the
// line of the two posed outlets. The finite jet sections must overlap on
// that plane and both incoming paths must still be unobstructed.
export class PressureLock implements FrontView {
  readonly at = v3()
  readonly axis = v3()
  readonly velocity = v3()
  readonly a = v3()
  readonly b = v3()
  start = -Infinity
  end = -Infinity
  age = 0
  pressure = 0
  speed = 0
  radius = 0
  active = false
  winner = 0
  bracing = false
  private readonly streams = new JetFront()
  private readonly knot = new ShearKnot()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: 0 }
  private readonly stop = new RayHit()
  private readonly normal = v3()
  private readonly lhs = v3()
  private readonly rhs = v3()
  private readonly focus = v3()
  private readonly impulse = v3()
  private readonly blast = {
    kind: 'blast' as const, from: this.at, radius: 0, source: TERRAIN_ID,
    amount: 0, impulse: 0, groundCoupling: 0.45,
  }
  private offset = 0
  private leftLoad = 0
  private rightLoad = 0

  constructor(readonly left: Titan, readonly right: Titan) {}

  private clear(w: Slice, f: Fighter, intersection: V3): boolean {
    const { ray } = this
    copy(f.world.player.mouth, ray.origin)
    ray.ignore = f.id
    const d = sub(intersection, ray.origin, ray.direction)
    ray.range = length(d)
    if (ray.range < 1 || ray.range > TUNING[f.world.options.titan].reach) return false
    scale(d, 1 / ray.range, d)
    return !w.raycast(ray, this.stop)
  }

  // Both a reach test on the original path and a test to the actual
  // compression point. A narrow facade between two grazing jets cuts the
  // feedback loop, even if the two mouths can see each other over it.
  private incident(w: Slice, f: Fighter, along: number, sign: number, spot: V3): number {
    const d = f.pilot.beamAxis
    const cosine = sign * dot(this.normal, d)
    if (cosine < 0.84) return 0
    const span = along / cosine
    madd(f.world.player.mouth, d, span, spot)
    if (!this.clear(w, f, spot)) return 0
    // Normal momentum flux is proportional to the square of incidence.
    return cosine * cosine * smoothstep(0.84, 0.99, cosine)
  }

  private meet(w: Slice, hero: Fighter, cpu: Fighter): boolean {
    const p = hero.world.player, q = cpu.world.player
    if (p.power !== 'channeling' || q.power !== 'channeling' || w.tick - this.end < 24) return false
    const n = sub(q.mouth, p.mouth, this.normal)
    const span = length(n)
    if (span < 23 || span > TUNING[this.left].reach + TUNING[this.right].reach) return false
    scale(n, 1 / span, n)
    const half = span / 2
    const margin = Math.min(half - 1, 7 + (this.active ? this.pressure * 3 : 0))
    const shift = this.active ? this.offset + this.speed * STEP : 0
    const a = clamp(half + shift, margin, span - margin), b = span - a
    const ia = this.incident(w, hero, a, 1, this.lhs)
    if (!ia) return false
    const ib = this.incident(w, cpu, b, -1, this.rhs)
    if (!ib) return false
    const ra = 2.1 + slope[this.left] * a, rb = 2.1 + slope[this.right] * b
    // Entrainment around a formed front keeps two channels coupled over
    // small gait oscillations, but cannot capture a new, wide miss.
    const tolerance = ra + rb + (this.active ? 2.5 + this.radius : 0)
    const separation = distance(this.lhs, this.rhs) / tolerance
    if (separation >= 1) return false
    const at = lerp3(this.lhs, this.rhs, ra / (ra + rb), this.focus)
    if (!this.clear(w, hero, at) || !this.clear(w, cpu, at)) return false

    if (!this.active) {
      this.start = w.tick
      this.active = true
      this.age = this.winner = this.pressure = this.speed = 0
      set(this.velocity, 0, 0, 0)
      w.effects.shake(at, 0.62)
    } else {
      const d = sub(at, this.at, this.impulse)
      scale(d, 1 / STEP, d)
      // A crosswind or an abrupt turn shears the jets apart; never teleport
      // stored pressure through a solid from one end of an avenue to another.
      const travel = length(d) * STEP
      if (travel > 6) return false
      if (travel > 0.01) {
        const ray = this.ray
        copy(this.at, ray.origin)
        scale(d, STEP / travel, ray.direction)
        ray.range = travel
        if (w.raycast(ray, this.stop, 'architecture')) return false
      }
      lerp3(this.velocity, d, 0.25, this.velocity)
    }
    copy(n, this.axis)
    copy(at, this.at)
    copy(p.mouth, this.a)
    copy(q.mouth, this.b)
    this.age++
    this.offset = a - half
    const supportA = plant(hero), supportB = plant(cpu)
    this.bracing = supportA > 0.24
    this.leftLoad = 1 + 0.58 * supportA
    this.rightLoad = 1 + 0.58 * supportB
    const align = 1 - 0.74 * separation ** 2
    const fa = ia * thrust[this.left] * (1 + 0.55 * supportA) * Math.min(this.leftLoad, p.energy / (20 * STEP))
    const fb = ib * thrust[this.right] * (1 + 0.55 * supportB) * Math.min(this.rightLoad, q.energy / (20 * STEP))
    const ram = clamp(dot(p.velocity, n) + dot(q.velocity, n), -15, 15)
    // Effective mass of the entrained material grows as the pocket fills.
    // Opposed flux stores energy; only the difference accelerates the front.
    // The first contact vents sideways. It takes a few tenths of a
    // second for the dense core to form and transmit full axial thrust.
    const coupling = 0.12 + 0.88 * smoothstep(0.06, 0.65, this.pressure)
    // Resolve the sustained component at the heels as well as the brief
    // kicks at the jaws. Only recoil() below puts momentum on the motor.
    const thrustScale = (RECOIL / (PERIOD * STEP)) * align * coupling
    hero.poise.oppose(n, fa * thrustScale, supportA)
    cpu.poise.oppose(n, -fb * thrustScale, supportB)
    const push = 98 * (fa - fb) * align * coupling + 2 * ram
    this.speed = clamp(this.speed + STEP * (push / (1 + 0.45 * this.pressure) - 2.1 * this.speed), -67, 67)
    const trapped = Math.min(fa, fb) * align
    this.pressure = clamp(this.pressure + STEP * (1.25 * trapped - 0.28 * this.pressure), 0, 1)
    this.radius = 3.2 + 6.4 * Math.sqrt(this.pressure)
    if (this.age === 1 || this.age % 9 === 0) {
      // Force per area goes as jet speed squared. A narrow cutting
      // stream driving a wider one sheds faster eddies than the reverse.
      // Symmetric in the two mouths; the listener adds Doppler separately.
      const flux = fa + fb
      const drive = Math.sqrt(align * flux / (thrust[this.left] + thrust[this.right]))
      const pinch = (fa - fb) / Math.max(0.01, flux) * ((rb - ra) / (ra + rb))
      const pitch = clamp(1 + 0.18 * (drive - 1) + 0.42 * pinch, 0.78, 1.18)
      const gain = 0.52 + 0.38 * drive
      if (this.age === 1) w.effects.sound('lock', this.at, 1.12 * gain, pitch)
      else w.effects.sound('shear', this.at, (0.78 + 0.37 * this.pressure) * gain,
        (0.9 + 0.23 * this.pressure) * pitch)
    }
    // Do not retain the natural impact on the far side of the seam. A
    // weather diversion and the game camera must see the shorter path too.
    this.shorten(hero)
    this.shorten(cpu)
    if (Math.abs(shift) >= half - margin) this.winner = shift < 0 ? -1 : 1
    return true
  }

  private shorten(f: Fighter): void {
    const { player, aim } = f.world
    const { hit } = aim
    hit.id = hit.part = -1
    hit.kind = 'miss'
    hit.mass = Infinity
    hit.striking = false
    hit.distance = distance(player.mouth, this.at)
    copy(this.at, hit.point)
    set(hit.normal, 0, 0, 0)
    set(hit.velocity, 0, 0, 0)
    set(hit.center, 0, 0, 0)
    aim.obstructed = true
  }

  private recoil(f: Fighter, sign: number, load: number): void {
    const p = f.world.player
    const drive = (RECOIL * load * sign) / f.mass
    const j = scale(this.axis, drive, this.impulse)
    p.velocity.x -= j.x
    p.velocity.z -= j.z
    const bite = f.poise.bearing * (load > 1 ? 0.87 : 0.39)
    if (bite) f.poise.pushOff(j, bite, 'jet')
    scale(j, -1 / Math.abs(drive), j)
    f.pilot.rig.load(p.mouth, j, Math.abs(drive), Bone.Jaw)
  }

  private backflush(f: Fighter): void {
    const { player } = f.world
    // A jet forced back into its outlet cannot keep emitting. It needs
    // another full charge, in addition to any real loss of balance.
    if (player.power !== 'exhausted') {
      player.power = 'idle'
      player.charge = 0
    }
    const j = scale(this.axis, this.winner * this.pressure * 730000, this.impulse)
    const share = 1 / f.mass
    madd(player.velocity, j, share, player.velocity)
    f.pilot.rig.load(player.mouth, j, share, Bone.Jaw)
    f.poise.hit(player.mouth, Bone.Jaw, j, share, this.at, 'wave')
  }

  private rupture(w: Slice, hero: Fighter, cpu: Fighter): void {
    const { at, pressure, winner, axis, blast } = this
    this.active = false
    this.end = w.tick
    const force = pressure * (winner ? 1 : 0.64)
    blast.source = winner ? winner > 0 ? PLAYER_ID : cpu.id : TERRAIN_ID
    blast.amount = 285 * force
    blast.radius = 9 + 40 * Math.sqrt(force)
    blast.impulse = 1300 * force
    if (force > 0.025) {
      w.damage.enqueue(blast)
      w.effects.burst('shockwave', at, 0.45 + force)
      w.effects.flash(at, 0xffc47b, blast.radius * 1.6, 36 * force, 0.24)
      w.effects.shake(at, 2.6 * force)
      const level = waterLevel(w, at.x, at.z)
      const reach = blast.radius - Math.abs(level - at.y)
      if (reach > 0 && level > w.terrain.height(at.x, at.z)) {
        w.hydraulics?.plunge(at.x, at.z, reach, 18 * force, 28000 * force, blast.source, blast.source)
        w.effects.burst('splash', set(this.impulse, at.x, level, at.z), 2 * force)
      }
      if (winner) {
        this.backflush(winner > 0 ? cpu : hero)
        w.draft?.gust(at, scale(axis, winner, this.impulse), 12 * force, blast.radius)
      }
    }
    w.effects.sound('blowback', at, 0.8 + 0.55 * force, 1.08 - 0.18 * force)
  }

  step(w: Slice, hero: Fighter, cpu: Fighter, paired: boolean): void {
    const joined = paired && this.meet(w, hero, cpu)
    if (paired) {
      hero.pilot.emit(joined ? this.leftLoad : 0)
      cpu.pilot.emit(joined ? this.rightLoad : 0)
    }
    if (!this.active) return
    const { pressure, at } = this
    if (joined) {
      if (this.age % PERIOD === 3) {
        this.recoil(hero, 1, this.leftLoad)
        this.recoil(cpu, -1, this.rightLoad)
      }
      if (this.age % 6 === 0 && pressure > 0.15) {
        w.damage.enqueue({ kind: 'thermal', source: TERRAIN_ID, from: at,
          amount: 5 * pressure, radius: 1.8 * this.radius, groundCoupling: 0 })
      }
    }
    if (!joined || this.winner) this.rupture(w, hero, cpu)
    if (this.active) this.streams.step(w, w.frame.particles, this)
    this.knot.step(w, w.frame.particles, this)
  }

  draw(w: Slice, frame: DrawFrame): void {
    if (!this.active) return
    this.streams.draw(w, frame, this)
    this.knot.draw(w, frame, this)
  }

  snapshot() {
    if (!this.age) return
    return { at: copy(this.at), a: copy(this.a), b: copy(this.b), velocity: copy(this.velocity),
      active: this.active, start: this.start, age: this.age, pressure: this.pressure,
      speed: this.speed, radius: this.radius, bracing: this.bracing,
      end: this.active ? null : this.end, winner: this.winner }
  }
}
