import type { Fixture } from '../city/dressing'
import { railHeight, railX } from '../city/freight-line'
import {
  clamp, copy, distance, dot, length, lerp3, madd, quat, rayAabb, rotate, scale, set, smoothstep, sub, v3, type V3,
} from '../core/math'
import { Shape, type CameraFrame } from '../core/scene'
import { RayHit, type BuildingSpec, type World } from '../core/world'
import type { RailWreck } from '../sim/rail-wreck'
import { blocked, covered, silhouettes } from './flight-view'
import type { Footage } from './footage'
import type { Slice } from './slice'

type History = Footage['history']

export function logWreck(hit: RailWreck): RailWreck {
  return { ...hit, at: copy(hit.at), axis: copy(hit.axis), velocity: copy(hit.velocity) }
}

interface Mount {
  eye: V3
  cost: number
}

// A storage vessel or filling canopy can be gone by the time a tank car
// parts. Fixed fixtures only lose pieces, so the opening plate contains
// their entire standing cover for this cut. Test the actual part transforms,
// including broad, thin roofs, not a solid sphere around every pump.
function roadside(sample: History[number], fixtures: readonly Fixture[], mounts: Mount[], marks: V3[]) {
  const masks = new Uint8Array(mounts.length)
  const origin = v3(), direction = v3(), lo = v3(), hi = v3(), inverse = quat()
  for (const item of fixtures) {
    for (const { batch, first, count } of item.parts) {
      const page = sample.pages.find(p => p.source === batch)
      if (!page?.visible) continue
      const { data: d, words } = page
      for (let i = first * batch.stride; i < (first + count) * batch.stride; i += batch.stride) {
        const a = d[i + 4], b = d[i + 5], c = d[i + 6]
        if (a < 1 || c < 1 || d[i + 1] + b * 0.5 < 1) continue
        const shape = words[i + 7] >>> 28
        if (shape !== Shape.Box && shape !== Shape.Cylinder) continue
        inverse.x = d[i + 8]
        inverse.y = d[i + 9]
        inverse.z = d[i + 10]
        inverse.w = -d[i + 11]
        // Allow room around the wheel contact for the near rail and fascia.
        set(hi, a * 0.5 + 0.5, b * 0.5 + 0.8, c * 0.5 + 0.5)
        scale(hi, -1, lo)
        for (let j = 0; j < mounts.length; j++) {
          const { eye } = mounts[j]
          set(origin, eye.x - d[i], eye.y - d[i + 1], eye.z - d[i + 2])
          rotate(inverse, origin, origin)
          for (let k = 0; k < marks.length; k++) {
            if (masks[j] & (1 << k)) continue
            rotate(inverse, sub(marks[k], eye, direction), direction)
            const t = rayAabb(origin, direction, lo, hi, 1)
            if (t < 0.08) masks[j] = 255
            else if (t < 1) masks[j] |= 1 << k
          }
        }
      }
    }
  }
  return masks
}

// Scout ONLY when an unseating wins the cut. The standing lot plan can't
// describe the filled sidings, or a release that clears them a second later.
// Log the physical sightlines now rather than raycasting the future on rewind.
export class RailTake {
  readonly hit: RailWreck
  linked?: RailWreck
  private readonly target: V3
  private readonly marks: V3[]
  private readonly fixtures: Fixture[]
  private readonly mounts: Mount[] = []
  private readonly sight = { origin: v3(), direction: v3(), range: 0 }
  private readonly obstacle = new RayHit()

  constructor(w: Slice, hit: RailWreck, lots: readonly BuildingSpec[]) {
    this.hit = logWreck(hit)
    const { at, axis, velocity } = hit
    // A drawbar can take the blow seven metres from midships. Frame both.
    const car = w.railway!.cars.find(c => c.id === hit.car)!
    const target = this.target = lerp3(car.position, at, 0.42)
    const grade = car.origin.y
    target.y = Math.max(grade + 2.4, target.y)
    // Protect both real truck seats and a second of incoming track. On
    // the reverse curve the approach does not lie on the body's chord.
    const rear = copy(car.trucks[0].at), front = copy(car.trucks[1].at)
    const z = car.origin.z - car.speed * axis.z
    this.marks = [target, rear, front, v3(railX(z), railHeight(z), z)]
    this.fixtures = w.city.fixtures.filter(f => !f.afloat && f.radius >= 1 &&
      (f.at.x - target.x) ** 2 + (f.at.z - target.z) ** 2 <= (30 + f.radius) ** 2)
    const eye = v3(), line = v3()
    const mounts = this.mounts
    for (const height of [8, 13, 21, 32]) {
      // Reserve a raised pair even if the live street looks wide open.
      // Only the archived approach can tell whether we need them.
      const limit = height === 8 ? 4 : 6
      for (const run of [13, -13, 5, -5, 21, -21, 26, -26]) {
        for (const side of [1, -1]) {
          const offset = side * Math.sqrt(27 * 27 - run * run)
          set(eye, target.x + axis.z * offset + axis.x * run, grade + height,
            target.z - axis.x * offset + axis.z * run)
          const street = w.terrain.height(eye.x, eye.z)
          eye.y = Math.max(eye.y, street + height)
          const along = clamp(dot(sub(eye, target, line), velocity) / 27, -16, 16)
          let cost = (height - 8) * 0.045 + Math.abs(Math.abs(run) - 13) * 0.035 +
            Math.abs(along) * 0.025 + Math.max(0, along) * 0.035
          if (mounts.length === limit && cost >= mounts[limit - 1].cost) continue
          if (covered(lots, eye, target, 1) || this.occupied(w, eye, street)) continue
          const centre = this.screen(w, eye, target)
          if (centre < 14) continue
          if (centre < Infinity) {
            const { kind } = this.obstacle
            if (kind !== 'train' && kind !== 'debris' && kind !== 'player') continue
            cost += 4
          }
          if (mounts.length === limit && cost >= mounts[limit - 1].cost) continue
          if (this.screen(w, eye, rear) < Infinity) cost++
          if (this.screen(w, eye, front) < Infinity) cost++
          let index = 0
          while (index < mounts.length && mounts[index].cost <= cost) index++
          if (index === limit) continue
          const mount = mounts.length === limit ? mounts.pop()! : { eye: v3(), cost: 0 }
          copy(eye, mount.eye)
          mount.cost = cost
          mounts.splice(index, 0, mount)
        }
      }
      if (mounts.length === 6 && mounts[5].cost < 1) break
    }
  }

  private occupied(w: World, eye: V3, street = w.terrain.height(eye.x, eye.z)): boolean {
    return street > eye.y - 2 || w.structures.supportHeight(eye.x, eye.z, eye.y + 2) > eye.y - 2
  }

  private screen(w: World, eye: V3, to: V3): number {
    const ray = this.sight
    copy(eye, ray.origin)
    const range = length(sub(to, eye, ray.direction))
    scale(ray.direction, 1 / range, ray.direction)
    // Leave the last four metres to the wagon and its contact patch.
    ray.range = range - 4
    return w.raycast(ray, this.obstacle) ? this.obstacle.distance : Infinity
  }

  // A lifted tank or falling deck may consume the lens after the strike.
  // Revisit one mount per tick during the run-out; never move a chosen eye.
  guard(w: World): void {
    if (!this.mounts.length) return
    const mount = this.mounts[(w.tick - this.hit.tick) % this.mounts.length]
    if (mount.cost === Infinity) return
    const d = this.screen(w, mount.eye, this.target)
    if (d < 4 || this.occupied(w, mount.eye)) mount.cost = Infinity
    else if (d < 14) mount.cost += 0.1
  }

  scout(start: number, end: number, history: History) {
    if (!this.mounts.length) return
    const first = history.findLastIndex(s => s.tick <= start)
    const masks = roadside(history[first], this.fixtures, this.mounts, this.marks)
    const poses = []
    for (let i = first; i < history.length && history[i].tick <= end; i++) poses.push(silhouettes(history[i]))
    const near = v3()
    const next = this.linked && this.linked.tick <= end ? this.linked : undefined
    let best = Infinity, winner: V3 | undefined
    for (let j = 0; j < this.mounts.length; j++) {
      const { eye, cost: initial } = this.mounts[j]
      const cover = masks[j]
      if (cover === 255) continue
      // Score each sightline once even under overlapping roof panels.
      let cost = initial + (cover & 1 ? 4 : 0) + (cover & 2 ? 2 : 0) +
        (cover & 4 ? 2 : 0) + (cover & 8 ? 1 : 0)
      // An approaching second release can overrun the near edge of a
      // three-quarter view. Prefer to see it down the line, not behind us.
      if (next) cost += Math.max(0, 26 - distance(eye, next.at)) * 0.13
      if (cost >= best) continue
      lerp3(eye, this.target, 0.27, near)
      for (let i = 0; i < poses.length && cost < best; i++) {
        const mask = blocked(poses[i], eye, this.target)
        if (mask && blocked(poses[i], eye, near)) cost = Infinity
        const dt = history[first + i].tick - this.hit.tick
        cost += mask * (Math.abs(dt) < 15 ? 12 : 2) / poses.length
      }
      if (cost < best) {
        best = cost
        winner = eye
      }
    }
    if (winner) return new RailPath(winner, this.target, this.hit, next)
  }
}

// A fixed three-quarter view along the moving consist. Pan a little into
// the departure, but never dolly through a second car or fly with a bogie.
export class RailPath {
  private readonly peak: number
  private readonly follow: V3
  private readonly widen: number
  private readonly range: number
  private readonly early: number

  constructor(private readonly eye: V3, private readonly target: V3, hit: RailWreck, next?: RailWreck) {
    const { at, velocity, tick } = hit
    this.peak = tick
    this.range = distance(eye, target)
    // The initial vector gives lead room, not a guessed ballistic path.
    // On a second real release share the frame with that coupler instead.
    const follow = madd(target, velocity, Math.min(0.38, 6 / Math.max(1, Math.hypot(velocity.x, velocity.z))))
    follow.y = target.y + clamp(velocity.y * 0.25, 0, 4)
    this.early = 0
    if (next) {
      lerp3(follow, next.at, 0.36, follow)
      // A second coupling can part before the pull-back starts. Hold a
      // little horizontal room on narrow screens during the push in.
      const x = target.x - eye.x, z = target.z - eye.z
      const u = next.at.x - eye.x, v = next.at.z - eye.z
      const across = Math.abs(x * v - z * u) / Math.hypot(x, z)
      const depth = (x * u + z * v + (target.y - eye.y) * (next.at.y - eye.y)) / this.range
      const width = (across + 1.5) * this.range / Math.max(1, depth)
      this.early = clamp(width - 10.5, 0, 3) * (1 - smoothstep(0, 56, next.tick - tick))
    }
    this.follow = follow
    this.widen = Math.max(next ? distance(at, next.at) * 0.39 : 0,
      5 + (hit.fuel ? 2 : 0) + 3 * smoothstep(1000, 9000, hit.energy))
  }

  compose(c: CameraFrame, cursor: number): void {
    const dt = cursor - this.peak
    const approach = 1 - smoothstep(-72, -7, dt)
    const recoil = smoothstep(0, 56, dt)
    copy(this.eye, c.eye)
    lerp3(this.target, this.follow, recoil, c.focus)
    c.focus.y += 1.25 + 1.5 * approach + 1.7 * recoil
    const x = c.focus.x - c.eye.x, z = c.focus.z - c.eye.z
    c.yaw = Math.atan2(x, -z)
    c.pitch = Math.atan2(c.eye.y - c.focus.y, Math.hypot(x, z))
    const spread = this.widen * smoothstep(-3, 68, dt)
    const margin = this.early * (1 - approach) * (1 - recoil)
    const span = Math.max(8.5 + 3 * approach + spread, (10.5 + 3 * approach + margin + 0.65 * spread) / c.aspect)
    c.fovY = 2 * Math.atan(span / this.range)
    c.roll = c.cutawayRadius = 0
  }
}
