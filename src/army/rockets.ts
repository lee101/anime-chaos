import { damageWeight, raySphere, recordHit } from '../core/damage'
import {
  DEG,
  alignY,
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  forward,
  hash32,
  length,
  lengthSq,
  madd,
  normalize,
  quat,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Batch, Material, ParticleKind, Shape } from '../core/scene'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { GRAVITY, PLAYER_ID, RayHit, STEP } from '../core/world'
import type { BodyView, DamageCause, DamageEvent, DamageSink, Ray, World } from '../core/world'
import { missileLoad } from './crosswind'
import type { CombatBody, Ordnance, Seeker, Unit } from './squad'

const NOSE = 2.2
const CHEST = 37
const SAFE_TICKS = Math.ceil(1.8 / STEP)
const UP = v3(0, 1, 0)
const TRAIL_STEP = 0.66
const FAN = 78 * DEG * STEP
const FAN_COS = Math.cos(FAN),
  FAN_SIN = Math.sin(FAN)
const HOT_TIME = 0.46
const VENT_TIME = 0.6
const TURN = 116 * DEG * STEP
const COS = Math.cos(TURN),
  SIN = Math.sin(TURN)

// Local +Y is the longitudinal axis. Keep the nozzle and fins distinct even
// when the only view of the weapon is a foreshortened pass over a shoulder.
function airframe(): Batch {
  const b = new Batch(20)
  const white = 0xece9df,
    red = 0xed4024,
    steel = 0x48505a
  b.shape(Shape.Cylinder, 0, -0.32, 0, 0.56, 3.36, 0.56, white, Material.Paint)
  b.shape(Shape.Cylinder, 0, 1.2, 0, 0.575, 0.31, 0.575, red, Material.Paint)
  b.shape(Shape.Cone, 0, 1.78, 0, 0.56, 0.84, 0.56, white, Material.Paint)
  b.shape(Shape.Ellipsoid, 0, 2.05, 0, 0.17, 0.3, 0.17, 0x25313c, Material.Glass)
  b.shape(Shape.Cylinder, 0, 0.48, 0, 0.57, 0.07, 0.57, steel, Material.Metal)
  b.shape(Shape.Cylinder, 0, -1.04, 0, 0.58, 0.15, 0.58, red, Material.Paint)
  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2,
      q = axisAngle(UP, angle)
    const x = Math.sin(angle),
      z = Math.cos(angle)
    b.shape(Shape.Wedge, x * 0.48, -1.46, z * 0.48, 0.065, 0.96, 0.55, white, Material.Paint, q)
    b.shape(Shape.Wedge, x * 0.36, 0.73, z * 0.36, 0.049, 0.43, 0.32, red, Material.Paint, q)
  }
  b.shape(Shape.Cylinder, 0, -2.09, 0, 0.52, 0.22, 0.52, steel, Material.Metal)
  b.shape(Shape.Cylinder, 0, -2.21, 0, 0.44, 0.06, 0.44, 0x29242a, Material.Metal)
  return b
}
const BODY = airframe()

// The centreline sweep borrows this ray directly. Exclude the firing hull
// until physically clear, not all friendlies or a fixed length of street.
class Round implements Seeker, Ray {
  readonly kind = 'missile'
  readonly mass = 0.27
  readonly radius = NOSE + 0.05
  readonly position = v3()
  readonly previousTail = v3()
  readonly velocity = v3()
  readonly heading = v3()
  readonly lock = v3(0, CHEST, 0)
  readonly origin = this.position
  readonly direction = this.heading
  readonly source: number
  readonly speed: number
  readonly loft: number
  readonly climb: number
  readonly flank: number
  ignore: number
  range = 0
  age = 0
  armedAt = SAFE_TICKS
  trail = 0
  cutoff = Infinity
  scatteredAt = -Infinity
  burn = 1
  locked = true
  powered = true
  cause?: DamageCause

  constructor(
    readonly id: number,
    readonly parent: Unit,
    at: V3,
    direction: V3,
    range: number,
  ) {
    this.source = this.ignore = parent.id
    copy(at, this.position)
    normalize(direction, this.heading)
    madd(at, this.heading, -1.95, this.previousTail)
    // A distant jet round just outruns its carrier. Dorsal tubes use a
    // softer launch and spend the first part of the burn climbing clear.
    this.speed = clamp(range / 2.22, 34, 122)
    scale(this.heading, this.speed, this.velocity)
    this.climb = 1 - smoothstep(45, 108, range)
    this.loft = (parent.kind === 'bastion' ? 0.31 : 0) + this.climb * 0.87
    this.flank = parent.kind === 'bastion' ? Math.sign(parent.gun) : 0
  }

  // Hull damage resolves before ordnance damage, but a collision can also
  // take out the launcher during flight. Drop the link in either phase,
  // including the terminal coast. Never turn, disarm or credit a reversal.
  checkLink(): void {
    if (this.locked && this.parent.kind === 'jet' && this.parent.hp <= 0) {
      this.locked = this.powered = false
    }
  }
}

// Advance on the great circle by at most TURN. Normalized linear blending
// alone would permit a snap when a target passed behind the seeker.
function turn(nose: V3, goal: V3): boolean {
  const cosine = dot(goal, nose)
  if (cosine >= COS) {
    copy(goal, nose)
    return true
  }
  madd(goal, nose, -cosine, goal)
  if (lengthSq(goal) < 1e-12) {
    if (Math.abs(nose.y) < 0.9) madd(UP, nose, -nose.y, goal)
    else set(goal, -nose.y, nose.x, 0)
  }
  normalize(goal, goal)
  scale(nose, COS, nose)
  madd(nose, goal, SIN, nose)
  return false
}

// The hull returns a bone index, but the palette belongs to presentation.
// Bind at first presentation, carrying the contacted volume's velocity across
// any skipped ticks. Subsequent poses move the glowing patch with that bone.
class PlateStrike {
  readonly point = v3()
  readonly normal = v3()
  readonly velocity = v3()
  readonly local = v3()
  readonly axis = v3()
  born = -Infinity
  bone = 0
  bound = false

  draw(frame: DrawFrame, p: V3, n: V3): void {
    const age = frame.time - this.born
    if (!frame.skin || age >= HOT_TIME) return
    const m = frame.skin.matrices,
      i = this.bone * 16
    if (!this.bound) {
      madd(this.point, this.velocity, age, p)
      const x = p.x - m[i + 12],
        y = p.y - m[i + 13],
        z = p.z - m[i + 14]
      const a = this.normal
      // Skin transforms are rigid; the transpose undoes the posed rotation.
      set(
        this.local,
        m[i] * x + m[i + 1] * y + m[i + 2] * z,
        m[i + 4] * x + m[i + 5] * y + m[i + 6] * z,
        m[i + 8] * x + m[i + 9] * y + m[i + 10] * z,
      )
      set(
        this.axis,
        m[i] * a.x + m[i + 1] * a.y + m[i + 2] * a.z,
        m[i + 4] * a.x + m[i + 5] * a.y + m[i + 6] * a.z,
        m[i + 8] * a.x + m[i + 9] * a.y + m[i + 10] * a.z,
      )
      this.bound = true
    }
    const { x, y, z } = this.local,
      a = this.axis
    set(
      p,
      m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12],
      m[i + 1] * x + m[i + 5] * y + m[i + 9] * z + m[i + 13],
      m[i + 2] * x + m[i + 6] * y + m[i + 10] * z + m[i + 14],
    )
    set(
      n,
      m[i] * a.x + m[i + 4] * a.y + m[i + 8] * a.z,
      m[i + 1] * a.x + m[i + 5] * a.y + m[i + 9] * a.z,
      m[i + 2] * a.x + m[i + 6] * a.y + m[i + 10] * a.z,
    )
    const heat = 1 - age / HOT_TIME
    const flash = 1 - smoothstep(0.045, 0.19, age)
    const size = 3.4 * heat + 1.7 * flash
    const depth = size * (0.27 + 0.45 * flash)
    madd(p, n, 0.35 * depth, p)
    frame.lights.add(p.x, p.y, p.z, 15 + 4 * flash, 0xffa143, 14 * heat * heat + 21 * flash)
    frame.dynamic.shape(
      Shape.Ellipsoid,
      p.x,
      p.y,
      p.z,
      size,
      depth,
      size * 0.82,
      flash > 0.35 ? 0xfff5c5 : 0xff681a,
      Material.Metal,
      alignY(n.x, n.y, n.z, this.rotation),
      16 * heat * heat + 25 * flash,
    )
  }

  private readonly rotation = quat()
}

export class Rockets implements Ordnance, CombatBody {
  deflectedAt = -Infinity
  private readonly rounds: Round[] = []
  private readonly strikes = Array.from({ length: 4 }, () => new PlateStrike())
  private nextStrike = 0
  private readonly hit = new RayHit()
  private readonly normal = v3()
  private readonly point = v3()
  private readonly goal = v3()
  private readonly impulse = v3()
  private readonly rotation = quat()

  constructor(
    private readonly world: World,
    private readonly particles: ParticleQueue,
  ) {}

  get inbound(): readonly Seeker[] {
    return this.rounds
  }

  launch(source: Unit, at: V3, direction: V3): void {
    const w = this.world
    if (w.run.phase !== 'playing' || source.hp <= 0) return
    const offset = sub(w.player.position, at, this.goal)
    offset.y += CHEST
    const m = new Round(w.allocateId(), source, at, direction, length(offset))
    if (source.kind === 'jet' && source.mode === 'launch') {
      // Project the observed line onto the plane through the trunk. Keep its
      // lateral and vertical offset, not a handle to a homing bone. The round
      // leaves along the actual rail and has to turn onto this sight line.
      scale(m.heading, dot(offset, m.heading), m.lock)
      sub(m.lock, offset, m.lock)
      m.lock.y += CHEST
      forward(source.yaw, -source.pitch, m.heading)
      scale(m.heading, m.speed, m.velocity)
      // The launch cloud stays at the rail while the two vehicles separate.
      // Aim the short exhaust jet down the actual motor axis, not the lock.
      const tail = madd(at, m.heading, -NOSE, this.point)
      const wash = scale(m.heading, -26, this.impulse)
      const seed = hash32(w.options.seed ^ m.id)
      this.particles.spawn(w.time, ParticleKind.Flame, tail, wash, 4, seed, 4.8, 0.19, 8, 0.38, 3.8)
      this.particles.spawn(
        w.time,
        ParticleKind.SmokeTrail,
        tail,
        wash,
        5,
        hash32(seed),
        4.1,
        0.54,
        8,
        0.6,
        0.53,
        0xfff3d4,
      )
      scale(m.heading, -66, wash)
      this.particles.spawn(
        w.time,
        ParticleKind.Spark,
        tail,
        wash,
        5,
        hash32(seed + 1),
        0.23,
        0.23,
        8,
        0.24,
        2.7,
        0xffcf83,
      )
    }
    this.rounds.push(m)
    // Each actual ignition, once at the rail. Let the lead tube carry
    // Bastion's warning; its flanking motors follow under the lead's tail.
    if (source.kind === 'jet') w.effects.sound('missile', at, 1.9)
    else w.effects.sound('missile', at, m.flank ? 0.92 : 1.48, 0.94 + m.flank * 0.045)
    w.effects.flash(at, 0xff9742, 13, 12, 0.16)
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    for (const m of this.rounds) {
      if (distanceSq(center, m.position) <= (radius + m.radius) ** 2) visit(m)
    }
  }

  trace(ray: Ray, nearest: RayHit): void {
    for (const m of this.rounds) {
      if (ray === m || ray.ignore === m.id || (ray.ignore === m.source && m.ignore === m.source))
        continue
      if (raySphere(ray, m.position, m.radius) > nearest.distance) continue
      // Tight beads down the casing, tapering at the seeker. The 4.4 m
      // enclosing ball must not catch near misses beside a passing round.
      for (let i = 0; i <= 10; i++) {
        const at = madd(m.position, m.heading, (i - 5) * 0.39, this.point)
        const t = raySphere(ray, at, i === 10 ? 0.16 : 0.3, this.normal)
        if (t <= nearest.distance) recordHit(ray, nearest, t, m.id, m.kind, i, this.normal, m)
      }
    }
  }

  private remove(index: number): void {
    this.rounds.copyWithin(index, index + 1)
    this.rounds.pop()
  }

  private scatter(m: Round, from: Readonly<V3>): void {
    const v = m.velocity,
      p = m.position
    const noise = hash32(this.world.options.seed ^ m.id)
    // Flash back along the incoming wake before the impulse changes the
    // axis. The departing vent draws the other side of the kink.
    this.particles.spawn(
      this.world.time,
      ParticleKind.Spark,
      p,
      scale(m.heading, -0.51 * m.speed, this.impulse),
      3,
      hash32(noise),
      0.26,
      0.34,
      3,
      0.12,
      2.5,
      0xffb754,
    )
    const side = (noise & 1 ? 1 : -1) * (0.4 + (noise & 255) / 480)
    const dx = p.x - from.x,
      dz = p.z - from.z
    set(v, dx + dz * side, 0, dz - dx * side)
    normalize(v, v)
    scale(v, 0.56 * m.speed, v)
    v.y = 19 + ((noise >>> 8) & 15)
    normalize(v, m.heading)
    m.locked = m.powered = false
    m.scatteredAt = m.age
    m.trail = 0
    this.world.effects.burst('sparks', p, 0.72, m.heading)
    this.world.effects.flash(p, 0xffb25c, 8, 5, 0.085)
    this.particles.spawn(
      this.world.time,
      ParticleKind.Spark,
      p,
      v,
      8,
      noise,
      0.14,
      0.49,
      15,
      0.28,
      2.1,
      0xffe3a8,
    )
  }

  applyDamage(event: DamageEvent, sink: DamageSink): void {
    for (let i = 0; i < this.rounds.length; i++) {
      const m = this.rounds[i]
      m.checkLink()
      if (event.source === m.id || event.source === m.ignore) continue
      if (event.kind === 'roar') {
        if (!damageWeight(event, m.position)) continue
        if (m.locked && event.source === PLAYER_ID) this.deflectedAt = this.world.tick
        this.scatter(m, event.from)
      } else {
        // Aim is sampled before flight, damage afterwards. Include the old
        // occupied interval so a beam striking the tail cannot lose its hit.
        if (!damageWeight(event, m.position, m.radius + Math.max(0, m.range - NOSE))) continue
        const front = madd(m.position, m.heading, 1.95, this.goal)
        const span = sub(front, m.previousTail, front)
        const steps = Math.max(1, Math.ceil(length(span) / 0.39))
        let peak = 0
        for (let j = 0; j <= steps; j++) {
          const at = madd(m.previousTail, span, j / steps, this.point)
          const weight = damageWeight(event, at, 0.3, this.normal)
          if (weight > peak) {
            peak = weight
            copy(this.normal, this.impulse)
          }
        }
        if (!peak) continue
        if (event.amount > 0) {
          this.world.effects.burst('blast', m.position, 0.42, m.heading)
          sink.enqueue(
            { kind: 'blast', source: m.id, from: m.position, radius: 5.5, amount: 45, impulse: 42 },
            event,
          )
          this.remove(i--)
          continue
        }
        if (!lengthSq(this.impulse)) continue
        madd(m.velocity, this.impulse, 1 / m.mass, m.velocity)
        normalize(m.velocity, m.heading)
        m.locked = m.powered = false
      }
      m.cause = { id: event.id, instigator: event.instigator }
    }
  }

  private guide(m: Round): void {
    // Fuze interlock: the seeker must have been silent for a full second,
    // even if the titan rushes a lofted missile before it finishes turning.
    m.armedAt = Math.max(SAFE_TICKS, m.age + Math.ceil(1 / STEP))
    const player = this.world.player,
      goal = this.goal
    if (m.age * STEP < m.loft) {
      // Splay the outboard tubes during boost only. Combine the yaw and
      // short-range climb into one bounded turn; never stack turn rates.
      if (m.flank || m.climb > 0) {
        const h = m.heading
        const c = m.flank ? FAN_COS : 1,
          s = m.flank * FAN_SIN
        set(goal, c * h.x - s * h.z, h.y + m.climb, s * h.x + c * h.z)
        turn(m.heading, normalize(goal, goal))
      }
    } else {
      // Lead only a fraction of a stride. Solve the low ballistic arc at
      // motor cutoff: |delta + up*g*t²/2|² = speed²*t². A sprint after
      // commitment changes the target, never the trajectory.
      sub(player.position, m.position, goal)
      goal.x += m.lock.x + player.velocity.x * 0.18
      goal.z += m.lock.z + player.velocity.z * 0.18
      goal.y += m.lock.y
      const d2 = lengthSq(goal)
      const b = m.speed ** 2 - GRAVITY * goal.y
      const root = Math.sqrt(Math.max(0, b * b - GRAVITY ** 2 * d2))
      const time2 = (2 * d2) / Math.max(1, b + root)
      goal.y += 0.5 * GRAVITY * Math.min(2.6, time2)
      const onCourse = turn(m.heading, normalize(goal, goal))
      if ((onCourse && time2 < (1.32 + 9 / m.speed) ** 2) || m.age * STEP > 4) {
        m.powered = false
        m.cutoff = m.age
      }
    }
    scale(m.heading, m.speed, m.velocity)
  }

  private strike(m: Round): void {
    const w = this.world,
      { point, normal, part, velocity } = this.hit
    const hot = this.strikes[this.nextStrike]
    this.nextStrike = (this.nextStrike + 1) % this.strikes.length
    hot.born = w.time
    hot.bone = part
    hot.bound = false
    copy(point, hot.point)
    copy(normal, hot.normal)
    copy(velocity, hot.velocity)
    w.effects.sound('blast', point, 0.95, 1.16)
    w.effects.flash(point, 0xffdda5, 20, 19, 0.115)

    // A plate sheds fragments along its face. Orient the fan toward the
    // struck side of the body, not the camera or the intended aim point.
    const { position, yaw } = w.player
    const across = cross(normal, UP, this.goal)
    if (lengthSq(across) < 1e-6) set(across, Math.cos(yaw), 0, Math.sin(yaw))
    else normalize(across, across)
    const vertical = normalize(cross(across, normal, this.normal), this.normal)
    const offset = sub(point, position, this.point)
    if (dot(across, offset) < 0) scale(across, -1, across)
    const v = this.impulse
    let seed = hash32(w.options.seed ^ m.id)
    // Carry the glancing component of the strike into a few torn streams,
    // with much slower spall in the gaps rather than a radial spark wheel.
    const rake = Math.atan2(0.23 + dot(vertical, m.heading), 0.94 + 0.6 * dot(across, m.heading))
    for (let i = 0; i < 6; ++i) {
      seed = hash32(seed + i)
      const fast = i < 3
      const angle =
        rake + (fast ? (i - 1) * 0.34 : 0) + ((seed & 255) / 255 - 0.5) * (fast ? 0.2 : 2.4)
      const speed = (fast ? 59 : 8) + ((seed >>> 8) & 31) * (fast ? 1 : 0.64)
      madd(velocity, normal, 8 + ((seed >>> 13) & 15), v)
      madd(v, across, speed * Math.cos(angle), v)
      madd(v, vertical, speed * Math.sin(angle), v)
      this.particles.spawn(
        w.time,
        ParticleKind.Spark,
        point,
        v,
        fast ? 7 : 13,
        seed,
        0.024 + ((seed >>> 17) & 15) * 0.002,
        0.19 + ((seed >>> 21) & 31) * 0.009,
        fast ? 8 : 19,
        0.48,
        fast ? 1.55 : 1.18,
        0xffcf89,
      )
      if (fast)
        this.particles.spawn(
          w.time,
          ParticleKind.Spark,
          point,
          v,
          2,
          hash32(seed),
          0.105 + 0.02 * i,
          0.46 + 0.13 * i,
          7,
          0.23,
          2.65,
          0xffe4b6,
        )
    }
    madd(velocity, normal, 9, v)
    madd(v, across, 23, v)
    this.particles.spawn(
      w.time,
      ParticleKind.Debris,
      point,
      v,
      8,
      seed,
      0.32,
      1.16,
      17,
      0.4,
      1,
      0x454149,
    )
    madd(velocity, normal, 13, v)
    madd(v, across, 11, v)
    this.particles.spawn(
      w.time,
      ParticleKind.Flame,
      point,
      v,
      5,
      seed,
      7.5,
      0.34,
      13,
      0.78,
      3.5,
      0xffd28a,
    )
    scale(v, 0.45, v)
    this.particles.spawn(
      w.time,
      ParticleKind.Soot,
      point,
      v,
      3,
      hash32(seed),
      4.9,
      1.18,
      5,
      0.8,
      0.63,
    )
  }

  private contact(m: Round): void {
    const w = this.world,
      { point, normal, kind } = this.hit
    if (kind === 'water') {
      w.effects.burst('splash', point, 0.95, normal)
      return
    }
    if (w.run.phase !== 'playing' || (kind === 'player' && m.age < m.armedAt)) {
      w.effects.burst('sparks', point, 0.7, normal)
      return
    }
    // Burst on the exposed face. The pressure volume opens back into the
    // approach, not through the wall into someone sheltering on the far side.
    const setback = kind === 'player' ? 0 : 2.4
    const from = madd(point, normal, setback, this.point)
    w.damage.enqueue(
      {
        kind: 'blast',
        source: m.id,
        instigator: m.source,
        from,
        radius: setback + 0.3,
        falloff: 'flat',
        amount: 45,
        impulse: 52,
        direction: m.heading,
      },
      m.cause,
    )
    if (kind === 'player') this.strike(m)
    else w.effects.burst('blast', point, 0.78, normal)
  }

  private exhaust(m: Round, travel: number): void {
    // After a roar the motor is dead, but the casing vents briefly along
    // its new ballistic path. No live flame, thrust or renewed seeker lock.
    const since = (m.age - m.scatteredAt) * STEP
    if (!m.locked && since >= VENT_TIME) return
    const w = this.world,
      h = m.heading
    // Overlap even the smallest coasting puffs. Shorter lives pay for the
    // tighter spacing; move neighbours together so the wake stays connected.
    const burn = m.locked ? m.burn : 0
    const vent = m.locked ? 0 : 1 - since / VENT_TIME
    const jet = m.locked && m.parent.kind === 'jet'
    // One tint throughout the burn lets the volume pass join consecutive
    // parcels even as they cool. Keep the dense daylight wake short.
    const width = (jet ? 1.9 : 1.72) + 0.48 * burn + 1.6 * vent
    const life = jet ? 0.52 + 0.22 * burn : 0.56 + 0.26 * burn
    const density = jet ? 0.32 + 0.18 * burn : m.locked ? 0.19 + 0.12 * burn : 0.56 * vent
    const tint = jet ? 0xe7e3db : m.locked ? 0xfff9ef : 0xffedd1
    m.trail += travel
    while (m.trail >= TRAIL_STEP) {
      m.trail -= TRAIL_STEP
      const tail = madd(m.position, h, -NOSE - m.trail, this.point)
      const time = w.time - (STEP * m.trail) / travel
      const seed = hash32(w.options.seed ^ m.id ^ Math.floor(time * 4096))
      const drift = scale(h, jet ? -5 - 3 * burn : -3.5, this.normal)
      const eddy = (jet ? 2.7 : 1.8) * Math.sin(11 * time + m.id) + 0.72 * Math.cos(29 * time)
      drift.x += h.z * eddy
      drift.z -= h.x * eddy
      this.particles.spawn(
        time,
        ParticleKind.SmokeTrail,
        tail,
        drift,
        1,
        seed,
        width,
        life,
        0.54 + 1.6 * vent,
        0.035,
        density,
        tint,
      )
    }
  }

  step(): void {
    const w = this.world
    for (let i = 0; i < this.rounds.length; i++) {
      const m = this.rounds[i]
      m.age++
      madd(m.position, m.heading, -1.95, m.previousTail)
      m.checkLink()
      if (w.run.phase !== 'playing' && m.locked) this.scatter(m, w.player.position)
      if (m.powered) this.guide(m)
      else {
        m.velocity.y -= GRAVITY * STEP
        normalize(m.velocity, m.heading)
        if (m.locked) {
          if (m.burn) m.burn = 1 - smoothstep(0, 0.43, (m.age - m.cutoff) * STEP)
          const target = sub(w.player.position, m.position, this.goal)
          target.x += m.lock.x
          target.y += m.lock.y
          target.z += m.lock.z
          if (dot(target, m.velocity) <= 0) m.locked = false
        }
      }
      if (w.spout) missileLoad(w.spout, m.position, m.velocity, m.heading, m.mass)
      const travel = length(m.velocity) * STEP
      m.range = travel + NOSE
      if (w.raycast(m, this.hit)) {
        this.contact(m)
        this.remove(i--)
        continue
      }
      madd(m.position, m.velocity, STEP, m.position)
      if (
        m.ignore === m.source &&
        distanceSq(m.position, m.parent.position) > (m.parent.radius + m.radius) ** 2
      ) {
        m.ignore = m.id
      }
      this.exhaust(m, travel)
      if (m.age * STEP > 12) {
        w.effects.burst('sparks', m.position, 0.35, m.heading)
        this.remove(i--)
      }
    }
  }

  draw(frame: DrawFrame): void {
    for (const strike of this.strikes) strike.draw(frame, this.point, this.normal)
    for (const m of this.rounds) {
      const h = m.heading
      frame.dynamic.appendTransformed(BODY, m.position, alignY(h.x, h.y, h.z, this.rotation))
      if (!m.locked) {
        // Only a physical scatter vents. A lost uplink has no hot turn
        // and cannot light this path just because its marker went dark.
        const since = (m.age - m.scatteredAt) * STEP
        if (since < VENT_TIME) {
          const heat = 1 - smoothstep(0.14, VENT_TIME, since)
          const tail = madd(m.position, h, -NOSE, this.point)
          const end = madd(m.position, h, -Math.min(13, since * length(m.velocity)), this.goal)
          frame.beams.add(tail, end, 0.6 + 0.66 * heat, 0xff8c36, 5.5 * heat * heat)
          frame.lights.add(tail.x, tail.y, tail.z, 9, 0xffa542, 8 * heat)
        }
        continue
      }
      const burn = m.burn
      const flicker = 0.9 + 0.1 * Math.sin(83 * frame.time + m.id)
      const jet = m.parent.kind === 'jet'
      const ignition = jet ? 1 - smoothstep(0.09, 0.38, m.age * STEP) : 0
      if (jet) {
        // A depth-tested incandescent sheath stays resolved even looking
        // nearly up the rail. Only its short hot end follows the nozzle;
        // the smoke behind it records the actual turn away from the jet.
        const tail = madd(m.position, h, -NOSE, this.point)
        const span = (3.5 + 6 * burn + 5 * ignition) * flicker
        const end = madd(tail, h, -span, this.goal)
        frame.beams.add(
          tail,
          end,
          1.45 + 0.78 * burn + 1.35 * ignition,
          0xff6518,
          (2.8 + 4.6 * burn + 9 * ignition) * flicker,
        )
      }
      const plume = (1.55 + 2.65 * burn + 3.2 * ignition) * flicker
      const p = madd(m.position, h, -NOSE - 0.5 * plume, this.point)
      const q = alignY(-h.x, -h.y, -h.z, this.rotation)
      frame.dynamic.shape(
        Shape.Cone,
        p.x,
        p.y,
        p.z,
        0.96 + ignition,
        plume,
        0.96 + ignition,
        0xff7923,
        Material.Metal,
        q,
        11 + 7 * burn,
      )
      madd(m.position, h, -NOSE - 0.2 * plume, p)
      frame.dynamic.shape(
        Shape.Ellipsoid,
        p.x,
        p.y,
        p.z,
        0.91,
        0.59 * plume,
        0.91,
        0xffebbb,
        Material.Metal,
        q,
        22 + 9 * burn,
      )
      frame.lights.add(
        p.x,
        p.y,
        p.z,
        10 + 6 * ignition,
        0xff9742,
        (4 + 7 * burn + 16 * ignition) * flicker,
      )
    }
  }
}
