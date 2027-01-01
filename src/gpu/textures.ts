import { sceneTargets, type Targets } from './frame'
import { albedoPacker } from './block-pack'

// Aggregate and fissure are metric resamples of Poly Haven CC0 scans:
// asphalt_07 (Charlotte Baglioni) and aerial_asphalt_01 (Rob Tuytel).
const LAYERS = [
  'concrete', 'road', 'earth', 'ruin', 'leaf', 'roof', 'soot', 'dust', 'flame',
  'botany', 'fascia', 'dermis', 'aggregate', 'fissure', 'rooms',
]

// Disc-free square-root radiance, Poly Haven CC0. ingwe_beach_sunny and
// fransmanshoek_hill (Dario Barresi, Jenelle van Heerden); industrial_sunset_puresky
// and citrus_orchard_road (Sergej Majboroda, Jarod Guest, Dimitrios Savva);
// kloppenheim_07 and aristea_wreck (Greg Zaal).
const CANOPY = ['trades', 'cirrus', 'lunar', 'shelf']

// Sample only the previous subresource; sRGB targets then filter in linear
// light and re-encode on store. Data maps take the same path without a transfer.
const downsample = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var bilinear: sampler;
struct Vertex {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}
@vertex fn vs(@builtin(vertex_index) id: u32) -> Vertex {
  let uv = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
  return Vertex(vec4f(uv * vec2f(2, -2) + vec2f(-1, 1), 0, 1), uv);
}
@fragment fn fs(v: Vertex) -> @location(0) vec4f {
  return textureSampleLevel(source, bilinear, v.uv, 0.0);
}
`

const mipPipelines = new WeakMap<GPUDevice, Map<GPUTextureFormat, Promise<GPURenderPipeline>>>()

function mipPipeline(device: GPUDevice, format: GPUTextureFormat): Promise<GPURenderPipeline> {
  let cache = mipPipelines.get(device)
  if (!cache) mipPipelines.set(device, (cache = new Map()))
  let pipeline = cache.get(format)
  if (!pipeline) {
    const module = device.createShaderModule({ label: 'Mip filter', code: downsample })
    pipeline = device.createRenderPipelineAsync({
      label: `Mip filter ${format}`,
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    })
    cache.set(format, pipeline)
  }
  return pipeline
}

async function mipmaps(device: GPUDevice, texture: GPUTexture): Promise<void> {
  if (texture.mipLevelCount === 1) return
  const pipeline = await mipPipeline(device, texture.format)
  const layout = pipeline.getBindGroupLayout(0)
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
  const encoder = device.createCommandEncoder({ label: `Mips: ${texture.label}` })
  for (let layer = 0; layer < texture.depthOrArrayLayers; layer++) {
    let source: GPUTextureView | undefined
    for (let level = 0; level < texture.mipLevelCount; level++) {
      const view = texture.createView({
        dimension: '2d',
        baseArrayLayer: layer,
        arrayLayerCount: 1,
        baseMipLevel: level,
        mipLevelCount: 1,
      })
      if (source) {
        const group = device.createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: source },
            { binding: 1, resource: sampler },
          ],
        })
        const pass = encoder.beginRenderPass({
          colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
        })
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, group)
        pass.draw(3)
        pass.end()
      }
      source = view
    }
  }
  device.queue.submit([encoder.finish()])
}

async function decode(url: string, fit?: ImageBitmapOptions): Promise<ImageBitmap> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${response.statusText}`)
  const blob = await response.blob()
  try {
    return await createImageBitmap(blob, { ...fit, colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
  } catch (cause) {
    throw new Error(`Cannot decode texture ${url}`, { cause })
  }
}

function allocate(
  device: GPUDevice,
  label: string,
  width: number,
  height: number,
  layers: number,
  srgb: boolean,
  rawView = false,
): GPUTexture {
  return device.createTexture({
    label,
    size: [width, height, layers],
    mipLevelCount: 1 + Math.floor(Math.log2(Math.max(width, height))),
    format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
    viewFormats: rawView ? ['rgba8unorm'] : undefined,
    usage:
      GPUTextureUsage.RENDER_ATTACHMENT |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST,
  })
}

function upload(device: GPUDevice, texture: GPUTexture, source: ImageBitmap, layer: number): void {
  try {
    if (source.width !== texture.width || source.height !== texture.height) {
      throw new Error(`${texture.label}[${layer}]: expected ${texture.width}×${texture.height} map`)
    }
    device.queue.copyExternalImageToTexture({ source }, { texture, origin: [0, 0, layer] }, [
      source.width,
      source.height,
    ])
  } finally {
    source.close()
  }
}

export async function texture2D(device: GPUDevice, url: string, srgb = false, bitmap?: ImageBitmap): Promise<GPUTexture> {
  let image: ImageBitmap
  let pack
  if (bitmap) {
    image = bitmap
  } else if (srgb && url.startsWith('./models/') && url.endsWith('-color.webp') &&
      device.features.has('texture-compression-bc')) {
    // Compile while fetching opaque albedo. Keep the original registration
    // and regular path for dimensions BC cannot represent.
    const [decoded, encoder] = await Promise.allSettled([decode(url), albedoPacker(device)])
    if (decoded.status === 'rejected') throw decoded.reason
    image = decoded.value
    if (image.width % 4 === 0 && image.height % 4 === 0) {
      if (encoder.status === 'rejected') {
        image.close()
        throw encoder.reason
      }
      pack = encoder.value
    }
  } else {
    image = await decode(url)
  }
  const texture = allocate(device, url, image.width, image.height, 1, srgb, !!pack)
  try {
    upload(device, texture, image, 0)
    await mipmaps(device, texture)
    if (!pack) return texture
    const compressed = pack(texture)
    texture.destroy()
    return compressed
  } catch (error) {
    texture.destroy()
    throw error
  }
}

async function loadArray(device: GPUDevice, label: string, layers: string[],
  width: number, height: number, reducedFrom = layers.length): Promise<GPUTexture> {
  const texture = allocate(device, label, width, height, layers.length, false)
  try {
    // Let all copies settle before destroying the array on a failed request.
    const copies = await Promise.allSettled(
      layers.map(async (name, layer) => {
        const fit: ImageBitmapOptions | undefined = layer < reducedFrom ? undefined :
          { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' }
        upload(device, texture, await decode(`./maps/${name}.webp`, fit), layer)
      }),
    )
    for (const copy of copies) if (copy.status === 'rejected') throw copy.reason
    await mipmaps(device, texture)
    return texture
  } catch (error) {
    texture.destroy()
    throw error
  }
}

export function loadMaps(device: GPUDevice): Promise<GPUTexture> {
  return loadArray(device, 'City materials and effects', LAYERS, 512, 512)
}

export function loadSkies(device: GPUDevice): Promise<GPUTexture> {
  // Night and the overcast storm deck need no extra download resolution.
  return loadArray(device, 'Cloud radiance', CANOPY, 3072, 768, 2)
}

export class Screen implements Targets {
  private readonly attachments: GPUTexture[] = []
  readonly raw: GPUTextureView
  readonly normal: GPUTextureView
  readonly pigment: GPUTextureView
  readonly motion: GPUTextureView
  readonly hdr: GPUTextureView
  readonly depth: GPUTextureView
  readonly reflection: GPUTextureView
  output: GPUTextureView
  readonly opaque: GPURenderPassDescriptor
  readonly mirror: GPURenderPassDescriptor
  readonly receivers: GPURenderPassDescriptor
  readonly reflectedReceivers: GPURenderPassDescriptor
  readonly receiverGroup: GPUBindGroup
  readonly lighting: GPURenderPassDescriptor
  readonly reflectedLighting: GPURenderPassDescriptor
  readonly reflectedGroup: GPUBindGroup

  readonly mirrorSize: { width: number; height: number }

  constructor(
    device: GPUDevice,
    canvas: GPUTexture,
    readonly width: number,
    readonly height: number,
    readonly mirrorDivisor: number,
    cacheLayout: GPUBindGroupLayout,
  ) {
    const full = { width, height }
    this.mirrorSize = {
      width: Math.ceil(width / mirrorDivisor),
      height: Math.ceil(height / mirrorDivisor),
    }
    const render = GPUTextureUsage.RENDER_ATTACHMENT
    const allocate = (
      label: string,
      format: GPUTextureFormat,
      size = full,
      usage = render | GPUTextureUsage.TEXTURE_BINDING,
    ): GPUTexture => {
      const texture = device.createTexture({ label, size, format, usage })
      this.attachments.push(texture)
      return texture
    }
    const attachment = (label: string, format: GPUTextureFormat) => allocate(label, format).createView()
    this.raw = attachment('Direct and environment light', sceneTargets[0].format)
    this.normal = attachment('Surface normal and finish', sceneTargets[1].format)
    this.pigment = attachment('Pigment and sun share', sceneTargets[2].format)
    this.motion = attachment('Previous skin displacement', sceneTargets[3].format)
    this.depth = attachment('Scene depth', 'depth32float')
    this.hdr = attachment('Scene radiance', 'rgba16float')
    // Folded eye: direct light is the chart and HDR holds the mirror.
    // Main eye: read that mirror only while drawing opaque water, then
    // use HDR as the chart. Neither eye needs a radiance copy.
    this.reflection = this.hdr
    this.output = canvas.createView()
    this.opaque = {
      label: 'Opaque and sky',
      colorAttachments: [this.raw, this.normal, this.pigment, this.motion].map((view) => ({
        view,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
      })),
      depthStencilAttachment: {
        view: this.depth,
        depthLoadOp: 'clear',
        depthClearValue: 1,
        depthStoreOp: 'store',
      },
    }
    const optics = attachment('City material optics', 'rgba32uint')
    const group = (chart: GPUTextureView): GPUBindGroup => device.createBindGroup({
      layout: cacheLayout,
      entries: [chart, optics, this.motion].map((resource, i) => ({ binding: i + 1, resource })),
    })
    this.receiverGroup = group(this.hdr)
    this.reflectedGroup = group(this.raw)
    const receivers = (chart: GPUTextureView, eye: boolean): GPURenderPassDescriptor => ({
      label: eye ? 'City receivers' : 'Reflected city receivers',
      colorAttachments: [chart, optics, this.motion].map(view => ({
        view, loadOp: eye && view === this.motion ? 'load' : 'clear', storeOp: 'store',
      })),
      depthStencilAttachment: { view: this.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
    })
    this.receivers = receivers(this.hdr, true)
    this.reflectedReceivers = receivers(this.raw, false)
    this.lighting = {
      label: 'City lighting',
      colorAttachments: [this.raw, this.normal, this.pigment].map(view =>
        ({ view, loadOp: 'load', storeOp: 'store' })),
    }
    this.mirror = {
      label: 'Clipped shore reflection',
      colorAttachments: [{ view: this.hdr, loadOp: 'clear', storeOp: 'store' }],
      depthStencilAttachment: {
        view: this.depth,
        depthLoadOp: 'clear',
        depthClearValue: 1,
        depthStoreOp: 'store',
      },
    }
    this.reflectedLighting = {
      label: 'Reflected city lighting',
      colorAttachments: [{ view: this.hdr, loadOp: 'load', storeOp: 'store' }],
    }
  }

  destroy(): void {
    for (const texture of this.attachments) texture.destroy()
  }
}
