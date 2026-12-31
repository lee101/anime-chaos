import type { GpuStats } from '../core/scene'

const MAX_PASSES = 64
const READBACKS = 4
const BYTES = MAX_PASSES * 2 * BigUint64Array.BYTES_PER_ELEMENT

interface Stamp {
  gpuFrame: number
  gpuMs: number
  passesMs: Record<string, number>
}

interface Sample {
  buffer: GPUBuffer
  pending: Promise<void> | null
  frame: number
  labels: string[]
  count: number
}

// Query and resolve storage are reused in queue order. Only the copies crossing
// into the CPU timeline need distinct buffers and their own frame metadata.
export class Timings {
  private readonly queries?: GPUQuerySet
  private readonly resolved?: GPUBuffer
  private readonly writes: GPUComputePassTimestampWrites[] = []
  private readonly slots: Sample[] = []
  private active: Sample | null = null
  private cursor = 0
  private disposed = false
  private capture: Stamp[] | null = null

  // Benchmarks drain the readbacks after timing stops. The overlay only
  // needs the latest value, which can otherwise hide two completions in
  // one rAF or a callback arriving out of submission order.
  record() {
    if (this.capture) throw new Error('GPU capture already active')
    const samples: Stamp[] = (this.capture = [])
    const start = this.stats.frame
    return async () => {
      const end = this.stats.frame
      await this.flush()
      this.capture = null
      if (this.disposed) throw new Error('GPU changed during capture')
      return samples.filter((s) => s.gpuFrame > start && s.gpuFrame <= end)
    }
  }

  constructor(
    device: GPUDevice,
    private readonly stats: GpuStats,
  ) {
    if (!device.features.has('timestamp-query')) return
    this.queries = device.createQuerySet({
      label: 'Pass clocks',
      type: 'timestamp',
      count: MAX_PASSES * 2,
    })
    for (let i = 0; i < MAX_PASSES; i++) {
      this.writes.push({
        querySet: this.queries,
        beginningOfPassWriteIndex: i * 2,
        endOfPassWriteIndex: i * 2 + 1,
      })
    }
    this.resolved = device.createBuffer({
      label: 'Resolved pass clocks',
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      size: BYTES,
    })
    for (let i = 0; i < READBACKS; i++) {
      this.slots.push({
        buffer: device.createBuffer({
          label: `Clock readback ${i}`,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          size: BYTES,
        }),
        pending: null,
        labels: [],
        count: 0,
        frame: 0,
      })
    }
  }

  begin(): void {
    if (!this.queries) return
    for (let i = 0; i < READBACKS; i++) {
      const slot = this.slots[this.cursor]
      this.cursor = (this.cursor + 1) % READBACKS
      if (slot.pending) continue
      slot.frame = this.stats.frame
      slot.count = 0
      this.active = slot
      return
    }
    this.stats.skippedQueries++
  }

  readonly stamp = (label: string): GPUComputePassTimestampWrites | undefined => {
    const slot = this.active
    if (!slot) return undefined
    if (slot.count === MAX_PASSES) {
      // Never publish a partial frame as a full GPU span.
      this.active = null
      this.stats.skippedQueries++
      return undefined
    }
    slot.labels[slot.count] = label
    return this.writes[slot.count++]
  }

  resolve(encoder: GPUCommandEncoder): void {
    const slot = this.active
    if (!slot) return
    encoder.resolveQuerySet(this.queries!, 0, slot.count * 2, this.resolved!, 0)
    encoder.copyBufferToBuffer(this.resolved!, 0, slot.buffer, 0, slot.count * 16)
  }

  submitted(): void {
    const slot = this.active
    if (!slot) return
    this.active = null
    slot.pending = this.read(slot)
  }

  private async read(slot: Sample): Promise<void> {
    const { buffer, count, frame, labels } = slot
    const size = count * 16
    try {
      await buffer.mapAsync(GPUMapMode.READ, 0, size)
      if (this.disposed) return
      const ticks = new BigUint64Array(buffer.getMappedRange(0, size))
      const first = ticks[0]
      const last = ticks[count * 2 - 1]
      const passes: Record<string, number> = Object.create(null)
      for (let i = 0; i < count; i++) {
        const start = ticks[i * 2]
        const end = ticks[i * 2 + 1]
        // Clock discontinuities invalidate the sample. Equal timestamps are
        // normal with browser quantisation, even for a non-empty pass.
        if (start < first || end < start || end > last || last === 0n) {
          this.stats.skippedQueries++
          return
        }
        const name = labels[i]
        passes[name] = (passes[name] ?? 0) + Number(end - start) / 1e6
      }
      const gpuMs = Number(last - first) / 1e6
      this.capture?.push({ gpuFrame: frame, gpuMs, passesMs: passes })
      if (frame > (this.stats.gpuFrame ?? -1)) {
        this.stats.gpuFrame = frame
        this.stats.gpuMs = gpuMs
        this.stats.passesMs = passes
      }
    } catch (error) {
      if (!this.disposed) {
        this.stats.skippedQueries++
        console.warn('WebGPU timestamp readback failed', error)
      }
    } finally {
      if (buffer.mapState === 'mapped') buffer.unmap()
      slot.pending = null
    }
  }

  async flush(): Promise<void> {
    await Promise.all(this.slots.map((slot) => slot.pending))
  }

  destroy(): void {
    this.disposed = true
    for (const slot of this.slots) slot.buffer.destroy()
    this.resolved?.destroy()
    this.queries?.destroy()
  }
}
