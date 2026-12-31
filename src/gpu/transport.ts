import { globals, type Stage, type Targets } from './frame'
import { transportShader } from './transportShader'

interface Field {
  raw: GPUTextureView
  normal: GPUTextureView
  pigment: GPUTextureView
  motion: GPUTextureView
  depth: GPUTextureView
  hdr: GPUTextureView
  bounce: GPUTexture
  guide: GPUTexture
  scene: GPUBindGroup
  history: GPUTexture[]
  samples: GPUBindGroup[]
  gather: GPURenderPassDescriptor
  resolve: GPURenderPassDescriptor[]
  write: number
}

export class Transport {
  private field?: Field
  private readonly nearest: GPUSampler

  private constructor(
    private readonly stage: Stage,
    private readonly sceneLayout: GPUBindGroupLayout,
    private readonly fieldLayout: GPUBindGroupLayout,
    private readonly gather: GPURenderPipeline,
    private readonly resolve: GPURenderPipeline,
  ) {
    this.nearest = stage.device.createSampler({
      label: 'Transport depth points',
      magFilter: 'nearest',
      minFilter: 'nearest',
    })
  }

  static async create(stage: Stage): Promise<Transport> {
    const { device } = stage
    const module = device.createShaderModule({
      label: 'Visible surface transport',
      code: globals + transportShader,
    })
    const visibility = GPUShaderStage.FRAGMENT
    const sceneLayout = device.createBindGroupLayout({
      label: 'Transport receivers',
      entries: [
        { binding: 0, visibility, texture: {} },
        { binding: 1, visibility, texture: {} },
        { binding: 2, visibility, texture: {} },
        { binding: 3, visibility, texture: { sampleType: 'depth' } },
        { binding: 4, visibility, sampler: { type: 'non-filtering' } },
      ],
    })
    const fieldLayout = device.createBindGroupLayout({
      label: 'Transport reconstruction',
      entries: [
        { binding: 0, visibility, texture: {} },
        { binding: 1, visibility, texture: { sampleType: 'uint' } },
        { binding: 2, visibility, texture: {} },
        { binding: 3, visibility, texture: {} },
      ],
    })
    const vertex = { module, entryPoint: 'transportVS' }
    const [gather, resolve] = await Promise.all([
      device.createRenderPipelineAsync({
        label: 'Local exchange and contact',
        layout: device.createPipelineLayout({ bindGroupLayouts: [stage.layout, sceneLayout] }),
        vertex,
        fragment: {
          module,
          entryPoint: 'gatherFS',
          targets: [{ format: 'rgba16float' }, { format: 'rg32uint' }],
        },
      }),
      device.createRenderPipelineAsync({
        label: 'Surface reconstruction and glossy rays',
        layout: device.createPipelineLayout({
          bindGroupLayouts: [stage.layout, sceneLayout, fieldLayout],
        }),
        vertex,
        fragment: {
          module,
          entryPoint: 'transportFS',
          targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }],
        },
      }),
    ])
    return new Transport(stage, sceneLayout, fieldLayout, gather, resolve)
  }

  private resize({ width, height, raw, normal, pigment, motion, depth, hdr }: Targets): Field {
    const { device } = this.stage
    const size = { width: Math.ceil(width / 2), height: Math.ceil(height / 2) }
    const texture = (label: string, format: GPUTextureFormat) =>
      device.createTexture({
        label,
        size,
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      })
    const bounce = texture('Incident radiance and occupied hemisphere', 'rgba16float')
    const guide = texture('Receiver normal, key and mirror blockage, axial depth', 'rg32uint')
    const light = bounce.createView()
    const surface = guide.createView()
    const scene = device.createBindGroup({
      label: 'Opaque surfaces',
      layout: this.sceneLayout,
      entries: [
        { binding: 0, resource: raw },
        { binding: 1, resource: normal },
        { binding: 2, resource: pigment },
        { binding: 3, resource: depth },
        { binding: 4, resource: this.nearest },
      ],
    })
    // Resolve before airborne particles, lamp sprites, bloom, grading and
    // HUD. None of those can leave trails in the opaque surface cache.
    const history = [0, 1].map(() =>
      device.createTexture({
        label: 'Opaque radiance and view depth',
        size: { width, height },
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      }),
    )
    const views = history.map((t) => t.createView())
    const samples = views.map((_, i) =>
      device.createBindGroup({
        label: 'Incident field and previous opaque frame',
        layout: this.fieldLayout,
        entries: [
          { binding: 0, resource: light },
          { binding: 1, resource: surface },
          { binding: 2, resource: views[1 - i] },
          { binding: 3, resource: motion },
        ],
      }),
    )
    return {
      raw,
      normal,
      pigment,
      motion,
      depth,
      hdr,
      bounce,
      guide,
      scene,
      samples,
      history,
      write: 0,
      gather: {
        label: 'Transport gather',
        colorAttachments: [
          { view: light, loadOp: 'clear', storeOp: 'store' },
          { view: surface, loadOp: 'clear', storeOp: 'store' },
        ],
      },
      resolve: views.map((view) => ({
        label: 'Transport resolve',
        colorAttachments: [
          { view: hdr, loadOp: 'clear', storeOp: 'store' },
          { view, loadOp: 'clear', storeOp: 'store' },
        ],
      })),
    }
  }

  encode(encoder: GPUCommandEncoder, targets: Targets): void {
    let field = this.field
    if (
      !field ||
      field.raw !== targets.raw ||
      field.normal !== targets.normal ||
      field.pigment !== targets.pigment ||
      field.motion !== targets.motion ||
      field.depth !== targets.depth ||
      field.hdr !== targets.hdr
    ) {
      this.destroy()
      this.field = field = this.resize(targets)
    }
    const stage = this.stage
    field.gather.timestampWrites = stage.stamp('transport.gather')
    const gather = encoder.beginRenderPass(field.gather)
    gather.setPipeline(this.gather)
    gather.setBindGroup(0, stage.group)
    gather.setBindGroup(1, field.scene)
    gather.draw(3)
    gather.end()

    const target = field.resolve[field.write]
    target.timestampWrites = stage.stamp('transport.resolve')
    const resolve = encoder.beginRenderPass(target)
    resolve.setPipeline(this.resolve)
    resolve.setBindGroup(0, stage.group)
    resolve.setBindGroup(1, field.scene)
    resolve.setBindGroup(2, field.samples[field.write])
    field.write = 1 - field.write
    resolve.draw(3)
    resolve.end()
    stage.stats.drawCalls += 2
    stage.stats.instances += 2
    stage.stats.triangles += 2
  }

  destroy(): void {
    this.field?.bounce.destroy()
    this.field?.guide.destroy()
    if (this.field) for (const t of this.field.history) t.destroy()
    this.field = undefined
  }
}
