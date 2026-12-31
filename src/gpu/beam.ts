// The emitter and impact can be almost collinear with the eye. A world-space
// cross product ribbon collapses in that view, so rasterize a conservative
// projected hull and shade the actual finite cylinder (including both caps).
export const beamLayout: GPUVertexBufferLayout = {
  arrayStride: 48,
  stepMode: 'instance',
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x4' },
    { shaderLocation: 1, offset: 16, format: 'float32x4' },
    { shaderLocation: 2, offset: 32, format: 'uint32' },
  ],
}

export const beamShader = /* wgsl */ `
@group(1) @binding(8) var fxReceiver: texture_2d<f32>;

const FX_TRACE = 0u;
const FX_CUT = 1u;
const FX_TORCH = 2u;
const FX_ARC = 3u;
const FX_VORTEX = 4u;
const FX_SHEAR = 5u;

struct FxBeam {
  @builtin(position) clip: vec4f,
  @location(0) @interpolate(flat) start: vec4f,
  @location(1) @interpolate(flat) segment: vec4f,
  @location(2) @interpolate(flat) rim: vec3f,
  @location(3) @interpolate(flat) medium: u32,
  @location(4) @interpolate(flat) face: vec4f,
  @location(5) @interpolate(flat) vapor: vec4f,
}

// The simulation tags only a real terminus (solid 1, liquid 2). Require
// that same receiver to be visible at the recorded point; a missed ray,
// join in the torch, or a removed wall must never generate a hot cap.
fn fxStrike(contact: u32, z: f32, slope: vec2f, radius: f32) -> vec4f {
  let uv = 0.5 + 0.5 * slope / (g.fwd.w * vec2f(g.right.w, -1));
  if (any(uv < vec2f(0)) || any(uv >= vec2f(1))) { return vec4f(0); }
  let pixel = vec2i(uv * g.screen.xy);
  let depth = fxDepth(pixel);
  let agreement = 1.0 - smoothstep(0.42 * radius, 1.35 * radius, abs(depth - z));
  if (agreement <= 0.0 || depth >= g.horizon.w) { return vec4f(0); }
  let normalCode = textureLoad(fxReceiver, pixel, 0);
  if (contact == 1u && normalCode.b > 0.0) { return vec4f(bwNormal(normalCode.xy), agreement); }
  if (contact == 2u && normalCode.b == 0.0) { return vec4f(0, 1, 0, -agreement); }
  return vec4f(0);
}

// Knot identity belongs to the world-space conductor. Adjacent instances
// agree on the constriction at their joint, including on the return stroke.
fn fxArcKnot(p: vec3f) -> vec4f {
  let xyz = bitcast<vec3u>(p);
  var n = xyz.x ^ (xyz.y * 0x9e3779b9u) ^ (xyz.z * 0x85ebca6bu);
  n = (n ^ (n >> 16u)) * 0x7feb352du;
  n = (n ^ (n >> 15u)) * 0x846ca68bu;
  return unpack4x8unorm(n ^ (n >> 16u));
}

@vertex fn beamVertex(@builtin(vertex_index) corner: u32,
    @location(0) source: vec4f, @location(1) hit: vec4f, @location(2) tint: u32) -> FxBeam {
  let a = source.xyz - g.eye.xyz;
  let b = hit.xyz - g.eye.xyz;
  let z = vec2f(dot(a, g.fwd.xyz), dot(b, g.fwd.xyz));
  let nearZ = g.zenith.w;
  let radius = source.w * 0.5;
  var o: FxBeam;
  o.clip = vec4f(0, 0, -1, 1);
  if (max(z.x, z.y) <= nearZ || radius <= 0.0 || hit.w <= 0.0) { return o; }

  // Clip the line before projecting its tangent, even if the mouth is
  // behind the camera. Work in focal-length units, not stretched NDC.
  var p = a;
  var q = b;
  if (z.x < nearZ) { p = mix(a, b, (nearZ - z.x) / (z.y - z.x)); }
  if (z.y < nearZ) { q = mix(b, a, (nearZ - z.y) / (z.x - z.y)); }
  let d = max(z, vec2f(nearZ));
  let s = vec2f(dot(p, g.right.xyz), dot(p, g.up.xyz)) / d.x;
  let e = vec2f(dot(q, g.right.xyz), dot(q, g.up.xyz)) / d.y;
  let diff = e - s;
  let span = length(diff);
  let axis = select(vec2f(1, 0), diff / max(span, 1e-6), span > 1e-6);
  let side = vec2f(-axis.y, axis.x);
  let end = corner >= 2u;
  let origin = select(s, e, end);
  // Equal margins avoid pinching the near cap on foreshortened shots.
  var margin = 5.2 * radius / min(d.x, d.y);
  o.start = vec4f(p, radius);
  o.rim = rgb(tint);
  if ((tint >> 24u) == 0x80u) {
    o.medium = FX_ARC;
    // Resolve two interior steps only where the physical run spans
    // several pixels. Collapse continuously to one integrated segment.
    // Arcs use the two otherwise idle contact slots for position/radius.
    let slope = sqrt(1.0 + max(dot(s, s), dot(e, e)));
    let footprint = 2.0 * g.fwd.w / g.screen.y;
    let nearest = min(d.x, d.y);
    let run = length(q - p);
    let detail = smoothstep(3.0, 7.0, run / (footprint * max(d.x, d.y)));
    var shift = 0.0;
    o.start.w = 0.86 * radius;
    if (detail > 0.0 && nearest > nearZ) {
      let first = fxArcKnot(source.xyz);
      let last = fxArcKnot(hit.xyz);
      let spread = detail * min(min(0.128 * run, 0.31), 0.44 * (nearest - nearZ));
      // A surface current may meander sideways, never dip under its sheet.
      let reach = vec3f(spread, min(spread, 0.18 * abs(q.y - p.y)), spread);
      let left = (2.0 * first.xyz - 1.0) * reach;
      let right = (2.0 * last.xyz - 1.0) * reach;
      shift = max(length(left), length(right));
      o.face = vec4f(mix(p, q, 0.29) + left, radius * mix(0.86, 0.49 + 0.51 * first.w, detail));
      o.vapor = vec4f(mix(p, q, 0.68) + right, radius * mix(0.86, 0.49 + 0.51 * last.w, detail));
      o.start.w = radius * mix(0.86, 0.72 + 0.28 * abs(first.x - last.z), detail);
    }
    // Enclose both displaced steps and their finite filter support.
    let closest = nearest - shift;
    let pixel = footprint * closest;
    margin = slope * (shift + 2.84 * sqrt(9.0 * radius * radius + pixel * pixel)) / closest;
  } else if ((tint >> 29u) == 2u) {
    // Pressure-lock only. A folded film has compact support, without
    // the hot tracer's wide halo or its white centreline.
    o.medium = FX_SHEAR;
    let lane = f32((tint >> 26u) & 7u);
    o.face = vec4f(f32((tint >> 24u) & 3u), 0.383 * lane, sqrt(hit.w), select(0.0, 1.0, lane < 2.0));
    let lens = vec2f(g.right.w, 1) * g.fwd.w;
    margin = radius * sqrt(1.0 + dot(lens, lens)) / min(d.x, d.y);
  } else if (o.rim.b > 0.9) {
    // Cold return flow. The recorded gain moves WITH each piece of the
    // fold. Only the confined jaw, intake and release reach unit power.
    o.medium = FX_VORTEX;
    let gain = sqrt(hit.w);
    let confined = smoothstep(0.3, 1.0, hit.w);
    let turn = dot(q - p, vec3f(0.14, 0.08, -0.12)) / max(1e-5, length(q - p));
    o.face = vec4f(gain, confined, 0.19 + 0.93 * min(gain, 0.54),
                   0.5 + turn + 0.12 * confined * sin(g.eye.w * 11.0));
    // Two radii of support. Bound the projection at the most oblique
    // on-screen ray, not with the much broader hot tracer's halo.
    let lens = vec2f(g.right.w, 1) * g.fwd.w;
    margin = 2.0 * radius * sqrt(1.0 + dot(lens, lens)) / min(d.x, d.y);
  }
  let xy = origin + margin * (axis * select(-1.0, 1.0, end)
      + side * select(-1.0, 1.0, (corner & 1u) != 0u));
  o.clip = vec4f(xy / (g.fwd.w * vec2f(g.right.w, 1.0)), 0, 1);
  o.segment = vec4f(q - p, hit.w);
  if (o.medium != FX_TRACE) { return o; }
  // The beam record carries diameter and emission spectrum. Narrow
  // tracers and rocket exhaust keep their own profile.
  let warm = o.rim.r > 0.8 && o.rim.b < 0.12;
  let cutting = warm && o.rim.g < 0.06 && radius > 1.2;
  let burning = warm && o.rim.g >= 0.06 && radius > 1.85;
  if (!cutting && !burning) { return o; }
  o.medium = select(FX_TORCH, FX_CUT, cutting);
  let contact = tint >> 24u;
  let fanRadius = select(1.9, radius, cutting);
  if (contact != 0u && z.y > nearZ) {
    o.face = fxStrike(contact, z.y, e, fanRadius);
  }

  // Only the raster bounds use the clipped line. The volume retains
  // the posed aperture, both axial planes and the true distance run.
  o.start = vec4f(a, radius);
  o.segment = vec4f(b - a, hit.w);
  if (burning) {
    // At the join only the downstream, lean mix is already expanded.
    // A real stop (even temporarily occluded) is not a free flame tip.
    o.vapor = vec4f(select(0.0, 1.0, o.rim.g < 0.19), select(0.0, 1.0, contact == 0u), 0, 0);
  } else if (g.columnHeat.w > 0.0) {
    // Reject a second emitter or shorter intervening shot. The physics
    // contact belongs to a finite segment, not the reticle or its ray.
    let delta = g.columnHeat.xyz - source.xyz;
    let run = length(o.segment.xyz);
    let axis = o.segment.xyz / max(1e-5, run);
    let along = clamp(dot(delta, axis), 0.0, run);
    let miss = length(delta - axis * along);
    let dose = g.columnHeat.w * (1.0 - smoothstep(0.24, 1.0, miss / radius));
    o.vapor = vec4f(along, dose, cos(g.cyclone.w), sin(g.cyclone.w));
  }
  // Project the two bounding balls independently: a broad outlet need
  // not shade a broad strip all the way up a foreshortened pilot.
  let shaft = radius * select(1.85, 4.05, cutting);
  let reach = vec2f(shaft, select(shaft, 4.5 * fanRadius, o.face.w != 0.0));
  if (any(z <= reach + nearZ)) {
    o.clip = vec4f(fxCorner(corner), 0, 1);
  } else {
    let radii = reach * sqrt(1.0 + vec2f(dot(s, s), dot(e, e))) / (z - reach);
    let along = select(-1.0, 1.0, end);
    var extent = max(radii.x, radii.y);
    var halfWidth = extent;
    // External common tangents, or a rectangle for overlapping caps.
    let slope = (radii.y - radii.x) / max(span, 1e-6);
    if (span > 1e-6 && abs(slope) < 0.66) {
      extent = select(radii.x, radii.y, end);
      halfWidth = extent * (1.0 + along * slope) * inverseSqrt(1.0 - slope * slope);
    }
    let bound = origin + axis * (extent * along)
        + side * select(-halfWidth, halfWidth, (corner & 1u) != 0u);
    o.clip = vec4f(bound / (g.fwd.w * vec2f(g.right.w, 1.0)), 0, 1);
  }
  return o;
}

// Cubic B-spline and its centred integral. Unit area across the
// filament, partition of unity along it: two pieces meeting at a bend
// don't each paint an extra glowing end cap. Evaluate core and outer
// emission together, in their respective filter widths.
fn fxArcKernel(t: vec2f) -> vec2f {
  let edge = max(vec2f(0), 2.0 - t);
  return select(edge * edge * edge / 6.0, 2.0 / 3.0 - t * t * (1.0 - 0.5 * t), t < vec2f(1));
}

fn fxArcIntegral(t: vec2f) -> vec2f {
  let x = min(abs(t), vec2f(2));
  let edge2 = (2.0 - x) * (2.0 - x);
  return sign(t) * select(0.5 - edge2 * edge2 / 24.0,
      x * (2.0 / 3.0 - x * x * (1.0 / 3.0 - x / 8.0)), x < vec2f(1));
}

// Core and sheath integrals plus their depth moment. Clip each physical
// step to the opaque hit; a bend can cross a roof even if both ends miss.
fn fxArcStep(a: vec3f, b: vec3f, r: f32, ray: vec3f, wall: f32) -> vec3f {
  var p = a;
  var q = b;
  let z = vec2f(dot(p, g.fwd.xyz), dot(q, g.fwd.xyz));
  if (min(z.x, z.y) >= wall) { return vec3f(0); }
  if (max(z.x, z.y) > wall) {
    let cut = mix(p, q, (wall - z.x) / (z.y - z.x));
    if (z.x > wall) { p = cut; } else { q = cut; }
  }
  let v = q - p;
  let offset = p - ray * dot(ray, p);
  let delta = v - ray * dot(ray, v);
  let span = length(delta);
  let axis = delta / max(span, 1e-6);
  let along = -dot(axis, offset);
  let t = saturate(along / max(span, 1e-6));
  let centre = p + v * t;
  let depth = dot(centre, g.fwd.xyz);
  let pixel = 2.0 * depth * g.fwd.w / g.screen.y;
  let widths = sqrt(r * r * vec2f(0.81, 9.0) + pixel * pixel);
  let radial = length(offset + axis * along);
  if (radial >= 2.0 * widths.y || abs(along - 0.5 * span) > 0.5 * span + 2.0 * widths.y) { return vec3f(0); }

  // A nearly axial segment tends to a point spread weighted by its
  // *physical* length. Keep the integral's endpoints numerically distinct
  // in this limit; never give short or unresolved pieces a minimum flux.
  let extent = max(vec2f(span), 0.004 * widths);
  let mid = (along - 0.5 * span) / widths;
  let h = 0.5 * extent / widths;
  let window = max(vec2f(0), fxArcIntegral(mid + h) - fxArcIntegral(mid - h));
  let weight = fxArcKernel(radial / widths) * (r / widths) * (length(v) * window / extent);
  return vec3f(weight, depth * (weight.x + weight.y));
}

fn fxArc(i: FxBeam, ray: vec3f, wall: f32) -> vec4f {
  let p = i.start.xyz;
  let q = p + i.segment.xyz;
  var weight: vec3f;
  if (i.face.w > 0.0) {
    weight = fxArcStep(p, i.face.xyz, i.face.w, ray, wall)
           + fxArcStep(i.face.xyz, i.vapor.xyz, i.start.w, ray, wall)
           + fxArcStep(i.vapor.xyz, q, i.vapor.w, ray, wall);
  } else {
    weight = fxArcStep(p, q, i.start.w, ray, wall);
  }
  let total = weight.x + weight.y;
  if (total <= 0.0) { discard; }
  let depth = weight.z / total;
  // The hot return is broadband. As the channel cools the shorter-lived
  // side leaders lose the continuum before the blue discharge fades.
  let core = mix(vec3f(0.58, 1.14, 2.31), vec3f(2.16, 2.24, 2.44), smoothstep(0.0, 12.0, i.segment.w));
  let emission = core * weight.x + i.rim * (0.45 * weight.y);
  let meters = depth / dot(ray, g.fwd.xyz);
  let transmission = exp(-meters * g.sunlight.w) * fxTransmission(i.clip.xy, depth);
  return vec4f(emission * (i.segment.w * transmission), 0.0);
}

// The low-pressure arms entrain a translucent sheet, not the white-hot
// projectile core. Resolve its brighter seam only where the return is
// loaded. Sample in moving chord coordinates; no screen-space streaks.
fn fxVortex(i: FxBeam, offset: vec3f, t: f32, pixel: f32, span2: f32) -> vec3f {
  let r2 = dot(offset, offset);
  if (r2 >= 4.0) { discard; }
  let gain = i.face.x;
  let confined = i.face.y;
  // A foreshortened fold tends to one unresolved sample. Don't let
  // closest-point clamping jump between the head and tail in that limit.
  let u = 0.5 + (t - 0.5) * span2 / (span2 + i.start.w * i.start.w);
  let twist = dot(offset, vec3f(-0.57, 0.76, 0.39));
  let uv = i.face.zw + vec2f(0.16 * (u - 0.5) + 0.07 * offset.y, 0.21 * twist);
  let density = textureSampleLevel(maps, tileSampler, uv, 6, max(0.0, log2(112.0 * pixel))).r;
  let fold = smoothstep(0.14, 0.73, density);
  // The chord runs from the eye of the well toward the mouth. Feather
  // the back of a spent wake and pinch the leading crest into clear air.
  let tail = mix(smoothstep(0.0, 0.84, u), 1.0, smoothstep(0.11, 0.28, gain));
  let nose = 1.0 - smoothstep(0.45, 0.54, gain) * smoothstep(0.61, 1.0, u);
  let charge = mix(tail * nose, 1.0, confined);
  // Endpoints share the light at bends instead of adding two bright caps.
  let join = 0.5 + 0.5 * smoothstep(0.0, 0.38, 4.0 * u * (1.0 - u));
  let seam = 0.14 + 0.19 * fold + 0.11 * confined;
  let variance = seam * seam + 0.16 * pixel * pixel;
  let core = exp2(-r2 / variance) * seam * inverseSqrt(variance);
  let veil = exp2(-r2 * (3.6 - 2.24 * fold)) * (1.0 - 0.25 * r2);
  let white = vec3f(0.73, 1.11, 1.25) * core * (0.72 + 1.81 * fold + 0.94 * confined);
  let mist = i.rim * veil * (0.41 + 0.85 * fold + 0.63 * confined);
  return (white + mist) * (gain * charge * join);
}

// Impact waves convect along the whole fold, not from each bend. The
// slower entrained layer lags the bright crests. Cloud maps have empty
// borders: let one layer break while the other still carries the sheet.
fn fxShear(i: FxBeam, offset: vec3f, t: f32, pixel: f32, span2: f32) -> vec3f {
  let r2 = dot(offset, offset);
  if (r2 >= 1.0) { discard; }
  let u = 0.5 + (t - 0.5) * span2 / (span2 + 0.25 * i.start.w * i.start.w);
  let run = (i.face.x + u) / 3.0;
  let root = i.face.w * (1.0 - smoothstep(0.0, 0.43, run));
  let crossflow = vec2f(0.36 * offset.x + 0.93 * offset.z, -offset.y + 0.24 * offset.x);
  let flow = 0.94 * run + i.face.y;
  let lod = max(0.0, log2(180.0 * pixel));
  let bank = textureSampleLevel(maps, tileSampler, vec2f(flow - 2.73 * g.eye.w + 0.21 * crossflow.y,
      0.45 + 0.39 * crossflow.x + 0.18 * crossflow.y), 6, lod).r;
  let tear = textureSampleLevel(maps, tileSampler, vec2f(1.37 * flow - 4.94 * g.eye.w - 0.22 * bank - 0.21 * crossflow.x,
      0.54 + 0.38 * crossflow.y - 0.29 * crossflow.x + 0.17 * bank), 7, lod).r;
  let fold = 0.74 * bank + 0.93 * tear;
  let film = smoothstep(0.0, 0.56, 0.09 + fold + 0.52 * root - 0.35 * run - 0.94 * r2);
  let hot = smoothstep(0.46, 1.12, fold + 0.87 * root - 0.74 * r2 - 0.25 * run);
  let join = 0.5 + 0.5 * smoothstep(0.0, 0.64, 4.0 * u * (1.0 - u));
  let tip = 1.0 - smoothstep(0.67, 1.0, run);
  let colour = i.rim * (0.38 + 1.34 * fold) + vec3f(1.8, 1.62, 1.48) * hot;
  return colour * (i.face.z * join * tip * film * (1.0 - r2));
}

fn fxTracer(i: FxBeam, ray: vec3f, wall: f32) -> vec4f {
  let p = i.start.xyz;
  let v = i.segment.xyz;
  let z = dot(p, g.fwd.xyz);
  let dz = dot(v, g.fwd.xyz);
  if (min(z, z + dz) > wall) { discard; }

  // Shorten the visible interval *before* finding the closest ray. Otherwise
  // a foreground object can erase a long, nearly axial foreground segment.
  let side = p - ray * dot(ray, p);
  let delta = v - ray * dot(ray, v);
  var t = clamp(-dot(side, delta) / max(dot(delta, delta), 1e-8), 0.0, 1.0);
  if (z + dz * t > wall) { t = clamp((wall - z) / dz, 0.0, 1.0); }
  let depth = z + dz * t;
  let r = i.start.w;
  let pixel = 2.0 * depth * g.fwd.w / (r * g.screen.y);
  let offset = (side + delta * t) / r;
  if (i.medium == FX_VORTEX || i.medium == FX_SHEAR) {
    var light: vec3f;
    if (i.medium == FX_SHEAR) {
      light = fxShear(i, offset, t, pixel, dot(delta, delta));
    } else {
      light = fxVortex(i, offset, t, pixel, dot(delta, delta));
    }
    let trans = exp(-length(p + v * t) * g.sunlight.w) * fxTransmission(i.clip.xy, depth);
    return vec4f(light * trans, 0.0);
  }
  let radial = length(offset);
  if (radial > 4.5) { discard; }
  let along = t * length(v);
  let time = g.eye.w;
  let wave = sin(1.32 * along - 39.0 * time) * sin(0.42 * along - 17.0 * time);
  // Filter a narrow white filament separately from its incandescent
  // sheath. Broadening by a pixel conserves energy on receding shots.
  let muzzle = exp2(-along / (3.0 * r));
  let width = 0.36 + 0.021 * wave + 0.068 * muzzle;
  let variance = width * width + 0.16 * pixel * pixel;
  let d2 = radial * radial;
  let core = exp2(-d2 / variance) * width * inverseSqrt(variance);
  let sheath = exp2(-2.18 * d2);
  let halo = exp2(-0.59 * d2) * (1.0 - smoothstep(3.1, 4.5, radial));
  let pulse = 1.0 + 0.055 * wave + 0.024 * sin(76.0 * time);
  let power = sqrt(i.segment.w) * pulse * (1.0 + 0.28 * muzzle);
  let ember = mix(i.rim, vec3f(1.0, 0.19, 0.018), 0.32 * sheath);
  // Keep a white cutting filament without letting the sheath bleach the
  // opening. The contact and its persistence come from the struck surface.
  let light = core * vec3f(3.08, 2.82, 2.44)
      + ember * (1.84 * sheath + (0.2 + 0.11 * muzzle) * halo);
  let transmittance = exp(-length(p + v * t) * g.sunlight.w) * fxTransmission(i.clip.xy, depth);
  return vec4f(light * power * transmittance, 0.0);
}

// Along a sightline the squared radius is c + 2bt + at². Locate the
// minimum *inside* the visible axial interval, so a grazing wall clips the
// near skin rather than deleting an entire tube. Distances in beam radii.
struct FxPath {
  offset: vec3f, direction: vec3f, limits: vec2f,
  a: f32, b: f32, c: f32,
}

// Integrate the compact density (1 - radius² / width²)² over a clipped
// chord. Expand around its midpoint; odd terms cancel. Rationalized roots
// also cover an axial ray, for which the two end planes alone set length.
// Return equivalent path in radii and sample offset along the view ray.
fn fxColumn(path: FxPath, width: f32) -> vec2f {
  let w2 = width * width;
  let inside = w2 - path.c;
  if (inside <= 0.0) { return vec2f(0); }
  let root = sqrt(path.b * path.b + path.a * inside);
  let ends = min(path.limits, inside / max(vec2f(1e-8), root + vec2f(-path.b, path.b)));
  let mid = 0.5 * (ends.y - ends.x);
  let h = 0.5 * (ends.y + ends.x);
  let v = path.offset + mid * path.direction;
  let y = w2 - dot(v, v);
  let dy = 2.0 * h * dot(v, path.direction);
  let bend = path.a * h * h;
  let integral = y * y + (dy * dy - 2.0 * y * bend) / 3.0 + 0.2 * bend * bend;
  return vec2f(2.0 * h * max(0.0, integral) / (w2 * w2), mid);
}

// Flatten the return flow against the measured face. Gas skims onward
// at oblique incidence; a square strike throws a radial sheet. Its own
// interval must clear foreground steel even if the near beam is visible.
fn fxFan(i: FxBeam, axis: vec3f, ray: vec3f, limits: vec2f) -> vec3f {
  let torch = i.medium == FX_TORCH;
  let r = select(i.start.w, 1.9, torch);
  let end = i.start.xyz + i.segment.xyz;
  let toRay = ray * dot(end, ray) - end;
  if (dot(toRay, toRay) > 20.25 * r * r) { return vec3f(0); }
  let n = i.face.xyz;
  let incidence = saturate(-dot(axis, n));
  let skim = axis + incidence * n;
  let centre = end + r * (0.82 * n + 0.58 * skim);
  let broad = 3.68 * r;
  let squash = n * 3.4;
  let chord = fxChord(-(centre + squash * dot(n, centre)) / broad,
                      ray + squash * dot(n, ray), broad);
  let front = max(limits.x, chord.mid - chord.halfDepth);
  let back = min(limits.y, chord.mid + chord.halfDepth);
  if (back <= front) { return vec3f(0); }
  let t = 0.5 * (front + back);
  let v = (t * ray - end) / r;
  let tangent = v - dot(v, n) * n;
  let run = length(tangent);
  let dir = tangent / max(run, 0.16);
  // A persistent preferential outlet in the face, crossed by much
  // quicker folds radiating out of the stagnation zone. The air sheet
  // is hottest at its root, not around a circular pressure contour.
  let sector = dir.xy + dir.z * vec2f(0.79, -0.68);
  let bank = textureSampleLevel(maps, tileSampler, 0.5 + sector * 0.34
      + 0.035 * (tangent.xy + tangent.z) - g.wind.xz * (0.009 * g.eye.w), 6, 3.2).r;
  let flow = vec2f(0.106 * run - g.eye.w * 1.08, 0.41 + 0.21 * bank);
  let fold = textureSampleLevel(maps, tileSampler, sector * vec2f(0.23, 0.41) + flow, 7, 2.9).r;
  let wet = i.face.w < 0.0;
  let hot = exp2(-3.7 * chord.r2);
  let vent = 0.62 * bank + 0.78 * fold + 0.32 * dot(skim, dir);
  let sheet = smoothstep(0.09, 0.79, vent + 0.19 * hot);
  let thickness = (back - front) / r * (1.0 - chord.r2);
  let emit = vec3f(1.0, 0.62, 0.28) * (1.15 * hot * hot)
      + vec3f(1.0, 0.25, 0.039) * sheet * (0.64 + 0.94 * fold);
  let light = select(emit, vec3f(0.51, 0.43, 0.37) * (hot + 0.76 * sheet), wet);
  // The pilot changes diameter and brightness at its internal join.
  // The same fuel dose reaches the receiver on either side of that join.
  let feed = select(1.0, sqrt(1.85 / 0.16), torch && i.vapor.x > 0.0);
  let energy = (1.0 - exp(-thickness)) * abs(i.face.w) * (0.45 + 0.55 * incidence) * feed;
  return light * energy * exp(-t * g.sunlight.w) * fxTransmission(i.clip.xy, t * dot(ray, g.fwd.xyz));
}

// The high-speed pilot is not a second laser. A short fuel-rich cone
// pinches and expands as its pressure equalizes. The downstream pilot is
// optically thin; the moving fuel parcels carry the luminous reaction.
fn fxPilot(i: FxBeam, path: FxPath, run: f32, pixel: f32, grain: vec2f, span: f32, mu: f32) -> vec3f {
  let fuel = smoothstep(0.19, 1.45, i.segment.w);
  // For an axial view the nearest point on the axis can lie on the
  // cap. Evaluate fuel depletion inside the visible chord instead.
  let middle = 0.5 * (path.limits.y - path.limits.x);
  let d = run + mu * middle * (1.0 - smoothstep(0.0, 0.055, path.a));
  let confinement = (1.0 - i.vapor.x) * exp2(-0.29 * d);
  let pulse = cos(2.17 * d - 0.45 * sin(17.0 * g.eye.w) + grain.x);
  let compression = confinement * pulse;
  let shear = 0.64 * grain.x + 0.36 * grain.y;
  // The metered pilot ends in a fraying mixing layer, not a solid white
  // cylinder. Keep the short interior jaw passage continuous; the actual
  // moving parcels carry the heat past the visible end of the throat.
  let open = i.vapor.y * smoothstep(2.6, 6.0, span);
  let lengthScale = min(0.70 * span, 7.0);
  let fringe = smoothstep(0.0, lengthScale, span - d + min(0.0, 3.3 * shear));
  let tip = mix(1.0, fringe, open);
  let waist = (0.36 + 0.22 * confinement - 0.11 * compression + 0.34 * shear) * tip;
  let core = fxColumn(path, sqrt(waist * waist + 0.53 * pixel * pixel)).x;
  let skin = fxColumn(path, (1.03 + 0.14 * compression + 0.71 * shear) * (0.42 + 0.58 * tip)).x;
  let flame = 1.0 - exp(-vec2f(core, skin) * vec2f(1.68, 0.84));
  let blue = vec3f(0.44, 0.66, 1.0) * (confinement * (0.58 + 0.42 * pulse));
  let heat = vec3f(1.0, 0.34 + 0.23 * confinement, 0.071 + 0.16 * confinement) + blue;
  let lamp = heat * flame.x * (0.65 + 0.55 * fuel + 0.53 * compression)
      + i.rim * flame.y * (0.43 + 1.07 * max(0.0, shear));
  return lamp * tip * (0.37 + 0.63 * fuel) * (0.37 + 0.76 * confinement);
}

// An axial shot can have its brightest visible sample many metres away
// from the funnel. Intersect the local vapor sheath separately, still
// clipped by BOTH beam caps, the near plane and this pixel's opaque depth.
// Distances measured from the closest ray point in beam radii.
fn fxVapor(i: FxBeam, path: FxPath, axis: vec3f, run: f32, mu: f32,
           ray: vec3f, t: f32, shift: f32, pixel: f32) -> vec4f {
  let r = i.start.w;
  let polar = (run - i.vapor.x) / r;
  let origin = path.offset + axis * (0.32 * polar);
  let slope = path.direction + axis * (0.32 * mu);
  let chord = fxChord(origin * 0.25, slope, 4.0);
  let entry = max(-path.limits.x, chord.mid - chord.halfDepth);
  let exit = min(path.limits.y, chord.mid + chord.halfDepth);
  if (exit <= entry) { return vec4f(0); }

  let mid = 0.5 * (entry + exit);
  let p = path.offset + axis * polar + ray * mid;
  let local = fxLocal(p, i.vapor.zw);
  let uv = vec2f(0.073 * local.x + 0.045 * local.z, 0.063 * local.y - g.eye.w * 0.82);
  let folds = textureSampleLevel(maps, tileSampler, uv, 7, max(0.0, log2(77.0 * pixel))).r;
  let q = origin + mid * slope;
  let shell = max(0.0, 1.0 - 0.0625 * dot(q, q));
  let vapor = i.vapor.y * shell * shell * (exit - entry) * (0.045 + 0.41 * folds);
  let scatter = vapor / (1.0 + vapor);
  let distanceToEye = t + r * mid;
  let trans = exp(-(distanceToEye + run + r * mu * mid) * g.sunlight.w)
      * fxTransmission(i.clip.xy, distanceToEye * dot(ray, g.fwd.xyz));
  // Re-radiate part of the obscured core in the droplets. Foreground
  // beam samples never darken from vapor behind them.
  let fraction = saturate((shift / r - entry) / (exit - entry));
  return vec4f(vec3f(0.53, 0.162, 0.086) * (trans * scatter), 0.73 * scatter * fraction);
}

fn fxFilament(i: FxBeam, path: FxPath, run: f32, pixel: f32, grain: vec2f,
              ray: vec3f, axis: vec3f, mu: f32, t: f32) -> vec3f {
  let r = i.start.w;
  let muzzle = exp2(-run / (4.8 * r));
  // The aperture stays on the traced axis. Broadband emission narrows
  // in rarefactions; entrained air outside it keeps a much redder,
  // torn silhouette. Average the folds down a long near-axial chord.
  let shear = grain * (0.34 + 0.66 * smoothstep(0.0, 0.14, path.a));
  let roll = dot(shear, vec2f(0.52, 0.48));
  let compression = smoothstep(-0.22, 0.34, roll);
  // The narrow, coherent spine survives a rarefaction. Broadband light
  // builds in the compressed air; the slower skin peels off separately.
  let width = 0.28 + 0.14 * muzzle + 0.25 * compression;
  let resolved = sqrt(width * width + 0.6 * pixel * pixel);
  let core = fxColumn(path, resolved);
  let mantle = fxColumn(path, 0.97 + 0.58 * shear.x + 1.14 * shear.y);
  let hot = (1.0 - exp(-3.35 * core.x)) * width / resolved;
  let red = 1.0 - exp(-1.02 * mantle.x);
  let arc = mix(vec3f(1.46, 0.56, 0.26), vec3f(2.09, 1.91, 1.71), compression)
      * hot * (1.0 + 0.31 * muzzle);
  let rim = mix(i.rim, vec3f(1.0, 0.29, 0.061), 0.38 * red);
  let sheath = rim * red * (1.16 + 1.16 * shear.y);

  // Molecular scattering of the broadband centre plus the red-biased
  // forward lobe of moist salt. Use the same phase functions and marine
  // scale height as the sky. Incoming light travels along +axis, outgoing
  // toward the camera, hence the minus sign in the scattering cosine.
  let air = fxColumn(path, 4.05);
  let distanceToEye = t + air.y * r;
  let world = g.eye.xyz + ray * distanceToEye;
  let drift = world - g.wind.xyz * g.eye.w;
  let cells = textureSampleLevel(maps, tileSampler,
      0.023 * drift.xz + drift.y * vec2f(0.014, -0.022), 6, 3.0).g;
  let marine = exp(-max(0.0, world.y - max(g.tide.x, -2.0)) / 108.0);
  let salt = max(0.0, g.sunlight.w - BW_RAYLEIGH.y) * (0.41 + 0.59 * marine)
      * (0.33 + 2.26 * cells + 0.83 * g.climate.z);
  let phase = bwAirPhase(-mu);
  let spectrum = BW_RAYLEIGH * phase.x * vec3f(1, 0.83, 0.64)
      + mix(i.rim, vec3f(1, 0.64, 0.49), 0.22) * (salt * phase.y);
  let depth = air.x * r * spectrum;
  // Avoid a uniform luminous sleeve: the advected salt catches light
  // primarily where the mixing layer is shedding a dense fold.
  let scatter = 135.0 + 198.0 * cells + 247.0 * compression;
  let scattering = scatter * depth / (1.0 + 2100.0 * depth);
  let z = dot(ray, g.fwd.xyz);
  // An axial ray may span tens of metres on either side of a smoke
  // bank. Centre each optical sample inside its own clipped layer.
  let shift = r * select(mantle.y, core.y, hot > 0.01);
  let metres = t + run + (1.0 + mu) * vec2f(shift, air.y * r);
  let transmission = exp(-metres * g.sunlight.w);
  let skirt = scattering * fxTransmission(i.clip.xy, distanceToEye * z);
  if (hot + red <= 0.0 && i.vapor.y <= 0.0) { return skirt * transmission.y; }
  var light = (arc + sheath) * fxTransmission(i.clip.xy, (t + shift) * z) * transmission.x;
  if (i.vapor.y > 0.0) {
    let vapor = fxVapor(i, path, axis, run, mu, ray, t, shift, pixel);
    light = light * (1.0 - vapor.a) + vapor.rgb;
  }
  return light + skirt * transmission.y;
}

@fragment fn beamFragment(i: FxBeam) -> @location(0) vec4f {
  let uv = i.clip.xy / g.screen.xy;
  let ndc = (uv * 2.0 - 1.0) * vec2f(g.right.w, -1.0) * g.fwd.w;
  let ray = normalize(g.fwd.xyz + ndc.x * g.right.xyz + ndc.y * g.up.xyz);
  let wall = fxDepth(vec2i(i.clip.xy));
  if (i.medium == FX_TRACE || i.medium == FX_VORTEX || i.medium == FX_SHEAR) { return fxTracer(i, ray, wall); }
  if (i.medium == FX_ARC) { return fxArc(i, ray, wall); }
  let r = i.start.w;
  let p = i.start.xyz;
  let span = length(i.segment.xyz);
  if (span < 1e-5) { discard; }
  let axis = i.segment.xyz / span;
  let mu = clamp(dot(axis, ray), -1.0, 1.0);
  let viewZ = dot(g.fwd.xyz, ray);
  let limits = vec2f(g.zenith.w, wall) / viewZ;
  let power = sqrt(i.segment.w);
  var fan = vec3f(0);
  if (i.face.w != 0.0) { fan = fxFan(i, axis, ray, limits); }

  let origin = dot(p, axis);
  var lo = limits.x;
  var hi = limits.y;
  if (abs(mu) > 1e-6) {
    let caps = vec2f(origin, origin + span) / mu;
    lo = max(lo, min(caps.x, caps.y));
    hi = min(hi, max(caps.x, caps.y));
  } else if (origin > 0.0 || origin + span < 0.0) {
    hi = lo;
  }
  if (lo >= hi) { return vec4f(fan * power, 0); }

  let direction = ray - mu * axis;
  let a = dot(direction, direction);
  let t = clamp(dot(p - axis * origin, direction) / max(a, 1e-12), lo, hi);
  let run = clamp(mu * t - origin, 0.0, span);
  let offset = (ray * t - p - run * axis) / r;
  let path = FxPath(offset, direction, vec2f(t - lo, hi - t) / r,
                    a, dot(offset, direction), dot(offset, offset));
  let cut = i.medium == FX_CUT;
  if (path.c >= select(3.42, 16.41, cut)) { return vec4f(fan * power, 0); }

  // The fine folds convect relative to the muzzle; a fresh opening
  // cannot stretch them to the next wall. Filter in projected metres.
  let pixel = 2.0 * t * viewZ * g.fwd.w / (r * g.screen.y);
  let lod = max(0.0, log2(126.0 * pixel));
  // These are isolated cloud maps, not tiling noise. On the centreline
  // their outer rows are empty. Pass through the dense body at two
  // different material speeds so the folds separate as they travel.
  let time = g.eye.w;
  let crossflow = offset.y + dot(offset.xz, vec2f(0.72, -0.54));
  let turn = abs(fract(0.013 * run - 0.33 * time) - 0.5);
  let uvFlow = vec2f(0.031 * run - 1.13 * time, 0.38 + 0.56 * turn + 0.17 * crossflow);
  let eddy = textureSampleLevel(maps, tileSampler, uvFlow, 6, lod).r;
  // Keep the slipped layer inside the cloud even on a sustained hold:
  // wrapping through the blank border used to extinguish entire runs.
  let wake = vec2f(0.28 + 0.049 * run - 1.43 * time,
      0.34 + 0.42 * abs(fract(0.0061 * run - 0.21 * time) - 0.5));
  let slip = offset.y - dot(offset.xz, vec2f(0.59, 0.84));
  let layer = textureSampleLevel(maps, tileSampler,
      wake + vec2f(-0.13 * eddy, 0.15 * eddy - 0.31 * slip), 7, lod + 0.72).r;
  let grain = vec2f(eddy - 0.26, layer - 0.18);
  var light: vec3f;
  if (cut) {
    light = fxFilament(i, path, run, pixel, grain, ray, axis, mu, t);
  } else {
    let transmission = exp(-(t + run) * g.sunlight.w) * fxTransmission(i.clip.xy, t * viewZ);
    light = fxPilot(i, path, run / r, pixel, grain, span / r, mu) * transmission;
  }
  return vec4f((light + fan) * power, 0);
}
`
