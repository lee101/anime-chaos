import { damageWeight, raySphere, recordHit, segmentDistanceSq } from '../core/damage'
import { Costume } from './costume'
import { GAIT } from './choreography'
import {
  add,
  angleDelta,
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  length,
  lerp3,
  madd,
  quat,
  rotate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import type { Rig } from '../core/rig'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { sampleSpout } from '../core/squall'
import { Action, isDuel, PLAYER_ID, RayHit, STEP, STOREY } from '../core/world'
import type {
  BodyView,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  Ray,
  RaySource,
  Titan,
  World,
} from '../core/world'
import { Articulation } from './articulation'
import { Caldera } from './caldera'
import { Channel } from './channel'
import { TUNING } from './combat'
import type { Animal, Move, Species, Weapon } from './combat'
import { Fall } from './fall'
import { indexScutes, ScuteWear } from './scute-wear'
import { WetFeet } from './footfall'
import { hull, VESPER_RIM } from './hulls'
import type { Volume } from './hulls'
import { Laser } from './laser'
import { Melee } from './melee'
import { Nacre } from './nacre'
import { Poise } from './poise'
import type { Pose } from './pose'
import { Respiration } from './respiration'
import { Vesper } from './vesper'

interface Bounds {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

const CHIN = v3(1.3, 50, -7.7)
const SPECIES: Record<Titan, Species> = { vesper: Vesper, caldera: Caldera, nacre: Nacre }
const PACE: Record<Move, number> = {
  left: 0.8,
  right: 0.8,
  bite: 0.65,
  smash: 0.35,
  tail: 0.55,
  stomp: 0.25,
  roar: 0.45,
}

// Ownership lasts through windup and recovery. Contact correction still runs,
// but only Melee spends the striking limb's energy, including its proximal link.
function driven(bone: B, move: Move | undefined, titan: Titan): boolean {
  if (!move) return false
  if (bone >= B.Tail0) return move === 'tail'
  if (bone >= B.RightThigh) return move === 'stomp' && titan !== 'caldera'
  if (bone >= B.LeftThigh) return false
  if (bone >= B.RightUpperArm)
    return move === 'smash' || move === 'right' || (move === 'stomp' && titan === 'caldera')
  if (bone >= B.LeftUpperArm) return move === 'smash' || move === 'left'
  return bone >= B.Neck && move === 'bite'
}

// One finite blow per independently moving chain. Projections against a
// neighbouring sample of the same patch don't rearm it; separation does.
// Separate arms, the trunk and the tail can all close in one simulation tick.
class Pressure {
  private readonly motors = new Map<Volume, { target: V3; velocity: V3 }>()
  private last: { point: V3; radius: number }[] = []
  private current: { point: V3; radius: number }[] = []
  private loaded = 0
  private touching = 0
  private bone = B.Pelvis
  private speed = 0
  private readonly massScale: number

  constructor(
    private readonly rig: Articulation,
    titan: Titan,
  ) {
    this.massScale = Math.sqrt(TUNING[titan].mass / TUNING.vesper.mass)
  }

  private readonly strike = {
    kind: 'kinetic' as const,
    source: PLAYER_ID,
    from: v3(),
    direction: v3(),
    radius: 0,
    amount: 0,
    impulse: 0,
    groundCoupling: 0,
  }

  // A planted arm has two histories: the motion requested by the muscles
  // and the motion allowed by the wall. Neither a solver correction nor
  // its subsequent unwind supplies new kinetic energy.
  track(v: Volume): void {
    if (v.pressure) this.motors.set(v, { target: copy(v.center), velocity: v3() })
  }

  capture(pose: Pose): void {
    for (const [v, { target, velocity }] of this.motors) {
      const { x, y, z } = target
      pose.surface(v.bone, v.rest, target)
      set(velocity, (target.x - x) / STEP, (target.y - y) / STEP, (target.z - z) / STEP)
    }
  }

  approach(v: Volume, motion: V3, normal: V3, rate = 1 / STEP): number {
    const closing = -dot(motion, normal) * rate
    const motor = this.motors.get(v)
    return motor ? Math.min(closing, -dot(motor.velocity, normal)) : closing
  }

  offer(v: Volume, speed: number, point: V3, normal: V3, weight: number, mass = Infinity): void {
    if (!weight) return
    const strike = this.strike
    let same = false
    for (let i = 0; i < this.loaded; i++) {
      const patch = this.last[i]
      if (distanceSq(patch.point, point) < (v.radius + patch.radius) ** 2) {
        same = true
        break
      }
    }
    if (!same && speed < 3) return
    // Remember all loaded patches, not only the winner. Two separated
    // contacts on the same chain must not take turns winning every tick.
    const patch = (this.current[this.touching++] ??= { point: v3(), radius: 0 })
    copy(point, patch.point)
    patch.radius = v.radius * 1.24
    if (same) return
    // Only a local patch couples before the surface gives way. A loose
    // panel cannot stop a whole shoulder, even at the same closing speed.
    const coupling = 7 * weight * this.massScale
    const reduced = 1 / (1 / coupling + 1 / mass)
    const impulse = Math.min(164, reduced * speed)
    const amount = Math.min(89, impulse * speed * 0.034)
    if (amount <= strike.amount) return
    copy(point, strike.from)
    scale(normal, -1, strike.direction)
    strike.amount = amount
    strike.radius = v.radius * 1.24
    strike.impulse = impulse
    this.bone = v.bone
    this.speed = Math.min(2.2, impulse * 0.014)
  }

  finish(w: World, driven: boolean): void {
    const strike = this.strike
    if (strike.amount) {
      if (!driven) {
        w.damage.enqueue(strike)
        this.rig.load(strike.from, strike.direction, -this.speed, this.bone, false)
      }
      strike.amount = 0
    }
    const spare = this.last
    this.last = this.current
    this.current = spare
    this.loaded = this.touching
    this.touching = 0
  }
}

class DeckProbe {
  protected readonly delta = v3()
  protected readonly point = v3()
  protected readonly normal = v3()
  protected other: Volume | undefined

  constructor(
    protected readonly rig: Articulation,
    protected readonly first: B,
    protected readonly knuckle = false,
  ) {}

  // Both a rival and a wall can support an articulated chain. Project
  // against the real posed surface, not a solid cylinder around the pelvis.
  protected depth(w: World, p: V3, r: number, reaction?: V3): number {
    this.other = undefined
    const wall = this.deckDepth(w, p, r)
    const opponent = this.rig.opponent
    if (wall || !opponent || w.run.phase !== 'playing' || distanceSq(p, opponent.chest) > 75 ** 2)
      return wall
    const grip = this.rig.grasp
    const held = grip && grip.claw === this.first + 2 && !('winding' in grip) ? grip : undefined
    let deepest = 0
    if (reaction) set(reaction, 0, 0, 0)
    for (const v of opponent.surface) {
      const center = held ? held.surfaceCenter(v) : v.center
      const reach = r + v.radius
      const d2 = distanceSq(p, center)
      if (d2 >= reach * reach || d2 < 1e-8) continue
      const d = Math.sqrt(d2)
      if (reaction) madd(reaction, sub(p, center, this.point), (reach - d) / d, reaction)
      if (reach - d <= deepest) continue
      deepest = reach - d
      this.other = v
      scale(sub(p, center, this.normal), 1 / d, this.normal)
    }
    if (this.other) {
      const center = held ? held.surfaceCenter(this.other) : this.other.center
      madd(center, this.normal, this.other.radius, this.point)
    }
    return deepest
  }

  // Test a vertical chord and its four rim points against occupied decks.
  // Look one storey up so a gap between adjoining floors isn't mistaken
  // for a roof. A real low lip lets the chain drape over it instead.
  private deckDepth(w: World, p: V3, r: number): number {
    const { x, y, z } = p
    const bottom = y - r
    const cap = y + STOREY
    const s = w.structures
    const left = s.supportHeight(x - r, z, cap)
    const right = s.supportHeight(x + r, z, cap)
    const front = s.supportHeight(x, z - r, cap)
    const back = s.supportHeight(x, z + r, cap)
    const center = s.supportHeight(x, z, cap)
    const top = Math.max(center, left, right, front, back)
    if (top <= bottom) return 0
    let nx = +(left > bottom) - +(right > bottom)
    let nz = +(front > bottom) - +(back > bottom)
    const hinged = this.first !== B.Tail0
    let outside = r
    // A hinge can start buried, with both rim probes in the same bay.
    // Find a free side before asking it to climb a stack of occupied floors.
    if (top > y && center > bottom && !nx && !nz) {
      for (let d = r + STOREY; d <= r + Math.max(2 * r, 2 * STOREY); d += STOREY) {
        if (s.supportHeight(x + d, z, cap) <= bottom) nx = 1
        else if (s.supportHeight(x - d, z, cap) <= bottom) nx = -1
        if (!nx || !hinged) {
          if (s.supportHeight(x, z + d, cap) <= bottom) nz = 1
          else if (s.supportHeight(x, z - d, cap) <= bottom) nz = -1
        }
        if (!nx && !nz) continue
        outside = d
        break
      }
    }
    // One-storey probes can land on their full pad. A multi-storey
    // pressure volume overhanging the roof must roll around its edge.
    const round = hinged && r > STOREY
    const sole = this.knuckle && top <= w.player.position.y + 0.75
    const landing = top <= y && (sole || center > bottom || (!round && bottom - this.delta.y >= top))
    if (landing || (!nx && !nz)) {
      set(this.normal, 0, 1, 0)
      const dx = center === top ? 0 : left === top ? -r : right === top ? r : 0
      const dz = center === top || dx ? 0 : front === top ? -r : r
      let floor = top
      if (hinged && top > y) {
        for (let ceiling = bottom + STOREY; ceiling < top; ceiling += STOREY) {
          const level = s.supportHeight(x + dx, z + dz, ceiling)
          if (level <= bottom) continue
          floor = level
          break
        }
      }
      set(this.point, x + dx, floor, z + dz)
      return floor - bottom
    }
    // On a corner take the most strongly closing side, then refine the
    // edge against actual support, including released and missing bays.
    if (nx && nz) {
      if (nx * this.delta.x < nz * this.delta.z) nz = 0
      else nx = 0
    }
    set(this.normal, nx, 0, nz)
    let inside = center > bottom ? 0 : -r
    let h = inside === 0 ? center : nx ? (nx > 0 ? left : right) : nz > 0 ? front : back
    // Keep the error below the arm's recovery travel even on a broad pad.
    for (let i = 0; i < (hinged ? 9 : 5); i++) {
      const d = (inside + outside) * 0.5
      const surface = s.supportHeight(x + nx * d, z + nz * d, cap)
      if (surface > bottom) {
        inside = d
        h = surface
      } else outside = d
    }
    set(this.point, x + nx * inside, h, z + nz * inside)
    // Overhanging a low parapet, a rounded elbow bears on the edge, not
    // on a full-radius cube. Resolve the radial normal continuously as it
    // slides off; switching from roof to wall can tear free a held load.
    if (round && inside < 0 && h < y) {
      const dy = y - h
      const d = Math.sqrt(inside * inside + dy * dy)
      if (d >= r) return 0
      set(this.normal, -nx * inside / d, dy / d, -nz * inside / d)
      return r - d
    }
    return outside + r
  }
}

class Collar extends DeckProbe {
  readonly wall = v3()
  readonly outward = v3()
  loaded: Volume | undefined
  private readonly lean = v3()
  private readonly turn = quat()
  private readonly lever = v3()
  private readonly axis = v3()
  private readonly at = v3()

  constructor(
    rig: Articulation,
    private readonly parts: Volume[],
  ) {
    super(rig, B.Neck)
  }

  // Braking alone cannot stop a turning head or a descending upper storey.
  // Yield at the collar, keeping the skull, jaw and emitter together. Carry
  // the solved angle through recovery instead of snapping to the gait.
  solve(w: World, pose: Pose, yaw: number, biting: boolean): number {
    const { lean, turn, lever, axis, at } = this
    const pivot = pose.pivots[B.Neck]
    let angle = length(lean)
    if (angle) {
      scale(lean, Math.max(0, angle - 1.2 * STEP) / angle, lean)
      angle = length(lean)
      axisAngle(lean, angle, turn)
    }
    this.loaded = undefined
    let allowance = 4 * STEP
    for (const v of this.parts) {
      pose.surface(v.bone, v.rest, at)
      sub(at, pivot, lever)
      if (angle) add(pivot, rotate(turn, lever, lever), at)
      sub(at, v.previous, this.delta)
      const depth = this.depth(w, at, v.radius, axis)
      if (depth <= 0) continue
      // The solved head may no longer touch the wall. Give the motor
      // the original contact, not a probe on the already retracted skin.
      if (this.other) {
        if (!biting)
          this.rig.touch(
            v.bone,
            this.other,
            this.point,
            this.normal,
            -dot(this.delta, this.normal) / STEP,
          )
        // A jaw wedged between ribs and shoulder can rock the whole neck
        // between opposite stops if only the deepest point steers it.
        // Bend along the net pressure, but price just the real brush above.
        const pressure = length(axis)
        if (!pressure) continue
        scale(axis, 1 / pressure, this.normal)
      } else if (!this.normal.y && v.pressure > (this.loaded?.pressure ?? 0)) {
        this.loaded = v
        copy(this.point, this.wall)
        copy(this.normal, this.outward)
      }
      const arm = length(cross(lever, this.normal, axis))
      if (arm < 0.5) continue
      const bend = Math.min(allowance, depth / arm)
      madd(lean, axis, bend / arm, lean)
      angle = length(lean)
      if (angle > 0.78) {
        scale(lean, 0.78 / angle, lean)
        angle = 0.78
      }
      axisAngle(lean, angle, turn)
      allowance -= bend
      if (allowance <= 0) break
    }
    if (!angle) return yaw
    pose.turn(B.Neck, B.Jaw, turn, w.player.mouth)
    return pose.headYaw
  }
}

class ChainSweep extends DeckProbe {
  private readonly sample = v3()
  private readonly hit = new RayHit()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  private readonly pressure: Pressure
  private readonly mobility: number
  private reserve = 0

  constructor(
    rig: Articulation,
    titan: Titan,
    readonly parts: Volume[],
    first: B,
  ) {
    super(rig, first, titan === 'caldera' && first !== B.Tail0)
    this.pressure = new Pressure(rig, titan)
    this.mobility = STEP * (TUNING.vesper.mass / TUNING[titan].mass) ** (1 / 6)
    if (first !== B.Tail0) {
      for (const v of parts) this.pressure.track(v)
    }
  }

  // Transport the previous contact before tracing the weapon. Otherwise
  // the same pressed arm can cross the gap to its free pose on every tick,
  // even while its visible wrist never leaves the wall.
  predict(pose: Pose, drive: number): void {
    if (this.first === B.Tail0) {
      pose.driveTail(this.mobility * (2.7 + 3.5 * drive))
    } else {
      this.pressure.capture(pose)
      pose.carryArm(
        this.first,
        this.mobility * (1.2 + 2.6 * drive),
        this.mobility * (3.8 + 3.9 * drive),
      )
    }
  }

  // The other pilot has now finished moving. Spend only unused compliance
  // on the loaded joint. Never let a correction become another attack.
  press(w: World, pad: Volume, goal: V3, axis: V3, load: number): boolean {
    const { pose } = this.rig
    const { sample, delta, first, parts } = this
    const claw = pad.bone
    const offset = sub(goal, pad.center, delta)
    const gap = length(offset) - pad.radius
    let allowance = this.reserve
    if (gap >= pad.radius || !allowance) return false
    const pull = load * (1 - smoothstep(0, pad.radius, gap))
    // Two partial shear corrections avoid levering a nearly axial pad
    // out sideways. Take up residual slack along the actual socket line.
    // One pad stroke and one angular allowance across all three swings.
    let stroke = pad.radius
    for (let i = 0; i < 3 && pull && allowance > 0 && stroke > 0; i++) {
      const at = i ? pose.surface(claw, pad.rest, sample) : pad.center
      if (i) sub(goal, at, offset)
      if (i < 2) madd(offset, axis, pad.radius, offset)
      const d = length(offset)
      const error = i < 2 ? 0.6 * d : d - pad.radius
      if (error <= 0.01) break
      const take = Math.min(error * pull, stroke, pad.radius * 0.36)
      allowance -= pose.bend(first, claw, claw, at, scale(offset, 1 / d, offset), take, allowance)
      stroke -= take
    }
    // Take compression even if a foot has lifted. Deck edges and the
    // neighbouring collar can also check the closing palm.
    for (let i = parts.length - 1; i >= 0 && allowance > 0; i--) {
      const v = parts[i]
      pose.surface(v.bone, v.rest, sample)
      sub(sample, v.center, delta)
      const depth = this.depth(w, sample, v.radius)
      if (depth > 0.01) allowance -= pose.bend(first, claw, v.bone, sample, this.normal, depth, allowance)
    }
    if (allowance === this.reserve) return false
    pose.retainArm(first)
    for (const v of parts) {
      pose.surface(v.bone, v.rest, v.center)
      madd(v.velocity, sub(v.center, v.previous, delta), 1 / STEP, v.velocity)
      copy(v.center, v.previous)
    }
    return true
  }

  // The last side projection can move the entire suffix. Seat the actual
  // skin on stable surfaces, without treating this constraint as a blow.
  private seat(w: World, pose: Pose, bone: B, bind: V3, allowance: number): number {
    const p = pose.point(bone, bind, this.sample)
    const floor = Math.max(
      w.terrain.height(p.x, p.z),
      w.structures.bearingHeight(p.x, p.z, p.y + STOREY),
    )
    if (floor < p.y) return 0
    return pose.bend(
      Math.max(this.first, bone - 6),
      B.Paddle,
      bone,
      p,
      set(this.normal, 0, 1, 0),
      floor - p.y + 0.25,
      allowance,
    )
  }

  solve(w: World, pose: Pose, driven: boolean, effort: number): void {
    const first = this.first,
      last = this.parts[this.parts.length - 1].bone
    const tail = first === B.Tail0
    const carry = !tail && w.run.phase !== 'defeat'
    if (!tail && !carry) this.pressure.capture(pose)
    for (const v of this.parts) pose.surface(v.bone, v.rest, v.center)
    // One angular allowance for the whole chain, including the hinge and
    // rim passes. A caught barb cannot vault through several storeys when
    // the next sample in the shaft finds a higher deck.
    const drive = driven ? effort : 0
    // The two tines can load different faces at once. A trailing fork
    // flexes at the intervening hinges; stiffening for the cut removes
    // that extra compliance. Keep the same cap across all solver passes.
    const fork = tail && w.options.titan === 'vesper'
    const reserve = fork ? 7.2 * (1 - drive) : 0
    // Keep part of the fork's allowance for its actual skin. A proximal
    // pressure sphere can otherwise consume the entire arc at a corner.
    const seating = this.mobility * reserve * 0.4
    let allowance = this.mobility * (tail ? 4.8 + 2.3 * drive + reserve : 2.7 + 3.5 * drive) - seating
    let bent = false
    for (const v of this.parts) {
      // All probes sweep the same predicted interval, before projection.
      const at = v.center
      const delta = sub(at, v.previous, this.delta)
      const travel = length(delta)
      const r = v.radius
      const weight = tail ? Math.min(1, r / 3) : v.pressure
      // Substep fast-moving tips in space, not just at render instants.
      const count = Math.max(1, Math.ceil(travel / (0.65 * r)))
      let correction = 0,
        endpoint = false
      for (let j = 1; j <= count; j++) {
        const p = j === count ? at : lerp3(v.previous, at, j / count, this.sample)
        const depth = this.depth(w, p, r)
        if (depth > 0) {
          // Caldera's front heels are also fists. The support solver owns
          // vertical loading on that deck, not a second impact from the hand.
          if (this.knuckle && this.normal.y && this.point.y <= w.player.position.y + 0.75) continue
          const approach = -dot(delta, this.normal)
          correction = depth + approach * (1 - j / count)
          // Between endpoints the only work available is the remaining
          // inward travel from the last clear sample. A rim grazing a bay
          // midway cannot donate its entire depth to a different endpoint.
          if (j < count)
            correction = Math.min(correction, approach * (1 - (j - 1) / count))
          if (correction > 0) {
            endpoint = j === count
            const closing = this.pressure.approach(v, delta, this.normal)
            if (this.other) {
              if (!driven) this.rig.touch(v.bone, this.other, this.point, this.normal, closing)
            } else this.pressure.offer(v, closing, this.point, this.normal, weight)
            break
          }
        }
      }
      // Centre sweeps also catch thin upright walls without a deck and
      // light moving objects. A brush can push traffic, never anchor to it.
      if (correction <= 0 && v.pressure && travel > 0.08) {
        const ray = this.ray,
          hit = this.hit
        copy(v.previous, ray.origin)
        scale(delta, 1 / travel, ray.direction)
        ray.range = travel + r
        if (w.raycast(ray, hit) && hit.kind !== 'water' && hit.kind !== 'terrain') {
          if (hit.kind === 'structure') {
            const approach = -dot(delta, hit.normal)
            const sole =
              this.knuckle && hit.normal.y > 0.7 && hit.point.y <= w.player.position.y + 0.75
            if (approach > 0 && !sole) {
              copy(hit.normal, this.normal)
              correction = r + approach * (1 - hit.distance / travel)
              if (correction > 0) {
                const closing = this.pressure.approach(v, delta, hit.normal)
                this.pressure.offer(v, closing, hit.point, hit.normal, weight)
              }
            }
          } else if (hit.kind !== 'player') {
            const closing =
              dot(hit.velocity, hit.normal) + this.pressure.approach(v, delta, hit.normal)
            this.pressure.offer(v, closing, hit.point, hit.normal, v.pressure, hit.mass)
          }
        }
      }
      if (bent && allowance > 0) {
        // Project at the actual hinge configuration. Endpoint contacts
        // need a fresh surface query; a crossed plane only needs its
        // remaining normal distance after the previous rotations.
        const current = pose.surface(v.bone, v.rest, this.sample)
        if (endpoint || correction <= 0) {
          sub(current, v.previous, this.delta)
          correction = this.depth(w, current, r)
          if (this.knuckle && this.normal.y && this.point.y <= w.player.position.y + 0.75)
            correction = 0
        } else correction += dot(sub(at, current, this.delta), this.normal)
        copy(current, at)
      }
      if (correction <= 0 && !this.knuckle) {
        correction = w.terrain.height(at.x, at.z) + r - at.y
        set(this.normal, 0, 1, 0)
      }
      if (correction > 0 && allowance > 0) {
        // A shifted pelvis can carry the shaft sideways across a roof
        // corner. Let the whole passive tail resist that translation,
        // instead of spending its angular budget in the distal links.
        const root = tail && !driven ? first : Math.max(first, v.bone - 6)
        allowance -= pose.bend(root, last, v.bone, at, this.normal, correction, allowance)
        bent = true
      }
    }
    this.pressure.finish(w, driven)
    // Bending one tine around a corner can push the other tine, or even
    // its hinge, back into the wall. Project the inner hull in reverse order
    // before saving the stance. These corrections do not count as strikes.
    if (bent || tail) {
      for (let pass = 0; pass < 3 && allowance > 0; pass++) {
        let buried = false
        // Tail volumes sit at link midpoints. A diagonally crossed roof
        // corner can slip between the two sets of rim probes at a hinge.
        // Lift the joint itself without registering another impact.
        if (tail) {
          for (let joint = last; joint > first && allowance > 0; joint--) {
            const hinge = pose.pivots[joint]
            const y = w.structures.supportHeight(hinge.x, hinge.z, hinge.y + STOREY)
            if (y < hinge.y) continue
            allowance -= pose.bend(
              Math.max(first, joint - 6),
              last,
              joint,
              copy(hinge, this.point),
              set(this.normal, 0, 1, 0),
              y - hinge.y + 0.25,
              allowance,
            )
            bent = buried = true
          }
          if (!bent) break
        }
        for (let i = this.parts.length - 1; i >= 0; i--) {
          const v = this.parts[i]
          const at = pose.surface(v.bone, v.rest, v.center)
          // A centre above an empty room may still put the rim of a tine
          // through its neighbour. Project the same five chords in reverse.
          sub(at, v.previous, this.delta)
          const depth = this.depth(w, at, tail ? v.radius * 0.6 : v.radius)
          if (
            depth <= 0.01 ||
            (this.knuckle && this.normal.y && this.point.y <= w.player.position.y + 0.75)
          )
            continue
          const root = Math.max(first, v.bone - 6)
          allowance -= pose.bend(root, last, v.bone, at, this.normal, depth, allowance)
          buried = true
          if (!allowance) break
        }
        if (!buried) break
      }
    }
    if (fork) {
      allowance += seating
      // Work outwards so a shaft lift precedes both tips. A banked tip can
      // reach the next storey even when the sphere centre's ceiling cannot.
      for (let pass = 0; pass < 3 && allowance > 0; pass++) {
        const initial = allowance
        let previous: B = first
        for (const v of this.parts) {
          if (!allowance) break
          if (v.bone !== previous) {
            previous = v.bone
            allowance -= this.seat(w, pose, v.bone, pose.rest[v.bone], allowance)
          }
          allowance -= this.seat(w, pose, v.bone, v.rest, allowance)
        }
        for (const bind of VESPER_RIM) {
          if (!allowance) break
          allowance -= this.seat(w, pose, B.Paddle, bind, allowance)
        }
        if (allowance === initial) break
        bent = true
      }
    }
    this.reserve = allowance
    if (carry) {
      if (bent && this.knuckle && !driven) pose.flight?.clearPalm(first)
      pose.retainArm(first)
    }
    // A downstream constraint also moved earlier pivots. Start next tick's
    // sweeps on the final skin, never on the uncorrected muscle targets.
    for (const v of this.parts) {
      if (bent) pose.surface(v.bone, v.rest, v.center)
      scale(sub(v.center, v.previous, v.velocity), 1 / STEP, v.velocity)
      copy(v.center, v.previous)
    }
  }
}

export class Pilot implements DamageReceiver, RaySource {
  readonly arsenal: Melee
  private readonly animal: Animal
  private readonly weapon: Weapon
  private stride = 0
  private costume = new Costume()
  private muzzleYaw = 0
  private intercepted = false
  private readonly respiration = new Respiration()
  private readonly gust = v3()
  private readonly feet?: WetFeet
  private readonly limbs: Volume[]
  private readonly collar: Collar
  private readonly left: ChainSweep
  private readonly right: ChainSweep
  private readonly tail: ChainSweep
  readonly volumes: readonly Volume[]
  private readonly low = v3()
  private readonly high = v3()
  private readonly jawLight = v3()
  readonly body: BodyView
  private readonly normal = v3()
  private readonly impulse = v3()
  private readonly contact = new RayHit()
  private readonly sweep = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  readonly rig: Articulation
  readonly poise?: Poise
  private readonly trunk: Pressure
  private readonly leftLeg: Pressure
  private readonly rightLeg: Pressure
  private readonly ram = {
    kind: 'kinetic' as const,
    source: PLAYER_ID,
    from: v3(),
    to: v3(),
    direction: v3(),
    amount: 0,
    impulse: 0,
    radius: 0,
    groundCoupling: 0,
  }
  private compression = 0
  private stopRate = 0
  private travelYaw = 0
  private walking = false
  private hurt = 0
  private wear?: ScuteWear
  private fall?: Fall
  private lastSide = 1
  private celebration = -1
  private calling = false
  private readonly call = { move: 'roar' as const, age: 0, duration: 1.65 }

  constructor(
    private readonly world: World,
    rig: Rig,
    private readonly bounds: Bounds,
    private readonly particles: ParticleQueue,
    id = PLAYER_ID,
  ) {
    const titan = world.options.titan
    this.animal = new SPECIES[titan](rig, world.player)
    indexScutes(rig)
    if (isDuel(world.options.mode)) this.poise = new Poise(world, this.animal)
    this.arsenal = new Melee(world)
    this.weapon = titan === 'vesper' ? new Laser(world) : new Channel(world, particles)
    const { body, left, right, tail } = hull(titan)
    this.limbs = body
    this.rig = new Articulation(titan, this.animal.pose, left, right, tail)
    this.trunk = new Pressure(this.rig, titan)
    this.leftLeg = new Pressure(this.rig, titan)
    this.rightLeg = new Pressure(this.rig, titan)
    this.collar = new Collar(
      this.rig,
      body.filter((v) => v.bone >= B.Neck && v.bone <= B.Jaw),
    )
    this.volumes = body.concat(left, right, tail)
    this.body = {
      id,
      kind: 'player',
      position: this.animal.pose.pivots[B.Pelvis],
      velocity: world.player.velocity,
      mass: TUNING[titan].mass,
      // Enclose even an outstretched knuckle beyond the long shoulder-to-hip
      // baseline. Only the posed volumes below count as occupied space.
      radius: titan === 'caldera' ? 93 : 72,
    }
    for (const v of this.volumes) {
      this.animal.pose.surface(v.bone, v.rest, v.center)
      copy(v.center, v.previous)
      if ((v.bone >= B.Neck && v.bone <= B.LeftUpperArm) || v.bone === B.RightUpperArm)
        this.trunk.track(v)
    }
    this.left = new ChainSweep(this.rig, titan, left, B.LeftUpperArm)
    this.right = new ChainSweep(this.rig, titan, right, B.RightUpperArm)
    this.tail = new ChainSweep(this.rig, titan, tail, B.Tail0)
    this.enclose()
    if (world.hydraulics) this.feet = new WetFeet(world, this.animal.pose)
  }

  pressGrip(pad: Volume, goal: V3, axis: V3, load: number): void {
    const chain = pad.bone === B.LeftClaw ? this.left : this.right
    if (chain.press(this.world, pad, goal, axis, load)) this.enclose()
  }

  // The enclosing sphere must accommodate the furthest pose of the tail.
  // The actual limbs usually occupy only a narrow strip of that sphere.
  private enclose(): void {
    const a = set(this.low, Infinity, Infinity, Infinity)
    const b = set(this.high, -Infinity, -Infinity, -Infinity)
    for (const v of this.volumes) {
      const p = v.center,
        r = v.radius
      a.x = Math.min(a.x, p.x - r)
      a.y = Math.min(a.y, p.y - r)
      a.z = Math.min(a.z, p.z - r)
      b.x = Math.max(b.x, p.x + r)
      b.y = Math.max(b.y, p.y + r)
      b.z = Math.max(b.z, p.z + r)
    }
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    if (distanceSq(center, this.body.position) <= (radius + this.body.radius) ** 2) visit(this.body)
  }

  trace(ray: Ray, nearest: RayHit): void {
    if (ray.ignore === this.body.id) return
    const { origin: p } = ray,
      reach = nearest.distance
    if (
      p.x + reach < this.low.x ||
      p.x - reach > this.high.x ||
      p.z + reach < this.low.z ||
      p.z - reach > this.high.z ||
      p.y + reach < this.low.y ||
      p.y - reach > this.high.y
    )
      return
    if (reach > 10 && raySphere(ray, this.body.position, this.body.radius) > reach) return
    let struck: Volume | undefined
    for (const v of this.volumes) {
      const d = raySphere(ray, v.center, v.radius, this.normal)
      if (d > nearest.distance || d === Infinity) continue
      if (d === nearest.distance && struck && v.bone >= struck.bone) continue
      recordHit(ray, nearest, d, this.body.id, 'player', v.bone, this.normal, this.body)
      if (nearest.id === this.body.id) struck = v
    }
    if (struck) {
      copy(struck.velocity, nearest.velocity)
      nearest.striking =
        driven(struck.bone, this.arsenal.driving, this.world.options.titan) &&
        distanceSq(struck.velocity, this.body.velocity) > 5 * 5
    }
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    this.receive(event, event.amount, Infinity)
  }

  // The same articulated target can have different armour from a building.
  // A confirmed ray contact is already on the surface, not a radius inside it.
  struckPart(event: DamageEvent): Volume | undefined {
    if (
      this.world.run.phase !== 'playing' ||
      event.source === this.body.id ||
      (event.instigator === this.body.id && !Number.isFinite(event.playerLimit)) ||
      !damageWeight(event, this.body.position, this.body.radius)
    )
      return
    let best: Volume | undefined,
      peak = 0
    for (const v of this.volumes) {
      const weight = damageWeight(event, v.center, v.radius)
      if (weight > peak) {
        best = v
        peak = weight
      }
    }
    return best
  }

  receive(
    event: DamageEvent,
    amount: number,
    limit: number,
    surface = false,
    best = this.struckPart(event),
  ): void {
    if (!best) return
    const p = this.world.player
    const peak =
      surface && !event.impulse
        ? 1
        : damageWeight(event, best.center, best.radius, event.impulse ? this.impulse : undefined)
    const loss = Math.min(event.playerLimit ?? Infinity, limit, (surface ? 1 : peak) * amount)
    if (event.impulse) {
      madd(p.velocity, this.impulse, 1 / this.body.mass, p.velocity)
      this.rig.load(best.center, this.impulse, 1 / this.body.mass, best.bone)
    }
    this.injure(
      surface ? (event.to ?? event.from) : best.center,
      loss,
      event.kind === 'thermal' || event.kind === 'beam',
    )
  }

  // A swept tooth or fist has a time-of-impact point. Do not test that
  // point against a second, later pose after the other fighter has advanced.
  injure(at: Readonly<V3>, loss: number, heat = false): void {
    if (loss <= 0) return
    const p = this.world.player
    p.hp = Math.max(0, p.hp - loss)
    this.wear ??= new ScuteWear(this.animal.pose, this.volumes, this.world.options.titan)
    this.wear.mark(at, loss, this.world.time, heat)
    this.hurt = Math.min(1, this.hurt + loss / 85)
    const side =
      (at.x - this.body.position.x) * Math.cos(p.yaw) +
      (at.z - this.body.position.z) * Math.sin(p.yaw)
    this.lastSide = Math.sign(side || 1)
    this.animal.hit(this.lastSide, loss / 52)
    if (loss >= 16 && p.hp > 0)
      this.world.effects.sound(
        'hurt',
        p.mouth,
        Math.min(1.1, loss / 46),
        this.world.options.titan === 'caldera'
          ? 0.74
          : this.world.options.titan === 'nacre'
            ? 1.07
            : 0.9,
      )
    this.world.effects.shake(at, Math.min(2.5, loss / 31))
  }

  // Probe the leading chord of each load-bearing part, not the full shape of
  // a building. A lip behind the shoulder must not prevent backing out. Keep
  // the tangential velocity on a glancing blow and charge the contact only
  // with momentum actually removed from the motor.
  private resist(speed: number): void {
    const w = this.world,
      v = w.player.velocity,
      s = w.structures
    const ram = this.ram
    let closing = 0,
      nx = 0,
      nz = 0,
      strength = 0
    let px = 0,
      pz = 0,
      bottom = 0,
      top = 0,
      radius = 0
    const { loaded, wall, outward } = this.collar
    let stopBone = loaded?.bone ?? B.Chest
    if (loaded && this.arsenal.active?.move !== 'bite') {
      const approach = -dot(outward, v)
      const h = s.supportHeight(wall.x, wall.z, wall.y + STOREY / 2)
      if (approach > 0 && h >= wall.y - STOREY / 2) {
        closing = approach
        strength = approach * loaded.pressure
        nx = -outward.x
        nz = -outward.z
        px = wall.x
        pz = wall.z
        top = h
        bottom = h - Math.min(loaded.radius, STOREY)
        radius = Math.min(7.5, loaded.radius * 1.12)
      }
    }
    for (const part of this.limbs) {
      if (!part.braced || driven(part.bone, this.arsenal.active?.move, w.options.titan)) continue
      const p = part.center,
        r = 0.84 * part.radius
      const x = p.x + v.x * STEP,
        z = p.z + v.z * STEP
      const low = p.y - 0.54 * part.radius,
        cap = p.y + 0.54 * part.radius
      const fx = x + (r * v.x) / speed,
        fz = z + (r * v.z) / speed
      const h = s.supportHeight(fx, fz, cap)
      if (h < low) continue
      const ax = +(s.supportHeight(x + r, z, cap) >= low) - +(s.supportHeight(x - r, z, cap) >= low)
      const az = +(s.supportHeight(x, z + r, cap) >= low) - +(s.supportHeight(x, z - r, cap) >= low)
      const norm = Math.hypot(ax, az)
      // At a corner only the diagonal sample can be occupied. If the centre
      // is occupied too, the probe is surrounded and cannot tell us to close.
      if (!norm && s.supportHeight(x, z, cap) >= low) continue
      const dx = norm ? ax / norm : v.x / speed,
        dz = norm ? az / norm : v.z / speed
      const approach = dx * v.x + dz * v.z
      if (approach * part.pressure <= strength) continue
      closing = approach
      strength = approach * part.pressure
      stopBone = part.bone
      nx = dx
      nz = dz
      px = fx
      pz = fz
      top = h
      bottom = low
      radius = Math.min(7.5, part.radius * 1.12)
    }
    if (!closing) {
      this.compression = 0
      return
    }
    v.x -= closing * nx
    v.z -= closing * nz
    // Accumulate resisted thrust at this patch, not free damage on a timer.
    // Unload on separation, a new face or a change of pushing direction.
    if (
      (px - ram.to.x) ** 2 + (pz - ram.to.z) ** 2 > radius ** 2 ||
      Math.abs(top - ram.to.y) > radius ||
      nx * ram.direction.x + nz * ram.direction.z < 0.7
    )
      this.compression = 0
    set(ram.from, px, bottom, pz)
    set(ram.to, px, top, pz)
    set(ram.direction, nx, -0.18, nz)
    this.compression += strength
    if (this.compression < 2.4) return
    const load = this.compression * Math.sqrt(this.body.mass / TUNING.vesper.mass)
    this.compression = 0
    ram.radius = radius
    ram.amount = Math.min(172, 47 + load * 5.2)
    ram.impulse = 17 * load
    if (closing > 2) {
      this.rig.load(ram.to, ram.direction, -closing, stopBone)
      const slam = this.poise?.wall(ram.to, nx, nz, closing)
      if (slam) {
        this.animal.pose.flight!.contact(ram.to)
        this.injure(ram.to, slam)
        ram.amount += 1.6 * slam
        ram.impulse += 1.2 * slam
      }
      w.effects.shake(ram.to, closing * 0.075)
    }
  }

  private move(rivalLock: boolean): void {
    const { player: p, input, aim } = this.world
    const v = p.velocity,
      at = p.position
    const oldSpeed = Math.hypot(v.x, v.z)
    const grip = this.rig.grasp
    const right = grip ? 0 : input.moveRight,
      ahead = grip ? 0 : input.moveForward
    const locked = p.power === 'charging' || p.power === 'channeling'
    // Establish the movement axes on stick deflection/key press. Looking
    // behind while running must not turn a stride into a U-turn. A power
    // hold changes to sight-relative strafing; release keeps that course.
    if (!this.walking || locked) this.travelYaw = aim.yaw
    this.walking = !!(right || ahead)
    const c = Math.cos(this.travelYaw),
      s = Math.sin(this.travelYaw)
    const titan = this.world.options.titan,
      tune = TUNING[titan]
    let stroke = this.arsenal.active
    if (this.world.run.phase === 'victory') {
      if (this.celebration < 0) this.celebration = this.world.tick
      // Let the first deck blast read, then play the whole gesture including
      // the release. The call never enters the arsenal or delivers a hit.
      const elapsed = (this.world.tick - this.celebration) * STEP - 0.55
      if (elapsed >= 0) {
        this.call.age = Math.min(this.call.duration, elapsed)
        if (this.call.age < this.call.duration) stroke = this.call
      }
    } else if (this.celebration >= 0) {
      // Skipping the aftermath must not start a new call during free roam.
      if (
        this.call.age > 0 &&
        !stroke &&
        p.power === 'idle' &&
        this.call.age < this.call.duration
      ) {
        this.call.age = Math.max(1.19, this.call.age + STEP)
        stroke = this.call
      } else this.celebration = -1
    }
    const pace = stroke ? PACE[stroke.move] : 1
    const speed =
      ((input.held & Action.Sprint ? tune.sprint : tune.cruise) * pace) /
      Math.max(1, Math.hypot(right, ahead))
    const desiredX = (c * right + s * ahead) * speed
    const desiredZ = (s * right - c * ahead) * speed
    const dx = desiredX - v.x
    const dz = desiredZ - v.z
    // Keep the deceleration calculated at release, not a fraction of the
    // diminishing velocity. A sprint has more ground to cover in the same stop.
    if (ahead || right || !oldSpeed) this.stopRate = 0
    else if (!this.stopRate) this.stopRate = Math.max(tune.cruise, oldSpeed) / 1.5
    const grounded = this.animal.grounded && !p.launched
    if (grounded) {
      const braking = dx * v.x + dz * v.z < 0
      const rate =
        this.stopRate || (braking ? Math.max(tune.cruise, oldSpeed) / 1.5 : tune.cruise / 2)
      const change = Math.hypot(dx, dz)
      // Drive comes through the hips. Braking can use the full planted
      // foot; a new push across or behind it needs the next replant.
      let leverage = 1
      if (!braking && this.walking && !locked && speed > 0) {
        const along = desiredX * Math.sin(p.yaw) - desiredZ * Math.cos(p.yaw)
        leverage = 0.36 + 0.64 * smoothstep(-0.74, 0.58, along / speed)
      }
      const effort = rate * STEP * leverage * (this.poise?.staggered ? 0.22 : 1)
      const fraction = change <= effort ? 1 : effort / change
      v.x += dx * fraction
      v.z += dz * fraction
    }
    const spout = this.world.spout
    if (spout) {
      // In tonnes, a 900 m² silhouette sees about 2.7 MN at 70 m/s.
      // Modest next to the animal's weight: tilt the exposed trunk, never
      // launch a kaiju along with the signs, glass and cars around it.
      const chest = this.rig.pose.pivots[B.Chest]
      const wind = this.gust
      if (sampleSpout(spout, chest, wind)) {
        sub(wind, v, wind)
        const area = titan === 'caldera' ? 1290 : titan === 'vesper' ? 880 : 710
        const drag = (0.00061 * area * length(wind) * STEP) / tune.mass
        this.rig.load(chest, wind, drag, B.Chest, false)
        if (!grounded) madd(v, wind, drag, v)
      }
    }
    const moving = Math.hypot(v.x, v.z)
    if (moving > 0.01) this.resist(moving)
    else this.compression = 0
    this.poise?.trim()
    const b = this.bounds
    const x = at.x + v.x * STEP,
      z = at.z + v.z * STEP
    at.x = clamp(x, b.minX, b.maxX)
    at.z = clamp(z, b.minZ, b.maxZ)
    if (at.x !== x) v.x = 0
    if (at.z !== z) v.z = 0
    // A camera lock alone used to strand a stationary fighter facing
    // out to sea. Replant towards the rival after a retreat, never during
    // a committed rear sweep, a stagger or manual movement.
    const faceRival = rivalLock && stroke?.move !== 'tail' && !this.poise?.staggered
    const foe =
      (this.poise?.guard || faceRival || grip) && !this.walking
        ? this.rig.opponent?.world.player.position
        : undefined
    const aimed = locked || (grip && !this.rig.opponent)
    const face = aimed
      ? aim.yaw
      : this.walking
        ? this.travelYaw + Math.atan2(right, ahead)
        : foe
          ? Math.atan2(foe.x - at.x, at.z - foe.z) + (grip ? grip.steer * 0.48 : 0)
          : p.yaw
    const limit =
      (titan === 'caldera' ? 0.97 : titan === 'nacre' ? 1.7 : 1.55) *
      (aimed ? 1.22 : 0.6 + 0.4 * pace)
    let turn = this.rig.bearing(p, face, this.arsenal)
    // The sight and gaze are free to lead, but don't let the pelvis turn
    // completely around over a fast, still-loaded outside foot. Open the
    // cone as the residual motion dies. Preserve deliberate power strafes.
    if (moving > 1 && (!locked || !this.walking) && (locked || this.walking || foe)) {
      const course = Math.atan2(v.x, -v.z)
      const load = smoothstep(1, 0.63 * tune.cruise, moving)
      const arc = Math.PI - load * (Math.PI - 0.95)
      const lead = angleDelta(course, turn)
      if (Math.abs(lead) > arc) turn = course + Math.sign(lead) * arc
    }
    const yawRate = this.rig.steer(angleDelta(p.yaw, turn), limit, grounded)
    p.yaw += yawRate * STEP
    const ground = at.y
    const landing = p.launched ? -v.y : 0
    const flight = this.animal.pose.flight
    if (flight) flight.tailFree = stroke?.move !== 'tail'
    this.rig.brace(this.world, this.animal, this.arsenal, yawRate, oldSpeed)
    if (this.body.id === PLAYER_ID) {
      const speed = Math.hypot(v.x, v.z)
      this.calling = stroke === this.call
      this.stride += STEP * speed * GAIT
      this.costume.advance(speed, oldSpeed, yawRate, this.stride, landing, stroke, !!grip, p.charge)
    }
    this.animal.step(this.world, yawRate, oldSpeed, this.stopRate, stroke)
    this.animal.pose.settleFeet(this.animal.supports, stroke?.move === 'stomp')
    if (landing > 0 && !p.launched && this.poise) {
      const loss = this.poise.land(landing)
      if (loss) this.injure(this.animal.pose.pivots[B.Pelvis], loss)
    }
    this.respiration.step(this.world, this.animal, oldSpeed, at.y - ground, yawRate, stroke)
    if (this.world.run.phase === 'victory' && this.world.tick - this.celebration === 57)
      this.world.effects.sound(titan, p.mouth, 1.24)
  }

  private sweepLimbs(move: Move | undefined): void {
    const w = this.world,
      ray = this.sweep,
      hit = this.contact
    const ram = this.ram
    for (const v of this.limbs) {
      this.animal.pose.surface(v.bone, v.rest, v.center)
      sub(v.center, v.previous, ray.direction)
      scale(ray.direction, 1 / STEP, v.velocity)
      const travel = length(ray.direction)
      copy(v.previous, ray.origin)
      copy(v.center, v.previous)
      if (!v.pressure || travel < 0.05) continue
      const b = v.bone
      if (driven(b, move, w.options.titan)) continue
      const foot = b === B.LeftFoot || b === B.LeftToes || b === B.RightFoot || b === B.RightToes
      const pressure =
        b < B.LeftThigh ? this.trunk : b < B.RightThigh ? this.leftLeg : this.rightLeg
      scale(ray.direction, 1 / travel, ray.direction)
      ray.range = travel + v.radius
      let closing: number,
        wall = true
      if (w.raycast(ray, hit) && hit.kind !== 'terrain' && hit.kind !== 'water') {
        if (hit.kind === 'player') continue
        wall = hit.kind === 'structure'
        // Sole impact belongs to the gait. Lateral kicks against walls and
        // vehicles remain live even during the supporting half of a step.
        if (foot && hit.kind === 'structure' && hit.normal.y > 0.7) continue
        closing = dot(hit.velocity, hit.normal) + pressure.approach(v, v.velocity, hit.normal, 1)
      } else {
        // A horizontal ray can pass between floors even as the leading
        // hemisphere meets a slab. Intersect its vertical chord as well.
        if (v.radius < 2.4 || (foot && ray.direction.y < -0.3)) continue
        const reach = v.radius * 0.72
        const x = v.center.x + ray.direction.x * reach
        const z = v.center.z + ray.direction.z * reach
        const half = Math.sqrt(v.radius ** 2 - reach ** 2 * (1 - ray.direction.y ** 2))
        const y = w.structures.supportHeight(x, z, v.center.y + half)
        if (y < v.center.y - half) continue
        if (foot && y <= w.player.position.y + 0.75) continue
        set(hit.point, x, y, z)
        scale(ray.direction, -1, hit.normal)
        closing = pressure.approach(v, v.velocity, hit.normal, 1)
      }
      if (wall) {
        // Translation against armour is paid for by the motor. Only the
        // additional motion from turning, falling or a gait can hit passively.
        if (v.braced || v === this.collar.loaded)
          closing += w.player.velocity.x * hit.normal.x + w.player.velocity.z * hit.normal.z
        if (ram.amount && segmentDistanceSq(ram.from, ram.to, hit.point) <= ram.radius ** 2)
          continue
      }
      pressure.offer(v, closing, hit.point, hit.normal, v.pressure, wall ? Infinity : hit.mass)
    }
    if (ram.amount) w.damage.enqueue(ram)
    ram.amount = 0
    this.trunk.finish(w, false)
    this.leftLeg.finish(w, false)
    this.rightLeg.finish(w, false)
  }

  step(rivalLock = false, paired = false): void {
    this.hurt *= 0.94
    const { arsenal, weapon, animal, world } = this
    const phase = world.run.phase
    const poise = this.poise
    arsenal.prepare(world.player.launched ? Infinity : phase === 'playing' ? poise?.until : 0)
    weapon.prepare(
      arsenal.active !== null || poise?.staggered || world.player.launched ||
        phase === 'victory' || phase === 'defeat',
    )
    const impact = this.rig.impact
    if (
      impact.speed &&
      poise &&
      poise.breakTick === world.tick - 1 &&
      !world.player.launched &&
      animal.grounded &&
      !animal.pose.flight
    ) {
      // Direction and leverage come from the exchange, never from HP.
      // Use the existing stagger window, not another control lock.
      poise.flight.land(impact.at, Math.min(1.25, impact.speed / 10), impact.velocity)
    }
    impact.speed = 0
    poise?.step(!arsenal.active && !(world.input.held & Action.Power),
      Math.max(this.rig.grasp?.load ?? 0, arsenal.counter?.brace ?? 0, this.rig.compression(world.tick)))
    if (phase === 'defeat') {
      world.player.breathHeld = true
      world.player.breath = 0
      this.fall ??= new Fall(world, animal.pose, this.lastSide)
      this.fall.step(world, animal.pose)
      if (this.body.id === PLAYER_ID) {
        const seconds = this.fall.elapsed
        const impact = Math.abs(seconds - 1.13) < STEP ? 8 : 0
        this.costume.advance(0,0,0,this.stride,impact)
      }
    } else {
      animal.pose.saveChains()
      // A low reach compresses the real stance before leg IK. Leave any
      // persistent yielding to Poise, including during an interrupted lift.
      const knee = animal.pose.kneeYield
      if (arsenal.rake && !world.player.launched)
        animal.pose.kneeYield = Math.max(knee, arsenal.rake.crouch(world.tick, animal.grounded))
      this.move(rivalLock)
      animal.pose.kneeYield = knee
    }
    const move = arsenal.active?.move
    const head =
      phase === 'defeat' ? animal.headYaw : this.rig.solve(world, animal, arsenal, poise?.guard)
    const titan = world.options.titan
    const tail = driven(B.Tail0, move, titan)
    const left = driven(B.LeftUpperArm, move, titan)
    const right = driven(B.RightUpperArm, move, titan)
    const effort = smoothstep(0, 0.12, arsenal.active?.age ?? 0)
    if (phase !== 'defeat') {
      this.tail.predict(animal.pose, tail ? effort : 0)
      this.left.predict(animal.pose, left ? effort : 0)
      this.right.predict(animal.pose, right ? effort : 0)
    }
    // Price the sweep from last tick's final pose to the integrated pose,
    // before the contact solver removes the incoming normal velocity.
    arsenal.resolve(animal.pose)
    if (arsenal.reaching && !arsenal.rake) arsenal.clinch?.resistReach()
    const hit = arsenal.impact
    if (hit) this.rig.load(hit.at, hit.normal, Math.min(3.2, hit.closing * 0.048), hit.bone, false)
    this.trunk.capture(animal.pose)
    const yaw =
      phase === 'defeat' ? head : this.collar.solve(world, animal.pose, head, move === 'bite')
    this.tail.solve(world, animal.pose, tail, effort)
    this.left.solve(world, animal.pose, left, effort)
    this.right.solve(world, animal.pose, right, effort)
    this.sweepLimbs(move)
    this.particles.wake(world.tick, this.volumes)
    this.enclose()
    this.muzzleYaw = yaw
    if (!paired) this.emit()
  }

  get beamAxis(): Readonly<V3> {
    return this.weapon.bearing(this.muzzleYaw)
  }

  emit(compression = 0): void {
    this.intercepted = compression > 0
    this.weapon.resolve(this.animal.pose, this.muzzleYaw, compression)
    this.feet?.immerse()
  }

  draw(frame: DrawFrame): void {
    if (this.body.id === PLAYER_ID) {
      frame.skin = this.animal.pose.skin
      const { position, yaw, velocity } = this.world.player
      const stroke = this.calling ? this.call : this.arsenal.active
      const speed = Math.hypot(velocity.x, velocity.z)
      const c = Math.cos(yaw)
      const s = Math.sin(yaw)
      frame.skin.hero = {
        costume: this.costume.sample(),
        focus: frame.skin.charge > 0 ? copy(this.world.player.mouth) : undefined,
        travel: speed > .01 ? {
          lateral: -(velocity.x*c + velocity.z*s)/speed,
          forward: (velocity.x*s - velocity.z*c)/speed,
        } : undefined,
        ...position, yaw, stride: this.stride, speed,
        move: stroke?.move, progress: stroke ? stroke.age / stroke.duration : 0,
        grip: !!this.rig.grasp, fallen: this.world.run.phase === 'defeat',
        fallAge: this.fall?.elapsed,
      }
      frame.damage = Math.max(frame.damage, this.hurt)
    } else frame.rival = this.animal.pose.skin
    if (!this.intercepted) this.weapon.draw(frame, this.animal.pose)
    const opening = this.world.player.charge - 0.68
    if (opening > 0 && this.world.options.titan === 'vesper') {
      const jaw = this.animal.pose.point(B.Jaw, CHIN, this.jawLight)
      frame.lights.add(jaw.x, jaw.y, jaw.z, 5, 0xff5318, opening * 18)
    }
  }
}
