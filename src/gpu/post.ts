import { INSTANCE_WORDS, Material, Shape, type Batch, type DrawFrame, type Lamp } from '../core/scene'
import { globals } from './frame'
import type { Stage, Targets } from './frame'
import { grade } from './grade'
import { meter } from './meter'

const lampWords = 8
const drops = 16384
const irisBytes = 48 // Iris: exposure and EV, then aligned eye/time and direction/FOV

// Pack the narrow axis of a fixed lens in world XZ. An overhead reflector
// throws along that axis; a vertical lightbox emits out of its front face.
// The two flags and direction share one snorm8x4 attribute. Keep beacons,
// traffic signals and round quay lanterns on their own distribution.
function lampOptic(data: Float32Array, i: number): number {
  const x = data[i + 4],
    y = data[i + 5],
    z = data[i + 6]
  const thin = Math.min(x, z)
  const long = Math.max(x, z)
  const head = data[i + 1] > 5 && y * 2 < thin && long > 1.5 * thin
  const panel = data[i + 1] < 4 && long > 0.4 && thin < 0.65 * y && thin < 0.25 * long
  if (!head && !panel) return 0
  const q = data[i + 9]
  const c = 1 - 2 * q * q
  const s = -2 * q * data[i + 11]
  const u = Math.round(127 * (x < z ? c : -s))
  const v = Math.round(127 * (x < z ? s : c))
  return (u & 255) | ((v & 255) << 8) | (head ? 0x007f0000 : 0x7f000000)
}

// The weather is installed just after scenery, before the simulation appends
// buildings, parked debris and traffic. Index practicals once, not when a
// batch is dirtied by the loss of a single bench or bollard. Fixture releases
// preserve offsets and clear emission together with the lens dimensions.
export function registerLamps(frame: DrawFrame): void {
  const lamps: Lamp[] = []
  const grid = frame.terrain
  const maxX = grid ? grid.x + (grid.cols - 1) * grid.step : Infinity
  const maxZ = grid ? grid.z + (grid.rows - 1) * grid.step : Infinity
  for (let slot = 0; slot < frame.retained.length; slot++) {
    const { data, words, count } = frame.retained[slot]
    for (let i = 0; i < count * INSTANCE_WORDS; i += INSTANCE_WORDS) {
      if (data[i + 3] < 1 || data[i + 1] < 0.5 || data[i + 1] > 30) continue
      const material = (words[i + 7] >>> 24) & 15
      if (material !== Material.Glass && material !== Material.Paint) continue
      const span = Math.max(data[i + 4], data[i + 5], data[i + 6])
      if (span > 1.6) continue
      if (grid) {
        const x = data[i],
          z = data[i + 2]
        if (x < grid.x || x > maxX || z < grid.z || z > maxZ) continue
      }
      const optic =
        frame.sky.night &&
        material === Material.Paint &&
        words[i + 7] >>> 28 === Shape.Box &&
        data[i + 8] === 0 &&
        data[i + 10] === 0
          ? lampOptic(data, i)
          : 0
      const radius = Math.min(26, 4 + 11 * span + 0.74 * data[i + 1])
      lamps.push({ slot, offset: i, radius, optic })
    }
  }
  if (lamps.length) frame.lamps = lamps
}

interface Pass {
  label: string
  pipeline: GPURenderPipeline
  inputs: GPUBindGroup
  descriptor: GPURenderPassDescriptor
}

interface Chain {
  hdr: GPUTextureView
  depth: GPUTextureView
  pyramid: GPUTexture
  meterInput: GPUBindGroup
  passes: Pass[]
  display: GPURenderPassColorAttachment
  depthInput: GPUBindGroup
  practicals: GPURenderPassDescriptor
}

export class Post {
  private chain?: Chain
  private readonly sampler: GPUSampler
  private readonly iris: GPUBuffer
  private readonly meterPass: GPUComputePassDescriptor = { label: 'Eye adaptation' }
  private previous?: DrawFrame
  private lampRevisions = new Int32Array(0)
  private lampBuffer?: GPUBuffer
  private lampData = new Float32Array(0)
  private lampBits = new Uint32Array(this.lampData.buffer)

  private constructor(
    private readonly stage: Stage,
    private readonly meterLayout: GPUBindGroupLayout,
    private readonly adapt: GPUComputePipeline,
    private readonly filterLayout: GPUBindGroupLayout,
    private readonly lensLayout: GPUBindGroupLayout,
    private readonly depthLayout: GPUBindGroupLayout,
    private readonly lampPipeline: GPURenderPipeline,
    private readonly glintPipeline: GPURenderPipeline,
    private readonly rainPipeline: GPURenderPipeline,
    private readonly extract: GPURenderPipeline,
    private readonly reduce: GPURenderPipeline,
    private readonly expand: GPURenderPipeline,
    private readonly present: GPURenderPipeline,
  ) {
    this.iris = stage.device.createBuffer({
      label: 'Metered exposure and previous view',
      size: irisBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.sampler = stage.device.createSampler({
      label: 'Lens clamp',
      minFilter: 'linear',
      magFilter: 'linear',
    })
  }

  static async create(stage: Stage): Promise<Post> {
    const { device, format } = stage
    const module = device.createShaderModule({ label: 'Lens', code: globals + grade })
    const fragment = GPUShaderStage.FRAGMENT
    const both = fragment | GPUShaderStage.VERTEX
    const sampler = { binding: 1, visibility: fragment, sampler: {} }
    const compute = GPUShaderStage.COMPUTE
    const meterLayout = device.createBindGroupLayout({
      label: 'HDR metering',
      entries: [
        { binding: 0, visibility: compute, texture: {} },
        { binding: 1, visibility: compute, buffer: { type: 'storage', minBindingSize: irisBytes } },
      ],
    })
    const exposure = { binding: 4, visibility: fragment, buffer: { minBindingSize: 4 } }
    const filterLayout = device.createBindGroupLayout({
      label: 'Bloom inputs',
      entries: [{ binding: 0, visibility: fragment, texture: {} }, sampler, exposure],
    })
    const lensLayout = device.createBindGroupLayout({
      label: 'Lens inputs',
      entries: [
        { binding: 0, visibility: both, texture: {} },
        sampler,
        { binding: 2, visibility: fragment, texture: {} },
        { binding: 3, visibility: both, texture: { sampleType: 'depth' } },
        exposure,
      ],
    })
    const depthLayout = device.createBindGroupLayout({
      label: 'Light receivers',
      entries: [
        { binding: 0, visibility: fragment, texture: {} },
        { binding: 3, visibility: fragment, texture: { sampleType: 'depth' } },
        { binding: 5, visibility: fragment, texture: {} },
        { binding: 6, visibility: fragment, texture: {} },
      ],
    })
    const lightLayout = device.createPipelineLayout({
      bindGroupLayouts: [stage.layout, depthLayout],
    })
    const practical = (kind: 'lamp' | 'glint' | 'rain', label: string) => {
      const lamp = kind !== 'rain'
      return device.createRenderPipelineAsync({
        label,
        layout: lightLayout,
        vertex: {
          module,
          entryPoint: `${kind}VS`,
          buffers: lamp
            ? [
                {
                  arrayStride: lampWords * 4,
                  stepMode: 'instance',
                  attributes: [
                    { shaderLocation: 0, offset: 0, format: 'float32x4' },
                    { shaderLocation: 1, offset: 16, format: 'uint32' },
                    { shaderLocation: 2, offset: 20, format: 'float32' },
                    { shaderLocation: 3, offset: 24, format: 'float32' },
                    { shaderLocation: 4, offset: 28, format: 'snorm8x4' },
                  ],
                },
              ]
            : [],
        },
        primitive: { topology: 'triangle-strip' },
        fragment: {
          module,
          entryPoint: `${kind}FS`,
          targets: [
            {
              format: 'rgba16float',
              writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
              // A plume attenuates the road underneath it, not the raindrops
              // in front of the lens. Leave its stored transmission intact.
              blend: {
                color: { srcFactor: lamp ? 'dst-alpha' : 'one', dstFactor: 'one' },
                alpha: {},
              },
            },
          ],
        },
      })
    }
    const layout = device.createPipelineLayout({ bindGroupLayouts: [stage.layout, filterLayout] })
    const filter = (entryPoint: string, blend?: GPUBlendState) =>
      device.createRenderPipelineAsync({
        label: entryPoint,
        layout,
        vertex: { module, entryPoint: 'screenVS' },
        fragment: { module, entryPoint, targets: [{ format: 'rgba16float', blend }] },
      })
    const [adapt, lamp, glint, rain, extract, reduce, expand, present] = await Promise.all([
      device.createComputePipelineAsync({
        label: 'Eye adaptation',
        layout: device.createPipelineLayout({ bindGroupLayouts: [stage.layout, meterLayout] }),
        compute: {
          module: device.createShaderModule({ label: 'Log luminance', code: globals + meter }),
          entryPoint: 'adapt',
        },
      }),
      practical('lamp', 'Street and quay pools'),
      practical('glint', 'Waterborne lamp images'),
      practical('rain', 'Wind-driven rain'),
      filter('extractBloom'),
      filter('reduceBloom'),
      filter('expandBloom', { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: {} }),
      device.createRenderPipelineAsync({
        label: 'HDR resolve',
        layout: device.createPipelineLayout({ bindGroupLayouts: [stage.layout, lensLayout] }),
        vertex: { module, entryPoint: 'lensVS' },
        fragment: {
          module,
          entryPoint: 'present',
          constants: { hardwareTransfer: Number(format.endsWith('-srgb')) },
          targets: [{ format }],
        },
      }),
    ])
    return new Post(
      stage,
      meterLayout,
      adapt,
      filterLayout,
      lensLayout,
      depthLayout,
      lamp,
      glint,
      rain,
      extract,
      reduce,
      expand,
      present,
    )
  }

  private resize({ width, height, hdr, depth, raw, normal, pigment, output }: Targets): Chain {
    const { device } = this.stage
    const w = Math.ceil(width / 2)
    const h = Math.ceil(height / 2)
    const iris = { buffer: this.iris }
    const meterInput = device.createBindGroup({
      label: 'Live HDR and iris',
      layout: this.meterLayout,
      entries: [
        { binding: 0, resource: hdr },
        { binding: 1, resource: iris },
      ],
    })
    const exposure = { binding: 4, resource: iris }
    // Keep the broadest scatter lobe at a similar angle across resolutions.
    // At 1080p the final level is 15 × 8; all levels share the same texture.
    const levels = Math.max(1, 1 + Math.round(Math.log2(h / 8)))
    const pyramid = device.createTexture({
      label: 'Bloom pyramid',
      size: [w, h],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      mipLevelCount: levels,
    })
    // Each pass samples just one disjoint subresource. On the way back up,
    // blend into the stored fine level rather than copying it to a second chain.
    const mips: GPUTextureView[] = []
    const inputs: GPUBindGroup[] = []
    const sampler = { binding: 1, resource: this.sampler }
    const source = (view: GPUTextureView) =>
      device.createBindGroup({
        layout: this.filterLayout,
        entries: [{ binding: 0, resource: view }, sampler, exposure],
      })
    const passes: Pass[] = []
    const add = (
      label: string,
      pipeline: GPURenderPipeline,
      inputs: GPUBindGroup,
      view: GPUTextureView,
    ) => {
      const attachment: GPURenderPassColorAttachment = {
        view,
        storeOp: 'store',
        loadOp: pipeline === this.expand ? 'load' : 'clear',
      }
      passes.push({
        label,
        pipeline,
        inputs,
        descriptor: { label, colorAttachments: [attachment] },
      })
      return attachment
    }
    for (let i = 0; i < levels; i++) {
      mips.push(pyramid.createView({ baseMipLevel: i, mipLevelCount: 1 }))
      if (levels > 1) inputs.push(source(mips[i]))
      add(
        `bloom.down${i}`,
        i ? this.reduce : this.extract,
        i ? inputs[i - 1] : source(hdr),
        mips[i],
      )
    }
    for (let i = levels - 1; i > 0; i--) {
      add(`bloom.up${i}`, this.expand, inputs[i], mips[i - 1])
    }
    const lens = device.createBindGroup({
      label: 'Lens',
      layout: this.lensLayout,
      entries: [
        { binding: 0, resource: hdr },
        sampler,
        { binding: 2, resource: mips[0] },
        { binding: 3, resource: depth },
        exposure,
      ],
    })
    const display = add('present', this.present, lens, output)
    const depthInput = device.createBindGroup({
      layout: this.depthLayout,
      entries: [
        { binding: 0, resource: raw },
        { binding: 3, resource: depth },
        { binding: 5, resource: normal },
        { binding: 6, resource: pigment },
      ],
    })
    const practicals: GPURenderPassDescriptor = {
      label: 'Local illumination and rain',
      colorAttachments: [{ view: hdr, loadOp: 'load', storeOp: 'store' }],
    }
    return { hdr, depth, pyramid, meterInput, passes, display, depthInput, practicals }
  }

  private updateLamps(lamps: readonly Lamp[], batches: Batch[], fresh: boolean): GPUBuffer {
    const { device, stats } = this.stage
    const size = lamps.length * lampWords
    if (!this.lampBuffer || this.lampData.length < size) {
      this.lampBuffer?.destroy()
      this.lampData = new Float32Array(size)
      this.lampBits = new Uint32Array(this.lampData.buffer)
      this.lampRevisions = new Int32Array(lamps.length)
      fresh = true
      this.lampBuffer = device.createBuffer({
        label: 'Retained lamp lenses',
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        size: this.lampData.byteLength,
      })
    }
    const dst = this.lampData
    let first = size
    let end = 0
    for (let j = 0; j < lamps.length; j++) {
      const lens = lamps[j]
      const { slot, offset } = lens
      const batch = batches[slot]
      const revision = batch.visible ? batch.revision : -1
      if (!fresh && this.lampRevisions[j] === revision) continue
      this.lampRevisions[j] = revision
      const i = j * lampWords
      const src = batch.data
      dst[i] = src[offset]
      dst[i + 1] = src[offset + 1]
      dst[i + 2] = src[offset + 2]
      dst[i + 3] = lens.radius
      this.lampBits[i + 4] = batch.words[offset + 7]
      dst[i + 5] = batch.visible && offset < batch.count * INSTANCE_WORDS ? src[offset + 3] : 0
      // Mean projected area of the lens box, independent of its spill radius.
      const x = src[offset + 4],
        y = src[offset + 5],
        z = src[offset + 6]
      dst[i + 6] = 0.5 * (x * y + y * z + z * x)
      this.lampBits[i + 7] = lens.optic
      first = Math.min(first, i)
      end = i + lampWords
    }
    if (end > first) {
      device.queue.writeBuffer(this.lampBuffer, first * 4, dst.buffer, first * 4, (end - first) * 4)
      stats.uploadBytes += (end - first) * 4
    }
    return this.lampBuffer
  }

  reset(): void {
    this.previous = undefined
  }

  encode(frame: DrawFrame, encoder: GPUCommandEncoder, targets: Targets): void {
    const stage = this.stage
    let chain = this.chain
    if (!chain || chain.hdr !== targets.hdr || chain.depth !== targets.depth) {
      chain?.pyramid.destroy()
      this.chain = chain = this.resize(targets)
    }
    chain.display.view = targets.output
    const lamps = frame.lamps
    if (lamps || frame.sky.rain) {
      chain.practicals.timestampWrites = stage.stamp('practicals')
      const pass = encoder.beginRenderPass(chain.practicals)
      pass.setBindGroup(0, stage.group)
      pass.setBindGroup(1, chain.depthInput)
      if (lamps) {
        pass.setPipeline(this.lampPipeline)
        pass.setVertexBuffer(0, this.updateLamps(lamps, frame.retained, this.previous !== frame))
        pass.draw(4, lamps.length)
        stage.stats.drawCalls++
        stage.stats.instances += lamps.length
        stage.stats.triangles += 2 * lamps.length
        const sea = frame.water[0]
        if (sea && frame.camera.eye.y > sea.y) {
          pass.setPipeline(this.glintPipeline)
          pass.draw(4, lamps.length)
          stage.stats.drawCalls++
          stage.stats.instances += lamps.length
          stage.stats.triangles += 2 * lamps.length
        }
      }
      if (frame.sky.rain) {
        pass.setPipeline(this.rainPipeline)
        pass.draw(4, drops)
        stage.stats.drawCalls++
        stage.stats.instances += drops
        stage.stats.triangles += 2 * drops
      }
      pass.end()
    }
    // A restart can reuse both simulation time and camera pose. Keep the
    // buffer across resizes, but never carry an exposure between runs.
    if (frame !== this.previous) {
      encoder.clearBuffer(this.iris)
      this.previous = frame
    }
    this.meterPass.timestampWrites = stage.stamp('meter')
    const adapt = encoder.beginComputePass(this.meterPass)
    adapt.setPipeline(this.adapt)
    adapt.setBindGroup(0, stage.group)
    adapt.setBindGroup(1, chain.meterInput)
    adapt.dispatchWorkgroups(1)
    adapt.end()

    const passes = chain.passes
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i]
      p.descriptor.timestampWrites = stage.stamp(p.label)
      const pass = encoder.beginRenderPass(p.descriptor)
      pass.setPipeline(p.pipeline)
      pass.setBindGroup(0, stage.group)
      pass.setBindGroup(1, p.inputs)
      pass.draw(3)
      pass.end()
    }
    stage.stats.drawCalls += passes.length
    stage.stats.instances += passes.length
    stage.stats.triangles += passes.length
  }

  destroy(): void {
    this.iris.destroy()
    this.reset()
    this.lampBuffer?.destroy()
    this.lampBuffer = undefined
    this.chain?.pyramid.destroy()
    this.chain = undefined
  }
}
