// Input light and the entire scattering pyramid are linear HDR. Only present()

import { lampSupply } from "./finishes";
import { windPath } from './wind-path'
import { windscreen } from './windscreen'

// crosses into display space; the sky, particle and skin passes share this lens.
export const grade = /* wgsl */ `
${lampSupply}
@group(1) @binding(0) var sceneInput: texture_2d<f32>;
@group(1) @binding(1) var lensSampler: sampler;
@group(1) @binding(2) var glowTex: texture_2d<f32>;
@group(1) @binding(3) var sceneDepth: texture_depth_2d;
@group(1) @binding(4) var<uniform> exposure: f32;
@group(1) @binding(5) var receiverCode: texture_2d<f32>;
@group(1) @binding(6) var receiverPigment: texture_2d<f32>;
override hardwareTransfer: bool = false;

struct ScreenVertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

fn screenVertex(id: u32) -> ScreenVertex {
  let uv = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
  return ScreenVertex(vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), uv);
}

@vertex fn screenVS(@builtin(vertex_index) id: u32) -> ScreenVertex {
  return screenVertex(id);
}

fn luma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn peak(c: vec3f) -> f32 {
  return max(c.r, max(c.g, c.b));
}

fn tap(uv: vec2f) -> vec3f {
  return textureSampleLevel(sceneInput, lensSampler, uv, 0.0).rgb;
}

// Include peak energy as well as luminance: the narrow red rim of the beam
// scatters even when its green channel contributes almost nothing.
fn bright(uv: vec2f) -> vec3f {
  let c = max(tap(uv), vec3f(0.0)) * exposure;
  let energy = mix(luma(c), peak(c), 0.58);
  // At night scatter small lamps too, without increasing the gain of a
  // fully charged spine or changing the camera exposure.
  let threshold = 1.04 - 0.38 * g.climate.y;
  let knee = saturate(energy - (threshold - 0.5));
  let excess = max(energy - threshold, 0.5 * knee * knee);
  // Keep diffuse surfaces out of the glare field. Roll off exceptional
  // subpixel hot spots before they enter the large mips.
  return c * (excess / (max(energy, 0.001) * (1.0 + energy * 0.018)));
}

@fragment fn extractBloom(v: ScreenVertex) -> @location(0) vec4f {
  let d = vec2f(0.5, 0.5) / g.screen.xy;
  let t = vec2f(d.x, -d.y);
  let c = 0.25 * (bright(v.uv - d) + bright(v.uv + d) + bright(v.uv - t) + bright(v.uv + t));
  // Reserve bloom alpha for the visible hot core. Require both red and
  // green well above diffuse white, and cap isolated glints before reduction.
  let heat = clamp(min(c.r, 1.9 * c.g) - 2.2, 0.0, 14.0);
  return vec4f(c, heat);
}

fn corners(uv: vec2f, d: vec2f) -> vec4f {
  let t = vec2f(d.x, -d.y);
  return textureSampleLevel(sceneInput, lensSampler, uv - d, 0.0)
       + textureSampleLevel(sceneInput, lensSampler, uv + d, 0.0)
       + textureSampleLevel(sceneInput, lensSampler, uv - t, 0.0)
       + textureSampleLevel(sceneInput, lensSampler, uv + t, 0.0);
}

@fragment fn reduceBloom(v: ScreenVertex) -> @location(0) vec4f {
  let d = 1.0 / vec2f(textureDimensions(sceneInput));
  // Four bilinear taps reconstruct a separable 1:3:3:1 tent.
  return corners(v.uv, d * 0.75) * 0.25;
}

@fragment fn expandBloom(v: ScreenVertex) -> @location(0) vec4f {
  let d = 1.0 / vec2f(textureDimensions(sceneInput));
  let blur = corners(v.uv, d * 0.59) * 0.25;
  var c = blur.rgb;
  let span = d.y * g.screen.y;
  // Keep the horizontal glint local to the ordinary RGB bloom.
  if (span > 12.0 && span < 48.0) {
    let wing = vec2f(d.x * 2.2, 0.0);
    let streak = tap(v.uv - wing) + tap(v.uv + wing)
        + 0.5 * (tap(v.uv - 2.0 * wing) + tap(v.uv + 2.0 * wing));
    c = mix(c, streak / 3.0, 0.068);
  }
  let scatter = mix(0.76, 0.59, smoothstep(10.0, 44.0, span));
  // Expansion adds RGB but replaces alpha: only the broadest lobe comes
  // back up in alpha, independent of the number of pyramid levels.
  return vec4f(scatter * c, blur.a);
}

struct LensVertex {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) sunImage: vec3f,
  @location(2) paneRay: vec3f,
  @location(3) @interpolate(flat) paneEye: vec3f,
  @location(4) @interpolate(flat) paneLight: vec3f,
}

// Sample the apparent solar aperture only at the three full-screen vertices.
// Depth rejects opaque cover; resolved radiance attenuates glare behind smoke.
fn solarAperture() -> vec3f {
  let z = dot(g.sun.xyz, g.fwd.xyz);
  if (z <= 0.1 || g.sun.y <= 0.0 || g.sun.w <= 0.0 || g.climate.z > 0.0) { return vec3f(0.0); }
  let focal = 0.5 / (g.fwd.w * z);
  let uv = vec2f(0.5) + focal * vec2f(dot(g.sun.xyz, g.right.xyz) / g.right.w,
                                      -dot(g.sun.xyz, g.up.xyz));
  let center = uv * g.screen.xy;
  let stepPx = max(1.0, 0.0025 * g.screen.y * focal);
  if (any(abs(center - 0.5 * g.screen.xy) > 0.5 * g.screen.xy + vec2f(3.0 * stepPx))) {
    return vec3f(0.0);
  }
  var visibility = 0.0;
  var total = 0.0;
  for (var y = -3; y <= 3; y++) {
    for (var x = -3; x <= 3; x++) {
      let offset = vec2f(f32(x), f32(y));
      let weight = max(0.0, 1.0 - dot(offset, offset) / 12.0);
      total += weight;
      let p = center + offset * stepPx;
      if (weight > 0.0 && all(p >= vec2f(0.0)) && all(p < g.screen.xy)) {
        let px = vec2i(p);
        let sky = textureLoad(sceneDepth, px, 0) >= 1.0;
        let radiance = luma(textureLoad(sceneInput, px, 0).rgb);
        visibility += select(0.0, weight * smoothstep(0.38, 1.65, radiance), sky);
      }
    }
  }
  // A bright cloud can fill the aperture without exposing the solar disc.
  // Keep the radiance/depth test for smoke and foreground silhouettes.
  let beam = bwSunTransmission(g.eye.xyz);
  return vec3f(uv, visibility / total * beam * min(1.8, g.sun.w * 0.24));
}

@vertex fn lensVS(@builtin(vertex_index) id: u32) -> LensVertex {
  let v = screenVertex(id);
  var o: LensVertex;
  o.position = v.position;
  o.uv = v.uv;
  o.sunImage = solarAperture();
  if (g.cabEye.w != 0.0) {
    // The history resolve already centred the image. Don't jitter the glass.
    let slope = (v.uv - 0.5) * vec2f(g.right.w, -1.0) * (2.0 * g.fwd.w);
    o.paneRay = paneSpace(g.fwd.xyz + slope.x * g.right.xyz + slope.y * g.up.xyz);
    o.paneEye = paneSpace(g.cabEye.xyz) - paneBasis(vec3f(0.0, 0.095, -1.12));
    o.paneLight = paneLight();
  }
  return o;
}

fn solarScatter(v: LensVertex) -> vec3f {
  if (v.sunImage.z <= 0.0) { return vec3f(0.0); }
  let d = (v.uv - v.sunImage.xy) * vec2f(g.right.w, 1.0) * (2.0 * g.fwd.w);
  let r2 = dot(d, d);
  // Keep the aperture brilliant; shorten the lens veil over silhouettes.
  let haze = 0.016 / (1.0 + 36.0 * r2) + 0.19 / (1.0 + 180.0 * r2);
  let aureole = 1.5 / (1.0 + 1900.0 * r2);
  let streak = 0.125 / (1.0 + 85.0 * d.x * d.x + 42000.0 * d.y * d.y);
  return g.sunlight.rgb * (v.sunImage.z * (haze + aureole + streak));
}

fn axialDepth(d: f32) -> f32 {
  let nearZ = g.zenith.w;
  let farZ = g.horizon.w;
  return (nearZ * farZ) / (nearZ + (1.0 - d) * (farZ - nearZ));
}

fn depthMetres(px: vec2i) -> f32 {
  return axialDepth(textureLoad(sceneDepth, px, 0));
}

fn receiverRay(xy: vec2f) -> vec3f {
  let slope = ((xy + g.sampleGrid.xy) / g.screen.xy - 0.5) * vec2f(g.right.w, -1.0) * (2.0 * g.fwd.w);
  return g.fwd.xyz + slope.x * g.right.xyz + slope.y * g.up.xyz;
}

// The open-water MRT has no packed normal. Read the actual SW--NE facet
// instead of differentiating depth across a hull, a quay or the horizon.
fn waterFacet(xz: vec2f) -> vec3f {
  let up = vec3f(0, 1, 0);
  if (bwFlood.size.x == 0u) { return up; }
  let grid = (xz - bwFlood.origin) / bwFlood.step;
  let last = vec2i(bwFlood.size) - 1;
  if (any(grid < vec2f(0)) || any(grid > vec2f(last))) { return up; }
  let nw = min(vec2i(grid), last - 1);
  let f = grid - vec2f(nw);
  let lower = f.x + f.y > 1.0;
  let corner = bwFloodNode(select(nw, nw + 1, lower)).x;
  let ne = bwFloodNode(nw + vec2i(1, 0)).x;
  let sw = bwFloodNode(nw + vec2i(0, 1)).x;
  let tilt = select(corner - vec2f(ne, sw), vec2f(sw, ne) - corner, lower);
  return normalize(vec3f(tilt.x, bwFlood.step, tilt.y));
}

// Local, depth-resolved light volumes. The city's practicals need neither
// a per-fragment walk over all the lamps nor any slots in the fire list.
fn practicalColor(tag: u32) -> vec3f {
  let s = unpack4x8unorm(tag).bgr;
  return select(pow((s + 0.055) / 1.055, vec3f(2.4)), s / 12.92, s <= vec3f(0.04045));
}

fn quadCorner(i: u32) -> vec2f {
  return vec2f(f32(i >> 1u), f32(i & 1u)) * 2.0 - 1.0;
}

struct LampQuad {
  @builtin(position) clip: vec4f,
  @location(0) @interpolate(flat) source: vec4f,
  @location(1) @interpolate(flat) flux: vec3f,
  @location(2) @interpolate(flat) optic: vec4f,
  @location(3) @interpolate(flat) mount: vec2f,
}

@vertex fn lampVS(@builtin(vertex_index) id: u32, @location(0) source: vec4f,
                  @location(1) tag: u32, @location(2) power: f32,
                  @location(3) aperture: f32, @location(4) optic: vec4f) -> LampQuad {
  let clip = g.vp * vec4f(source.xyz, 1.0);
  // A colored indicator is a lens, not a floodlight. Restrict its
  // illuminated footprint without dimming the visible source.
  let rgb = practicalColor(tag);
  let high = max(rgb.r, max(rgb.g, rgb.b));
  let low = min(rgb.r, min(rgb.g, rgb.b));
  let signal = smoothstep(0.84, 0.98, 1.0 - low / max(0.001, high));
  let radius = source.w * (1.0 - 0.4 * signal) * (1.0 + 0.38 * optic.z);
  let focal = 1.0 / (g.fwd.w * vec2f(g.right.w, 1.0));
  let pad = radius * sqrt(1.0 + focal * focal);
  var o: LampQuad;
  o.clip = vec4f(0.0, 0.0, -1.0, 1.0);
  if (power <= 0.0 || clip.w <= -radius || any(abs(clip.xy) > clip.w + pad)) { return o; }
  let voltage = bwLampSupply(source.xz, tag);
  if (voltage == 0.0) { return o; }
  let corner = quadCorner(id);
  var ndc = corner;
  if (clip.w > radius) {
    // Bound the two tangent rays rather than projecting a near-side box.
    let span = clip.w * clip.w - radius * radius;
    let extent = radius * sqrt(clip.xy * clip.xy + focal * focal * span);
    ndc = (clip.xy * clip.w + corner * extent) / span;
  }
  o.clip = vec4f(ndc, 0.0, 1.0);
  o.source = vec4f(source.xyz, radius);
  if (optic.z + optic.w > 0.0) {
    o.optic = vec4f(normalize(optic.xy), optic.zw);
    o.mount = vec2f(aperture, receiverBed(source.xyz));
  }
  let loss = exp(-length(source.xyz - g.eye.xyz) * g.sunlight.w);
  o.flux = rgb * (power * voltage * loss);
  return o;
}

// Reject a screen-visible blocker between a lamp and a receiver. A much
// nearer foreground tower is not evidence of an occluder on this short ray.
fn lightGap(p: vec3f) -> f32 {
  let q = g.vp * vec4f(p, 1.0);
  if (q.w <= 0.0 || any(abs(q.xy) >= vec2f(q.w))) { return 0.0; }
  let uv = q.xy / q.w * vec2f(0.5, -0.5) + 0.5;
  let gap = q.w - depthMetres(vec2i(uv * g.screen.xy));
  return smoothstep(0.15, 0.61, gap) * (1.0 - smoothstep(2.0, 5.0, gap));
}

// Only the film on a solid uses proximity to the local waterline. The
// water itself is identified by raster depth and the open receiver code.
fn washedSurface(p: vec3f) -> f32 {
  if (bwFlood.size.x != 0u) {
    let grid = (p.xz - bwFlood.origin) / bwFlood.step;
    if (all(grid >= vec2f(0)) && all(grid <= vec2f(bwFlood.size) - 1.0)) {
      if (p.y >= bwFlood.high + 0.31) { return 0.0; }
      let column = bwFloodAt(p.xz);
      let height = abs(p.y - column.x);
      if (column.w <= 0.0 && (column.z <= 0.00001 || height >= 0.31)) { return 0.0; }
      let bed = receiverBed(p);
      let film = column.w * (1.0 - smoothstep(0.08, 0.18, abs(p.y - bed)));
      if (column.z <= 0.00001 || column.x <= bed + 0.00001) { return film; }
      return max(film, 1.0 - smoothstep(0.08, 0.31, height));
    }
  }
  return 1.0 - smoothstep(0.08, 0.31, abs(p.y - g.tide.x));
}

// A cut-off street reflector has two longitudinal lobes, not a cone
// aimed down the post. The shop fittings instead have a single emitting
// face under a hood. Both use the live lens area and inverse-square loss.
fn fittedLamp(i: LampQuad, p: vec3f, ray: vec3f, delta: vec3f, d2: f32, x: f32,
              code: vec4f) -> vec3f {
  let head = i.optic.z > 0.0;
  let axis = i.optic.xy;
  let crossAxis = vec2f(-axis.y, axis.x);
  let width = dot(delta.xz, crossAxis) / i.source.w;
  let reach = select(x, x + 1.32 * width * width, head);
  let elevation = p.y - i.mount.y;
  let height = i.source.y - i.mount.y;
  if (reach >= 1.0 || height <= 0.0 || elevation >= height * 1.7) { return vec3f(0); }

  let l = delta * inverseSqrt(max(0.01, d2));
  let along = dot(l.xz, axis);
  let across = dot(l.xz, crossAxis);
  let vane = smoothstep(0.08, 0.36, l.y);
  let batwing = 1.0 + 3.1 * along * along + 0.85 * across * across;
  let panel = saturate(-along + 0.38 * l.y);
  let beam = vane * select(panel, batwing, head);
  let edge = 1.0 - smoothstep(0.24, 1.0, reach);
  let area = i.mount.x;
  let core = area * select(21.0, 55.0, head);
  let intensity = area * select(36.0, 78.0, head) * edge;
  let water = code.z == 0.0;
  var n = bwNormal(code.xy);
  if (water) { n = waterFacet(p.xz); }
  let nl = saturate(dot(n, l));
  var direct = 0.0;
  if (beam * nl > 0.0) {
    var block = max(lightGap(p + delta * 0.16), lightGap(p + delta * 0.46));
    block = max(block, lightGap(p + delta * 0.76));
    // A cut below the walkway can hide the bank from the screen probes.
    if (elevation < -0.08) {
      let bank = p + delta * 0.16;
      block = max(block, smoothstep(0.0, 0.24, receiverBed(bank) - bank.y));
    }
    direct = intensity * beam * (1.0 - block) / (d2 + core);
  }
  if (water) { return i.flux * (0.0196 * direct * nl); }

  let pigment = textureLoad(receiverPigment, vec2i(i.clip.xy), 0).rgb;
  let albedo = pigment * pigment;
  let body = albedo * (1.0 - code.w);
  let film = washedSurface(p);
  var response = vec3f(0);
  if (direct > 0.0) {
    // GGX with a finite projected aperture. Paint, asphalt and glazing
    // retain their own colour and lobe even at the centre of the footprint.
    let v = -normalize(ray);
    let sum = v + l;
    let h = sum * inverseSqrt(max(0.000001, dot(sum, sum)));
    let nv = max(0.001, dot(n, v));
    let nh = saturate(dot(n, h));
    let rough = mix(code.z, 0.23, film);
    let a2 = min(1.0, rough * rough * rough * rough + area / (area + 4.0 * d2));
    let d = 1.0 - (1.0 - a2) * nh * nh;
    let smith = nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2);
    let spec = 0.5 * nl * a2 / (d * d * smith);
    let f0 = mix(vec3f(0.04), albedo, code.w);
    let tail = 1.0 - saturate(dot(v, h));
    let f = f0 + (1.0 - f0) * (tail * tail * tail * tail * tail);
    let diffuse = body * (1.0 - f) * (nl * (1.0 - 0.86 * film));
    response = direct * diffuse + f * min(1.0, direct * spec);
  }

  // The illuminated strip below the fitting is a broad diffuse source
  // for recessed glazing, soffits and the lower storey. Only the visible
  // lower hemisphere contributes; never paint a halo on the street itself.
  let down = saturate(0.5 - 0.5 * n.y);
  if (down > 0.0 && i.mount.y > g.tide.x) {
    let plane = vec3f(delta.x, -elevation, delta.z);
    let footprint = height * height;
    let distance2 = dot(plane, plane);
    let facing = saturate((dot(n, plane) + height) * inverseSqrt(distance2 + footprint));
    let view = footprint / (footprint + distance2);
    let fade = 1.0 - smoothstep(height, 1.7 * height, elevation);
    let incident = intensity / (footprint + core);
    let paving = vec3f(0.136, 0.119, 0.103);
    response += body * paving * (incident * view * down * facing * fade);
  }
  return i.flux * response;
}

@fragment fn lampFS(i: LampQuad) -> @location(0) vec4f {
  let px = vec2i(i.clip.xy);
  let depth = textureLoad(sceneDepth, px, 0);
  let z = axialDepth(depth);
  let ray = receiverRay(i.clip.xy);
  let p = g.eye.xyz + ray * z;
  let delta = i.source.xyz - p;
  let d2 = dot(delta, delta);
  let x = d2 / (i.source.w * i.source.w);
  if (depth >= 1.0 || x >= 1.0) { discard; }
  let code = textureLoad(receiverCode, px, 0);
  if (i.optic.z + i.optic.w > 0.0) {
    return vec4f(fittedLamp(i, p, ray, delta, d2, x, code), 0.0);
  }
  let water = code.z == 0.0;
  // Even a small lens lights the actual material. Depth derivatives see
  // flat triangles and jump between the blades of a perforated canopy.
  var n = bwNormal(code.xy);
  if (water) { n = waterFacet(p.xz); }
  let l = delta * inverseSqrt(max(0.01, d2));
  let radial = (1.0 - x) * (1.0 - x) / (1.0 + 5.0 * x);
  let downward = smoothstep(-0.23, 0.46, l.y);
  let diffuse = 0.14 * downward * max(0.0, dot(n, l));
  if (diffuse <= 0.0) { discard; }
  let visibility = 1.0 - max(lightGap(p + delta * 0.34), lightGap(p + delta * 0.69));
  if (visibility <= 0.0) { discard; }
  // Water receives only the incident pool here. Its image can lie well
  // outside this sphere, even when a crest has climbed above the quay.
  if (water) {
    return vec4f(i.flux * (visibility * radial * diffuse * 0.14), 0.0);
  }
  let sea = washedSurface(p);
  let pigment = textureLoad(receiverPigment, px, 0).rgb;
  // Preserve the calibrated pool on mid-grey paving (14% reflectance).
  let pool = pigment * pigment * (diffuse * (1.0 - code.w) * (1.0 - 0.86 * sea) / 0.14);
  let wet = max(sea, g.climate.z * 0.48);
  var spec = 0.0;
  if (wet > 0.0 && n.y > 0.66 && l.y > 0.0) {
    // The film on rain-wet paving and tide-washed solids stays local.
    let v = -normalize(ray);
    let axis = v.xz * inverseSqrt(max(0.0001, dot(v.xz, v.xz)));
    let h = (l.xz + v.xz) / max(0.04, l.y + v.y);
    let st = (p.xz - g.wind.xz * (0.33 * g.eye.w)) * 0.21;
    let lod = max(0.0, log2(107.0 * z * (2.0 * g.fwd.w / g.screen.y)));
    let wave = textureSampleLevel(maps, tileSampler, st, 1, lod).g;
    let fine = textureSampleLevel(maps, tileSampler, st.yx * 1.83 + 0.093 * g.eye.w, 5, lod + 0.9).g;
    let chop = clamp((wave - 0.33) * 3.6 + (fine - 0.53) * 3.2, -1.0, 1.0);
    let width = mix(0.045, 0.12, sea);
    let q = vec2f(dot(h, axis) / (2.9 * width), dot(h, vec2f(-axis.y, axis.x)) / width);
    let slopeError = q + vec2f(0.81, 0.57) * chop;
    spec = wet * (0.24 + 0.29 * abs(chop)) * exp(-dot(slopeError, slopeError));
  }
  return vec4f(i.flux * (visibility * radial * (pool + spec)), 0.0);
}

struct GlintQuad {
  @builtin(position) clip: vec4f,
  @location(0) @interpolate(flat) source: vec4f,
  @location(1) @interpolate(flat) flux: vec3f,
  @location(2) @interpolate(flat) bearing: vec3f,
  @location(3) @interpolate(flat) image: vec2f,
}

// Start, end and half-width of the finite grazing tail. The fragment
// reapplies this feather in metres, independent of the raster bounds.
const glintLimit = 140.0;
fn glintStrip(h: f32, centre: f32, aperture: f32) -> vec3f {
  let end = min(glintLimit, centre + min(72.0, 2.0 * centre + 0.72 * h));
  return vec3f(-0.58 * h, end, 0.58 * h + 0.65 * sqrt(aperture));
}

// Project the entire height-swept strip. When it cuts the near plane,
// division by w no longer bounds the image by the eight projected corners.
fn glintBounds(corner: vec2f, origin: vec2f, axis: vec2f, strip: vec3f, low: f32, high: f32) -> vec4f {
  let side = vec2f(-axis.y, axis.x) * strip.z;
  if (low == high) {
    let p = origin + axis * select(strip.x, strip.y, corner.x > 0.0) + side * corner.y;
    return g.vp * vec4f(p.x, low, p.y, 1.0);
  }
  let mid = origin + axis * (0.5 * (strip.x + strip.y));
  let c = g.vp * vec4f(mid.x, 0.5 * (low + high), mid.y, 1.0);
  let a = (g.vp[0] * axis.x + g.vp[2] * axis.y) * (0.5 * (strip.y - strip.x));
  let b = g.vp[0] * side.x + g.vp[2] * side.y;
  let y = g.vp[1] * (0.5 * (high - low));
  let span = abs(a) + abs(b) + abs(y);
  let farthest = c.w + span.w;
  if (farthest <= g.zenith.w || any(abs(c.xy) > farthest + span.xy)) {
    return vec4f(0, 0, -1, 1);
  }
  if (c.w - span.w <= g.zenith.w) {
    // Seen from above, every ray into the swept strip crosses its top
    // between the eye's XZ and the receiver's XZ. Enclose both in one
    // rectangle along the bearing. Use the full tail limit even when
    // the mirror point shifts rapidly near eye level.
    // Allow for the sub-mm bearing fallback and depth32 reconstruction
    // (relative error grows as axial distance / near).
    let pad = 0.002 + (g.eye.y - low) * (0.000001 * farthest / g.zenith.w);
    let top = high + pad - g.eye.y;
    if (top >= 0.0) { return vec4f(corner, 0, 1); }
    let range = dot(g.eye.xz - origin, axis);
    let along = select(strip.x - range, max(0.0, glintLimit - range), corner.x > 0.0);
    let xz = axis * (along + corner.x * pad) + vec2f(-axis.y, axis.x) * (corner.y * (strip.z + pad));
    // The crossing itself can precede the near plane. Clip only to the
    // view cone; glintFS still tests the actual water depth and feather.
    let q = g.vp * vec4f(xz.x, top, xz.y, 0.0);
    return vec4f(q.xy, 0.0, q.w);
  }
  var lo = vec2f(1);
  var hi = vec2f(-1);
  for (var k = 0u; k < 4u; k++) {
    let sign = quadCorner(k);
    let q = c + sign.x * a + sign.y * b;
    let bottom = (q.xy - y.xy) / (q.w - y.w);
    let top = (q.xy + y.xy) / (q.w + y.w);
    lo = min(lo, min(bottom, top));
    hi = max(hi, max(bottom, top));
  }
  return vec4f(select(lo, hi, corner > vec2f(0)), 0, 1);
}

@vertex fn glintVS(@builtin(vertex_index) id: u32, @location(0) source: vec4f,
                   @location(1) tag: u32, @location(2) power: f32,
                   @location(3) aperture: f32) -> GlintQuad {
  var o: GlintQuad;
  let live = bwFlood.size.x != 0u;
  let low = select(g.tide.x, min(g.tide.x, bwFlood.low), live);
  let high = select(g.tide.x, max(g.tide.x, bwFlood.high), live);
  o.clip = vec4f(0, 0, -1, 1);
  if (power <= 0.0 || aperture <= 0.0 || source.y <= low || g.eye.y <= low) { return o; }
  let voltage = bwLampSupply(source.xz, tag);
  if (voltage == 0.0) { return o; }
  if (live && source.y <= high) {
    let lens = bwFloodAt(source.xz);
    if (lens.z > 0.00001 && source.y <= lens.x) { return o; }
  }
  let delta = g.eye.xz - source.xz;
  let range = length(delta);
  let axis = select(vec2f(1.0, 0.0), delta / max(0.001, range), range > 0.001);
  o.bearing = vec3f(axis, range);
  o.source = vec4f(source.xyz, aperture);

  // The retained mirror still transports the virtual lens about the datum.
  let h = max(0.0, source.y - g.tide.x);
  let pathY = h + max(0.0, g.eye.y - g.tide.x);
  o.image = source.xz + delta * (h / max(0.00001, pathY));
  let path = length(vec3f(delta, pathY));
  o.flux = practicalColor(tag) * (min(power, 6.0) * voltage * exp(-path * g.sunlight.w));

  // Width is greatest at the trough. The image centre moves monotonically
  // toward the eye as level rises only when the lens is above the eye.
  let level = select(low, min(high, g.eye.y), source.y > g.eye.y);
  let height = source.y - level;
  let centre = range * height / (height + (g.eye.y - level));
  let strip = glintStrip(source.y - low, centre, aperture);
  o.clip = glintBounds(quadCorner(id), source.xz, axis, strip, low, high);
  return o;
}

fn receiverBed(p: vec3f) -> f32 {
  let grid = (p.xz - g.terrain.xy) / g.terrain.z;
  let last = vec2i(textureDimensions(groundTex)) - 1;
  if (any(grid < vec2f(0.0)) || any(grid > vec2f(last))) { return p.y; }
  let nw = min(vec2i(grid), last - 1);
  let f = grid - vec2f(nw);
  let lower = f.x + f.y > 1.0;
  let origin = textureLoad(groundTex, select(nw, nw + 1, lower), 0).r;
  let adjacent = vec2f(textureLoad(groundTex, nw + vec2i(1, 0), 0).r,
                       textureLoad(groundTex, nw + vec2i(0, 1), 0).r);
  return origin + dot(select(f, 1.0 - f.yx, lower), adjacent - origin);
}

// A screen-space gap alone misses the quay lip behind a foreground hull.
// Test the live terrain triangle too, including after a bank has collapsed.
fn glintBlock(p: vec3f) -> f32 {
  return max(lightGap(p), smoothstep(0.0, 0.34, receiverBed(p) - p.y));
}

// Interpolate four independent facets in a drifting wind frame. Symmetric
// thresholds give unit mean coverage even as unresolved bands fade out.
fn glintBand(p: vec2f, footprint: f32) -> f32 {
  let weight = 1.0 - smoothstep(0.35, 1.35, footprint);
  if (weight == 0.0) { return 1.0; }
  let cell = bitcast<vec2u>(vec2i(floor(p)));
  let x = 0x9e3779b9u;
  let y = 0x85ebca6bu;
  var bits = vec4u(cell.x * x + cell.y * y) + vec4u(0u, x, 0u, x) + vec4u(0u, 0u, y, y);
  bits = (bits ^ (bits >> vec4u(16u))) * 0x7feb352du;
  let seed = vec4f(bits >> vec4u(8u)) * (1.0 / 16777216.0);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let facet = mix(mix(seed.x, seed.y, u.x), mix(seed.z, seed.w, u.x), u.y);
  return 1.0 + weight * (1.94 * smoothstep(0.34, 0.66, facet) - 0.97);
}

@fragment fn glintFS(i: GlintQuad) -> @location(0) vec4f {
  let px = vec2i(i.clip.xy);
  let depth = textureLoad(sceneDepth, px, 0);
  if (depth >= 1.0 || textureLoad(receiverCode, px, 0).z != 0.0) { discard; }
  let z = axialDepth(depth);
  let ray = receiverRay(i.clip.xy);
  let p = g.eye.xyz + ray * z;
  let pixel = (2.0 * g.fwd.w / g.screen.y) * z;
  let delta = i.source.xyz - p;
  let axis = i.bearing.xy;
  let side = vec2f(-axis.y, axis.x);
  let along = -dot(delta.xz, axis);
  let across = -dot(delta.xz, side);
  let h = max(0.0, delta.y);
  let centre = i.bearing.z * h / max(0.00001, h + max(0.0, g.eye.y - p.y));
  let strip = glintStrip(h, centre, i.source.w);
  if (along <= strip.x || along >= strip.y || abs(across) >= strip.z) { discard; }
  let edge = vec2f(2.0 * (along - strip.x) / (strip.y - strip.x) - 1.0, across / strip.z);

  let d2 = max(0.01, dot(delta, delta));
  let l = delta * inverseSqrt(d2);
  let v = -normalize(ray);
  let n = waterFacet(p.xz);
  let nv = dot(n, v);
  if (nv <= 0.0 || dot(n, l) <= 0.0) { discard; }

  // Rotate the half-vector into the local facet's tangent plane. For
  // level water this reduces exactly to the old horizontal slope error.
  let sum = l + v;
  let nh = dot(n, sum);
  let slope = (sum.xz - n.xz * ((sum.y + nh) / (1.0 + n.y))) / max(0.01, nh);
  let error = vec2f(dot(slope, axis), dot(slope, side));
  let spread = vec2f(0.078, 0.047) + min(g.tide.y, 0.4) * vec2f(0.19, 0.086);
  let width = sqrt(spread * spread + 0.065 * (i.source.w + pixel * pixel) / d2);
  let q = error / width;
  let miss = dot(q, q);
  if (miss >= 9.0) { discard; }

  // The planar pass already transports the lens. Leave its projected
  // core alone and suppress a second hit on a wave-displaced bright pixel.
  let offset = p - vec3f(i.image.x, g.tide.x, i.image.y);
  let axial = dot(offset, v);
  let projected = max(0.0, dot(offset, offset) - axial * axial);
  let core = 0.48 * sqrt(i.source.w) + pixel;
  let wing = smoothstep(0.16, 2.25, projected / (core * core));
  let resolved = smoothstep(0.032, 0.17, peak(textureLoad(sceneInput, px, 0).rgb));
  let rim = 1.0 - smoothstep(0.78, 1.0, max(abs(edge.x), abs(edge.y)));
  let available = wing * (1.0 - resolved) * rim;
  if (available <= 0.0) { discard; }

  let block = max(glintBlock(p + 0.11 * delta),
                  max(glintBlock(p + 0.34 * delta), glintBlock(p + 0.69 * delta)));
  if (block >= 1.0) { discard; }
  let drift = g.wind.xz * g.eye.w;
  let footprint = pixel / max(0.035, nv);
  let chop = glintBand((p.xz - 0.23 * drift) * vec2f(0.28, 0.54), 0.54 * footprint);
  let fine = glintBand((p.xz - 0.14 * drift) * vec2f(0.57, 1.19), 1.19 * footprint);

  // Integrate a finite angular aperture over the normalized facet lobe.
  // The image loses solid angle with distance, not a second pool falloff.
  let cosine = sqrt(saturate(0.5 + 0.5 * dot(l, v)));
  let fresnel = 0.021 + 0.979 * pow(1.0 - cosine, 5.0);
  let cone = 12.56637 * width.x * width.y * max(0.14, nv);
  let power = i.source.w / (i.source.w + d2 * cone);
  let image = 2.8 * fresnel * power * exp(-miss) * chop * fine;
  return vec4f(i.flux * (image * available * (1.0 - block)), 0.0);
}

${windPath}

struct RainDrop {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) glow: vec3f,
}

// Wrap in world space outside a spherical fade. A pan changes which drops
// enter the frustum; it doesn't drag a sheet of streaks across the screen.
@vertex fn rainVS(@builtin(vertex_index) id: u32, @builtin(instance_index) index: u32) -> RainDrop {
  var o: RainDrop;
  o.clip = vec4f(0.0, 0.0, -1.0, 1.0);
  var bits = (index + 1u) * vec3u(0x9e3779b9u, 0x243f6a89u, 0x85ebca6bu);
  bits = (bits ^ (bits >> vec3u(16u))) * 0x7feb352du;
  let seed = vec3f(bits >> vec3u(8u)) * (1.0 / 16777216.0);
  var velocity = g.wind.xyz * (0.64 + 0.30 * seed.x) - vec3f(0.0, 10.8 + 3.7 * seed.z, 0.0);
  let offset = 112.0 * (fract(seed + (velocity * g.eye.w - g.eye.xyz) / 112.0) - 0.5);
  var range = length(offset);
  if (range > 55.0) { return o; }
  var p = g.eye.xyz + offset;
  var shutter = 1.0;
  if (g.cyclone.x > 0.0) {
    // Short overlapping generations hide wrap at high angular speeds.
    // A world-space seed sets each drop's optical lifetime and drag.
    let gust = fxSquall(p, 0.0);
    let local = smoothstep(0.0, 18.0, length(gust));
    if (local > 0.0) {
      let period = 0.37 + 0.21 * seed.y;
      let u = fract(g.eye.w / period + 17.31 * seed.x + 4.63 * seed.z);
      let halfAge = 0.5 * period * u;
      let rate = 3.9 - 2.2 * seed.z;
      let gain = 1.0 - exp(-rate * halfAge);
      let travel = gain / rate;
      let first = fxSquall(p - 1.5 * halfAge * velocity, 1.5 * halfAge);
      let drift = (halfAge - travel) * first;
      let middle = p + drift - (0.5 * halfAge) * (velocity - first * gain);
      let second = fxSquall(middle, 0.5 * halfAge);
      let added = (first * (1.0 - gain) + second) * gain;
      p += local * (drift + travel * gain * first + (halfAge - travel) * second);
      velocity += local * added;
      // Fade both the original wrap and the displaced path. A faster
      // streak spreads the same reflected energy over a longer exposure.
      let life = smoothstep(0.0, 0.15, u) * (1.0 - smoothstep(0.75, 1.0, u));
      let blur = inverseSqrt(1.0 + 0.0018 * dot(added, added));
      shutter = mix(1.0, 1.25 * life * blur * (1.0 - smoothstep(46.0, 55.0, range)), local);
      range = length(p - g.eye.xyz);
    }
  }
  let clip = g.vp * vec4f(p, 1.0);
  if (clip.w < 2.0 || range > 55.0 || any(abs(clip.xy) > vec2f(clip.w + 1.4))) { return o; }
  let motion = g.vp * vec4f(velocity, 0.0);
  let axis = (motion.xy - clip.xy * (motion.w / clip.w)) * vec2f(g.right.w, 1.0);
  let normal = vec2f(-axis.y, axis.x) * inverseSqrt(max(0.001, dot(axis, axis)));
  let corner = quadCorner(id);
  let halfWidth = max(0.002, 1.18 * clip.w / g.screen.y);
  let shift = normal * (corner.x * halfWidth) / vec2f(g.right.w, 1.0);
  // Preserve the depth component along the shutter, including when
  // inflow points almost at the eye or a drop clips a foreground rail.
  o.clip = clip + motion * (corner.y * 0.007) + vec4f(shift, 0.0, 0.0);
  o.uv = corner;
  var incident = g.horizon.rgb + g.sunlight.rgb * (0.42 * g.sun.w * bwSunTransmission(p));
  for (var j = 0u; j < u32(g.wind.w); j++) {
    let light = lightList[j];
    let d = light.pos - p;
    let x = dot(d, d) / (light.radius * light.radius);
    if (x < 1.0) {
      incident += practicalColor(light.color) * (light.power * (1.0 - x) / (1.0 + 11.0 * x));
    }
  }
  let fade = smoothstep(3.0, 9.0, range) * (1.0 - smoothstep(33.0, 55.0, range));
  o.glow = min(incident, vec3f(3.0)) * (g.climate.z * fade * shutter * (0.026 + 0.081 * seed.y));
  return o;
}

@fragment fn rainFS(i: RainDrop) -> @location(0) vec4f {
  if (i.clip.z > textureLoad(sceneDepth, vec2i(i.clip.xy), 0)) { discard; }
  let profile = max(vec2f(0.0), 1.0 - i.uv * i.uv);
  return vec4f(i.glow * (profile.x * profile.y), 0.0);
}

// Estimate the edge in bounded luminance, not unbounded HDR. Integrate a
// subpixel segment along it without letting a single hot spark bleed sideways.
fn compression(c: vec3f) -> f32 {
  return 1.0 / (1.0 + luma(c));
}

fn compressed(c: vec3f) -> vec3f {
  return c * compression(c);
}

fn resolveEdge(uv: vec2f, px: vec2i, center: vec3f) -> vec3f {
  let d = 1.0 / g.screen.xy;
  let left = tap(uv - vec2f(d.x, 0.0));
  let right = tap(uv + vec2f(d.x, 0.0));
  let top = tap(uv - vec2f(0.0, d.y));
  let bottom = tap(uv + vec2f(0.0, d.y));
  // Compressed luma is 1 - compression. The constant cancels from
  // every gradient, so only the ridge blend needs neighbour RGB.
  let w = vec4f(compression(left), compression(right), compression(top), compression(bottom));
  let wc = compression(center);
  // A subpixel balcony rail is a ridge: the two opposing gradients
  // cancel at its centre. Resolve only that local excess contrast,
  // without applying the same blur to a broad sill or an emissive core.
  let edge = vec2f(w.w - w.z, w.x - w.y);
  let magnitude = length(edge);
  let ridge = abs(wc - dot(w, vec4f(0.25))) - 0.22 * magnitude;
  let threshold = 0.022 + 0.085 * (1.0 - wc);
  var result = center * wc;
  if (ridge > 0.018) {
    let air = smoothstep(115.0, 650.0, depthMetres(px));
    let avg = (left * w.x + right * w.y + top * w.z + bottom * w.w) * 0.25;
    let thin = smoothstep(0.018, 0.107, ridge) * (1.0 - smoothstep(0.55, 0.93, 1.0 - wc));
    result = mix(result, avg, thin * (0.19 + 0.23 * air) * (1.0 - 0.36 * g.sampleGrid.z * air));
  }
  if (magnitude + ridge > threshold) {
    let nw = compression(tap(uv - d));
    let ne = compression(tap(uv + vec2f(d.x, -d.y)));
    let sw = compression(tap(uv + vec2f(-d.x, d.y)));
    let se = compression(tap(uv + d));
    let diagonal = vec2f(se - nw, sw - ne);
    let tangent = edge + 0.38 * vec2f(diagonal.x + diagonal.y, diagonal.y - diagonal.x);
    let strength = max(0.001, length(tangent));
    let dp = tangent * (0.88 / strength) * d;
    let along = 0.5 * (compressed(tap(uv - dp)) + compressed(tap(uv + dp)));
    result = mix(result, along, 0.59 * smoothstep(threshold, threshold * 3.5, strength));
  }
  return result / max(1.0 - luma(result), 0.0001);
}

// Reconstruct after temporal integration, before exposure and glass. Collapse
// each positive pair of a Catmull-Rom kernel into one bilinear sample. Omit
// the four small corner products, then renormalise for constant irradiance.
fn printSample(uv: vec2f) -> vec3f {
  let p = uv * g.screen.xy - 0.5;
  let f = fract(p);
  let base = floor(p) + 0.5;
  let lobes = -0.5 * f * (1.0 - f);
  let inner = 1.0 - lobes;
  let ratio = f * (0.5 + f * (2.0 - 1.5 * f)) / inner;
  let mid = (base + ratio) / g.screen.xy;
  let a = (base - 1.0) / g.screen.xy;
  let b = (base + 2.0) / g.screen.xy;
  let c = max(tap(mid), vec3f(0));
  let row = mix(tap(vec2f(a.x, mid.y)), tap(vec2f(b.x, mid.y)), f.x);
  let col = mix(tap(vec2f(mid.x, a.y)), tap(vec2f(mid.x, b.y)), f.y);
  let w = lobes * inner.yx / (1.0 - lobes.x * lobes.y);
  let detail = (row - c) * w.x + (col - c) * w.y;
  // A single HDR spark in a negative lobe must not print a black ring.
  // Keep one common gain for all channels to preserve the flare's tint.
  let loss = -detail / (c + 0.001);
  return max(vec3f(0), c + detail * (0.13 / max(0.13, peak(loss))));
}

fn printLight(c: vec3f) -> vec3f {
  // Preserve middle gray. Linear 0.025 / 0.18 / 0.9 land near display
  // 0.15 / 0.46 / 0.86, leaving the shoulder for sun glints and white fire.
  let x = max(c, vec3f(0.0));
  let mapped = (x * (2.78 * x + 0.76)) / (x * (2.78 * x + 1.08) + 1.0);
  // Separate channel shoulders turn hot orange iron yellow too early.
  // Project chroma towards neutral at constant display luminance instead,
  // stopping at the first gamut boundary. Let the very core go white.
  let high = peak(x);
  if (high <= 0.42) { return mapped; }
  let y = luma(mapped);
  let sourceY = luma(x);
  let chroma = x - sourceY;
  let upper = (1.0 - y) / max(0.00001, high - sourceY);
  // x is nonnegative, so scaling x to y already respects the lower bound.
  let slope = y / sourceY;
  let hue = y + chroma * min(slope, upper);
  let preserve = smoothstep(0.42, 1.65, high) * (1.0 - smoothstep(2.4, 10.0, sourceY));
  return mix(mapped, saturate(hue), 0.62 * preserve);
}

fn toSRGB(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, 12.92 * c, c <= vec3f(0.0031308));
}

${windscreen}

@fragment fn present(v: LensVertex) -> @location(0) vec4f {
  let px = vec2i(v.uv * g.screen.xy);
  var scene: vec3f;
  if (all(g.outputSize == g.screen.xy)) {
    let radiance = textureLoad(sceneInput, px, 0);
    scene = resolveEdge(v.uv, px, max(radiance.rgb, vec3f(0.0)));
  } else {
    scene = printSample(v.uv);
  }
  let bloom = textureSampleLevel(glowTex, lensSampler, v.uv, 0.0);
  if (g.cabEye.w != 0.0) {
    scene = windshield(v, depthMetres(px), scene, bloom.rgb);
  }
  var light = (scene + solarScatter(v)) * exposure + bloom.rgb * 0.058;

  if (g.screen.z > 0.0) {
    // The exposure pulse already accounts for range and intervening walls.
    // Let a fraction reach the whole negative, preserving distant shadows.
    let lift = exp2(0.28 * g.screen.z) - 1.0;
    light += lift * (light * vec3f(1.06, 0.76, 0.4) + vec3f(0.033, 0.016, 0.004));
    // Concentrate the whiteout where radiance actually escaped the blast.
    // The gold skirt subsides faster than the reflected orange street light.
    let wash = smoothstep(0.05, 1.15, g.screen.z);
    let glare = wash * bloom.a / (0.63 + 0.32 * bloom.a);
    light += glare * (vec3f(1.0, 0.56, 0.152) + 0.52 * light);
  }
  let edge = 2.0 * v.uv - vec2f(1.0);
  let radius2 = dot(edge, edge);
  light *= 1.0 - 0.022 * radius2 * radius2;
  if (g.screen.w != 0.0) {
    let wound = g.screen.w * smoothstep(0.44, 1.86, radius2);
    light = mix(light, light * vec3f(0.72, 0.29, 0.22) + vec3f(0.12, 0.002, 0.0), wound);
  }
  let display = printLight(light);
  if (hardwareTransfer) { return vec4f(display, 1.0); }
  let noise = fract(52.982 * fract(dot(v.position.xy, vec2f(0.06711, 0.005837))));
  return vec4f(toSRGB(display) + (noise - 0.5) / 255.0, 1.0);
}
`
