import { lookAt, mul, normalize, ortho, perspective, v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { Rig } from '../core/rig'
import type { Titan } from '../core/world'
import { FEED_SIDE, renderView } from '../core/scene'
import type { DrawFrame, GpuStats, TerrainGrid } from '../core/scene'
import { carLights } from '../sim/cars'
import { gripAngle, wheelAngle, wristRoll } from '../sim/cabin'
import { PROBE_SIZE, SHELTER_BYTES, WEATHER_SIZE, uploadGrid, type Stage } from './frame'
import { createIrradiance } from './irradiance'
import { Geometry } from './geometry'
import { Landscape } from './landscape'
import { Particles } from './particles'
import { Post } from './post'
import { Hero } from './hero'
import { Skin } from './skin'
import { loadMaps, loadSkies, Screen } from './textures'
import { OCCLUDER_STRIDE, occluders } from './occluders'
import { Timings } from './timings'
import { Transport } from './transport'

const SHADOW_SIZE = 2048
const SPANS = [256, 768, 2304]
const MIRROR = 4
const PASS_NAMES = ['scene', 'shadowNear', 'shadowMid', 'shadowFar', 'mirror']
const LIGHT_CAP = 32
// Eight paired vehicle emitters live beyond the ranked radiance bank.
// A queue of cars never evicts a fire, a beam or a lightning stroke.
const LIGHT_BYTES = (LIGHT_CAP + 8) * 32
const FLOOD_HEADER_BYTES = 32
// A runtime-sized WGSL array needs room for one vec2u even on an empty chart.
const FLOOD_MIN_BYTES = FLOOD_HEADER_BYTES + 8
const VOLUME_BASE = 5 * 16 + 34 * 4
const CAB_BASE = VOLUME_BASE + 2 * OCCLUDER_STRIDE * 4
const GLOBAL_WORDS = CAB_BASE + 24
// Eight strata in each dimension. Opposite pairs keep the optical centre
// over the sight ray even when the frame rate changes mid-sweep.
const SUBPIXEL = [-5, 1, 5, -1, -1, -5, 1, 5, 3, -7, -3, 7, -7, -3, 7, 3]
const ORIGIN = v3()

function vector(d: Float32Array, at: number, v: V3, w: number): void {
  d[at] = v.x
  d[at + 1] = v.y
  d[at + 2] = v.z
  d[at + 3] = w
}

function linear(byte: number): number {
  const s = (byte & 255) / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function color(d: Float32Array, at: number, rgb: number, w: number): void {
  d[at] = linear(rgb >> 16)
  d[at + 1] = linear(rgb >> 8)
  d[at + 2] = linear(rgb)
  d[at + 3] = w
}

class Globals implements Stage {
  readonly layout: GPUBindGroupLayout
  readonly groups: GPUBindGroup[] = []
  readonly camera: GPUBufferBinding
  readonly shelter: GPUBuffer
  readonly supply: GPUBuffer
  readonly shadows: GPURenderPassDescriptor[] = []
  private readonly depth: GPUTexture
  private readonly dummy: GPUTexture
  private readonly shadowMap: GPUTextureView
  private readonly irradiance: GPUTexture
  private readonly atlas: GPUTextureView
  private readonly weather: GPUTexture
  private readonly field: GPUTextureView
  private readonly dummyMap: GPUTextureView
  private readonly shadowCmp: GPUSampler
  private readonly tileSampler: GPUSampler
  private readonly layers: GPUTextureView
  private readonly canopy: GPUTextureView
  private readonly uniforms: GPUBuffer
  private readonly lights: GPUBuffer
  private readonly scores = new Float64Array(LIGHT_CAP)
  private readonly indices = new Uint32Array(LIGHT_CAP)
  private readonly selected = new Uint32Array(LIGHT_CAP * 8)
  private ground: GPUTexture
  private grid: TerrainGrid | null = null
  private revision = -1
  private readonly dryFlood: GPUBuffer
  private readonly floodHeader = new Float32Array(FLOOD_HEADER_BYTES / 4)
  private readonly floodWords = new Uint32Array(this.floodHeader.buffer)
  private floodBuffer: GPUBuffer | null = null
  private flood: DrawFrame['flood'] = null
  private floodRevision = -1

  private readonly stride: number
  private readonly data: Float32Array<ArrayBuffer>
  private readonly sunVP: Float32Array[]
  private readonly view = new Float32Array(16)
  private readonly projection = new Float32Array(16)
  private readonly previous = new Float32Array(16)
  private phase = 0
  private source?: DrawFrame
  private readonly sun = v3()

  constructor(
    readonly device: GPUDevice,
    readonly format: GPUTextureFormat,
    readonly stats: GpuStats,
    readonly stamp: Stage['stamp'],
    private readonly maps: GPUTexture,
    private readonly skies: GPUTexture,
  ) {
    const visibility = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE
    this.layout = device.createBindGroupLayout({
      label: 'Frame bindings',
      entries: [
        { binding: 0, visibility, buffer: { type: 'uniform', minBindingSize: GLOBAL_WORDS * 4 } },
        { binding: 1, visibility, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 2, visibility, sampler: { type: 'comparison' } },
        { binding: 3, visibility, sampler: { type: 'filtering' } },
        { binding: 4, visibility, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 5, visibility, buffer: { type: 'read-only-storage', minBindingSize: 32 } },
        { binding: 6, visibility, texture: { sampleType: 'unfilterable-float' } },
        {
          binding: 7,
          visibility,
          buffer: { type: 'read-only-storage', minBindingSize: FLOOD_MIN_BYTES },
        },
        {
          binding: 8,
          visibility,
          buffer: { type: 'read-only-storage', minBindingSize: SHELTER_BYTES },
        },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
        { binding: 11, visibility, buffer: { type: 'uniform', minBindingSize: FEED_SIDE ** 2 } },
        { binding: 12, visibility, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 13, visibility, texture: {} },
      ],
    })
    const alignment = device.limits.minUniformBufferOffsetAlignment / 4
    this.stride = Math.ceil(GLOBAL_WORDS / alignment) * alignment
    this.data = new Float32Array(this.stride * MIRROR + GLOBAL_WORDS)
    this.sunVP = SPANS.map((_, i) => this.data.subarray(16 * (i + 1), 16 * (i + 2)))
    this.uniforms = device.createBuffer({
      label: 'Camera, sun and reflected views',
      size: this.data.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.camera = { buffer: this.uniforms, size: GLOBAL_WORDS * 4 }
    this.supply = device.createBuffer({
      label: 'District feeders',
      size: FEED_SIDE ** 2,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.shelter = device.createBuffer({
      label: 'Local structural cover',
      size: SHELTER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.lights = device.createBuffer({
      label: 'Local radiance',
      size: 2 * LIGHT_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.depth = device.createTexture({
      label: 'Nested sunlight',
      size: [SHADOW_SIZE, SHADOW_SIZE, 3],
      format: 'depth32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    for (let i = 0; i < 3; i++) {
      const view = this.depth.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 })
      this.shadows.push({
        label: PASS_NAMES[i + 1],
        colorAttachments: [],
        depthStencilAttachment: {
          view,
          depthLoadOp: 'clear',
          depthClearValue: 1,
          depthStoreOp: 'store',
        },
      })
    }
    // The entire array is in the bind group's usage scope even if a shader
    // never samples it. Never bind the destination texture in a shadow pass.
    this.dummy = device.createTexture({
      label: 'Shadow pass read binding',
      size: [1, 1, 3],
      format: 'depth32float',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    })
    this.shadowMap = this.depth.createView({ dimension: '2d-array' })
    this.dummyMap = this.dummy.createView({ dimension: '2d-array' })
    this.shadowCmp = device.createSampler({
      compare: 'less-equal',
      minFilter: 'linear',
      magFilter: 'linear',
    })
    this.tileSampler = device.createSampler({
      minFilter: 'linear',
      magFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
    })
    this.layers = maps.createView({ dimension: '2d-array' })
    this.canopy = skies.createView({ dimension: '2d-array' })
    this.irradiance = device.createTexture({
      label: 'Six lobes per air cell',
      dimension: '3d',
      size: [PROBE_SIZE[0], 6 * PROBE_SIZE[1], PROBE_SIZE[2]],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    })
    this.atlas = this.irradiance.createView()
    this.weather = device.createTexture({
      label: 'Projected cloud columns and angular skylight',
      size: WEATHER_SIZE,
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    })
    this.field = this.weather.createView()
    this.ground = this.heightTexture(2, 2)
    this.dryFlood = device.createBuffer({
      label: 'Empty flood chart',
      size: FLOOD_MIN_BYTES,
      usage: GPUBufferUsage.STORAGE,
    })
    this.bind()
  }

  indirect() {
    return createIrradiance(
      this, this.shadowMap, this.shadowCmp, this.tileSampler, this.layers,
      { buffer: this.lights, size: LIGHT_BYTES }, this.atlas, this.canopy, this.field,
    )
  }

  get group(): GPUBindGroup {
    return this.groups[0]
  }

  private get floodBinding(): GPUBuffer {
    return (this.flood && this.floodBuffer) ?? this.dryFlood
  }

  private bind(): void {
    const heights = this.ground.createView()
    const flood = this.floodBinding
    for (let view = 0; view < PASS_NAMES.length; view++) {
      const uniform = {
        buffer: this.uniforms,
        offset: view * this.stride * 4,
        size: GLOBAL_WORDS * 4,
      }
      this.groups[view] = this.device.createBindGroup({
        label: PASS_NAMES[view],
        layout: this.layout,
        entries: [
          { binding: 0, resource: uniform },
          { binding: 1, resource: view === 0 || view === MIRROR ? this.shadowMap : this.dummyMap },
          { binding: 2, resource: this.shadowCmp },
          { binding: 3, resource: this.tileSampler },
          { binding: 4, resource: this.layers },
          {
            binding: 5,
            resource: {
              buffer: this.lights,
              offset: view === MIRROR ? LIGHT_BYTES : 0,
              size: LIGHT_BYTES,
            },
          },
          { binding: 6, resource: heights },
          { binding: 7, resource: { buffer: flood } },
          { binding: 8, resource: { buffer: this.shelter } },
          { binding: 9, resource: this.atlas },
          { binding: 11, resource: { buffer: this.supply } },
          { binding: 12, resource: this.canopy },
          { binding: 13, resource: this.field },
        ],
      })
    }
  }

  private heightTexture(width: number, height: number): GPUTexture {
    return this.device.createTexture({
      label: 'Ground heights',
      size: [width, height],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
  }

  private updateGround(grid: TerrainGrid | null): void {
    if (grid === this.grid && (!grid || grid.revision === this.revision)) return
    // A null grid uses a zero-initialized flat tile. A newly selected scene can
    // have the same revision and dimensions as the last, but different heights.
    if (!grid || grid.cols !== this.ground.width || grid.rows !== this.ground.height) {
      this.ground.destroy()
      this.ground = this.heightTexture(grid?.cols ?? 2, grid?.rows ?? 2)
    }
    const fresh = grid !== this.grid
    this.grid = grid
    if (!grid) return
    uploadGrid(this, grid, this.ground, grid.heights, 0, fresh)
    this.revision = grid.revision
  }

  private updateFlood(grid: DrawFrame['flood']): void {
    if (grid === this.flood && (!grid || grid.revision === this.floodRevision)) return
    this.flood = grid
    if (!grid) return
    const bytes = FLOOD_HEADER_BYTES + grid.data.byteLength
    if (!this.floodBuffer || bytes > this.floodBuffer.size) {
      this.floodBuffer?.destroy()
      this.floodBuffer = this.device.createBuffer({
        label: 'Flood surface and shoreline',
        size: Math.max(bytes, FLOOD_MIN_BYTES),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
    }
    // Upload the mixed header separately so the published nodes need no copy.
    const header = this.floodHeader
    header[0] = grid.x
    header[1] = grid.z
    this.floodWords[2] = grid.cols
    this.floodWords[3] = grid.rows
    header[4] = grid.step
    header[5] = grid.low
    header[6] = grid.high
    this.device.queue.writeBuffer(this.floodBuffer, 0, header)
    this.device.queue.writeBuffer(this.floodBuffer, FLOOD_HEADER_BYTES, grid.data)
    this.stats.uploadBytes += bytes
    this.floodRevision = grid.revision
  }

  private updateLights(frame: DrawFrame, offset: number): number {
    const { lights, camera } = frame
    const cars = carLights(frame)
    const base = offset ? LIGHT_BYTES : 0
    this.data[offset + 207] = cars?.count ?? 0
    if (cars?.count) {
      this.device.queue.writeBuffer(this.lights, base + LIGHT_CAP * 32, cars.words, 0, cars.count * 8)
      this.stats.uploadBytes += cars.count * 32
    }
    if (!lights.count) return 0
    const { data, words } = lights
    const d = this.data
    const eye = offset + 64,
      fwd = offset + 68,
      right = offset + 72,
      up = offset + 76
    const ty = d[fwd + 3],
      tx = ty * camera.aspect
    const sx = Math.sqrt(1 + tx * tx),
      sy = Math.sqrt(1 + ty * ty)
    let count = 0
    for (let i = 0; i < lights.count * 8; i += 8) {
      const x = data[i] - d[eye],
        y = data[i + 1] - d[eye + 1],
        z = data[i + 2] - d[eye + 2]
      const r = data[i + 3],
        power = data[i + 5]
      const depth = x * d[fwd] + y * d[fwd + 1] + z * d[fwd + 2]
      if (r <= 0 || power <= 0 || depth + r < camera.near || depth - r > camera.far) continue
      if (Math.abs(x * d[right] + y * d[right + 1] + z * d[right + 2]) > tx * depth + sx * r)
        continue
      if (Math.abs(x * d[up] + y * d[up + 1] + z * d[up + 2]) > ty * depth + sy * r) continue
      // Prefer bright lights covering more pixels. No sorting or temporary
      // records on the usual path where all visible lights fit.
      let slot = count
      if (lights.count > LIGHT_CAP) {
        const score = (power * r * r) / (r * r + x * x + y * y + z * z)
        if (count === LIGHT_CAP) {
          slot = 0
          for (let j = 1; j < LIGHT_CAP; j++) if (this.scores[j] < this.scores[slot]) slot = j
          if (score <= this.scores[slot]) continue
        }
        this.scores[slot] = score
      }
      this.indices[slot] = i
      if (slot === count) count++
    }
    if (!count) return 0
    const upload = count === lights.count ? words : this.selected
    if (upload !== words) {
      for (let j = 0; j < count; j++) {
        const i = this.indices[j]
        for (let k = 0; k < 8; k++) upload[j * 8 + k] = words[i + k]
      }
    }
    this.device.queue.writeBuffer(this.lights, base, upload, 0, count * 8)
    this.stats.uploadBytes += count * 32
    return count
  }

  private cascades(focus: V3): void {
    const m = lookAt(this.sun, ORIGIN, undefined, this.view)
    const x = m[0] * focus.x + m[4] * focus.y + m[8] * focus.z
    const y = m[1] * focus.x + m[5] * focus.y + m[9] * focus.z
    const z = m[2] * focus.x + m[6] * focus.y + m[10] * focus.z
    // Anchor the light axes to the world, not the moving eye. Keep the depth
    // box long enough for off-screen high-rises up-sun of low receivers.
    m[14] = -Math.round(z)
    for (let i = 0; i < SPANS.length; i++) {
      const half = SPANS[i] * 0.5
      const texel = SPANS[i] / SHADOW_SIZE
      const reach = Math.min(6000, (400 + half) / Math.max(0.05, Math.abs(this.sun.y)))
      m[12] = -Math.round(x / texel) * texel
      m[13] = -Math.round(y / texel) * texel
      ortho(-half, half, -half, half, -reach, reach, this.projection)
      mul(this.projection, m, this.sunVP[i])
    }
  }

  private reflect(frame: DrawFrame): void {
    const d = this.data
    const start = this.stride * MIRROR
    const twiceSea = 2 * d[164]
    d.copyWithin(start, 0, GLOBAL_WORDS)
    // VP × (x, 2h − y, z, 1). Unlike a new lookAt, this preserves the
    // horizontal image and reverses winding, including during camera roll.
    for (let i = 0; i < 4; i++) {
      d[start + 4 + i] = -d[4 + i]
      d[start + 12 + i] = d[12 + i] + twiceSea * d[4 + i]
    }
    d[start + 65] = twiceSea - d[65]
    d[start + 69] = -d[69]
    d[start + 73] = -d[73]
    d[start + 77] = -d[77]
    d[start + 99] = 0
    d[start + 103] = this.updateLights(frame, start)
    d[start + 104] = d[CAB_BASE + 18]
    d[start + 105] = d[CAB_BASE + 19]
    d[start + 167] = -1
  }

  cut(): void {
    this.source = undefined
    this.phase = 0
  }

  private sample(frame: DrawFrame): void {
    const { time, camera: { eye } } = frame
    const d = this.data
    const { width, height } = this.stats
    const dt = time - d[67]
    const aligned = -this.view[2] * d[68] - this.view[6] * d[69] - this.view[10] * d[70]
    const travel = (eye.x - d[64]) ** 2 + (eye.y - d[65]) ** 2 + (eye.z - d[66]) ** 2
    // A replay can start on the live pose at the same tick. The palettes
    // and history ring are still different sources, even at a matching eye.
    const continuous = this.source === frame && travel < 225 && dt >= -0.0001 && dt < 0.095 && aligned > 0.977 &&
      d[104] === width && d[105] === height && Math.abs(1 / this.projection[5] - d[71]) < 0.036
    d.set(this.previous, 168)
    for (let i = 0; i < 16; ++i) this.previous[i] = d[i]
    this.source = frame
    if (!continuous) this.phase = 0
    else if (dt > 0.0001) this.phase = (this.phase + 2) % SUBPIXEL.length
    const x = continuous ? SUBPIXEL[this.phase] / 20 : 0
    const y = continuous ? SUBPIXEL[this.phase + 1] / 20 : 0
    d[184] = x
    d[185] = y
    d[186] = continuous ? 1 : 0
    // Raster only. Aim, culling, the sun cascades, and the history grid
    // remain centred. Shift in clip space so the offset is depth independent.
    for (let i = 0; i < 16; i += 4) {
      d[i] -= (2 * x / width) * d[i + 3]
      d[i + 1] += (2 * y / height) * d[i + 3]
    }
  }

  update(frame: DrawFrame, output: GPUTexture, screen: Screen): boolean {
    const { camera, sky, terrain } = frame
    const heights = this.ground
    const flood = this.floodBinding
    this.updateGround(terrain)
    this.updateFlood(frame.flood)
    if (heights !== this.ground || flood !== this.floodBinding) this.bind()
    const d = this.data
    const m = renderView(camera, this.view)
    perspective(camera.fovY, camera.aspect, camera.near, camera.far, this.projection)
    mul(this.projection, m, d)
    this.sample(frame)
    const supply = frame.voltage
    d[187] = supply ? 1 : 0
    occluders(d, VOLUME_BASE, frame.skin)
    occluders(d, VOLUME_BASE + OCCLUDER_STRIDE * 4, frame.rival)
    const cab = camera.cab
    if (cab) {
      // Subtract in double precision: the lens is a metre from the glass
      // even when the vehicle is kilometres from the world origin.
      d[CAB_BASE] = camera.eye.x - cab.position.x
      d[CAB_BASE + 1] = camera.eye.y - cab.position.y
      d[CAB_BASE + 2] = camera.eye.z - cab.position.z
      d[CAB_BASE + 3] = (cab.index + 1) * (cab.wet ? -1 : 1)
      vector(d, CAB_BASE + 4, cab.rotation, cab.rotation.w)
      d[CAB_BASE + 8] = cab.speed
      d[CAB_BASE + 9] = cab.time
      d[CAB_BASE + 10] = cab.cycle
      d[CAB_BASE + 11] = cab.struckSide
      d[CAB_BASE + 12] = cab.dust
      d[CAB_BASE + 13] = cab.scorch
      d[CAB_BASE + 14] = cab.stage
      d[CAB_BASE + 15] = cab.buckle
      const turn = wheelAngle(cab), grip = gripAngle(turn)
      d[CAB_BASE + 20] = Math.cos(grip)
      d[CAB_BASE + 21] = Math.sin(grip)
      d[CAB_BASE + 22] = Math.sin(wristRoll(cab, grip))
      d[CAB_BASE + 23] = turn
    } else d[CAB_BASE + 3] = 0
    const column = frame.spout
    d[192] = column?.speed ?? 0
    if (column) {
      d[188] = column.x
      d[189] = column.z
      d[190] = column.y
      d[191] = column.radius
      d[193] = column.wet
      d[194] = column.descent
      d[195] = column.phase
      d[196] = column.shearX
      d[197] = column.shearZ
      d[198] = column.vx
      d[199] = column.vz
      d[200] = column.heatX
      d[201] = column.heatY
      d[202] = column.heatZ
      d[203] = column.flash
      d[204] = column.age
      d[205] = column.shock
      d[206] = column.depletion
    } else if (d[191]) d.fill(0, 188, 208)
    const flash = frame.lightning
    if (flash) {
      vector(d, 208, flash.cloud, flash.flux)
      vector(d, 212, flash.foot, flash.flux)
    } else if (d[211]) {
      d[211] = d[215] = 0
    }
    if (supply) {
      this.device.queue.writeBuffer(this.supply, 0, supply.buffer, supply.byteOffset, supply.byteLength)
      this.stats.uploadBytes += supply.byteLength
    }
    vector(d, 64, camera.eye, frame.time)
    d[68] = -m[2]
    d[69] = -m[6]
    d[70] = -m[10]
    d[71] = 1 / this.projection[5]
    d[72] = m[0]
    d[73] = m[4]
    d[74] = m[8]
    d[75] = camera.aspect
    d[76] = m[1]
    d[77] = m[5]
    d[78] = m[9]
    d[79] = sky.exposure
    vector(d, 80, normalize(sky.sun, this.sun), sky.sunPower)
    color(d, 84, sky.sunColor, sky.haze)
    color(d, 88, sky.zenith, camera.near)
    color(d, 92, sky.horizon, camera.far)
    vector(d, 96, camera.focus, camera.cutawayRadius)
    vector(d, 100, sky.wind, this.updateLights(frame, 0))
    d[104] = this.stats.width
    d[105] = this.stats.height
    d[CAB_BASE + 16] = output.width
    d[CAB_BASE + 17] = output.height
    d[CAB_BASE + 18] = screen.mirrorSize.width
    d[CAB_BASE + 19] = screen.mirrorSize.height
    d[106] = frame.flash
    d[107] = frame.damage
    d[108] = terrain?.x ?? 0
    d[109] = terrain?.z ?? 0
    d[110] = terrain?.step ?? 1
    d[111] = SHADOW_SIZE
    d[112] = sky.cloud
    d[113] = sky.night
    d[114] = sky.rain
    d[115] = sky.dusk
    d.set(frame.ripples, 116)
    const sea = frame.water[0]
    d[164] = sea?.y ?? -10000
    d[165] = sea?.waves ?? 0
    d[166] = sea?.charted ? 1 : 0
    const mirror = !!sea && camera.eye.y > sea.y
    d[167] = mirror ? 1 : 0
    this.cascades(camera.focus)
    // Distinct view ranges are required because all writes precede submission.
    for (let view = 1; view <= 3; view++) {
      const offset = view * this.stride
      d.copyWithin(offset, view * 16, view * 16 + 16)
      d.copyWithin(offset + 16, 16, GLOBAL_WORDS)
    }
    if (mirror) this.reflect(frame)
    const words = mirror ? d.length : this.stride * 3 + GLOBAL_WORDS
    this.device.queue.writeBuffer(this.uniforms, 0, d, 0, words)
    this.stats.uploadBytes += words * 4
    return mirror
  }

  destroy(): void {
    this.lights.destroy()
    this.uniforms.destroy()
    this.shelter.destroy()
    this.supply.destroy()
    this.irradiance.destroy()
    this.weather.destroy()
    this.ground.destroy()
    this.floodBuffer?.destroy()
    this.dryFlood.destroy()
    this.depth.destroy()
    this.dummy.destroy()
    this.maps.destroy()
    this.skies.destroy()
  }
}

interface Session {
  stage: Globals
  indirect: (encoder: GPUCommandEncoder) => void
  clock: Timings
  geometry: Geometry
  landscape: Landscape
  skins: Map<string, Skin>
  skin: Hero
  rival: Skin | null
  transport: Transport
  particles: Particles
  post: Post
  screen: Screen | null
}

export class Renderer {
  readonly stats: GpuStats = {
    adapter: 'Unknown',
    fallback: false,
    width: 0,
    height: 0,
    frame: 0,
    submitMs: 0,
    timestampQuery: false,
    gpuFrame: null,
    gpuMs: null,
    passesMs: {},
    skippedQueries: 0,
    drawCalls: 0,
    instances: 0,
    triangles: 0,
    uploadBytes: 0,
    particles: 0,
    droppedSpawns: 0,
  }
  private current: Session | null = null
  private opening?: GPUDevice
  private rebuilding: Promise<void> | null = null
  private failure: Error | null = null
  private destroyed = false

  private constructor(
    private readonly context: GPUCanvasContext,
    readonly rigs: ReadonlyMap<Titan, Rig>,
    private playerId: Titan,
    private rivalId?: Titan,
    private hide = 0,
  ) {}

  static async create(
    canvas: HTMLCanvasElement,
    rigs: ReadonlyMap<Titan, Rig>,
    player: Titan,
  ): Promise<Renderer> {
    if (!navigator.gpu) {
      throw new Error(
        'WebGPU is unavailable. Open Anime Chaos on localhost in Chrome with hardware acceleration enabled.',
      )
    }
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('Unable to acquire a WebGPU canvas context.')
    const renderer = new Renderer(context, rigs, player)
    await renderer.open()
    return renderer
  }

  private check(): void {
    if (this.destroyed) throw new Error('Renderer was destroyed.')
    if (this.failure) throw this.failure
  }

  select(player: Titan, rival: Titan | undefined, hide: number): void {
    this.check()
    this.playerId = player
    this.rivalId = rival
    this.hide = hide
    const session = this.current
    if (!session) return // open() reads the latest selection after restoring all skins.
    session.rival = rival ? session.skins.get(rival)! : null
    // The same frame and timestamp can represent a new shot. Geometry and
    // terrain track their own batch/grid identities; only history must go.
    session.stage.cut()
    session.particles.reset()
    session.post.reset()
  }

  private async open(): Promise<void> {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter)
      throw new Error('No WebGPU adapter found. Check hardware acceleration and graphics drivers.')
    if (this.destroyed) return
    const { info } = adapter
    const stats = this.stats
    stats.adapter =
      info.description ||
      [info.vendor, info.architecture, info.device].filter(Boolean).join(' ') ||
      'Unknown'
    stats.fallback = info.isFallbackAdapter
    if (stats.fallback)
      throw new Error(
        `Hardware WebGPU required; only a fallback adapter is available (${stats.adapter}).`,
      )
    const optional: GPUFeatureName[] = ['timestamp-query', 'indirect-first-instance', 'texture-compression-bc']
    const device = await adapter.requestDevice({
      label: 'Anime Chaos',
      requiredFeatures: optional.filter((feature) => adapter.features.has(feature)),
    })
    if (this.destroyed) {
      device.destroy()
      return
    }
    this.opening = device
    let lost: GPUDeviceLostInfo | undefined
    device.lost.then((info) => {
      lost = info
      if (this.current?.stage.device !== device) return
      this.release()
      this.rebuilding = this.open().catch((cause) => {
        if (this.destroyed) return
        this.failure = new Error(
          `WebGPU device lost (${info.message}); could not restore graphics: ${cause}`,
          { cause },
        )
      })
    })
    device.onuncapturederror = (event) => {
      event.preventDefault()
      if (this.failure || this.destroyed) return
      this.failure = new Error(`WebGPU ${event.error.constructor.name}: ${event.error.message}`)
      console.error(this.failure)
    }
    try {
      stats.timestampQuery = device.features.has('timestamp-query')
      stats.gpuMs = stats.gpuFrame = null
      stats.passesMs = {}
      const format = navigator.gpu.getPreferredCanvasFormat()
      device.pushErrorScope('validation')
      const [maps, skies] = await Promise.all([loadMaps(device), loadSkies(device)])
      if (this.destroyed) return
      const clock = new Timings(device, stats)
      const stage = new Globals(device, format, stats, clock.stamp, maps, skies)
      const skins = new Map<string, Skin>()
      const [geometry, landscape, transport, particles, post, indirect, hero] = await Promise.all([
        Geometry.create(stage),
        Landscape.create(stage),
        Transport.create(stage),
        Particles.create(stage),
        Post.create(stage),
        stage.indirect(),
        Hero.create(stage),
        ...Array.from(this.rigs.values(), async (rig) => {
          skins.set(rig.id, await Skin.create(stage, rig))
        }),
      ])
      const validation = await device.popErrorScope()
      if (validation) throw new Error(`WebGPU setup: ${validation.message}`)
      if (lost) throw new Error(`WebGPU device lost during initialization: ${lost.message}`)
      if (this.failure) throw this.failure
      if (this.destroyed) return
      // Post writes display-encoded values to the preferred unorm format.
      this.context.configure({ device, format, alphaMode: 'opaque', colorSpace: 'srgb' })
      this.current = {
        stage,
        clock,
        geometry,
        landscape,
        indirect,
        skins,
        skin: hero,
        rival: this.rivalId === undefined ? null : skins.get(this.rivalId)!,
        transport,
        particles,
        post,
        screen: null,
      }
    } catch (error) {
      device.onuncapturederror = null
      device.destroy()
      throw error
    } finally {
      this.opening = undefined
    }
  }

  render(frame: DrawFrame, scale = 1): void {
    this.check()
    const session = this.current
    if (!session) return // Device replacement; leave queued spawn records for the new session.
    const start = performance.now()
    const { stage, clock, geometry, landscape, skin, rival, transport, particles, post } = session
    const device = stage.device
    const canvas = this.context.getCurrentTexture()
    // Presentation, shutter captures and camera projection retain the
    // display grid. Only the radiance/transport buffers change density.
    const width = Math.max(1, Math.round(canvas.width * scale))
    const height = Math.max(1, Math.round(canvas.height * scale))
    // The rough water lobe tolerates a wider footprint under sustained
    // pressure. Keep all reflection geometry and every sun cascade.
    const mirrorDivisor = scale <= 0.75 ? 3 : 2
    let screen = session.screen
    if (!screen || screen.width !== width || screen.height !== height || screen.mirrorDivisor !== mirrorDivisor) {
      screen?.destroy()
      session.screen = screen = new Screen(device, canvas, width, height, mirrorDivisor, geometry.cacheLayout)
    } else {
      screen.output = canvas.createView()
    }
    const stats = this.stats
    stats.frame++
    stats.width = screen.width
    stats.height = screen.height
    stats.drawCalls = stats.instances = stats.triangles = stats.uploadBytes = 0
    stats.particles = stats.droppedSpawns = 0
    clock.begin()
    const playerPose = skin.prepare(frame.skin, this.hide, frame.time)
    const lightCount = frame.lights.count
    let mirror: boolean
    try {
      skin.illuminate(frame)
      mirror = stage.update(frame, canvas, screen)
    } finally {
      frame.lights.count = lightCount
    }
    const encoder = device.createCommandEncoder({ label: 'Anime Chaos frame' })
    geometry.prepare(frame, encoder)
    landscape.prepare(frame, encoder)
    frame.terrain?.uploaded()
    const rivalPose = rival?.prepare(frame.rival)
    for (let i = 1; i <= PASS_NAMES.length; i++) {
      const view = i === PASS_NAMES.length ? 0 : i
      // All three cascades must be complete before either eye sees the bounce.
      if (view === MIRROR) session.indirect(encoder)
      if (view === MIRROR && !mirror) continue
      const descriptor =
        view === 0 ? screen.opaque : view === MIRROR ? screen.mirror : stage.shadows[view - 1]
      descriptor.timestampWrites = stage.stamp(PASS_NAMES[view])
      const pass = encoder.beginRenderPass(descriptor)
      if (view === MIRROR) pass.setViewport(0, 0, screen.mirrorSize.width, screen.mirrorSize.height, 0, 1)
      pass.setBindGroup(0, stage.groups[view])
      // Prime large near silhouettes before the city. The lower-resolution
      // mirror skips this extra skin draw. Both eyes then test every real
      // cutout before admitting city receivers at equal depth.
      if (view === 0) {
        if (rival && rivalPose) rival.draw(pass, view, rivalPose, true)
      }
      geometry.depth(pass, view, landscape.groundGroup)
      if (playerPose) skin.draw(pass, view, playerPose)
      if (rival && rivalPose) rival.draw(pass, view, rivalPose)
      landscape.draw(pass, view, screen)
      pass.end()
      if (view === 0 || view === MIRROR) {
        const reflected = view === MIRROR
        const { width, height } = screen.mirrorSize
        const receiver = reflected ? screen.reflectedReceivers : screen.receivers
        receiver.timestampWrites = stage.stamp(reflected ? 'r.surface' : 'surface')
        const material = encoder.beginRenderPass(receiver)
        if (reflected) material.setViewport(0, 0, width, height, 0, 1)
        material.setBindGroup(0, stage.groups[view])
        geometry.resolve(material, view, landscape.groundGroup)
        material.end()
        const lights = reflected ? screen.reflectedLighting : screen.lighting
        lights.timestampWrites = stage.stamp(reflected ? 'r.relight' : 'relight')
        const shade = encoder.beginRenderPass(lights)
        if (reflected) shade.setViewport(0, 0, width, height, 0, 1)
        shade.setBindGroup(0, stage.groups[view])
        shade.setBindGroup(1, reflected ? screen.reflectedGroup : screen.receiverGroup)
        shade.setBindGroup(2, landscape.groundGroup)
        shade.setPipeline(reflected ? geometry.reflect : geometry.relight)
        shade.draw(3)
        geometry.transmit(shade, view, screen.depth)
        shade.end()
      }
    }
    transport.encode(encoder, screen)
    const beamCount = frame.beams.count
    try {
      skin.cast(frame)
      particles.encode(frame, encoder, screen)
    } finally {
      frame.beams.count = beamCount
    }
    post.encode(frame, encoder, screen)
    clock.resolve(encoder)
    device.queue.submit([encoder.finish()])
    clock.submitted()
    stats.submitMs = performance.now() - start
  }

  recordGpu() {
    if (!this.current) throw new Error('GPU unavailable for benchmarking')
    return this.current.clock.record()
  }

  async flush(): Promise<void> {
    if (this.rebuilding) await this.rebuilding
    const session = this.current
    if (session)
      await Promise.all([session.stage.device.queue.onSubmittedWorkDone(), session.clock.flush()])
    if (this.failure) throw this.failure
  }

  private release(): void {
    const session = this.current
    if (!session) return
    this.current = null
    this.context.unconfigure()
    const { stage, clock, geometry, landscape, skins, transport, particles, post, screen } = session
    stage.device.onuncapturederror = null
    clock.destroy()
    post.destroy()
    particles.destroy()
    transport.destroy()
    for (const skin of skins.values()) skin.destroy()
    session.skin.destroy()
    skins.clear()
    landscape.destroy()
    geometry.destroy()
    screen?.destroy()
    stage.destroy()
    stage.device.destroy()
  }

  destroy(): void {
    this.destroyed = true
    this.opening?.destroy()
    this.release()
  }
}
