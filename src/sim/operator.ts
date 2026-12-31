import { damageWeight, segmentDistanceSq } from '../core/damage'
import {
  axisAngle, clamp, copy, cross, dot, length, lengthSq, quat, rotate, saturate, scale, set,
  smoothstep, sub, v3,
} from '../core/math'
import type { V3 } from '../core/math'
import type { OperatorState, StreetMark } from '../core/reportage'
import { Action, GRAVITY, RayHit, STEP, TERRAIN_ID, waterLevel, wetSample } from '../core/world'
import type { DamageEvent, DamageReceiver, InputFrame, Surface } from '../core/world'
import type { Slice } from '../play/slice'
import type { Chunk } from './debris'

const SHOULDER = 0.28
const RISER = 0.32
const DROP = 0.46
const WADE = 0.82
const DRAFT = 1.23 // sole-to-water distance when the ground drops away
const HEAD = 0.13
const MASS = 0.075 // tonnes, including kit
const axes = [1, 0, -1, 0, 1]

// A one-way contact solver: nothing in the street receives a force, ID or
// damage event from a photographer. All lengths and speeds are in world units.
export class Operator implements OperatorState, DamageReceiver {
  readonly position: V3
  readonly velocity = v3()
  surface: Surface
  depth: number
  stride = 0
  exertion = 0
  crouch = 0
  shock = 0

  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: TERRAIN_ID }
  private readonly hit = new RayHit()
  private readonly torso = v3()
  private readonly push = v3()
  private readonly wet = wetSample()
  private readonly travel = v3()
  private grounded = true
  private pressure = 0
  private readonly start = v3()
  private readonly relative = v3()
  private readonly turn = quat()
  private readonly offset = v3()
  private readonly near = v3()
  private readonly normal = v3()
  private readonly impact = v3()
  private peak = 0

  constructor(private readonly w: Slice, start: StreetMark) {
    const p = this.position = copy(start.point)
    const bed = w.terrain.height(p.x, p.z)
    p.y = Math.max(bed, w.structures.bearingHeight(p.x, p.z, p.y + RISER))
    const floor = this.column(p.x, p.z)
    if (floor !== Infinity) p.y = floor
    this.surface = p.y > bed + 0.01
      ? this.hit.kind === 'debris' ? 'rubble' : 'concrete'
      : w.terrain.surface(p.x, p.z)
    this.depth = Math.max(0, waterLevel(w, p.x, p.z) - p.y)
  }

  get eyeHeight(): number {
    return 1.66 - this.crouch * (1.66 - 0.99)
  }

  applyDamage(e: DamageEvent): void {
    const p = this.position, j = this.push
    const brace = 1 - 0.63 * this.crouch
    const chest = set(this.torso, p.x, p.y + this.eyeHeight * 0.59, p.z)
    // Sample the signed swept impulse once. Apply the exposure *after* the
    // body's response limit so even a large pulse still rewards solid cover.
    const weight = damageWeight(e, chest, 0.42, j)
    const force = Math.abs(e.impulse)
    if (weight) {
      // A slab's radial skirt travels above the road, not through the
      // building. Its separate bearing strike can still shake the bed.
      let exposure = brace
      const skirt = e.kind === 'kinetic' && e.bearingId === -1
      if (skirt || e.kind === 'roar') {
        const { ray, hit } = this
        copy(chest, ray.origin)
        const distance = length(sub(e.from, chest, ray.direction))
        if (distance > 0.02) {
          ray.range = distance - 0.02
          scale(ray.direction, 1 / distance, ray.direction)
          if (this.w.raycast(ray, hit, 'architecture')) exposure *= skirt ? 0 : 0.18
        }
      }
      const kick = exposure * 6.6 / (9 + force)
      this.velocity.x += j.x * kick
      this.velocity.z += j.z * kick
      this.shock = Math.max(this.shock, exposure * weight * saturate(force / 16 + e.amount / 55))
    }
    // Impacts couple through the bed beyond the actual contact patch. This
    // is a shudder only, never a second impulse or a blast through a wall.
    if (e.kind !== 'kinetic' || !this.grounded || this.depth > WADE || e.groundCoupling === 0) return
    const work = (force + e.amount) * (e.groundCoupling ?? 1)
    if (work < 12) return
    const reach = Math.max(e.radius, e.endRadius) + Math.min(64, 2.7 * Math.sqrt(work))
    const d2 = segmentDistanceSq(e.from, e.to ?? e.from, p)
    if (d2 < reach * reach) {
      const rumble = 0.45 * brace * saturate(work / 110) * (1 - Math.sqrt(d2) / reach)
      this.shock = Math.max(this.shock, rumble)
    }
  }

  // A street gust is deposited over a patch wider than a doorway. Check
  // the incident side at the operator's actual chest height. Unlike a blast
  // (which already carries its frozen exposure), this tail can outlast a wall.
  private gust(brace: number): number {
    const { w, position: p, ray, hit, push } = this
    let load = w.draft.sample(p, push) * brace
    if (load > 0) {
      set(ray.origin, p.x, p.y + this.eyeHeight * 0.59, p.z)
      scale(push, -1, ray.direction)
      ray.range = 5
      if (w.raycast(ray, hit) && hit.kind !== 'water') {
        const opacity = hit.kind === 'prop' ? 0.5 : hit.kind === 'debris' ? saturate(hit.mass) : 0.94
        load *= 1 - opacity * (1 - smoothstep(1, ray.range, hit.distance))
      }
      // Only a rising edge jars the shoulder. Sustained flow still pushes.
      this.shock = Math.max(this.shock, (load - this.pressure) * 0.42)
    }
    this.pressure = load
    return load
  }

  // A released pane can cross an entire body between two fixed steps.
  // Sweep overlapping sections from shin to crown in the moving piece's
  // frame. The broad sphere is never a hit, including for a rolling tank.
  private readonly crossing = (a: Chunk): void => {
    if (a.sleeping || segmentDistanceSq(a.previous, a.position, this.torso) > (a.radius + 1.3) ** 2)
      return
    const { relative, start, position: p, offset, normal, near, turn } = this
    sub(a.position, a.previous, relative)
    // A late fracture can enter the index after integration. Its launch
    // spin describes the next step, not a path before the piece existed.
    if (!lengthSq(relative) && !a.support) return
    const angle = STEP * length(a.spin)
    const arc = a.radius * (a.lading === 'tank' ? STEP * length(cross(a.spin, a.axes[2], offset)) : angle)
    if (length(relative) + arc < 5 * STEP) return // slower contacts use the ordinary slide
    relative.x -= p.x - start.x
    relative.y -= p.y - start.y
    relative.z -= p.z - start.z
    const spacing = (this.eyeHeight + HEAD - 0.44) / 4
    for (let i = 0; i <= 4; i++) {
      const y = start.y + 0.22 + i * spacing
      const radius = i === 0 || i === 4 ? 0.22 : SHOULDER
      let t = 0
      for (let j = 0; j < 9; j++) {
        set(offset, start.x - a.previous.x - t * relative.x,
          y - a.previous.y - t * relative.y, start.z - a.previous.z - t * relative.z)
        if (angle) rotate(axisAngle(a.spin, angle * (1 - t), turn), offset, offset)
        a.nearest(offset, near)
        const span = length(sub(offset, near, normal))
        if (span < 1e-6) break
        scale(normal, 1 / span, normal)
        if (angle) {
          turn.w = -turn.w
          rotate(turn, normal, normal)
        }
        const incident = dot(relative, normal)
        const gap = span - radius
        if (gap > 0.001) {
          // Even a leading corner cannot close this separating plane
          // faster than translation plus its full rotational arc.
          const bound = incident + arc
          if (gap > bound * (1 - t)) break
          t += gap / bound
          continue
        }
        if (!t) break // an existing overlap is not a second blow
        if (angle) rotate(turn, near, near)
        const arm = cross(near, normal, offset)
        const closing = incident / STEP + dot(a.spin, arm)
        if (closing <= 3) break
        // A free edge can roll away. Reflect its point inertia in the
        // reporter's response only; never torque or arrest the projectile.
        const inverse = 1 / a.mass + dot(arm, a.angular(arm, this.push))
        const kick = (closing - 3) / (1 + MASS * inverse)
        if (kick <= this.peak) break
        // Keep the path back to the actual entering lip. A broad rotating
        // piece can overhang cover even when its centre clears the bay.
        const { ray } = this
        set(ray.origin, start.x + (p.x - start.x) * t, y + (p.y - start.y) * t,
          start.z + (p.z - start.z) * t)
        if (angle) rotate(axisAngle(a.spin, -angle * t, turn), near, near)
        set(ray.direction, a.previous.x + near.x - ray.origin.x, a.previous.y + near.y - ray.origin.y,
          a.previous.z + near.z - ray.origin.z)
        ray.range = length(ray.direction)
        scale(ray.direction, 1 / ray.range, ray.direction)
        if (this.w.raycast(ray, this.hit, 'architecture')) break
        this.peak = kick
        copy(normal, this.impact)
        break
      }
    }
  }

  // A downward chord sees both the head clearance and the actual load face.
  // Ignore the water interface: the bed and moving free surface are sampled
  // separately. Never stand on a passing foot, wagon or falling panel.
  private column(x: number, z: number): number {
    const { w, hit, ray } = this, y = this.position.y
    const height = this.eyeHeight + HEAD
    set(ray.origin, x, y + height, z)
    set(ray.direction, 0, -1, 0)
    ray.range = height + Math.max(DROP, -this.velocity.y * STEP + 0.03)
    const bed = w.terrain.height(x, z)
    if (!w.raycast(ray, hit)) return bed
    const top = hit.point.y
    if (top <= bed) return bed
    if (top <= y + RISER && hit.normal.y >= 0.76) {
      if (hit.kind === 'structure') {
        const deck = w.structures.bearingHeight(x, z, y + RISER)
        if (Math.abs(deck - top) < 0.01) return deck
      }
      if ((hit.kind === 'debris' || hit.kind === 'prop') && lengthSq(hit.velocity) < 0.25)
        return top
    }
    return top < y - 0.02 ? bed : Infinity
  }

  // Horizontal contact at a measured height. Resolve in the tangent plane
  // rather than dropping one input axis (especially visible at angled bays).
  private sweep(dx: number, dz: number, y: number, extra: number): void {
    const { ray, hit, position: p, velocity: v, travel: d } = this
    const distance = Math.sqrt(dx * dx + dz * dz)
    if (distance < 1e-7) return
    set(ray.origin, p.x, y, p.z)
    set(ray.direction, dx / distance, 0, dz / distance)
    ray.range = distance + extra
    if (!this.w.raycast(ray, hit) || !hit.distance) return
    const n = hit.normal
    const size = Math.sqrt(n.x * n.x + n.z * n.z)
    if (size < 0.001) return
    const nx = n.x / size, nz = n.z / size
    const overlap = SHOULDER - (p.x + d.x - hit.point.x) * nx - (p.z + d.z - hit.point.z) * nz
    if (overlap <= 0) return
    d.x += overlap * nx
    d.z += overlap * nz
    const approach = v.x * nx + v.z * nz
    const closing = hit.velocity.x * nx + hit.velocity.z * nz - approach
    const kick = Math.max(0, -approach, Math.min(5 - approach, closing))
    v.x += nx * kick
    v.z += nz * kick
    if (closing > 2.4) this.shock = Math.max(this.shock, saturate((closing - 2.4) / 8))
  }

  private slide(): void {
    const { position: p, travel: d, hit } = this
    // Continuous centre sweeps catch even a sheet thinner than one tick's
    // travel. Full-height perimeter chords also catch a side-on moving body
    // while the operator is stationary, including a low sill or overhead arm.
    if (d.x || d.z) {
      this.sweep(d.x, d.z, p.y + RISER + 0.01, SHOULDER)
      this.sweep(d.x, d.z, p.y + this.eyeHeight * 0.64, SHOULDER)
      this.sweep(d.x, d.z, p.y + this.eyeHeight, SHOULDER)
    }
    for (let i = 0; i < 4; i++) {
      const dx = d.x + axes[i] * SHOULDER, dz = d.z + axes[i + 1] * SHOULDER
      if (this.column(p.x + dx, p.z + dz) !== Infinity) continue
      this.sweep(dx, dz, hit.point.y - 0.002, 0)
    }
  }

  // A fast limb or a falling storey may have entered the centre itself
  // between solves. Find an open chord out of that solid, not an arbitrary
  // spawn point. Refine the first free ring to avoid popping across a lane.
  private unpin(): number {
    const { position: p, ray, hit, w, velocity: v } = this
    const trapped = hit.id, y = hit.point.y - 0.002
    const heading = Math.atan2(hit.velocity.z, hit.velocity.x)
    this.shock = Math.max(this.shock, 0.65)
    for (let r = SHOULDER; r <= 18; r *= 2) {
      for (let i = 0; i < 8; i++) {
        const a = heading + i * Math.PI / 4
        const nx = Math.cos(a), nz = Math.sin(a)
        let x = p.x + nx * r, z = p.z + nz * r
        if (this.column(x, z) === Infinity) continue
        set(ray.origin, p.x, y, p.z)
        set(ray.direction, nx, 0, nz)
        ray.range = r
        ray.ignore = trapped
        const blocked = w.raycast(ray, hit)
        ray.ignore = TERRAIN_ID
        if (blocked) continue
        let lo = 0, hi = r
        for (let k = 0; k < 6; k++) {
          const mid = (lo + hi) / 2
          if (this.column(p.x + nx * mid, p.z + nz * mid) === Infinity) lo = mid
          else hi = mid
        }
        const reach = Math.min(r, hi + SHOULDER)
        x = p.x + reach * nx
        z = p.z + reach * nz
        const floor = this.column(x, z)
        if (floor > p.y + RISER || floor < p.y - DROP || w.residents.blocksFootstep(p, x, floor, z))
          continue
        set(p, x, floor, z)
        set(v, nx * 1.4, 0, nz * 1.4)
        return floor
      }
    }
    return p.y
  }

  private footing(dx: number, dz: number, bed: number): number {
    const { position: p, w } = this
    const x = p.x + dx, z = p.z + dz
    const level = waterLevel(w, x, z)
    const floor = Math.max(this.column(x, z), level - DRAFT)
    const rise = floor - p.y
    if (rise > RISER || (this.grounded && rise < -DROP)) return Infinity
    // Test the grade per metre, not just rise per tick. Slabs and steps are
    // discrete bearings; don't test the seabed under a bridge as a slope.
    if (this.grounded && p.y === bed && floor === w.terrain.height(x, z) &&
        rise * rise > 0.72 * (dx * dx + dz * dz)) return Infinity
    const depth = level - floor
    if (depth > WADE && depth > this.depth + 0.0001) return Infinity
    if (w.residents.blocksFootstep(p, x, floor, z)) return Infinity
    return floor
  }

  step(input: Readonly<InputFrame>, yaw: number): void {
    const { w, position: p, velocity: v, wet, travel: d } = this
    this.shock *= 0.94
    const duck = input.held & Action.Stomp ? 1 : 0
    const previous = this.crouch
    this.crouch += clamp(duck - previous, -STEP * 3.5, STEP * 4.8)
    let floor = this.column(p.x, p.z)
    if (floor === Infinity) {
      // Keep the head below a lintel until we can actually stand clear.
      this.crouch = previous > this.crouch ? previous : 1
      floor = this.column(p.x, p.z)
      if (floor === Infinity) floor = this.unpin()
    }
    let rubble = this.hit.kind === 'debris'
    if (w.rubble.awake) copy(p, this.start)
    const flow = w.hydraulics?.sample(p.x, p.z, wet)
    const level = flow ? wet.level : waterLevel(w, p.x, p.z)
    // If a flood overtakes a planted foot, yield to buoyancy. A retreating
    // column must give the load back to the live bed, not the old street.
    const bottom = Math.max(floor, level - DRAFT)
    if (bottom < p.y - DROP || (!this.grounded && bottom < p.y)) {
      this.grounded = false
      v.y -= GRAVITY * STEP
      p.y = Math.max(bottom, p.y + v.y * STEP)
    } else p.y = bottom
    if (p.y === bottom) {
      if (v.y < -2) this.shock = Math.max(this.shock, saturate((-v.y - 2) / 7))
      v.y = 0
      this.grounded = true
    }
    this.depth = Math.max(0, level - p.y)
    this.crouch = Math.min(this.crouch, saturate((1.45 - this.depth) / 0.67))
    const brace = 1 - 0.63 * this.crouch
    const draft = this.gust(brace)
    const drag = saturate(this.depth / WADE)
    const drift = flow ? drag * 0.56 * brace : 0
    if (drift) this.shock = Math.max(this.shock, saturate(Math.abs(wet.rise) * drift * 0.3))
    const side = input.moveRight, forward = input.moveForward
    const run = (input.held & Action.Sprint) && forward >= 0 && !duck
    const pace = run ? 5.95 - 1.25 * this.exertion : forward < 0 ? 1.46 : 1.84
    const ground = this.surface === 'rubble' ? 0.66 : this.surface === 'sand' ? 0.82 : 1
    const speed = (pace + (0.89 - pace) * this.crouch) * (1 - 0.55 * drag) * ground *
      (1 - 0.46 * this.shock) / Math.max(1, Math.sqrt(side * side + forward * forward))
    const c = Math.cos(yaw), s = Math.sin(yaw)
    const intentX = side * c + forward * s, intentZ = side * s - forward * c
    const ax = intentX * speed + this.push.x * draft * 2.8 + wet.vx * drift - v.x
    const az = intentZ * speed + this.push.z * draft * 2.8 + wet.vz * drift - v.z
    const thrust = v.x * ax + v.z * az < 0 ? 14 : 10
    const gain = Math.min(1, STEP * thrust * ground * (this.grounded ? 1 : 0.1) /
      Math.max(0.001, Math.sqrt(ax * ax + az * az)))
    v.x += ax * gain
    v.z += az * gain
    const rate = 1 / Math.max(1, Math.sqrt(v.x * v.x + v.z * v.z) / 8)
    v.x *= rate
    v.z *= rate
    set(d, v.x * STEP, 0, v.z * STEP)
    this.slide()
    const bed = w.terrain.height(p.x, p.z)
    if (d.x || d.z) {
      let next = this.footing(d.x, d.z, bed)
      if (next === Infinity && d.x && d.z) {
        next = this.footing(d.x, 0, bed)
        if (next !== Infinity) d.z = v.z = 0
        else {
          next = this.footing(0, d.z, bed)
          d.x = v.x = 0
        }
      }
      if (next === Infinity) d.x = d.z = v.x = v.z = 0
      else {
        rubble = this.hit.kind === 'debris'
        p.x += d.x
        p.z += d.z
        if (this.grounded || next > p.y) p.y = next
        this.depth = Math.max(0, waterLevel(w, p.x, p.z) - p.y)
      }
    }
    if (this.grounded) {
      this.surface = p.y > w.terrain.height(p.x, p.z) + 0.01 && this.depth < DRAFT
        ? rubble ? 'rubble' : 'concrete'
        : w.terrain.surface(p.x, p.z)
    }
    if (w.rubble.awake) {
      this.peak = 0
      // One local index visit, including a full tick at 240 m/s plus
      // headroom. A cloud of co-moving chips cannot stack unlimited kicks.
      set(this.torso, p.x, p.y + this.eyeHeight * 0.5, p.z)
      w.rubble.nearby(this.torso, 5, this.crossing)
      if (this.peak > 0) {
        const n = this.impact
        const kick = brace * 5.8 * this.peak / (8 + this.peak)
        const gain = Math.max(0, kick - Math.max(0, v.x * n.x + v.z * n.z))
        v.x += n.x * gain
        v.z += n.z * gain
        this.shock = Math.max(this.shock, brace * saturate(this.peak / 12))
      }
    }
    // Count foot plants from achieved travel, not the stick. A blocked foot
    // or a body being driven backwards against the stick adds none.
    const travel = this.grounded && this.depth <= WADE && d.x * intentX + d.z * intentZ > 0 ?
      Math.min(speed * STEP, Math.sqrt(d.x * d.x + d.z * d.z)) : 0
    const paceNow = travel / STEP
    this.stride += Math.PI * travel / (0.44 + 0.19 * paceNow - 0.09 * this.crouch)
    const effort = saturate(0.026 * paceNow * paceNow + 0.18 * drag * paceNow)
    this.exertion += (effort - this.exertion) * STEP * (effort > this.exertion ? 0.92 : 0.48)
  }
}
