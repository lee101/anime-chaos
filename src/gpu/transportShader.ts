import { funnel } from './funnel'
import { OCCLUDER_STRIDE } from './occluders'

export const transportShader = /* wgsl */ `
@group(1) @binding(0) var radianceTex: texture_2d<f32>;
@group(1) @binding(1) var surfaceTex: texture_2d<f32>;
@group(1) @binding(2) var pigmentTex: texture_2d<f32>;
@group(1) @binding(3) var distanceTex: texture_depth_2d;
@group(1) @binding(4) var depthPoint: sampler;
@group(2) @binding(0) var exchangeTex: texture_2d<f32>;
@group(2) @binding(1) var guideTex: texture_2d<u32>;
@group(2) @binding(2) var priorTex: texture_2d<f32>;
@group(2) @binding(3) var motionTex: texture_2d<f32>;

@vertex fn transportVS(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
  return vec4f(uv * vec2f(2, -2) + vec2f(-1, 1), 0, 1);
}

// View space in metres, with +Y down and +Z forward. A point is the
// unnormalised sight line times axial depth, not radial distance.
fn cameraVector(w: vec3f) -> vec3f {
  return vec3f(dot(w, g.right.xyz), -dot(w, g.up.xyz), dot(w, g.fwd.xyz));
}

fn axial(d: f32) -> f32 {
  let nearZ = g.zenith.w;
  let farZ = g.horizon.w;
  return nearZ * farZ / (nearZ + (1.0 - d) * (farZ - nearZ));
}

fn depthAt(q: vec2i) -> f32 {
  return axial(textureLoad(distanceTex, q, 0));
}

fn rayDepth(uv: vec2f) -> f32 {
  return axial(textureSampleLevel(distanceTex, depthPoint, uv, 0));
}

fn inFrame(uv: vec2f) -> bool {
  return all(uv >= vec2f(0)) && all(uv < vec2f(1));
}

fn border(uv: vec2f) -> f32 {
  let d = min(uv, 1.0 - uv) * g.screen.xy;
  return min(d.x, d.y);
}

struct Receiver {
  z: f32,
  pitch: vec2f,
  uv: vec2f,
  line: vec3f,
  normal: vec3f,
  n: vec3f,
}

fn receiver(q: vec2i, z: f32, code: vec2f) -> Receiver {
  let span = vec2f(g.right.w, 1.0) * (2.0 * g.fwd.w);
  let uv = (vec2f(q) + 0.5) / g.screen.xy;
  let line = vec3f((uv - 0.5 + g.sampleGrid.xy / g.screen.xy) * span, 1);
  let normal = bwNormal(code);
  return Receiver(z, span / g.screen.xy, uv, line, normal, cameraVector(normal));
}

fn separation(r: Receiver, offset: vec2i, z: f32) -> vec3f {
  return r.line * (z - r.z) + vec3f(vec2f(offset) * r.pitch * z, 0);
}

struct Exchange {
  light: vec4f,
  mirror: f32,
}

// A nearer partition stops a return. A hole behind both endpoints is
// air: the ray can pass, but a suspended rail cannot fill the slice all
// the way down to its tangent. Keep a pixel either side of that sample.
fn passage(p: vec2i, offset: vec2i, z0: f32, z1: f32, pixel: f32) -> vec2f {
  let run = vec2f(offset);
  let span = dot(run, run);
  if (span < 9.0) { return vec2f(1); }
  let halfRun = offset / 2;
  let t = dot(vec2f(halfRun), run) / span;
  let z = z0 * z1 / mix(z1, z0, t);
  let mid = depthAt(p + halfRun);
  let tolerance = 0.021 + pixel * 0.68;
  let clear = 1.0 - smoothstep(tolerance, 2.6 * tolerance, z - mid);
  let width = sqrt(span);
  let reach = tolerance + pixel * width;
  let gap = smoothstep(0.55 * reach, 2.0 * reach, mid - max(z0, z1));
  return vec2f(clear, mix(1.0, 2.0 / width, gap));
}

// nd and edge are the sine and cosine of the arc times the length
// of the projected normal. Fit acos(x)/sqrt(1-x²) on [0,1], pinning
// the two halves together at pi/2. Error below 0.00032 radian.
fn sliceAngle(nd: f32, edge: f32, invLength: f32) -> f32 {
  let x = abs(edge) * invLength;
  let ratio = (((0.14867719 * x - 0.47153016) * x + 0.75157029) * x - 0.99897198) * x + 1.57079633;
  let angle = nd * invLength * ratio;
  return select(angle, 3.14159265 - angle, edge < 0.0);
}

// Height uncertainty per metre of depth along a normal-mapped plane.
const planeSlope = 0.028;
const jointReach = 6.0;
const jointHeight = planeSlope * jointReach;

// Equal azimuths about the sight line, not the screen centre. In each
// slice D = V cos(theta) + T sin(theta). Integrating 2(N.D) sin(theta)
// from the sample to the tangent gives (N.D) cos(theta) + (N.T) delta.
// In particular a floor at grazing incidence need not see equal portions
// of sky in front of and behind the viewer.
fn exchange(p: vec2i, r: Receiver, rough: f32) -> Exchange {
  let pixel = r.z * r.pitch.y;
  // Stagger the runs between slices, not frames. Keep a near tap on
  // shoes and sill edges, even when the long run spans several metres.
  let radii = clamp(vec3f(0.068, 0.43, 2.68) / pixel,
                    vec3f(1.25, 3.35, 8.4), vec3f(2.65, 13, 68));
  let bias = 0.002 + 0.000000052 * r.z * r.z / g.zenith.w;
  let view = -normalize(r.line);
  let nv = saturate(dot(r.n, view));
  let mirrorCos = 2.0 * nv * nv - 1.0;
  let cone = 0.078 + 1.26 * rough * rough;
  let up = cameraVector(vec3f(0, 1, 0));
  let viewY = dot(view, up);
  var axis = vec2f(0.98078528, 0.19509032);
  var incoming = vec3f(0);
  var covered = 0.0;
  var elevation = 0.0;
  var mirror = 0.0;
  for (var sector = 0; sector < 8; sector++) {
    let vz = dot(view.xy, axis);
    let tangent = vec3f(axis - view.xy * (vz / (1.0 - view.z)), vz);
    let stepUV = tangent.xy - r.line.xy * tangent.z;
    let side = dot(r.n, tangent);
    let h2 = nv * nv + side * side;
    let invLength = inverseSqrt(max(1e-20, h2));
    let end = vec2f(nv * side, h2 + side * side) * invLength;
    let vertical = vec2f(viewY, dot(tangent, up));
    let stagger = vec4f(0.82, 1.15, 0.96, 1.32)[sector & 3];
    var horizon = 0.0;
    var moment = 0.0;
    var obstruction = 0.0;
    var foreground = false;
    for (var ring = 0; ring < 3 && !foreground; ring++) {
      let radius = radii[ring] * stagger;
      let offset = vec2i(round(stepUV * radius));
      let q = p + offset;
      if (any(q < vec2i(0)) || any(q >= vec2i(g.screen.xy))) { break; }
      let z = depthAt(q);
      let dz = z - r.z;
      let thickness = 0.032 + 4.1 * pixel * radius;
      // The first foreground step always ends this run. At street
      // level it can be the pavement meeting the column, not a cutout.
      foreground = dz < -thickness;
      if (foreground && dz <= -jointReach) { break; }
      if (dz > thickness) { continue; }
      let delta = separation(r, offset, z);
      let d2 = dot(delta, delta);
      let lift = dot(r.n, delta) - bias;
      if (lift <= 0.0 || lift * lift <= 0.045 * 0.045 * d2 || d2 > 121.0) { continue; }
      let invD = inverseSqrt(d2);
      let incidence = lift * invD;
      let cosine = clamp(dot(view, delta) * invD, -1.0, 1.0);
      let sine = sqrt(max(0.0, 1.0 - cosine * cosine));
      // Use the snapped position for the bias, but integrate on the
      // slice. Otherwise rounding a one-pixel tap can flip the arc.
      let nd = nv * cosine + side * sine;
      if (nd <= 0.0) { continue; }
      let edge = nv * sine - side * cosine;
      let arc = nd * cosine + side * sliceAngle(nd, edge, invLength);
      let reach = (1.0 - smoothstep(49.0, 121.0, d2)) / (1.0 + 0.064 * d2);
      let strength = reach * smoothstep(0.045, 0.18, incidence);
      var layer = 1.0 - smoothstep(0.54, 1.0, abs(dz) / thickness);
      let grazing = dz < -0.54 * thickness;
      if (arc * strength * select(layer, 1.0, grazing) <= horizon) { continue; }
      let donor = textureLoad(surfaceTex, q, 0);
      if (donor.z == 0.0) { continue; }
      let plane = -dot(cameraVector(bwNormal(donor.xy)), delta);
      let facing = plane * invD;
      if (grazing) {
        // A grazing plane advances metres in one pixel. Admit only
        // the local joint: 16.8 cm normal to the donor, charging the
        // same 2.8% slope uncertainty as reconstruction along depth.
        let error2 = plane * plane + planeSlope * planeSlope * dz * dz;
        layer = max(layer, 1.0 - smoothstep(0.025 * 0.025, jointHeight * jointHeight, error2));
      }
      // A camera-facing plate across a depth step is evidence of an
      // edge, not a solid wall all the way back to the receiver.
      let back = smoothstep(0.04, 0.65, -facing) * smoothstep(0.015, 0.14 + pixel, abs(dz));
      let support = layer * strength * (1.0 - 0.87 * back);
      if (arc * support <= horizon) { continue; }
      let path = passage(p, offset, r.z, z, pixel);
      let share = (arc * support - horizon) * path.y;
      horizon += share;

      // First vertical moment of this same visible interval. Integrate
      // 3(N.D) D.y sin(theta) to the tangent; over an open hemisphere
      // its mean is N.y. A lintel cuts the bright vault, a sill cuts
      // the dim pavement. Do not apply that gradient to measured colour.
      let begin = vec2f(side * sine - nd * cosine * cosine, edge * sine * sine - 2.0 * side * cosine);
      let sky = dot(vertical, end - begin);
      moment = mix(moment, sky * support, path.y);
      let cut = smoothstep(mirrorCos - cone, mirrorCos + cone, cosine);
      obstruction = max(obstruction, support * cut * path.y);
      if (path.x <= 0.0 || facing <= 0.0) { continue; }
      // Projected area is already in the interval. Keep the colour of
      // oblique diffuse returns, but not a glint seen only by the eye.
      let weight = share * path.x * smoothstep(0.0, 0.21, facing) * (1.0 - 0.90 * donor.w);
      let light = textureLoad(radianceTex, q, 0).rgb;
      let peak = max(light.r, max(light.g, light.b));
      let polish = 1.0 - donor.z;
      incoming += light * (weight / (1.0 + (0.36 + polish * polish) * max(0.0, peak - 0.85)));
    }
    covered += horizon;
    elevation += moment;
    // The projected mirror direction lies along the positive tangent
    // component of N. Integrate a cos^4 azimuth window over eight slices.
    let w = max(0.0, side);
    mirror += obstruction * (w * w * w * w);
    axis = 0.70710678 * vec2f(axis.x - axis.y, axis.x + axis.y);
  }
  let tangent2 = 1.0 - nv * nv;
  let directional = mirror / max(0.012, 1.5 * tangent2 * tangent2);
  let gradient = 0.46 - 0.20 * g.climate.y;
  let loss = (covered + gradient * elevation) / (8.0 * (1.0 + gradient * r.normal.y));
  let light = vec4f(incoming / max(8.0, covered), saturate(loss));
  return Exchange(light, mix(directional, light.a, smoothstep(0.25, 0.78, rough)));
}

// Projection of a unit direction divided by axial depth gives its UV
// velocity. Use the depth at the probed point (also for camera-facing rays).
fn projected(r: Receiver, dir: vec3f) -> vec2f {
  return (dir.xy - r.line.xy * dir.z) / (r.pitch * g.screen.xy);
}

fn contact(p: vec2i, r: Receiver) -> f32 {
  let sun = cameraVector(g.sun.xyz);
  if (dot(r.n, sun) <= 0.0 || r.z >= 296.0) { return 0.0; }
  let slope = projected(r, sun);
  let pixel = r.z * r.pitch.y;
  // Begin one projected pixel away even on a foreshortened ray. The
  // disc broadens the penumbra with separation, not with camera range.
  let rate = length(slope * g.screen.xy) / r.z;
  let start = max(0.018, 0.88 / max(rate, 0.001));
  if (start >= 3.48) { return 0.0; }
  let bias = 0.005 + 0.13 * pixel;
  let cone = BW_SOLAR_CONE + 0.032 * g.climate.z;
  var cover = 0.0;
  for (var i = 0; i < 7; i++) {
    // Concentrate crossings near the caster before the cascade takes
    // over. Leave at least a pixel between tests on a distant surface.
    let t = f32(i);
    let travel = start + t * (start + 0.011 * t * t);
    if (travel >= 3.48) { break; }
    let z = r.z + sun.z * travel;
    if (z < g.zenith.w) { break; }
    let uv = r.uv + slope * (travel / z);
    if (!inFrame(uv)) { break; }
    let blocker = rayDepth(uv);
    let gap = z - blocker;
    let depthSpan = min(1.1, 0.085 + pixel + 2.1 * travel);
    // Never resume inside a disconnected silhouette as the shell widens.
    if (gap >= depthSpan) { break; }
    if (gap <= bias) { continue; }
    // Reject the receiver plane at the actual, snapped depth sample.
    let q = vec2i(uv * g.screen.xy);
    let height = dot(r.n, separation(r, q - p, blocker));
    let width = 0.012 + 0.34 * pixel + cone * travel;
    let shell = smoothstep(bias, bias + width, min(height, gap))
              * (1.0 - smoothstep(0.36 * depthSpan, depthSpan, gap));
    let hit = shell * (1.0 - smoothstep(0.72, 3.48, travel)) * smoothstep(0.0, 2.0, border(uv));
    cover = max(cover, hit);
    if (cover == 1.0) { break; }
  }
  return cover * (1.0 - smoothstep(116.0, 296.0, r.z));
}

struct FieldSample {
  @location(0) light: vec4f,
  @location(1) guide: vec2u,
}

// Project a posed body onto the receiver hemisphere. Unlike a camera
// depth tap, a heel just outside the image or behind the toe can still
// obscure the sky. A sphere subtends pi*r²/d² in normal projection.
// Keep the largest projected disc intact; only the other, overlapping
// joints compete for the remaining opening. Test the reflected ray against
// the same angular radii instead of dimming every glint below a torso.
fn bodyCover(p: vec3f, n: vec3f, ray: vec3f, sharpness: f32, first: i32) -> vec2f {
  let bound = g.bodies[first];
  let delta = bound.xyz - p;
  if (dot(delta, delta) >= bound.w) { return vec2f(0); }
  var covered = 0.0;
  var largest = 0.0;
  var mirror = 0.0;
  for (var i = 1; i < ${OCCLUDER_STRIDE}; i++) {
    let site = g.bodies[first + i];
    let v = site.xyz - p;
    let d2 = max(site.w, dot(v, v));
    if (d2 >= 16.0 * site.w) { continue; }
    let invD = inverseSqrt(d2);
    // Fade the solid angle, not the joint radius. Keep the full
    // projected footprint out to 2.5 radii, with zero slope at 4.
    let area = min(1.0, site.w * invD * invD);
    let fade = smoothstep(0.0625, 0.16, area);
    let height = dot(n, v);
    let mu = height * invD;
    var segment = 0.0;
    if (height * height < site.w) {
      // Only a disc cut by the tangent needs the partial segment.
      // Close to the exact hemisphere overlap (1 + mu) / 2 at contact.
      let cap = max(0.0, sqrt(area) - abs(mu));
      let width = cap + 1.3 * sqrt(area * (1.0 - area)) + 1.69 * (1.0 - area) * abs(mu);
      segment = 0.5 * cap * cap / max(width, 1e-6);
    }
    let projection = fade * area * (max(0.0, mu) + segment);
    covered += projection;
    largest = max(largest, projection);
    let along = dot(ray, v) * invD;
    let band = saturate(0.5 + (along * max(0.0, along) + area - 1.0) * sharpness);
    mirror = max(mirror, fade * band * saturate(6.0 * area) * saturate(1.0 + mu));
  }
  let opening = (1.0 - largest) / (1.0 + 1.18 * (covered - largest));
  return vec2f(1.0 - opening, mirror);
}

@fragment fn gatherFS(@builtin(position) pos: vec4f) -> FieldSample {
  // An exact full-resolution pixel, including the last odd row or column.
  let p = vec2i(pos.xy) * 2;
  let mat = textureLoad(surfaceTex, p, 0);
  if (mat.z == 0.0) { return FieldSample(vec4f(0), vec2u(0)); }
  let z = depthAt(p);
  if (z >= 440.0) { return FieldSample(vec4f(0), vec2u(0)); }
  let r = receiver(p, z, mat.xy);
  var key = 0.0;
  if (textureLoad(pigmentTex, p, 0).a > 0.0) { key = contact(p, r); }
  let field = exchange(p, r, mat.z);
  let line = g.fwd.xyz + g.right.xyz * r.line.x - g.up.xyz * r.line.y;
  let point = g.eye.xyz + r.z * line;
  let ray = reflect(normalize(line), r.normal);
  let sharpness = 1.0 / (0.22 + 2.8 * mat.z * mat.z);
  let a = bodyCover(point, r.normal, ray, sharpness, 0);
  let b = bodyCover(point, r.normal, ray, sharpness, ${OCCLUDER_STRIDE});
  let cover = (a + b - a*b) * vec2f(0.91, 0.8);
  // The screen and the hull can see the same ankle. Preserve the stronger
  // measurement, attributing only part of the other to unseen directions.
  let dominant = max(field.light.a, cover.x);
  let ambient = dominant + 0.5 * min(field.light.a, cover.x) * (1.0 - dominant);
  let mirror = mix(cover.y, cover.x, smoothstep(0.25, 0.78, mat.z));
  // Retain the original oct8 normal and full axial depth in eight bytes.
  let code = pack4x8unorm(vec4f(mat.xy, key, max(field.mirror, mirror)));
  return FieldSample(vec4f(field.light.rgb, ambient), vec2u(code, bitcast<u32>(z)));
}

struct LocalField {
  light: vec4f,
  key: f32,
  mirror: f32,
}

fn reconstruct(p: vec2i, r: Receiver) -> LocalField {
  let tile = p / 2;
  let last = vec2i(textureDimensions(guideTex)) - 1;
  let parity = min(p - tile * 2, last - tile);
  let pixel = r.z * r.pitch.y;
  // At road level a single pixel steps many pixels' worth of depth on
  // the same plane. Bound the footprint by its projected slope and metres;
  // reject a parallel ledge by its normal distance, not its axial depth.
  let axialPlane = dot(r.n, r.line);
  let stepPlane = r.n.xy * r.pitch;
  let slope = max(1.0, clamp(abs(axialPlane), 0.045, 0.56) / pixel);
  var sum = 0.0;
  var light = vec4f(0);
  var block = vec2f(0);
  for (var y = 0; y <= parity.y; y++) {
    for (var x = 0; x <= parity.x; x++) {
      let q = tile + vec2i(x, y);
      let guide = textureLoad(guideTex, q, 0);
      let code = unpack4x8unorm(guide.x);
      let depth = bitcast<f32>(guide.y);
      let dz = depth - r.z;
      let plane = abs(axialPlane * dz + dot(stepPlane, vec2f(q * 2 - p)) * depth);
      let error = 0.003 + 0.41 * pixel + planeSlope * abs(dz);
      let similar = dot(r.normal, bwNormal(code.xy));
      let w = smoothstep(0.73, 0.97, similar) * (1.0 - smoothstep(error, 2.35 * error, plane))
            * (1.0 - smoothstep(1.8, 4.2, abs(dz) * slope));
      light += textureLoad(exchangeTex, q, 0) * w;
      block += code.zw * w;
      sum += w;
    }
  }
  let scale = (1.0 - smoothstep(222.0, 440.0, r.z)) / max(0.65, sum);
  return LocalField(light * scale, block.x * scale, block.y * scale);
}

// The plane of incidence projects along the march. A slope change across
// that plane turns the reflected ray by only N.V times as much. At road
// level this leaves two narrow lens returns, not a single wide smear.
fn hitLight(q: vec2i, z: f32, pitch: vec2f, axis: vec2f, radius: f32, nv: f32,
            normal: vec3f, line: vec3f) -> vec4f {
  var light = textureLoad(radianceTex, q, 0).rgb;
  if (radius < 0.65) { return vec4f(light, 1); }
  let pixel = z * pitch.y;
  var sum = 1.0;
  var total = 1.0;
  var direction = axis;
  var size = radius;
  for (var i = 0; i < 2; i++) {
    if (size < 0.65) { break; }
    let weight = 0.63 * smoothstep(0.65, 1.65, size);
    total += 2.0 * weight;
    let arm = vec2i(round(direction * size));
    for (var side = -1; side <= 1; side += 2) {
      let offset = side * arm;
      let tap = q + offset;
      if (any(tap < vec2i(0)) || any(tap >= vec2i(g.screen.xy))) { continue; }
      let depth = depthAt(tap);
      if (abs(depth - z) > 3.0 * pixel * (1.0 + size)) { continue; }
      // Compare against the tilted donor, not just a slab of constant
      // depth. A passing arm and a pane behind it are separate images.
      let step = line * (depth - z) + vec3f(vec2f(offset) * pitch * depth, 0);
      let error = 0.004 + pixel * (0.64 + 0.14 * size);
      let w = weight * (1.0 - smoothstep(error, 2.4 * error, abs(dot(normal, step))));
      if (w > 0.0 && textureLoad(surfaceTex, tap, 0).z > 0.0) {
        light += textureLoad(radianceTex, tap, 0).rgb * w;
        sum += w;
      }
    }
    direction = vec2f(-axis.y, axis.x);
    size = radius * nv;
  }
  // A thin donor replaces only the covered part of the environment.
  return vec4f(light / sum, sum / total);
}

// Native-resolution rays for coated and polished receivers only. March
// travel / axial depth: both screen position and device depth are affine
// in this coordinate. Clip once, including the last partial step; skipping
// it drops entire bands of distant street and window reflections.
fn glossy(p: vec2i, r: Receiver, dir: vec3f, rough: f32, nv: f32, horizon: f32) -> vec4f {
  let slope = projected(r, dir);
  let velocity = slope * g.screen.xy;
  let rate = length(velocity);
  let nearZ = g.zenith.w;
  let farZ = g.horizon.w;
  let range = mix(86.0, 12.0, smoothstep(0.22, 0.49, rough));
  let reach = min(range, min((r.z - nearZ) / max(0.00001, -dir.z),
                             (farZ - r.z) / max(0.00001, dir.z)));
  let edge = select(r.uv, 1.0 - r.uv, slope > vec2f(0)) * g.screen.xy;
  let clip = (edge - 0.25) / max(abs(velocity), vec2f(0.00001));
  let limit = min(min(clip.x, clip.y), reach / max(nearZ, r.z + dir.z * reach));
  if (limit * rate < 1.08) { return vec4f(0); }
  let invZ = 1.0 / r.z;
  let depthScale = nearZ * farZ / (farZ - nearZ) * invZ;
  let start = farZ / (farZ - nearZ) - depthScale;
  let deltaZ = depthScale * dir.z;
  let bias = 0.009 + 0.18 * r.z * r.pitch.y;
  let threshold = bias * depthScale * invZ;
  var lo = 0.0;
  var hi = max(0.068 * invZ, 1.08 / rate);
  var front = 0.0;
  var back = 0.0;
  for (var i = 0; i < 11; i++) {
    hi = min(hi, limit);
    let d = textureSampleLevel(distanceTex, depthPoint, r.uv + slope * hi, 0);
    let gap = start + deltaZ * hi - d;
    if (gap > threshold) {
      back = gap;
      break;
    }
    if (hi == limit) { return vec4f(0); }
    front = max(0.0, -gap);
    lo = hi;
    hi = hi * 1.59 + 0.155 * invZ;
  }
  if (back == 0.0) { return vec4f(0); }
  for (var i = 0; i < 2; i++) {
    if ((hi - lo) * rate < select(0.6, 12.0, i == 1)) { break; }
    let t = 0.5 * (lo + hi);
    let d = textureSampleLevel(distanceTex, depthPoint, r.uv + slope * t, 0);
    let gap = start + deltaZ * t - d;
    if (gap > 0.0) {
      hi = t;
      back = gap;
    } else {
      lo = t;
      front = -gap;
    }
  }
  // Solve the two depth lines rather than using the back of the bracket.
  // At grazing angles even half a pixel can advance metres past a wall.
  // This predicts a coordinate, NEVER a donor depth across a silhouette.
  var t = select(hi, mix(lo, hi, front / (front + back)), front > 0.0);
  var uv = r.uv + slope * t;
  var q = vec2i(uv * g.screen.xy);
  var depth = textureLoad(distanceTex, q, 0);
  let residual = start + deltaZ * t - depth;
  // A projecting lamp or a recessed light can occupy only the middle
  // of the bracket. Correct once on its measured depth. No extra tap on
  // a continuous face or when the correction stays in the same pixel.
  let tolerance = 0.4 * r.pitch.y * (farZ / (farZ - nearZ) - depth);
  if (front > 0.0 && abs(residual) > tolerance) {
    let end = select(hi, lo, residual > 0.0);
    let margin = select(back, front, residual > 0.0);
    t = mix(t, end, abs(residual) / (abs(residual) + margin));
    uv = r.uv + slope * t;
    let next = vec2i(uv * g.screen.xy);
    if (any(next != q)) {
      q = next;
      depth = textureLoad(distanceTex, q, 0);
    }
  }
  let z = r.z / (1.0 - dir.z * t);
  let hitZ = axial(depth);
  let pixel = hitZ * r.pitch.y;
  let thickness = 0.015 + 1.45 * pixel + 0.00000012 * hitZ * hitZ / nearZ;
  let gap = abs(z - hitZ);
  if (gap >= 2.5 * thickness || all(p == q)) { return vec4f(0); }
  let mat = textureLoad(surfaceTex, q, 0);
  if (mat.z == 0.0) { return vec4f(0); }
  let delta = separation(r, q - p, hitZ);
  let hitN = cameraVector(bwNormal(mat.xy));
  let face = -dot(hitN, dir);
  let travel = t * z;
  let height = dot(r.n, delta);
  let line = r.line + vec3f(vec2f(q - p) * r.pitch, 0);
  if (face <= 0.03 || travel <= 0.055 || height <= bias || dot(hitN, line) >= 0.0) {
    return vec4f(0);
  }
  // The permitted miss is independent of step length: a coarse bracket
  // through empty air must not turn the edge of a box into a solid wall.
  let miss = abs(dot(hitN, dir * travel - delta));
  let plane = 1.0 - smoothstep(0.4, 1.0, miss / thickness);
  let shell = 1.0 - smoothstep(0.7, 2.5, gap / thickness);
  let support = smoothstep(0.03, 0.32, face) * smoothstep(bias, bias + pixel, height);
  let rim = smoothstep(0.0, max(3.0, g.screen.y * 0.025), border(uv));
  // A nearby contact can itself be the donor. A farther image sees only
  // the opening left by that contact, including posed feet outside frame.
  let aperture = 1.0 - horizon * smoothstep(1.8, 10.0, travel);
  let confidence = plane * shell * support * rim * aperture * (1.0 - smoothstep(0.54 * range, range, travel));
  if (confidence <= 0.0) { return vec4f(0); }
  let radius = min(6.0, 0.49 * rough * rough * travel / pixel);
  let footprint = hitLight(q, hitZ, r.pitch, velocity / rate, radius, nv, hitN, line);
  return vec4f(footprint.rgb, confidence * footprint.a);
}

struct Reconstruction {
  @location(0) scene: vec4f,
  @location(1) history: vec4f,
}

// A subpixel displacement is visible across a step, not in a smooth
// patch. Measure colour before transport so a contact shadow alone can't
// trigger the filter. Don't spread a hot specular or emissive core.
fn crossing(a: vec3f, b: vec3f) -> f32 {
  let y = vec3f(0.2126, 0.7152, 0.0722);
  let peak = dot(max(a, b), y);
  let scale = peak + 0.012;
  return smoothstep(0.18 * scale, 0.60 * scale, dot(abs(a - b), y))
       * (1.0 - smoothstep(1.5, 4.0, peak));
}

// Two strata can straddle a stationary silhouette. The old sample is
// NOT a radiance donor, but can locate the edge inside the pixel if its
// surface is still present on the other side of this phase's triangle.
// Project both depths: even a slow pan across a distant tower can send
// the near side of a passing truck several pixels through the frame.
fn bracketEdge(uv: vec2f, line: vec3f, q: vec2i, arm: vec3f, old: vec4f, travel: f32) -> f32 {
  let prior = g.priorVP * vec4f(g.eye.xyz + line * depthAt(q), 1.0);
  let error = 0.032 + old.a * (0.0006 + 1.6 * g.fwd.w / g.screen.y);
  if (abs(prior.w - old.a) >= error) { return 0.0; }
  let shift = (prior.xy / prior.w * vec2f(0.5, -0.5) + 0.5 - uv) * g.screen.xy;
  let drift = max(travel, length(shift));
  let residual = old.rgb - arm;
  let mismatch = dot(residual, residual) / (0.0001 + dot(arm, arm) + dot(old.rgb, old.rgb));
  return (1.0 - smoothstep(0.08, 0.48, drift)) * (1.0 - smoothstep(0.025, 0.19, mismatch));
}

fn integrateSurface(p: vec2i, z: f32, shaded: vec3f, raw: vec3f, rough: f32) -> Reconstruction {
  // Signed axial depth separates actor and scenery donors even when a
  // planted foot and the road are within the same depth tolerance.
  let open = rough == 0.0;
  // A flash changes illumination, not coverage. Invalidate even on a
  // cut, so the first dark frame can't sample the stroke.
  let flash = g.bolt.w > 0.0 || g.screen.z > 0.025 || (g.climate.z > 0.0 && g.sun.w > 0.51);
  var motion = vec4f(0);
  if (!open && !flash) { motion = textureLoad(motionTex, p, 0); }
  let skin = motion.w > 0.5;
  let cacheZ = select(z, -z, skin);
  var fresh = Reconstruction(vec4f(shaded, 1), select(vec4f(shaded, cacheZ), vec4f(0), open || flash));
  if (g.sampleGrid.z == 0.0) { return fresh; }

  // The optical centre lies inside the triangle of this raster sample
  // and its two neighbours *against* the phase. Reconstruct that point
  // on steps, including the uncovered side of a rail against open water.
  // Both taps double as half of the history constraint below.
  let last = vec2i(g.screen.xy) - 1;
  let step = vec2i(sign(g.sampleGrid.xy));
  let dx = vec2i(step.x, 0);
  let dy = vec2i(0, step.y);
  let px = clamp(p - dx, vec2i(0), last);
  let py = clamp(p - dy, vec2i(0), last);
  var phase = abs(g.sampleGrid.xy);
  if (open) {
    let solid = vec2f(textureLoad(surfaceTex, px, 0).z, textureLoad(surfaceTex, py, 0).z) > vec2f(0);
    if (!any(solid)) { return fresh; }
    phase = select(vec2f(0), phase, solid);
  }
  let a = textureLoad(radianceTex, px, 0).rgb;
  let c = textureLoad(radianceTex, py, 0).rgb;
  let edge = vec2f(crossing(raw, a), crossing(raw, c));
  let coverage = phase * edge;
  let centered = shaded + (a - shaded) * coverage.x + (c - shaded) * coverage.y;
  fresh.scene = vec4f(centered, 1);
  if (open || flash || z < 8.0) { return fresh; }

  // Reproject the centre, not the subpixel sample, onto the last optical
  // grid. Reconstruct four donors independently: an average of depths across
  // a balcony edge can describe a point suspended midway between buildings.
  let uv = (vec2f(p) + 0.5) / g.screen.xy;
  let offset = (uv - 0.5) * vec2f(g.right.w, -1.0) * (2.0 * g.fwd.w);
  let line = g.fwd.xyz + offset.x * g.right.xyz + offset.y * g.up.xyz;
  // Motion contains no optical jitter or camera travel. Both this line
  // and priorVP refer to pixel centres, including on a paused film frame.
  let prior = g.priorVP * vec4f(g.eye.xyz + line * z + select(vec3f(0), motion.xyz, skin), 1.0);
  if (prior.w <= 0.0) { return fresh; }
  let samplePos = (prior.xy / prior.w * vec2f(0.5, -0.5) + 0.5) * g.screen.xy - 0.5;
  if (any(samplePos < vec2f(0)) || any(samplePos >= g.screen.xy - 1.0)) { return fresh; }

  let expected = select(prior.w, -prior.w, skin);
  let tolerance = (0.042 + prior.w * (0.0007 + 2.1 * g.fwd.w / g.screen.y)) * select(1.0, 0.66, skin);
  let base = round(samplePos);
  let q = vec2i(base);
  let nearTap = textureLoad(priorTex, q, 0);
  let f = abs(samplePos - base);
  let travel = length(samplePos - vec2f(p));
  var weight = 1.0 - smoothstep(0.56, 2.35, abs(nearTap.a - expected) / tolerance);
  var quality = weight;
  var old = nearTap.rgb;
  // Pinned replay views need only one donor, including on a paused
  // take. Otherwise unfold the bilinear quad about its nearest corner.
  if (max(f.x, f.y) > 0.0078125) {
    let dir = vec2i(sign(samplePos - base));
    let h = textureLoad(priorTex, q + vec2i(dir.x, 0), 0);
    let v = textureLoad(priorTex, q + vec2i(0, dir.y), 0);
    let corner = textureLoad(priorTex, q + dir, 0);
    let error = abs(vec3f(h.a, v.a, corner.a) - expected) / tolerance;
    let valid = vec4f(weight, 1.0 - smoothstep(vec3f(0.56), vec3f(2.35), error));
    let w = bwWeights(f) * valid;
    weight = dot(w, vec4f(1));
    // Distinguish a perfect half-pixel of support from a full pixel
    // which barely passes the depth test. Only the former is a ledge.
    let inv = 1.0 / max(0.08, weight);
    quality = dot(w, valid) * inv;
    old = (nearTap.rgb * w.x + h.rgb * w.y + v.rgb * w.z + corner.rgb * w.w) * inv;
  }
  if (weight < 0.08) {
    if (!skin && nearTap.a > 0.0 && travel < 0.48 && max(edge.x, edge.y) > 0.0) {
      let horizontal = coverage.x >= coverage.y;
      let arm = select(c, a, horizontal);
      let tap = select(py, px, horizontal);
      // Require the reciprocal observation too. If a wall moved more
      // than a pixel, the newly exposed surface was not visible on the
      // far side of this interval in the old frame.
      let opposite = textureLoad(priorTex, clamp(p + (p - tap), vec2i(0), last), 0);
      let visible = 1.0 - smoothstep(0.56, 2.35, abs(opposite.a - expected) / tolerance);
      let support = visible * bracketEdge(uv, line, tap, arm, nearTap, travel);
      // The crossing is bracketed by two interior samples, not the
      // whole pixel spacing. Use the midpoint estimate for this axis
      // only. Never put the other surface into the radiance history.
      let width = select(edge.y, edge.x, horizontal) * (0.5 - select(phase.y, phase.x, horizontal));
      fresh.scene = vec4f(centered + (arm - shaded) * (width * support), 1);
    }
    return fresh;
  }

  // Bound previous radiance by the *current* neighbourhood. Carry the
  // transport correction of the centre through to the bounds. A moving
  // silhouette or newly lit facade must replace its old colour immediately.
  let b = textureLoad(radianceTex, clamp(p + dx, vec2i(0), last), 0).rgb;
  let d = textureLoad(radianceTex, clamp(p + dy, vec2i(0), last), 0).rgb;
  let low = min(min(a, b), min(c, d));
  let high = max(max(a, b), max(c, d));
  let lo = max(vec3f(0), shaded + min(low - raw, vec3f(0)));
  let hi = shaded + max(high - raw, vec3f(0));
  let span = hi - lo;
  let extent = 0.51 * span + 0.014 * shaded + 0.00014;
  let mid = (lo + hi) * 0.5;
  let range = abs(old - mid) / extent;
  let escape = max(range.r, max(range.g, range.b));
  let clipped = mid + (old - mid) / max(1.0, escape);
  let y = vec3f(0.2126, 0.7152, 0.0722);
  let contrast = dot(span, y) / (0.006 + dot(hi, y));
  let confidence = smoothstep(0.08, 0.68, weight) * smoothstep(0.16, 0.94, quality)
                 * (1.0 - smoothstep(1.06, 2.4, escape));
  let detail = smoothstep(0.04, 0.46, contrast);
  let delta = old - shaded;
  let change = dot(abs(delta), y) / (0.008 + dot(old + shaded, y));
  var persistence: f32;
  if (skin) {
    // The crest and claws advect with their bones; wet highlights and
    // advancing ignition fronts do not. Tighten on fast articulation.
    let articulation = smoothstep(0.25, 6.0, travel);
    let gloss = 1.0 - smoothstep(0.22, 0.49, rough);
    let stability = mix(0.34, 0.54, detail) * (1.0 - 0.25 * articulation - 0.36 * gloss);
    persistence = stability * (1.0 - smoothstep(0.10, 0.46 - 0.16 * articulation, change));
  } else {
    let far = smoothstep(65.0, 228.0, z);
    persistence = mix(0.32, 0.77, far) * mix(0.58, 1.0, detail) + detail * mix(0.12, 0.06, far);
    if (change > 0.14) {
      // A sliding wall or wing has no pose vector. A single neighbour
      // can admit its entire old colour into the box. Project the mean
      // current excursion onto the disputed colour: one matching tap
      // supports only 1/4, but a thin mullion sampled on both sides can
      // support the full intermediate colour accumulated across phases.
      let shift = (a + b + c + d) * 0.25 - raw;
      let inv = 1.0 / max(dot(delta, delta), 1e-8);
      let support = smoothstep(0.25, 0.70, dot(shift, delta) * inv);
      // If the step against this phase explains the *size* of the
      // discrepancy, it is evidence for the intermediate colour too.
      // A departing light outside this triangle gets no such vote.
      let residual = old - centered;
      let phaseFit = 1.0 - smoothstep(0.04, 0.44, dot(residual, residual) * inv);
      let keep = max(support, phaseFit) * mix(0.62, 0.94, far) * (1.0 - smoothstep(0.80, 0.96, change));
      persistence *= mix(1.0, keep, smoothstep(0.14, 0.54, change));
    }
    if (travel > 0.08 && contrast > 0.12) {
      // Linear history resampling has variance f(1-f), greatest at
      // half a pixel. Refresh narrow peaks and troughs across that
      // axis, not a ledge running along it. No negative filter lobes.
      let centre = dot(raw, y);
      let ridge = max(vec2f(0), vec2f(
        (centre - dot(a, y)) * (centre - dot(b, y)),
        (centre - dot(c, y)) * (centre - dot(d, y))));
      let spread = dot(f * (1.0 - f), ridge);
      let scale = 0.006 + dot(hi, y);
      persistence *= 1.0 - 0.36 * smoothstep(0.012, 0.22, spread / (scale * scale));
    }
  }
  // Renormalising a one-sided footprint recovers the surface colour,
  // not its missing coverage. Keep that part of the current triangle
  // for display only; never advect the other side with the surface.
  let feedback = persistence * confidence;
  let resolved = mix(shaded, clipped, feedback);
  let missing = (a - clipped) * coverage.x + (c - clipped) * coverage.y;
  let scene = mix(centered, clipped + missing * (1.0 - weight), feedback);
  return Reconstruction(vec4f(scene, 1), vec4f(resolved, cacheZ));
}

fn shadeSurface(p: vec2i, z: f32, raw: vec4f, mat: vec4f) -> vec3f {
  let r = receiver(p, z, mat.xy);
  let field = reconstruct(p, r);
  let pigment = textureLoad(pigmentTex, p, 0);
  let albedo = pigment.rgb * pigment.rgb;
  let rough = mat.z;
  let metal = mat.w;
  let eyeRay = normalize(r.line);
  let nv = saturate(-dot(r.n, eyeRay));
  let f0 = mix(vec3f(0.04), albedo, metal);
  // Same split-sum reflectance as bwLightSurface. Both the irradiance
  // return and the resolved ray spend part of that existing fill budget.
  let c = vec4f(1.0, 0.0425, 1.04, -0.04) - rough * vec4f(1.0, 0.0275, 0.572, -0.022);
  let a = min(c.x * c.x, exp2(-9.28 * nv)) * c.x + c.y;
  let ab = vec2f(-1.04, 1.04) * a + c.zw;
  let spec = saturate(f0 * ab.x + ab.y);
  let diffuse = albedo * (1.0 - metal) * (1.0 - spec);
  let image = spec * (1.0 - rough * rough);
  let scatter = diffuse + spec * (rough * rough);
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let share = dot(image, luma) / (0.0001 + dot(spec + diffuse, luma));
  // Keep the Fresnel rise on a shallow film. The finish already measured
  // the wet footprint; neither rain nor a horizontal normal implies gloss.
  let gloss = (1.0 - smoothstep(0.28, 0.45 + 0.12 * metal, rough))
            * (1.0 - smoothstep(191.0, 361.0, z)) * smoothstep(0.016, 0.066 + 0.18 * rough * rough, nv);
  let budget = gloss * max(image.r, max(image.g, image.b));
  var reflected = vec3f(0);
  var mirrorLoss = field.mirror;
  if (budget > 0.0006) {
    let hit = glossy(p, r, reflect(eyeRay, r.n), rough, nv, field.mirror);
    let confidence = hit.a * gloss * smoothstep(0.0006, 0.0024, budget);
    // Replace exactly this share of the image, not the direct light or
    // the lamp response already evaluated in the material pass.
    mirrorLoss = mix(mirrorLoss, 1.0, confidence);
    reflected = image * hit.rgb * confidence;
  }
  let ambientLoss = raw.a * mix(field.light.a, mirrorLoss, share);
  let directLoss = min(1.0 - raw.a, pigment.a) * field.key;
  let retained = raw.rgb * (1.0 - ambientLoss - directLoss);
  return retained + scatter * field.light.rgb + reflected;
}

${funnel}

@fragment fn transportFS(@builtin(position) pos: vec4f) -> Reconstruction {
  let p = vec2i(pos.xy);
  let raw = textureLoad(radianceTex, p, 0);
  let mat = textureLoad(surfaceTex, p, 0);
  var z = 0.0;
  var shaded = raw.rgb;
  if (mat.z != 0.0) {
    z = depthAt(p);
    if (z < 440.0) { shaded = shadeSurface(p, z, raw, mat); }
  }
  var result = integrateSurface(p, z, shaded, raw.rgb, mat.z);
  if (g.cyclone.x > 5.0) {
    // Open water still stops the column; solid surfaces already have z.
    if (mat.z == 0.0) { z = depthAt(p); }
    result.scene = vec4f(funnelLight(result.scene.rgb, pos.xy, z), 1);
  }
  return result;
}
`
