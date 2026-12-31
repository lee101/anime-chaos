import { Material } from '../core/scene'
import type { DrawFrame, TerrainGrid, WaterPlane } from '../core/scene'
import { globals, sceneTargets, uploadGrid } from './frame'
import type { Stage, Targets } from './frame'
import { lighting } from './lighting'
import { OCCLUDER_STRIDE } from './occluders'
import { streetSurvey } from './street-survey'
import { water } from './water'
import { waterSurvey } from './water-survey'

// Two seven-cell strips across a patch. Neighbouring rows share eight
// posts instead of evicting a district-wide row from the vertex cache.
const stripWidth = 7
const patchSide = 2 * stripWidth
const patchIndices = (2 * (stripWidth + 1) + 1) * patchSide * 2
const levelIndices = 2 * (4 * patchSide + 1)
const viewCount = 5
const levelOffset = viewCount - 1 // sun draws 1..3 have level companions 5..7
const bedView = viewCount + 3 // main-eye strips behind the charted water
// A shore crossing a patch can send just the deep quarters behind the
// chart. Seven rows of the existing left strip are a complete quarter.
const quarterIndices = patchIndices / 4
const bankView = bedView + 1
const toeView = bankView + 1
const drawCount = toeView + 1
const patchSlots = bankView + 8 // four quarters per source in each shore list
const rangeWords = 6
const commandBytes = 5 * 4
const patchLayout: GPUVertexBufferLayout = {
  arrayStride: 4,
  stepMode: 'instance',
  attributes: [{ shaderLocation: 0, offset: 0, format: 'uint16x2' }],
}

const landVisibility = /* wgsl */ `
struct LandDraw {
  indices: u32,
  count: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
}
struct LandRange {
  height: vec2f,
  north: vec2f, // west and east quarter maxima
  south: vec2f,
}
@group(1) @binding(0) var<storage, read> ranges: array<LandRange>;
@group(1) @binding(1) var<storage, read_write> commands: array<LandDraw, ${drawCount}>;
@group(1) @binding(2) var<storage, read_write> patches: array<u32>;

fn landSubmit(draw: u32, origin: vec2u) {
  let slot = atomicAdd(&commands[draw].count, 1u);
  if (slot == 0u) {
    let level = draw >= ${viewCount}u && draw < ${bedView}u;
    let strips = select(${patchIndices}u, ${quarterIndices}u, draw >= ${bankView}u);
    commands[draw].indices = select(strips, ${levelIndices}u, level);
    commands[draw].firstIndex = select(0u, ${patchIndices}u, level);
  }
  let base = select(draw, ${bankView + 4}u, draw == ${toeView}u);
  patches[base * arrayLength(&ranges) + slot] = origin.x | (origin.y << 16u);
}

// A dry dock or a deep cut can lower the chart minimum across the entire
// district. Only chart triangles within a possible depth tie matter here.
// For bed depth w and chart depth v, |near/w - near/v| <= epsilon implies
// |v/w - 1| <= q/(1-q), q = epsilon * far / near. Project that interval
// along the whole patch's eye rays, expanding both ways and by a pixel.
fn landChartLow(p: vec3f, halfSize: vec3f, far: f32, low: f32) -> f32 {
  let q = 0.000032 * far / g.zenith.w;
  if (q >= 0.25) { return low; }
  let pixel = 2.0 * far * g.fwd.w * max(g.right.w / g.screen.x, 1.0 / g.screen.y);
  let reach = halfSize.xz + (q * (abs(p.xz - g.eye.xz) + halfSize.xz) + pixel) / (1.0 - q);
  let centre = p.xz - bwFlood.origin;
  let last = vec2f(bwFlood.size - 1u);
  let a = vec2u(clamp(floor((centre - reach) / bwFlood.step), vec2f(0), last));
  let b = vec2u(clamp(ceil((centre + reach) / bwFlood.step), vec2f(0), last));
  // At long range stick to the district bound. Include every support,
  // even a dry one, and the still datum of the duplicate rim and skirt.
  if ((b.x - a.x + 1u) * (b.y - a.y + 1u) > 256u) { return low; }
  var head = g.tide.x;
  for (var z = a.y; z <= b.y; z++) {
    let row = z * bwFlood.size.x;
    for (var x = a.x; x <= b.x; x++) {
      head = min(head, bitcast<f32>(bwFlood.data[row + x].x));
    }
  }
  return head;
}

// Submit the deep bed AFTER the chart so early Z can reject it. Nothing
// is removed: a drained triangle still gets the exact terrain and finish.
// Retain the original 32 ppm depth guard and 5 cm pad, including on ties.
fn landEye(i: u32, origin: vec2u, p: vec3f, halfSize: vec3f, far: f32) {
  let top = p.y + halfSize.y;
  let near = g.zenith.w;
  var low = select(g.tide.x, min(g.tide.x, bwFlood.low), bwFlood.size.x != 0u);
  let cell = vec2u((origin.x >> 2u) * ${stripWidth}u, origin.y);
  let split = all(cell + ${patchSide}u < textureDimensions(groundTex)) && p.y - halfSize.y < g.tide.x;
  var peaks = vec4f(top);
  if (split && top >= low) {
    peaks = vec4f(ranges[i].north, ranges[i].south) + 0.05;
  }
  var deep = near * (low - peaks) > vec4f(0.000032 * (g.eye.y - low) * far);
  if (low < g.tide.x) {
    // A small wake often changes the minimum but not a single decision.
    // Only survey the chart if a higher bound could move a strip.
    let possible = near * (g.tide.x - peaks) > vec4f(0.000032 * (g.eye.y - g.tide.x) * far);
    if (any(possible != deep)) {
      low = landChartLow(p, halfSize, far, low);
      deep = near * (low - peaks) > vec4f(0.000032 * (g.eye.y - low) * far);
    }
  }
  if (all(deep)) {
    landSubmit(${bedView}u, origin);
  } else if (any(deep)) {
    for (var j = 0u; j < 4u; j++) {
      let corner = vec2u(j & 1u, j >> 1u) * vec2u(4u, ${stripWidth}u);
      landSubmit(select(${bankView}u, ${toeView}u, deep[j]), origin + corner);
    }
  } else {
    landSubmit(0u, origin);
  }
}

// Test the full height envelope against the actual raster matrices,
// including temporal jitter. An interval bound on w also covers patches
// straddling the eye. Leave depth clipping to the fixed function unit.
fn landView(view: u32, vp: mat4x4f, p: vec3f, halfSize: vec3f, origin: vec2u, i: u32) {
  let clip = vp * vec4f(p, 1.0);
  let span = abs(vp[0].xyw) * halfSize.x + abs(vp[1].xyw) * halfSize.y +
             abs(vp[2].xyw) * halfSize.z;
  if (any(abs(clip.xy) > span.xy + (clip.w + span.z))) { return; }
  if (view == 0u && g.tide.z > 0.0 && g.tide.w > 0.0) {
    landEye(i, origin, p, halfSize, clip.w + span.z);
  } else {
    landSubmit(view, origin);
  }
}

@compute @workgroup_size(64)
fn landCull(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= arrayLength(&ranges)) { return; }
  let side = ${patchSide}u;
  let size = textureDimensions(groundTex);
  let columns = (size.x - 2u) / side + 1u;
  let origin = vec2u(i % columns, i / columns) * side;
  let height = ranges[i].height;
  let radius = 0.5 * f32(side) * g.terrain.z;
  let xz = g.terrain.xy + vec2f(origin) * g.terrain.z + radius;
  let p = vec3f(xz.x, 0.5 * (height.x + height.y), xz.y);
  let extent = vec3f(radius, 0.5 * (height.y - height.x), radius) + 0.05;
  // In eye lists, store the strip column above two flag bits, not the
  // post number. Both whole patches and odd quarters decode without a
  // remainder per vertex. The sun lists still use plain post addresses.
  let column = (i % columns) * 8u;
  var eyeOrigin = vec2u(column, origin.y);
  // Require matching neighbours for the central differences on the rim.
  // A missing neighbour clamps to the edge post. A level seabed still
  // reads its centre height; only a datum patch can skip that too.
  if (height.x == height.y &&
      (origin.x == 0u || all(ranges[i - 1u].height == height)) &&
      (origin.x + side >= size.x - 1u || all(ranges[i + 1u].height == height)) &&
      (origin.y == 0u || all(ranges[i - columns].height == height)) &&
      (origin.y + side >= size.y - 1u || all(ranges[i + columns].height == height))) {
    eyeOrigin.x |= select(2u, 1u, height.x == 0.0);
  }
  landView(0u, g.vp, p, extent, eyeOrigin, i);
  // Equal extrema certify every post, not just the corners. Keep partial
  // patches on the original strips so a clamped centre never meets a rim.
  let level = height.x == height.y && all(origin + side < size);
  let offset = select(0u, ${levelOffset}u, level);
  landView(offset + 1u, g.sunVP[0], p, extent, origin, i);
  landView(offset + 2u, g.sunVP[1], p, extent, origin, i);
  landView(offset + 3u, g.sunVP[2], p, extent, origin, i);
  // A level patch always faces up. Only omit it if the reflected eye
  // is below its back face; keep every cut, bank and exposed dry basin.
  let reflected = 2.0 * g.tide.x - p.y;
  let submerged = bwFlood.size.x == 0u && height.y + 0.05 < g.tide.x;
  if (g.tide.w > 0.0 && !submerged && (height.x != height.y || g.eye.y <= reflected + 0.05)) {
    landView(4u, g.vp, vec3f(p.x, reflected, p.z), extent, vec2u(column, origin.y), i);
  }
}
`

const landscape = /* wgsl */ `
@group(1) @binding(0) var landState: texture_2d_array<u32>;

struct LandSurface {
  @builtin(position) clip: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) weights: vec4f,
  @location(3) state: vec4f,
  @location(4) lane: vec4f,
  @location(5) flood: vec4f,
  @location(6) street: vec4f,
  @location(7) apron: vec3f,
}

fn landPosition(cell: vec2i) -> vec3f {
  let xz = g.terrain.xy + vec2f(cell) * g.terrain.z;
  return vec3f(xz.x, textureLoad(groundTex, cell, 0).r, xz.y);
}

// Four bits per local coordinate. Fold a partial last strip onto its
// outermost post, making only the extra triangles degenerate.
fn landCell(i: u32, origin: vec2u, size: vec2u) -> vec2i {
  return vec2i(min(origin + vec2u(i & 15u, i >> 4u), size - 1u));
}

@vertex fn landDepth(@builtin(vertex_index) i: u32, @location(0) origin: vec2u) -> @builtin(position) vec4f {
  let p = landPosition(landCell(i, origin, textureDimensions(groundTex)));
  return g.vp * vec4f(p, 1.0);
}

// Only a scuffed, depressed post can register a bearing. The current pose
// squeezes the film away; the same depression can fill once unloaded.
// Use the rendered palette, not a second history that goes stale on seek.
fn landBearing(p: vec3f, first: i32) -> f32 {
  let body = g.bodies[first];
  let offset = body.xyz - p;
  if (dot(offset, offset) >= body.w) { return 0.0; }
  var load = 0.0;
  for (var i = 1; i < ${OCCLUDER_STRIDE}; i++) {
    let site = g.bodies[first + i];
    let d = site.xyz - p;
    load = max(load, 1.65 - dot(d, d) / site.w);
  }
  return saturate(1.6 * load);
}

@vertex fn landVertex(@builtin(vertex_index) i: u32, @location(0) origin: vec2u) -> LandSurface {
  let size = textureDimensions(groundTex);
  let level = origin.x & 3u;
  let cell = landCell(i, vec2u((origin.x >> 2u) * ${stripWidth}u, origin.y), size);
  let xz = g.terrain.xy + vec2f(cell) * g.terrain.z;
  var p = vec3f(xz.x, 0.0, xz.y);
  var bend = 0.0;
  var n = vec3f(0.0, 1.0, 0.0);
  if (level != 1u) { p.y = textureLoad(groundTex, cell, 0).r; }
  if (level == 0u) {
    let lo = max(cell - vec2i(1), vec2i(0));
    let hi = min(cell + vec2i(1), vec2i(size) - vec2i(1));
    let east = textureLoad(groundTex, vec2i(hi.x, cell.y), 0).r;
    let west = textureLoad(groundTex, vec2i(lo.x, cell.y), 0).r;
    let south = textureLoad(groundTex, vec2i(cell.x, hi.y), 0).r;
    let north = textureLoad(groundTex, vec2i(cell.x, lo.y), 0).r;
    let slope = vec2f(east - west, south - north) / (vec2f(hi - lo) * g.terrain.z);
    // The concave toe catches fines and the convex shoulder exposes coarse fill.
    bend = clamp((east + west + south + north - 4.0 * p.y) / g.terrain.z, -1.0, 1.0);
    n = normalize(vec3f(-slope.x, 1.0, -slope.y));
  }

  // Interpolate material coverage, never numerical material IDs. The
  // residual weight is intact paving or lawn. Damage fields stay continuous.
  let mat = textureLoad(landState, cell, 0, 0).r;
  let rock = select(mat, ${Material.Ruin}u, mat == ${Material.Stone}u);
  let kinds = vec4u(${Material.Road}u, ${Material.Earth}u, ${Material.Ruin}u, ${Material.Sand}u);
  let weights = select(vec4f(0.0), vec4f(1.0), kinds == vec4u(rock));
  // The fine terrain subdivides the same SW–NE triangles. Film changes
  // the finish only; never write it back into the sea-ingress channel.
  let flood = bwFloodAt(p.xz);
  let moisture = textureLoad(landState, cell, 1, 0).r;
  let cover = select(flood.z, select(0.0, 1.0, moisture == 255u), bwFlood.size.x == 0u);
  // Don't smear a submerged post's saturation all the way up the cliff.
  // Its capillary fringe is measured in vertical metres in landFinish.
  let wet = max(flood.w, select(f32(moisture) / 255.0, 0.706 * g.climate.z, moisture == 255u));
  let deposit = select(0.0, 1.0, mat == ${Material.Ruin}u);
  let charred = f32(textureLoad(landState, cell, 2, 0).r) / 255.0;
  let grass = select(0.0, 1.0, mat == ${Material.Leaf}u);
  // Interpolate signed metres, never wrapped stripe phase. No track field
  // in open yards or junctions where a carriageway can't be identified.
  var lane = vec4f(0.0);
  var street = vec4f(0.0);
  var apron = vec3f(0.0);
  if (mat == ${Material.Road}u || mat == ${Material.Concrete}u) {
    let wear = textureLoad(landState, cell, 3, 0).r;
    let kind = wear >> 6u;
    if (mat == ${Material.Road}u && kind != 0u) {
      lane = vec4f((f32(wear & 63u) - 32.0) * 0.375, f32(kind), 1.0, f32(kind * kind));
    } else if (mat == ${Material.Concrete}u && wear != 0u && moisture != 255u) {
      apron = vec3f((f32(wear) - 128.0) * 0.02, 1.0, 0.0);
    }
    let code = textureLoad(landState, cell, 4, 0).r;
    if (code >= 32u) {
      street = vec4f((f32(code) - 128.0) * 0.02, 1.0, 0.0, 0.0);
    } else {
      street.z = f32(code) / 31.0;
    }
    if (charred > 0.0 && p.y < -0.02) {
      let pressed = smoothstep(0.02, 0.135, -p.y) * smoothstep(0.0, 0.30, charred);
      let load = max(landBearing(p, 0), landBearing(p, ${OCCLUDER_STRIDE}));
      apron.z = pressed;
      street.w = pressed * load;
    }
  }
  return LandSurface(g.vp * vec4f(p, 1.0), p, n, weights, vec4f(wet, charred, grass, bend),
                     lane, vec4f(flood.x, cover, deposit, flood.w), street, apron);
}

fn landLinear(c: vec3f) -> vec3f {
  return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045));
}

struct LandFinish {
  normal: vec3f,
  albedo: vec3f,
  rough: f32,
}

// Loose chippings on top of the rolled aggregate. One clipped facet inside
// a skew 54 mm site; even the largest stone and its socket fit inside the
// site. xy is the raised normal, z is exposed area, w is the recessed toe.
fn landChip(xz: vec2f, pixel: f32, density: f32, grit: f32) -> vec4f {
  let axes = mat2x2f(0.8, -0.6, 0.34, 0.995);
  let site = axes * xz / 0.054;
  let seed = bwHash2(floor(site));
  if (seed >= density) { return vec4f(0.0); }
  let size = 0.08 + 0.16 * fract(seed * 37.7);
  let shift = (fract(seed * vec2f(103.5, 73.7)) - 0.5) * (0.72 - 2.0 * size);
  let q = fract(site) - 0.5 - shift;
  let bevel = abs(q);
  let radius = max(max(bevel.x, bevel.y), 0.69 * (bevel.x + bevel.y)) + 0.07 * grit;
  let width = max(0.05, pixel / 0.054);
  let area = saturate(size / width) * saturate(12.0 * (density - seed));
  let cap = area * saturate(0.5 + (size - radius) / width);
  let toe = area * saturate(0.5 + (size + 0.06 - radius) / width) - cap;
  return vec4f(((q / size) * axes) * (0.28 * cap - 0.09 * toe), cap, toe);
}

// One short capillary packet per rain site. Jitter the next strike only
// after its predecessor dies; the centre never scrolls with wind or eye.
// Even the last crest stays inside its own site, so no neighbour search.
fn landRain(xz: vec2f, pixel: f32) -> vec2f {
  let turn = mat2x2f(0.8, -0.6, 0.6, 0.8);
  let site = turn * xz / 0.30;
  let cell = floor(site);
  let seed = bwHash2(cell);
  let clock = g.eye.w * (2.3 + 1.4 * seed) + fract(43.3 * seed);
  let age = fract(clock);
  let strike = bwHash2(cell + vec2f(17.0, -11.0) * floor(clock));
  let jitter = 0.086 * (fract(strike * vec2f(67.7, 97.3)) - 0.5);
  let q = (0.30 * (fract(site) - 0.5) - jitter) * turn;
  let r = max(0.001, length(q));
  let d = r - (0.007 + 0.073 * age);
  let crest = bwBand(d - 0.008, 0.008, pixel) - bwBand(d + 0.008, 0.008, pixel);
  let envelope = smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.18, 1.0, age));
  let radial = q / r;
  let lee = clamp(0.021 * dot(radial, g.wind.xz), -0.32, 0.32);
  return radial * (crest * envelope * (0.032 + 0.036 * strike) *
                   (1.0 + lee) * (1.0 - smoothstep(0.084, 0.106, r)));
}

fn landFinish(f: LandSurface, handedness: f32) -> LandFinish {
  let dpX = dpdx(f.p);
  let dpY = dpdy(f.p);
  // The planar eye reverses screen winding, not world-space relief.
  let face = handedness * normalize(cross(dpY, dpX));
  let broken = smoothstep(0.04, 0.52, 1.0 - face.y);
  let n = normalize(mix(f.n, face, 0.14 + 0.48 * broken));
  let skew = vec2f(0.39, -0.67);
  let uv = f.p.xz + f.p.y * skew;
  let dx = dpX.xz + dpX.y * skew;
  let dy = dpY.xz + dpY.y * skew;
  let turn = mat2x2f(1.0, -1.0, 1.0, 1.0) * (1.0 / 109.0);
  let weather = textureSampleGrad(maps, tileSampler, turn * uv, 2, turn * dx, turn * dy).g;

  // Sharpen the road edge without exposing the diagonal of every grid cell.
  let bands = f.weights * f.weights;
  let rest = max(0.0, 1.0 - dot(f.weights, vec4f(1.0)));
  let total = rest * rest + dot(bands, vec4f(1.0));
  let m = bands / total;
  let footprint = max(0.001, sqrt(max(dot(dpX, dpX), dot(dpY, dpY))));
  let vertical = abs(dpX.y) + abs(dpY.y);
  // Normalise before differentiating: a site outside the measured strip
  // must not pull a joint sideways at an end, driveway or fresh break.
  let drain = f.street.x / max(0.001, f.street.y);
  let rear = f.apron.x / max(0.001, f.apron.y);
  let acrossDrain = vec2f(dpdx(drain), dpdy(drain));
  let acrossRear = vec2f(dpdx(rear), dpdy(rear));
  let hollow = f.state.w;
  let pocket = smoothstep(0.01, 0.45, hollow);
  let crest = smoothstep(0.03, 0.62, -hollow);
  let broad = clamp(4.0 * (weather - 0.333), -0.6, 0.6);
  let lawn = min(rest, f.state.z) * rest / total;
  let slabWeight = rest * rest / total - lawn;

  // Only open cuts need the skewed mineral chart. The wearing course stays
  // on its original posts as they drop, registered to the overlying paint.
  // A clean street reads one base stock rather than all four. Differentiate
  // the blended height below, never inside a material-dependent branch.
  let mineral = max(smoothstep(0.001, 0.12, 1.0 - f.n.y), lawn + m.y + m.z + m.w);
  var dirt = vec3f(0.0);
  var rubble = vec3f(0.0);
  var paving = vec3f(0.0);
  var asphalt = vec3f(0.0);
  if (mineral > 0.0 || f.state.y > 0.0 || broken > 0.0) {
    dirt = textureSampleGrad(maps, tileSampler, uv / 8.5, 2, dx / 8.5, dy / 8.5).rgb;
    rubble = textureSampleGrad(maps, tileSampler, uv / 12.5, 3, dx / 12.5, dy / 12.5).rgb;
  }
  // Running bond: stagger the short returns, not the long bedding seam.
  // Whole courses keep the scan, fall and arrises registered when a
  // retaining wall falls or a new view opens over the same pavement.
  let course = vec2f(1.8, 1.05);
  let row = floor(f.p.z / course.y);
  let panel = f.p.xz / course + vec2f(fract(0.5 * row), 0.0);
  var batch = 0.0;
  if (slabWeight > 0.0) {
    // Re-bed each pour within the scan. The surface breaks at the tooled
    // joint, but settlement and fissures below still cross the whole walk.
    batch = bwHash2(floor(panel));
    let chart = f.p.xz / 5.5 + fract(batch * vec2f(31.1, 73.5));
    paving = textureSampleGrad(maps, tileSampler, chart, 0, dpX.xz / 5.5, dpY.xz / 5.5).rgb;
  }
  if (m.x > 0.0) {
    asphalt = textureSampleGrad(maps, tileSampler, f.p.xz / 11.0, 1, dpX.xz / 11.0, dpY.xz / 11.0).rgb;
  }
  let grit = clamp(mineral * (3.1 * (dirt.g - 0.333) + 1.4 * (rubble.g - 0.557)) +
                   4.6 * m.x * (asphalt.g - 0.331) + 6.2 * slabWeight * (paving.g - 0.798), -0.65, 0.65);
  let grass = mix(vec3f(0.32, 0.415, 0.215), vec3f(0.51, 0.51, 0.275),
                  saturate(0.36 + broad + 0.23 * crest - 0.29 * pocket)) * (0.57 + dirt.r);
  let sand = vec3f(0.86, 0.785, 0.65) * (1.0 + 0.17 * grit + 0.09 * broad);
  // Ruin is loose deposition. Stone is the broken but still bonded
  // wearing course. Neither should inherit a buried bed's cut lines.
  let loose = f.flood.z * f.weights.z / total;
  let fines = saturate(0.28 + 0.41 * pocket - 0.2 * crest - 0.42 * grit);
  let spoil = mix(rubble, dirt, fines);
  let binder = mix(vec3f(0.331, 0.331, 0.337), asphalt, 0.62);
  let intact = slabWeight * paving * 0.90 + lawn * grass + m.x * binder + m.y * dirt +
               (m.z - loose) * rubble + loose * spoil + m.w * sand;
  let exposed = mix(dirt, rubble, saturate(0.38 + 0.35 * grit + 0.23 * crest - 0.19 * pocket));
  let cut = broken * (1.0 - m.z) * (0.80 - 0.50 * m.w);
  var grain = mix(intact, exposed, cut);
  let bank = max(broken * (1.0 - m.z), m.y * smoothstep(0.09, 0.35, -f.p.y));
  if (bank > 0.0) {
    grain *= mix(vec3f(1.0), bwBedTint(f.p.y, broad, grit, vertical), bank);
  }
  let porous = max(bank, m.y + m.z + m.w);
  var supply = f.state.x;
  var drip = 0.0;
  if (g.climate.z > 0.0 && slabWeight + m.x > 0.0) {
    // Do the terrain's one shelter survey before wetting it. A roof stops
    // the rain but cannot erase a receding surge's residue under the arcade.
    let grid = bwSurveyGrid(f.p);
    if (bwShelter.weight > 0.0) {
      bwShelter.opening = bwOpening(grid + vec3f(0, 1.06, 0), n, true);
      // Reconstruct the local edge before the survey's distance fade.
      // The exposed half of the eave catches drip; no synthetic wet ring
      // around the moving boundary of the cover grid.
      let weight = bwShelter.weight;
      let sky = 1.0 - saturate(bwShelter.cover / weight);
      let access = mix(1.0, smoothstep(0.14, 0.86, sky), weight);
      drip = weight * g.climate.z * smoothstep(0.44, 0.70, sky) * (1.0 - smoothstep(0.70, 1.0, sky));
      supply = max(f.flood.w, supply * access);
    }
  }
  // Partially wet ground darkens between the grains first. Dry or fully
  // saturated posts remain endpoints, even on a strongly rolled shoulder.
  var wet = saturate(supply + supply * (1.0 - supply) *
                     (0.85 * hollow - porous * (1.4 * grit + 0.48 * broken)));
  var fringe = vec2f(0.0);
  if (f.flood.y > 0.0) {
    fringe = bwBankWash(f.p.y - f.flood.x, m.w, grit, vertical) * smoothstep(0.0, 0.09, f.flood.y);
    wet = max(wet, fringe.x);
  }
  let ash = smoothstep(0.0, 1.0, f.state.y * (0.87 + 0.42 * rubble.g));
  var albedo = landLinear(grain) * (0.86 + 0.42 * weather);
  albedo *= 1.0 + 0.34 * fringe.y * (1.0 - wet) - 0.14 * pocket * porous;
  albedo *= mix(vec3f(1.0), vec3f(0.115, 0.092, 0.082), ash);

  // Height from the actual aggregate; reconstruct its tangent gradient on
  // the deformed surface, including the steep sides of a fresh road cut.
  // Differentiate both stocks before applying the face-derived break mask.
  let heights = vec2f(intact.g, exposed.g);
  let delta = mix(vec2f(dpdx(heights.x), dpdy(heights.x)),
                  vec2f(dpdx(heights.y), dpdy(heights.y)), cut);
  let relief = delta * (0.035 - 0.018 * slabWeight + 0.19 * (m.y + m.z) + 0.11 * broken + 0.05 * m.w);
  let rx = cross(dpY, n);
  let ry = cross(n, dpX);
  let det = dot(dpX, rx);
  var slope = sign(det) * (relief.x * rx + relief.y * ry) / max(abs(det), 0.00001);
  // Only the cross-track footprint blurs a long tyre run. Measure it
  // before diverging at the carriageway edge or clipping the mirror.
  let lane = f.lane.xy / max(0.001, f.lane.z);
  let acrossLane = vec2f(dpdx(lane.x), dpdy(lane.x));
  let span = clamp(abs(acrossLane.x) + abs(acrossLane.y), 0.001, footprint);
  let skin = (1.0 - broken) * (1.0 - ash);
  var polish = 0.0;
  var film = 0.0;
  var tooth = vec3f(0);
  if ((slabWeight + m.x) * skin > 0.0) {
    let wear = bwWear(f.p.xz, footprint);
    let slab = slabWeight * skin;
    let road = m.x * skin;
    let paved = slab + road;
    // Permanent compression and instantaneous load are independent.
    // A partly lifted foot can squeeze water but cannot un-scuff asphalt.
    let imprint = f.apron.z;
    let strain = saturate(3.4 * abs(hollow) + 0.7 * imprint);
    let socket = 1.5 * hollow + 0.52 * imprint;
    let hollowFill = socket - 1.04 * f.street.w;
    var head = 4.8 * hollowFill - 0.55 * broad + 1.36 * drip;
    let hold = saturate(0.42 + socket - 0.69 * wear - 0.40 * broad - 0.32 * grit);

    // The fine and low-pass channels of the same survey isolate narrow
    // fractures without mistaking a dark stretch of asphalt for a hole.
    // Scale to hairlines on concrete; fade out at a change of chart.
    var stone = vec3f(0.0);
    var scan = vec3f(0.0);
    let concrete = slab > road;
    let reach = select(1.25, 0.15, concrete);
    // Handedness is constant at each entry point. Let the compiler drop
    // main-eye-only grain from the mirror rather than testing g.tide.w.
    let resolve = footprint < 0.10 && handedness > 0.0;
    var close = 0.0;
    if (footprint < reach && handedness > 0.0) {
      let survey = mat2x2f(0.9563, -0.2924, 0.2924, 0.9563) * select(1.0 / 30.0, 1.0 / 8.5, concrete);
      let detail = (1.0 - smoothstep(0.36 * reach, reach, footprint)) * saturate(4.0 * abs(slab - road));
      scan = (textureSampleGrad(maps, tileSampler, survey * f.p.xz, 13, survey * dpX.xz, survey * dpY.xz).rgb -
              0.5) * detail;
      if (resolve) {
        close = 1.0 - smoothstep(0.025, 0.10, footprint);
        // Two half-pixels down a glancing road preserve the cross-track
        // grain. Use the same footprint when the rain starts or stops.
        let x2 = dot(dpX.xz, dpX.xz);
        let y2 = dot(dpY.xz, dpY.xz);
        if (max(x2, y2) > 1.5 * min(x2, y2)) {
          let split = saturate(2.0 - 3.0 * min(x2, y2) / max(x2, y2));
          let shift = select(dpY.xz, dpX.xz, x2 > y2) * (0.25 * split);
          let lod = log2(204.8 * footprint * (1.0 - 0.5 * split));
          stone = 0.5 * (textureSampleLevel(maps, tileSampler, (f.p.xz - shift) / 2.5, 12, lod).rgb +
                         textureSampleLevel(maps, tileSampler, (f.p.xz + shift) / 2.5, 12, lod).rgb);
        } else {
          stone = textureSampleGrad(maps, tileSampler, f.p.xz / 2.5, 12, dpX.xz / 2.5, dpY.xz / 2.5).rgb;
        }
        stone = (stone - 0.502) * (1.0 - smoothstep(0.045, 0.10, footprint));
      }
    }
    let seam = smoothstep(0.086, 0.191, scan.z - scan.x + 0.068 * strain);
    let pits = saturate(-4.2 * stone.z - 0.56 * grit + 0.14 * hold);
    tooth = vec3f(stone.x, 0.0, stone.y) * (0.68 * slab + 0.95 * road);
    if (slab > 0.0) {
      // The narrow bed is tooled; every fourth course has a wider seal.
      // A broken short end flakes back towards the low corner on *its*
      // side of a T joint, not as an outline around the entire panel.
      let edge = course * (fract(panel + 0.5) - 0.5);
      let pixel = max(vec2f(0.003), abs(dpX.xz) + abs(dpY.xz));
      // Don't turn a change of scan across a joint into a height spike.
      let interior = min(abs(edge.x) / pixel.x, abs(edge.y) / pixel.y);
      slope *= 1.0 - slab * (1.0 - smoothstep(0.9, 1.6, interior));
      let resolved = saturate(2.0 * interior) * (1.0 - smoothstep(0.18, 0.91, footprint));
      let pour = (batch - 0.5) * resolved;
      let tilt = vec2f(pour, (fract(19.7 * batch) - 0.5) * resolved);
      let corner = dot(fract(panel) - 0.5, tilt);
      let end = (1.0 - smoothstep(0.02, 0.14, abs(edge.x) + abs(edge.y))) * close;
      let spall = smoothstep(0.28, 0.82, pits + 0.20 * corner + 0.46 * strain + 0.32 * end);
      let expansion = select(0.0, 0.006, fract(0.25 * floor(panel.y + 0.5)) == 0.0);
      let radius = vec2f(0.0045, 0.0035 + expansion) + (0.011 + 0.019 * end) * spall;
      let cutEdge = saturate(min(2.0 * radius, radius + 0.5 * pixel - abs(edge)) / pixel);
      let joints = max(cutEdge.x, cutEdge.y);
      let bevel = saturate((radius + 0.029 - abs(edge)) / (vec2f(0.025) + pixel));
      let wick = max(bevel.x, bevel.y);
      let chip = wick * spall;
      let lowSide = saturate(hold + 1.52 * corner + 0.38 * end);
      let stain = wick * lowSide * (0.36 + 0.31 * wet);
      let pores = smoothstep(0.067, 0.155, 0.798 - paving.g);
      let arris = wick * (1.0 - joints) * (1.0 - spall);
      let cement = (0.98 + 0.32 * wear + 0.26 * pour) * (0.83 + 0.23 * arris - 0.61 * joints) *
                   (1.0 - stain) * (1.0 - 0.68 * max(max(chip, seam), pores));
      let cementTone = vec3f(1.0) + vec3f(0.12, 0, -0.14) * pour;
      albedo *= mix(vec3f(1.0), cementTone * cement, slab);
      let bevelSlope = bevel * clamp(68.0 * edge, vec2f(-1.0), vec2f(1.0));
      let panelSlope = 0.012 * tilt - (0.12 + 0.15 * spall) * bevelSlope;
      tooth += vec3f(panelSlope.x, 0.0, panelSlope.y) * slab;
      polish = slab * (0.09 * pour + 0.11 * arris - 0.15 * max(joints, seam) - 0.09 * spall);
      // A low corner wets its neighbours along the capillary fringe,
      // but the open joint drains the image.
      head += slab * (2.35 * corner - 1.25 * pour - 0.73 + 1.57 * lowSide * wick - 2.1 * joints +
                      0.72 * max(chip, seam) - 0.39 * grit);
      if (f.apron.y > 0.8 && abs(rear) < 0.57) {
        // The raised course abuts the poured plaza. Recessed mastic,
        // broom-clean shoulder, then a taper of water-borne fines. The
        // seal is measured at the real back edge, not the road raster.
        let width = abs(acrossRear.x) + abs(acrossRear.y);
        let strength = slab * smoothstep(0.8, 1.0, f.apron.y) * (1.0 - smoothstep(0.07, 0.35, width));
        let gap = rear - 0.026 - 0.017 * spall + 0.008 * grit;
        let seal = bwBand(gap, 0.026 + 0.012 * spall, width);
        let fillet = bwBand(gap - 0.043, 0.018, width) * (1.0 - seal);
        let wash = bwBand(gap - 0.092, 0.102 + 0.093 * hold, width);
        let toe = strength * wash * saturate(0.28 + 0.58 * hold + 0.36 * joints - 0.42 * grit);
        albedo *= (1.0 - toe * vec3f(0.38, 0.44, 0.51)) * (1.0 + 0.23 * strength * fillet);
        albedo = mix(albedo, vec3f(0.041, 0.037, 0.035) * (1.0 + 0.52 * grit), strength * seal);
        let axis = acrossRear.x * rx + acrossRear.y * ry;
        let outward = sign(det) * axis * inverseSqrt(max(dot(axis, axis), 1e-14));
        tooth -= outward * strength * (0.19 * fillet + 0.06 * seal * sign(gap));
        head += 1.4 * toe - strength * (1.86 * seal + 0.62 * fillet);
        polish += strength * (0.14 * seal + 0.07 * fillet) - 0.13 * toe;
      }
    }
    var scatter = 0.0;
    if (road > 0.0) {
      let brake = f.street.z;
      // The axle wanders with the long survey, not from stone to stone.
      let offset = lane.x + 0.24 * broad + 0.10 * wear;
      let across = abs(offset);
      let arterial = saturate(lane.y - 1.0);
      let divided = saturate(lane.y - 2.0);
      // On residential streets the outer strip is parking, not a
      // second running lane. Traffic uses 16% of the 12 m reservation.
      let innerCentre = 1.92 - 0.12 * arterial + 1.5 * divided;
      let outerCentre = 5.4 + 2.1 * divided;
      let inside = abs(across - innerCentre);
      let outside = abs(across - outerCentre);
      let path = mix(inside, min(inside, outside), arterial);
      let halfWidth = 4.8 + 2.9 * arterial + 2.4 * divided;
      let shoulder = saturate(across / halfWidth);
      // A narrow contact print within the wider, older rut. The stop bar
      // loads the print on the approach; an open apron gets neither pair.
      // A triangle straddling a change of road class has no wheel at
      // the interpolated lane centre. Lose the narrow prints there and
      // keep only the broad polishing of the intersection.
      let variance = f.lane.w / max(0.001, f.lane.z) - lane.y * lane.y;
      let guide = 1.0 - smoothstep(0.008, 0.15, variance);
      let fade = guide * smoothstep(0.12, 1.0, f.lane.z) * (1.0 - smoothstep(0.25, 1.2, span));
      let chips = clamp((asphalt.g - 0.33) * 2.1, -0.15, 0.16);
      let spread = 0.63 + 0.26 * wear - 0.32 * chips + 0.32 * span;
      let wheel = path - (0.79 + 0.13 * divided);
      let tyre = (1.0 - smoothstep(0.02, spread, abs(wheel))) * fade;
      let contact = wheel + 0.023 * grit;
      let stamp = bwBand(contact, 0.114 + 0.021 * brake, span) * fade;
      let oil = (1.0 - smoothstep(0.0, 0.68, path)) * fade;
      // Keep the shared saw cut. The old side ravels into the patch and
      // the coarse new lift scatters light instead of extending the mirror.
      let fray = 0.84 * grit + 0.64 * scan.x - 0.71 * pits;
      let lift = bwRepair(f.p.xz, footprint, wear + fray);
      let repair = saturate(lift);
      let edge = 4.0 * m.x * (1.0 - m.x);
      // The whole trafficked strip loses its pale oxidised binder before
      // the two narrow wheel prints polish. Keep the broad colour change
      // at city scale, even once the individual prints are subpixel.
      let streak = saturate(0.65 + 1.4 * scan.z - 0.64 * wear - 0.47 * pits);
      // Only the high, closed aggregate takes a continuous rubber film.
      // On an open mix the same axle leaves broken polish until it brakes.
      let transfer = 0.32 + 0.58 * streak + 0.14 * brake;
      let track = (transfer * tyre + stamp * (0.12 + 0.13 * streak + brake * (0.22 + 0.46 * streak))) *
                  (1.0 - repair);
      let traffic = f.lane.z * (1.0 - smoothstep(0.71, 1.72 + 0.45 * span, path));
      let aged = (1.0 - repair) * (0.15 + 0.14 * shoulder * f.lane.z - 0.23 * traffic + 0.73 * wear);
      let pigment = 1.0 + aged + 0.61 * chips - 0.64 * repair - 0.24 * edge -
                    0.29 * track - (0.09 + 0.15 * brake) * oil * (1.0 - repair) - 0.08 * brake;
      let dry = mix(vec3f(1.0), vec3f(1.23, 1.10, 1.0), 1.0 - wet);
      let craze = (scan.x - scan.z) * (0.79 + 0.35 * wet) + 0.43 * scan.z - 0.51 * seam;
      albedo *= mix(vec3f(1.0), dry * max(0.32, pigment) * (1.0 + craze * (1.0 - repair)), road);
      let proud = min(1.0, 180.0 * dot(slope, slope));
      polish += road * (0.15 * track - 0.34 * aged - 0.31 * chips - 0.12 * proud -
                        0.16 * scan.y - 0.12 * seam - repair * (0.15 + 0.42 * wet));
      tooth *= 1.0 - 0.38 * track * road;
      if (wet > 0.0) {
        // Crossfall directs the draining sheet outwards. Only surveyed
        // lanes have a crown; paired wheel troughs interrupt it and the
        // signed saw cut collects a thin bead beside a proud new lift.
        let fall = (1.23 * shoulder - 0.98) * f.lane.z;
        head += road * (fall + 1.43 * track - 0.12 * oil + 0.86 * seam - 4.7 * lift -
                        2.5 * chips - 0.31 * proud);
      }
      if (f.lane.z > 0.0 && (wet > 0.0 || resolve)) {
        // A derivative crossing the end of the survey may span the full
        // lane offset in one pixel. Use its direction, never that slope.
        let axis = acrossLane.x * rx + acrossLane.y * ry;
        let outward = sign(det) * axis * inverseSqrt(max(dot(axis, axis), 1e-14));
        let downslope = outward * clamp(lane.x, -1.0, 1.0);
        tooth += downslope * (0.044 * road * fade * wet);
        let outer = arterial * step(outside, inside);
        let centre = mix(innerCentre, outerCentre, outer);
        let edgeHand = sign(across - centre);
        let wash = max(brake, 0.82 * saturate(f.flood.w - f.flood.y));
        if (wash > 0.0) {
          // The compacted print sheds its sheet over the downhill edge,
          // never symmetrically onto both shoulders. Follow the actual
          // stop approach and interrupt the runnel at a new paving lift.
          let rillOffset = edgeHand * contact - 0.17 - 0.058 * scan.y;
          let apron = road * fade * wash * (1.0 - repair) * max(close, wet);
          let runnel = apron * bwBand(rillOffset, 0.046 + 0.066 * hold, span);
          let bar = apron * stamp;
          head += 1.32 * runnel - 0.67 * bar;
          albedo *= 1.0 - 0.16 * runnel * (1.0 - wet);
          tooth -= downslope * (0.062 * runnel * clamp(16.0 * rillOffset, -1.0, 1.0));
          polish += 0.074 * bar - 0.082 * runnel;
        }
        if (resolve) {
          // The contact shoulders wipe grains out of the print. At a stop
          // the high ribs smear rubber, leaving narrow wet runnels between.
          let print = close * fade * (1.0 - repair);
          let side = abs(contact);
          let ridge = bwBand(side - 0.175 - 0.054 * scan.y, 0.076, span) * print;
          // Narrow longitudinal voids split the loaded contact into ribs.
          // Keep the interrupted shoulder outside the clean centre rib.
          let groove = bwBand(side - 0.029, 0.006, span) + bwBand(side - 0.078, 0.005, span);
          let smear = print * stamp * saturate(0.24 + 0.96 * brake - 0.64 * pits - 0.65 * scan.y);
          let rubber = smear * (1.0 - groove);
          let hand = edgeHand * sign(offset * contact);
          let wall = bwBand(side - 0.12, 0.056, span) * print;
          tooth = tooth * (1.0 - 0.52 * rubber * road) -
                  outward * (0.049 * hand * wall * road);
          albedo *= 1.0 - 0.41 * rubber * road;
          polish += road * (0.14 * rubber - 0.065 * ridge);
          head += road * (0.61 * groove * smear - 0.52 * ridge - 0.35 * rubber);
          scatter = ridge * (0.56 + 0.38 * brake) - 0.32 * stamp;
        }
      }
    }
    if (f.street.y > 0.8) {
      // Signed metres into the road. Filter across the joint, not along
      // it: a long view down the gutter must not wash out the tar seam.
      let d = drain;
      let pixel = abs(acrossDrain.x) + abs(acrossDrain.y);
      let strength = paved * smoothstep(0.8, 1.0, f.street.y) * (1.0 - smoothstep(0.4, 1.6, pixel));
      let spall = 0.023 * grit - 0.064 * pits + 0.046 * wear;
      let gap = d - 0.56 + spall;
      let width = max(0.001, pixel);
      let gutter = strength * saturate(min(0.60 - spall, 0.5 * width - max(gap, -0.04 - d)) / width);
      let seal = strength * bwBand(gap, 0.026 + 0.034 * pits, pixel);
      let shoulder = strength * bwBand(gap - 0.083, 0.057 + 0.037 * hold, pixel) * (1.0 - seal);
      let lip = bwBand(d + 0.018, 0.052 + 0.076 * pits, pixel);
      // Abrasion leaves a pale apron outside the silt line. A shallow
      // channel inside it holds a continuous strip of water before the
      // road floods; the exposed lip and tar joint still break the return.
      let channel = d - 0.20 + 0.054 * wear;
      let runoff = bwBand(channel, 0.094 + 0.103 * hold, pixel);
      let silt = runoff * (0.32 + 0.65 * hold);
      let deposit = vec3f(0.314, 0.278, 0.226) * (1.0 + 0.32 * grit - 0.14 * wet) *
                    (1.0 - 0.72 * max(lip, silt)) * (1.0 - 0.49 * pits);
      // The lip of the saw cut wears pale above the dark caulk. Water
      // collects against it, while a fresh bead itself stands proud.
      albedo = mix(albedo, deposit, gutter) * (1.0 + (0.42 - 0.71 * pits) * shoulder - 0.72 * seal);
      head = mix(head, 4.8 * hollowFill + 2.54 * runoff + 0.58 * hold - 1.32 - 1.15 * lip, gutter);
      head += 0.96 * shoulder - 1.29 * seal;
      polish = mix(polish, -0.13 + 0.24 * silt, gutter) + 0.14 * seal - 0.12 * shoulder;
      let axis = acrossDrain.x * rx + acrossDrain.y * ry;
      let inward = sign(det) * axis * inverseSqrt(max(dot(axis, axis), 1e-14));
      tooth += inward * (gutter * (0.13 * lip - 0.23 * runoff * channel) -
                          0.17 * seal * clamp(gap / max(0.018, pixel), -1.0, 1.0) + 0.063 * shoulder);
    }
    if (resolve) {
      // A live compressed post tears the binder where the grade turns,
      // not across the entire blackened patch. Its lip stands proud of
      // the film; the inner socket collects water once the load passes.
      if (f.state.y > 0.0 && f.p.y < 0.0) {
        let crushed = close * paved * smoothstep(0.0, 0.14, f.state.y);
        let depth = -f.p.y - 0.062 + 0.026 * grit + 0.045 * scan.x;
        let rim = crushed * bwBand(depth, 0.022, vertical);
        let split = rim * saturate(0.53 + 2.8 * (scan.z - scan.x) + 0.61 * pits);
        albedo *= 1.0 + 0.67 * rim - 1.19 * split;
        polish -= 0.26 * rim;
        tooth += rim * (1.4 * vec3f(stone.x, 0.0, stone.y) + 0.64 * sign(depth) * vec3f(n.x, 0.0, n.z));
        head += 2.2 * split - 1.48 * rim;
        scatter += 1.3 * rim;
      }
      // A retreating sheet sorts sandy fines into the low side of joints
      // and wheel troughs. Use only the hydraulic trace, not generic rain
      // or a guessed waterline. Scorch and resurfacing still own the bed.
      if (f.flood.w > 0.0) {
        let residue = close * paved * saturate(f.flood.w - f.flood.y);
        let lee = -2.4 * dot(n.xz, stone.xy);
        let finesAtToe = residue * smoothstep(0.21, 0.95, hold + 0.19 * head + lee - 1.5 * stone.z);
        albedo = mix(albedo, vec3f(0.33, 0.256, 0.164) * (1.0 + 0.76 * grit), 0.46 * finesAtToe);
        head -= 0.82 * finesAtToe;
        polish -= 0.17 * finesAtToe;
        scatter += 0.43 * finesAtToe;
      }
      if (footprint < 0.026 && (road > 0.0 || scatter > 0.0 || f.street.y > 0.8)) {
        let margin = smoothstep(0.80, 1.0, f.street.y) * bwBand(drain - 0.39, 0.36, footprint);
        let density = road * (0.125 + 0.28 * grit + 0.26 * seam) + paved * (scatter + 0.68 * margin);
        let chip = landChip(f.p.xz, footprint, density, grit) *
                   (paved * (1.0 - smoothstep(0.009, 0.026, footprint)));
        tooth += vec3f(chip.x, 0.0, chip.y);
        albedo *= 1.0 + vec3f(1.19, 1.08, 0.88) * chip.z - 0.43 * chip.w;
        polish -= 0.24 * chip.z;
        head += 0.57 * chip.w - 2.55 * chip.z;
      }
    }
    // Compaction exposes fresh grit at the moving bearing. On release the
    // actual dent, not its old footprint on a flat plane, retains the film.
    let pressure = paved * (0.80 * imprint + 0.40 * f.street.w);
    if (wet > 0.0) {
      // At eye level the measured asperities emerge first. In a pore the
      // meniscus wets the wall but a deep void cannot carry a flat image.
      let reliefMM = 5.8 * stone.z;
      let water = bwStreetFilm(f.p.xz, footprint, wet, wear, head - max(-0.48, reliefMM));
      wet = mix(wet, water.x, paved);
      film = paved * water.y * smoothstep(0.994, 0.9998, face.y) * (1.0 - f.street.w);
      if (resolve) {
        let meniscus = water.x * (1.0 - water.y) * paved;
        let pore = meniscus * smoothstep(0.06, 0.79, -reliefMM);
        let summit = meniscus * smoothstep(0.22, 0.92, reliefMM);
        albedo *= 1.0 - 0.32 * pore + 0.24 * summit;
        polish += 0.23 * pore - 0.19 * summit;
        tooth *= 1.0 - 0.58 * pore + 0.64 * summit;
      }
    }
    let peak = stone.z * (2.46 * road + 1.86 * slab + 0.86 * pressure + 0.64 * close * paved);
    let grainContrast = 1.0 + 1.45 * wet - 1.86 * film;
    albedo *= max(0.22, 1.0 + peak * grainContrast) * (1.0 - 0.27 * film - 0.23 * pressure);
    polish += 0.17 * pressure - 0.42 * peak;
  }
  if (m.w > 0.0 && footprint < 0.042 && handedness > 0.0) {
    // Resolve the sand fraction at the road edge. Fine inclusions live
    // below the crest of the coarser road stock and pack flat in the swash.
    let sandGrain = bwAggregate(f.p.xz * 2.75, footprint * 2.75);
    let looseSand = m.w * skin * (1.0 - 0.68 * fringe.x);
    albedo *= max(0.43, 1.0 + sandGrain.z * 2.32 * looseSand);
    tooth += vec3f(sandGrain.x, 0.0, sandGrain.y) * (0.76 * looseSand);
    polish -= 0.37 * sandGrain.z * looseSand;
  }
  albedo *= 1.0 - wet * (vec3f(0.36) + porous * vec3f(0.21, 0.145, 0.10));
  let bed = n + tooth * (1.0 - 0.48 * wet) - slope * (1.0 - 0.65 * wet);
  var normal = mix(bed, vec3f(0, 1, 0), 0.94 * film);
  // A wetting meniscus rises onto the dry wall: its normal points back
  // into the pool. Bound the slope of sub-pixel steps at the waterline.
  let gradient = vec2f(dpdx(film), dpdy(film));
  let ripples = 1.0 - smoothstep(0.012, 0.068, footprint);
  if (film * ripples > 0.0 && handedness > 0.0) {
    let rim = sign(det) * (gradient.x * rx + gradient.y * ry);
    let bend = 0.044 * inverseSqrt(max(1e-18, dot(rim, rim) + 3025.0 * det * det));
    normal += rim * (bend * ripples * 4.0 * film * (1.0 - film));
    if (g.climate.z > 0.0 && bwRainAccess() > 0.0) {
      let wave = landRain(f.p.xz, footprint);
      normal += vec3f(wave.x, 0, wave.y) * (ripples * film * g.climate.z * bwRainAccess());
    }
  }
  let rough = mix(0.81 + 0.11 * m.y - 0.09 * m.x - polish,
                  0.17 + 0.16 * mix(0.557, rubble.g, mineral) - 0.32 * polish +
                  porous * (0.25 - 0.16 * fringe.x + 0.09 * grit), wet);
  return LandFinish(normalize(normal), albedo, mix(mix(rough, 0.132 - 0.028 * ripples, film), 0.94, ash));
}

fn landLight(p: vec3f, finish: LandFinish) -> BwScene {
  return bwShade(p, finish.normal, normalize(g.eye.xyz - p), finish.albedo,
                 finish.rough, 0.0, vec3f(0.0), false);
}

@fragment fn landFragment(f: LandSurface) -> BwScene {
  return landLight(f.p, landFinish(f, 1.0));
}

@fragment fn landMirror(f: LandSurface) -> @location(0) vec4f {
  let finish = landFinish(f, -1.0);
  // Finish derivatives still need helpers. Lighting does not.
  if (select(f.flood.y > 1e-5 && f.flood.x > f.p.y + 1e-5, f.p.y < g.tide.x, bwFlood.size.x == 0u)) {
    discard;
    return vec4f(0.0);
  }
  return bwMirror(landLight(f.p, finish), f.p);
}

struct SkyRay {
  @builtin(position) clip: vec4f,
  @location(0) direction: vec3f,
}

@vertex fn skyVertex(@builtin(vertex_index) i: u32) -> SkyRay {
  let ndc = vec2f(f32(i & 1u), f32(i >> 1u)) * 4.0 - 1.0;
  let dir = g.fwd.xyz + g.fwd.w * (g.right.xyz * (ndc.x * g.right.w) + g.up.xyz * ndc.y);
  return SkyRay(vec4f(ndc, 1.0, 1.0), dir);
}

@fragment fn skyFragment(f: SkyRay) -> BwScene {
  return bwOpen(skyColor(normalize(f.direction)));
}
`

const waterWords = 7
const planeLayout: GPUVertexBufferLayout = {
  arrayStride: waterWords * 4,
  stepMode: 'instance',
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x4' },
    { shaderLocation: 1, offset: 16, format: 'float32x2' },
    { shaderLocation: 2, offset: 24, format: 'uint32' },
  ],
}

interface LandChannels {
  state: GPUTexture
  group: GPUBindGroup
}

interface GridResources extends LandChannels {
  cols: number
  rows: number
  count: number
  heights: Float32Array<ArrayBuffer>
  ranges: GPUBuffer
  patches: GPUBuffer
  commands: GPUBuffer
  cull: GPUBindGroup
}

function createStrip(stage: Stage): GPUBuffer {
  const indices = stage.device.createBuffer({
    label: 'Terrain patch strips',
    size: (patchIndices + levelIndices) * 2,
    usage: GPUBufferUsage.INDEX,
    mappedAtCreation: true,
  })
  // NW, SW, NE, SE retains the collision and road paint diagonal.
  const dst = new Uint16Array(indices.getMappedRange())
  let i = 0
  for (let left = 0; left < patchSide; left += stripWidth) {
    for (let z = 0; z < patchSide; z++) {
      for (let x = left; x <= left + stripWidth; x++) {
        dst[i++] = z * 16 + x
        dst[i++] = (z + 1) * 16 + x
      }
      dst[i++] = 0xffff
    }
  }
  // Sun depth only: the same plane, with every boundary segment intact
  // against cut neighbours. Repeat the centre to form a fan in one strip.
  let rim = 0
  dst[i++] = rim
  for (const step of [1, 16, -1, -16]) {
    for (let j = 0; j < patchSide; j++) {
      dst[i++] = 17 * (patchSide / 2)
      rim += step
      dst[i++] = rim
    }
  }
  dst[i] = 0xffff
  indices.unmap()
  stage.stats.uploadBytes += indices.size
  return indices
}

function createGrid(
  device: GPUDevice,
  layout: GPUBindGroupLayout,
  visibility: GPUComputePipeline,
  grid: TerrainGrid,
): GridResources {
  const { cols, rows } = grid
  const count = Math.ceil((cols - 1) / patchSide) * Math.ceil((rows - 1) / patchSide)
  const heights = new Float32Array(rangeWords * count)
  const ranges = device.createBuffer({
    label: 'Terrain patch height ranges',
    size: heights.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const patches = device.createBuffer({
    label: 'Visible terrain origins',
    size: patchSlots * count * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
  })
  const commands = device.createBuffer({
    label: 'Terrain view draws',
    size: drawCount * commandBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  })
  const cull = device.createBindGroup({
    layout: visibility.getBindGroupLayout(1),
    entries: [
      { binding: 0, resource: { buffer: ranges } },
      { binding: 1, resource: { buffer: commands } },
      { binding: 2, resource: { buffer: patches } },
    ],
  })
  return { cols, rows, count, heights, ranges, patches, commands, cull, ...createChannels(device, layout, cols, rows) }
}

function destroyGrid(grid: GridResources): void {
  grid.state.destroy()
  grid.ranges.destroy()
  grid.patches.destroy()
  grid.commands.destroy()
}

// Accumulate outward only between full uploads. Include both owners of
// boundary posts; an old extremum can cost a draw but never open a crack.
function updateRanges(stage: Stage, grid: GridResources, t: TerrainGrid, fresh: boolean): void {
  const { cols, rows, heights, dirtyRows } = t
  const full = fresh || t.maxRow < 0
  const ranges = grid.heights
  const width = Math.ceil((cols - 1) / patchSide)
  const strips = Math.ceil((cols - 1) / stripWidth)
  if (full) {
    ranges.fill(-Infinity)
    for (let i = 0; i < ranges.length; i += rangeWords) ranges[i] = Infinity
  }
  let first = ranges.length
  let end = 0
  const last = full ? rows - 1 : t.maxRow
  for (let z = full ? 0 : t.minRow; z <= last; z++) {
    const right = full ? cols : dirtyRows[2 * z + 1]
    if (!right) continue
    const left = full ? 0 : dirtyRows[2 * z]
    const top = Math.max(0, Math.floor((z - 1) / stripWidth))
    const bottom = Math.floor(Math.min(z, rows - 2) / stripWidth)
    for (let x = Math.max(0, Math.floor((left - 1) / stripWidth)); x < strips && x * stripWidth < right; x++) {
      const stop = z * cols + Math.min(right, (x + 1) * stripWidth + 1)
      let low = Infinity
      let high = -Infinity
      for (let i = z * cols + Math.max(left, x * stripWidth); i < stop; i++) {
        low = Math.min(low, heights[i])
        high = Math.max(high, heights[i])
      }
      for (let y = top; y <= bottom; y++) {
        const j = rangeWords * ((y >> 1) * width + (x >> 1))
        const peak = j + 2 + 2 * (y & 1) + (x & 1)
        if (low >= ranges[j] && high <= ranges[peak]) continue
        ranges[j] = Math.min(low, ranges[j])
        ranges[j + 1] = Math.max(high, ranges[j + 1])
        ranges[peak] = Math.max(high, ranges[peak])
        first = Math.min(first, j)
        end = Math.max(end, peak + 1)
      }
    }
  }
  if (end > first) {
    stage.device.queue.writeBuffer(grid.ranges, first * 4, ranges, first, end - first)
    stage.stats.uploadBytes += (end - first) * 4
  }
}

// Values 1..63 are offshore distance in grid cells. Leave dry sites at
// zero for the original carriageways and backs of walks in streetSurvey.
function weathering(grid: TerrainGrid): Uint8Array<ArrayBuffer> {
  const { cols, rows, wetness } = grid
  const field = new Uint8Array(cols * rows).fill(63)

  // The same capped Manhattan sweep in both directions. Carry the last
  // site along the row and treat missing neighbours as open sea.
  function fetchRow(start: number, dir: number): void {
    const pitch = dir * cols, end = start + pitch
    const hasPrior = start - pitch >= 0 && start - pitch < field.length
    let side = 63
    for (let i = start; i !== end; i += dir) {
      side = wetness[i] === 255 ? Math.min(field[i], side + 1, hasPrior ? field[i - pitch] + 1 : 63) : 0
      field[i] = side
    }
  }
  for (let i = 0; i < field.length; i += cols) fetchRow(i, 1)
  for (let i = field.length - 1; i >= 0; i -= cols) fetchRow(i, -1)

  return field
}

function createChannels(device: GPUDevice, layout: GPUBindGroupLayout, cols: number, rows: number) {
  const state = device.createTexture({
    label: 'Land material, wetness, scorch, weathering and street survey',
    size: [cols, rows, 5],
    format: 'r8uint',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const group = device.createBindGroup({
    layout,
    entries: [{ binding: 0, resource: state.createView({ dimension: '2d-array' }) }],
  })
  return { state, group }
}

export class Landscape {
  private grid?: GridResources
  private bare?: LandChannels

  // A viewer without terrain still draws geometry. WebGPU zeroes uninitialised
  // texture storage; on those scenes a single unmarked cell is sufficient.
  get groundGroup(): GPUBindGroup {
    if (this.grid && this.terrain) return this.grid.group
    this.bare ??= createChannels(this.stage.device, this.stateLayout, 1, 1)
    return this.bare.group
  }
  private terrain: TerrainGrid | null = null
  private revision = -1
  private planes?: GPUBuffer
  private floats = new Float32Array(0)
  private words = new Uint32Array(this.floats.buffer)
  private planeCount = 0
  private charted = false
  private flood: DrawFrame['flood'] = null
  private reflection?: GPUTextureView
  private tideGroup?: GPUBindGroup
  private readonly tideSampler: GPUSampler
  private readonly shoreSampler: GPUSampler
  private readonly indices: GPUBuffer

  private constructor(
    private readonly stage: Stage,
    private readonly stateLayout: GPUBindGroupLayout,
    private readonly visibility: GPUComputePipeline,
    private readonly land: GPURenderPipeline,
    private readonly mirror: GPURenderPipeline,
    private readonly shadow: GPURenderPipeline,
    private readonly sea: GPURenderPipeline,
    private readonly surge: GPURenderPipeline,
    private readonly sky: GPURenderPipeline,
  ) {
    this.indices = createStrip(stage)
    // Depth gathers require a non-filtering sampler even though filtering
    // happens explicitly after classifying the four waterline contacts.
    this.shoreSampler = stage.device.createSampler({ label: 'Waterline depth gather' })
    this.tideSampler = stage.device.createSampler({
      label: 'Coast reflection clamp',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      minFilter: 'linear',
      magFilter: 'linear',
    })
  }

  static async create(stage: Stage): Promise<Landscape> {
    const { device } = stage
    const module = device.createShaderModule({
      label: 'Landscape, coast and sky',
      code: globals + lighting + landscape + water,
    })
    const stateLayout = device.createBindGroupLayout({
      label: 'Terrain channels',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'uint', viewDimension: '2d-array' },
        },
      ],
    })
    const layout = device.createPipelineLayout({ bindGroupLayouts: [stage.layout] })
    const landLayout = device.createPipelineLayout({
      bindGroupLayouts: [stage.layout, stateLayout],
    })
    const tideLayout = device.createBindGroupLayout({
      label: 'Coast reflection inputs',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'non-filtering' } },
      ],
    })
    const seaLayout = device.createPipelineLayout({
      label: 'Coast, terrain channels and reflection',
      bindGroupLayouts: [stage.layout, stateLayout, tideLayout],
    })
    const visibilityLayout = device.createBindGroupLayout({
      label: 'Terrain visibility',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const strip: GPUPrimitiveState = {
      topology: 'triangle-strip',
      stripIndexFormat: 'uint16',
      cullMode: 'back',
    }
    const depth: GPUDepthStencilState = {
      format: 'depth32float',
      depthCompare: 'less',
      depthWriteEnabled: true,
    }
    const [visibility, land, mirror, shadow, sea, surge, sky] = await Promise.all([
      device.createComputePipelineAsync({
        label: 'Terrain visibility',
        layout: device.createPipelineLayout({ bindGroupLayouts: [stage.layout, visibilityLayout] }),
        compute: {
          module: device.createShaderModule({ label: 'Terrain visibility', code: globals + landVisibility }),
          entryPoint: 'landCull',
        },
      }),
      device.createRenderPipelineAsync({
        label: 'Terrain light and surface',
        layout: landLayout,
        vertex: { module, entryPoint: 'landVertex', buffers: [patchLayout] },
        fragment: { module, entryPoint: 'landFragment', targets: sceneTargets },
        primitive: strip,
        depthStencil: depth,
      }),
      device.createRenderPipelineAsync({
        label: 'Terrain above the tide',
        layout: landLayout,
        vertex: { module, entryPoint: 'landVertex', buffers: [patchLayout] },
        fragment: {
          module, entryPoint: 'landMirror', constants: { bwPlanar: 1 }, targets: [{ format: 'rgba16float' }],
        },
        primitive: { ...strip, frontFace: 'cw' },
        depthStencil: depth,
      }),
      device.createRenderPipelineAsync({
        label: 'Terrain sun depth',
        layout,
        vertex: { module, entryPoint: 'landDepth', buffers: [patchLayout] },
        primitive: strip,
        depthStencil: { ...depth, depthBias: 2, depthBiasSlopeScale: 1.2 },
      }),
      device.createRenderPipelineAsync({
        label: 'Coastal water',
        layout: seaLayout,
        vertex: { module, entryPoint: 'waterVertex', buffers: [planeLayout] },
        fragment: { module, entryPoint: 'waterFragment', targets: sceneTargets },
        primitive: { topology: 'triangle-strip' },
        depthStencil: depth,
      }),
      device.createRenderPipelineAsync({
        label: 'Sounded sea and open perimeter',
        layout: seaLayout,
        // Broadcast plane zero's extent, wind amplitude and dye to every
        // row. No vertex stream or index buffer for the hydraulic grid.
        vertex: {
          module,
          entryPoint: 'floodVertex',
          buffers: [{ ...planeLayout, arrayStride: 0 }],
        },
        fragment: { module, entryPoint: 'waterFragment', targets: sceneTargets },
        primitive: { topology: 'triangle-strip' },
        depthStencil: depth,
      }),
      device.createRenderPipelineAsync({
        label: 'Sky at far depth',
        layout,
        vertex: { module, entryPoint: 'skyVertex' },
        fragment: { module, entryPoint: 'skyFragment', targets: sceneTargets },
        depthStencil: {
          format: 'depth32float',
          depthCompare: 'less-equal',
          depthWriteEnabled: false,
        },
      }),
    ])
    return new Landscape(stage, stateLayout, visibility, land, mirror, shadow, sea, surge, sky)
  }

  private waterReflection(view: GPUTextureView): GPUBindGroup {
    if (!this.tideGroup || this.reflection !== view) {
      this.tideGroup = this.stage.device.createBindGroup({
        label: 'Coast reflection',
        layout: this.sea.getBindGroupLayout(2),
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: this.tideSampler },
          { binding: 2, resource: this.shoreSampler },
        ],
      })
      this.reflection = view
    }
    return this.tideGroup
  }

  private prepareWater(water: WaterPlane[]): void {
    this.planeCount = water.length
    if (!this.planeCount) return
    const { device, stats } = this.stage
    const size = waterWords * this.planeCount
    if (!this.planes || size > this.floats.length) {
      this.planes?.destroy()
      this.floats = new Float32Array(Math.max(size, this.floats.length * 2))
      this.words = new Uint32Array(this.floats.buffer)
      this.planes = device.createBuffer({
        label: 'Water plane instances',
        size: this.floats.byteLength,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      })
    }
    for (let i = 0, k = 0; i < this.planeCount; i++, k += waterWords) {
      const w = water[i]
      this.floats[k] = w.x
      this.floats[k + 1] = w.y
      this.floats[k + 2] = w.z
      this.floats[k + 3] = w.waves
      this.floats[k + 4] = w.width
      this.floats[k + 5] = w.depth
      // RGB occupies the low 24 bits. Only charted water needs a flood mask.
      this.words[k + 6] = (w.color & 0xffffff) | (w.charted ? 0x1000000 : 0)
    }
    device.queue.writeBuffer(this.planes, 0, this.floats, 0, size)
    stats.uploadBytes += size * 4
  }

  private survey?: object
  private updateGrid(frame: DrawFrame, t: TerrainGrid, grid: GridResources): void {
    const fresh = t !== this.terrain
    updateRanges(this.stage, grid, t, fresh)
    uploadGrid(this.stage, t, grid.state, t.material, 0, fresh)
    uploadGrid(this.stage, t, grid.state, t.wetness, 1, fresh)
    uploadGrid(this.stage, t, grid.state, t.scorch, 2, fresh)
    if (this.survey !== t.survey) {
      const weather = weathering(t)
      const field = new Uint8Array(weather.length)
      streetSurvey(t, frame.retained, field, weather)
      waterSurvey(t, field)
      uploadGrid(this.stage, t, grid.state, weather, 3, true)
      uploadGrid(this.stage, t, grid.state, field, 4, true)
      this.survey = t.survey
    }
    this.terrain = t
    this.revision = t.revision
  }

  prepare(frame: DrawFrame, encoder: GPUCommandEncoder): void {
    this.prepareWater(frame.water)
    this.charted = !!frame.water[0]?.charted
    this.flood = this.charted ? frame.flood : null
    const t = frame.terrain
    if (!t || t.cols < 2 || t.rows < 2) {
      this.terrain = null
      return
    }
    if (!this.grid || this.grid.cols !== t.cols || this.grid.rows !== t.rows) {
      if (this.grid) destroyGrid(this.grid)
      this.grid = createGrid(this.stage.device, this.stateLayout, this.visibility, t)
    }
    const grid = this.grid
    if (this.terrain !== t || this.revision !== t.revision) this.updateGrid(frame, t, grid)
    encoder.clearBuffer(grid.commands)
    const pass = encoder.beginComputePass({ label: 'Terrain visibility' })
    pass.setPipeline(this.visibility)
    pass.setBindGroup(0, this.stage.group)
    pass.setBindGroup(1, grid.cull)
    pass.dispatchWorkgroups(Math.ceil(grid.count / 64))
    pass.end()
  }

  draw(pass: GPURenderPassEncoder, view: number, targets: Targets): void {
    const { stats } = this.stage
    const grid = this.grid
    if (this.terrain && grid) {
      pass.setPipeline(view === 0 ? this.land : view === 4 ? this.mirror : this.shadow)
      if (view === 0 || view === 4) pass.setBindGroup(1, grid.group)
      pass.setIndexBuffer(this.indices, 'uint16')
      const bytes = grid.count * 4
      pass.setVertexBuffer(0, grid.patches, view * bytes, bytes)
      pass.drawIndexedIndirect(grid.commands, view * commandBytes)
      stats.drawCalls++
      if (view === 0 && this.charted) {
        pass.setVertexBuffer(0, grid.patches, bankView * bytes, 4 * bytes)
        pass.drawIndexedIndirect(grid.commands, bankView * commandBytes)
        stats.drawCalls++
      } else if (view !== 0 && view !== 4) {
        const level = view + levelOffset
        pass.setVertexBuffer(0, grid.patches, level * bytes, bytes)
        pass.drawIndexedIndirect(grid.commands, level * commandBytes)
        stats.drawCalls++
      }
      // Count submitted source geometry, not a synchronous GPU readback.
      stats.instances++
      stats.triangles += (grid.rows - 1) * (grid.cols - 1) * 2
    }
    if (view !== 0) return
    if (this.terrain && grid && this.planeCount && this.planes) {
      // Group 1 remains the live terrain channels from the land draw.
      pass.setBindGroup(2, this.waterReflection(targets.reflection))
      pass.setVertexBuffer(0, this.planes)
      const flood = this.flood
      if (flood) {
        // Duplicate the chart edge at still datum, then stretch one
        // perimeter to the original bounds. Never draw a plane beneath it.
        const vertices = 2 * (flood.cols + 4)
        const strips = flood.rows + 3
        pass.setPipeline(this.surge)
        pass.draw(vertices, strips)
        stats.drawCalls++
        stats.instances += strips
        stats.triangles += (vertices - 2) * strips
      }
      if (this.charted) {
        if (!flood) {
          pass.setPipeline(this.sea)
          pass.draw(4)
          stats.drawCalls++
          stats.instances++
          stats.triangles += 2
        }
        // Same strips, bindings and strict depth test. Keep any additional
        // uncharted planes after both terrain lists, as in the original draw.
        const bytes = grid.count * 4
        pass.setPipeline(this.land)
        pass.setVertexBuffer(0, grid.patches, bedView * bytes, bytes)
        pass.drawIndexedIndirect(grid.commands, bedView * commandBytes)
        pass.setVertexBuffer(0, grid.patches, (bankView + 4) * bytes, 4 * bytes)
        pass.drawIndexedIndirect(grid.commands, toeView * commandBytes)
        stats.drawCalls += 2
      }
      const first = this.charted ? 1 : 0
      const count = this.planeCount - first
      if (count) {
        pass.setPipeline(this.sea)
        pass.setVertexBuffer(0, this.planes)
        pass.draw(4, count, 0, first)
        stats.drawCalls++
        stats.instances += count
        stats.triangles += count * 2
      }
    }
    pass.setPipeline(this.sky)
    pass.draw(3)
    stats.drawCalls++
    stats.instances++
    stats.triangles++
  }

  destroy(): void {
    this.tideGroup = undefined
    this.reflection = undefined
    this.bare?.state.destroy()
    this.planes?.destroy()
    this.indices.destroy()
    if (this.grid) destroyGrid(this.grid)
  }
}
