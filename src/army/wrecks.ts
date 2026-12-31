import {
  add,
  angleDelta,
  axisAngle,
  clamp,
  copy,
  cross,
  dot,
  hash32,
  length,
  lerp3,
  madd,
  normalize,
  normalizeQuat,
  quat,
  quatMul,
  rotate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { ParticleKind as P } from '../core/scene'
import type { ParticleQueue } from '../core/scene'
import { sampleSpout } from '../core/squall'
import { GRAVITY, RayHit, STEP, TERRAIN_ID, waterLevel } from '../core/world'
import { bladePitch, jetSurfaces } from './aircraft'
import { airframe, buckling } from './flight-deck'
import { Impacts } from './impacts'
import type { ResponseContext, Unit, UnitKind } from './squad'

// Sweep both ends of each spar through time. Also test the chord at the new
// pose: a descending slab can enter a hovering rotor between the tip samples.
const X = v3(1, 0, 0)
const Y = v3(0, 1, 0)
const Z = v3(0, 0, 1)
type Spar = readonly [V3, V3]
// The lower edges of the box keel stand well below the armoured belt.
const chines: Spar[] = []
const gunship: Spar[] = [
  [v3(0, 0, -6), v3(0, 0.6, 8)],
  [v3(0, -1.85, -2), v3(0, 2.35, -2)],
  [v3(-2.8, -0.6, -1), v3(2.8, -0.6, -1)],
]
const spars: Record<UnitKind, Spar[]> = {
  jet: [
    [v3(0, 0, -8), v3(0, 0, 7.5)],
    [v3(-5.5, 0, 1.5), v3(5.5, 0, 1.5)],
    [v3(-2.7, -0.3, -0.4), v3(2.7, -0.3, -0.4)],
    [v3(0, -1, -2), v3(0, 1.25, -2)],
    [v3(-1.4, 2.4, 6), v3(-1.4, -0.6, 6)],
    [v3(1.4, 2.4, 6), v3(1.4, -0.6, 6)],
  ],
  helicopter: [
    ...gunship,
    [v3(-7.3, 2.35, 0), v3(7.3, 2.35, 0)],
    [v3(0, 2.35, -7.3), v3(0, 2.35, 7.3)],
    [v3(-5.1, 2.35, -5.1), v3(5.1, 2.35, 5.1)],
    [v3(5.1, 2.35, -5.1), v3(-5.1, 2.35, 5.1)],
  ],
  bastion: [
    [v3(0, 1, -30), v3(0, 1, 30)],
    [v3(-39.7, 0, 4), v3(39.7, 0, 4)],
    [v3(-13, 2, -25), v3(13, 2, -25)],
    [v3(-13, 2, 25), v3(13, 2, 25)],
    [v3(0, -7, -21), v3(0, -7, 21)],
    [v3(0, -9, 0), v3(0, 9, 0)],
  ],
  police: [],
  tank: [],
}
for (const sign of [-1, 1]) {
  chines.push([v3(sign * 8.5, -8.3, -16), v3(sign * 8.5, -8.3, 20)])
  spars.bastion.push(
    [v3(sign * 14, -5, -18), v3(sign * 14, -5, 18)],
    [v3(sign * 21, -2, 4), v3(sign * 21, 4, 4)],
  )
  spars.police.push([v3(sign * 0.87, -0.85, -1.8), v3(sign * 0.87, -0.85, 1.8)])
  spars.tank.push([v3(sign * 1.65, -1.4, -3.7), v3(sign * 1.65, -1.4, 3.7)])
}
spars.tank.push([v3(0, -1.2, 0), v3(0, 1.7, 0)])
spars.police.push([v3(0, -0.7, 0), v3(0, 0.85, 0)])

class Track {
  readonly position = v3()
  readonly orientation = quat()
  hit = new RayHit()
  fraction = Infinity
  pending = false
  bearing = -1
  sheared = -1
  swatted = false
  wing = 0 // failed side in airframe space, carried into breakup
  flap = 0
  hingeRate = 0
  rotor = 0
  differential = 0
  elevator = 0
  rudder = 0
  private pitch = 0
  private roll = 0
  private yaw = 0
  private readonly velocity = v3()

  // A settled bank needs lift but not a permanent roll input. Reverse the
  // flaperons to level out, and unload both as the pull-up crests.
  trim(u: Unit, normal: V3): number {
    const rollRate = (u.roll - this.roll) / STEP
    const turn = (u.yaw - this.yaw) / STEP
    const dv = sub(u.velocity, this.velocity, this.velocity)
    dv.y += GRAVITY * STEP
    const lift = dot(dv, rotate(u.orientation, Y, normal)) / STEP
    const load = clamp((lift - GRAVITY) / 110, 0, 1)
    u.flap += clamp(load - u.flap, -2.5 * STEP, 3.1 * STEP)
    // Pulling the nose up drives both trailing edges up. Leave a small
    // trim demand as the pitch rate subsides in a sustained turn.
    const pull = (u.pitch - this.pitch) / STEP
    const trim = clamp(-0.29 * pull - 0.11 * load, -0.35, 0.29)
    this.elevator += (trim - this.elevator) * 13 * STEP
    this.differential += (clamp(0.135 * rollRate, -0.34, 0.34) - this.differential) * 14 * STEP
    this.rudder += (clamp(-0.35 * turn + 0.045 * rollRate, -0.33, 0.33) - this.rudder) * 11 * STEP
    return (lift * u.mass) / 42 // mean pressure difference over the wing, kPa
  }

  save(u: Unit): void {
    copy(u.position, this.position)
    copy(u.orientation, this.orientation)
    this.orientation.w = u.orientation.w
    this.flap = u.flap
    this.rotor = u.rotor
    this.pitch = u.pitch
    this.roll = u.roll
    this.yaw = u.yaw
    if (u.kind === 'jet') copy(u.velocity, this.velocity)
  }
}

function aircraft(u: Unit): boolean {
  return u.kind !== 'tank' && u.kind !== 'police'
}

export class Wrecks {
  private readonly tracks = new WeakMap<Unit, Track>()
  private readonly impacts: Impacts
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1, ignoreDebris: true }
  private probe = new RayHit()
  private brush = new RayHit()
  private brushAt = Infinity
  private shearLimit = 0
  private readonly end = v3()
  private readonly spin = v3()
  private readonly turn = quat()
  private readonly outlet = v3()
  private readonly exhaust = v3()
  private readonly turnAxis = v3()

  constructor(
    private readonly ctx: ResponseContext,
    private readonly particles: ParticleQueue,
  ) {
    this.impacts = new Impacts(ctx.world)
  }

  get deck() {
    return this.impacts.deck
  }

  before(): void {
    for (const u of this.ctx.units) {
      if (u.hp <= 0 || !aircraft(u)) continue
      this.track(u).save(u)
    }
  }

  private track(u: Unit): Track {
    let t = this.tracks.get(u)
    if (!t) {
      t = new Track()
      this.tracks.set(u, t)
      if (u.kind === 'jet') jetSurfaces.set(u, t)
    }
    return t
  }

  after(): void {
    this.impacts.cool(this.particles)
    for (const u of this.ctx.units) {
      if (u.hp <= 0) {
        if (u.mode === 'fall') this.fall(u, this.track(u))
        continue
      }
      if (!aircraft(u)) continue
      let track = this.tracks.get(u)
      if (!track) {
        // The brain can launch a new aircraft between before() and after().
        track = this.track(u)
        track.save(u)
        madd(u.position, u.velocity, -STEP, track.position)
      }
      const pressure = u.kind === 'jet' ? track.trim(u, this.turnAxis) : 0
      if (u.scars) this.vent(u)
      track.pending = false
      if (!this.sweep(u, track)) {
        if (Math.abs(pressure) > 6 && u.mode !== 'orbit') this.condense(u, track, pressure)
        if (u.kind === 'helicopter' && u.flap > 0.4 && this.ctx.world.options.light === 'storm')
          this.rotorMist(u, track)
        track.bearing = -1
        continue
      }
      const hit = track.hit
      if (u.kind === 'bastion') {
        this.impacts.ram(u, hit, track.bearing !== hit.id)
        track.bearing = hit.id
      } else {
        // Receive the reaction through Hulls. Keep the actual strike until
        // FIFO delivery identifies the killer (a swat may already be queued).
        // A struck wing follows the swing into ballistic flight. A passive
        // collision with the chest instead explodes on the original surface.
        track.swatted = hit.striking
        track.pending = !hit.striking
        const speed = hit.striking ? length(hit.velocity) : 0
        this.ctx.world.damage.enqueue({
          kind: 'kinetic',
          source: hit.id,
          instigator: hit.striking ? hit.id : u.id,
          from: u.position,
          radius: 0.3,
          falloff: 'flat',
          direction: speed ? scale(hit.velocity, 1 / speed, this.turnAxis) : undefined,
          impulse: u.mass * Math.min(32, speed * 0.42),
          amount: 1.5 * u.maxHp,
          playerLimit: 0,
          groundCoupling: 0,
        })
      }
    }
  }

  disable(u: Unit): void {
    const { world } = this.ctx
    if (u.scars) airframe.lock(u, world.time)
    const previous = this.tracks.get(u)
    if (previous) {
      // The controller writes attitude, not spin. Carry its last actual
      // bank/pitch/yaw rate into the wreck in addition to the hit torque.
      if (u.scars) previous.hingeRate = (1.14 * (u.flap - previous.flap)) / STEP
      const old = previous.orientation
      const turn = this.turn
      set(turn, -old.x, -old.y, -old.z)
      turn.w = old.w
      quatMul(u.orientation, turn, turn)
      const sin = length(turn)
      if (sin > 1e-7) {
        const rate = (2 * Math.atan2(sin, Math.abs(turn.w))) / STEP
        madd(u.spin, turn, (turn.w < 0 ? -rate : rate) / sin, u.spin)
      }
    }
    u.mode = 'fall'
    u.entered = world.tick
    u.throttle = u.flash = 0
    // Lost lift is not a downward launch. Keep the velocity and world-space
    // torque imparted by the hit; add the roll of the failing wing/engine.
    const side = hash32(world.options.seed ^ u.id) & 1 ? 1 : -1
    const s = this.spin
    let wing = 0
    if (u.kind === 'jet') {
      const track = this.track(u)
      // Prefer the actual swept hand or mouth contact. An area hit has no
      // pick: follow its angular impulse, breaking a central tie by seed.
      const hit = track.swatted || track.pending ? track.hit : world.aim.hit
      const lateral =
        hit === track.hit || hit.id === u.id
          ? dot(sub(hit.point, u.position, this.end), rotate(u.orientation, X, this.turnAxis))
          : 0
      const roll = dot(u.spin, rotate(u.orientation, Z, this.turnAxis))
      wing =
        Math.abs(lateral) > 0.25
          ? Math.sign(lateral)
          : Math.abs(roll) > 0.1
            ? -Math.sign(roll)
            : -side
      track.wing = wing
      // A rolling, yawing stall, not a barrel roll about the flight path.
      set(s, -0.48, -0.33 * wing, -1.54 * wing)
    } else if (u.kind === 'helicopter') set(s, -0.33, 1.86 * side, 0.8 * side)
    else if (u.kind === 'bastion') {
      // The dead bank drops first. Weight a failed outer engine by its
      // longer moment arm; retain the hull's existing spin and hit torque.
      let lost = 0
      for (const motor of u.scars!.motors) lost += motor.pivot.x * motor.loss
      const bank = Math.abs(lost) > 2 ? -Math.sign(lost) : side
      set(s, -0.09, 0.04 * bank, bank * (0.17 + Math.min(0.1, Math.abs(lost) * 0.0018)))
    } else set(s, 0.22, 0, side * 0.45)
    add(u.spin, rotate(u.orientation, s, s), u.spin)
    this.impacts.breakup(u, wing)
  }

  private drag(u: Unit, wing: number): void {
    const v = u.velocity
    const speed = length(v)
    if (!speed) return
    // No thrust or lift. Project the broadside area as the hull slews;
    // 1/2 rho in tonnes/m³, times speed, gives drag per unit velocity.
    const axial = dot(v, rotate(u.orientation, Z, this.turnAxis)) / speed
    const area = 5.7 + 28 * (1 - axial * axial)
    const flow = (0.0006125 * speed * STEP) / u.mass
    // Of that area, 4 m² of torn panel drag acts 3 m off centre.
    // Keep the hand's angular impulse; air damps it over distance.
    const torque = cross(rotate(u.orientation, X, this.turnAxis), v, this.turnAxis)
    madd(u.spin, torque, (-wing * 3 * 4 * flow) / 25, u.spin)
    scale(u.spin, 1 / (1 + 0.0016 * speed * STEP), u.spin)
    scale(v, 1 / (1 + area * flow), v)
  }

  private fall(u: Unit, track: Track): void {
    if (!track.pending) {
      track.save(u)
      if (u.kind === 'jet') this.drag(u, track.wing)
      if (u.kind === 'helicopter') {
        const age = (this.ctx.world.tick - u.entered) * STEP
        u.rotor += STEP * 34 * Math.exp(-age * 0.65)
      }
      if (u.scars) {
        // A failed hydraulic drive no longer keeps the nozzles vertical.
        // Crossflow loads the exhaust skirts aft of the swivel. Carry the
        // measured hinge speed through free fall and into the severed pods.
        const tilt = 0.12 + 1.14 * u.flap
        const normal = rotate(
          u.orientation,
          set(this.turnAxis, 0, Math.cos(tilt), Math.sin(tilt)),
          this.turnAxis,
        )
        const crossflow = dot(normal, u.velocity)
        const torque = 0.0006125 * 116 * 3.7 * crossflow * length(u.velocity)
        track.hingeRate = (track.hingeRate + (torque * STEP) / (74 * 24)) / (1 + 0.24 * STEP)
        u.flap = clamp(u.flap + (track.hingeRate * STEP) / 1.14, 0, 1)
        if (u.flap === 0 || u.flap === 1) track.hingeRate = 0
      }
      const p = u.position,
        v = u.velocity,
        q = u.orientation
      madd(p, v, STEP, p)
      p.y -= 0.5 * GRAVITY * STEP * STEP
      v.y -= GRAVITY * STEP
      axisAngle(u.spin, length(u.spin) * STEP, this.turn)
      normalizeQuat(quatMul(this.turn, q, q), q)
      // Keep the telemetry and any articulated parts on the same Z-X-Y pose.
      u.yaw = Math.atan2(-2 * (q.x * q.z + q.w * q.y), 1 - 2 * (q.x * q.x + q.y * q.y))
      u.pitch = Math.asin(clamp(2 * (q.w * q.x - q.y * q.z), -1, 1))
      u.roll = Math.atan2(2 * (q.x * q.y + q.w * q.z), 1 - 2 * (q.x * q.x + q.z * q.z))
      const hit = this.sweep(u, track)
      track.swatted = false
      if (!hit) {
        if (u.kind === 'jet') this.stream(u, track)
        else {
          if (u.scars) this.vent(u)
          this.burn(u)
        }
        return
      }
    }
    this.impacts.crash(u, track.hit, track.wing, track.hingeRate)
    if (u.kind === 'bastion') buckling.set(this.ctx.units, this.impacts)
    u.mode = 'scrap'
  }

  private sweep(u: Unit, track: Track): boolean {
    const brokenRotor = u.kind === 'helicopter' && u.hp <= 0
    const { origin } = this.ray,
      end = this.end,
      bars = brokenRotor ? gunship : spars[u.kind]
    this.ray.ignore = u.id
    const looseCover = u.kind === 'jet' || u.kind === 'helicopter'
    this.shearLimit = aircraft(u) ? 0.4 * u.mass : 0
    this.brushAt = track.fraction = Infinity
    copy(track.position, origin)
    copy(u.position, end)
    this.cast(track, false, looseCover)
    if (u.scars) {
      // Sweep the two low lips of each pivoting motor, rather than a
      // fixed cross in the air gap between the fans. Include bank when
      // choosing the point on the circular rim furthest down.
      const last = 0.12 + 1.14 * track.flap
      const now = 0.12 + 1.14 * u.flap
      const a = this.spin,
        b = this.outlet
      const old = track.orientation,
        next = u.orientation
      quatMul(old, axisAngle(X, last, this.turn), this.turn)
      const oldX = 2 * (this.turn.x * this.turn.y + this.turn.w * this.turn.z)
      const oldY = 1 - 2 * (this.turn.x ** 2 + this.turn.z ** 2)
      const r0 = -4.16 / Math.max(1e-6, Math.hypot(oldX, oldY))
      const oldAxis = rotate(this.turn, Z, this.exhaust)
      rotate(this.turn, set(a, oldX * r0, oldY * r0, 0), a)
      quatMul(next, axisAngle(X, now, this.turn), this.turn)
      const x = 2 * (this.turn.x * this.turn.y + this.turn.w * this.turn.z)
      const y = 1 - 2 * (this.turn.x ** 2 + this.turn.z ** 2)
      const r = -4.16 / Math.max(1e-6, Math.hypot(x, y))
      const axis = rotate(this.turn, Z, this.turnAxis)
      rotate(this.turn, set(b, x * r, y * r, 0), b)
      for (const motor of u.scars.motors) {
        for (let sign = -1; sign <= 1; sign += 2) {
          add(track.position, rotate(old, motor.pivot, origin), origin)
          madd(add(origin, a, origin), oldAxis, 7.36 * sign, origin)
          add(u.position, rotate(next, motor.pivot, end), end)
          madd(add(end, b, end), axis, 7.36 * sign, end)
          this.cast(track, false)
        }
      }
    }
    if (u.scars && u.hp <= 0) {
      // The pivot sweep above can be entirely clear while a rolled keel
      // is already displacing water. Start the transfer at its first edge.
      for (const chine of chines) {
        for (const tip of chine) {
          add(track.position, rotate(track.orientation, tip, origin), origin)
          add(u.position, rotate(u.orientation, tip, end), end)
          this.cast(track, false)
        }
      }
    }
    if (brokenRotor) {
      // Only the opposite pair is still mounted. Sweep its coasting tips
      // instead of letting an invisible full disc explode against a wall.
      const next = this.exhaust
      const a = Math.cos(track.rotor) * 7.3,
        b = Math.sin(track.rotor) * 7.3
      const c = Math.cos(u.rotor) * 7.3,
        d = Math.sin(u.rotor) * 7.3
      for (let s = -1; s <= 1; s += 2) {
        rotate(track.orientation, set(next, a * s, 2.35, b * s), origin)
        add(track.position, origin, origin)
        add(u.position, rotate(u.orientation, set(next, c * s, 2.35, d * s), end), end)
        this.cast(track, false, true)
      }
      add(u.position, rotate(u.orientation, set(next, -c, 2.35, -d), origin), origin)
      this.cast(track, true, true)
    }
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i]
      for (const tip of bar) {
        if (track.fraction === 0) break
        add(track.position, rotate(track.orientation, tip, origin), origin)
        add(u.position, rotate(u.orientation, tip, end), end)
        this.cast(track, false, looseCover && (i < 2 || u.hp <= 0))
      }
    }
    if (track.fraction === Infinity) {
      for (let i = 0; i < bars.length; i++) {
        const [a, b] = bars[i]
        add(u.position, rotate(u.orientation, a, origin), origin)
        add(u.position, rotate(u.orientation, b, end), end)
        this.cast(track, true, looseCover && (i < 2 || u.hp <= 0))
        if (track.fraction === 1) break
      }
    }
    const t = track.fraction
    // A lamp bracket can shear before the nose reaches the wall in the
    // same step. Spend only its reduced-mass impulse, then resolve the wall.
    if (this.brushAt < t && track.sheared !== this.brush.id) {
      const hit = this.brush
      const relative = sub(u.velocity, hit.velocity, this.exhaust)
      const speed = length(relative)
      if (speed > 3) {
        track.sheared = hit.id
        const transferred = (0.72 * speed * hit.mass * u.mass) / (hit.mass + u.mass)
        scale(relative, 1 / speed, relative)
        this.ctx.world.damage.enqueue(
          {
            source: u.id,
            kind: 'kinetic',
            from: hit.point,
            radius: 2.25,
            direction: relative,
            impulse: transferred,
            amount: Math.min(190, 0.095 * speed * speed),
            groundCoupling: 0,
            playerLimit: 0,
          },
          u.cause ?? undefined,
        )
        madd(u.velocity, relative, -transferred / u.mass, u.velocity)
        this.ctx.world.effects.burst('chips', hit.point, Math.min(1.6, speed / 52), relative)
      }
    }
    if (t === Infinity) return false
    const hit = track.hit
    if (u.kind === 'bastion' && u.hp > 0 && t === 0) {
      // A cast starting inside a newly advanced limb returns -ray.direction,
      // even when withdrawing. Let the carrier back out of the overlap.
      const n = hit.normal
      if (hit.kind === 'player' || hit.kind === 'structure') {
        normalize(sub(track.position, hit.center, n), n)
        if (dot(n, u.velocity) >= dot(n, hit.velocity)) return false
      }
    }
    if (t < 1) {
      lerp3(track.position, u.position, t, u.position)
      if (brokenRotor) u.rotor = track.rotor + (u.rotor - track.rotor) * t
      const q = u.orientation,
        old = track.orientation
      const k = dot(old, q) + old.w * q.w < 0 ? -t : t
      scale(q, k, q)
      madd(q, old, 1 - t, q)
      q.w = q.w * k + old.w * (1 - t)
      normalizeQuat(q, q)
    }
    return true
  }

  private cast(track: Track, chord: boolean, looseCover = false): void {
    const ray = this.ray,
      to = this.end
    let h = this.probe
    const d = sub(to, ray.origin, ray.direction)
    const travel = length(d)
    if (travel > 1e-8) scale(d, 1 / travel, d)
    else set(d, 0, -1, 0)
    ray.range = travel
    const { world } = this.ctx
    // A displaced slab can arrest the spar. Chips (including our own
    // released control surfaces) must never screen the wall behind them.
    ray.ignoreDebris = !looseCover
    let found = world.raycast(ray, h)
    if (found && h.kind === 'debris' && h.mass < 2) {
      ray.ignoreDebris = true
      found = world.raycast(ray, h)
    }
    if (found && h.kind === 'prop' && h.mass < this.shearLimit) {
      const t = chord ? 1 : travel ? h.distance / travel : 0
      if (t < this.brushAt) {
        this.brushAt = t
        this.probe = this.brush
        this.brush = h
        h = this.probe
      }
      found = world.raycast(ray, h, 'architecture')
    }
    // Ordnance owns the pylon interval, and the same driven blow must
    // not register twice. Still honour solid cover in the remaining ray.
    if (found && (h.kind === 'missile' || (track.swatted && h.striking)))
      found = world.raycast(ray, h, 'architecture')
    if (found) {
      if (!chord && !h.distance && h.kind === 'terrain' && dot(d, h.normal) >= 0) return
    } else {
      // The compact proving ground ends outside its narrow water strips.
      // Continue through open air there, but not through the open sea datum.
      if (chord || to.y > -2 || to.y > world.terrain.height(to.x, to.z)) return
      h.kind = 'water'
      h.id = TERRAIN_ID
      h.distance = d.y < 0 ? Math.max(0, (-2 - ray.origin.y) / d.y) : 0
      madd(ray.origin, d, h.distance, h.point)
      set(h.normal, 0, 1, 0)
    }
    const t = chord ? 1 : travel ? h.distance / travel : 0
    if (t >= track.fraction) return
    track.fraction = t
    this.probe = track.hit
    track.hit = h
  }

  // The smaller pressure deficit in a rain band or above the bay lets
  // vapour form earlier. A dry crossing needs a much harder pull. Limit
  // the depression by the available head: an impulse alone isn't flight.
  private condense(u: Unit, track: Track, pressure: number): void {
    const { world } = this.ctx
    const { time, tick, options, spout } = world
    const p = this.outlet,
      v = this.exhaust
    const air = spout && sampleSpout(spout, u.position, v) ? sub(u.velocity, v, v) : u.velocity
    const speed = -dot(air, rotate(u.orientation, Z, this.turnAxis))
    if (speed < 68) return
    const { x, z } = u.position
    const wet =
      options.light === 'storm' ? 1 : waterLevel(world, x, z) > world.terrain.height(x, z) ? 0.59 : 0
    const head = 0.0006125 * speed * speed
    const threshold = 18 - 10 * wet
    const seed = hash32(options.seed ^ u.id ^ Math.imul(tick, 0x9e3779b1))
    for (let s = -1; s <= 1; s += 2) {
      // Differential lift and local humidity break the two cores at
      // different stations, without a timer or any camera dependence.
      const panel = pressure + s * track.differential * head * 2
      const lift = Math.min(Math.abs(panel), 4.8 * head)
      if (lift < threshold - 3) continue
      const face = Math.sign(panel)
      set(p, s * 5.38, 0.111 + face * 0.11, 2.96)
      const last = rotate(track.orientation, p, this.end)
      add(track.position, last, last)
      add(u.position, rotate(u.orientation, p, p), p)
      const band = 3 * Math.sin(0.28 * p.x + 0.24 * p.y - 0.36 * p.z)
      const density = smoothstep(threshold, threshold + 10, lift + band)
      if (density < 0.04) continue
      // The filament pass joins successive single parcels of matching
      // tint. Substep the actual tip arc, including its roll velocity.
      // Vortex pairs sink along the local downwash, not world vertical.
      const tint = s < 0 ? 0xeaf5ff : 0xebf5ff
      const width = 0.34 + 0.13 * density
      const life = 0.31 + 0.13 * wet
      rotate(u.orientation, set(v, -s * 1.2, -face * lift * 0.21, 0), v)
      for (let i = 1; i >= 0; i--) {
        const at = i ? lerp3(p, last, 0.5, this.spin) : p
        this.particles.spawn(
          time - i * 0.5 * STEP,
          P.SmokeTrail,
          at,
          v,
          1,
          hash32(seed + s * (i + 1)),
          width,
          life,
          0.28,
          0.024,
          0.76 * density,
          tint,
        )
      }
      // The broad sheet on the suction face evaporates within a chord.
      const sheet = smoothstep(threshold + 4, threshold + 16, lift)
      if (sheet < 0.04) continue
      rotate(u.orientation, set(p, 2.87 * s, 0.111 + face * 0.32, -0.78), p)
      add(u.position, p, p)
      this.particles.spawn(
        time,
        P.Steam,
        p,
        scale(u.velocity, 0.16, v),
        1,
        hash32(seed + s * 3),
        1.36 + 0.86 * sheet,
        0.065 + 0.019 * wet,
        1.2,
        0.12,
        0.64 * sheet,
        0xe6f5ff,
      )
    }
  }

  // Only the loaded, fast sector of an advancing rotor in saturated air.
  // A stationary or coasting mast cannot leave a painted arc in the sky.
  private rotorMist(u: Unit, track: Track): void {
    const rate = angleDelta(track.rotor, u.rotor) / STEP
    if (rate < 24) return
    const { time, tick, spout } = this.ctx.world
    const p = this.outlet,
      v = this.exhaust
    const air = spout && sampleSpout(spout, u.position, this.end)
      ? sub(u.velocity, this.end, this.end)
      : u.velocity
    for (let i = 0; i < 4; i++) {
      const angle = u.rotor + i * Math.PI * 0.5
      const pitch = bladePitch(u, angle)
      if (pitch < 0.17) continue
      const c = Math.cos(angle),
        s = Math.sin(angle)
      rotate(u.orientation, set(v, -s, 0, c), v)
      const speed = rate * 7.14 + dot(air, v)
      const density = smoothstep(0.17, 0.27, pitch) * smoothstep(230, 266, speed)
      if (density < 0.08) continue
      rotate(u.orientation, set(p, 7.14 * c, 2.35, 7.14 * s), p)
      add(u.position, p, p)
      scale(v, 6, v)
      madd(v, rotate(u.orientation, Y, this.turnAxis), -14 * u.flap, v)
      this.particles.spawn(
        time,
        P.Steam,
        p,
        v,
        1,
        hash32(u.id ^ (tick * 4 + i)),
        1.24,
        0.071,
        0.62,
        0.045,
        0.48 * density,
        0xe6f5ff,
      )
    }
  }

  // The ruptured wing tank sheds burning fuel at its own point velocity.
  // The short hot wake follows the roll; slower, thicker oil smoke peels
  // off into the wind. Neither extinguished nozzle emits a motor plume.
  private stream(u: Unit, track: Track): void {
    const { time, tick, options, effects } = this.ctx.world
    const seed = hash32(options.seed ^ u.id ^ Math.imul(tick, 0x9e3779b1))
    const age = time - u.entered * STEP
    const surge = 0.5 + 0.31 * Math.sin(age * 19 + u.id) + 0.19 * Math.sin(age * 41)
    const fuel = surge * (0.64 + (seed & 255) / 512)
    const tip = set(this.outlet, track.wing * 3.32, 0.21, 2.54)
    const last = rotate(track.orientation, tip, this.end)
    add(last, track.position, last)
    add(u.position, rotate(u.orientation, tip, tip), tip)
    const v = sub(tip, last, this.exhaust)
    const travel = length(v)
    const outward = rotate(u.orientation, X, this.turnAxis)
    scale(v, 0.29 / STEP, v)
    madd(v, outward, track.wing * (5 + 9 * surge), v)
    v.y += 3
    const samples = Math.min(3, Math.max(1, Math.ceil(travel / 1.55)))
    for (let i = 0; i < samples; i++) {
      const t = i / samples
      const p = lerp3(tip, last, t, this.spin)
      this.particles.spawn(
        time - t * STEP,
        P.Flame,
        p,
        v,
        1,
        hash32(seed + i),
        3.3 + 2.85 * fuel,
        0.064 + 0.095 * fuel,
        6,
        0.21,
        1.35 + 1.9 * fuel,
        0xffdfaa,
      )
    }
    if (fuel > 0.48) effects.flash(tip, 0xff781f, 7.5, 3.6 * fuel, 0.053)
    if ((seed & 7) < 2)
      this.particles.spawn(time, P.Spark, tip, v, 3, seed ^ 0xcb71, 0.074, 0.36, 10, 0.34, 1.3)
    // Trail has immediate opacity; soot takes over as the spray cools.
    scale(v, 0.42, v)
    v.y += 4
    this.particles.spawn(
      time,
      P.SmokeTrail,
      tip,
      v,
      1,
      seed ^ 0x845a,
      2.7 + 1.6 * surge,
      0.29,
      3.6,
      0.32,
      1.12,
      0x51453e,
    )
    if (seed & 8 || surge > 0.6) {
      scale(v, 0.54, v)
      v.y += 4.5
      this.particles.spawn(
        time,
        P.Soot,
        tip,
        v,
        1,
        seed,
        4.6 + 3.3 * surge,
        0.91 + 0.54 * fuel,
        3.1,
        0.51,
        1.15,
        0xbcc2c7,
      )
    }
  }

  // Attach once after the flight or ballistic controller has updated
  // attitude. Wounds keep venting in the powerless bank, including on
  // a ship spawned independently of the mission's attack planner.
  private vent(u: Unit): void {
    const scars = u.scars!
    const { tick, time, effects } = this.ctx.world
    for (let i = 0; i < scars.count; i++) {
      const site = scars.sites[i]
      if (site.next > tick || site.damage < 8) continue
      const age = (tick - site.struck) * STEP
      const depth = Math.min(1, site.damage / (site.motor < 0 ? 120 : 80))
      if (age > 1 + 6 * depth && depth < 0.66) continue
      const at = this.outlet,
        n = this.turnAxis
      scars.mount(u, i, at, this.turn)
      rotate(this.turn, set(n, 0, 1, 0), n)
      madd(at, n, 0.58, at)
      const pulse = 0.5 + 0.5 * Math.sin(tick * 0.27 + i * 2.4)
      effects.burst('smoke', at, (0.11 + 0.37 * depth) * (0.68 + 0.5 * pulse))
      if (age < 0.32 && depth > 0.18) {
        effects.burst('sparks', at, 0.18 + 0.33 * depth, n)
        if (depth > 0.55 && pulse > 0.6) effects.burst('chips', at, 0.24, n)
      }
      const hot = site.hotUntil > time && depth > 0.54
      if (hot || (site.motor >= 0 && depth > 0.54 && pulse > 0.74))
        effects.burst('fire', at, hot && u.hp <= 0 ? 0.51 : 0.15, n)
      site.next =
        tick +
        (hot && u.hp <= 0 ? 6 : Math.round(7 + 4 * pulse + 11 * (1 - depth) + Math.min(age, 6)))
    }
  }

  private burn(u: Unit): void {
    const { world } = this.ctx
    const age = world.tick - u.entered
    if (!aircraft(u)) {
      if (age % 6 === 0) world.effects.burst('fire', u.position, 0.48)
      return
    }
    const boss = u.kind === 'bastion'
    if (age % (boss ? 3 : 2)) return
    const size = boss ? 2.6 : 0.95
    const p = this.outlet,
      v = this.exhaust
    // Emit in world space. Wakes stay behind instead of riding the aircraft.
    scale(u.velocity, 0.055, v)
    v.y += boss ? 7.8 : 3.2
    for (let side = boss ? -1 : 1; side <= 1; side += 2) {
      if (boss) {
        const motors = u.scars!.motors
        const i = side < 0 ? 0 : 2
        const motor = motors[i + 1].loss > motors[i].loss ? motors[i + 1] : motors[i]
        rotate(axisAngle(X, 0.12 + 1.14 * u.flap, this.turn), set(p, side * 2.88, 3.04, -0.8), p)
        add(motor.pivot, p, p)
      } else set(p, 0, 0.8, 1.2)
      add(u.position, rotate(u.orientation, p, p), p)
      const seed = hash32(world.options.seed ^ u.id ^ Math.imul(world.tick, 0x9e3779b1) ^ side)
      this.particles.spawn(
        world.time,
        P.Soot,
        p,
        v,
        1,
        seed,
        (boss ? 3.18 : 4.2) * size,
        boss ? 2.45 : 3.3,
        1.4,
        0.4 * size,
        boss ? 0.65 : 0.87,
      )
      this.particles.spawn(
        world.time,
        P.Flame,
        p,
        v,
        1,
        seed ^ 0x5b0a,
        3.4 * size,
        0.31,
        2.3,
        0.35 * size,
        1.65,
        0xffb34d,
      )
      if (age % 6 === 0) {
        if (boss) world.effects.flash(p, 0xff621f, 15, 7 + (seed & 7), 0.21)
        world.effects.burst('fire', p, boss ? 0.54 * size : size)
      }
    }
  }
}
