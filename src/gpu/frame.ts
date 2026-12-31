import { FEED_SIDE, FEED_STEP } from '../core/scene'
import type { GpuStats, TerrainGrid } from '../core/scene'
import { OCCLUDER_STRIDE } from './occluders'

const COVER_WORDS = 256 * 256 * 8
export const PROBE_SIZE = [32, 16, 32] as const
// The square solar footprint and a strip of angular skylight share one
// filtered texture. 32 intervals need both endpoints plus the low cone.
export const WEATHER_SIZE = [256, 256 + 33 + 1] as const
export const SHELTER_BYTES = (COVER_WORDS + PROBE_SIZE[0] * PROBE_SIZE[1] * PROBE_SIZE[2] * 7) * 4

export interface Stage {
  device: GPUDevice
  format: GPUTextureFormat
  layout: GPUBindGroupLayout
  stats: GpuStats
  group: GPUBindGroup
  readonly camera: GPUBufferBinding
  readonly shelter: GPUBuffer
  readonly supply: GPUBuffer
  stamp: (label: string) => GPUComputePassTimestampWrites | undefined
}

// Keep the grid stride; no repacking or per-row buffer views.
function writeRect(
  stage: Stage,
  texture: GPUTexture,
  data: Uint8Array | Float32Array,
  layer: number,
  cols: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const stride = data.BYTES_PER_ELEMENT
  stage.device.queue.writeTexture(
    { texture, origin: [x, y, layer] },
    data.buffer,
    { offset: data.byteOffset + (x + y * cols) * stride, bytesPerRow: cols * stride },
    [width, height],
  )
  stage.stats.uploadBytes += width * height * stride
}

// Split separated impacts only when the saved transfer warrants another
// queue write. The byte budget keeps the three R8 planes coarser than R32F.
const SPLIT_BYTES = 32 * 1024
export function uploadGrid(
  stage: Stage,
  grid: TerrainGrid,
  texture: GPUTexture,
  data: Uint8Array | Float32Array,
  layer: number,
  fresh: boolean,
): void {
  const { cols, rows, minCol, maxCol, minRow, maxRow } = grid
  if (fresh || maxRow < 0) {
    writeRect(stage, texture, data, layer, cols, 0, 0, cols, rows)
    return
  }
  const width = maxCol - minCol + 1,
    height = maxRow - minRow + 1,
    limit = SPLIT_BYTES / data.BYTES_PER_ELEMENT
  if (cols * height <= limit) {
    writeRect(stage, texture, data, layer, cols, minCol, minRow, width, height)
    return
  }

  const spans = grid.dirtyRows
  let top = minRow,
    bottom = minRow,
    left = spans[minRow * 2],
    right = spans[minRow * 2 + 1]
  for (let y = minRow + 1; y <= maxRow; y++) {
    const end = spans[y * 2 + 1]
    if (!end) continue
    const start = spans[y * 2]
    const x0 = Math.min(left, start),
      x1 = Math.max(right, end)
    // A gap also spans untouched source rows in the browser's transfer.
    const gap = (y - bottom - 1) * cols
    const widening = (x1 - right + left - x0) * (bottom - top + 1)
    if (gap + widening > limit) {
      writeRect(stage, texture, data, layer, cols, left, top, right - left, bottom - top + 1)
      top = y
      left = start
      right = end
    } else {
      left = x0
      right = x1
    }
    bottom = y
  }
  writeRect(stage, texture, data, layer, cols, left, top, right - left, bottom - top + 1)
}

export const sceneTargets: GPUColorTargetState[] = [
  { format: 'rgba16float' },
  { format: 'rgba8unorm' },
  { format: 'rgba8unorm' },
  { format: 'rgba16float' },
]

export interface Targets {
  width: number
  height: number
  raw: GPUTextureView
  normal: GPUTextureView
  pigment: GPUTextureView
  motion: GPUTextureView
  reflection: GPUTextureView
  hdr: GPUTextureView
  depth: GPUTextureView
  output: GPUTextureView
}

export const globals = /* wgsl */ `
struct G {
  vp: mat4x4f,
  sunVP: array<mat4x4f, 3>,
  eye: vec4f,
  fwd: vec4f,
  right: vec4f,
  up: vec4f,
  sun: vec4f,
  sunlight: vec4f,
  zenith: vec4f,
  horizon: vec4f,
  focus: vec4f,
  wind: vec4f,
  screen: vec4f,
  terrain: vec4f,
  climate: vec4f,
  ripples: array<vec4f, 12>,
  tide: vec4f,
  priorVP: mat4x4f,
  sampleGrid: vec4f,
  spout: vec4f, // x, z, surface height, radius at peak wind
  cyclone: vec4f, // speed, marine fraction, condensation reach, angle
  shear: vec4f, // horizontal tilt (xz), ground translation (xz)
  columnHeat: vec4f, // finite trace contact (xyz), remaining flash
  gust: vec4f, // age, pressure impulse, lost condensation, vehicle lights at slot 32
  leader: vec4f, // cloud attachment xyz, channel radiant flux
  bolt: vec4f, // first air-to-object contact xyz, same flux
  bodies: array<vec4f, ${2 * OCCLUDER_STRIDE}>,
  cabEye: vec4f, // eye minus car centre; one-based serial, negative wet, zero off
  cabRotation: vec4f,
  cabDrive: vec4f, // speed, lens seconds, stroke cycle, struck side
  cabWear: vec4f, // dust, scorch, damage stage, buckle station
  outputSize: vec2f, // native film plane; screen.xy is the internal radiance grid
  mirrorSize: vec2f, // actual clipped shore raster, including a partial last tile
  cabSteer: vec4f, // grip cosine/sine, sine of wrist roll, wheel radians
}
struct Light {
  pos: vec3f,
  radius: f32,
  color: u32,
  power: f32,
  pad: vec2f,
}
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var shadowMap: texture_depth_2d_array;
@group(0) @binding(2) var shadowCmp: sampler_comparison;
@group(0) @binding(3) var tileSampler: sampler;
@group(0) @binding(4) var maps: texture_2d_array<f32>;
@group(0) @binding(5) var<storage, read> lightList: array<Light>;
@group(0) @binding(6) var groundTex: texture_2d<f32>;

struct BwFlood {
  origin: vec2f,
  size: vec2u,
  step: f32,
  low: f32,
  high: f32,
  spare: f32,
  data: array<vec2u>,
}
@group(0) @binding(7) var<storage, read> bwFlood: BwFlood;
@group(0) @binding(8) var<storage, read> bwCover: array<u32>;
@group(0) @binding(9) var bwProbes: texture_3d<f32>;
@group(0) @binding(11) var<uniform> bwMains: array<vec4u, ${(FEED_SIDE * FEED_SIDE) / 16}>;
@group(0) @binding(12) var bwCloudTransfer: texture_2d_array<f32>;
@group(0) @binding(13) var bwWeatherField: texture_2d<f32>;
const bwWeatherSize = vec2f(${WEATHER_SIZE});
const bwSolarSide = bwWeatherSize.x;
const bwSkySteps = bwWeatherSize.y - bwSolarSide - 2.0;

// A moving substation front belongs to the city, not the camera. The far
// skyline is outside this network, not an extrusion of the last dark row.
fn bwVoltage(xz: vec2f) -> f32 {
  if (g.sampleGrid.w == 0.0) { return 1.0; }
  let cell = vec2u(floor(xz / ${FEED_STEP}.0 + ${FEED_SIDE / 2}.0) + 1.0);
  if (any(cell < vec2u(1)) || any(cell > vec2u(${FEED_SIDE}))) { return 1.0; }
  let index = cell.x - 1u + ${FEED_SIDE}u * (cell.y - 1u);
  let word = bwMains[index >> 4u][(index >> 2u) & 3u];
  return f32((word >> ((index & 3u) * 8u)) & 255u) / 255.0;
}

// The higher storeys stay anchored to the datum, independent of camera
// pitch and the finer grid's page alignment. Cells cover two storeys.
const bwProbeSize = vec3f(${PROBE_SIZE.join(', ')});
const bwProbePitch = vec3f(6, 6.8, 6);
fn bwProbeOrigin() -> vec3f {
  let origin = (floor(g.focus.xz / bwProbePitch.xz) - 0.5 * bwProbeSize.xz) * bwProbePitch.xz;
  return vec3f(origin.x, 0, origin.y);
}

fn bwProbeAddress(cell: vec3u) -> u32 {
  return ${COVER_WORDS}u + 7u * (cell.x + u32(bwProbeSize.x) * (cell.y + u32(bwProbeSize.y) * cell.z));
}

// One wind field for the disc, its receivers, the view and the mirror.
// A shallow layer of local trades gives way to deep convection offshore.
const BW_SOLAR_CONE = 0.00465;
struct BwTrade {
  depth: f32,
  sunlit: f32,
  meters: f32,
  height: f32,
}

// A broad pool of maritime air crossed by smaller rolls along the wind.
// Neither field alone supplies the outline or the lighting of a cloud.
fn bwCondensate(q: vec2f, lod: f32) -> f32 {
  let cell = mat2x2f(0.6, -0.8, 0.8, 0.6) * q * vec2f(0.00031, 0.00039);
  let roll = mat2x2f(0.96, 0.28, -0.28, 0.96) * q * vec2f(0.00056, 0.00089);
  let body = textureSampleLevel(maps, tileSampler, cell + vec2f(0.33, 0.39), 6, lod).g;
  let tuft = textureSampleLevel(maps, tileSampler, roll + vec2f(0.27, 0.36), 7, lod + 0.76).g;
  return 0.62 * body + 0.50 * tuft + 0.47 * (g.climate.x - 0.28) + 0.23 * g.climate.z;
}

// The trade cells spread offshore as they approach the convergence lines.
// Stretch the radial footprint in basin space, not about the viewing ray:
// a wave, the camera and a shadow receiver must agree on the same parcel.
fn bwTradeCell(hit: vec2f, reach: f32) -> vec2f {
  return hit * inverseSqrt(0.64 + 0.000000075 * reach) - g.wind.xz * g.eye.w;
}
fn bwTrades(p: vec3f, dir: vec3f, scale: f32, lod: f32, lighting: bool) -> BwTrade {
  var bank: BwTrade;
  bank.height = 975.0 - 375.0 * g.climate.z;
  bank.meters = (bank.height - p.y) * scale;
  let hit = p.xz + dir.xz * bank.meters;
  let reach = dot(hit, hit);
  let end = mix(30250000.0, 67240000.0, g.climate.z);
  if (bank.meters <= 0.0 || reach >= end) { return bank; }

  // A slant chord averages tens of metres of condensate even for a
  // pinhole ray. Filter before condensation, not after thresholding the
  // isolated bright filaments in the dust and soot maps.
  let slant = min(scale, 4.0);
  let footprint = max(lod, 2.45 + 0.43 * slant);
  let humidity = bwCondensate(bwTradeCell(hit, reach), footprint);
  let mass = smoothstep(0.245, 0.78, humidity);
  let fetch = 1.0 - smoothstep(0.17 * end, end, reach);
  bank.depth = mass * fetch * (1.62 + 0.37 * slant);
  if (lighting && bank.depth > 0.0) {
    // Integrate the light path through the local column and its midpoint
    // toward the key. A gap at the top cannot light an opaque underside.
    let path = min(515.0, 168.0 / max(0.01, g.sun.y));
    let mid = hit + (0.5 * path) * g.sun.xz;
    let over = bwCondensate(bwTradeCell(mid, dot(mid, mid)), footprint);
    let cover = smoothstep(0.245, 0.78, over);
    let top = exp(-fetch * (mass + cover * (0.72 + 0.003 * path)));
    bank.sunlit = top * (0.67 - 0.43 * dir.y);
  }
  return bank;
}

// Falling ice is drawn out along the upper wind, then bent by crosswind
// shear. Broad streamers carry fine fibres; neither repeats as a sky tile.
fn bwIceColumn(hit: vec2f, lod: f32) -> f32 {
  let wind = g.wind.xz;
  let axis = wind * inverseSqrt(max(0.01, dot(wind, wind)));
  let high = hit - wind * (1.78 * g.eye.w);
  let u = dot(high, axis);
  let v = dot(high, vec2f(-axis.y, axis.x)) + 0.000006 * u * u;
  let plume = vec2f(u, v) * vec2f(0.000041, 0.000226) + vec2f(0.29, 0.63);
  let sheet = textureSampleLevel(maps, tileSampler, plume, 6, lod + 1.5).g;
  let thread = vec2f(u, v - 0.024 * u + 146.0 * sheet) * vec2f(0.000067, 0.00124);
  let fibre = textureSampleLevel(maps, tileSampler, thread, 7, lod + 2.9).g;
  return smoothstep(0.105, 0.73, sheet) * (0.022 + 0.154 * fibre);
}

fn bwIceDepth(p: vec3f, dir: vec3f, scale: f32, lod: f32) -> f32 {
  let meters = (5400.0 - p.y) * scale;
  if (meters <= 0.0 || meters >= 36000.0) { return 0.0; }
  return bwIceColumn(p.xz + dir.xz * meters, lod) * (1.0 - smoothstep(16000.0, 36000.0, meters));
}

fn bwCloudTransmission(depth: f32) -> f32 {
  // The storm key is already diffuse light from the shelf, not a clear
  // solar disc. Only its residual directional lobe crosses these folds.
  let extinction = 1.0 - 0.88 * g.climate.z - 0.59 * g.climate.y;
  return exp(-extinction * depth);
}

// The low source traverses a longer path below the distant deck. Use
// that column only for the direct beam; the measured sky includes it.
fn bwMarineDepth(scale: f32) -> f32 {
  return 0.098 * g.climate.x * max(0.0, scale - 2.8);
}

fn bwSunTransmission(p: vec3f) -> f32 {
  if (g.sun.y <= 0.0) { return 0.0; }
  let scale = 1.0 / max(0.01, g.sun.y);
  // Project along the sun, not along the camera ray. Both decks have
  // the same intersections along this column. Only the ice path fade
  // depends on the receiving height. Outside the field use the full
  // analytic path; keep the four filter taps inside even at the edge.
  let datum = p.xz - (scale * p.y) * g.sun.xz;
  let cell = datum * 0.25 - floor(g.focus.xz * 0.25);
  let halfSide = 0.5 * bwSolarSide;
  if (all(abs(cell) <= vec2f(halfSide - 0.5)) && p.y < 975.0 - 375.0 * g.climate.z) {
    let uv = (cell + halfSide) / bwWeatherSize;
    let mass = textureSampleLevel(bwWeatherField, tileSampler, uv, 0.0).xy;
    let fade = 1.0 - smoothstep(16000.0, 36000.0, (5400.0 - p.y) * scale);
    return bwCloudTransmission(mass.x + fade * mass.y);
  }
  let trades = bwTrades(p, g.sun.xyz, scale, 4.0, false);
  let ice = bwIceDepth(p, g.sun.xyz, scale, 4.0);
  return bwCloudTransmission(trades.depth + ice + bwMarineDepth(scale));
}

// Eight horizontal pages of 32 vertical bits. Keep all three axes locked
// to world cells, including in the reflected view. A 3.4 m storey spans
// exactly eight cells; the 4 cm phase fits a 28 cm deck into a single bit.
const bwCell = vec3f(0.75, 0.425, 0.75);
fn bwCoverOrigin() -> vec3f {
  let corner = floor(g.focus.xyz / bwCell) - 128.0;
  // Start the second word just above grade. The pavement probe and the
  // first two storeys then read their entire sky window from one page.
  return vec3f(corner.x, max(-32.0, corner.y), corner.z) * bwCell + vec3f(0, 0.04, 0);
}

fn bwBoltPoint(p: vec3f) -> vec3f {
  let axis = g.leader.xyz - g.bolt.xyz;
  let t = saturate(dot(p - g.bolt.xyz, axis) / max(1.0, dot(axis, axis)));
  return g.bolt.xyz + t * axis;
}

// Bilinear weights belong to visibility, not to packed height bits.
// Lanes are NW, NE, SW, SE throughout the stencil.
fn bwCoverQuad(at: u32) -> vec4u {
  return vec4u(bwCover[at], bwCover[at + 1u], bwCover[at + 256u], bwCover[at + 257u]);
}

fn bwWeights(base: vec2f) -> vec4f {
  let f = fract(base);
  return vec4f(1.0 - f.x, f.x, 1.0 - f.x, f.x) * vec4f(1.0 - f.y, 1.0 - f.y, f.y, f.y);
}

// A thin floor is one bit high. March in horizontal columns, intersecting
// the entire vertical interval occupied by each step. Steep rays take far
// fewer fetches than marching at the finest (vertical) voxel pitch.
fn bwThrough(p: vec3f, q: vec3f) -> f32 {
  let delta = (q - p) / bwCell;
  let extent = abs(delta);
  let steps = clamp(ceil(max(max(extent.x, extent.z), extent.y / 12.0)), 1.0, 24.0);
  let step = delta / steps;
  let origin = (p - bwCoverOrigin()) / bwCell;
  let edge = max(abs(origin.x - 128.0), abs(origin.z - 128.0));
  if (edge >= 125.0 || origin.y < 0.0 || origin.y >= 256.0) { return 1.0; }
  let span = 0.5 * abs(step.y);
  var open = 1.0;
  for (var i = 0.5; i < steps; i += 1.0) {
    let mid = origin + i * step;
    if (any(mid.xz < vec2f(1.0, 2.0)) || any(mid.xz >= vec2f(255.0, 254.0)) ||
        mid.y + span < 0.0 || mid.y - span >= 256.0) { break; }
    let y = vec2u(clamp(mid.y + vec2f(-span, span), vec2f(0), vec2f(255)));
    let bit = y.x & 31u;
    let at = u32(mid.x) + 256u * u32(mid.z) + (y.x >> 5u) * 65536u;
    var wall = bwCover[at] >> bit;
    if ((y.y >> 5u) != (y.x >> 5u)) { wall |= bwCover[at + 65536u] << (32u - bit); }
    let width = min(31u, y.y - y.x);
    wall &= 0xffffffffu >> (31u - width);
    if (wall == 0u) { continue; }
    // Finite emitting volume. A glancing pass through the corner of a
    // column intercepts part of it; a broad wall intercepts the whole cone.
    let h = y.x + firstTrailingBit(wall);
    let chart = mid.xz - 0.5;
    let index = u32(chart.x) + 256u * u32(chart.y) + (h >> 5u) * 65536u;
    let covered = bwCoverQuad(index) & vec4u(1u << (h & 31u));
    open *= dot(bwWeights(chart), select(vec4f(0), vec4f(1), covered == vec4u(0u)));
    if (open < 0.04) { break; }
  }
  return mix(open, 1.0, smoothstep(109.0, 125.0, edge));
}

// World height in metres, foam, liquid coverage and residual film.
fn bwFloodNode(cell: vec2i) -> vec4f {
  if (bwFlood.size.x == 0u) { return vec4f(g.tide.x, 0, 0, 0); }
  let p = vec2u(clamp(cell, vec2i(0), vec2i(bwFlood.size) - 1));
  let node = bwFlood.data[p.x + p.y * bwFlood.size.x];
  return vec4f(bitcast<f32>(node.x), unpack4x8unorm(node.y).xyz);
}

fn bwFloodAt(xz: vec2f) -> vec4f {
  if (bwFlood.size.x == 0u) { return vec4f(g.tide.x, 0, 0, 0); }
  let grid = (xz - bwFlood.origin) / bwFlood.step;
  if (any(grid < vec2f(0)) || any(grid > vec2f(bwFlood.size) - 1.0)) {
    return vec4f(g.tide.x, 0, 0, 0);
  }
  // Rows run south. Both triangles share SW and NE, just as on the CPU.
  let nw = vec2i(grid);
  let f = fract(grid);
  let lower = f.x + f.y > 1.0;
  let corner = bwFloodNode(select(nw, nw + 1, lower));
  let ne = bwFloodNode(nw + vec2i(1, 0));
  let sw = bwFloodNode(nw + vec2i(0, 1));
  let w = select(f, 1.0 - f.yx, lower);
  return corner + ((ne - corner) * w.x + (sw - corner) * w.y);
}

// Alpha channels carry the ambient and direct shares of the reflected
// light, not opacity. The transport pass restores coverage for the air pass.
struct BwScene {
  @location(0) light: vec4f,
  @location(1) normal: vec4f,
  @location(2) pigment: vec4f,
  @location(3) motion: vec4f, // previous world position minus current, valid
}
fn bwFoldOct(v: vec2f) -> vec2f {
  return (1.0 - abs(v.yx)) * select(vec2f(-1), vec2f(1), v >= vec2f(0));
}

fn bwNormal(code: vec2f) -> vec3f {
  let oct = 2.0 * code - 1.0;
  let z = 1.0 - abs(oct.x) - abs(oct.y);
  return normalize(vec3f(select(oct, bwFoldOct(oct), z < 0.0), z));
}

fn bwPack(color: vec3f, n: vec3f, rough: f32, metal: f32,
          albedo: vec3f, fill: f32, direct: f32) -> BwScene {
  let oct = n.xy / max(0.00001, dot(abs(n), vec3f(1)));
  let code = select(oct, bwFoldOct(oct), n.z < 0.0) * 0.5 + 0.5;
  return BwScene(vec4f(color, saturate(fill)), vec4f(code, max(0.045, rough), metal),
                 vec4f(sqrt(saturate(albedo)), direct), vec4f(0));
}

fn bwOpen(color: vec3f) -> BwScene {
  return BwScene(vec4f(color, 0), vec4f(0), vec4f(0), vec4f(0));
}

fn bwMirror(lit: BwScene, p: vec3f) -> vec4f {
  return vec4f(lit.light.rgb, dot(p - g.eye.xyz, g.fwd.xyz));
}
`
