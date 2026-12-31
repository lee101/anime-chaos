import type { GpuStats } from '../core/scene'
import { STEP } from '../core/world'

const INTERVAL = 1000 * STEP
const MAX_BATCH = 8
const MAX_CREDIT = 3 * INTERVAL

// Only elapsed time earns solver ticks. Separately, bank up to 50 ms of CPU
// time across uneven presents: a slow GPU leaves room for more fixed steps,
// but a frame delayed by our own work has already spent that time.
export class FrameClock {
  private last: number | null = null
  private pending = 0
  private credit = 0
  private previous = 0
  private cost = 0
  private overhead = 0
  slowedTicks = 0

  reset(): void {
    // Discard outstanding whole steps, not the time spent paused.
    this.slowedTicks += Math.round(this.pending)
    this.last = null
    this.pending = this.credit = this.previous = this.cost = this.overhead = 0
  }

  budget(ticks: number, simMs: number, totalMs = simMs): void {
    if (!ticks) return
    this.previous = ticks
    this.credit = Math.max(0, this.credit - totalMs)
    // Respond to a cost spike immediately; ease down as cheap samples return.
    const cost = simMs / ticks
    const overhead = totalMs - simMs
    this.cost = Math.max(cost, (this.cost + cost) * 0.5)
    this.overhead = Math.max(overhead, (this.overhead + overhead) * 0.5)
  }

  take(now: number): number {
    if (this.last === null) this.last = now
    const elapsed = now - this.last
    if (elapsed <= 0) return 0
    this.last = now
    this.pending += elapsed / INTERVAL
    // Charge the actual simulation and submission below, not a second
    // fixed third of the frame. On a shared-memory GPU the CPU may need
    // 27 of 33 ms for two heavy ticks. Retain a tenth for the compositor.
    this.credit = Math.min(MAX_CREDIT, this.credit + elapsed * 0.9)
    const due = Math.round(this.pending)
    if (due < 1) return 0

    // Keep one normal frame's budget, reserve the draw once, and grow by
    // at most two steps per measured batch (including a cold start).
    const available = Math.max(INTERVAL, this.credit) - this.overhead
    const limit = Math.min(due, MAX_BATCH, this.previous + 2)
    let count = 1
    while (count < limit && (count + 1) * this.cost <= available) count++

    // Retain one catch-up batch through a GPU hitch, but keep the shorter
    // queue if even a single tick and draw are CPU-late.
    const debt = this.cost + this.overhead > INTERVAL ? 4 : MAX_BATCH
    const lost = Math.max(0, due - count - debt)
    this.slowedTicks += lost
    this.pending -= count + lost
    return count
  }
}

// Size only the internal world targets, not the canvas or input. A timestamp
// can arrive several submits late; never count one completion twice or charge
// the next screen for its predecessor's work.
export class RenderScale {
  scale = 1
  private floor = 1
  private minimum = 1
  private after = 0
  private previous = 0
  private samples = 0
  private slow = 0
  private cost = 0
  private cool = 0

  reset(width: number, height: number, frame: number): void {
    this.scale = 1
    const hd = Math.sqrt((1280 * 720) / (width * height))
    this.floor = Math.min(1, Math.max(0.5, hd))
    this.minimum = Math.min(1, Math.max(0.5, hd * 0.75))
    this.restart(frame)
  }

  restart(frame: number): void {
    this.after = frame + 4
    this.previous = this.samples = this.slow = this.cost = this.cool = 0
  }

  sample(
    gpu: Pick<GpuStats, 'timestampQuery' | 'gpuFrame' | 'gpuMs' | 'frame'>,
    now: number,
    cpu: number,
  ): boolean {
    const measured = gpu.timestampQuery
    if ((measured ? this.minimum : this.floor) === 1) return false
    const frame = measured ? gpu.gpuFrame : gpu.frame
    if (frame === null || frame <= this.after) return false
    this.after = frame
    const elapsed = now - this.previous
    this.previous = now
    // Without pass timers only react to sustained late presentation with
    // CPU headroom. Vsync at 60 cannot prove spare capacity to scale back up.
    const ms = measured ? gpu.gpuMs : elapsed
    if (!ms || (!measured && (elapsed > 80 || cpu > INTERVAL * 0.85))) return false
    this.cost += Math.min(6 * INTERVAL, ms)
    if (ms > INTERVAL * (measured ? 0.97 : 1.18)) this.slow++
    // A saturated queue can take six seconds to return 30 timestamps.
    // Respond early only if every measured frame is late and at least
    // 400 ms of GPU work has accumulated. A single hitch cannot do it.
    this.samples++
    const saturated = measured && this.samples >= 8 && this.slow === this.samples && this.cost >= 24 * INTERVAL
    if (this.samples < 30 && !saturated) return false
    const avg = this.cost / this.samples
    const overloaded = this.slow * 5 >= this.samples * 3
    this.cost = this.samples = this.slow = 0
    let next = this.scale
    // Preserve at least 720p at 30 Hz. Only actual GPU timings, never a
    // CPU stall or a slow display, can justify crossing that boundary.
    // Below it, target 30 presents with two independent physics ticks.
    const rescue = measured && this.minimum < this.floor &&
      (this.scale < this.floor || avg > 2 * INTERVAL)
    const interval = rescue ? 2 * INTERVAL : INTERVAL
    const limit = rescue ? this.minimum : measured ? this.floor : Math.max(this.floor, 0.75)
    if (overloaded && (!rescue || avg > interval)) {
      // Leave room for vertex/shadow work, which does not scale with fill.
      const fixed = rescue ? 12 : 5
      const budget = (rescue ? 0.94 : 0.82) * interval
      const factor = Math.sqrt((budget - fixed) / Math.max(1, avg - fixed))
      next = Math.max(limit, Math.floor(this.scale * Math.min(0.93, factor) * 16) / 16)
    } else if (measured && this.scale < 1 && avg < interval * 0.67) {
      if (++this.cool < 5) return false
      next = Math.min(rescue ? this.floor : 1, this.scale + 1 / 16)
    }
    this.cool = 0
    if (next === this.scale) return false
    this.scale = next
    this.restart(gpu.frame)
    return true
  }
}
