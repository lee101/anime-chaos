import { set } from '../core/math'
import type { DrawFrame } from '../core/scene'
import type { CarPose } from './cars'

// Each run in the dynamic stream ends at an absolute instance boundary.
// Body and window slots are implicit in fleet order within each make. Keep
// the original precision through the sprung-body and wheel transforms.
// Paint and state use 24 + 26 bits of one exact integer. Don't round
// bearings to f32: an oblique lens cut would shift the contact patches.
const RGB = 0x1000000
const STRIDE = 13
const takes = new WeakMap<DrawFrame, CarTake>()

export class CarTake {
  private readonly poses: Float64Array
  first = 0 // index in retained, not in the history's dynamic-first page list
  start = 0
  time = 0

  constructor(readonly count: number) {
    this.poses = new Float64Array(count * STRIDE)
  }

  get bytes(): number {
    return this.poses.byteLength
  }

  snapshot(spare?: CarTake): CarTake {
    const copy = spare?.count === this.count ? spare : new CarTake(this.count)
    copy.first = this.first
    copy.start = this.start
    copy.time = this.time
    copy.poses.set(this.poses)
    return copy
  }

  store(index: number, c: CarPose, tier: number, end: number): void {
    const p = this.poses
    let i = index * STRIDE
    p[i++] = c.position.x
    p[i++] = c.position.y
    p[i++] = c.position.z
    p[i++] = c.rotation.x
    p[i++] = c.rotation.y
    p[i++] = c.rotation.z
    p[i++] = c.rotation.w
    p[i++] = c.wheel
    p[i++] = c.curvature ?? 0
    p[i++] = c.dive
    p[i++] = c.height
    const flags =
      c.type |
      (c.dust << 2) |
      (c.stage << 4) |
      (c.scorch << 6) |
      ((c.buckle + 1) << 8) |
      ((c.struckSide + 1) << 10) |
      (+c.brake << 12) |
      (+c.parked << 13) |
      (+c.wet << 14) |
      (tier << 15) |
      (+!!c.flash << 18) |
      (((c.glance ?? 0) & 63) << 19) |
      (+!!c.dipper << 25)
    p[i++] = flags * RGB + c.paint
    p[i] = end
  }

  // Broad phase in XZ. Skip unpacking the suspension and paint for a
  // recorded vehicle whose centre lies outside the survey square.
  near(index: number, x: number, z: number, reach: number): boolean {
    const i = index * STRIDE
    return Math.abs(this.poses[i] - x) <= reach && Math.abs(this.poses[i + 2] - z) <= reach
  }

  read(index: number, c: CarPose & { curvature: number }): number {
    const p = this.poses
    let i = index * STRIDE
    set(c.position, p[i++], p[i++], p[i++])
    c.rotation.x = p[i++]
    c.rotation.y = p[i++]
    c.rotation.z = p[i++]
    c.rotation.w = p[i++]
    c.wheel = p[i++]
    c.curvature = p[i++]
    c.dive = p[i++]
    c.height = p[i++]
    c.paint = p[i] & 0xffffff
    const flags = Math.floor(p[i] / RGB)
    c.type = flags & 3
    c.dust = (flags >>> 2) & 3
    c.stage = (flags >>> 4) & 3
    c.scorch = (flags >>> 6) & 3
    c.buckle = ((flags >>> 8) & 3) - 1
    c.struckSide = ((flags >>> 10) & 3) - 1
    c.brake = !!(flags & 4096)
    c.parked = !!(flags & 8192)
    c.wet = !!(flags & 16384)
    c.flash = (flags >>> 18) & 1
    c.glance = (flags << 7) >> 26
    c.dipper = (flags >>> 25) & 1
    return (flags >>> 15) & 7
  }

  end(index: number): number {
    return this.poses[(index + 1) * STRIDE - 1] >>> 0
  }
}

// Only the live frame owns this reusable exposure. A sample takes its own
// copy strictly after Footage has admitted it to the recording budget.
export function beginCars(frame: DrawFrame, first: number, count: number): CarTake {
  let take = takes.get(frame)
  if (take?.count !== count) {
    take = new CarTake(count)
    takes.set(frame, take)
  }
  take.first = first
  take.start = frame.dynamic.count
  take.time = frame.time
  return take
}

export function recordedCars(frame: DrawFrame): CarTake | undefined {
  const take = takes.get(frame)
  if (take?.count && take.time === frame.time && take.end(take.count - 1) <= frame.dynamic.count)
    return take
}
