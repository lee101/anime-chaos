import { segmentDistanceSq, segmentT } from '../core/damage'
import {
  copy,
  distance,
  distanceSq,
  dot,
  length,
  lerp3,
  madd,
  normalize,
  scale,
  set,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { BAY, FLOOR_MASS_PER_M2, PLAYER_ID, RayHit, STEP, TERRAIN_ID, waterLevel } from '../core/world'
import type { BodyView, DamageRequest, HitKind, Titan, World } from '../core/world'
import { ROAR, TUNING, type Move } from './combat'
import type { Pose } from './pose'

const UP = v3(0, 1, 0)
// Same seating tolerance as Knuckles.land. Nacre's hook IK deliberately
// leaves its bind landmark 22 cm above the point of the blade.
const SEAT = 0.04
const HOOK_CLEARANCE = 0.22
const LAST: Record<Move, number> = {
  left: 6,
  right: 6,
  bite: 4,
  smash: 4,
  tail: 30,
  stomp: 4,
  roar: 0,
}

// Only the moving end of the chain couples during the short collision.
// Calibrate the work knee against the middleweight at normal incidence:
// twice this speed gives about the familiar full blow. A jaw can load a
// tooth at much lower speed than the free end of a whipping tail.
const RAKE = { share: 0.0025, knee: 35, damage: 100, impulse: 94, fx: 0.94 }
const BLOW = {
  left: RAKE,
  right: RAKE,
  bite: { share: 0.008, knee: 14, damage: 180, impulse: 133, fx: 1.36 },
  tail: { share: 0.004, knee: 56, damage: 180, impulse: 158, fx: 1.36 },
  smash: { share: 0.01, knee: 43, damage: 300, impulse: 245, fx: 2.1 },
  stomp: { share: 0.025, knee: 32, damage: 160, impulse: 52, fx: 2.65 },
}
const BAY_MASS = BAY * BAY * FLOOR_MASS_PER_M2
const BED = { concrete: 1, road: 0.94, rubble: 0.7, earth: 0.56, sand: 0.4 }

// The mastered sweep includes its own strike. Snap the pickup to a simulation
// tick, then fit the playback rate so the transient lands exactly at offset 0.
function pickup(mark: number, pitch: number) {
  const ticks = Math.round(mark / (pitch * STEP))
  return { offset: -ticks, rate: mark / (ticks * STEP) }
}

// Absolute bind-space landmarks. The same matrix that skins each cutting edge
// drives the sweep; a bent tail or a raised wrist changes the occupied volume.
class Point {
  readonly before = v3()
  readonly at = v3()
  constructor(
    readonly bone: B,
    readonly radius: number,
    readonly rest?: V3,
    readonly linked = true,
  ) {}

  sample(pose: Pose, out: V3): void {
    if (this.rest) pose.surface(this.bone, this.rest, out)
    else copy(pose.pivots[this.bone], out)
  }
}

function hand(titan: Titan, left: boolean): Point[] {
  const claw = left ? B.LeftClaw : B.RightClaw
  const side = left ? -1 : 1
  const broad = titan === 'caldera'
  const arm = [
    new Point(claw - 2, broad ? 5.5 : 3.7),
    new Point(claw - 1, broad ? 5 : 3),
    new Point(claw, broad ? 5.6 : 2.6),
  ]
  if (titan === 'vesper')
    arm.push(
      new Point(claw, 2, v3(side * 15.5, 21, -7.5)),
      new Point(claw, 1.75, v3(side * 14.8, 17.8, -6.8)),
      new Point(claw, 1.25, v3(side * 13, 14.9, -7.8)),
      new Point(claw, 0.75, left ? v3(-12.13, 12.94, -8.35) : v3(12.24, 12.86, -8.42)),
    )
  else if (titan === 'nacre')
    arm.push(
      new Point(claw, 1.65, left ? v3(-17.8, 18.6, -8.55) : v3(18.2, 18.6, -11.75)),
      new Point(claw, 1.4, left ? v3(-17.37, 11.05, -11.05) : v3(17.62, 12.43, -14.49)),
      new Point(claw, 0.6, left ? v3(-15.1, 6.17, -10.04) : v3(14.48, 5.57, -13.01)),
    )
  else
    arm.push(
      new Point(claw, 3.4, left ? v3(-17.7, 3.4, -19) : v3(17.6, 3.67, -19.5)),
      new Point(claw, 2.3, left ? v3(-17, 2.6, -24.2) : v3(17, 2.6, -25)),
      new Point(claw, 1, left ? v3(-17.4, 0.9, -27) : v3(16.5, 1.3, -27.6)),
    )
  return arm
}

// Use the same five bearings as the gait, but sweep each one between solved
// poses. A lip can catch a corner even if the centre finishes over a hole.
function footprint(titan: Titan, pin: Point): Point[] {
  const points = [pin]
  const paw = titan === 'caldera'
  if (!paw && pin.bone !== B.RightFoot) return points
  const toe = titan === 'nacre'
  const base = paw ? pin.rest! : toe ? v3(7.95, 0, -3.3) : v3(6.5, 0, 0.4)
  const half = paw ? 3.25 : toe ? 1.65 : 2.1
  const front = paw ? -5.6 : toe ? -2.45 : -4.4
  const rear = paw ? 3 : toe ? 3.15 : 1.6
  if (toe) points.push(new Point(B.RightToes, pin.radius, base))
  for (let i = 0; i < 4; i++) {
    const bone = toe || (!paw && i < 2) ? B.RightToes : pin.bone
    const at = v3(base.x + (i & 1 ? half : -half), base.y, base.z + (i < 2 ? front : rear))
    points.push(new Point(bone, pin.radius, at))
  }
  return points
}

function tail(titan: Titan): Point[] {
  switch (titan) {
    case 'vesper':
      return [
        new Point(B.Tail6, 2.7),
        new Point(B.Tail7, 2.5),
        new Point(B.Tail8, 2.4),
        new Point(B.Tail9, 2.2),
        new Point(B.Paddle, 2.3),
        new Point(B.Paddle, 2.5, v3(-11.5, 7.3, 44.3)),
        new Point(B.Paddle, 1.9, v3(-14, 11.2, 50.5)),
        new Point(B.Paddle, 1.6, v3(-14.5, 14.5, 51.4)),
        // Second tine: don't make the crescent's hollow a solid blade.
        new Point(B.Paddle, 2.5, v3(-10, 10.6, 40.4), false),
        new Point(B.Paddle, 2.2, v3(-11, 18.4, 42.1)),
        new Point(B.Paddle, 1.7, v3(-12, 22.2, 48)),
      ]
    case 'caldera':
      return [
        new Point(B.Tail6, 4.2),
        new Point(B.Tail7, 3.9),
        new Point(B.Tail8, 3.55),
        new Point(B.Tail9, 3.2),
        new Point(B.Paddle, 4.3),
        new Point(B.Paddle, 5.6, v3(11.8, 10.4, 71)),
        new Point(B.Paddle, 2.2, v3(14.4, 9.5, 78.9)),
      ]
    case 'nacre':
      return [
        new Point(B.Tail6, 1.7),
        new Point(B.Tail7, 1.55),
        new Point(B.Tail8, 1.3),
        new Point(B.Tail9, 1.2),
        new Point(B.Paddle, 1),
        new Point(B.Paddle, 0.85, v3(1.65, 5.39, 57.12)),
      ]
  }
}

// Follow the paired canines and front of each tooth row from the baked
// palate (scripts/maw.py). Never join the two rows across the open throat.
function jaws(titan: Titan): Point[] {
  const teeth: Point[] = []
  function row(bone: B, front: V3, width: number, y: number, z: number, radius: number): void {
    teeth.push(
      new Point(bone, radius, v3(front.x - width, y, z), false),
      new Point(bone, radius, front),
      new Point(bone, radius, v3(front.x + width, y, z)),
    )
  }
  switch (titan) {
    case 'vesper':
      row(B.Head, v3(0, 52.1, -7.62), 1.12, 52.3, -6.45, 0.65)
      row(B.Jaw, v3(0, 52.1, -7.44), 1.12, 52.7, -6.27, 0.65)
      teeth.push(
        new Point(B.Jaw, 1, v3(0, 51.45, -7.62), false),
        new Point(B.Jaw, 0.7, v3(0, 47.7, -8.5)),
      )
      break
    case 'caldera':
      row(B.Head, v3(0, 31.85, -40.7), 3.36, 32, -38, 1.45)
      row(B.Jaw, v3(0, 31.7, -40.3), 3.36, 32.5, -37.6, 1.45)
      teeth.push(
        new Point(B.Jaw, 2.6, v3(-6.7, 31.9, -40), false),
        new Point(B.Jaw, 1.2, v3(-6, 37.7, -42.6)),
        new Point(B.Jaw, 2.6, v3(6.7, 31.9, -40), false),
        new Point(B.Jaw, 1.2, v3(6.7, 37.5, -44)),
      )
      break
    case 'nacre':
      row(B.Head, v3(0.16, 61.5, -17.35), 0.95, 62.35, -15.1, 0.8)
      row(B.Jaw, v3(0.16, 61.2, -17.8), 0.95, 62.85, -14.89, 0.8)
      break
  }
  return teeth
}

// Borrowed for the delivery tick. Axis is the weapon's world motion, not
// the force direction or the ray used to find this particular surface.
export interface Contact {
  readonly at: V3
  readonly axis: V3
  readonly relative: V3
  readonly normal: V3
  readonly bone: B // striking chain
  readonly id: number // struck body, not the damage event
  readonly part: number // struck surface; a bone for another kaiju
  readonly kind: HitKind | 'miss'
  readonly closing: number
  readonly move: Move
}

class Patch implements Contact {
  readonly at = v3()
  readonly axis = v3()
  readonly relative = v3()
  readonly normal = v3()
  readonly lead = v3()
  id = -1
  bone = B.LeftClaw
  part = -1
  kind: HitKind | 'miss' = 'miss'
  move: Move = 'left'
  closing = 0
  radius = 0
  tick = -1
  event = 0
  impulse = 0
}

export class Strikes {
  private readonly rate: number
  private readonly pickups
  private readonly tools: Record<Move, Point[]>
  private readonly prints: Record<'smash' | 'stomp', Point[][]>
  private readonly landing = new RayHit()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  private readonly hit = new RayHit()
  private readonly start = v3()
  private readonly end = v3()
  private readonly closest = v3()
  private readonly center = v3()
  private readonly target = v3()
  private readonly push = v3()
  private readonly shock = {
    kind: 'roar' as const,
    source: PLAYER_ID,
    from: v3(),
    radius: ROAR.radius,
    amount: 0,
    impulse: 18,
  }
  private readonly strike = {
    kind: 'kinetic' as const,
    source: PLAYER_ID,
    from: v3(),
    to: undefined as V3 | undefined,
    direction: undefined as V3 | undefined,
    amount: 0,
    radius: 0,
    impulse: 0,
    groundCoupling: 0,
    falloff: 'flat' as 'flat' | 'linear',
  } satisfies DamageRequest
  // At most one new contact patch per sweep tick, or two simultaneous fists.
  private readonly patches = Array.from({ length: LAST.tail + 1 }, () => new Patch())
  private count = 0
  private planted = 0
  private move: keyof typeof BLOW = 'left'
  private reserve = 1
  private found = false
  private blocked = 0

  constructor(private readonly world: World) {
    const { titan } = world.options
    this.rate = titan === 'caldera' ? 0.85 : titan === 'nacre' ? 1.09 : 1
    this.pickups = {
      left: pickup(0.145, this.rate),
      right: pickup(0.145, this.rate * 0.91),
      tail: pickup(0.2, this.rate),
    }
    const left = hand(titan, true),
      right = hand(titan, false)
    const fists =
      titan === 'caldera'
        ? [
            new Point(B.LeftClaw, 6, v3(-17.7, 0, -19)),
            new Point(B.RightClaw, 6, v3(17.6, 0.27, -19.5)),
          ]
        : [left[left.length - 1], right[right.length - 1]]
    const heel =
      titan === 'caldera'
        ? fists[1]
        : new Point(B.RightFoot, 3.5, titan === 'vesper' ? v3(6.5, 0, 0.4) : v3(7.95, 0, 1.1))
    const smash = fists.map((pin) => footprint(titan, pin))
    this.prints = { smash, stomp: [heel === fists[1] ? smash[1] : footprint(titan, heel)] }
    this.tools = {
      left,
      right,
      tail: tail(titan),
      bite: jaws(titan),
      smash: fists,
      stomp: [heel],
      roar: [],
    }
  }

  delivered(id: number): Contact | undefined {
    if (!id) return
    for (let i = this.count - 1; i >= 0; i--) {
      const p = this.patches[i]
      if (p.tick !== this.world.tick) break
      if (p.event === id) return p
    }
  }

  get impact(): Contact | undefined {
    let peak: Patch | undefined
    for (let i = this.count - 1; i >= 0; i--) {
      const p = this.patches[i]
      if (p.tick !== this.world.tick) break
      if (!p.event || p.kind === 'player' || p.kind === 'water') continue
      if (!peak || p.impulse > peak.impulse) peak = p
    }
    return peak
  }

  private active(move: Move, offset: number): boolean {
    if (offset < 0 || offset > LAST[move]) return false
    // Vesper drives the lower teeth home four ticks after the upper row.
    // It is still a single clamp, not a fresh hit on each closing frame.
    return move !== 'bite' || !offset || (!this.count && this.world.options.titan === 'vesper')
  }

  capture(pose: Pose, move: Move, offset: number): void {
    if (!this.active(move, offset)) return
    // Use the last solved pose. A chord across several windup frames cuts
    // corners and can hit an object the descending wrist has already cleared.
    if (move === 'stomp' || move === 'smash') {
      const prints = this.prints[move]
      for (let i = 0; i < prints.length; i++) {
        if (offset && this.planted & (1 << i)) continue
        for (const p of prints[i]) p.sample(pose, p.before)
        const bone = prints[i][0].bone
        if (bone !== B.RightFoot) {
          const arm = bone === B.LeftClaw ? this.tools.left : this.tools.right
          for (let j = 0; j < arm.length - 1; j++) arm[j].sample(pose, arm[j].before)
        }
      }
    } else for (const p of this.tools[move]) p.sample(pose, p.before)
  }

  resolve(pose: Pose, move: Move, offset: number): void {
    if (offset < 0) {
      if (move === 'left' || move === 'right' || move === 'tail') {
        const pickup = this.pickups[move]
        if (offset === pickup.offset) {
          const points = this.tools[move]
          points[points.length - 1].sample(pose, this.end)
          this.world.effects.sound(move === 'tail' ? 'tail' : 'claw', this.end, 1.12, pickup.rate)
        }
      }
      return
    }
    if (!this.active(move, offset)) return
    const { player, options, effects, damage } = this.world
    if (!offset) {
      this.count = this.planted = 0
      this.reserve = 1
    }
    if (move === 'roar') {
      const mouth = copy(player.mouth, this.shock.from)
      damage.enqueue(this.shock)
      effects.sound(options.titan, mouth, 1.24)
      effects.burst('shockwave', mouth, 2.2, UP)
      effects.shake(mouth, 1.65)
      return
    }
    this.move = move
    const points = this.tools[move]
    const tip = points[points.length - 1].at
    if (move === 'stomp' || move === 'smash') {
      // Each side gets one landing, even if the other catches a higher deck.
      // Give an unseated pin a few fixed ticks to settle, never the upstroke.
      for (let i = 0; i < points.length; i++) {
        const bit = 1 << i
        if (this.planted & bit) continue
        const p = points[i]
        p.sample(pose, p.at)
        if (p.at.y > p.before.y + 0.01) this.planted |= bit
        else if (this.drop(pose, this.prints[move][i])) this.planted |= bit
      }
      return
    }
    for (const p of points) p.sample(pose, p.at)
    if (!offset) {
      const at = move === 'bite' ? player.mouth : tip
      if (move === 'bite') effects.sound('bite', at, 1.12, this.rate)
      effects.shake(at, move === 'tail' ? 0.45 : 0.23)
    }
    this.sweep(points)
  }

  private cast(a: V3, b: V3, extension = 0, cover = false): boolean {
    const { ray } = this
    const d = sub(b, a, ray.direction)
    const span = length(d)
    if (span < 0.0001) return false
    scale(d, 1 / span, d)
    copy(a, ray.origin)
    ray.range = span + extension
    return cover
      ? this.world.raycast(ray, this.landing, 'architecture')
      : this.world.raycast(ray, this.hit)
  }

  // An edge, rim or moving-target probe is not a sweep from the last pose.
  // If that material point crossed a wall first, stop at the wall even if
  // the posed edge is already fully on the far side. Keep the actual speed.
  private clipped(entry: V3, at: V3, edge: number, pin?: Point): boolean {
    const blocked =
      this.cast(entry, this.hit.point, -0.0001, true) && this.landing.kind === 'structure'
    return this.contact(entry, at, edge, blocked ? this.landing : this.hit, pin)
  }

  private drop(pose: Pose, print: Point[]): boolean {
    const p = print[0]
    if (p.bone !== B.RightFoot && p.before.y > p.at.y) {
      // Pilot will bend the chain over surviving geometry after this step.
      // Clip the intended blow to the first intervening slab or wall now,
      // following the hook's curve rather than cutting across its hollow.
      const arm = p.bone === B.LeftClaw ? this.tools.left : this.tools.right
      let prev = arm[0]
      prev.sample(pose, prev.at)
      for (let j = 1; j < arm.length; j++) {
        const edge = j === arm.length - 1 ? p : arm[j]
        if (edge !== p) edge.sample(pose, edge.at)
        if (
          this.cast(prev.at, edge.at) &&
          (this.hit.kind === 'structure' || this.hit.kind === 'player')
        ) {
          // A forearm caught on a ledge doesn't strike at fingertip speed.
          const t = this.hit.distance / this.ray.range
          lerp3(prev.before, edge.before, t, this.start)
          this.clipped(this.start, this.hit.point, p.radius, p)
          return true
        }
        prev = edge
      }
    }
    // Compare time of impact, not ray lengths: a rolling digit travels
    // farther than the heel. A stationary or withdrawing pad cannot stamp.
    let first = Infinity
    let bearing = p
    const { hit, landing } = this
    for (const q of print) {
      if (q !== p) q.sample(pose, q.at)
      if (q.before.y <= q.at.y + 0.0001) continue
      let t = 1
      if (this.cast(q.before, q.at)) {
        if (!hit.distance && hit.kind === 'terrain') continue
        t = hit.distance / this.ray.range
      } else if (first <= 1 || !this.seat(q)) continue
      if (t >= first) continue
      first = t
      bearing = q
      landing.mass = hit.mass
      copy(hit.velocity, landing.velocity)
      landing.id = hit.id
      landing.part = hit.part
      landing.kind = hit.kind
      copy(hit.point, landing.point)
      copy(hit.normal, landing.normal)
    }
    if (first === Infinity) return false
    this.contact(bearing.before, bearing.at, bearing.radius, landing, p)
    return true
  }

  private seat(p: Point): boolean {
    const { x, y, z } = p.at
    const w = this.world
    const clearance = this.move === 'smash' && w.options.titan === 'nacre' ? HOOK_CLEARANCE : 0
    const top = Math.max(w.terrain.height(x, z), w.structures.bearingHeight(x, z, y + SEAT))
    if (top > y + SEAT || top < y - clearance - SEAT) return false
    set(this.start, x, y + SEAT, z)
    set(this.end, x, top - 0.01, z)
    return (
      this.cast(this.start, this.end) &&
      (this.hit.kind === 'terrain' || this.hit.kind === 'structure')
    )
  }

  private sweep(points: Point[]): void {
    this.found = false
    this.blocked = 0
    const { start, end, center } = this
    // Clip the cutting edge itself against cover before following its tips.
    // Test the swept strip between adjacent hinges as well as the tips: a
    // narrow column can pass completely between successive blade positions.
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i]
      if (!b.linked) continue
      if (this.blocked & (1 << (i - 1))) {
        this.blocked |= 1 << i
        continue
      }
      if (this.cast(a.at, b.at)) {
        const t = this.hit.distance / this.ray.range
        lerp3(a.before, b.before, t, start)
        const radius = a.radius + (b.radius - a.radius) * t
        if (this.clipped(start, this.hit.point, radius)) return
        // A spent wall still clips the rest of this chain until the pane
        // actually breaks. Other tines and the near side remain reachable.
        if (this.hit.kind === 'structure') this.blocked |= 1 << i
      }
    }
    for (let i = points.length - 1; i >= 0; --i) {
      if (this.blocked & (1 << i)) continue
      const p = points[i]
      if (this.cast(p.before, p.at, p.radius) && this.contact(p.before, p.at, p.radius)) return
      if (!i || !p.linked) continue
      const a = points[i - 1]
      const steps = Math.ceil(distance(a.at, p.at) / (a.radius + p.radius))
      for (let j = 1; j < steps; ++j) {
        const t = j / steps
        lerp3(a.before, p.before, t, start)
        lerp3(a.at, p.at, t, end)
        const radius = a.radius + (p.radius - a.radius) * t
        if (this.cast(start, end, radius) && this.contact(start, end, radius)) return
      }
    }
    // Rim contact with a wall parallel to the sweep won't cross the centre
    // trace. Sample the working face, not a bounding sphere around a building.
    const yaw = this.world.player.yaw
    const sign = this.move === 'tail' ? -1 : 1
    const dx = sign * Math.sin(yaw),
      dz = -sign * Math.cos(yaw)
    for (let i = points.length - 1; i >= 0; --i) {
      if (this.blocked & (1 << i)) continue
      const p = points[i],
        at = p.at
      set(end, at.x + dx * p.radius, at.y, at.z + dz * p.radius)
      if (this.cast(at, end) && this.clipped(p.before, at, p.radius)) return
      const lift = p.bone === B.Jaw && at.y > p.before.y
      set(end, at.x, at.y + (lift ? p.radius : -p.radius), at.z)
      if (this.cast(at, end) && this.clipped(p.before, at, p.radius)) return
      if (this.move !== 'tail') {
        const side = (at.x - p.before.x) * dz - (at.z - p.before.z) * dx > 0 ? p.radius : -p.radius
        set(end, at.x + dz * side, at.y, at.z - dx * side)
        if (this.cast(at, end) && this.clipped(p.before, at, p.radius)) return
      }
    }
    // Finite-width grazes on traffic and fast aircraft. Use the spatial
    // target query, never structure bounding spheres as occupied geometry.
    lerp3(points[0].at, points[points.length - 1].at, 0.5, center)
    let reach = 0
    for (const p of points)
      reach = Math.max(
        reach,
        p.radius + Math.sqrt(Math.max(distanceSq(center, p.at), distanceSq(center, p.before))),
      )
    this.world.nearby(center, reach + 2.5, this.visitor, 'targets')
  }

  private readonly visitor = (body: BodyView): void => {
    if (this.found || body.id === PLAYER_ID) return
    const points = this.tools[this.move]
    for (let i = points.length - 1; i >= 0; --i) {
      if (this.blocked & (1 << i)) continue
      const p = points[i]
      if (this.graze(p.before, p.at, p.radius, body)) return
      if (!i || !p.linked) continue
      // Sweep the same material point on the span in both poses. A long
      // forearm may clip a wing between its hinges, then clear it completely.
      const a = points[i - 1]
      madd(body.position, body.velocity, STEP, this.target)
      const t = segmentT(a.at, p.at, this.target)
      if (t <= 0 || t >= 1) continue
      lerp3(a.before, p.before, t, this.start)
      lerp3(a.at, p.at, t, this.end)
      if (this.graze(this.start, this.end, a.radius + (p.radius - a.radius) * t, body)) return
    }
  }

  private graze(a: V3, b: V3, radius: number, body: BodyView): boolean {
    // The pilot advances before traffic and aircraft. Freeze their translation
    // for the narrow phase, then return the hit to world space at its own time.
    const end = madd(b, body.velocity, -STEP, this.target)
    let t = segmentT(a, end, body.position)
    const q = lerp3(a, end, t, this.closest)
    const gap = distanceSq(q, body.position)
    if (gap > (body.radius + radius) ** 2) return false
    const aircraft = body.kind === 'jet' || body.kind === 'helicopter'
    const intercept = aircraft && this.cast(a, end)
    if (intercept && this.hit.id === body.id) {
      t = this.hit.distance / this.ray.range
    } else {
      if (intercept && this.hit.distance <= t * this.ray.range) return false
      // The enclosing sphere is never a hit. Probe the occupied surface
      // through real cover, including the thin outboard edge of a banked wing.
      if (gap < 1e-8) set(end, q.x + radius, q.y, q.z)
      else madd(q, sub(body.position, q, end), radius / Math.sqrt(gap), end)
      if (!this.cast(q, end) || this.hit.id !== body.id) {
        if (!aircraft) return false
        set(end, q.x, q.y + (body.position.y < q.y ? -radius : radius), q.z)
        if (!this.cast(q, end) || this.hit.id !== body.id) return false
      }
    }
    madd(this.hit.point, body.velocity, t * STEP, this.hit.point)
    return this.clipped(a, b, radius)
  }

  private contact(entry: V3, at: V3, edge: number, hit = this.hit, pin?: Point): boolean {
    const { move, patches, count } = this
    const c = patches[count]
    const smash = move === 'smash',
      stomp = move === 'stomp'
    const radius = stomp
      ? 18
      : smash
        ? edge > 5
          ? 7.3
          : 5.8
        : move === 'bite'
          ? 4.7
          : Math.max(2.7, edge)
    // A stationary patch, or another point on a moving target already hit,
    // cannot spend the swing again. Different bays of a tower are separate.
    // Pressure belongs at the closing tooth, not along a line from the
    // previous jaw centre through the air between the two rows.
    const span = smash || stomp || move === 'bite' ? 0 : distance(entry, hit.point)
    let reach = Math.min(span, 6)
    for (let i = 0; i < count; i++) {
      const prev = patches[i]
      if (
        prev.id === hit.id &&
        hit.id !== TERRAIN_ID &&
        (hit.kind !== 'structure' || prev.part === hit.part)
      )
        return false
      // On one continuous surface keep whole patches disjoint. Across a
      // gap between bodies, only exclude points reached by the last blow
      // and keep the new capsule clear of its centreline. Otherwise a
      // light canopy can take a hit and shield a wall metres behind it.
      const separate = prev.id !== hit.id && prev.id !== TERRAIN_ID && hit.id !== TERRAIN_ID
      const clearance = separate ? Math.max(prev.radius, radius) : prev.radius + radius
      const gap = Math.sqrt(segmentDistanceSq(prev.lead, prev.at, hit.point)) - clearance
      if (gap <= 0) return false
      reach = Math.min(reach, gap)
    }
    // A geometric overlap can be receding. Use the two poses of the same
    // material point, never the length of a rim probe or its extension.
    scale(sub(at, entry, c.axis), 1 / STEP, c.axis)
    sub(c.axis, hit.velocity, c.relative)
    c.closing = -dot(c.relative, hit.normal)
    if (c.closing <= 0) return false
    if (dot(c.axis, c.axis) < 1e-8) scale(hit.normal, -1, c.axis)
    else normalize(c.axis, c.axis)
    c.id = hit.id
    c.part = hit.part
    c.kind = hit.kind
    c.radius = radius
    c.move = move
    c.bone = pin?.bone ?? this.tools[move].at(-1)!.bone
    c.tick = this.world.tick
    c.event = 0
    copy(hit.point, c.at)
    copy(hit.normal, c.normal)
    // A short raking capsule ends AT the first contact. Don't carry a
    // chord across a whole street, past a wall, or between the two fists.
    if (reach < 0.05) copy(c.at, c.lead)
    else lerp3(c.at, entry, reach / span, c.lead)
    this.count++
    this.found = true
    this.deliver(c, hit.mass)
    return true
  }

  private deliver(c: Patch, targetMass: number): void {
    const { world: w, move, strike } = this
    const { effects: fx } = w
    const smash = move === 'smash',
      stomp = move === 'stomp',
      heavy = smash || stomp
    const at = c.at
    const level = waterLevel(w, at.x, at.z)
    const wet = level > at.y || (c.kind === 'water' && level > -Infinity)
    const ground = c.kind === 'terrain'
    const rake = move === 'left' || move === 'right'
    const bed = ground ? w.terrain.surface(at.x, at.z) : undefined
    const soft = bed === 'sand' || bed === 'earth'
    const coupling = bed
      ? BED[bed]
      : c.kind === 'water'
        ? 0.16
        : c.kind === 'debris' || c.kind === 'prop'
          ? 0.72
          : c.kind === 'structure'
            ? 1
            : 0.88

    // Resolve the relative velocity in the surface frame. Coulomb-limited
    // traction carries the object along a rake; free slip cannot punch a
    // hole with all the energy of a square blow.
    const { normal, closing } = c
    const tangent = madd(c.relative, normal, closing, this.push)
    const slip = length(tangent)
    const friction = move === 'bite' ? 0.76 : rake || soft ? 0.48 : 0.32
    const grip = Math.min(slip, closing * friction)
    if (slip) scale(tangent, grip / slip, tangent)
    normalize(madd(tangent, normal, -closing, this.push), this.push)

    const blow = BLOW[move]
    const limb = TUNING[w.options.titan].mass * blow.share
    const mass = limb / (1 + limb / targetMass)
    const work = 0.5 * mass * (closing * closing + grip * grip) // kJ
    const knee = 0.5 * TUNING.vesper.mass * blow.share * blow.knee * blow.knee
    // The rest is taken up in flexion and follow-through. Independent bays
    // can catch one blade, but cannot each collect its entire work budget.
    const load = (1.4 * coupling * this.reserve * work) / (work + knee)
    const strength = Math.sqrt(load)
    // A liquid surface isn't a solid target. A heel can also reach the bed
    // ticks after entry; WetFeet already pays for its actual submerged sweep.
    if (!w.hydraulics || (c.kind !== 'water' && !(heavy && wet))) {
      if (rake || move === 'tail') this.reserve -= load / (rake ? 3 : 6)
      strike.amount = blow.damage * strength
      // The local impulse is priced for at most one bay of moving material.
      // Scale J with sqrt(m * work) so a loose chip gets no wall-sized kick.
      strike.impulse = blow.impulse * Math.sqrt(load * Math.min(1, mass / BAY_MASS))
      c.impulse = strike.impulse
      strike.falloff = stomp ? 'linear' : 'flat'
      strike.radius = c.radius
      strike.groundCoupling = ground ? (stomp ? 0.76 : smash ? 0.36 : 0.1) : 0
      copy(c.lead, strike.from)
      strike.to = heavy ? undefined : c.at
      strike.direction = stomp && (ground || c.kind === 'structure') ? undefined : this.push
      c.event = w.damage.enqueue(strike)
    }

    const k = blow.fx * strength
    const surface = wet ? set(this.start, at.x, level, at.z) : at
    fx.shake(at, k)
    if (heavy) {
      // Both fists can hit independent decks. The first real bearing owns
      // the body sound; each patch still drives its own local fracture.
      if (this.count === 1) {
        if (stomp) fx.sound('step', at, 1.35 * strength, 0.78 * this.rate)
        fx.sound('smash', at, (stomp ? 0.72 : 1.35) * strength, (stomp ? 0.82 : 0.94) * this.rate)
      }
      fx.burst('shockwave', surface, (stomp ? 1.1 : 0.75) * strength, c.normal)
    }
    if (wet) {
      fx.burst('splash', surface, k, UP)
      if (heavy && this.count === 1) fx.sound('fountain', surface, 1.15 * strength, 0.9 * this.rate)
    } else if (ground || c.kind === 'structure' || c.kind === 'debris') {
      if (!soft) fx.burst('chips', at, k, c.normal)
      fx.burst('dust', at, (soft || bed === 'rubble' ? 1.12 : 0.72) * k, c.normal)
      if (!heavy) fx.sound('rubble', at, 0.8 * strength, rake ? 1.22 : 0.92)
      if (!ground && rake) fx.burst('sparks', at, 0.7 * strength, c.axis)
    } else {
      fx.burst('sparks', at, k, c.normal)
      fx.flash(at, 0xffce89, 8.5, 4 * strength, 0.09)
      fx.sound('crash', at, 0.84 * strength)
    }
  }
}
