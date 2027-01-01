import type { Flash } from './arc'
import {
  DEG,
  alignY,
  cameraView,
  forward,
  lengthSq,
  madd,
  normalizeQuat,
  quat,
  smoothstep,
  v3,
} from './math'
import type { M4, Quat, V3 } from './math'
import type { Condensation } from './squall'
import { STEP } from './world'

// All primitive meshes fit [-.5,.5]^3. Cylinder and cone have unit diameter,
// cone tip +Y. Wedge slopes from high -Z to low +Z. Triangle is two-sided,
// in XZ with base across -Z and tip at +Z. Mesh uses Batch.mesh instead.
export enum Shape {
  Box = 0,
  Cylinder = 1,
  Cone = 2,
  Ellipsoid = 3,
  Rock = 4,
  Slab = 5,
  Wedge = 6,
  Triangle = 7,
  Mesh = 8,
}
export enum Material {
  Concrete = 0,
  Road = 1,
  Earth = 2,
  Ruin = 3,
  Leaf = 4,
  Roof = 5,
  Glass = 6,
  Metal = 7,
  Paint = 8,
  Wood = 9,
  Rubber = 10,
  Facade = 11,
  Sand = 12,
  Marking = 13,
  Stone = 14,
}

// Instance emission encodes airframe skins at and below -1. Keep unpowered
// architectural glazing distinct: only its room lights lose power, not the pane.
export const UNPOWERED_GLASS = -0.5

// Metal only. Leave the airframe interval and the existing wear charts
// alone. A registration adds its 12-bit fleet identity below the base.
export enum MachineFinish {
  Registration = -0.5,
  Fan = -0.625,
  CounterFan = -0.6875,
  Coil = -0.75,
  Unplugged = -0.8125,
}

// Float32 has 24 bits after the point in [-1, -0.5]. Within the
// disconnected interval the low bit is the hand of the winding, the
// rest is the instant of release. Code zero is a motor already at rest.
export const FAN_CODE = 1 << 24

// The open interval (-0.5, 0) on metal encodes one contact chart. Give
// each fitting a stable print, even after the frame or car turns over.
export function contactFinish(role: number, seed: number): number {
  return -(((seed & 63) << 3) | role) / 1024
}

// Only the live prefix is uploaded. Never retain a view across appends: on
// growth both views move together. Integer fields are bit patterns, not floats.
class Records {
  data: Float32Array<ArrayBuffer>
  words: Uint32Array<ArrayBuffer>
  count = 0
  private prefix?: Uint32Array<ArrayBuffer>

  constructor(
    readonly stride: number,
    capacity: number,
  ) {
    this.data = new Float32Array(capacity * stride)
    this.words = new Uint32Array(this.data.buffer)
  }

  // Cache the view, not a snapshot: same-size rewrites remain visible.
  protected get liveWords(): Uint32Array<ArrayBuffer> {
    const used = this.count * this.stride
    if (used === this.words.length) return this.words
    if (this.prefix?.length !== used) this.prefix = this.words.subarray(0, used)
    return this.prefix
  }

  reserve(capacity: number): void {
    const size = capacity * this.stride
    if (size <= this.data.length) return
    const next = new Uint32Array(Math.max(size, this.data.length * 2, this.stride * 4))
    next.set(this.liveWords)
    this.prefix = undefined
    this.words = next
    this.data = new Float32Array(next.buffer)
  }

  protected allocate(): number {
    const base = this.count * this.stride
    if (base >= this.data.length) this.reserve(this.count + 1)
    this.count++
    return base
  }
}

// Shared indexed local geometry for repeated custom details. Build before use;
// one mesh object per distinct topology, not per placement. 32 B/vertex:
// float32x3 position, float32x3 normal, float32x2 UV. CCW fronts, u32 indices.
export class IndexedMesh extends Records {
  indices: Uint32Array
  indexCount = 0

  constructor(vertices = 32, indices = 48) {
    super(8, vertices)
    this.indices = new Uint32Array(indices)
  }

  vertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u = 0,
    v = 0,
  ): number {
    const i = this.allocate(),
      d = this.data
    d[i] = x
    d[i + 1] = y
    d[i + 2] = z
    d[i + 3] = nx
    d[i + 4] = ny
    d[i + 5] = nz
    d[i + 6] = u
    d[i + 7] = v
    return this.count - 1
  }

  triangle(a: number, b: number, c: number): void {
    const i = this.indexCount
    if (i + 3 > this.indices.length) {
      const next = new Uint32Array(Math.max(i + 3, this.indices.length * 2))
      next.set(this.indices)
      this.indices = next
    }
    this.indices[i] = a
    this.indices[i + 1] = b
    this.indices[i + 2] = c
    this.indexCount += 3
  }

  quad(a: number, b: number, c: number, d: number): void {
    this.triangle(a, b, c)
    this.triangle(a, c, d)
  }
}

// 48 B/instance. WGSL storage struct or equivalent vertex attributes:
//  0: vec3f centre (metres),        3: f32 emissive multiplier (linear HDR)
//  4: vec3f full dimensions XYZ,    7: u32 0xSMRRGGBB (shape, material, sRGB)
//  8: vec4f unit quaternion XYZW. Scale first, then rotate about centre.
// Bucket by Shape (and mesh identity for Shape.Mesh), not by Batch or material.
export const INSTANCE_WORDS = 12
const IDENTITY = quat()

// Emission, dimensions and tag are opaque words, even for a single shard.
function copyFinish(
  from: Uint32Array,
  i: number,
  to: Uint32Array,
  j: number,
  hist: Uint32Array | undefined,
): void {
  to[j + 3] = from[i + 3]
  to[j + 4] = from[i + 4]
  to[j + 5] = from[i + 5]
  to[j + 6] = from[i + 6]
  const tag = from[i + 7]
  to[j + 7] = tag
  if (hist) hist[tag >>> 28]++
}

// Long runs of one shape (a quay, a fleet of identical wheel rims) otherwise
// serialize every increment on the same counter. Split only full recounts;
// each lane spans the entire tag nibble and is consumed synchronously.
const shapeLanes = new Uint32Array(4 * 16)

export class Batch extends Records {
  visible = true
  castShadow = true
  // Optional conservative world-space culling sphere, independent of revision.
  // Leave null for mixed dynamic geometry. Cull each shadow view separately.
  bounds: { center: V3; radius: number } | null = null
  revision = 0
  // A playback batch can be a bit-exact view of a live revision. Lens-
  // dependent replacements (cars, pedestrians) never make this promise.
  declare recorded?: { readonly source: Batch; readonly revision: number }
  private readonly rotation = quat()
  private histogram?: Uint32Array
  private tallied = -1

  constructor(
    capacity = 64,
    readonly mesh: IndexedMesh | null = null,
  ) {
    super(INSTANCE_WORDS, capacity)
  }

  // Count only uploaded batches and large whole compounds, not the thousands
  // of small shard models. Once requested, tally tags while packing instead
  // of walking the entire 48-byte stream again. A slot rewrite can rewind
  // count just before shape(), so track the exact prefix, not just revision.
  /** @internal Borrowed until the next batch edit. */
  get shapeCounts(): Readonly<Uint32Array> {
    const hist = (this.histogram ??= new Uint32Array(Shape.Mesh + 1))
    if (this.tallied !== this.count) {
      const words = this.words, end = this.count * INSTANCE_WORDS
      let i = 7
      if (this.count >= 64) {
        shapeLanes.fill(0)
        for (; i < end - 3 * INSTANCE_WORDS; i += 4 * INSTANCE_WORDS) {
          shapeLanes[words[i] >>> 28]++
          shapeLanes[16 + (words[i + INSTANCE_WORDS] >>> 28)]++
          shapeLanes[32 + (words[i + 2 * INSTANCE_WORDS] >>> 28)]++
          shapeLanes[48 + (words[i + 3 * INSTANCE_WORDS] >>> 28)]++
        }
        for (let j = 0; j < hist.length; j++)
          hist[j] = shapeLanes[j] + shapeLanes[16 + j] + shapeLanes[32 + j] + shapeLanes[48 + j]
      } else hist.fill(0)
      for (; i < end; i += INSTANCE_WORDS) hist[words[i] >>> 28]++
      this.tallied = this.count
    }
    return hist
  }

  // Direct edits to data/words or count must call touch once after the edit.
  touch(): void {
    this.tallied = -1
    this.revision++
  }

  clear(): void {
    if (this.count === 0) return
    this.count = 0
    if (this.histogram) {
      this.histogram.fill(0)
      this.tallied = 0
    }
    this.revision++
  }

  shape(
    shape: Shape,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    color: number,
    material = Material.Concrete,
    rotation: Quat = IDENTITY,
    emissive = 0,
  ): number {
    const i = this.allocate(),
      d = this.data
    d[i] = x
    d[i + 1] = y
    d[i + 2] = z
    d[i + 3] = emissive
    d[i + 4] = sx
    d[i + 5] = sy
    d[i + 6] = sz
    this.words[i + 7] = (shape << 28) | (material << 24) | (color & 0xffffff)
    if (rotation === IDENTITY) {
      d[i + 8] = d[i + 9] = d[i + 10] = 0
      d[i + 11] = 1
    } else {
      // beamBetween has already written a unit quaternion into the scratch.
      const q = rotation === this.rotation ? rotation : normalizeQuat(rotation, this.rotation)
      d[i + 8] = q.x
      d[i + 9] = q.y
      d[i + 10] = q.z
      d[i + 11] = q.w
    }
    if (this.histogram && this.tallied === this.count - 1) {
      this.histogram[shape]++
      this.tallied = this.count
    } else this.tallied = -1
    this.revision++
    return this.count - 1
  }

  box(
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    color: number,
    material = Material.Concrete,
    emissive = 0,
  ): number {
    return this.shape(Shape.Box, x, y, z, sx, sy, sz, color, material, IDENTITY, emissive)
  }

  rotatedBox(
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    rotation: Quat,
    color: number,
    material = Material.Concrete,
    emissive = 0,
  ): number {
    return this.shape(Shape.Box, x, y, z, sx, sy, sz, color, material, rotation, emissive)
  }

  // +Y runs a -> b. Return -1 for coincident endpoints, never a zero-scale mesh.
  beamBetween(
    a: V3,
    b: V3,
    width: number,
    color: number,
    material = Material.Metal,
    shape = Shape.Cylinder,
    emissive = 0,
    depth = width,
  ): number {
    const x = b.x - a.x,
      y = b.y - a.y,
      z = b.z - a.z
    const len = Math.sqrt(x * x + y * y + z * z)
    if (len < 1e-6) return -1
    return this.shape(
      shape,
      a.x + x * 0.5,
      a.y + y * 0.5,
      a.z + z * 0.5,
      width,
      len,
      depth,
      color,
      material,
      alignY(x, y, z, this.rotation),
      emissive,
    )
  }

  // Keep appendTransformed's double-precision basis and addition order,
  // but issue one shape tally and no quaternion products.
  /** @internal Non-centred, axis-aligned box prefix on a normalized frame. */
  appendAlignedBoxes(local: Batch, position: V3, unit: Quat, count: number): void {
    if (!count) return
    let j = this.count * INSTANCE_WORDS
    const next = this.count + count
    if (next * INSTANCE_WORDS > this.data.length) this.reserve(next)
    if (this.histogram && this.tallied === this.count) {
      this.histogram[Shape.Box] += count
      this.tallied = next
    } else this.tallied = -1
    this.count = next
    this.revision++
    const { x, y, z, w } = unit
    const xx = 2 * x * x, yy = 2 * y * y, zz = 2 * z * z
    const xy = 2 * x * y, xz = 2 * x * z, yz = 2 * y * z
    const wx = 2 * w * x, wy = 2 * w * y, wz = 2 * w * z
    const m00 = 1 - yy - zz, m01 = xy - wz, m02 = xz + wy
    const m10 = xy + wz, m11 = 1 - xx - zz, m12 = yz - wx
    const m20 = xz - wy, m21 = yz + wx, m22 = 1 - xx - yy
    const src = local.data, dst = this.data, from = local.words, to = this.words
    const { x: tx, y: ty, z: tz } = position
    for (let i = 0; i < count * INSTANCE_WORDS; i += INSTANCE_WORDS, j += INSTANCE_WORDS) {
      const px = src[i], py = src[i + 1], pz = src[i + 2]
      dst[j] = m00 * px + m01 * py + m02 * pz + tx
      dst[j + 1] = m10 * px + m11 * py + m12 * pz + ty
      dst[j + 2] = m20 * px + m21 * py + m22 * pz + tz
      copyFinish(from, i, to, j, undefined)
      dst[j + 8] = x
      dst[j + 9] = y
      dst[j + 10] = z
      dst[j + 11] = w
    }
  }

  // Flatten a falling compound into one dynamic batch. Read the live records
  // even for shared models: paint, lights and geometry can change between draws.
  appendTransformed(
    local: Batch,
    position: V3,
    rotation: Quat,
    first = 0,
    count = local.count - first,
  ): void {
    if (!count) return
    if (local.mesh !== this.mesh)
      throw new Error('Compound and destination must share mesh geometry')
    const next = this.count + count
    if (next * INSTANCE_WORDS > this.data.length) this.reserve(next)
    // Tally the live tags, including direct edits to a whole model. For a
    // self-append those edits can affect the existing prefix too; recount on demand.
    const tally = this.tallied === this.count && local !== this ? this.histogram : undefined
    const dst = this.data,
      to = this.words,
      src = local.data,
      from = local.words
    let j = this.count * INSTANCE_WORDS
    let i = first * INSTANCE_WORDS
    const end = i + count * INSTANCE_WORDS
    const { x: tx, y: ty, z: tz } = position
    const { x, y, z, w } = normalizeQuat(rotation, this.rotation)
    this.count = next
    this.tallied = tally ? next : -1
    this.revision++
    // A lone centred, unrotated core needs no basis at all.
    if (
      (from[i] | from[i + 1] | from[i + 2]) << 1 === 0 &&
      from[i + 11] === 0x3f800000 &&
      (from[i + 8] | from[i + 9] | from[i + 10]) << 1 === 0
    ) {
      dst[j] = tx
      dst[j + 1] = ty
      dst[j + 2] = tz
      copyFinish(from, i, to, j, tally)
      dst[j + 8] = x
      dst[j + 9] = y
      dst[j + 10] = z
      dst[j + 11] = w
      i += INSTANCE_WORDS
      if (i === end) return
      j += INSTANCE_WORDS
    }
    // Singles and pairs (often aligned trim) benefit from the identity shortcut.
    // On mixed rigs prefer a straight quaternion product, except when adding
    // signed zero to a zero component could change the parent's bit pattern.
    const testIdentity = count <= 2 || x === 0 || y === 0 || z === 0 || w === 0
    // Expand the parent's basis once, keeping double precision through translation.
    const xx = 2 * x * x,
      yy = 2 * y * y,
      zz = 2 * z * z,
      xy = 2 * x * y,
      xz = 2 * x * z,
      yz = 2 * y * z,
      wx = 2 * w * x,
      wy = 2 * w * y,
      wz = 2 * w * z
    const m00 = 1 - yy - zz,
      m01 = xy - wz,
      m02 = xz + wy,
      m10 = xy + wz,
      m11 = 1 - xx - zz,
      m12 = yz - wx,
      m20 = xz - wy,
      m21 = yz + wx,
      m22 = 1 - xx - yy
    for (; i < end; i += INSTANCE_WORDS, j += INSTANCE_WORDS) {
      const px = src[i],
        py = src[i + 1],
        pz = src[i + 2]
      dst[j] = m00 * px + m01 * py + m02 * pz + tx
      dst[j + 1] = m10 * px + m11 * py + m12 * pz + ty
      dst[j + 2] = m20 * px + m21 * py + m22 * pz + tz
      if (
        testIdentity &&
        from[i + 11] === 0x3f800000 &&
        (from[i + 8] | from[i + 9] | from[i + 10]) << 1 === 0
      ) {
        dst[j + 8] = x
        dst[j + 9] = y
        dst[j + 10] = z
        dst[j + 11] = w
      } else {
        const a = src[i + 8],
          b = src[i + 9],
          c = src[i + 10],
          d = src[i + 11]
        dst[j + 8] = w * a + x * d + y * c - z * b
        dst[j + 9] = w * b - x * c + y * d + z * a
        dst[j + 10] = w * c + x * b - y * a + z * d
        dst[j + 11] = w * d - (x * a + y * b + z * c)
      }
      copyFinish(from, i, to, j, tally)
    }
  }
}

// Sample index = column + row * cols, increasing along +X and +Z. Heights
// are world Y; material is a Material ID, wetness and scorch are unorm8.
// Bump revision once per deformation wave, not once per sample.
export class TerrainGrid {
  revision = 0
  readonly heights: Float32Array<ArrayBuffer>
  readonly material: Uint8Array
  readonly wetness: Uint8Array
  readonly scorch: Uint8Array
  // Survey only. A pumped berth can start empty below the tide mark;
  // the solved hydraulic field owns every later change in level.
  dry?: Uint8Array
  minCol = Infinity
  minRow = Infinity
  maxCol = -1
  maxRow = -1

  private readonly spans: Uint32Array

  /** @internal Pairs of [left, right) columns, right = 0 for clean rows. */
  get dirtyRows(): Readonly<Uint32Array> {
    return this.spans
  }

  // Keep the enclosing rectangle for small edits, plus exact row spans so
  // distant impacts need not upload all the terrain between them. Accumulate
  // across physics steps until all four planes consume the same edits.
  mark(index: number): void {
    const row = Math.floor(index / this.cols)
    const col = index - row * this.cols
    this.minCol = Math.min(this.minCol, col)
    this.maxCol = Math.max(this.maxCol, col)
    this.minRow = Math.min(this.minRow, row)
    this.maxRow = Math.max(this.maxRow, row)
    const i = row * 2
    if (!this.spans[i + 1] || col < this.spans[i]) this.spans[i] = col
    if (col >= this.spans[i + 1]) this.spans[i + 1] = col + 1
  }

  uploaded(): void {
    if (this.maxRow >= 0) this.spans.fill(0, this.minRow * 2, (this.maxRow + 1) * 2)
    this.minCol = this.minRow = Infinity
    this.maxCol = this.maxRow = -1
  }

  constructor(
    readonly x: number,
    readonly z: number,
    readonly cols: number,
    readonly rows: number,
    readonly step: number,
    // The original centre lines also identify the survey shared by live
    // and historical grids. A crater must not reroute the old wheel paths.
    readonly survey: readonly { a: V3; b: V3; width: number }[] = [],
  ) {
    const n = cols * rows
    this.spans = new Uint32Array(rows * 2)
    this.heights = new Float32Array(n)
    this.material = new Uint8Array(n)
    this.wetness = new Uint8Array(n)
    this.scorch = new Uint8Array(n)
  }
}

// Charted, moving surface. Each node holds a float32 elevation followed by
// unorm8 foam, fluid coverage and residual moisture, in row-major order.
export interface FloodGrid {
  readonly x: number
  readonly z: number
  readonly cols: number
  readonly rows: number
  readonly step: number
  readonly data: Uint32Array<ArrayBuffer>
  revision: number
  low: number
  high: number
}

export interface WaterPlane {
  charted?: boolean // seabed already authored in TerrainGrid
  x: number
  y: number
  z: number // centre, still water height
  width: number
  depth: number // full XZ footprint
  color: number
  waves: number // amplitude in metres; animate with frame time and sky wind
}

export interface Sky {
  sun: V3 // unit vector towards the sun
  sunColor: number
  sunPower: number
  zenith: number
  horizon: number
  haze: number // extinction per metre
  wind: V3 // metres/second
  exposure: number // linear pre-tonemap multiplier
  cloud: number
  night: number
  rain: number
  dusk: number
}

// A passenger sees the sprung body of a recorded sedan, never today's
// traffic. Its trim, windscreen and enclosed sound share one exposure.
export interface Cabin {
  index: number
  time: number // source seconds at the lens, between recorded street exposures
  position: V3
  rotation: Quat
  paint: number
  speed: number // signed m/s along the car's forward axis
  brake: boolean
  wet: boolean
  dust: number
  stage: number
  scorch: number
  buckle: number
  struckSide: number
  jolt: number // damped chassis acceleration, normalized
  curvature: number
  swayRight: number // pendulum angles in the recorded body frame, radians
  swayBack: number
  cycle: number // one complete windscreen pass, in source time
  wiper: number // 0 parked, 1 end of sweep
}

export interface CameraFrame {
  eye: V3
  yaw: number
  pitch: number
  roll: number
  shake: V3 // presentation-only delta pitch, yaw, roll in radians
  fovY: number
  aspect: number
  near: number
  far: number
  focus: V3 // end of the eye-to-subject foreground cut, not a look-at target
  cutawayRadius: number // metres at focus, 0 disables; main camera only
  cab?: Cabin
}

export function createCamera(aspect = 16 / 9): CameraFrame {
  const pitch = 13 * DEG,
    focus = v3(0, 74, 0)
  const eye = madd(focus, forward(0, pitch), -90)
  eye.x += 17
  return {
    eye,
    yaw: 0,
    pitch,
    roll: 0,
    shake: v3(),
    fovY: 57 * DEG,
    aspect,
    near: 0.5,
    far: 6500,
    focus,
    cutawayRadius: 28,
  }
}

export function renderView(c: CameraFrame, out?: M4): M4 {
  return cameraView(c.eye, c.yaw + c.shake.y, c.pitch + c.shake.x, c.roll + c.shake.z, out)
}

export interface HeroMotion {
  costume?: ReturnType<import('../sim/costume').Costume['sample']>
  focus?: V3
  travel?: { lateral: number; forward: number }
  x: number
  y: number
  z: number
  yaw: number
  stride: number
  speed: number
  move?: import('../sim/combat').Move
  progress: number
  grip: boolean
  fallen: boolean
  fallAge?: number
  showroom?: boolean
  signature?: import('./world').Titan
}

export interface SkinPose {
  hero?: HeroMotion
  id: string // public/models/<id>.bin (BWT1), -color.webp, -normal.webp, -orm.webp
  matrices: Float32Array // 16 floats per joint, column-major rest-to-world including inverse bind
  scars?: Float32Array // local impacts in rest space, carried by the same skinned surface
  pressure?: Float32Array // live bearing: bind point + inverse radius², world normal + indentation
  charge: number // 0..1 threshold along dorsalOrder
  emissive: number // HDR scale on the active emissiveMask
  color: number
}

// Packed effects use the same sRGB convention as geometry. Radius in metres,
// power is linear HDR. Write a single contiguous buffer per list, no per-light draws.
export class PointLights extends Records {
  constructor(capacity = 32) {
    super(8, capacity)
  }

  // For a fire behind glass the last two words carry the material
  // address and suspended smoke. Ordinary sources clear both on reuse.
  add(x: number, y: number, z: number, radius: number, color: number, power: number, room = 0, layer = 0): void {
    const i = this.allocate(),
      d = this.data
    d[i] = x
    d[i + 1] = y
    d[i + 2] = z
    d[i + 3] = radius
    this.words[i + 4] = color
    d[i + 5] = power
    d[i + 6] = room
    d[i + 7] = layer
  }
}

export class Beams extends Records {
  constructor(capacity = 4) {
    super(12, capacity)
  }

  // vec3f from, f32 diameter, vec3f to, f32 power, u32 rim RGB, 3 padding words
  add(from: V3, to: V3, diameter: number, color: number, power: number): void {
    const i = this.allocate(),
      d = this.data
    d[i] = from.x
    d[i + 1] = from.y
    d[i + 2] = from.z
    d[i + 3] = diameter
    d[i + 4] = to.x
    d[i + 5] = to.y
    d[i + 6] = to.z
    d[i + 7] = power
    this.words[i + 8] = color
  }
}

export enum ParticleKind {
  Dust = 0,
  Soot = 1,
  Flame = 2,
  Steam = 3,
  Spray = 4,
  Spark = 5,
  Debris = 6,
  Glass = 7,
  ShockRing = 8,
  SmokeTrail = 9,
  Breath = 10,
  Pressure = 11,
  // Air motion only; these survive footage seeks but never occupy a sprite.
  Sweep = 12,
  Airburst = 13,
  Tread = 14,
}

interface SweptVolume {
  readonly center: V3
  readonly velocity: V3
  readonly radius: number
  readonly braced: boolean
}

// A record describes a burst, not one particle. time is the original simulation
// timestamp in seconds: on a skipped frame age from it, not from upload time.
// 0: vec3f position, f32 spawn radius (m); 4: vec3f velocity, f32 jitter (m/s)
// 8: u32 kind, count, seed, tint RGB; 12: f32 time, size (m), life (s), intensity.
export class ParticleQueue extends Records {
  constructor(capacity = 128) {
    super(16, capacity)
  }

  spawn(
    time: number,
    kind: ParticleKind,
    position: V3,
    velocity: V3,
    count: number,
    seed: number,
    size: number,
    life: number,
    jitter = 0,
    radius = 0,
    intensity = 1,
    tint = 0xffffff,
  ): void {
    if (count <= 0) return
    const i = this.allocate(),
      d = this.data,
      w = this.words
    d[i] = position.x
    d[i + 1] = position.y
    d[i + 2] = position.z
    d[i + 3] = radius
    d[i + 4] = velocity.x
    d[i + 5] = velocity.y
    d[i + 6] = velocity.z
    d[i + 7] = jitter
    w[i + 8] = kind
    w[i + 9] = count
    w[i + 10] = seed
    w[i + 11] = tint
    d[i + 12] = time
    d[i + 13] = size
    d[i + 14] = life
    d[i + 15] = intensity
  }

  // One actual swept sphere per fighter per tick. Alternate the bias towards
  // a broad shoulder so a fast fingertip can't monopolize a whole charge.
  wake(tick: number, volumes: readonly SweptVolume[]): void {
    let best: SweptVolume | undefined
    let peak = 0
    for (let i = 0; i < volumes.length; i++) {
      const v = volumes[i]
      const speed2 = lengthSq(v.velocity)
      if (speed2 <= 12 * 12) continue
      const bias = v.braced && !(tick & 1) ? 2.5 : 1
      const score = (speed2 - 12 * 12) * v.radius * bias
      if (score > peak) {
        peak = score
        best = v
      }
    }
    if (!best) return
    const { center, velocity, radius } = best
    const speed = Math.sqrt(lengthSq(velocity))
    const travel = Math.min(4, speed * STEP) * smoothstep(12, 32, speed)
    this.spawn(
      tick * STEP,
      ParticleKind.Sweep,
      center,
      velocity,
      1,
      0,
      radius,
      13 * STEP,
      0,
      0,
      travel,
    )
  }

  // Renderer only: consume this many records from data synchronously before the
  // next fixed step reuses them. Multiple presentations of a tick cannot re-emit.
  drain(): number {
    const n = this.count
    this.count = 0
    return n
  }
}

// One supply sample per two structural bays. Coverage includes both edges
// of the district and its coastal skirt, centred on the city datum.
export const FEED_SIDE = 72
export const FEED_STEP = 12

// Static optics reference scenery slots, not live Batch objects: replay
// reads the historical emission and visibility of the same fixtures.
export interface Lamp {
  readonly slot: number
  readonly offset: number
  readonly radius: number
  readonly optic: number
}

export interface DrawFrame {
  time: number
  camera: CameraFrame
  sky: Sky
  retained: Batch[] // register once; static or rebuilt by revision
  lamps?: readonly Lamp[]
  dynamic: Batch // transient, shared by every moving primitive
  terrain: TerrainGrid | null
  water: WaterPlane[]
  flood: FloodGrid | null
  ripples: Float32Array<ArrayBuffer> // x, z, birth time, amplitude (metres)
  voltage?: Uint8Array // row-major x + z * FEED_SIDE, 255 = mains, absent until the first trip
  spout?: Readonly<Condensation>
  lightning?: Flash
  skin: SkinPose | null
  rival: SkinPose | null
  lights: PointLights
  beams: Beams
  particles: ParticleQueue
  flash: number // additional linear exposure in stops
  damage: number // 0..1 lens-edge feedback
}

export function createSky(): Sky {
  return {
    sun: forward(38 * DEG, -35 * DEG),
    sunColor: 0xffecd2,
    sunPower: 4.2,
    zenith: 0x428dc4,
    horizon: 0xfff3df,
    haze: 0.00053,
    wind: v3(3, 0, -1),
    exposure: 1,
    cloud: 0.28,
    night: 0,
    rain: 0,
    dusk: 0,
  }
}

export function createFrame(camera = createCamera()): DrawFrame {
  return {
    time: 0,
    camera,
    sky: createSky(),
    retained: [],
    dynamic: new Batch(1024),
    terrain: null,
    water: [],
    flood: null,
    ripples: new Float32Array(12 * 4),
    skin: null,
    rival: null,
    lights: new PointLights(),
    beams: new Beams(),
    particles: new ParticleQueue(),
    flash: 0,
    damage: 0,
  }
}

// Call before gathering presentation-only data. Never discard queued tick events.
export function beginFrame(frame: DrawFrame, time: number): void {
  frame.time = time
  frame.dynamic.clear()
  frame.skin = frame.rival = null
  frame.lights.count = frame.beams.count = 0
  frame.flash = frame.damage = 0
}

// CPU fields refer to frame; GPU fields refer to gpuFrame, the latest completed
// timestamp sample. Null means unavailable, not zero or a CPU queue latency.
export interface GpuStats {
  adapter: string
  fallback: boolean
  width: number
  height: number
  frame: number
  submitMs: number
  timestampQuery: boolean
  gpuFrame: number | null
  gpuMs: number | null
  passesMs: Record<string, number>
  skippedQueries: number
  drawCalls: number
  instances: number
  triangles: number
  uploadBytes: number
  particles: number
  droppedSpawns: number
}
