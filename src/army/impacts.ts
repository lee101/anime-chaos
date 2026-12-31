import { firstHit } from '../core/damage'
import {
  add,
  axisAngle,
  clamp,
  copy,
  cross,
  dot,
  hash32,
  lengthSq,
  lerp3,
  madd,
  normalize,
  normalizeQuat,
  quat,
  quatMul,
  rng,
  rotate,
  scale,
  set,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { ParticleKind as P } from '../core/scene'
import type { Batch, ParticleQueue } from '../core/scene'
import { GRAVITY, RayHit, STEP, waterLevel, wetSample } from '../core/world'
import type { BodyView, DamageCause, Hydraulics, World } from '../core/world'
import { Chunk } from '../sim/debris'
import { Ground } from '../sim/terrain'
import { bladePitch, bladeSkin, jetSurfaces } from './aircraft'
import { airframe } from './flight-deck'
import { carrierPlates, clad, Salvos, type Panel } from './salvage'
import type { Unit, UnitKind } from './squad'

const X = v3(1, 0, 0)
const Z = v3(0, 0, 1)

// Full dimensions in the same local frame as the airframe. Fairings leave
// with the disabling hit; the load-bearing members stay together until impact.
function plate(
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  l: number,
  weight: number,
  loose = false,
): Panel {
  return { offset: v3(x, y, z), size: v3(w, h, l), weight, loose }
}

const parts: Record<UnitKind, (Panel & { blade?: number })[]> = {
  police: [
    plate(0, 0.19, -1.65, 1.6, 0.09, 1.15, 0.05, true),
    plate(0, -0.23, 0, 1.82, 0.55, 2.45, 1),
    plate(0, 0.46, 0.24, 1.53, 0.31, 1.94, 0.15),
    plate(0, -0.15, -1.77, 1.35, 0.52, 0.91, 0.42),
    plate(0, -0.12, 1.8, 1.9, 0.49, 1, 0.18),
  ],
  tank: [
    plate(0, 1.49, 0.26, 1.1, 0.18, 0.98, 0.22, true),
    plate(0, 0.8, 0.18, 2.94, 1.09, 3.15, 14),
    plate(0, -0.41, 0.1, 2.24, 1.12, 4.6, 12),
    plate(0, -0.38, -3, 2.9, 0.88, 1.45, 4),
    plate(0, -0.38, 3.2, 2.6, 0.93, 1.5, 7),
  ],
  helicopter: [
    plate(0, 0, -4.33, 1.89, 1.53, 2.57, 0.95),
    plate(0, 0, -1.12, 2.52, 2.45, 3.59, 2.85),
    plate(0, 0.28, 1.66, 1.9, 1.24, 1.85, 1.76),
    plate(0, 0.54, 5.2, 0.64, 0.76, 4.93, 0.6),
    plate(0, 1.51, 7.28, 0.21, 1.14, 1.27, 0.11, true),
  ],
  jet: [
    plate(0, 0, -5.76, 1.02, 0.75, 3.32, 1.24),
    plate(0, -0.23, -2.09, 1.99, 1.2, 3.86, 2.79),
    { ...plate(0, 0.85, -3.32, 1.48, 0.92, 2.79, 0.15), material: 'glass' },
    plate(0, 0, 1.79, 2.6, 1.24, 3.5, 3.65),
  ],
  bastion: carrierPlates(),
}
for (const side of [-1, 1]) {
  parts.jet.push(
    { ...plate(0.812 * side, -0.154, 5.57, 1.42, 1.41, 3.53, 1.87), tank: 'engine' },
    // Preserve the red tip and swept leading bar as one foil. The hinge
    // and horizontal stabilizer each have a separate load-bearing root.
    { ...plate(3.41 * side, 0.11, 1.04, 3.83, 0.24, 3.71, 0.77), tank: 'wing' },
    { ...plate(3.221 * side, 0.106, 2.964, 3.11, 0.15, 0.77, 0.09), foil: 'flap' },
    { ...plate(2.56 * side, -0.077, 6.36, 1.83, 0.15, 2.11, 0.12), foil: 'tail' },
    {
      ...plate(1.67 * side, 1.72, 6.21, 0.17, 2.24, 2.53, 0.23),
      mount: axisAngle(v3(0, 0, 1), -side * 0.393),
      foil: 'fin',
    },
  )
  parts.helicopter.push(
    plate(2.14 * side, -0.33, -0.99, 1.47, 0.47, 1.44, 0.35),
    {
      ...plate(4.082, 2.35, 0, 6.435, 0.079, 0.343, 0.18),
      blade: side < 0 ? Math.PI : 0,
      skin: bladeSkin,
    },
    {
      ...plate(4.082, 2.35, 0, 6.435, 0.079, 0.343, 0.16, true),
      blade: side * Math.PI * 0.5,
      skin: bladeSkin,
    },
  )
  for (const z of [-1.98, 1.98])
    parts.tank.push(plate(1.56 * side, -0.72, z, 0.69, 1.16, 3.77, 2.25))
}
for (const list of Object.values(parts)) {
  const total = list.reduce((sum, p) => sum + p.weight, 0)
  for (const p of list) p.weight /= total
}
clad(parts.jet, parts.bastion)

const load = {
  police: { radius: 1.3, fuel: 16, blast: 4.2, scale: 0.34 },
  tank: { radius: 2.6, fuel: 68, blast: 8.6, scale: 1.07 },
  helicopter: { radius: 3.1, fuel: 76, blast: 9.7, scale: 1.55 },
  jet: { radius: 4.3, fuel: 111, blast: 13.8, scale: 2.56 },
  bastion: { radius: 10.8, fuel: 182, blast: 26, scale: 4.85 },
}

// A ruptured tank burns only while its actual casing is still in the
// impact neighbourhood. No references into the rubble pool survive a query.
const COOL_TICKS = 270
class Spill {
  born = -Infinity
  readonly at = v3()
  readonly pieces = Array.from({ length: 4 }, () => ({
    id: -1,
    engine: false,
    breached: false,
    found: false,
    position: v3(),
    velocity: v3(),
    vent: v3(),
  }))

  readonly locate = (body: BodyView): void => {
    if (!(body instanceof Chunk)) return
    for (const piece of this.pieces) {
      if (body.id !== piece.id) continue
      const arm = rotate(body.rotation, piece.vent, piece.position)
      add(body.velocity, cross(body.spin, arm, piece.velocity), piece.velocity)
      add(body.position, arm, piece.position)
      piece.found = true
      return
    }
  }
}

// Box faces, edges and corners. Fit the engine points to the circular rim.
function skinPoint(i: number, size: V3, pod: boolean, out: V3): V3 {
  const x = (i % 3) - 1
  const y = (Math.floor(i / 3) % 3) - 1
  const r = pod && x && y ? Math.SQRT1_2 : 1
  return set(
    out,
    size.x * 0.5 * x * r,
    size.y * 0.5 * y * r,
    size.z * 0.5 * (Math.floor(i / 9) - 1),
  )
}

// A borrowed Chunk can be recycled. Save only the last sampled pose and
// incident motion, keyed by the actual ID returned at severance.
class Passage {
  readonly levels = new Float64Array(27)
  readonly position = v3()
  readonly pose = quat()
  readonly velocity = v3()
  readonly spin = v3()
  tick = 0
  counted = false
  bearing: Chunk['support'] | number = null
  crest = false
  readonly deck: boolean
  readonly hull: boolean
  readonly pod: boolean
  readonly outboard: number
  readonly end: number

  constructor({ section, offset }: Panel) {
    this.deck = section === 'deck' || section === 'hold'
    this.hull = this.deck || section === 'end' || section === 'spar'
    this.pod = section === 'pod'
    this.outboard = Math.sign(offset.x)
    this.end = section === 'end' || Math.abs(offset.z) === 24 ? Math.sign(offset.z) : 0
  }

  sample(world: World, size: V3, at: V3, pose: Quat, velocity: V3, spin: V3, arm: V3): void {
    this.tick = world.tick
    copy(at, this.position)
    copy(pose, this.pose)
    this.pose.w = pose.w
    copy(velocity, this.velocity)
    copy(spin, this.spin)
    // Save the actual publication, not rise * dt: two consecutive poses can
    // see the same solve. Only descending points can qualify on the next sweep.
    const flow = world.hydraulics
    if (!flow || velocity.y >= 0.5 * Math.sqrt(lengthSq(size) * lengthSq(spin)) - 3) return
    for (let i = 0; i < 27; i++) {
      if (i === 13) continue
      rotate(pose, skinPoint(i, size, this.pod, arm), arm)
      if (-velocity.y - spin.z * arm.x + spin.x * arm.z < 3.5) continue
      this.levels[i] = flow.level(at.x + arm.x, at.z + arm.z)
    }
  }
}

// Rubble already transfers pressure and dissipates momentum. Resolve the
// perimeter of that same moving mass, never a second radial damage event.
class ShipWash {
  private readonly parts = new Map<number, Passage>()
  private readonly moment = v3()
  private total = 0
  private touching = 0
  private observed = 0
  readonly position = v3()
  landed = false
  private readonly centre = v3()
  private readonly arm = v3()
  private readonly speed = v3()
  private readonly at = v3()
  private readonly old = v3()
  private readonly water: Hydraulics[] = []
  private readonly sweep = { origin: v3(), direction: v3(), range: 0 }
  private readonly contact = new RayHit()
  private readonly lip = v3()
  private readonly first = v3()
  private washed = false
  private peak = 0
  private scrapeAfter = 0
  private readonly born: number
  private particles!: ParticleQueue

  constructor(
    private readonly world: World,
    u: Unit,
  ) {
    this.born = world.tick
    if (world.hydraulics) this.water.push(world.hydraulics)
    copy(u.position, this.centre)
    copy(u.position, this.position)
    for (const part of parts.bastion) {
      if (part.section === 'deck' || part.section === 'hold') this.total += u.mass * part.weight
    }
  }

  register(id: number, part: Panel, at: V3, pose: Quat, velocity: V3, spin: V3): void {
    const panel = new Passage(part)
    panel.sample(this.world, part.size, at, pose, velocity, spin, this.arm)
    this.parts.set(id, panel)
  }

  scrape(at: V3, load: number): void {
    const { tick, effects } = this.world
    if (tick < this.scrapeAfter || load < 85) return
    this.scrapeAfter = tick + Math.ceil(1.65 / STEP)
    const weight = Math.min(1, load / 290)
    effects.sound('scrape', at, 0.41 + 0.49 * weight, 1.04 - weight * 0.16)
  }

  step(particles: ParticleQueue, keel: Keel | undefined): boolean {
    const age = this.world.tick - this.born
    if (age * STEP > (this.landed ? 5.5 : 8)) return false
    if (keel || !this.landed || age % 3 === 1) {
      this.particles = particles
      this.peak = 0
      set(this.moment, 0, 0, 0)
      this.observed = keel ? keel.weigh(this.moment) : 0
      this.world.nearby(this.centre, 68 + age * STEP * 48, this.enter, 'wreckage')
      if (this.peak) {
        this.world.effects.sound('waterline', this.first, Math.min(0.86, this.peak * 0.42), 1)
        this.washed = true
      }
      if (this.observed) scale(this.moment, 1 / this.observed, this.position)
      // A nacelle can graze a roof several seconds before the flight
      // deck lands. Keep the view on the travelling mass, not the first
      // point that disabled the airframe. Count a bouncing plate once.
      if (this.touching >= 0.5 * this.total) this.landed = true
    }
    return true
  }

  private readonly enter = (body: BodyView): void => {
    if (!(body instanceof Chunk)) return
    const panel = this.parts.get(body.id)
    if (!panel) return
    if (panel.deck) {
      this.observed += body.mass
      madd(this.moment, body.position, body.mass, this.moment)
      if (
        !panel.counted &&
        (body.immersed || body.grounded || body.sleeping || body.support === 'structure')
      ) {
        panel.counted = true
        this.touching += body.mass
      }
    }
    const bearing = body.below?.id ?? body.support
    if (!body.sleeping) {
      const dt = (this.world.tick - panel.tick) * STEP
      if (dt > 0 && dt <= 3.5 * STEP) {
        if (bearing !== null && bearing !== panel.bearing && body.mass > 20)
          this.strike(panel, body)
        this.crossing(panel, body, dt)
      }
    }
    panel.bearing = bearing
    panel.sample(
      this.world,
      body.size,
      body.position,
      body.rotation,
      body.velocity,
      body.spin,
      this.arm,
    )
  }

  // The solver has already arrested the contact. Use the incoming velocity
  // of its actual bearing point, relative to the next moving plate below.
  private strike(panel: Passage, body: Chunk): void {
    const { arm, at, speed, world } = this
    const n = body.up
    if (body.support === 'terrain') copy(body.witness, at)
    else madd(body.position, n, -body.through(n), at)
    if (at.y <= waterLevel(world, at.x, at.z)) return
    sub(at, body.position, arm)
    add(panel.velocity, cross(panel.spin, arm, speed), speed)
    const below = body.below
    if (below) {
      sub(speed, below.velocity, speed)
      sub(speed, cross(below.spin, sub(at, below.position, arm), arm), speed)
    }
    const closing = -dot(speed, n)
    if (closing < 4) return
    madd(speed, n, closing, speed)
    const slip = Math.sqrt(lengthSq(speed))
    if (slip < 2) return
    const load = Math.sqrt(body.mass * closing * slip)
    if (load < 40) return
    this.scrape(at, load)
    world.effects.burst('sparks', at, Math.min(1.5, load / 125), speed)
  }

  // Carry the old clearance into the current water frame, fading that
  // correction to zero over the sweep. Trace the actual triangles: a chine
  // can cut through a sloping crest even with both endpoints in air.
  private entry(previous: number): number {
    const { world, old, at, sweep, contact } = this
    const flow = world.hydraulics
    if (!flow?.active) {
      const sea = waterLevel(world, at.x, at.z)
      if (at.y > sea || old.y <= sea) return -1
      const t = (old.y - sea) / (old.y - at.y)
      lerp3(old, at, t, at)
      return Math.abs(waterLevel(world, at.x, at.z) - at.y) < 1e-6 ? t : -1
    }
    const before = previous === -Infinity ? world.terrain.height(old.x, old.z) : previous
    if (old.y <= before) return -1
    const now = flow.level(old.x, old.z)
    copy(old, sweep.origin)
    if (now !== -Infinity) sweep.origin.y += now - before
    const d = sub(at, sweep.origin, sweep.direction)
    sweep.range = Math.sqrt(lengthSq(d))
    if (sweep.range < 1e-8) return -1
    scale(d, 1 / sweep.range, d)
    if (!firstHit(sweep, this.water, contact) || dot(d, contact.normal) >= 0) return -1
    const t = contact.distance / sweep.range
    lerp3(old, at, t, at)
    if (at.y <= world.terrain.height(at.x, at.z) || flow.level(at.x, at.z) === -Infinity) return -1
    return t
  }

  private crossing(panel: Passage, body: Chunk, dt: number): void {
    const { terrain, structures, time, tick, hydraulics } = this.world
    const { position: p, size } = body
    const reach = body.radius
    const high = hydraulics?.high ?? (terrain instanceof Ground ? terrain.waterCeiling : Infinity)
    if (p.y - reach > high) return
    const { at, arm, speed, old } = this
    const travel = p.y - panel.position.y
    const roll = reach * Math.sqrt(lengthSq(panel.spin))
    // Both the measured sweep and the incident momentum must close. A
    // support correction or a bobbing, already wet edge cannot make spray.
    if (travel >= -dt * (3 - roll) || panel.velocity.y >= roll - 3) return
    const pod = panel.pod
    const thrust = Math.sqrt(body.mass * body.buoyancy)
    let peak = 0
    // Follow fixed points on the skin, rather than changing the sampling
    // axis halfway through a roll. A dry centroid can still have a wet bow.
    for (let i = 0; i < 27; i++) {
      if (i === 13) continue
      rotate(panel.pose, skinPoint(i, size, pod, arm), old)
      const incident = -panel.velocity.y - panel.spin.z * old.x + panel.spin.x * old.z
      if (incident < 3.5) continue
      add(old, panel.position, old)
      rotate(body.rotation, arm, arm)
      add(p, arm, at)
      const drop = old.y - at.y
      if (drop < 3.5 * dt || at.y > high) continue
      const t = this.entry(panel.levels[i])
      if (t < 0 || structures.bearingHeight(at.x, at.z, at.y + 4) > at.y) continue
      const closing = Math.min(incident, drop / dt)
      const k = Math.min(1, (closing * thrust) / 72) * (panel.hull ? 1 : pod ? 0.56 : 0.32)
      const seed = hash32(body.id ^ Math.imul(tick, 0x9e3779b1) ^ (i << 17))
      const born = time - (1 - t) * dt
      // A wet face redirects the flow outward. Include the plate's own
      // sideways motion; never squirt along a prescribed world axis.
      const push = (4 + 14 * k) / Math.max(1, Math.hypot(arm.x, arm.z))
      add(panel.velocity, cross(panel.spin, arm, speed), speed)
      set(
        speed,
        speed.x * 0.45 + arm.x * push,
        2 + k * (6 + (seed & 255) / 48),
        speed.z * 0.45 + arm.z * push,
      )
      this.particles.spawn(
        born,
        P.Spray,
        at,
        speed,
        3 + Math.round(8 * k),
        seed,
        0.13 + k * 0.26,
        0.54 + k * 1.02,
        1.3 + 2.7 * k,
        0.95,
        0.94,
        0xe1f2fa,
      )
      if (k > 0.28) {
        speed.y *= 0.32
        this.particles.spawn(
          born,
          P.Steam,
          at,
          speed,
          1,
          seed ^ 0x82e21,
          1.8 + 3.7 * k,
          0.45 + 0.52 * k,
          1.1,
          0.74,
          0.55 + 0.42 * k,
          0xe3f3fb,
        )
      }
      if (!panel.hull || panel.crest || closing < 6) continue
      // Inner seams already contributed their pressure via Rubble. Lead
      // the broad crest from the actual outer chine or runway threshold.
      const x = (i % 3) - 1
      const z = Math.floor(i / 9) - 1
      if (x * panel.outboard !== 1 && z * panel.end !== 1) continue
      const height = Math.min(2.36, closing * thrust * 0.027)
      if (height > peak) {
        peak = height
        copy(at, this.lip)
      }
    }
    if (peak < 0.9) return
    panel.crest = true
    // The lip marks a visual crest only. Rubble owns the displacement work.
    if (terrain instanceof Ground) terrain.ripple(this.lip.x, this.lip.z, peak)
    if (!this.washed && peak > this.peak) {
      this.peak = peak
      copy(this.lip, this.first)
    }
  }
}

// A short-lived rigid spine. Its still-attached stations move as one body
// under gravity and inherited world spin. On crossing a joint or meeting
// another surface a station transfers exactly once to the rubble solver.
class Keel {
  private readonly pending: { part: Panel; size: V3; due: number }[] = []
  private readonly contact = v3()
  private readonly target = v3()
  private readonly normal = v3()
  private readonly spindle = v3()
  private readonly water = wetSample()
  private readonly nozzle = v3()
  private readonly couple = v3()
  private readonly arm = v3()
  private readonly at = v3()
  private readonly v = v3()
  private readonly turn = quat()
  private readonly pose = quat()
  private readonly tilt = quat()
  private readonly twist = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1, ignoreDebris: true }
  private readonly hit = new RayHit()
  private readonly random: () => number
  private readonly side: number
  private readonly arrest: number
  private readonly strain: number

  constructor(
    private readonly world: World,
    private readonly u: Unit,
    private readonly cause: DamageCause,
    private readonly salvos: Salvos,
    private readonly wash: ShipWash,
    h: RayHit,
    closing: number,
    private hingeRate: number,
  ) {
    this.random = rng(world.options.seed ^ u.id, cause.id)
    this.ray.ignore = u.id
    this.strain = clamp(closing / 23, 0.31, 1)
    this.arrest = h.kind === 'water' ? 0 : 0.54 / (1 + u.mass / h.mass)
    copy(h.velocity, this.target)
    copy(h.normal, this.normal)
    const q = u.orientation
    set(this.turn, -q.x, -q.y, -q.z)
    this.turn.w = q.w
    const hit = rotate(this.turn, sub(h.point, u.position, this.contact), this.contact)
    this.side = Math.abs(hit.x) > 1 ? Math.sign(hit.x) : rotate(q, X, this.arm).y > 0 ? -1 : 1
    axisAngle(X, 0.12 + 1.14 * u.flap, this.tilt)
    const motor = (this.side < 0 ? 0 : 2) + (Math.abs(hit.x) > 31 ? 1 : 0)
    const panels = salvos.ignite(u, parts.bastion)
    for (let i = 0; i < panels.length; i++) {
      const part = panels[i]
      if (part.loose) continue
      const { x, z } = part.offset
      const across = x * this.side < 0
      // A failed bank sheds its low trunnion first. The box keel delays
      // transmission across the ship; the frame ahead of it unzips along
      // the length of the runway. Pierced joints run out of stroke sooner.
      const run = Math.abs(z - hit.z)
      const along = (0.23 * run) / (run + 18)
      const transverse = Math.abs(x - clamp(hit.x, -14, 14))
      let delay = along + 0.0034 * transverse + (across ? 0.126 : 0)
      if (part.section === 'deck') delay += 0.029
      if (part.section === 'well' || part.section === 'pad') delay += 0.054
      if (part.section === 'island') delay += 0.038
      if (part.section === 'spar' && !across && Math.abs(hit.x) > 15) delay = 0
      if (part.motor !== undefined) {
        delay = part.motor === motor ? 0 : across ? 0.3 + (part.motor & 1) * 0.052 : 0.064
      }
      if (part.wound) delay *= 0.85
      const ticks = Math.round(Math.min(0.4, delay * (1.14 - 0.14 * this.strain)) / STEP)
      // The hold's lower frame takes up its crush stroke at severance,
      // so present its full depth to a second contact until that tick.
      const size = part.section === 'hold' ? parts.bastion[i].size : part.size
      this.pending.push({ part, size, due: world.tick + ticks })
    }
  }

  draw(out: Batch): void {
    const { orientation, position } = this.u
    for (const { part } of this.pending) {
      const at = add(position, rotate(orientation, part.offset, this.at), this.at)
      const rotation =
        part.motor === undefined ? orientation : quatMul(orientation, this.tilt, this.pose)
      out.appendTransformed(part.carried ?? part.skin!, at, rotation)
      if (part.motor !== undefined)
        airframe.hotRim(out, this.u, part.motor, this.world.time, at, rotation)
    }
  }

  // The impact follower must include the intact side until handoff.
  weigh(moment: V3): number {
    let mass = 0
    const { u } = this
    for (const { part } of this.pending) {
      if (part.section !== 'deck' && part.section !== 'hold') continue
      const at = add(u.position, rotate(u.orientation, part.offset, this.at), this.at)
      const weight = part.weight * u.mass
      madd(moment, at, weight, moment)
      mass += weight
    }
    return mass
  }

  private wetted(flow: Hydraulics, p: V3): boolean {
    return (
      p.y <= flow.high + 0.08 && flow.sample(p.x, p.z, this.water) && p.y <= this.water.level + 0.08
    )
  }

  // Give the solver the plate BEFORE it crosses a second roof, bank or
  // waterline, not a projected pose recovered from inside the obstacle.
  private approaching(size: V3, pod: boolean): boolean {
    const { ray, world, at, pose, v } = this
    const d = ray.direction
    const dy =
      Math.abs(pose.x * pose.y + pose.w * pose.z) * size.x +
      Math.abs(0.5 - pose.x * pose.x - pose.z * pose.z) * size.y +
      Math.abs(pose.y * pose.z - pose.w * pose.x) * size.z
    const floor = Math.max(waterLevel(world, at.x, at.z), world.terrain.height(at.x, at.z))
    const low = at.y - dy + Math.min(v.y * STEP, 0)
    if (low <= floor + 0.08) return true
    // A moving front can reach the low chine before the central cast.
    // Hand off this station, not the rest of the keel, to the rigid solver.
    const flow = world.hydraulics
    if (flow?.active) {
      const spin = this.u.spin
      const rate = Math.sqrt(lengthSq(spin)) + (pod ? Math.abs(this.hingeRate) : 0)
      if (low <= flow.high + 0.08 + STEP * rate * 0.5 * Math.sqrt(lengthSq(size))) {
        const omega = pod
          ? madd(spin, rotate(pose, X, this.spindle), this.hingeRate, this.spindle)
          : spin
        for (let i = 0; i < 27; i++) {
          if (i === 13) continue
          const r = rotate(pose, skinPoint(i, size, pod, this.twist), this.twist)
          const dv = cross(omega, r, this.couple)
          add(r, at, r)
          if (this.wetted(flow, r)) return true
          madd(r, add(v, dv, dv), STEP, r)
          if (this.wetted(flow, r)) return true
        }
      }
    }
    const speed = Math.sqrt(lengthSq(v))
    if (speed < 0.01) return false
    scale(v, 1 / speed, d)
    set(this.turn, -pose.x, -pose.y, -pose.z)
    this.turn.w = pose.w
    const axis = rotate(this.turn, d, this.twist)
    const reach =
      0.5 *
      Math.min(size.x / Math.abs(axis.x), size.y / Math.abs(axis.y), size.z / Math.abs(axis.z))
    copy(at, ray.origin)
    ray.range = reach + speed * STEP + 0.08
    return world.raycast(ray, this.hit) && this.hit.kind !== 'missile'
  }

  advance(particles?: ParticleQueue): boolean {
    const { world, u, pending, v, at, arm, pose } = this
    let count = 0
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i]
      const { part, due } = entry
      rotate(u.orientation, part.offset, arm)
      add(u.position, arm, at)
      add(u.velocity, cross(u.spin, arm, v), v)
      if (part.motor !== undefined) quatMul(u.orientation, this.tilt, pose)
      else {
        copy(u.orientation, pose)
        pose.w = u.orientation.w
      }
      if (world.tick < due && !this.approaching(entry.size, part.motor !== undefined)) {
        pending[count++] = entry
        continue
      }
      this.release(part, particles)
    }
    pending.length = count
    if (!count) return false
    // Integrate the same step as this tick's newly independent bodies.
    madd(u.position, u.velocity, STEP, u.position)
    u.position.y -= 0.5 * GRAVITY * STEP * STEP
    u.velocity.y -= GRAVITY * STEP
    axisAngle(u.spin, Math.sqrt(lengthSq(u.spin)) * STEP, this.turn)
    normalizeQuat(quatMul(this.turn, u.orientation, u.orientation), u.orientation)
    if (this.hingeRate) {
      u.flap = clamp(u.flap + (this.hingeRate * STEP) / 1.14, 0, 1)
      if (u.flap === 0 || u.flap === 1) this.hingeRate = 0
      axisAngle(X, 0.12 + 1.14 * u.flap, this.tilt)
    }
    return true
  }

  // The torn inboard bearing reacts against the plunge at the side of
  // the drum. Apply the same impulse to translation and rotation. A pod
  // already travelling away from the stop simply coasts off the spindle.
  private severMotor(side: number, local: number): void {
    const { pose, u, v, normal, couple, twist } = this
    const spindle = rotate(pose, X, this.spindle)
    const nozzle = rotate(pose, Z, this.nozzle)
    madd(u.spin, spindle, this.hingeRate, twist)
    const closing = Math.min(23 * this.strain, dot(this.target, normal) - dot(v, normal))
    if (closing <= 0) return
    const lever = scale(spindle, -4.13 * side, couple)
    const speed = closing * (0.16 + 0.13 * local)
    madd(v, normal, speed, v)
    cross(lever, normal, couple)
    // I/m for a 15.31 m x 8.45 m cylinder: 24 m² transverse, 8.93 m² axial.
    const axial = dot(couple, nozzle)
    madd(twist, couple, speed / 24, twist)
    madd(twist, nozzle, speed * axial * (1 / 8.93 - 1 / 24), twist)
  }

  private release(part: Panel, particles?: ParticleQueue): void {
    const { world, u, at, pose, v, arm, twist, random, contact } = this
    const { x, y, z } = part.offset
    const mass = part.weight * u.mass
    const side = Math.sign(x) || this.side
    const deck = part.section === 'deck'
    const spar = part.section === 'spar'
    // A dry impact arrests only the crushed patch. Outboard bays retain
    // their plunge and tip velocity, not the speed of the struck parapet.
    const range = Math.hypot(x - contact.x, y - contact.y, z - contact.z)
    const local = Math.max(0, 1 - range / 21)
    if (part.motor !== undefined) this.severMotor(side, local)
    else {
      const speed = (this.strain * (2.5 + 5 * random())) / Math.cbrt(mass)
      if (this.arrest && local) lerp3(v, this.target, this.arrest * local, v)
      const rise = deck ? 1.32 : spar ? 1.68 : 0.47
      // Compression lifts the struck lip. In tension the opposite half
      // continues banking through the split instead of folding symmetrically.
      const hinge =
        deck || spar
          ? this.side * (side === this.side ? 0.47 + 0.29 * local : 0.22)
          : random() - 0.5
      set(
        twist,
        0.53 * Math.sign(contact.z - z) + 0.42 * (random() - 0.5),
        random() * 0.42 - 0.21,
        hinge,
      )
      rotate(u.orientation, twist, twist)
      madd(u.spin, twist, speed, twist)
      madd(v, normalize(arm, arm), (deck ? 1.65 : 1) * speed, v)
      v.y += rise * speed
    }
    const id = world.spawnDebris({
      material: 'steel',
      skin: part.skin,
      scorchedSkin: part.scorchedSkin,
      displacement: part.displacement,
      size: part.size,
      mass,
      position: at,
      rotation: pose,
      velocity: v,
      spin: twist,
      cause: this.cause,
    })
    this.wash.register(id, part, at, pose, v, twist)
    if (part.wound && part.hotUntil! > world.time) {
      const vent = add(at, rotate(pose, part.wound, arm), arm)
      if (vent.y > waterLevel(world, vent.x, vent.z)) {
        world.effects.flash(vent, 0xff7625, 12, 8, 0.18)
        world.effects.burst('fire', vent, 0.57)
      } else part.hotUntil = world.time
    }
    this.salvos.retain(id, part)
    if (!deck && !spar) return
    // The flash belongs on the opening lip, not on the sea below the
    // centre of gravity. The fan jets across the yielding plate.
    const dx = spar ? -side * 3.9 : side * (this.side === side ? 4.65 : -6.72)
    const dz = clamp(contact.z - z, -5.45, 5.45)
    rotate(pose, set(arm, dx, part.size.y * 0.5 + 0.28, dz), arm)
    add(at, arm, arm)
    if (arm.y <= waterLevel(world, arm.x, arm.z)) return
    // Only a heavily loaded joint moving across the remaining frame
    // grinds. An intact engine winding down in flight cannot trigger it.
    const shear = cross(sub(twist, u.spin, this.couple), sub(arm, at, this.spindle), this.couple)
    const closing = Math.max(0, dot(this.target, this.normal) - dot(v, this.normal))
    this.wash.scrape(arm, Math.sqrt(mass * closing * Math.sqrt(lengthSq(shear))) * this.strain * 2)
    rotate(pose, set(twist, side, 0.38, 0.16 * dz), twist)
    world.effects.flash(arm, 0xff9b40, spar ? 19 : 12, spar ? 26 : 17, 0.12)
    if (!particles) {
      world.effects.burst('sparks', arm, 1.56, twist)
      return
    }
    const seed = hash32(id ^ world.tick)
    scale(v, 0.55, v)
    particles.spawn(
      world.time,
      P.Flame,
      arm,
      v,
      2,
      seed,
      spar ? 4.8 : 3.6,
      0.14,
      3,
      0.32,
      4.6,
      0xffecd0,
    )
    madd(v, twist, 32 + 16 * this.strain, v)
    particles.spawn(
      world.time,
      P.Spark,
      arm,
      v,
      spar ? 17 : 9,
      seed ^ 0xba3,
      0.11,
      0.36,
      13,
      0.42,
      2.6,
      0xffc572,
    )
  }
}

export class Impacts {
  private readonly arm = v3()
  private readonly velocity = v3()
  private readonly axis = v3()
  private readonly point = v3()
  private readonly spin = v3()
  private readonly rotation = quat()
  private readonly feather = quat()
  private readonly spills = Array.from({ length: 3 }, () => new Spill())
  private cursor = 0
  private hotUntil = 0

  private readonly salvos: Salvos
  private wash?: ShipWash
  private keel?: Keel

  drawDeck(out: Batch): void {
    this.keel?.draw(out)
  }

  private restingDeck?: Pick<ShipWash, 'position' | 'landed'>
  get deck(): Pick<ShipWash, 'position' | 'landed'> | undefined {
    return this.wash ?? this.restingDeck
  }

  constructor(private readonly world: World) {
    this.salvos = new Salvos(world)
  }

  breakup(u: Unit, wing: number): void {
    const fx = this.world.effects,
      power = load[u.kind].scale
    let p = u.position
    if (wing) {
      const wound = rotate(u.orientation, set(this.arm, 3.32 * wing, 0.21, 2.54), this.arm)
      p = add(p, wound, this.point)
    }
    fx.burst('sparks', p, power)
    fx.flash(p, 0xffad56, 11 * power, 13, 0.14)
    fx.sound('crash', p, Math.min(1.2, 0.48 + power * 0.26), 1.14 - power * 0.09)
    this.shed(u, u.cause!, true, 1, wing)
  }

  // The carrier can scrape a pier or take a shoulder check without losing
  // flight. Arrest only the inward velocity; no damage for resting contact.
  ram(u: Unit, h: RayHit, fresh: boolean): void {
    const n = h.normal
    const speed = dot(h.velocity, n) - dot(u.velocity, n)
    if (speed <= 0) return
    madd(u.velocity, n, speed, u.velocity)
    if (!fresh || speed < 4) return
    const amount = Math.min(260, 1.35 * speed * speed)
    const { damage, effects } = this.world
    damage.enqueue({
      kind: 'kinetic',
      source: h.id,
      instigator: u.id,
      from: u.position,
      radius: 0.3,
      amount: 0.32 * amount,
      playerLimit: 0,
      falloff: 'flat',
      groundCoupling: 0,
    })
    damage.enqueue({
      kind: 'kinetic',
      source: u.id,
      from: h.point,
      radius: 5.4,
      amount,
      playerLimit: 60,
      direction: scale(n, -1, this.axis),
      impulse: Math.min(490, 26 * speed),
      groundCoupling: 0.12,
    })
    effects.burst('sparks', h.point, amount / 120, n)
    effects.sound('crash', h.point, Math.min(1.25, speed / 12), 0.76)
  }

  crash(u: Unit, h: RayHit, wing: number, hingeRate: number): void {
    const { damage, effects } = this.world,
      p = h.point,
      n = h.normal
    const cause = u.cause!,
      wet = h.kind === 'water'
    const { radius, fuel, blast, scale: power } = load[u.kind]
    // Relative point velocity includes the rolling wing. A tip can fold on
    // first contact without spending the full translational energy at the tip.
    const arm = sub(p, u.position, this.arm),
      v = cross(u.spin, arm, this.velocity)
    add(v, u.velocity, v)
    sub(v, h.velocity, v)
    const lever = lengthSq(cross(arm, n, this.axis))
    const mass = u.mass / (1 + u.mass / h.mass + lever / (0.24 * u.radius * u.radius))
    const closing = Math.max(0, -dot(v, n))
    const work = 0.5 * mass * (0.91 * closing * closing + 0.09 * lengthSq(v))
    const severity = Math.sqrt(work)
    const axis = normalize(v, this.axis)
    const penetration = wet ? 0 : Math.min(1.2 * radius, severity * 0.049)
    const transfer = Math.min(520, 0.54 * Math.sqrt(2 * mass * work))
    const strike = damage.enqueue(
      {
        kind: 'kinetic',
        source: u.id,
        from: p,
        to: madd(p, axis, penetration, this.point),
        radius,
        endRadius: radius * 0.76,
        amount: Math.min(392, 3.55 * severity),
        direction: axis,
        impulse: transfer,
        playerLimit: 60,
        groundCoupling: wet ? 0 : 0.19,
      },
      cause,
    )
    let event = strike
    const carrier = u.kind === 'bastion'
    const motor = carrier && Math.abs(dot(arm, rotate(u.orientation, X, this.point))) > 22
    if (carrier) {
      // The first reaction loads the still-connected hull once. Subsequent
      // surface entries belong to the individual bodies in the solver.
      const recoil = -transfer / u.mass
      madd(u.velocity, axis, recoil, u.velocity)
      const moment = cross(arm, axis, this.spin)
      madd(u.spin, moment, recoil / (0.24 * u.radius * u.radius), u.spin)
    }
    if (wet) {
      // A projecting engine often touches first. Do not spend the whole
      // flight deck's whitewater at the tip before its keel has arrived.
      const surge = carrier ? Math.min(motor ? 1.28 : 3.1, 0.24 * Math.sqrt(transfer)) : power
      effects.burst('splash', p, surge, axis)
      effects.burst('steam', p, surge * (carrier ? 0.34 : 0.7), n)
      effects.sound('splash', p, Math.min(1.4, surge), 1.09 - power * 0.07)
      effects.shake(p, surge * 0.57)
    } else {
      // Fuel is a separate radial pulse, not a second direct hit on the titan.
      // Plumes supplies the flash, pressure ring, blast sound and sustained soot.
      event = damage.enqueue(
        {
          kind: 'blast',
          source: u.id,
          from: p,
          radius: blast,
          amount: fuel,
          impulse: fuel * 0.63,
          playerLimit: 0,
          groundCoupling: 0.12,
        },
        cause,
      )
      effects.burst('blast', p, power, n)
      if (u.kind === 'jet') {
        // Radiant heat marks the surviving lip of the breach. It neither
        // pushes the slabs a second time nor bypasses blast attribution.
        damage.enqueue(
          {
            kind: 'thermal',
            source: u.id,
            from: p,
            radius: blast * 0.72,
            amount: fuel * 0.08,
            playerLimit: 0,
            groundCoupling: 0,
          },
          cause,
        )
      } else effects.burst('fire', p, power * 0.7, n)
    }
    const provenance = { id: event, instigator: cause.instigator }
    if (carrier) {
      effects.flash(p, 0xffc474, wet ? 18 : 29, wet ? 15 : 27, 0.16)
      effects.burst('sparks', p, 2.7, n)
      this.wash = new ShipWash(this.world, u)
      this.keel = new Keel(this.world, u, provenance, this.salvos, this.wash, h, closing, hingeRate)
      if (!this.keel.advance()) this.keel = undefined
      return
    }
    if (u.kind === 'jet') {
      const lateral = dot(arm, rotate(u.orientation, X, this.axis))
      if (Math.abs(lateral) > 1.38) wing = Math.sign(lateral)
    }
    // Rubble ignores its own birth wave. Only damp motion relative to
    // the moving contact, not the translation of the supporting body.
    this.shed(u, provenance, false, wet ? 0.29 : 0.46, wing, h)
  }

  // Sample one crash at a time, even during a multiple-aircraft pileup.
  // A merged or buried casing must never leave a fire hanging in mid-air.
  cool(particles: ParticleQueue): void {
    this.salvos.step()
    if (this.wash && !this.wash.step(particles, this.keel)) {
      // Don't cut back to the airframe's last airborne pose when the spray ends.
      const { position, landed } = this.wash
      this.restingDeck = { position, landed }
      this.wash = undefined
    }
    if (this.keel && !this.keel.advance(particles)) this.keel = undefined
    const { tick, time, terrain } = this.world
    if (tick >= this.hotUntil || tick % 5) return
    for (let i = 0; i < this.spills.length; i++) {
      const spill = this.spills[this.cursor]
      this.cursor = (this.cursor + 1) % this.spills.length
      const age = tick - spill.born
      if (age >= COOL_TICKS) continue
      for (const piece of spill.pieces) piece.found = false
      this.world.nearby(spill.at, 35 + age * 0.63, spill.locate, 'wreckage')
      let burning = false
      for (const piece of spill.pieces) {
        if (!piece.found) continue
        const p = piece.position
        if (p.y <= Math.max(waterLevel(this.world, p.x, p.z), terrain.height(p.x, p.z))) {
          piece.id = -1
          continue
        }
        const life = piece.engine ? COOL_TICKS : 145
        const heat = 1 - age / (piece.breached ? life : life * 0.28)
        if (heat <= 0) continue
        burning = true
        const seed = hash32(piece.id ^ Math.imul(tick, 0x9e3779b1))
        const glow = heat * (piece.breached ? 0.86 : 0.33) * (1 + (seed & 255) / 680)
        const v = scale(piece.velocity, 0.42, this.velocity)
        v.y += 3.1
        const size = (piece.engine ? 2.9 : 2.1) * (0.56 + glow * 0.44)
        particles.spawn(time, P.Flame, p, v, 1, seed, size, 0.32, 1.6, 0.24, 1.8 * glow, 0xffcd80)
        if (piece.breached) {
          this.world.effects.flash(p, 0xff721d, 6.5, 3.7 * glow, 0.17)
          particles.spawn(time, P.Soot, p, v, 1, seed ^ 0x1c8d, size, 1.31, 1.7, 0.3, 0.86 * glow)
        }
        if ((seed & 3) === 0) {
          v.y += 4
          particles.spawn(time, P.Spark, p, v, 3, seed, 0.078, 0.74, 6, 0.35, glow, 0xffb968)
        }
      }
      if (!burning) spill.born = -Infinity
      return
    }
    this.hotUntil = 0
  }

  private shed(
    u: Unit,
    cause: DamageCause,
    loose: boolean,
    retained: number,
    wing: number,
    hit?: RayHit,
  ): void {
    let spill: Spill | undefined
    let tank = 0
    if (u.kind === 'jet' && hit && hit.kind !== 'water') {
      spill = this.spills[0]
      for (const other of this.spills) if (other.born < spill.born) spill = other
      copy(hit.point, spill.at)
      spill.born = this.world.tick
      this.hotUntil = spill.born + COOL_TICKS
    }
    const random = rng(this.world.options.seed ^ u.id, cause.id)
    const v = this.velocity,
      s = this.spin,
      arm = this.arm
    const controls = jetSurfaces.get(u)
    for (const part of parts[u.kind]) {
      const side = Math.sign(part.offset.x)
      // The impact may be on the opposite wing. Never issue the hinge
      // that tore off in flight a second time at the final collision.
      const flap = part.foil === 'flap'
      if (loose !== (flap ? controls?.wing === side : part.loose)) continue
      const breached = wing * part.offset.x > 0
      let mount = part.mount
      if (part.blade !== undefined) {
        const angle = u.rotor + part.blade
        mount = yawQuat(angle, this.rotation)
        rotate(mount, part.offset, arm)
        rotate(u.orientation, arm, arm)
        quatMul(mount, axisAngle(X, bladePitch(u, angle, loose), this.feather), mount)
      } else if (flap) {
        // The aircraft poses each flap about its leading hinge, but the
        // loose body's inertia and point velocity are about its centre.
        mount = axisAngle(X, u.flap * 0.47 + side * (controls?.differential ?? 0), this.rotation)
        rotate(mount, set(arm, 0, 0, 0.391), arm)
        add(arm, part.offset, arm)
        rotate(u.orientation, arm, arm)
      } else rotate(u.orientation, part.offset, arm)
      add(u.position, arm, this.point)
      cross(u.spin, arm, v)
      add(u.velocity, v, v)
      if (part.blade !== undefined) {
        // The spinning mast contributes at the blade centre, not at the
        // fuselage. Keep both tangential speed and the residual world spin.
        const age = (this.world.tick - u.entered) * STEP
        const rate = 34 * Math.exp(-0.65 * age)
        rotate(u.orientation, set(s, 0, -rate, 0), s)
        add(v, cross(s, arm, this.axis), v)
        add(s, u.spin, s)
      }
      if (hit && retained < 1) {
        const lost = (1 - retained) / (1 + u.mass / hit.mass)
        lerp3(v, hit.velocity, lost, v)
      }
      const weight = part.weight * u.mass
      const speed = (2.5 + random() * 5) / Math.max(1, Math.cbrt(weight))
      if (part.blade !== undefined) {
        if (hit) scale(s, retained, s)
      } else if (part.section === 'axle') {
        const outward = rotate(u.orientation, X, this.axis)
        madd(v, outward, side * (7 + speed), v)
        const tear = rotate(u.orientation, set(s, 0, side * speed, speed * 0.73), s)
        add(u.spin, tear, s)
        this.world.effects.burst('sparks', this.point, 0.82, scale(outward, side, outward))
      } else {
        madd(v, normalize(arm, this.axis), speed, v)
        v.y += speed * (0.45 + random() * 0.6)
        set(s, random() - 0.5, random() - 0.5, random() - 0.5)
        madd(u.spin, s, speed, s)
      }
      if (part.tank && hit && spill) {
        // The intact motor drives into the breach. The ruptured tank
        // peels off the face instead, folding along its local spar. Divert
        // closing speed away from the contact in the plane of the wall,
        // never impart a fixed vertical launch to both wings.
        const n = hit.normal
        const closing = Math.max(0, dot(hit.velocity, n) - dot(v, n))
        const panel = part.tank === 'wing'
        const arrest = panel ? (breached ? 1.34 : 0.66) : breached ? 0.94 : 0.32
        const diverted = (Math.min(61, closing) * arrest) / (1 + weight / hit.mass)
        const tangent = sub(this.point, hit.point, this.axis)
        madd(tangent, n, -dot(tangent, n), tangent)
        madd(v, n, diverted, v)
        const spread = (panel && breached ? 0.47 : 0.23) * diverted
        const lever = Math.sqrt(1 + lengthSq(tangent))
        madd(v, tangent, spread / lever, v)
        if (panel) {
          // Moment of the contact reaction about the free wing's centroid.
          cross(tangent, n, tangent)
          madd(s, tangent, (-diverted * (breached ? 0.127 : 0.042)) / lever, s)
          const p = this.point
          if (breached && p.y > waterLevel(this.world, p.x, p.z))
            this.world.effects.burst('sparks', p, 1.2, n)
        }
      }
      const rotation = mount ? quatMul(u.orientation, mount, this.rotation) : u.orientation
      const id = this.world.spawnDebris({
        material: part.material ?? 'steel',
        skin: part.skin,
        scorchedSkin: part.scorchedSkin,
        displacement: part.displacement,
        size: part.size,
        mass: weight,
        position: this.point,
        rotation,
        velocity: v,
        spin: s,
        cause,
      })
      if (spill && part.tank) {
        const piece = spill.pieces[tank++]
        piece.id = id
        piece.engine = part.tank === 'engine'
        piece.breached = breached
        if (piece.engine) set(piece.vent, 0, 0.53, -1.57)
        else set(piece.vent, -side * 1.57, 0.16, -0.29)
        // A dry nose strike can still put a torn wing feed underwater.
        // Quench it now; a retreat before the next cooling pass cannot relight it.
        const vent = add(this.point, rotate(rotation, piece.vent, arm), arm)
        if (vent.y <= waterLevel(this.world, vent.x, vent.z)) piece.id = -1
      }
    }
  }
}
