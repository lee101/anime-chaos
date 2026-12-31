import { Material } from '../core/scene'
import { funnelProfile } from './funnel'

// Joined to globals + lighting in the landscape module. Still planes and
// the solved sea share world-space wind, light transport and open MRTs.
export const water = /* wgsl */ `
@group(2) @binding(0) var tideMirror: texture_2d<f32>;
@group(2) @binding(1) var tideSampler: sampler;
@group(2) @binding(2) var shoreSampler: sampler;

const WATER_GRID = 2u;

struct WaterSurface {
  @builtin(position) clip: vec4f,
  @location(0) p: vec3f,
  @location(1) @interpolate(flat) dye: vec3f,
  @location(2) @interpolate(flat) amplitude: f32,
  @location(3) @interpolate(flat) kind: u32,
  @location(4) liquid: vec4f,   // foam, coverage, convex rise, edge return
  @location(5) gradient: vec4f, // height and foam gradients in XZ
  @location(6) bank: vec4f,    // surface drift, retained moisture, signed front strength
}

@vertex fn waterVertex(@builtin(vertex_index) i: u32,
                       @location(0) centerWave: vec4f,
                       @location(1) extent: vec2f,
                       @location(2) tint: u32) -> WaterSurface {
  let corner = vec2f(f32(i >> 1u), f32(i & 1u)) - 0.5;
  let xz = centerWave.xz + corner * extent;
  let p = vec3f(xz.x, centerWave.y, xz.y);
  return WaterSurface(g.vp * vec4f(p, 1.0), p, rgb(tint), centerWave.w, tint >> 24u,
                      vec4f(0.0), vec4f(0.0), vec4f(0.0));
}

// A dry support closes the triangle against grade but isn't a sample
// of moving water for the adjacent wet vertex's optical tangent.
fn waterDelta(cell: vec2i, centre: vec2f) -> vec3f {
  let q = bwFloodNode(cell);
  return vec3f(select(vec2f(0.0), q.xy - centre, q.z > 1e-5), q.z);
}

@vertex fn floodVertex(@builtin(vertex_index) i: u32, @builtin(instance_index) row: u32,
                       @location(0) centerWave: vec4f,
                       @location(1) extent: vec2f,
                       @location(2) tint: u32) -> WaterSurface {
  // NW, SW, NE, SE ... in increasing x, then repeat the shared row.
  let cell = vec2i(i32(i >> 1u), i32(row + (i & 1u))) - 2;
  let last = vec2i(bwFlood.size) - 1;
  let site = clamp(cell, vec2i(0), last);
  let post = bwFlood.data[u32(site.x) + u32(site.y) * bwFlood.size.x];
  let node = vec4f(bitcast<f32>(post.x), unpack4x8unorm(post.y).xyz);
  var xz = bwFlood.origin + vec2f(site) * bwFlood.step;
  var height = node.x;
  var liquid = vec4f(node.yz, 0.0, 0.0);
  var gradient = vec4f(0.0);
  var drift = vec2f(0.0);
  var front = 0.0;
  if (any(cell != site)) {
    // Weld the boundary to the still ocean at the same XZ. Stretching a
    // displaced last row directly would carry a local crest for kilometres.
    xz = select(xz, centerWave.xz - 0.5 * extent, cell < vec2i(-1));
    xz = select(xz, centerWave.xz + 0.5 * extent, cell > last + 1);
    height = centerWave.y;
    liquid = vec4f(0.0, 1.0, 0.0, height - node.x);
  } else if (node.z > 1e-5) {
    let w = waterDelta(cell - vec2i(1, 0), node.xy);
    let e = waterDelta(cell + vec2i(1, 0), node.xy);
    let n = waterDelta(cell - vec2i(0, 1), node.xy);
    let s = waterDelta(cell + vec2i(0, 1), node.xy);
    gradient = vec4f(e.x - w.x, s.x - n.x, e.y - w.y, s.y - n.y) * (0.5 / bwFlood.step);
    liquid.z = -0.25 * (e.x + w.x + n.x + s.x);
    if (node.y > 0.0) {
      // Decode only aerated posts. A face current can still be carrying
      // a raft uphill long after the pressure gradient has reversed.
      let code = bitcast<i32>(post.y);
      let velocity = vec2f(f32(extractBits(code, 24u, 3u)), f32(extractBits(code, 27u, 3u)));
      drift = velocity * (0.10 + 0.35 * abs(velocity));
      let state = post.y >> 30u;
      front = select(0.5 * f32(state), -1.0, state == 3u);
      // A rising stream arrested by a bank folds upward. Turn only the
      // small-scale drift: water height and clipping are still the solve.
      let shore = vec2f(w.z - e.z, n.z - s.z);
      let bank = shore * inverseSqrt(max(1.0, dot(shore, shore)));
      let incident = max(0.0, dot(bank, drift));
      drift -= bank * incident;
      front += max(0.0, front) * saturate(incident);
      // A dry support or a clear pool across a sill cannot donate air.
      let neighbours = e.y + w.y + n.y + s.y;
      liquid.x += min(0.45 * node.y, 0.072 * neighbours);
    }
  }
  let p = vec3f(xz.x, height, xz.y);
  return WaterSurface(g.vp * vec4f(p, 1.0), p, rgb(tint), centerWave.w, WATER_GRID,
                      liquid, gradient, vec4f(drift, node.w, front));
}

// Neighbouring sites share the same seed across triangle cuts. Take
// the high bits after the final multiply, before converting to float.
fn waterSeedCell(cell: vec2f) -> vec4u {
  let p = bitcast<vec2u>(vec2i(cell));
  let east = 0x9e3779b1u;
  let south = 0x85ebca77u;
  let base = p.x * east + p.y * south + 0x68bc21ebu;
  return vec4u(base, base + east, base + south, base + east + south);
}

fn waterHash(seed: u32) -> f32 {
  let a = (seed ^ (seed >> 16u)) * 0x7feb352du;
  let h = (a ^ (a >> 15u)) * 0x846ca68bu;
  return f32(h >> 8u) * (1.0 / 16777216.0);
}

fn waterPatch(p: vec2f) -> f32 {
  let seeds = waterSeedCell(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(waterHash(seeds.x), waterHash(seeds.y), u.x),
             mix(waterHash(seeds.z), waterHash(seeds.w), u.x), u.y);
}

// A continuous random height field on a triangular lattice. Each vertex
// contributes (0.5 - r²)^4 times a random tangent plane. Differentiate
// both factors so a crest and its reflected image travel together.
struct WaterKernel {
  x: vec3f, y: vec3f, gx: vec3f, gy: vec3f,
  k: vec3f, norm: vec3f, plane: vec3f,
}

fn waterKernel(q: vec2f) -> WaterKernel {
  let cell = floor(q + (q.x + q.y) * 0.366025404);
  let a = q - cell + (cell.x + cell.y) * 0.211324865;
  let corner = select(vec2f(0.0, 1.0), vec2f(1.0, 0.0), a.x > a.y);
  let b = a - corner + 0.211324865;
  let c = a - 0.577350269;
  let seeds = waterSeedCell(cell);
  let phase = 4.0 * vec3f(waterHash(seeds.x), waterHash(select(seeds.z, seeds.y, a.x > a.y)),
                          waterHash(seeds.w));
  let gx = abs(phase - 2.0) - 1.0;
  let gy = 1.0 - abs(abs(phase - 1.0) - 2.0);
  let x = vec3f(a.x, b.x, c.x);
  let y = vec3f(a.y, b.y, c.y);
  let k = max(vec3f(0.0), 0.5 - x * x - y * y);
  return WaterKernel(x, y, gx, gy, k, inverseSqrt(gx * gx + gy * gy), gx * x + gy * y);
}

fn waterNoise(q: vec2f) -> vec3f {
  let a = waterKernel(q);
  let k3 = a.k * a.k * a.k * a.norm;
  let k4 = k3 * a.k;
  let roll = -8.0 * k3 * a.plane;
  return 70.0 * vec3f(dot(k4, a.gx) + dot(roll, a.x), dot(k4, a.gy) + dot(roll, a.y), dot(k4, a.plane));
}

struct WaterBand {
  surface: vec4f, // world gradient, displacement, unresolved slope variance
  mirror: vec3f,  // mean slope and variance over the wider image footprint
}

// Filter each wave packet in its own wind frame, including foreshortening.
// A half-resolution shore texel and the sky cone see a group of facets;
// the solar glint and refracted bottom still resolve individual crests.
fn waterBand(p: vec2f, dx: vec2f, dy: vec2f, axis: vec2f, freq: vec2f,
             height: f32, time: f32) -> WaterBand {
  let basis = mat2x2f(axis, vec2f(-axis.y, axis.x));
  let sx = (dx * basis) * freq;
  let sy = (dy * basis) * freq;
  // Integrate over both axes of the sensor. A diagonal crest should
  // not sharpen as the camera rolls, or pop as the lens zooms in.
  let span2 = dot(sx, sx) + dot(sy, sy);
  // Unit-height field has mean square slope 3.3 on either axis.
  let frequency2 = dot(freq, freq);
  let power = 1.65 * frequency2 * height * height;
  if (span2 >= 0.56 * 0.56 || height == 0.0) {
    return WaterBand(vec4f(0.0, 0.0, 0.0, power), vec3f(0.0, 0.0, power));
  }
  let span = sqrt(span2);
  let weight = 1.0 - smoothstep(0.0, 0.56, span);
  // Deep-water dispersion in cycles/s. A small surface drift carries the
  // whole packet, not a multiplier on the speed of the longer swells.
  let phase = time * sqrt(1.561 * freq.x);
  let sampleWave = waterNoise((p * basis) * freq - vec2f(phase, 0.0));
  // Sharpen crests and broaden troughs without lifting the mean level.
  // Differentiate the bound harmonic too, losing it before its carrier.
  let bound = min(0.22, 2.8 * height * freq.x) * (1.0 - smoothstep(0.06, 0.28, span));
  let z = sampleWave.z;
  let lift = z + bound * (z * z - 0.18);
  let slope = basis * (sampleWave.xy * freq) * (1.0 + 2.0 * bound * z);
  // Keep the short reflected facets beside a hull. A fixed low pass
  // in metres leaves it floating over a smooth second hull, even when
  // the camera resolves the ripples. Return their slope power to the
  // reflected cone as their projected footprint contracts.
  let image = weight * inverseSqrt(1.0 + 16.0 * span2 + (0.095 + 3.8 * span2) * frequency2);
  return WaterBand(vec4f(vec3f(slope, lift) * (weight * height), power * (1.0 - weight * weight)),
                   vec3f(slope * (image * height), power * (1.0 - image * image)));
}

// Half the difference of the along- and cross-wind slope variances.
// Project the packet's two principal axes into the wind frame. Its
// mean variance is already in surface.w / mirror.z, including the part
// lost to minification. Keep the two footprints separate here too.
fn waterBias(band: WaterBand, axis: vec2f, freq: vec2f) -> vec2f {
  let f2 = freq * freq;
  let skew = (f2.x - f2.y) / (f2.x + f2.y) * (axis.x * axis.x - axis.y * axis.y);
  return vec2f(band.surface.w, band.mirror.z) * skew;
}

struct WaterWaves {
  surface: vec4f,
  mirror: vec3f,
  roughness: f32,
  front: vec3f, // elevation, advancing slope, overlap of the two crest families
  row: f32,     // signed concentration in a wind lane
  bias: vec2f,  // directional variance of the surface and mirror lobes
}

// Gather at the centre of the four posts, never on a moving texel edge.
// The gather order is SW, SE, NE, NW. Use only the three corners of the
// raster triangle, even for a refracted sounding right against the quay.
struct WaterCell {
  uv: vec2f,
  weights: vec2f,
  lower: bool,
}

fn waterCell(grid: vec2f, size: vec2f) -> WaterCell {
  let q = clamp(grid, vec2f(0.0), size - 1.0);
  let nw = min(floor(q), size - 2.0);
  let f = q - nw;
  let lower = f.x + f.y > 1.0;
  return WaterCell((nw + 1.0) / size, select(f, 1.0 - f.yx, lower), lower);
}

fn waterFloor(cell: WaterCell) -> f32 {
  let h = textureGather(0, groundTex, shoreSampler, cell.uv);
  let base = select(h.w, h.y, cell.lower);
  return base + dot(cell.weights, h.zx - base);
}

fn waterChart(cell: WaterCell, layer: i32) -> vec3u {
  let code = textureGather(0, landState, shoreSampler, cell.uv, layer);
  return vec3u(select(code.w, code.y, cell.lower), code.zx);
}

// Road codes are zero fetch. Decode their lane coordinates only for
// a flooded road, not on the open sea or on the upwind sounding.
fn waterFetch(code: vec3u, weights: vec2f) -> f32 {
  let width = select(vec3f(code), vec3f(0.0), code >= vec3u(64u));
  return (width.x + dot(width.yz - width.x, weights)) * g.terrain.z;
}

fn waterReach(p: vec2f, size: vec2f) -> f32 {
  let q = (p - g.terrain.xy) / g.terrain.z;
  if (any(q < vec2f(0)) || any(q > size - 1.0)) { return 64.0; }
  let cell = waterCell(q, size);
  return waterFetch(waterChart(cell, 3), cell.weights);
}

const CHOP_AXIS = vec2f(0.982, -0.189);
const RIPPLE_AXIS = vec2f(0.931, 0.365);
const CHOP_FREQ = vec2f(0.39, 0.145);
const RIPPLE_FREQ = vec2f(1.13, 0.45);

fn waterWaves(p: vec2f, amplitude: f32, dx: vec2f, dy: vec2f, group: vec3f,
              harbour: f32, along: vec2f, exposure: f32) -> WaterWaves {
  let wind = mat2x2f(along, vec2f(-along.y, along.x));
  let t = g.eye.w;
  let q = p - g.wind.xz * (0.036 * t);
  // A wind lane changes the optical path of each gravity packet by a
  // few metres. Transform both the pixel footprint and the gradient by
  // that shear; rotating a global phase with local wind would slip at
  // patch boundaries and accelerate with world position and time.
  let drift = wind * vec2f(5.8, 2.7);
  let site = q + drift * group.z;
  let du = dx + drift * dot(group.xy, dx);
  let dv = dy + drift * dot(group.xy, dy);
  // The open basin carries a broad wind sea. In the lee of the quays
  // the shorter crossing train survives while the long fetch falls off.
  let lee = 0.22 * harbour + 0.16 * group.z;
  let mainAxis = vec2f(0.976, -0.218);
  let crossAxis = vec2f(0.526, 0.851);
  let mainFreq = vec2f(0.078, 0.061);
  let crossFreq = vec2f(0.137, 0.093);
  let primary = wind * mainAxis;
  let secondary = wind * crossAxis;
  let swell = waterBand(site, du, dv, primary, mainFreq,
                        1.36 * (1.0 - lee) * amplitude, t);
  // A short train overtakes the long one on a moving slope. Bend its
  // phase, footprint and tangent together instead of laying a second
  // set of parallel crests over the same wind lanes.
  let run = secondary * -2.6;
  let crossSea = waterBand(site + run * swell.surface.z, du + run * dot(swell.surface.xy, du),
                           dv + run * dot(swell.surface.xy, dv), secondary, crossFreq,
                           1.05 * (1.0 + 0.72 * lee) * amplitude, t);
  let gravity = swell.surface + crossSea.surface;
  let slope = gravity.xy + swell.surface.xy * dot(run, crossSea.surface.xy);
  let refracted = slope + group.xy * dot(slope, drift);
  // Surface convergence herds bubbles into long lanes parallel to the
  // wind. The same lanes damp the short waves. Resolve them across the
  // wind even when one pixel spans several metres along the streak.
  let scale = vec2f(0.071, 0.42);
  let u = (dx * wind) * scale;
  let v = (dy * wind) * scale;
  let span2 = max(dot(u, u), dot(v, v));
  var row = 0.0;
  if (span2 < 0.49 && amplitude > 0.0) {
    let lane = ((p - g.wind.xz * (0.094 * t)) * wind) * scale;
    let shear = vec2f(0.29, 1.14) * group.z + vec2f(-0.12, 0.38) * gravity.z;
    row = (waterPatch(lane + shear) - 0.5) * (1.0 - smoothstep(0.04, 0.49, span2));
  }
  let face = -dot(primary, swell.surface.xy) - dot(secondary, crossSea.surface.xy);
  let stress = exposure * clamp(1.0 + 0.35 * group.z + 1.9 * face - 0.81 * row, 0.39, 1.58);
  let roughness = amplitude * stress;
  // A wide front in open water breaks up into short, crossing facets
  // in rain. Advect the smaller train over its moving parent slope.
  let chopFreq = mix(CHOP_FREQ, vec2f(0.36, 0.215), g.climate.z);
  let rippleFreq = mix(RIPPLE_FREQ, vec2f(1.07, 0.68), g.climate.z);
  let chop = waterBand(q, dx, dy, wind * CHOP_AXIS, chopFreq, 0.436 * roughness, t);
  let ride = -0.86 * along;
  let ripple = waterBand(q + ride * gravity.z, dx + ride * dot(refracted, dx),
                         dy + ride * dot(refracted, dy), wind * RIPPLE_AXIS,
                         rippleFreq, 0.135 * roughness, t);
  // Short gravity waves ride the moving chop. At a quay the camera
  // resolves a 26 cm train; from above the same facets widen the lobe
  // mostly downwind. Bend the footprint and the tangent together.
  let shortFreq = vec2f(3.85, 1.18);
  let slip = -1.24 * along;
  let parent = refracted + chop.surface.xy;
  let shortSea = waterBand(q + slip * (gravity.z + chop.surface.z),
                           dx + slip * dot(parent, dx), dy + slip * dot(parent, dy),
                           along, shortFreq, 0.034 * min(0.20, roughness), t);
  let surface = vec4f(refracted * (1.0 + dot(ride, ripple.surface.xy)) +
                      parent * dot(slip, shortSea.surface.xy), gravity.zw) +
                chop.surface + ripple.surface + shortSea.surface;
  let image = swell.mirror + crossSea.mirror;
  let tilt = image.xy + swell.surface.xy * dot(run, crossSea.mirror.xy);
  let carrier = tilt + group.xy * dot(tilt, drift);
  let mirror = vec3f(carrier * (1.0 + dot(ride, ripple.mirror.xy)) +
                    parent * dot(slip, shortSea.mirror.xy), image.z) +
               chop.mirror + ripple.mirror + shortSea.mirror;
  // The remaining centimetre scales are a distribution, never a
  // second noise mask on highlights. Widths are sqrt(2) times RMS.
  let capillary = vec2f(0.012, 0.008) + vec2f(0.13, 0.105) * min(0.44, roughness);
  let variance = 0.25 * dot(capillary, capillary);
  let bias = waterBias(swell, mainAxis, mainFreq) + waterBias(crossSea, crossAxis, crossFreq) +
             waterBias(chop, CHOP_AXIS, chopFreq) + waterBias(ripple, RIPPLE_AXIS, rippleFreq) +
             waterBias(shortSea, vec2f(1, 0), shortFreq) +
             0.25 * (capillary.x * capillary.x - capillary.y * capillary.y);
  let front = vec3f(gravity.z + 0.55 * chop.surface.z,
                    face - 0.42 * dot(along, chop.surface.xy),
                    min(swell.surface.z, crossSea.surface.z) + 0.34 * chop.surface.z);
  return WaterWaves(surface + vec4f(0, 0, 0, variance), mirror + vec3f(0, 0, variance),
                    roughness, front, row, bias);
}

// A glitter path lies on the solar bearing, but the underlying slope
// distribution and individual wavelets turn with the wind, not the sun.
fn waterGlint(h: vec3f, vh: f32, wave: vec4f, axis: vec2f, bias: f32) -> f32 {
  let wind = mat2x2f(axis, vec2f(-axis.y, axis.x));
  let slope = (h.xz / max(0.01, h.y) + wave.xy) * wind;
  // The finite disc and pixel subtend a larger transverse angle in
  // half-vector space at low sun. Integrate them before normalising.
  let pixel = 2.0 * g.fwd.w / g.screen.y;
  let disc = 0.25 * (0.0000216 + pixel * pixel) / max(0.0001, vh * vh);
  let bearing = g.sun.xz * wind;
  let width2 = 2.0 * (wave.w + vec2f(bias, -bias)) + disc * (1.0 - bearing * bearing);
  let slope2 = dot(slope, slope / width2);
  if (slope2 > 36.0) { return 0.0; }
  let core = 0.44 * exp(-slope2);
  return (core + 0.013 * exp(-0.32 * slope2)) * 0.31830989 * inverseSqrt(width2.x * width2.y);
}

// Unpolarised air-to-water reflectance, n = 4/3. The usual fifth-power
// fit loses a substantial part of the image at the marina viewing angles.
fn waterFresnel(cosine: f32) -> f32 {
  let transmitted = sqrt(0.4375 + 0.5625 * cosine * cosine);
  let s = (0.75 * cosine - transmitted) / (0.75 * cosine + transmitted);
  let p = (cosine - 0.75 * transmitted) / (cosine + 0.75 * transmitted);
  return 0.5 * (s * s + p * p);
}

struct WaterMirror {
  light: vec4f, // premultiplied radiance, covered fraction of the cone
  travel: f32,  // metres from the water to the reflecting object
  rise: f32,    // signed elevation of the return above this receiver
}

// textureGather orders the lower pair left to right, then the upper pair
// right to left. Never interpolate linear depth with the zero clear value.
fn waterWeights(texel: vec2f) -> vec4f {
  let f = fract(texel - 0.5);
  return vec4f(1.0 - f.x, f.x, f.x, 1.0 - f.x) * vec4f(f.y, f.y, 1.0 - f.y, 1.0 - f.y);
}

// Fit the ray to the layer under the strongest valid corner. Averaging
// a nearby deck with a distant tower can otherwise put the ray in empty
// space between them and draw a thin line of sky through the underside.
fn waterSeed(texel: vec2f, size: vec2f, z: f32, nearZ: f32, span: f32) -> f32 {
  if (any(texel < vec2f(0.0)) || any(texel > size)) { return -1.0; }
  let centre = clamp(texel, vec2f(0.5), size - 0.5);
  let depths = textureGather(3, tideMirror, tideSampler, centre / vec2f(textureDimensions(tideMirror)));
  if (all(depths < vec4f(nearZ))) { return -1.0; }
  let w = select(vec4f(0.0), waterWeights(centre), depths >= vec4f(nearZ));
  let pair = max(w.xz, w.yw);
  if (max(pair.x, pair.y) == 0.0) { return -1.0; }
  let projected = 1.0 - z / max(depths, vec4f(z));
  let winners = select(projected.xz, projected.yw, w.yw > w.xz);
  let best = select(winners.x, winners.y, pair.y > pair.x);
  let separation = abs(projected - best) * span;
  let weights = w * (1.0 - smoothstep(vec4f(0.85), vec4f(2.5), separation));
  return dot(weights, projected) / dot(weights, vec4f(1.0));
}

struct WaterCone {
  light: vec3f,
  open: f32,
  rejected: f32,
}

// A ray leaving the water at axial depth z reaches a surface at depth Z
// after (1 - z/Z) of its projected deflection. Reject inconsistent layers
// before filtering. A rejected corner isn't sky: redistribute its weight
// over the cone, keeping actual clear texels and the viewport edge open.
fn waterTap(cone: ptr<function, WaterCone>, texel: vec2f, size: vec2f, z: f32, nearZ: f32,
            fraction: f32, span: f32, weight: f32) {
  let edge = min(texel, size - texel);
  let rim = weight * smoothstep(0.0, 1.0, min(edge.x, edge.y));
  (*cone).open += weight - rim;
  if (rim == 0.0) { return; }
  // Clamp to the last live texel centre of the sub-viewport, including
  // the weights when rebuilding a footprint split across two depths.
  let centre = clamp(texel, vec2f(0.5), size - 0.5);
  let uv = centre / vec2f(textureDimensions(tideMirror));
  let depths = textureGather(3, tideMirror, tideSampler, uv);
  let d = max(vec4f(z), depths);
  // Test the one-texel plateau in homogeneous depth. On an unbroken
  // surface even the four perspective divides and weights are needless.
  let miss = abs((d - z) - fraction * d) * span;
  let valid = depths >= vec4f(nearZ);
  if (!all(valid & (miss <= d))) {
    if (all(depths == vec4f(0.0))) {
      (*cone).open += rim;
      return;
    }
    let support = select(vec4f(0.0), 1.0 - smoothstep(vec4f(1.0), vec4f(3.0), miss / d), valid);
    let bilinear = waterWeights(centre);
    let clear = select(vec4f(0.0), vec4f(1.0), depths == vec4f(0.0));
    (*cone).open += rim * dot(bilinear, clear);
    let rejected = dot(bilinear, (1.0 - clear) - support);
    (*cone).rejected += rim * rejected;
    // The transparent clear is already premultiplied. Only a rejected
    // non-empty corner needs a manual, depth-weighted reconstruction.
    if (rejected > 0.0) {
      let w = bilinear * support;
      if (any(w > vec4f(0.0))) {
        let light = vec3f(dot(w, textureGather(0, tideMirror, tideSampler, uv)),
                          dot(w, textureGather(1, tideMirror, tideSampler, uv)),
                          dot(w, textureGather(2, tideMirror, tideSampler, uv)));
        (*cone).light += light * rim;
      }
      return;
    }
  }
  (*cone).light += textureSampleLevel(tideMirror, tideSampler, uv, 0.0).rgb * rim;
}

fn waterReflection(p: vec3f, normal: vec3f, ray: vec3f, variance: f32, amplitude: f32) -> WaterMirror {
  var hit: WaterMirror;
  if (g.tide.w <= 0.0 || g.eye.y <= g.tide.x) { return hit; }
  // Fold the actual receiver and outgoing ray about the mirror datum.
  // Above or below it the seed moves too, even on a horizontal crest.
  let origin = g.vp * vec4f(p.x, 2.0 * g.tide.x - p.y, p.z, 1.0);
  let dir = g.vp * vec4f(ray.x, -ray.y, ray.z, 0.0);
  if (origin.w <= 0.0 || dir.w <= 0.0) { return hit; }
  let size = g.mirrorSize;
  let ndc = origin.xy / origin.w;
  let base = (ndc * vec2f(0.5, -0.5) + 0.5) * size;
  let bend = (dir.xy / dir.w - ndc) * vec2f(0.5, -0.5) * size;
  // Limit the image excursion, not the angle at infinity. A short ray
  // into a hull can take the entire turn of a ripple and still move only
  // two texels. Keep the same dry-land culling bound on both lookups.
  let limit = 0.085 * size.y;
  let extent2 = dot(bend, bend);
  let bend2 = extent2 / (limit * limit);
  let face = smoothstep(0.02, 0.18, length(normal.xz));
  let farTurn = mix(inverseSqrt(1.0 + bend2), 1.0, face);
  let z = origin.w;
  let focal = 0.5 * size.y / g.fwd.w;
  // A mirror texel covers a longer strip of water at low incidence.
  // Allow that axial depth change plus half-float rounding at contact.
  let eye = vec3f(g.eye.x, 2.0 * g.tide.x - g.eye.y, g.eye.z);
  let rise = max(0.035, abs(dot(p - eye, normal)) / z);
  let nearZ = z * max(0.5, 0.9994 - 1.0 / (focal * rise));
  let excursion = sqrt(extent2);
  var fraction = waterSeed(base, size, z, nearZ, excursion * farTurn);
  if (fraction < 0.0) {
    // A crest can bring a roof into a previously empty ray. Search once
    // halfway out, then reproject at the observed depth, not at infinity.
    if (extent2 == 0.0) { return hit; }
    fraction = waterSeed(base + (0.5 * farTurn) * bend, size, z, nearZ, excursion * farTurn);
    if (fraction <= 0.0) { return hit; }
  } else if (fraction * excursion > 0.75) {
    let turn = mix(inverseSqrt(1.0 + bend2 * fraction * fraction), 1.0, face);
    let fit = waterSeed(base + (fraction * turn) * bend, size, z, nearZ, excursion * turn);
    if (fit >= 0.0) { fraction = fit; }
  }
  let turn = mix(inverseSqrt(1.0 + bend2 * fraction * fraction), 1.0, face);
  let span = excursion * turn;
  let centre = base + (fraction * turn) * bend;
  // Both directions advance one unit of axial depth. Measure the actual
  // segment after limiting its image; a bridge soffit isn't a waterline.
  let leg = mix((p - eye) / z, ray / dir.w, turn) * (z * fraction / max(0.0001, 1.0 - fraction));
  hit.travel = length(leg);
  hit.rise = leg.y;
  // Project the elevation tangent at the bent ray. Facet slope doubles
  // in elevation but its transverse effect vanishes towards the horizon.
  // Keep a narrow specular core; sample only the wings wider than the
  // bilinear footprint, with no gaps between taps or extra copies of a lamp.
  let slope = sqrt(variance + 0.0025 * amplitude * amplitude + 0.000006);
  var major = vec2f(0.0);
  var wings = 0.0;
  // The bilinear core alone covers a contact. The norm of the projected
  // unit tangent is at most focal / dir.w² (perspective foreshortening).
  if (2.0 * focal * fraction * slope > 0.22 * dir.w * dir.w) {
    let horizontal = length(ray.xz);
    let bearing = select(vec2f(1.0, 0.0), ray.xz / max(0.0001, horizontal), horizontal > 0.0001);
    let up = g.vp * vec4f(-bearing.x * ray.y, -horizontal, -bearing.y * ray.y, 0.0);
    let extent = (up.xy - dir.xy * (up.w / dir.w)) * vec2f(size.x, -size.y) *
                 (fraction * slope / dir.w);
    let width = length(extent);
    major = extent * (1.75 * inverseSqrt(1.0 + width * width));
    wings = 0.22 * smoothstep(0.22, 0.95, width);
  }
  let minor = vec2f(-major.y, major.x) * abs(ray.y);
  // At low elevations the transverse excursion already fits inside
  // the bilinear core. Spend both wings along the elevation tangent.
  let across = smoothstep(0.50, 1.10, length(minor));
  let alongWeight = wings / (1.0 + across);
  let crossWeight = wings - alongWeight;
  var cone: WaterCone;
  waterTap(&cone, centre, size, z, nearZ, fraction, span, 1.0 - 2.0 * wings);
  if (alongWeight > 0.0) {
    waterTap(&cone, centre + major, size, z, nearZ, fraction, span, alongWeight);
    waterTap(&cone, centre - major, size, z, nearZ, fraction, span, alongWeight);
  }
  if (crossWeight > 0.0) {
    waterTap(&cone, centre + minor, size, z, nearZ, fraction, span, crossWeight);
    waterTap(&cone, centre - minor, size, z, nearZ, fraction, span, crossWeight);
  }
  // Centre and wings partition unity. Sum actual sky holes instead of
  // covered corners: rounding a closed cone down to 0.99999994 would
  // launch a cloud march through solid walls. Keep the sliver limit.
  let available = 1.0 - cone.rejected;
  let divisor = max(0.25, available);
  hit.light = vec4f(cone.light / divisor, 1.0 - saturate((cone.open + (divisor - available)) / divisor));
  return hit;
}

// Closest direction on the finite return channel, in the plane of its
// two endpoint bearings. Convert the angular fit back to a world point
// before testing range and depth; the high end can clear a nearer roof.
fn waterStroke(p: vec3f, n: vec3f, ray: vec3f, nv: f32, variance: f32, coast: WaterMirror) -> f32 {
  let foot = g.bolt.xyz - p;
  let cloud = g.leader.xyz - p;
  let da = max(0.01, length(foot));
  let db = max(0.01, length(cloud));
  let a = foot / da;
  let b = cloud / db;
  let ab = dot(a, b);
  let ra = dot(ray, a);
  let rb = dot(ray, b);
  let t = saturate((rb - ab * ra) / max(0.000001, (1.0 - ab) * (ra + rb)));
  let upper = t * da;
  let fraction = upper / (upper + (1.0 - t) * db);
  let delta = mix(foot, cloud, fraction);
  let d2 = dot(delta, delta);
  if (delta.y <= 0.0 || d2 < 0.01 || d2 > 250000.0) { return 0.0; }
  let d = sqrt(d2);
  let dir = delta / d;
  let incidence = dot(n, dir);
  let miss = max(0.0, 2.0 - 2.0 * dot(ray, dir));
  let width2 = 0.00046 + 0.41 / (16.0 + d2) + variance * (0.13 + 0.72 * nv * nv);
  if (incidence <= 0.0 || miss >= 9.0 * width2) { return 0.0; }

  // Test both the bent mirror cone and the actual source in the folded
  // view. A rejected mirror tap isn't permission to shine through a wall.
  let source = p + delta;
  let clip = g.vp * vec4f(source.x, 2.0 * g.tide.x - source.y, source.z, 1.0);
  if (clip.w <= 0.0) { return 0.0; }
  let ndc = clip.xy / clip.w;
  let edge = max(abs(ndc.x), abs(ndc.y));
  if (edge >= 1.0) { return 0.0; }
  let texel = (ndc * vec2f(0.5, -0.5) + 0.5) * g.mirrorSize;
  let centre = clamp(texel, vec2f(0.5), g.mirrorSize - 0.5);
  let z = textureGather(3, tideMirror, tideSampler, centre / vec2f(textureDimensions(tideMirror)));
  let blocked = select(vec4f(0), vec4f(1), (z > vec4f(0)) & (z < vec4f(clip.w * 0.999)));
  let screen = dot(blocked, waterWeights(centre));
  let occult = coast.light.a * smoothstep(0.0, 1.5, d - coast.travel);
  let clear = saturate(1.0 - max(screen, occult)) * (1.0 - smoothstep(0.92, 1.0, edge));
  let aperture = smoothstep(0.0, 0.10, min(min(incidence, nv), ray.y));
  let core = max(0.0, 1.0 - miss / (9.0 * width2)) * width2 / (width2 + miss);
  let loss = (1.0 - smoothstep(245.0, 500.0, d)) / (1.0 + d2 * 0.000037);
  return g.bolt.w * clear * aperture * loss * (1.0 - 0.57 * fraction) *
         core * core * inverseSqrt(0.0016 + width2);
}

// Trace the finer facets for the fire image, retaining the shoreline
// occlusion of the broader mirror ray. Elevation scatter stretches the
// reflection along its bearing rather than smearing it across the bay.
fn waterLights(p: vec3f, n: vec3f, ray: vec3f, coast: WaterMirror, variance: f32) -> BwLocal {
  var result: BwLocal;
  let poolLimit = 1.0 / (1.0 - 0.6 * g.climate.y);
  let blur = 0.0025 + 2.0 * variance;
  for (var i = 0u; i < u32(g.wind.w); i++) {
    let light = lightList[i];
    let delta = light.pos - p;
    let d2 = dot(delta, delta);
    let r2 = light.radius * light.radius;
    if (d2 >= 25.0 * r2) { continue; }
    let d = sqrt(max(0.01, d2));
    let direction = delta / d;
    let x = d2 / r2;
    let elevation = ray.y - direction.y;
    let miss = 1.0 - dot(ray, direction) - 0.29 * elevation * elevation;
    let incidence = dot(n, direction);
    let mirror = delta.y > 0.0 && incidence > 0.0 && ray.y > 0.0 && miss < 0.29;
    if (x >= poolLimit && !mirror) { continue; }
    let flux = rgb(light.color) * light.power;
    if (x < poolLimit) {
      let wrap = clamp(0.28 + 0.72 * incidence, 0.0, 1.0);
      result.scatter += flux * (bwPool(x, g.climate.y) * wrap);
    }
    if (!mirror) { continue; }
    let blocked = coast.light.a * smoothstep(0.0, 0.15 * light.radius, d - coast.travel);
    let fade = (1.0 - blocked) * (1.0 - smoothstep(9.0, 25.0, x)) *
               (1.0 - smoothstep(0.12, 0.29, miss));
    let aperture = smoothstep(0.0, 0.08, min(incidence, ray.y));
    result.image += flux * (fade * aperture * bwSourceImage(x, miss, blur));
  }
  return result;
}

// Interpolate the signed road coordinate before resolving the oil tracks.
fn waterOil(code: vec3u, weights: vec2f) -> f32 {
  let bary = vec3f(1.0 - weights.x - weights.y, weights);
  let road = select(vec3f(0.0), bary, code >= vec3u(64u));
  let coverage = dot(road, vec3f(1.0));
  if (coverage <= 0.0) { return 0.0; }
  let distance = vec3f(code & vec3u(63u)) - 32.0;
  let lane = vec2f(dot(road, distance) * 0.375,
                   dot(road, vec3f(code >> vec3u(6u)))) / coverage;
  let arterial = saturate(lane.y - 1.0);
  let divided = saturate(lane.y - 2.0);
  let inside = abs(abs(lane.x) - (1.92 - 0.12 * arterial + 1.5 * divided));
  let outside = abs(abs(lane.x) - (5.4 + 2.1 * divided));
  let path = mix(inside, min(inside, outside), arterial);
  return coverage * (1.0 - smoothstep(0.0, 0.68, path));
}

struct WaterBed {
  depth: f32,
  fetch: f32,
  oil: f32,
}

// Clipping uses vertical metres; only the optical path follows the bent ray.
fn waterBed(p: vec3f, size: vec2f, charted: bool, solved: bool) -> WaterBed {
  let cell = waterCell((p.xz - g.terrain.xy) / g.terrain.z, size);
  let bottom = waterFloor(cell);
  if (p.y <= bottom + select(0.0, 1e-5, solved)) { return WaterBed(); }
  var fetch = g.terrain.z;
  var oil = 0.0;
  if (charted) {
    if (!solved && all(waterChart(cell, 1) != vec3u(255u))) { return WaterBed(); }
    let code = waterChart(cell, 3);
    fetch = waterFetch(code, cell.weights);
    if (solved && any(code >= vec3u(64u))) { oil = waterOil(code, cell.weights); }
  }
  return WaterBed(p.y - bottom, fetch, oil);
}

// Trace in vertical metres from the receiver. The first sounding is
// where the ray would meet a level bed. Intersect its secant on a rising
// bank; on a falling bank extend only to the measured depth. A second
// sounding refines the bracket when the leg crosses a break of grade.
// Unlike a local tangent this is continuous across the mesh diagonals.
fn waterDrop(p: vec3f, drift: vec2f, depth: f32, size: vec2f) -> f32 {
  let origin = (p.xz - g.terrain.xy) / g.terrain.z;
  let course = drift / g.terrain.z;
  let first = p.y - waterFloor(waterCell(origin + depth * course, size));
  let delta = first - depth;
  if (abs(delta) < 0.0005 * depth) { return depth; }
  let trial = depth * depth / max(depth, depth - delta) + max(0.0, delta);
  let second = p.y - waterFloor(waterCell(origin + trial * course, size));
  let miss = second - trial;
  if (delta * miss < 0.0) {
    return mix(depth, trial, delta / (delta - miss));
  }
  if (miss >= 0.0) { return second; }
  let nearDrop = depth * trial / (depth - miss);
  // A high quay can put BOTH probes on the dry apron. Refine only
  // this unresolved side of the bracket, not the open channel.
  if (miss >= -0.06) { return nearDrop; }
  let gap = p.y - waterFloor(waterCell(origin + nearDrop * course, size)) - nearDrop;
  var fit = depth * nearDrop / max(depth, depth - gap);
  if (gap > 0.0) { fit = mix(nearDrop, trial, gap / (gap - miss)); }
  return mix(nearDrop, fit, smoothstep(0.06, 0.34, -miss));
}

// The street byte over submerged sand is the remaining reach of dry
// beach grains. Read only beyond the mixed land/water cell. The other
// chart measures fetch to ANY bank: a nearer hard quay shelters the bed.
fn waterBeach(bed: vec2f, size: vec2f, fetch: f32, offshore: f32, sand: f32) -> f32 {
  let texel = (bed - g.terrain.xy) / g.terrain.z + 0.5;
  let code = vec4f(textureGather(0, landState, shoreSampler, texel / size, 4));
  if (all(code == vec4f(0.0))) { return 0.0; }
  let run = (255.0 - dot(code, waterWeights(texel))) * (0.2 * g.terrain.z) + offshore;
  let toe = 1.0 - smoothstep(46.0, 69.0, run + 14.0 * (0.5 - sand));
  let shelter = 1.0 - smoothstep(1.0, 18.0, run - fetch);
  let reach = fetch / g.terrain.z;
  return toe * shelter * smoothstep(1.0, 2.0, reach) * (1.0 - smoothstep(55.0, 63.0, reach));
}

// Hessian xx, xz, zz of one wind packet. Differentiate the same random
// tangent planes as the surface, but at the SUN's entry point. Long
// gravity waves bend the view; the short trains focus the incident beam.
fn waterCurvature(p: vec2f, axis: vec2f, freq: vec2f, height: f32) -> vec3f {
  let basis = mat2x2f(axis, vec2f(-axis.y, axis.x));
  let phase = vec2f(g.eye.w * sqrt(1.561 * freq.x), 0.0);
  let a = waterKernel((p * basis) * freq - phase);
  let k2 = a.k * a.k * a.norm;
  let core = 6.0 * k2 * a.plane;
  let rim = k2 * a.k;
  let xx = dot(core, a.x * a.x) - dot(rim, a.plane + 2.0 * a.gx * a.x);
  let zz = dot(core, a.y * a.y) - dot(rim, a.plane + 2.0 * a.gy * a.y);
  let xz = dot(core, a.x * a.y) - dot(rim, a.gx * a.y + a.gy * a.x);
  let u = basis[0] * freq.x;
  let v = basis[1] * freq.y;
  let x = u * xx + v * xz;
  let z = u * xz + v * zz;
  return (560.0 * height) * (x.xxy * u.xyy + z.xxy * v.xyy);
}

// A patch under a sloping beam maps to the floor with Jacobian
// I + drop * (1 - eta*cosI/cosT) * (I + slope*slopeᵀ) * Hessian.
// Invert its area, not the wave height. The facet footprint caps folds
// and removes the fine packet before it aliases into the coarser one.
fn waterFocus(hit: vec2f, drop: f32, along: vec2f, rough: f32, footprint: f32, down: f32) -> f32 {
  let slope = 0.75 * down * g.sun.xz;
  let source = hit + drop * slope - g.wind.xz * (0.036 * g.eye.w);
  let wind = mat2x2f(along, vec2f(-along.y, along.x));
  let coarse = 1.0 - smoothstep(0.23, 0.81, footprint);
  var h = waterCurvature(source, wind * CHOP_AXIS, CHOP_FREQ, 0.436 * coarse);
  if (footprint < 0.31) {
    let fine = 1.0 - smoothstep(0.064, 0.31, footprint);
    h += waterCurvature(source, wind * RIPPLE_AXIS, RIPPLE_FREQ, 0.135 * fine);
  }
  h *= drop * rough * (1.0 - 0.75 * g.sun.y * down);
  let tilt = slope.xxy * slope.xyy;
  let trace = dot(h, vec3f(1.0 + tilt.x, 2.0 * tilt.y, 1.0 + tilt.z));
  let area = 1.0 + trace + (1.0 + tilt.x + tilt.z) * (h.x * h.z - h.y * h.y);
  let blur = 0.13 + 0.93 * footprint;
  let flux = sqrt((1.0 + blur * blur) / (area * area + blur * blur));
  return clamp(flux - 1.0, -0.68, 2.6);
}

struct WaterMedium {
  extinction: vec3f, // effective attenuation per metre, RGB
  scatter: vec3f,    // asymptotic diffuse return
}

// Homogeneous two-stream approximation. Dissolved colour absorbs red;
// suspended mineral fines scatter broadly but attenuate blue faster than
// green. Integrate both populations over the SAME optical path to the bed:
// B/K * (1 - exp(-K L)) + bed * exp(-K L), not a tint over a clear bottom.
fn waterMedium(dye: vec3f, concentration: f32, clarity: f32) -> WaterMedium {
  // On a clear sand fan the short end of the red band survives a
  // round trip to the floor. Deep berths still absorb it almost fully.
  let carrier = mix(vec3f(0.49, 0.126, 0.145), vec3f(0.086, 0.026, 0.026), clarity);
  let particles = concentration * vec3f(0.35, 0.22, 0.32);
  let clear = dye * vec3f(0.66, 0.49, 0.30) + vec3f(0.014, 0.006, 0.002);
  let source = carrier * clear + particles * vec3f(0.148, 0.224, 0.164);
  let extinction = carrier + particles;
  return WaterMedium(extinction, source / extinction);
}

// Only over inundated land: follow the actual wearing course under the
// sheet. Match the UVs, slab cuts and repairs of landFinish, without
// tracing another mirror or lighting the underlying pavement twice.
fn waterPaving(p: vec3f, pixel: f32, sand: vec3f) -> vec4f {
  let site = round((p.xz - g.terrain.xy) / g.terrain.z);
  let cell = vec2i(clamp(site, vec2f(0.0), vec2f(textureDimensions(groundTex)) - 1.0));
  let mat = textureLoad(landState, cell, 0, 0).r;
  if (mat == ${Material.Sand}u) { return vec4f(sand, 0.0); }
  let road = mat == ${Material.Road}u;
  let soil = mat == ${Material.Earth}u;
  let rubble = mat == ${Material.Ruin}u || mat == ${Material.Stone}u;
  let layer = select(select(0, 1, road), select(2, 3, rubble), soil || rubble);
  let scale = select(select(13.5, 11.0, road), select(8.5, 12.5, rubble), soil || rubble);
  let uv = (p.xz + p.y * vec2f(0.39, -0.67)) / scale;
  let grain = textureSampleLevel(maps, tileSampler, uv, layer, log2(512.0 * pixel / scale)).rgb;
  var pigment = landLinear(grain);
  var residue = 0.0;
  if (road) {
    let wear = bwWear(p.xz, pixel);
    let repair = bwRepair(p.xz, pixel, wear);
    pigment *= 1.0 + wear - 0.57 * repair;
    residue = (1.0 - repair) * saturate(0.78 + 1.9 * (0.33 - grain.g) - wear);
  } else if (!soil && !rubble) {
    let cut = max(bwStripe(p.x / 2.4, 0.019, pixel / 2.4), bwStripe(p.z / 2.4, 0.019, pixel / 2.4));
    pigment = landLinear(0.90 * grain) * (0.96 + bwWear(p.xz, pixel)) * (0.82 - 0.57 * cut);
  }
  let ash = f32(textureLoad(landState, cell, 2, 0).r) / 255.0;
  return vec4f(pigment * (0.64 * (1.0 - 0.89 * ash)), residue * (1.0 - ash));
}

// Signed distance to the first solid along the light ray. Unlike ordinary
// shadow, a deck passing metres overhead has no waterline. Below the tide
// the visible shell dissolves into the dyed column within a short path.
fn waterContact(p: vec3f, pixel: f32, column: f32) -> vec3f {
  if (pixel >= 1.25 || column <= 1.0) { return vec3f(0.0); }
  var layer = 0;
  var m = g.sunVP[0];
  var q = (m * vec4f(p, 1.0)).xyz;
  if (max(abs(q.x), abs(q.y)) >= 0.98) {
    layer = 1;
    m = g.sunVP[1];
    q = (m * vec4f(p, 1.0)).xyz;
  }
  let edge = max(abs(q.x), abs(q.y));
  if (edge >= 1.0) { return vec3f(0.0); }
  let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
  // Classify each corner before filtering. Filtering depth itself invents
  // a waterline halfway between a high deck and the submerged bed.
  let z = textureGather(shadowMap, shoreSampler, uv, layer);
  let travel = (q.z - z) / length(vec3f(m[0].z, m[1].z, m[2].z));
  if (all((travel < vec4f(-3.4)) | (travel > vec4f(32.0)))) { return vec3f(0.0); }
  // Only the outer cascade ends here. Fading the inner one too would
  // leave a moving gap in a ship's waterline as the camera tracks it.
  let rim = select(1.0 - smoothstep(0.9, 1.0, edge), 1.0, layer == 0);
  let resolved = (1.0 - smoothstep(0.51, 1.25, pixel)) * rim * smoothstep(1.0, 1.65, column);
  // A low span screens a larger part of the diffuse vault than a
  // distant hotel casting the same shadow. Reuse the four measured
  // blocker ranges; don't dim the reflected image along with the bed.
  let weights = waterWeights(uv * g.terrain.w);
  let roof = smoothstep(vec4f(0.0), vec4f(1.5), travel) *
             (1.0 - smoothstep(vec4f(4.0), vec4f(32.0), travel));
  let cover = dot(weights, roof) * smoothstep(0.04, 0.52, g.sun.y);
  // Mixed sky/deck quads can occlude the vault but neither side
  // intersects the liquid. Avoid evaluating four submerged paths.
  let reach = 0.34 + g.tide.y + 0.46 * pixel;
  if (all((travel <= vec4f(-max(3.4, reach))) | (travel >= vec4f(reach)))) {
    return vec3f(0.0, 0.0, cover * resolved);
  }
  let depth = max(vec4f(0.0), -travel * g.sun.y);
  // Don't misidentify the submerged bed itself as a plate.
  let shell = smoothstep(vec4f(0.05), vec4f(0.40), column - depth);
  let w = weights * shell;
  let under = smoothstep(vec4f(0.0), vec4f(0.54), -travel) *
              smoothstep(vec4f(-3.4), vec4f(-1.1), travel) * exp(-1.8 * depth);
  let seam = 1.0 - smoothstep(vec4f(0.05), vec4f(reach), abs(travel));
  return vec3f(dot(w, seam), dot(w, under), cover) * resolved;
}

// A refracted sightline into the immersed chine ends before it can
// collect the full water-column return. Use the local solid occupancy
// below the surface, not sun visibility: an overhead span casts a shadow
// but can't stop this ray. Only query a resolved low mirror return.
fn waterChine(p: vec3f, view: vec3f, n: vec3f, column: f32, pixel: f32,
              coast: WaterMirror) -> f32 {
  if (coast.light.a == 0.0 || coast.travel >= 3.0 || pixel >= 1.4 || column <= 0.35) { return 0.0; }
  let low = 1.0 - smoothstep(0.24, 1.55, abs(coast.rise));
  let support = low * coast.light.a * (1.0 - smoothstep(1.0, 3.0, coast.travel)) *
                (1.0 - smoothstep(0.52, 1.4, pixel)) * smoothstep(0.35, 1.25, column);
  if (support <= 0.0) { return 0.0; }
  let ray = refract(-view, n, 0.75);
  // Probe just inside the immersed side, not a fixed distance past
  // it. A grazing ray would otherwise pass entirely through a pile.
  let leg = min(1.32, 0.87 * column);
  let samplePoint = p + ray * min(leg, 0.28 + coast.travel / max(0.25, length(ray.xz)));
  let cell = (samplePoint - bwCoverOrigin()) / bwCell;
  let edge = max(abs(cell.x - 128.0), abs(cell.z - 128.0));
  // Outside the near survey retain just the attached, low mirror foot.
  let foot = 1.0 - smoothstep(0.12, 1.18, coast.travel);
  if (edge >= 124.0 || cell.y < 0.5 || cell.y >= 255.5) { return support * foot; }
  // Interpolate occupancy vertically too. Adjacent layers usually
  // share the same packed word, even when the wake rocks the hull.
  let q = cell.xz - 0.5;
  let y = u32(cell.y - 0.5);
  let index = u32(q.x) + 256u * u32(q.y) + (y >> 5u) * 65536u;
  let bits = bwCoverQuad(index);
  var above = bits;
  if ((y & 31u) == 31u) { above = bwCoverQuad(index + 65536u); }
  let lo = (bits & vec4u(1u << (y & 31u))) != vec4u(0u);
  let hi = (above & vec4u(1u << ((y + 1u) & 31u))) != vec4u(0u);
  let coverage = dot(bwWeights(q), mix(select(vec4f(0), vec4f(1), lo),
                                       select(vec4f(0), vec4f(1), hi), fract(cell.y - 0.5)));
  return support * mix(coverage, foot, smoothstep(106.0, 124.0, edge));
}

struct WaterShock {
  pressure: vec3f,
  breaking: f32,
  wash: f32,
}

// Match the packet loading moored hulls. Both components are in packet
// units: elevation and its derivative with respect to signed distance.
fn waterCrest(q: f32) -> vec2f {
  let phase = 2.35 * q;
  let height = cos(phase);
  return exp(-0.55 * q * q) * vec2f(height, -1.1 * q * height - 2.35 * sin(phase));
}

// A shorter return with equal displaced and returned volume. Differentiate
// q exp(-a q²) instead of drawing another train of concentric rings.
fn waterReturn(q: f32) -> vec2f {
  let a = 2.2 * q * q;
  return exp(-a) * vec2f(1.0 - 2.0 * a, 4.4 * q * (2.0 * a - 3.0));
}

// Keep the simulation's radius, width and decay. Shorter gravity waves
// lag the main front. A drifting current refracts the two trains by
// different amounts; its spatial derivatives also bend their normals.
fn waterShocks(p: vec2f, pixel: f32, swell: vec2f) -> WaterShock {
  var result: WaterShock;
  for (var i = 0u; i < 12u; i++) {
    let source = g.ripples[i];
    let age = g.eye.w - source.z;
    if (source.w <= 0.0 || age < 0.0 || age >= 5.5) { continue; }
    let delta = p - source.xy;
    let d2 = dot(delta, delta);
    let speed = 8.3 + 1.6 * source.w;
    let travel = speed * age;
    let radius = source.w + travel;
    let width = 1.05 + 0.83 * source.w + age * 0.36;
    let outer = radius + 4.2 * width;
    let inner = max(0.0, radius - 0.23 * travel - 4.2 * width);
    if (d2 > outer * outer || pixel >= 2.0 * width) { continue; }
    let d = sqrt(d2);
    let q = (d - radius) / width;
    let decay = (1.0 - smoothstep(3.0, 5.5, age)) * inverseSqrt(1.0 + 0.19 * radius);
    let energy = source.w * decay * (1.0 - smoothstep(0.48, 2.0, pixel / width));
    var front = q;
    if (d2 >= inner * inner) {
      let radial = delta / max(0.35, d);
      let field = waterNoise((p - g.wind.xz * (0.15 * g.eye.w) + source.xy * 0.39) * 0.061);
      let bend = vec3f(field.xy * 0.061, field.z) * (0.36 + 0.54 * smoothstep(0.0, 0.82, age));
      front += bend.z;
      let main = waterCrest(front);
      let wake = waterReturn(q + 0.23 * travel / width - bend.z * 0.56) *
                 (0.29 * smoothstep(0.0, 0.94, age) * (1.0 - smoothstep(0.32, 1.1, pixel / width)));
      let height = energy * (main.x + wake.x);
      let slope = energy * ((main.y + wake.y) * radial / width + (main.y - 0.56 * wake.y) * bend.xy);
      result.pressure += vec3f(slope, height);
      // Only the loaded, descending side can spill. An opposing wind
      // facet steepens that face; a following hollow opens a gap in it.
      let lip = -dot(slope + swell, radial);
      let loaded = smoothstep(0.042, 0.38, height) * smoothstep(0.015, 0.26, lip);
      result.breaking = max(result.breaking, loaded);
    }

    // Entrained air outlasts the travelling wave. Drain each patch from
    // the time the front passed it, not from the instant of hull contact.
    // Neighbouring entries share a sheet instead of stacking white rings.
    let size = min(1.0, source.w);
    let lag = (radius - d) / speed;
    let drain = 1.0 - smoothstep(0.18, 1.15 + 2.35 * size, lag);
    let spread = 1.0 - smoothstep(0.10, 1.12 + 1.14 * size, front);
    let load = min(1.0, 1.62 * energy) * (1.0 - smoothstep(0.21, 3.5 + 1.8 * size, age));
    let wash = drain * spread * load;
    let peak = max(wash, result.wash);
    result.wash = peak + (1.0 - peak) * 0.24 * min(wash, result.wash);
  }
  return result;
}

struct WaterCurrent {
  slope: vec2f,
  packing: vec2f, // exposed clumps and the broader field of submerged air
  lip: f32,
  variance: f32,
}

// Backtrace only the long rolls. A curl carries the smaller bubbles
// without stretching every patch into a spoke when the head turns.
fn waterRoll(q: vec2f) -> vec3f {
  return waterNoise(q * 0.183);
}

// The zero-centred height channel supplies a continuous range of sizes
// below the metre-scale clumps. Mips average the small voids back into
// the sheet. This redistributes existing air; it never emits whitewater.
fn waterFloc(p: vec2f, lod: f32) -> f32 {
  return textureSampleLevel(maps, tileSampler, p * 0.05, 12, lod).b - 0.502;
}

// Turn the rollers with the transported air. Elongate the advancing
// sheet across the stream and shear the torn islands along the return.
fn waterCurrent(p: vec2f, drift: vec2f, lip: f32, air: f32,
                column: f32, pixel: f32) -> WaterCurrent {
  let speed2 = dot(drift, drift);
  let flow = drift * inverseSqrt(0.12 + speed2);
  // Surface shear survives behind the spilling front. Resolve the three
  // published drift bands separately; a fast screw wash can still tear
  // up the image when the vertical face has flattened.
  let drive = speed2 / (1.0 + speed2);
  let strength = max(drive, smoothstep(0.0, 0.26, air)) * smoothstep(0.003, 0.09, column);
  let scale = strength * (0.028 + 0.042 * lip + 0.038 * drive * (1.0 - lip));
  // Carry the variance of unresolved rollers and smaller clumps into
  // the reflected cone. A distant fast stream must not go mirror-flat.
  let frequencies = vec2f(0.183, 0.54 * smoothstep(0.0, 0.018, air));
  let resolved = 1.0 - smoothstep(vec2f(0.55, 0.12), vec2f(2.6, 0.60), vec2f(pixel));
  let variance = 3.3 * scale * scale * dot(frequencies * frequencies, 1.0 - resolved * resolved);
  if (pixel >= 2.6) { return WaterCurrent(vec2f(0.0), vec2f(0.0), lip, variance); }

  // Renew both backtraces at zero weight. Wind carries the receding
  // patches even as the head levels; the film alone never creates air.
  let q = p - g.wind.xz * (0.035 * g.eye.w);
  let cycle = fract(g.eye.w / 1.36);
  let age = vec2f(cycle - 0.5, fract(cycle + 0.5) - 0.5) * 1.36;
  let blend = smoothstep(0.0, 0.68, abs(age.x));
  let weights = normalize(vec2f(1.0 - blend, blend));
  let a = q - age.x * drift;
  let b = q - age.y * drift + vec2f(17.1, -9.3);
  let roll = weights.x * waterRoll(a) + weights.y * waterRoll(b);
  let tilt = dot(flow, roll.xy);
  let bend = roll.xy + flow * ((1.14 * lip - 0.56) * tilt);
  var slope = resolved.x * frequencies.x * bend;
  // Each roll sweeps loose air to its leading shoulder. Concentrating
  // it on a height contour instead draws closed loops metres across.
  var packing = resolved.x * vec2f(0.44 * roll.z - 0.085 * tilt, roll.z);
  if (air > 0.0 && resolved.y > 0.0) {
    let curl = vec2f(-bend.y, bend.x);
    let sheet = q + 0.115 * curl + (0.24 * roll.z - 0.15) * drift;
    let clump = waterNoise(0.71 * sheet);
    // Longer facets parallel to the transported air, steep transverse
    // sides. On a turn the old wake follows the water, not the rudder.
    let front = dot(flow, clump.xy);
    let shear = clump.xy + drive * (0.24 * clump.xy - 0.86 * flow * front);
    slope += (resolved.y * frequencies.y) * shear;
    // Carry the fine fragments with both parcels, not with a drifting
    // noise mask over the wake. A 20 m tile resolves 4 cm flecks; allow
    // for stretching by the curl when selecting their footprint.
    let lod = log2(max(1.0, 32.0 * pixel));
    let flocs = weights.x * waterFloc(a + 0.052 * curl, lod) +
                weights.y * waterFloc(b + 0.052 * curl, lod);
    let exposed = 0.59 * clump.z - 0.11 * front + 6.5 * flocs;
    packing += resolved.y * vec2f(exposed, 0.33 * clump.z);
  }
  return WaterCurrent(slope * scale, packing, lip, variance);
}

// The solver supplies the air budget, including entry froth that survives
// a passing front. Compression exposes white tips; the receding water has
// clear holes and a deeper blue-green return through the remaining bubbles.
fn waterLace(air: f32, rise: f32, current: WaterCurrent, column: f32, nv: f32, solved: bool) -> vec2f {
  let sheet = smoothstep(0.012, 0.18, column);
  if (sheet == 0.0) { return vec2f(0.0); }
  let lip = current.lip;
  let grazing = inverseSqrt(0.26 + 0.74 * nv * nv);
  let path = inverseSqrt(0.4375 + 0.5625 * nv * nv);
  // Coalescence needs overlapping bubbles. As the inventory drains, the
  // surface breaks apart faster than the fine scatterers below the mirror.
  // At the spilling edge, fine freshly split bubbles intercept much more
  // of the sky per litre than the coalescing rafts behind. Let the broad
  // rolls bend that edge, but don't shred the entire tip into pinpoints.
  let tip = saturate(lip * (1.0 + 0.26 * current.packing.y));
  let extinction = select(5.4 + 7.8 * lip, 5.8 + 31.0 * tip, solved);
  let cover = 1.0 - exp(-air * extinction * grazing);
  let joined = cover * (0.55 + 0.45 * cover);
  // A dilute fringe still scatters under the surface. Don't let a
  // single high-frequency fold hoist that entire cloud above the mirror.
  let packing = current.packing.x * joined * inverseSqrt(0.10 + joined) *
                smoothstep(0.0, 0.24, joined);
  let hollow = select(0.0, smoothstep(0.004, 0.085, -rise) * (1.0 - tip), solved);
  let exposure = select(0.86 + 0.14 * lip, 0.44 + 0.60 * tip, solved);
  let clumps = select(1.17, 1.32 - 0.97 * tip, solved);
  let cap = saturate(joined * exposure + clumps * packing) * (1.0 - 0.76 * hollow);
  let burial = min(column, 0.085 + 1.1 * max(0.0, -rise) + 0.23 * hollow +
                   select(0.0, 0.34 * (1.0 - tip), solved));
  let bubbles = 1.0 - exp(-air * path * max(0.0, 8.5 + 5.3 * current.packing.y));
  return sheet * vec2f(cap, bubbles * exp(-1.65 * burial * path));
}

struct WaterSquall {
  slope: vec2f,
  variance: f32,
  shade: f32,
  foam: f32,
}

// Backtrack a patch of bubbles in the finite core. Outer parcels turn
// more slowly, pulling the patch into curved windrows. The shorter wind
// waves below it travel much more slowly than the spray at their tips.
fn waterWindrow(site: vec2f, radial: vec2f, spin: f32, drift: vec2f, age: f32,
                seed: vec2f, resolved: f32) -> vec4f {
  let turn = (1.68 + 0.16 * age) * spin;
  let c = cos(turn);
  let s = sin(turn);
  let past = radial * mat2x2f(c, s, -s, c) * (1.0 + 0.075 * spin * age);
  let row = waterPatch(2.35 * past + seed) - 0.5;
  var chop = vec3f(0.0);
  if (resolved > 0.0) {
    chop = waterNoise(0.24 * (site - age * drift) + seed) * resolved;
  }
  return vec4f(chop, row);
}

fn waterSquall(p: vec3f, ocean: f32, pixel: f32, crest: f32, air: f32) -> WaterSquall {
  var result: WaterSquall;
  let delta = p.xz - g.spout.xy - g.shear.xy * (p.y - g.spout.z);
  let radial = delta / g.spout.w;
  let r2 = dot(radial, radial);
  if (ocean <= 0.0 || r2 >= 16.0) { return result; }
  let span = ocean * (1.0 - smoothstep(4.0, 16.0, r2));
  let spin = 2.0 / (1.0 + r2);
  let flow = spin * (vec2f(-radial.y, radial.x) - 0.53 * radial);
  let speed = g.cyclone.x;
  let wind = speed * flow + 0.83 * (g.wind.xz + g.shear.zw);
  let direction = wind * inverseSqrt(1.0 + dot(wind, wind));
  let stress = speed * length(flow);
  let drive = span * smoothstep(3.0, 30.0, stress);
  // Stagger the ages so neither field ever rewinds at nonzero weight.
  // Phase is integrated wind angle, not time times instantaneous speed.
  let cycles = 0.10 * g.cyclone.w + vec2f(0.0, 0.5);
  let seed = floor(cycles);
  let age = (fract(cycles) - 0.5) * 10.0;
  let blend = smoothstep(0.0, 5.0, abs(age.x));
  let weights = normalize(vec2f(1.0 - blend, blend));
  let resolved = 1.0 - smoothstep(0.35, 1.95, pixel);
  let drift = 0.048 * g.spout.w * flow;
  var field = vec4f(0.0);
  if (pixel < 6.0) {
    field = weights.x * waterWindrow(p.xz, radial, spin, drift, age.x, vec2f(13.1, 4.8) * seed.x, resolved) +
            weights.y * waterWindrow(p.xz, radial, spin, drift, age.y, vec2f(7.4, -16.3) * (seed.y + 1.0), resolved);
  }
  let row = field.w * (1.0 - smoothstep(1.4, 6.0, pixel));
  let chop = field.xy + 0.85 * direction * dot(field.xy, direction);
  let rough = drive * (0.65 + 0.53 * row + 0.55 * smoothstep(18.0, 70.0, stress));
  result.slope = 0.032 * rough * chop;
  result.variance = rough * rough * (0.003 + 0.007 * (1.0 - resolved * resolved));

  // Before spray is torn free, the smooth eye remains light against
  // roughened, self-shadowed water. Leave troughs between the windrows.
  let split = smoothstep(0.05, 0.38, row + 0.26 * field.z + 0.44 * crest);
  result.shade = drive * (1.0 - 0.68 * split);
  let ribbons = 0.33 * split * smoothstep(13.0, 42.0, stress);
  // Use the updraft profile and relative wind load, not a distance to
  // a ring. Translation and incoming waves favour one side of the foot.
  let lift = spin * (0.19 + 0.5 * r2) * (1.0 - smoothstep(1.1, 5.0, r2));
  let load = (0.20 * stress + 0.80 * length(wind)) * lift;
  let cascade = smoothstep(23.0, 84.0, load * (1.0 + 1.10 * row + 0.45 * field.z + 0.50 * crest));

  // Time since closest passage of the moving foot. Fine spray settles
  // on the actual wake; leave long-lived foam to the hydraulic field.
  let travel = g.shear.zw;
  let lag = max(0.0, -dot(delta, travel) / (1.0 + dot(travel, travel)));
  let track = (delta + lag * travel) / g.spout.w;
  let trail = smoothstep(0.3, 2.0, lag) * (1.0 - smoothstep(2.2, 5.5, lag)) *
              (1.0 - smoothstep(0.09, 1.7, dot(track, track))) * smoothstep(27.0, 62.0, speed);
  let spray = trail * (0.065 + 0.19 * split + 0.24 * smoothstep(0.01, 0.12, air));
  let sheet = 0.86 * cascade + (1.0 - 0.86 * cascade) * ribbons;
  result.foam = span * g.cyclone.y * (sheet + (1.0 - sheet) * spray);
  return result;
}

${funnelProfile}
// The reflected cone resolves the winding column but averages out its
// filaments. Reject broad misses before refining the closest approach
// against the displaced section. Keep the ray above the water surface.
fn waterFunnel(sky: vec3f, p: vec3f, ray: vec3f, cone: f32) -> vec3f {
  let h = p.y - g.spout.z;
  if (h >= 300.0) { return sky; }
  let delta = p.xz - g.spout.xy - h * g.shear.xy;
  let dir = ray.xz - ray.y * g.shear.xy;
  let invRate = 1.0 / max(0.00001, dot(dir, dir));
  let along = -dot(delta, dir) * invRate;
  let tip = 255.0 - 284.0 * g.cyclone.z;
  let limits = vec2f(max(h, tip + 18.0), 300.0);
  let height = clamp(h + ray.y * along, limits.x, limits.y);
  let rangeM = (height - h) / ray.y;
  let offset = delta + rangeM * dir;
  let t = height / 300.0;
  let bound = g.spout.w * (1.6 + 0.7 * t + 3.7 * t * t * t * t) + 1.5 * cone * rangeM;
  if (dot(offset, offset) >= bound * bound) { return sky; }

  let power = smoothstep(25.0, 74.0, g.cyclone.x);
  let section = funnelSection(height, power);
  let shift = g.spout.w * section.xy;
  let nearest = along + dot(shift, dir) * invRate;
  let level = clamp(h + ray.y * nearest, limits.x, limits.y);
  let travel = (level - h) / ray.y;
  let miss = delta + travel * dir - shift;
  let radius = g.spout.w * section.z;
  let blur = cone * travel;
  let width2 = radius * radius + blur * blur;
  let miss2 = dot(miss, miss);
  if (miss2 >= 2.25 * width2) { return sky; }
  let cover = radius * inverseSqrt(width2) * (1.0 - smoothstep(0.15, 2.25, miss2 / width2));
  let visible = smoothstep(tip - 15.0, tip + 58.0, level) * smoothstep(5.0, 36.0, g.cyclone.x);
  var heat = vec2f(0);
  if (g.columnHeat.w > 0.0) {
    heat = funnelHeat(g.columnHeat.xyz - p - travel * ray, ray, blur * blur);
  }
  let rim = smoothstep(0.27, 1.28, miss2 / width2);
  let fill = 0.36 * g.zenith.rgb + 0.11 * g.horizon.rgb;
  let light = fill * (0.66 + 0.45 * rim) + funnelKey(ray) * (0.18 + 0.69 * rim) + funnelPlasma * heat.y;
  let opacity = (0.51 + 0.36 * power) * (1.0 - heat.x) * (1.0 - 0.35 * g.gust.y - 0.23 * g.gust.z);
  return mix(sky, light, cover * visible * opacity * exp(-g.sunlight.w * travel));
}

@fragment fn waterFragment(f: WaterSurface, @builtin(front_facing) upper: bool) -> BwScene {
  let dpX = dpdx(f.p);
  let dpY = dpdy(f.p);
  let dx = dpX.xz;
  let dy = dpY.xz;
  let solved = f.kind == WATER_GRID;
  // A boundary segment crossing the datum folds its two vertical
  // triangles over one another. Keep just the interval between heads.
  if (solved && (f.liquid.y <= 1e-5 || (f.p.y - g.tide.x) * f.liquid.w > 1e-5)) {
    discard;
    return BwScene();
  }
  let pixel = sqrt(max(dot(dx, dx), dot(dy, dy)));
  let size = vec2f(textureDimensions(groundTex));
  let limit = g.terrain.xy + (size - 1.0) * g.terrain.z;
  let bed = clamp(f.p.xz, g.terrain.xy, limit);
  let offshore = distance(f.p.xz, bed);
  var column = 7.0;
  var fetch = select(g.terrain.z, 64.0, f.kind != 0u);
  var oil = 0.0;
  if (offshore == 0.0) {
    let survey = waterBed(f.p, size, f.kind != 0u, solved);
    // discard may only demote the invocation to a helper. All needed
    // derivatives are above, so leave before evaluating any wind bands.
    if (survey.depth <= 0.0) {
      discard;
      return BwScene();
    }
    column = survey.depth;
    fetch = survey.fetch;
    oil = survey.oil;
  } else if (offshore < 64.0) {
    let edge = waterCell((bed - g.terrain.xy) / g.terrain.z, size);
    column = mix(f.p.y - waterFloor(edge), column, smoothstep(0.0, 64.0, offshore));
    if (f.kind != 0u && offshore < 54.0) { fetch = waterReach(bed, size) + offshore; }
  }
  let harbour = select(0.0, 1.0 - smoothstep(4.0, 54.0, fetch), f.kind != 0u);
  let storm = g.climate.z;
  let night = g.climate.y;
  let group = waterNoise((f.p.xz - 0.26 * g.eye.w * g.wind.xz) * 0.017);
  let gust = 0.5 + 0.49 * group.z;
  let depthFade = smoothstep(0.0, 2.6, max(column, offshore));
  // A vanishing fetch alone can just be a quiet beach. Require the
  // solver's wetting record before sampling any extra pavement textures.
  let inundated = smoothstep(0.0, 0.55, f.bank.z) * (1.0 - smoothstep(0.0, g.terrain.z, fetch));
  let amplitude = f.amplitude * (0.72 + 0.56 * gust) * (0.58 + 0.42 * depthFade) *
                  (1.0 - harbour * (0.29 - 0.15 * storm)) *
                  (1.0 - inundated * (1.0 - smoothstep(0.0, 0.34, column)));
  let speed = length(g.wind.xz);
  let alongWind = select(vec2f(1.0, 0.0), g.wind.xz / max(0.001, speed), speed > 0.001);
  var exposure = 1.0;
  if (harbour > 0.0 && amplitude > 0.0) {
    let upwind = smoothstep(0.0, 22.0, waterReach(f.p.xz - 24.0 * alongWind, size));
    exposure += harbour * (0.56 * upwind - 0.38);
  }
  let ambient = waterWaves(f.p.xz, amplitude, dx, dy, vec3f(0.017 * group.xy, group.z),
                           harbour, alongWind, exposure);
  var pressure: vec3f;
  var slope: vec2f;
  var turbulence: f32;
  var current: WaterCurrent;
  var air = f.liquid.x;
  var rise = f.liquid.z;
  var face = vec3f(0.0, 1.0, 0.0);
  if (solved) {
    // dY/dXZ from the raster triangle, independent of the camera's
    // winding. Retain the sharp cut at grade, soften the wet diagonals.
    let area = cross(dpY, dpX);
    let facet = -area.xz * (sign(area.y) / max(1e-7, abs(area.y)));
    // A reflected head hidden below a closed sill cuts the mesh at the
    // right place but must not tip the neighbouring mirror into a wall.
    let wet = smoothstep(0.48, 1.0, f.liquid.y);
    let runup = smoothstep(0.0, 0.15, f.liquid.x);
    let turn = facet - f.gradient.xy;
    let confidence = inverseSqrt(1.0 + 49.0 * dot(turn, turn));
    // The centre differences agree across wet edges. Only blend back to
    // the triangle at a closing sill; a constant facet share prints every
    // diagonal of the hydraulic grid into the reflected sky.
    let tangent = f.gradient.xy + turn * (confidence * 0.40 * runup * (1.0 - wet));
    face = normalize(vec3f(-tangent.x, 1.0, -tangent.y));
    let spread = (facet - tangent) * runup * (1.0 - wet);
    let crestSlope = rise / bwFlood.step;
    turbulence = 0.006 * air + min(0.009, 0.045 * dot(spread, spread) + 0.095 * crestSlope * crestSlope);
    slope = tangent;
    if (column > 0.003 && air > 0.0) {
      // A post on the face of a reflected bore has the same height
      // twice. Resolve the bright forward lip by signed rise and flow,
      // not by laying a second radial impact train over the live sea.
      let drift = f.bank.xy;
      let run = drift * inverseSqrt(0.16 + dot(drift, drift));
      let advance = saturate(f.bank.w);
      let fall = saturate(-f.bank.w);
      let steep = smoothstep(0.008, 0.12, -dot(run, tangent));
      let ridge = smoothstep(0.008, 0.13, rise);
      let load = -dot(run, f.gradient.zw) * bwFlood.step;
      let lead = smoothstep(0.0, 0.68, load / (0.022 + air));
      let impact = smoothstep(0.5, 1.4, f.bank.w);
      let lip = max(impact, max(steep, ridge) * (0.25 + 0.75 * advance)) *
                (0.56 + 0.44 * lead) * (1.0 - 0.87 * fall);
      // Limit the upstream bias to bubbles actually carried by this
      // triangle. A receding hollow buries the dense root of the sheet.
      air += clamp(0.19 * load, -0.48 * air, 0.72 * air);
      rise -= 0.085 * fall;
      turbulence += 0.0035 * lip * smoothstep(0.0, 0.075, air);
      current = waterCurrent(f.p.xz, drift, lip, air, column,
                             sqrt(max(dot(dpX, dpX), dot(dpY, dpY))));
    }
  } else {
    let shock = waterShocks(f.p.xz, pixel, ambient.mirror.xy);
    pressure = shock.pressure * (0.28 + 0.72 * depthFade);
    let steepness = dot(pressure.xy, pressure.xy);
    slope = pressure.xy * inverseSqrt(1.0 + 1.35 * steepness);
    turbulence = 0.0045 * shock.wash + min(0.006, 0.014 * steepness);
    // On an unsolved plane the packet also supplies displacement and
    // time-of-passage wash. Transport it like the solved sea.
    rise = pressure.z;
    air = 0.115 * shock.wash + 0.105 * shock.breaking;
    if (air > 0.0 || steepness > 0.000016) {
      let head = min(max(0.0, column), g.terrain.z * length(slope));
      let drift = -slope * sqrt((9.81 * head) / ((1.0 + 1.25 * head) * (0.0004 + dot(slope, slope))));
      current = waterCurrent(f.p.xz, drift, shock.breaking, air, max(0.0, column), pixel);
    }
  }
  turbulence += current.variance;
  var squall: WaterSquall;
  if (g.cyclone.x > 0.0 && f.kind != 0u) {
    let open = smoothstep(0.0, 0.30 * g.terrain.z, fetch);
    squall = waterSquall(f.p, open * smoothstep(0.03, 0.65, column), pixel, ambient.front.x, air);
    current.slope += squall.slope;
    turbulence += squall.variance;
  }
  let wave = ambient.surface + vec4f(slope + current.slope, pressure.z, turbulence);
  let n = normalize(vec3f(-wave.x, 1.0, -wave.y));
  // On the mesh wind is microrelief only. Depth, shadow, fire, haze
  // and both legs of the reflection meet at the rasterised position.
  let lift = select(wave.z, 0.0, solved);
  let p = f.p + vec3f(0.0, lift, 0.0);
  let range = length(g.eye.xyz - p);
  let v = (g.eye.xyz - p) / max(0.001, range);
  let mirror = ambient.mirror.xy + slope + 0.84 * current.slope;
  let mirrorNormal = normalize(vec3f(-mirror.x, 1.0, -mirror.y));
  let r = reflect(normalize(f.p - g.eye.xyz), mirrorNormal);
  let mirrorView = dot(mirrorNormal, v);
  let mirrorCos = saturate(mirrorView);
  // Elevation scatter follows the view bearing. Looking straight down
  // both axes contribute equally, so the correction vanishes smoothly.
  let bearing = dot(v.xz, alongWind);
  let mirrorVariance = ambient.mirror.z + turbulence +
                       ambient.bias.y * (2.0 * bearing * bearing - dot(v.xz, v.xz));
  let below = !upper && g.eye.y < g.tide.x;
  let nv = saturate(select(1.0, -1.0, below) * dot(n, v));
  let sun = g.sun.xyz;
  let transmitted = bwSunTransmission(p);
  let visible = bwGeometryVisibility(p, face) * transmitted;
  let sunlight = g.sunlight.rgb * (visible * g.sun.w);

  // Wind drift advects broad streaks of fines much more slowly than the
  // crests. The sheltered channel retains more of this material. Orbital
  // motion reaches the bottom as exp(-k d) for the 13 m gravity packet.
  let depth = max(0.0, column + lift);
  var plume = 0.5;
  if (pixel < 34.0) {
    let drift = p.xz - 0.025 * g.wind.xz * g.eye.w;
    let lane = drift * mat2x2f(alongWind, vec2f(-alongWind.y, alongWind.x));
    let fines = waterPatch(lane * vec2f(0.006, 0.016) + vec2f(0.13, 0.22) * group.z);
    plume = mix(fines, 0.5, smoothstep(9.0, 34.0, pixel));
  }
  let orbital = amplitude * exp(-0.49 * depth);
  // Use the transported wash as a marker of recent mixing, not as a
  // second surface foam source. A deep wake seldom scours the bed; an
  // overtopping bore can hide the paving even where the mirror is clear.
  let stirred = smoothstep(0.0, 0.082, air) * (1.0 + 0.37 * current.lip);
  let scour = stirred / (1.0 + 0.16 * depth * depth);
  let sound = offshore < 64.0 && depth < 11.7;
  var sand = 0.0;
  var clarity = 0.0;
  if (sound) {
    sand = waterPatch(p.xz * vec2f(0.036, 0.051));
    // Clear carbonate shelves carry little fine suspension, unlike the
    // canal. Do not dilute stirred sediment from the live hydraulic solve.
    let clear = (1.0 - storm) * (1.0 - night) * (1.0 - 0.52 * g.climate.w);
    if (clear > 0.0 && f.kind != 0u && fetch > g.terrain.z && fetch < 63.0 * g.terrain.z && depth < 10.5) {
      let beach = waterBeach(bed, size, fetch, offshore, sand);
      clarity = beach * clear * (1.0 - smoothstep(7.5, 10.5, depth));
    }
  }
  let finesLoad = 0.006 + 0.12 * plume + harbour * (0.05 + 0.29 * plume) + orbital * exposure;
  let sediment = finesLoad * (1.0 - 0.92 * clarity) + 1.65 * scour + 0.078 * storm;
  let medium = waterMedium(f.dye, sediment, clarity);
  var froth = 0.0;
  var bottomLight = vec3f(0.0);
  var transmission = vec3f(0.0);
  var focus = 0.0;
  var slick = 0.0;
  if (sound) {
    let shelf = 1.0 - smoothstep(0.0, 24.0 + 40.0 * sand, offshore);
    let support = shelf * (1.0 - smoothstep(8.0, 11.7, depth));
    let down = inverseSqrt(0.4375 + 0.5625 * sun.y * sun.y);
    var path = depth * inverseSqrt(0.4375 + 0.5625 * nv * nv);
    var drop = depth;
    bottomLight = vec3f(0.28, 0.259, 0.205) * (0.85 + 0.30 * sand);
    if (offshore == 0.0) {
      // A breaker shoals over a shelf; a steep quay throws back a
      // shorter comb even in deep water. Use the surveyed distance on
      // its wet side, not a rim drawn round every visible intersection.
      let faceLoad = smoothstep(0.009, 0.13, ambient.front.y);
      let crest = ambient.front.x + 0.44 * ambient.front.y;
      let breaker = smoothstep(0.014, 0.11, crest - 0.21 * depth);
      var returnFlow = 0.0;
      if (f.kind != 0u && fetch < 3.8 + 2.1 * storm) {
        // A crest facing an open approach drives a longer return than
        // a lee-side ripple. Let the comb retract between crests rather
        // than bleaching a constant-width copy of the shoreline chart.
        let uprush = smoothstep(-0.025, 0.16, crest + 0.45 * rise);
        let approach = smoothstep(0.62, 1.12, exposure);
        let reach = (3.8 + 2.1 * storm) * (0.49 + 0.29 * uprush + 0.22 * approach);
        returnFlow = uprush * (1.0 - smoothstep(0.45, reach, fetch));
      }
      froth = max(breaker, 0.74 * returnFlow) * (0.18 + 0.82 * faceLoad);
    }
    // A refracted ray can reach the quay from several metres into the
    // deep channel. Include that approach as well as the shallow sheet.
    let margin = select(0.0, 1.0 - smoothstep(2.5, 8.0, fetch), f.kind != 0u);
    let shallows = select(0.0, max(margin, 1.0 - smoothstep(2.1, 3.6, depth)), offshore == 0.0);
    let resolve = max(inundated, max(clarity, shallows) * (1.0 - smoothstep(0.85, 2.6, pixel)));
    if (resolve > 0.0 && depth > 0.0) {
      // From above follow Snell's ray; from below the reflected leg
      // returns to the floor. The clipping depth is never displaced.
      let ray = select(refract(-v, n, 0.75), reflect(-v, n), below);
      let vertical = max(0.26, -ray.y);
      let fall = waterDrop(p, ray.xz / vertical, depth, size);
      let travel = fall / vertical;
      let hit = p + travel * ray;
      path = mix(path, travel, resolve);
      drop = mix(depth, fall, resolve);
      let blur = travel * sqrt(wave.w) * (1.0 - 0.75 * nv);
      let footprint = max(0.012, sqrt(pixel * pixel + blur * blur));
      if (clarity > 0.0) {
        // Swales and sand ripples live on the floor, not in the drifting
        // surface coordinates. Keep the wet lip dark.
        var relief = 0.81 + 0.19 * sand;
        if (footprint < 3.4) {
          let form = waterPatch(hit.xz * vec2f(0.12, 0.21) + 0.58 * sand);
          let swale = smoothstep(0.48, 0.86, form + 0.37 * (0.5 - sand));
          relief += (0.10 - 0.39 * swale) * (1.0 - smoothstep(0.85, 3.4, footprint));
          if (footprint < 0.68) {
            let ripple = sin(4.16 * dot(hit.xz, alongWind) + 4.3 * form + 2.4 * sand);
            relief += 0.117 * ripple * (1.0 - smoothstep(0.14, 0.68, footprint));
          }
        }
        let carbonate = vec3f(0.68, 0.61, 0.45) * relief;
        bottomLight = mix(bottomLight, carbonate, clarity * smoothstep(0.03, 1.55, drop));
        if (footprint < 0.81 && visible > 0.0 && drop > 0.0 && stirred < 1.0) {
          // Fines spread the incoming pencil of light before it hits
          // sand. Absorption on both legs is already in transmission;
          // applying that again to the lens erases the brightest folds.
          let beamShare = (1.0 - stirred) / (1.0 + 0.22 * sediment * down * drop);
          focus = waterFocus(hit.xz, drop, alongWind, ambient.roughness, footprint, down) *
                  beamShare * (1.0 - smoothstep(0.32, 0.81, footprint));
        }
      }
      if (footprint < 0.66 && (clarity > 0.0 || depth < 3.6)) {
        let grain = waterPatch(hit.xz * vec2f(0.91, 1.53) + sand);
        let detail = max(clarity, 1.0 - smoothstep(2.1, 3.6, depth));
        bottomLight *= 1.0 + 0.62 * (grain - 0.5) * detail * (1.0 - smoothstep(0.14, 0.66, footprint));
      }
      if (inundated > 0.0) {
        let paving = waterPaving(hit, footprint, bottomLight);
        bottomLight = mix(bottomLight, paving.rgb, inundated);
        slick = oil * paving.a * inundated * (1.0 - smoothstep(0.035, 0.44, depth)) *
                (1.0 - smoothstep(0.25, 1.2, footprint));
      }
    }
    // Diffuse skylight averages about 1.2 vertical paths.
    let key = visible * (1.0 - storm) * (1.0 - night);
    let optical = path + mix(1.2, down, key) * drop;
    transmission = support * exp(-medium.extinction * optical);
  }
  let contact = waterContact(f.p, pixel, column);
  // Only the advancing face overturns. The immersed plume is wider
  // than the exposed tip and still catches light below a clear mirror.
  let windward = smoothstep(-0.025, 0.19, ambient.front.y);
  let lifting = smoothstep(-0.14, 0.32, ambient.front.x);
  // Retain translucent swell on a solitary ridge. Isolated white tips
  // form where the crossing crests overtake each other, not on every
  // positive slope across the entire fetch.
  let overlap = smoothstep(-0.018, 0.124, ambient.front.z);
  let windLoad = speed * exposure * (0.84 + 0.44 * gust);
  let breakage = smoothstep(3.9, 9.4, windLoad);
  // Across a moving crest the forward slope is proportional to the
  // rate of rise. Project a short distance either side of the peak:
  // fresh air on the steep nose, draining streaks on its falling back.
  let steep = smoothstep(0.032, 0.147, ambient.front.y);
  let nose = ambient.front.x + 0.39 * ambient.front.y;
  let back = ambient.front.x - 0.48 * ambient.front.y;
  let whitecap = breakage * overlap * steep * smoothstep(0.18, 0.44, nose);
  let loose = smoothstep(0.08, 0.425, ambient.row + 0.27 * ambient.front.z);
  let trail = loose * breakage * depthFade * smoothstep(0.10, 0.35, back) *
              (0.095 + 0.11 * windward);
  if (froth + whitecap + trail > 0.0) {
    var bubbles = 0.66;
    if (pixel < 0.87) {
      let displaced = p.xz - 1.18 * slope - 0.31 * g.eye.w * g.wind.xz;
      let sheet = displaced * mat2x2f(alongWind, vec2f(-alongWind.y, alongWind.x));
      // The spilling sheet is long ACROSS the wind. Behind it the
      // existing convergence lanes pull the remnants along the wind.
      let lip = sheet * vec2f(0.32, 0.15) + 0.16 * ambient.surface.xy;
      let spray = waterFloc(lip, log2(max(1.0, 11.0 * pixel)));
      bubbles = mix(clamp(0.66 + 7.6 * spray, 0.05, 1.27), bubbles, smoothstep(0.14, 0.87, pixel));
    }
    froth = min(0.96, bubbles * (froth + whitecap + trail));
    // No wind-driven beach comb on a newly wet road. Its only source of
    // whitewater is air admitted with the actual advancing column below.
    if (solved) { froth *= smoothstep(0.0, 0.30 * g.terrain.z, fetch); }
  }

  // A shadow on the water blocks the disc, not the entire sky. Let the
  // reflection ray select the visible shore independently of the sun ray.
  // Unresolved slope widens the reflected cone twice as fast as the normal.
  // A downturned ray can still meet the near face of a quay, but its
  // clear part sees the next wave, not a bright strip of horizon.
  var roller = vec2f(0.0);
  if (air > 0.0) {
    roller = waterLace(air, rise, current, column, nv, solved);
  }
  let exposed = roller.x + (1.0 - roller.x) * squall.foam;
  let spread = 0.012 + 3.2 * sqrt(mirrorVariance);
  // At grazing incidence the mean tangent can be edge-on while most
  // of the projected area still belongs to visible facets. Only dismiss
  // a back slope after the upper wing turns away too; otherwise the sky
  // and the reflected shore both disappear in a dark line at the horizon.
  let skyWindow = smoothstep(-spread, 0.33 * spread, r.y);
  let facing = smoothstep(-0.46 * spread, 0.13 * spread, mirrorView);
  let coast = waterReflection(f.p, face, r, mirrorVariance, amplitude);
  var sky = vec3f(0.0);
  if (!below && coast.light.a < 1.0 && skyWindow > 0.0 && facing > 0.0 && exposed < 1.0) {
    // Only a lobe clipped by the horizon shifts its centroid upward.
    // Transverse deflection contracts with incidence; use the equal-area
    // circular footprint for the cloud mips, not the full vertical width.
    let elevation = max(0.001, r.y + spread * (1.0 - skyWindow));
    let reflected = normalize(vec3f(r.x, elevation, r.z));
    // A box mip of half-width sqrt(3) sigma has the same variance
    // as the reflected lobe. The funnel integrates sigma directly.
    let sigma = 2.0 * sqrt(mirrorVariance * mirrorCos);
    let pixelAngle = 2.0 * g.fwd.w / g.screen.y;
    sky = bwReflectedSky(p, reflected, max(pixelAngle, 1.73205 * sigma));
    // Cloud mips integrate the texture but not the steep gradient of
    // marine air. The lower portion of a broad cone carries the highest
    // Fresnel weight. Integrate that grazing limit without a second march.
    let low = 1.0 - smoothstep(0.0, 1.38 * spread, elevation);
    if (low > 0.0) {
      let mu = clamp(dot(reflected.xz, sun.xz) * inverseSqrt(max(0.001, dot(reflected.xz, reflected.xz))), -1.0, 1.0);
      let marine = bwAirSky(mu, 0.0);
      sky = mix(sky, marine, 0.62 * low * smoothstep(0.015, 0.16, spread));
    }
    if (g.cyclone.x > 0.0) { sky = waterFunnel(sky, p, reflected, max(pixelAngle, sigma)); }
  }
  let shelter = coast.light.a * (1.0 - smoothstep(0.5, 10.0, coast.travel));
  let fineRay = reflect(-v, n);
  let local = waterLights(p, n, fineRay, coast, wave.w);
  let opening = 1.0 - max(0.58 * shelter, 0.53 * contact.z);
  let fill = (0.34 * g.zenith.rgb + 0.073 * g.horizon.rgb + bwCloudFill(transmitted)) * opening;
  let incidence = dot(n, sun);
  let irradiance = fill + sunlight * (max(0.0, incidence) * 0.31831) + local.scatter;
  // Bubbles see the same cool night vault as exposed roofs. Firelight
  // scatters in the surface film before being absorbed in the dyed column.
  let foamSky = vec3f(0.091, 0.115, 0.14) * (night * opening);
  // A sun ray grazing a plate may miss the rim entirely. The mirror's
  // near return sees the opposite side, including shaded oblique leaves.
  // A suspended deck has a long ray and contributes no meniscus.
  let reach = 0.19 + g.tide.y + min(0.37, pixel);
  let attached = coast.light.a * (1.0 - smoothstep(0.0, reach, coast.travel));
  let seam = max(contact.x, attached) * (1.0 - smoothstep(0.26, 0.82, pixel));
  let chine = waterChine(f.p, v, n, column, pixel, coast);
  var fold = 0.0;
  if (seam + chine > 0.0) {
    let wash = bwSwash(f.p.xz - 0.56 * wave.xy);
    let runup = smoothstep(0.28, 0.78, wash + wave.z);
    fold = max(seam, chine) * runup;
    // Split the swash only when a rising facet or an impact compresses it
    // against the shell. Holes expose the dark submerged side of the hull.
    let impact = max(current.lip, smoothstep(0.005, 0.095, air));
    let load = max(impact, windward * smoothstep(-0.035, 0.19, ambient.front.x + rise));
    let lace = saturate(0.14 + 0.74 * runup + 0.71 * current.packing.x + 0.42 * ambient.row);
    froth = max(froth, seam * lace * load * (0.52 + 0.30 * impact));
  }
  // Steep wind facets mask the return through the dyed water. Leave
  // the submerged bed, the reflected skyline and fresh spray independent.
  let scatter = medium.scatter * (1.0 - 0.42 * squall.shade);
  // Sunlight on a resolved floor is flux per horizontal area, modulated
  // by focusing on the incoming leg. The diffuse vault and local lights
  // do not pulse; neither does the backscatter in front of the floor.
  let beam = max(0.0, sun.y) * (1.0 + focus);
  let bedLight = irradiance + sunlight * ((beam - max(0.0, incidence)) * clarity * 0.31831);
  // Keep the immersed solid dark at rest. Where only a near reflection
  // or sun contact is known, let the dark film climb with the swash and
  // drain off the face instead of tracing its silhouette in black.
  let shell = max(max(chine, contact.y), 0.27 * seam + 0.50 * min(seam, fold));
  var columnLight = mix(scatter * irradiance, bottomLight * bedLight, transmission) *
                    (1.0 - shell * vec3f(0.93, 0.82, 0.77)) + local.scatter * (0.018 * night);
  let entrained = (0.071 + 0.22 * storm) * (0.13 + 0.87 * windward) * lifting * depthFade *
                  (1.0 + 0.84 * ambient.row);
  let bubbles = roller.y + (1.0 - roller.y) * entrained * (1.0 - 0.70 * squall.shade);
  let suspended = vec3f(0.21, 0.41, 0.45) * (irradiance + foamSky);
  columnLight = mix(columnLight, suspended, bubbles);
  let body = mix(columnLight, vec3f(0.74, 0.81, 0.80) * (irradiance + foamSky), froth);
  if (below) {
    // The water-to-air leg has a critical angle; the air-to-water leg
    // above never does. Outside Snell's window only the floor returns.
    let cone2 = (nv * nv - 0.4375) / 0.5625;
    var underside = body;
    if (cone2 > 0.0 && exposed < 1.0) {
      let exitRay = refract(-v, -n, 4.0 / 3.0);
      let window = bwReflectedSky(p, exitRay, 1.333333 * sqrt(wave.w / cone2));
      underside = mix(window, body, waterFresnel(sqrt(cone2)));
    }
    underside = mix(underside, suspended, exposed);
    return bwOpen(mix(scatter * irradiance, underside, exp(-medium.extinction * range)));
  }
  // The banked side of a climbing fold presents a shallower angle.
  // Apply this before splitting the two paths, not as a white seam or
  // as a second coat of reflected light over the air-water interface.
  let facetCos = mix(mirrorCos, nv, 0.83) * (1.0 - 0.53 * fold);
  let cosine = sqrt(mix(facetCos * facetCos, 1.0, min(1.0, wave.w)));
  let fresnel = waterFresnel(cosine);
  // Require an actual specular half-vector. Azimuth alone can line up
  // while the source is high above the reflection or behind the face.
  var glint = vec3f(0.0);
  if (visible > 0.0 && facing > 0.0 && incidence > 0.0 && sun.y > 0.0 && storm < 1.0 && exposed < 1.0) {
    let h = normalize(v + sun);
    let vh = saturate(dot(v, h));
    let dist = waterGlint(h, vh, wave, alongWind, ambient.bias.x);
    if (dist > 0.0) {
      let spec = dist * waterFresnel(vh) / (4.0 * max(0.14, nv));
      let shoulder = 0.26 + 0.35 * harbour + 0.17 * night;
      let tint = mix(vec3f(1.0, 0.91, 0.76), vec3f(0.85, 0.94, 1.0), night);
      glint = sunlight * tint * (spec / (1.0 + g.sun.w * shoulder * spec)) *
              ((1.0 - storm) * smoothstep(0.0, 0.15, incidence));
    }
  }
  if (g.bolt.w > 0.0 && g.tide.w > 0.0 && facing > 0.0 && fineRay.y > 0.0 && exposed < 1.0) {
    let stroke = waterStroke(p, n, fineRay, nv, wave.w, coast) * fresnel;
    glint += vec3f(0.56, 0.77, 1.0) * (stroke / (1.0 + 2.6 * stroke));
  }
  let image = local.image * (fresnel * (2.2 + 1.4 * night) * (1.0 - 0.68 * froth));
  // Mirror radiance includes only object-to-water air. Mix incident
  // paths at the surface, then integrate the common outgoing leg once.
  // A thin sheet can lift residue off the actual worn carriageway.
  // Interference changes the share of incident radiance, not its source.
  // Optical round trip in nm, n = 1.46; turbulence disrupts the film.
  var reflectance = vec3f(fresnel);
  if (slick > 0.0) {
    let thickness = 48.0 + 218.0 * slick;
    let path = 2.0 * thickness * sqrt(1.1316 + cosine * cosine);
    let phase = path * (6.2831853 / vec3f(650.0, 530.0, 460.0));
    let film = 0.017 * slick * (1.0 - smoothstep(0.0, 0.006, turbulence));
    reflectance += (1.0 - fresnel) * film * (1.0 - cos(phase));
  }
  let weight = reflectance * (1.0 - froth) * facing;
  let incident = coast.light.rgb + mix(body, sky, skyWindow) * (1.0 - coast.light.a);
  var color = mix(body, incident, weight) + facing * (glint * (1.0 - froth) + image);
  // A surface raft intercepts the ray before Fresnel splits it. Only its
  // holes show the mirror, glint and submerged cloud, even at low angles.
  if (exposed > 0.0) {
    // A rolling crest presents curved, sky-facing bubbles even where its
    // mean facet turns away. Keep the actual shadow and fire attenuation.
    let tip = max(squall.foam, select(0.0, current.lip, solved));
    let wrap = (0.17 * fill + 0.11 * sunlight * (1.0 - saturate(incidence))) * tip;
    let pearl = mix(vec3f(0.85, 0.92, 0.91), vec3f(0.98, 0.995, 0.97), tip);
    // A raised hydraulic roller sees the horizon above the neighbouring
    // trough. Light its broad face before resolving the small lace holes;
    // the bed, spray root and mirror still meet at the published head.
    let head = select(0.0, smoothstep(0.08, 2.6, p.y - g.tide.x), solved);
    let shoulder = saturate(0.52 + 0.48 * dot(face, sun));
    let crestSky = g.horizon.rgb * (head * opening * (0.065 + 0.26 * shoulder * shoulder));
    color = mix(color, pearl * (irradiance + foamSky + wrap + crestSky), exposed);
  }
  let haze = bwAirColumn(p, transmitted, true);
  return bwOpen(color * haze.transmission + haze.inscatter);
}
`
