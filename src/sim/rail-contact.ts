import { damageWeight, rayBox, recordHit, segmentDistanceSq, segmentT } from '../core/damage'
import {
  clamp, copy, cross, distanceSq, dot, lengthSq, lerp3, madd, normalize, scale, set, sub, v3,
} from '../core/math'
import type { V3 } from '../core/math'
import type { BodyView, DamageEvent, Ray, RayHit } from '../core/world'
import type { Wagon } from './rail-consist'

export interface Obstacle extends BodyView {
  readonly axes: readonly V3[]
  readonly half?: V3
  readonly hw?: number
  readonly height?: number
  readonly hl?: number
}

function project(p: V3, axes: readonly V3[], out: V3): V3 {
  return set(out, dot(p, axes[0]), dot(p, axes[1]), dot(p, axes[2]))
}

function combine(a: V3, axis: readonly V3[], out: V3): V3 {
  const { x, y, z } = a
  scale(axis[0], x, out)
  madd(out, axis[1], y, out)
  return madd(out, axis[2], z, out)
}

// Rail stock is not a single enclosing box. A shot between trucks, below a
// saddle or past the top corner of a horizontal tank has no steel to hit.
class Section {
  readonly min = v3()
  readonly max = v3()
  readonly center = v3()
  constructor(x: number, y: number, z: number, dx: number, dy: number, dz: number,
    readonly round = false) {
    set(this.center, x, y, z)
    set(this.min, x - dx / 2, y - dy / 2, z - dz / 2)
    set(this.max, x + dx / 2, y + dy / 2, z + dz / 2)
  }

  cast(ray: Ray, normal: V3): number {
    const entry = rayBox(ray, this.min, this.max, normal)
    if (!this.round || entry === Infinity) return entry
    const { direction: d, origin: p } = ray
    const x = p.x - this.center.x, y = p.y - this.center.y
    const r = this.max.x - this.center.x
    if ((x + entry * d.x) ** 2 + (y + entry * d.y) ** 2 <= r * r) return entry
    const a = d.x * d.x + d.y * d.y, b = d.x * x + d.y * y
    const disc = b * b - a * (x * x + y * y - r * r)
    if (!a || disc < 0) return Infinity
    const s = (-b - Math.sqrt(disc)) / a
    const z = p.z + s * d.z
    if (s < entry || s > ray.range || z < this.min.z || z > this.max.z) return Infinity
    set(normal, (x + d.x * s) / r, (y + d.y * s) / r, 0)
    return s
  }

  clamp(p: V3, at: V3): void {
    const { min, max, center } = this
    at.z = clamp(p.z, min.z, max.z)
    if (!this.round) {
      at.x = clamp(p.x, min.x, max.x)
      at.y = clamp(p.y, min.y, max.y)
      return
    }
    const x = p.x - center.x, y = p.y - center.y
    const radius = max.x - center.x, d2 = x * x + y * y
    const s = d2 <= radius * radius ? 1 : radius / Math.sqrt(d2)
    at.x = center.x + x * s
    at.y = center.y + y * s
  }
}

export class RailHull {
  readonly parts: Section[]
  constructor(readonly car: Wagon) {
    const { width, length, pivot } = car.spec
    const sections = this.parts = [
      new Section(0, 1.09, 0, width, 0.30, car.load ? length - 1.08 : 12.2),
      new Section(0, 0.47, -pivot, 2.4, 0.94, 2.7),
      new Section(0, 0.47, pivot, 2.4, 0.94, 2.7),
      new Section(0, 0.85, 0, 0.46, 0.27, length),
    ]
    if (car.load) {
      const { centre: c, size: d } = car.load
      sections.push(new Section(c.x, c.y, c.z, d.x, d.y, d.z, car.role === 'tank'))
      if (car.role === 'tank') {
        sections.push(new Section(0, 4.21, -0.34, 0.84, 0.39, 0.84))
        for (const side of [-1, 1]) {
          sections.push(new Section(side * 0.99, 3.85, 0, 0.98, 0.08, 2.51))
          sections.push(new Section(0, 4.69, side * 1.225, 2.965, 0.062, 0.061))
        }
      }
    } else {
      sections.push(
        new Section(0, 2.26, 2.64, 2.06, 2.04, 6.32),
        new Section(0, 2.73, -2.02, 2.86, 2.98, 3),
        new Section(0, 4.30, -2.02, 3.08, 0.24, 3.48),
        new Section(0, 4.48, -2.02, 1.52, 0.12, 1.045),
        new Section(0, 2.26, -4.66, 1.96, 2.04, 2.28),
        new Section(0, 0.65, 0, 2.04, 0.64, 4.96),
        new Section(0, 0.72, -6.4, 1.96, 1.04, 0.6),
        new Section(0, 0.72, 6.4, 1.96, 1.04, 0.6),
        new Section(0, 3.91, 0.18, 0.51, 1.26, 0.51),
      )
    }
  }
}

function extent(h: V3, axes: readonly V3[], n: V3): number {
  return h.x * Math.abs(dot(n, axes[0])) + h.y * Math.abs(dot(n, axes[1])) +
    h.z * Math.abs(dot(n, axes[2]))
}

// One scratch solver per line. Queries are synchronous, never retained by
// the solver; the caller owns the one material-point impulse per collision.
export class RailContact {
  private readonly local = { origin: v3(), direction: v3(), range: 0 }
  private readonly offset = v3()
  private readonly near = v3()
  private readonly other = v3()
  private readonly plane = v3()
  private readonly diff = v3()
  private readonly q = v3()
  private readonly h = v3()
  readonly at = v3()
  readonly normal = v3()
  readonly impulse = v3()
  depth = 0
  part = 0

  trace(hull: RailHull, ray: Ray, nearest: RayHit): void {
    const { car, parts } = hull
    if (!car.alive || car.id === ray.ignore) return
    const d = ray.direction, p = ray.origin, h = car.clearanceBox
    const { offset, local, normal } = this
    sub(car.position, p, offset)
    const q = clamp(dot(d, offset), 0, nearest.distance)
    if ((offset.x - q * d.x) ** 2 + (offset.y - q * d.y) ** 2 + (offset.z - q * d.z) ** 2 >
        car.radius * car.radius || Math.abs(offset.y) > h.y + Math.abs(d.y) * nearest.distance) return
    project(sub(p, car.origin, offset), car.axes, local.origin)
    project(d, car.axes, local.direction)
    for (let i = 0; i < parts.length; i++) {
      local.range = nearest.distance
      const t = parts[i].cast(local, normal)
      if (t === Infinity) continue
      recordHit(ray, nearest, t, car.id, car.kind, i, combine(normal, car.axes, normal), car)
      if (t === 0) break
    }
  }

  weight(hull: RailHull, e: DamageEvent): number {
    const { car, parts } = hull
    const reach = Math.max(e.radius, e.endRadius) + car.radius
    if (segmentDistanceSq(e.from, e.to ?? e.from, car.position) > reach * reach) return 0
    const { local, q, near, diff, offset, normal, at } = this
    const a = project(sub(e.from, car.origin, offset), car.axes, local.origin)
    const d = local.direction
    if (e.to) project(sub(e.to, e.from, offset), car.axes, d)
    local.range = 1
    let weight = 0, gap = Infinity
    for (let j = 0; j < parts.length; j++) {
      const part = parts[j]
      if (e.to) {
        // For close passes the minimum of squared distance to the convex
        // section is where the residual is perpendicular to the sweep.
        const entry = part.cast(local, normal)
        if (entry !== Infinity) madd(a, d, entry, near)
        else {
          let lo = 0, hi = 1
          const norm = lengthSq(d)
          let t = norm ? clamp(dot(sub(part.center, a, diff), d) / norm, 0, 1) : 0
          for (let n = 0; n < 10; n++) {
            part.clamp(madd(a, d, t, q), near)
            const slope = dot(sub(q, near, diff), d)
            if (Math.abs(slope) < 1e-6 || (!t && slope > 0) || (t === 1 && slope < 0)) break
            if (slope > 0) hi = t
            else lo = t
            t = (lo + hi) * 0.5
          }
        }
      } else part.clamp(a, near)
      madd(car.origin, combine(near, car.axes, q), 1, q)
      const w = damageWeight(e, q)
      if (!w || w < weight) continue
      // A flat sweep can envelop the sill while its centreline strikes
      // the load. Resolve equal pressure at the nearest material point,
      // not the first section in the stock diagram.
      if (e.falloff === 'flat') {
        const d2 = e.to ? segmentDistanceSq(e.from, e.to, q) : distanceSq(e.from, q)
        if (w === weight && d2 >= gap) continue
        gap = d2
      }
      weight = w
      this.part = j
      copy(q, at)
      if (w === 1 && (e.falloff !== 'flat' || gap < 1e-10)) break
    }
    if (!weight) return 0
    const j = this.impulse
    damageWeight(e, at, 0, j)
    if (e.impulse && !e.direction && lengthSq(j) < 1e-9) {
      if (e.to) lerp3(e.from, e.to, segmentT(e.from, e.to, car.position), near)
      else copy(e.from, near)
      sub(car.position, near, j)
      if (lengthSq(j)) scale(normalize(j, j), weight * e.impulse, j)
    }
    return weight
  }

  sphere(hull: RailHull, center: V3, radius: number): boolean {
    const { car, parts } = hull
    if (distanceSq(center, car.position) > (car.radius + radius) ** 2) return false
    const p = project(sub(center, car.origin, this.offset), car.axes, this.q)
    let best = radius * radius
    for (const part of parts) {
      part.clamp(p, this.near)
      const d = distanceSq(this.near, p)
      if (d >= best) continue
      best = d
      copy(this.near, this.at)
    }
    if (best >= radius * radius) return false
    combine(this.at, car.axes, this.at)
    madd(car.origin, this.at, 1, this.at)
    sub(best ? center : this.at, best ? this.at : car.position, this.normal)
    normalize(this.normal, this.normal)
    this.depth = radius - Math.sqrt(best)
    return true
  }

  private planeGap(c: Wagon, b: Obstacle, h: V3, n: V3): boolean {
    const d = dot(n, this.offset)
    const gap = extent(c.half, c.axes, n) + extent(h, b.axes, n) - Math.abs(d)
    if (gap <= 0) return false
    if (gap < this.depth) {
      this.depth = gap
      scale(n, d < 0 ? -1 : 1, this.normal)
    }
    return true
  }

  box(car: Wagon, b: Obstacle): boolean {
    const { plane, at, q, near, other } = this
    const h = b.half ?? set(this.h, b.hw!, b.height! / 2, b.hl!)
    sub(b.position, car.position, this.offset)
    this.depth = Infinity
    for (let i = 0; i < 3; i++) {
      if (!this.planeGap(car, b, h, car.axes[i]) || !this.planeGap(car, b, h, b.axes[i])) return false
    }
    for (const x of car.axes) for (const y of b.axes) {
      cross(x, y, plane)
      if (lengthSq(plane) < 1e-8) continue
      if (!this.planeGap(car, b, h, normalize(plane, plane))) return false
    }
    // Restrict to the incident face. Using a vehicle centre would sink the
    // impact into the road, or into the middle of a neighbouring carriage.
    copy(b.position, other)
    for (let pass = 0; pass < 3; pass++) {
      project(sub(other, car.position, q), car.axes, near)
      const a = car.half
      set(near, clamp(near.x, -a.x, a.x), clamp(near.y, -a.y, a.y), clamp(near.z, -a.z, a.z))
      madd(car.position, combine(near, car.axes, q), 1, at)
      project(sub(at, b.position, q), b.axes, near)
      set(near, clamp(near.x, -h.x, h.x), clamp(near.y, -h.y, h.y), clamp(near.z, -h.z, h.z))
      madd(b.position, combine(near, b.axes, q), 1, other)
    }
    return true
  }
}
