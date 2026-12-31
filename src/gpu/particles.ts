import { ParticleKind } from '../core/scene'
import type { DrawFrame, GpuStats, ParticleQueue } from '../core/scene'
import { AirField } from './air'
import { beamLayout } from './beam'
import type { Stage, Targets } from './frame'
import {
  EXTINCTION_SIZE,
  FLECKS,
  PARTICLE_BYTES,
  PUFFS,
  SORT_BLOCK,
  SPRITE_BYTES,
  particleShader,
  simulationShader,
} from './particleShaders'

const CAPACITY = PUFFS + FLECKS
const BURST_WORDS = 16
const RUN_WORDS = 4
const ORDER_WORDS = 4 // FxOrder: source/merge/heat slot, draw word, volume pose or dust load and bed

// Compact submission: a span of surviving particles costs four words, plus
// the original queue record once on birth. Run 0 carries the dispatch limits.
class Submission {
  readonly runs = new Uint32Array((CAPACITY + 1) * RUN_WORDS)
  readonly births = new Uint32Array(CAPACITY * BURST_WORDS)
  runCount = 0
  birthCount = 0
}

// CPU bookkeeping is per burst, never a position, velocity or per-chip step.
// Allocate in event order, reclaiming against each birth time (not the
// presentation clock) so a long manual advance keeps the same survivors.
class BurstRing {
  private readonly first: Float64Array
  private readonly end: Float64Array
  private readonly expires: Float64Array
  private readonly request: Int32Array
  // Offset into the burst seed until upload, then its resident GPU slot.
  private readonly seedOffset: Uint32Array
  private readonly mask: number
  private front = 0
  private length = 0
  private cursor = 0
  private earliest = Infinity
  private repacked = false
  private page = 0

  constructor(
    private readonly capacity: number,
    private readonly outputBase: number,
  ) {
    this.mask = capacity - 1
    this.first = new Float64Array(capacity)
    this.end = new Float64Array(capacity)
    this.expires = new Float64Array(capacity)
    this.request = new Int32Array(capacity)
    this.seedOffset = new Uint32Array(capacity)
  }

  reset(): void {
    this.front = this.length = this.cursor = this.page = 0
    this.earliest = Infinity
    this.repacked = false
  }

  // A 17-second vent may straddle thousands of spent flame and dust
  // launches. Reclaim those holes before charging a live overwrite.
  // Multiple wraps before presentation need only one GPU page change.
  private repack(born: number): void {
    let live = 0
    this.cursor = 0
    this.earliest = Infinity
    for (let n = 0; n < this.length; n++) {
      const i = (this.front + n) & this.mask
      const expiry = this.expires[i]
      if (expiry <= born) continue
      const j = (this.front + live++) & this.mask
      const size = this.end[i] - this.first[i]
      this.first[j] = this.cursor
      this.cursor += size
      this.end[j] = this.cursor
      this.expires[j] = expiry
      this.request[j] = this.request[i]
      this.seedOffset[j] = this.seedOffset[i]
      this.earliest = Math.min(this.earliest, expiry)
    }
    this.length = live
    this.repacked = true
  }

  append(offset: number, requested: number, born: number, life: number, stats: GpuStats): void {
    const accepted = Math.min(requested, this.capacity)
    stats.droppedSpawns += requested - accepted
    let oldest = this.cursor + accepted - this.capacity
    while (this.length) {
      const i = this.front
      const alive = this.expires[i] > born
      if (alive && this.first[i] < oldest) {
        if (this.outputBase === 0 && this.earliest <= born) {
          this.repack(born)
          oldest = this.cursor + accepted - this.capacity
          continue
        }
        const overwritten = Math.min(oldest, this.end[i]) - this.first[i]
        stats.droppedSpawns += overwritten
        this.first[i] += overwritten
        this.seedOffset[i] += overwritten
      }
      if (alive && this.first[i] < this.end[i]) break
      this.front = (i + 1) & this.mask
      this.length--
    }
    const i = (this.front + this.length++) & this.mask
    this.first[i] = this.cursor
    this.cursor += accepted
    this.end[i] = this.cursor
    this.expires[i] = Math.fround(born + life)
    this.earliest = Math.min(this.earliest, this.expires[i])
    this.request[i] = offset
    this.seedOffset[i] = 0
  }

  collect(time: number, words: Uint32Array, out: Submission): number {
    if (this.repacked) this.page = CAPACITY - this.page
    let count = 0
    for (let n = 0; n < this.length; n++) {
      const i = (this.front + n) & this.mask
      if (this.expires[i] <= time) continue
      const source = this.request[i]
      let birth = 0
      if (source >= 0) {
        const dst = out.birthCount * BURST_WORDS
        for (let j = 0; j < BURST_WORDS; j++) out.births[dst + j] = words[source + j]
        out.births[dst + 10] += this.seedOffset[i]
        birth = ++out.birthCount
        this.request[i] = -1
      } else if (this.repacked) {
        // High bit marks an old-page span, never a new launch.
        birth = 0x80000000 | (this.seedOffset[i] & this.mask)
      }
      const dst = ++out.runCount * RUN_WORDS
      const size = this.end[i] - this.first[i]
      const slot = this.first[i] & this.mask
      this.seedOffset[i] = slot
      out.runs[dst] = this.page + slot
      out.runs[dst + 1] = size
      out.runs[dst + 2] = this.outputBase + count
      out.runs[dst + 3] = birth
      count += size
    }
    this.repacked = false
    if (!count) {
      this.length = 0
      this.earliest = Infinity
    }
    return count
  }
}

interface Pipelines {
  simulation: GPUComputePipeline
  sort: GPUComputePipeline
  merge: GPUComputePipeline
  illuminate: GPUComputePipeline
  extinction: GPURenderPipeline
  plume: GPURenderPipeline
  resolve: GPURenderPipeline
  fleck: GPURenderPipeline
  beam: GPURenderPipeline
}

interface Layers {
  depth: GPUTextureView
  normal: GPUTextureView
  raw: GPUTextureView
  pigment: GPUTextureView
  hdr: GPUTextureView
  mist: GPUTexture
  moment: GPUTexture
  color: GPUTextureView
  distance: GPUTextureView
  plumeGroup: GPUBindGroup
  fullGroup: GPUBindGroup
  plumePass: GPURenderPassDescriptor
  resolvePass: GPURenderPassDescriptor
  dirty: boolean
}

const over: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
const blend: GPUBlendState = { color: over, alpha: over }
const hdr: GPUColorTargetState = { format: 'rgba16float', blend }
// Opaque shading starts HDR alpha at one. Preserve the fraction of that
// receiver reaching the lens, so contact shading cannot imprint its depth
// edges on intervening smoke. Additive sparks and beams have zero coverage.
const scene: GPUColorTargetState = {
  format: hdr.format,
  blend: { color: over, alpha: { srcFactor: 'zero', dstFactor: 'one-minus-src-alpha' } },
}
// Opacity-weighted depth and half path length through the visible plume.
const moment: GPUColorTargetState = { format: 'rg16float', blend }
const add: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one' }
const opticalDepth: GPUColorTargetState = {
  format: 'rgba16float',
  blend: { color: add, alpha: add },
}

async function makePipelines(stage: Stage): Promise<Pipelines> {
  const { device } = stage
  const simulation = device.createShaderModule({
    label: 'FX flight and ordering',
    code: simulationShader,
  })
  const material = device.createShaderModule({ label: 'FX materials', code: particleShader })
  const layout = (entries: GPUBindGroupLayoutEntry[]) =>
    device.createPipelineLayout({
      bindGroupLayouts: [stage.layout, device.createBindGroupLayout({ entries })],
    })
  const computeLayout = layout(
    Array.from({ length: 6 }, (_, binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: binding === 5 ? 'uniform' : binding < 2 ? 'read-only-storage' : 'storage' },
    })),
  )
  const sprite: GPUBindGroupLayoutEntry = {
    binding: 0,
    visibility: GPUShaderStage.VERTEX,
    buffer: { type: 'read-only-storage' },
  }
  const ordered: GPUBindGroupLayoutEntry[] = [sprite, { ...sprite, binding: 1 }]
  const shared: GPUBindGroupLayoutEntry[] = [
    ...ordered,
    {
      binding: 2,
      visibility: GPUShaderStage.FRAGMENT | GPUShaderStage.VERTEX,
      texture: { sampleType: 'depth' },
    },
    { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
  ]
  const plumeLayout = layout(shared)
  const fullLayout = layout([
    ...shared,
    { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    { binding: 8, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'float' } },
  ])
  const compute = (entryPoint: string) =>
    device.createComputePipelineAsync({
      label: entryPoint,
      layout: computeLayout,
      compute: { module: simulation, entryPoint },
    })
  const render = (
    name: string,
    pipelineLayout: GPUPipelineLayout,
    targets: GPUColorTargetState[],
    buffers?: GPUVertexBufferLayout[],
  ) =>
    device.createRenderPipelineAsync({
      label: name,
      layout: pipelineLayout,
      vertex: { module: material, entryPoint: name + 'Vertex', buffers },
      fragment: { module: material, entryPoint: name + 'Fragment', targets },
      primitive: { topology: 'triangle-strip' },
    })
  const [advance, sort, merge, illuminate, extinction, plume, resolve, fleck, beam] =
    await Promise.all([
      compute('fxAdvance'),
      compute('fxSort'),
      compute('fxMerge'),
      compute('fxIlluminate'),
      render('extinction', layout(ordered), [opticalDepth, opticalDepth]),
      render('puff', plumeLayout, [hdr, moment]),
      render('resolve', fullLayout, [scene]),
      render('fleck', fullLayout, [scene]),
      render('beam', fullLayout, [scene], [beamLayout]),
    ])
  return { simulation: advance, sort, merge, illuminate, extinction, plume, resolve, fleck, beam }
}

export class Particles {
  private readonly puffs = new BurstRing(PUFFS, 0)
  private readonly flecks = new BurstRing(FLECKS, PUFFS)
  private readonly submission = new Submission()
  private readonly air = new AirField()
  private readonly sources: GPUBuffer
  private readonly runs: GPUBuffer
  private readonly launches: GPUBuffer
  private readonly pool: GPUBuffer
  private readonly sprites: GPUBuffer
  private readonly order: GPUBuffer
  private readonly simulationGroup: GPUBindGroup
  private readonly extinctionGroup: GPUBindGroup
  private readonly extinction: GPUTexture
  private readonly sunlight: GPUTextureView
  private readonly extinctionPass: GPURenderPassDescriptor
  private readonly flightPass: GPUComputePassDescriptor = { label: 'FX flight and sorting' }
  private beams?: GPUBuffer
  private layers?: Layers
  private previous?: DrawFrame
  private time = 0

  static async create(stage: Stage): Promise<Particles> {
    return new Particles(stage, await makePipelines(stage))
  }

  private constructor(
    private readonly stage: Stage,
    private readonly pipelines: Pipelines,
  ) {
    const { device } = stage
    const storage = (label: string, size: number, upload = false) =>
      device.createBuffer({
        label,
        size,
        usage: GPUBufferUsage.STORAGE | (upload ? GPUBufferUsage.COPY_DST : 0),
      })
    this.runs = storage('FX live spans', this.submission.runs.byteLength, true)
    this.launches = storage('FX launches', this.submission.births.byteLength, true)
    this.sources = device.createBuffer({
      label: 'FX moving air',
      size: this.air.data.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    // The compacted puff page follows the native pool. No staging copy,
    // additional binding, or per-frame movement of persistent launches.
    this.pool = storage('FX persistent particles', (CAPACITY + PUFFS) * PARTICLE_BYTES)
    this.sprites = storage('FX posed sprites', CAPACITY * SPRITE_BYTES)
    this.order = storage('FX volume order and wakes', PUFFS * ORDER_WORDS * 4)
    // Eight cumulative optical depths in the middle sun cascade. Fixed
    // world resolution: independent of window size and the camera's zoom.
    this.extinction = device.createTexture({
      label: 'Plume optical depth',
      size: [EXTINCTION_SIZE, EXTINCTION_SIZE, 2],
      format: opticalDepth.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    this.sunlight = this.extinction.createView({ dimension: '2d-array' })
    this.extinctionPass = {
      label: 'FX sun extinction',
      colorAttachments: [0, 1].map((baseArrayLayer): GPURenderPassColorAttachment => ({
        view: this.extinction.createView({ dimension: '2d', baseArrayLayer, arrayLayerCount: 1 }),
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: [0, 0, 0, 0],
      })),
    }
    this.extinctionGroup = device.createBindGroup({
      layout: pipelines.extinction.getBindGroupLayout(1),
      entries: [
        { binding: 0, resource: { buffer: this.sprites } },
        { binding: 1, resource: { buffer: this.order } },
      ],
    })
    this.simulationGroup = device.createBindGroup({
      layout: pipelines.simulation.getBindGroupLayout(1),
      entries: [this.runs, this.launches, this.pool, this.sprites, this.order, this.sources].map(
        (buffer, binding) => ({ binding, resource: { buffer } }),
      ),
    })
  }

  private targets(t: Targets): Layers {
    const { device } = this.stage
    const width = Math.ceil(t.width / 2)
    const height = Math.ceil(t.height / 2)
    let layers = this.layers
    if (layers && (layers.mist.width !== width || layers.mist.height !== height)) {
      layers.mist.destroy()
      layers.moment.destroy()
      layers = undefined
    }
    if (
      layers &&
      layers.depth === t.depth &&
      layers.normal === t.normal &&
      layers.raw === t.raw &&
      layers.hdr === t.hdr &&
      layers.pigment === t.pigment
    ) {
      return layers
    }
    const texture = (label: string, format: GPUTextureFormat) =>
      device.createTexture({
        label,
        format,
        size: [width, height],
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
    const mist = layers?.mist ?? texture('FX volume', 'rgba16float')
    const path = layers?.moment ?? texture('FX volume depth and extent', moment.format)
    const color = layers?.color ?? mist.createView()
    const distance = layers?.distance ?? path.createView()
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: this.sprites } },
      { binding: 1, resource: { buffer: this.order } },
      { binding: 2, resource: t.depth },
      { binding: 5, resource: this.sunlight },
    ]
    const plumeGroup = device.createBindGroup({
      layout: this.pipelines.plume.getBindGroupLayout(1),
      entries,
    })
    const fullGroup = device.createBindGroup({
      layout: this.pipelines.resolve.getBindGroupLayout(1),
      entries: [
        ...entries,
        { binding: 3, resource: color },
        { binding: 4, resource: distance },
        { binding: 6, resource: t.pigment },
        { binding: 7, resource: t.raw },
        { binding: 8, resource: t.normal },
      ],
    })
    this.layers = {
      depth: t.depth,
      normal: t.normal,
      raw: t.raw,
      pigment: t.pigment,
      hdr: t.hdr,
      mist,
      moment: path,
      color,
      distance,
      plumeGroup,
      fullGroup,
      plumePass: {
        label: 'FX half-resolution volumes',
        colorAttachments: [
          { view: color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: distance, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
      },
      resolvePass: {
        label: 'FX resolve, shards and beams',
        colorAttachments: [{ view: t.hdr, loadOp: 'load', storeOp: 'store' }],
      },
      dirty: layers?.dirty ?? false,
    }
    return this.layers
  }

  private consume(queue: ParticleQueue, time: number): void {
    this.air.expire(time)
    const n = queue.drain()
    const data = queue.data
    const words = queue.words
    const stats = this.stage.stats
    for (let i = 0; i < n * BURST_WORDS; i += BURST_WORDS) {
      const kind = words[i + 8]
      const count = words[i + 9]
      if (!count) continue
      if (kind === ParticleKind.Sweep || kind === ParticleKind.Airburst) {
        this.air.append(queue, i, time)
        continue
      }
      if (kind === ParticleKind.ShockRing || kind === ParticleKind.Pressure || kind === ParticleKind.Soot)
        this.air.append(queue, i, time)
      // Pressure is an additive surface, not a sorted volume. Its shell
      // samples the same depth and mist moments as the native-res streaks.
      const native =
        (kind >= ParticleKind.Spray && kind <= ParticleKind.Glass) ||
        kind === ParticleKind.Pressure || kind === ParticleKind.Tread
      const ring = native ? this.flecks : this.puffs
      ring.append(i, count, data[i + 12], data[i + 14], stats)
    }
    this.submission.runCount = this.submission.birthCount = 0
  }

  private advance(encoder: GPUCommandEncoder, puffs: number, flecks: number): void {
    const { device, stats, group } = this.stage
    const batch = this.submission
    batch.runs[0] = puffs
    batch.runs[1] = this.air.count
    batch.runs[2] = batch.runCount
    batch.runs[3] = puffs + flecks
    if (puffs && this.air.count && this.air.dirty) {
      device.queue.writeBuffer(this.sources, 0, this.air.data, 0, this.air.words)
      stats.uploadBytes += this.air.words * 4
      this.air.dirty = false
    }
    const runWords = (batch.runCount + 1) * RUN_WORDS
    const birthWords = batch.birthCount * BURST_WORDS
    device.queue.writeBuffer(this.runs, 0, batch.runs, 0, runWords)
    if (birthWords) device.queue.writeBuffer(this.launches, 0, batch.births, 0, birthWords)
    stats.uploadBytes += (runWords + birthWords) * 4
    this.flightPass.timestampWrites = this.stage.stamp('fx.sim')
    const pass = encoder.beginComputePass(this.flightPass)
    pass.setPipeline(this.pipelines.simulation)
    pass.setBindGroup(0, group)
    pass.setBindGroup(1, this.simulationGroup)
    pass.dispatchWorkgroups(Math.ceil((puffs + flecks) / 64))
    if (puffs) {
      pass.setPipeline(this.pipelines.sort)
      pass.dispatchWorkgroups(Math.ceil(puffs / SORT_BLOCK))
      if (puffs > SORT_BLOCK) {
        pass.setPipeline(this.pipelines.merge)
        pass.dispatchWorkgroups(Math.ceil(puffs / 256))
      }
      pass.setPipeline(this.pipelines.illuminate)
      pass.dispatchWorkgroups(1)
    }
    pass.end()
  }

  reset(): void {
    this.previous = undefined
  }

  encode(frame: DrawFrame, encoder: GPUCommandEncoder, targets: Targets): void {
    const { stats, device, group } = this.stage
    if (frame !== this.previous || frame.time < this.time) {
      // A new run invalidates every span, not the physical GPU allocation.
      this.puffs.reset()
      this.flecks.reset()
      this.air.count = 0
      this.previous = frame
    }
    this.time = frame.time
    const time = Math.fround(frame.time)
    this.consume(frame.particles, time)
    const puffs = this.puffs.collect(time, frame.particles.words, this.submission)
    const flecks = this.flecks.collect(time, frame.particles.words, this.submission)
    const beams = frame.beams.count
    if (!puffs && !flecks && !beams) return
    stats.particles += puffs + flecks
    if (this.submission.runCount) this.advance(encoder, puffs, flecks)
    if (beams) {
      const words = beams * frame.beams.stride
      const bytes = words * 4
      if (!this.beams || this.beams.size < bytes) {
        this.beams?.destroy()
        this.beams = device.createBuffer({
          label: 'Cutting beams',
          size: frame.beams.words.byteLength,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.VERTEX,
        })
      }
      device.queue.writeBuffer(this.beams, 0, frame.beams.words, 0, words)
      stats.uploadBytes += bytes
    }

    // No depth attachment in either pass: both sample the shared opaque Z.
    const layers = this.targets(targets)
    if (puffs) {
      this.extinctionPass.timestampWrites = this.stage.stamp('fx.extinction')
      const light = encoder.beginRenderPass(this.extinctionPass)
      light.setPipeline(this.pipelines.extinction)
      light.setBindGroup(0, group)
      light.setBindGroup(1, this.extinctionGroup)
      light.draw(4, puffs)
      light.end()
      stats.drawCalls++
      stats.instances += puffs
      stats.triangles += puffs * 2
    }
    if (puffs || layers.dirty) {
      layers.plumePass.timestampWrites = this.stage.stamp('fx.plumes')
      const pass = encoder.beginRenderPass(layers.plumePass)
      if (puffs) {
        pass.setPipeline(this.pipelines.plume)
        pass.setBindGroup(0, group)
        pass.setBindGroup(1, layers.plumeGroup)
        pass.draw(4, puffs)
        stats.drawCalls++
      }
      pass.end()
      layers.dirty = puffs > 0
    }
    layers.resolvePass.timestampWrites = this.stage.stamp('fx.compose')
    const pass = encoder.beginRenderPass(layers.resolvePass)
    pass.setBindGroup(0, group)
    pass.setBindGroup(1, layers.fullGroup)
    if (puffs) {
      pass.setPipeline(this.pipelines.resolve)
      pass.draw(4)
      stats.drawCalls++
    }
    if (flecks) {
      pass.setPipeline(this.pipelines.fleck)
      pass.draw(4, flecks)
      stats.drawCalls++
    }
    if (beams) {
      pass.setPipeline(this.pipelines.beam)
      pass.setVertexBuffer(0, this.beams!)
      pass.draw(4, beams)
      stats.drawCalls++
    }
    pass.end()
    stats.instances += puffs + flecks + beams
    stats.triangles += 2 * (puffs + flecks + beams + (puffs ? 1 : 0))
  }

  destroy(): void {
    this.runs.destroy()
    this.launches.destroy()
    this.pool.destroy()
    this.sprites.destroy()
    this.order.destroy()
    this.extinction.destroy()
    this.beams?.destroy()
    this.layers?.mist.destroy()
    this.layers?.moment.destroy()
  }
}
