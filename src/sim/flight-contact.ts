import {
  axisAngle, copy, cross, distanceSq, dot, length, madd, quat, rotate, scale, sub, v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { STEP } from '../core/world'
import type { Counter } from './counter'
import type { Chunk } from './debris'
import type { Volume } from './hulls'
import type { Pilot } from './pilot'

// A turning floor cannot be swept with a ray along its short centre chord.
// The lip can be metres ahead of that chord, and a moving chest can cover
// its origin in a single step. Only hand-launched pieces need this pass.
export class FlightContact {
  private readonly actors: Pilot[] = []
  private readonly turn = quat()
  private readonly release = v3()
  private readonly separation = v3()
  private readonly offset = v3()
  private readonly near = v3()
  private readonly delta = v3()
  private readonly normal = v3()
  private readonly arm = v3()
  private readonly moment = v3()
  private readonly angular = v3()
  private readonly twist = v3()
  private readonly tangent = v3()
  private readonly relative = v3()
  readonly at = v3()
  readonly outward = v3()
  time = 0
  speed = 0
  target = 0
  mass = 0
  impulse = 0
  work = 0

  add(pilot: Pilot): void {
    this.actors.push(pilot)
  }

  sweep(a: Chunk, ignore: number, until: number, counter?: Counter): boolean {
    this.time = until
    this.speed = 0
    const spin = length(a.spin)
    // Rolling about the barrel axis moves paint but not the separating
    // plane. Charging that spin to the bound can exhaust the advancement
    // iterations before a real, slow closing contact.
    const angular = a.lading === 'tank'
      ? length(cross(a.spin, a.axes[2], this.moment)) : spin
    for (const pilot of this.actors) {
      const { body, volumes } = pilot
      if (body.id === ignore) continue
      const departing = a.carrier === body.id ? a.parting : 0
      if (distanceSq(body.position, a.position) > (body.radius + a.radius + 5) ** 2) {
        if (departing) a.parting = 0
        continue
      }
      let clear = true
      const axis = this.release
      if (departing) scale(a.launch!, 1 / length(a.launch!), axis)
      const back = departing ? dot(a.position, axis) - a.reach(axis) : 0
      const releasing = a.carrier === body.id && counter?.withdrawing(a) ? counter.claw : 0
      for (let i = 0; i < volumes.length; i++) {
        const v = volumes[i]
        // A plate can briefly clear the palm sideways while still inside
        // the moving hook. Wait for its trailing edge to pass the entire
        // forearm in the launch direction, not a fixed number of ticks.
        if (departing && (v.bone === departing || v.bone === departing - 1)) {
          if (dot(v.center, axis) + v.radius >= back) clear = false
          continue
        }
        if (counter?.probing(a, body.id, v.bone)) continue
        const passive = releasing && (v.bone === releasing || v.bone === releasing - 1)
        if (this.contact(a, v, spin, angular, passive ? body.velocity : undefined)) {
          this.mass = body.mass
          this.target = body.id
        }
      }
      if (departing && clear) a.parting = 0
    }
    return this.speed > 0
  }

  private contact(a: Chunk, v: Volume, spin: number, angular: number, passive?: V3): boolean {
    const { delta, separation, offset, near, turn, normal } = this
    const { radius } = a
    const motion = sub(v.velocity, a.velocity, delta)
    const range = radius + v.radius + STEP * length(motion)
    if (distanceSq(a.position, v.center) > range * range) return false
    sub(v.center, a.position, separation)
    // Approach a separating plane conservatively. Rotate the incoming
    // centre into the final box frame, not all eight corners at each time.
    let t = 0
    for (let i = 0; i < 9; i++) {
      const dt = (1 - t) * STEP
      madd(separation, motion, -dt, offset)
      if (spin) rotate(axisAngle(a.spin, spin * dt, turn), offset, offset)
      a.nearest(offset, near)
      const span = length(sub(near, offset, normal))
      if (span < 1e-6) return false
      scale(normal, 1 / span, normal)
      if (spin) {
        turn.w = -turn.w
        rotate(turn, normal, normal)
      }
      const incident = dot(motion, normal)
      const gap = span - v.radius
      if (gap > 0.001) {
        const bound = incident + angular * radius
        if (bound <= 0 || gap > bound * (this.time - t) * STEP) return false
        t += gap / (bound * STEP)
        continue
      }
      if (spin) rotate(turn, near, near)
      // Sweep the actual posed limb, but a withdrawing joint yields rather
      // than powering the dropped slab. Only closing motion shared with
      // the receiver's body can do work. Use that frame for friction too.
      const approach = passive
        ? Math.min(incident, dot(sub(passive, a.velocity, motion), normal))
        : incident
      const closing = approach - dot(a.spin, cross(near, normal, this.moment))
      if (closing <= 0 || (t === this.time && closing <= this.speed)) return false
      // Use the same material point for torque, the recoil receipt, and
      // the mark on the hide. Keep only the first closing contact.
      this.speed = closing
      this.time = t
      sub(motion, cross(a.spin, near, this.relative), this.relative)
      copy(normal, this.outward)
      copy(near, this.arm)
      madd(v.center, v.velocity, -dt, this.at)
      madd(this.at, normal, v.radius, this.at)
      return true
    }
    return false
  }

  // (r × n)ᵀ I⁻¹ (r × n) contributes to the inverse contact mass. A
  // blow near an edge rolls the slab instead of arresting its centre.
  private response(a: Chunk, direction: V3, out: V3): number {
    const { moment, arm } = this
    cross(arm, direction, moment)
    scale(a.angular(moment, out), 1 / a.mass, out)
    return 1 / a.mass + 1 / this.mass + dot(out, moment)
  }

  resolve(a: Chunk): void {
    const { outward: n, angular, twist, relative, tangent, arm } = this
    const normalMass = 1 / this.response(a, n, angular)
    let normal = this.speed * normalMass
    this.work = 0.5 * normal * this.speed
    // Oppose the remaining point slip, including the rotation produced
    // by the normal impulse. Project the shear back into the contact plane
    // so friction cannot reopen the joint or trap it below the surface.
    madd(relative, cross(angular, arm, tangent), -normal, tangent)
    madd(tangent, n, -dot(tangent, n), tangent)
    const slip = length(tangent)
    let shear = 0
    if (slip > 0.001) {
      scale(tangent, 1 / slip, tangent)
      const inverse = this.response(a, tangent, twist)
      const crossTerm = dot(angular, this.moment)
      const adjust = crossTerm * normalMass
      const friction = a.material === 'steel' ? 0.26 : 0.39
      const k = inverse - crossTerm * adjust
      shear = Math.min(slip / k, friction * normal / Math.max(0.01, 1 + friction * adjust))
      normal -= adjust * shear
      this.work += shear * (slip - 0.5 * k * shear)
      madd(a.spin, twist, shear, a.spin)
    }
    madd(a.spin, angular, normal, a.spin)
    this.impulse = Math.hypot(normal, shear)
    scale(n, normal / this.impulse, n)
    madd(n, tangent, shear / this.impulse, n)
    madd(a.velocity, n, this.impulse / a.mass, a.velocity)
    madd(a.position, n, (1 - this.time) * STEP * this.impulse / a.mass, a.position)
  }
}
