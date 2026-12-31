import type { GpuStats } from '../core/scene'
import { STEP } from '../core/world'
import type { Slice } from './slice'

const budget = Number((1000 * STEP).toFixed(2))

// A long interval can span several target slots. Neither timestamp is a scanout.
function missedSlots(ms: number): number {
  return Math.max(0, Math.round(ms / (1000 * STEP)) - 1)
}

export class Metrics {
  private readonly panel = document.querySelector<HTMLPreElement>('#metrics')!
  private readonly intervals = new Float64Array(240)
  private readonly submitIntervals = new Float64Array(this.intervals.length)
  private readonly sorted = new Float64Array(this.intervals.length)
  private readonly catchUp = new Uint32Array(this.intervals.length)
  private readonly slowed = new Uint32Array(this.intervals.length)
  private lastRaf: number | null = null
  private lastSubmit = 0
  private lastTick = 0
  private lastSlowed = 0
  private next = 0
  private count = 0
  private refresh = 0
  private intervalMs: number | null = null
  private submitIntervalMs: number | null = null
  simMs = 0
  drawMs = 0
  cpuMs = 0

  record(raf: number, submitted: number, clockTick: number, tick: number): void {
    const slowed = clockTick - tick
    if (this.lastRaf !== null) {
      // The rAF interval measures scheduling. The CPU end-to-end interval
      // also contains variation in how long each frame took to prepare.
      this.intervalMs = raf - this.lastRaf
      this.submitIntervalMs = submitted - this.lastSubmit
      this.intervals[this.next] = this.intervalMs
      this.submitIntervals[this.next] = this.submitIntervalMs
      // Debt can be repaid several frames after the rAF stall that caused it.
      this.catchUp[this.next] = Math.max(0, tick - this.lastTick - 1)
      this.slowed[this.next] = slowed - this.lastSlowed
      this.next = (this.next + 1) % this.intervals.length
      if (this.count < this.intervals.length) this.count++
    }
    this.lastRaf = raf
    this.lastSubmit = submitted
    this.lastTick = tick
    this.lastSlowed = slowed
  }

  reset(): void {
    this.next = this.count = this.refresh = 0
    this.lastRaf = this.intervalMs = this.submitIntervalMs = null
  }

  toggle(slice: Slice, gpu: GpuStats): void {
    this.panel.hidden = !this.panel.hidden
    this.display(slice, gpu, true)
  }

  display(slice: Slice, gpu: GpuStats, force = false): void {
    if (this.panel.hidden) return
    const now = performance.now()
    if (!force && now < this.refresh) return
    this.refresh = now + 250
    const lines = [
      `${gpu.adapter}  ${gpu.fallback ? 'FALLBACK' : 'WebGPU'}`,
      `${gpu.width}×${gpu.height}   #${gpu.frame}   ${1 / STEP} Hz target`,
    ]
    if (this.count) {
      let total = 0
      let maxSubmit = 0
      let over = 0
      let rafMissed = 0
      let submitMissed = 0
      let catchUp = 0
      let slowed = 0
      for (let i = 0; i < this.count; i++) {
        total += this.submitIntervals[i]
        maxSubmit = Math.max(maxSubmit, this.submitIntervals[i])
        if (this.intervals[i] > budget) over++
        rafMissed += missedSlots(this.intervals[i])
        submitMissed += missedSlots(this.submitIntervals[i])
        catchUp += this.catchUp[i]
        slowed += this.slowed[i]
      }
      const times = this.sorted.subarray(0, this.count)
      const quantile = (p: number) => times[Math.ceil(p * this.count) - 1].toFixed(2)
      const stats = (values: Float64Array) => {
        times.set(values.subarray(0, this.count))
        times.sort()
        return `${quantile(0.5)} / ${quantile(0.95)} / ${quantile(0.99)}`
      }
      lines.push(
        `Submitted ${((1000 * this.count) / total).toFixed(1)} fps   n=${this.count}`,
        `rAF p50/95/99 ms  ${stats(this.intervals)}`,
        `Submit intervals  ${stats(this.submitIntervals)}`,
        `rAF >${budget} ms ${over}   max submit Δ ${maxSubmit.toFixed(2)} ms`,
        `Missed slots   rAF ${rafMissed}   submit ${submitMissed}`,
        `Clock misses ${catchUp + slowed}  catch-up ${catchUp}  slowed ${slowed}`,
      )
    }
    lines.push(
      `CPU #${gpu.frame}   ${this.cpuMs.toFixed(2)} ms`,
      `  sim ${this.simMs.toFixed(2)}   draw ${this.drawMs.toFixed(2)}   submit ${gpu.submitMs.toFixed(2)}`,
    )
    if (!gpu.timestampQuery) lines.push('GPU unavailable · no timestamp queries')
    else if (gpu.gpuMs === null) lines.push('GPU · awaiting timestamp queries')
    else {
      lines.push(
        `GPU #${gpu.gpuFrame}   ${gpu.gpuMs.toFixed(2)} ms   query skips ${gpu.skippedQueries}`,
      )
      const passes = Object.entries(gpu.passesMs)
      const rows = Math.ceil(passes.length / 2)
      for (let i = 0; i < rows; i++) {
        let line = ''
        for (let j = i; j < passes.length; j += rows) {
          const [name, ms] = passes[j]
          line += `  ${name.padEnd(12)} ${ms.toFixed(2).padStart(5)}`
        }
        lines.push(line)
      }
    }
    lines.push(
      `awake ${slice.awakeBodies}   contacts ${slice.contacts}   queued ${slice.damage.pending}`,
      `draws ${gpu.drawCalls}   instances ${gpu.instances}   tris ${gpu.triangles}`,
      `particles ${gpu.particles}   dropped ${gpu.droppedSpawns}   ${(gpu.uploadBytes / 1048576).toFixed(2)} MiB up`,
    )
    this.panel.textContent = lines.join('\n')
  }

  snapshot(slice: Slice, gpu: GpuStats, benchmark: boolean) {
    return {
      ...slice.snapshot(benchmark),
      scene: slice.options.scene,
      seed: slice.options.seed,
      rafTimeMs: this.lastRaf,
      submitTimeMs: this.lastRaf === null ? null : this.lastSubmit,
      intervalMs: this.intervalMs,
      submitIntervalMs: this.submitIntervalMs,
      simMs: this.simMs,
      drawMs: this.drawMs,
      cpuMs: this.cpuMs,
      gpu: { ...gpu, passesMs: { ...gpu.passesMs } },
    }
  }
}
