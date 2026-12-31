import { Material } from '../core/scene'
import { aperture } from './aperture'
import { donorSurvey } from './donor'
import { finishes } from './finishes'
import { atmosphere } from './atmosphere'
import { transient } from './transient'

// Appended to frame.globals in each consuming shader. All light transport and
// material parameters below are linear; exposure belongs to the post pass.
export const lighting =
  atmosphere +
  aperture +
  transient +
  donorSurvey +
  /* wgsl */ `

// The terrain mesh splits each cell along SW--NE. Interpolating the height
// texture bilinearly would float road paint above folded crater triangles.
fn groundAt(xz: vec2f) -> f32 {
  let grid = (xz - g.terrain.xy) / g.terrain.z;
  let last = vec2i(textureDimensions(groundTex)) - vec2i(1);
  if (any(grid < vec2f(0.0)) || any(grid > vec2f(last))) { return 0.0; }
  let nw = vec2i(grid);
  let se = min(nw + vec2i(1), last);
  let f = fract(grid);
  let lower = f.x + f.y > 1.0;
  let corner = textureLoad(groundTex, select(nw, se, lower), 0).r;
  let sw = textureLoad(groundTex, vec2i(nw.x, se.y), 0).r;
  let ne = textureLoad(groundTex, vec2i(se.x, nw.y), 0).r;
  let w = select(f, 1.0 - f.yx, lower);
  return corner + dot(w, vec2f(ne, sw) - corner);
}

// Still chart only: full saturation is connected water. Rain and dry cuts
// do not qualify, and this mask cannot establish ingress after a retreat.
fn bwFlooded(state: texture_2d_array<u32>, nw: vec2i, corner: vec2i) -> bool {
  let a = textureLoad(state, corner, 1, 0).r;
  let b = textureLoad(state, nw + vec2i(1, 0), 1, 0).r;
  let c = textureLoad(state, nw + vec2i(0, 1), 1, 0).r;
  return max(a, max(b, c)) == 255u;
}

fn bwOverWater(p: vec2f, state: texture_2d_array<u32>, column: vec4f) -> bool {
  // The height extension across a dry bank is for interpolation only.
  // A drained triangle is authoritative even below the original tide.
  if (bwFlood.size.x != 0u) {
    let cell = (p - bwFlood.origin) / bwFlood.step;
    if (all(cell >= vec2f(0)) && all(cell <= vec2f(bwFlood.size) - 1.0)) {
      return column.z > 0.00001 && column.x > groundAt(p) + 0.00001;
    }
  }
  let q = (p - g.terrain.xy) / g.terrain.z;
  let last = vec2i(textureDimensions(groundTex)) - 1;
  if (any(q < vec2f(0.0)) || any(q > vec2f(last))) { return g.tide.z > 0.0; }
  let nw = min(vec2i(q), last - 1);
  let f = q - vec2f(nw);
  let corner = select(nw, nw + 1, f.x + f.y > 1.0);
  return bwFlooded(state, nw, corner) && groundAt(p) < g.tide.x;
}

// Short waves run up a face and leave a broken film on the way down.
// Use the same advected field for the water's edge and the exposed solid.
fn bwSwash(p: vec2f) -> f32 {
  return bwNoise((p - g.wind.xz * (0.19 * g.eye.w)) * vec2f(0.83, 1.16));
}

// Integrate the footprint with quadratic splines. In the 12.5 cm cascade
// two equal bilinear samples at f +/- (1/4 + f²) put (1/2 - f)²/2 and
// (1/2 + f)²/2 on the neighbours of the nearest texel. This keeps the
// centroid at f and the variance at 1/4 even as a tyre crosses a texel.
fn bwShadowFilter(uv: vec2f, layer: i32, depth: f32) -> f32 {
  if (layer == 2) {
    return textureSampleCompareLevel(shadowMap, shadowCmp, uv, layer, depth);
  }
  let size = g.terrain.w;
  let pixel = uv * size;
  var lo: vec2f;
  var hi: vec2f;
  var w = vec2f(0.5);
  if (layer == 0) {
    let f = fract(pixel) - 0.5;
    let radius = (0.25 + f * f) / size;
    lo = uv - radius;
    hi = uv + radius;
  } else {
    // Average two half-texel shifts of the same spline for a broader
    // middle cascade. Pair the four weights into two hardware samples.
    let cell = floor(pixel + 0.5) - 0.5;
    let f = pixel - cell;
    let b = 1.0 + 2.0 * f;
    lo = (cell - (1.0 - f) * (1.0 - f) / (4.0 - b)) / size;
    hi = (cell + 1.0 + f * f / b) / size;
    w = 0.25 * b;
  }
  let tl = textureSampleCompareLevel(shadowMap, shadowCmp, lo, layer, depth);
  let tr = textureSampleCompareLevel(shadowMap, shadowCmp, vec2f(hi.x, lo.y), layer, depth);
  let bl = textureSampleCompareLevel(shadowMap, shadowCmp, vec2f(lo.x, hi.y), layer, depth);
  let br = textureSampleCompareLevel(shadowMap, shadowCmp, hi, layer, depth);
  let top = tl + (tr - tl) * w.x;
  let bottom = bl + (br - bl) * w.x;
  return top + (bottom - top) * w.y;
}

fn bwGeometryVisibility(p: vec3f, n: vec3f) -> f32 {
  let cosine = clamp(dot(n, g.sun.xyz), 0.0, 1.0);
  let slope = sqrt(1.0 - cosine * cosine);
  var shade = 0.0;
  var remaining = 1.0;
  for (var layer = 0; layer < 3; layer++) {
    let m = g.sunVP[layer];
    let q = (m * vec4f(p, 1.0)).xyz;
    let edge = max(abs(q.x), abs(q.y));
    if (edge >= 0.99 || q.z <= 0.0 || q.z >= 1.0) { continue; }
    // Orthographic row norm gives clip units per world metre. Bias in
    // receiver texels even if map size or cascade extents change.
    let dx = vec3f(m[0].x, m[1].x, m[2].x);
    let texel = (2.0 / g.terrain.w) * inverseSqrt(dot(dx, dx));
    // The caster already carries slope bias. Only the broad middle
    // filter reaches two texels across a slope.
    let bias = select(vec2f(0.78, 0.10), vec2f(1.32, 0.21), layer == 1);
    let offset = (n * (bias.x * slope) + g.sun.xyz * bias.y) * texel;
    let biased = q + (m * vec4f(offset, 0.0)).xyz;
    let uv = biased.xy * vec2f(0.5, -0.5) + 0.5;
    let visible = bwShadowFilter(uv, layer, biased.z);
    let fade = smoothstep(0.88, 0.99, edge);
    shade += remaining * (1.0 - fade) * visible;
    if (fade == 0.0) { return shade; }
    remaining *= fade;
  }
  return shade + remaining;
}

// Water and suspended particles need the combined beam. Solid surfaces
// also use the geometric visibility alone to estimate the sky opening.
fn shadowAt(p: vec3f, n: vec3f) -> f32 {
  return bwGeometryVisibility(p, n) * bwSunTransmission(p);
}

struct BwLocal {
  scatter: vec3f,
  image: vec3f,
}

// A reflected fire is an angular source, not the illumination at the
// receiver. As it recedes the hot image shrinks; unresolved facets spread
// its energy across a wider cone. Water supplies its own slope spread.
fn bwSourceImage(x: f32, miss: f32, blur: f32) -> f32 {
  let sine = bwSourceSine(x);
  let source = 0.5 * sine * sine;
  let cone = source + blur;
  let spread = cone + max(0.0, miss);
  return source * cone / (spread * spread);
}

// As with the headlamp lenses, a slope scatters the image much less
// across the plane of incidence at low angles. Split 1-cos(error)
// between the two axes and normalise by the elliptical footprint.
// The unblurred peak is the source radiance, not a multiple of it.
fn bwFacetImage(sine: f32, miss: f32, blur: f32, nl: f32, nv: f32) -> f32 {
  let source = 0.5 * sine * sine;
  let rise = nl - nv * (1.0 - miss);
  let along = min(miss, 0.5 * rise * rise / max(0.001, 1.0 - nv * nv));
  let across = 0.5 * (nl + nv);
  let width = source + blur * vec2f(across * across, 1.0);
  let area = width.x * width.y;
  let spread = area + (miss - along) * width.y + along * width.x;
  return source * area * sqrt(area) / (spread * spread);
}

// The mirror has its own ranked lights and particle simulation does not
// bind the fragment-only atlas. Both traverse the original list in order.
fn bwAllLights(count: u32) -> u32 {
  if (count == 0u) { return 0u; }
  return 0xffffffffu >> (32u - count);
}

// probeLights writes two conservative sphere/AABB lists into the spare
// -Y alpha. Very short lists are cheaper than a texture read.
fn bwLightMask(p: vec3f, rough: f32) -> u32 {
  let count = u32(g.wind.w);
  if (count <= 3u || bwPlanar) { return bwAllLights(count); }
  let cell = (p - vec3f(g.focus.x, 0, g.focus.z)) / vec3f(24, 16, 24) + vec3f(8, 0, 8);
  let bin = vec3i(clamp(cell, vec3f(0), 0.5 * bwProbeSize - 1.0));
  let bank = select(0, 1, rough < 0.62);
  let texel = 2 * bin + vec3i(0, 3 * i32(bwProbeSize.y) + bank, 0);
  var mask = u32(textureLoad(bwProbes, texel, 0).w);
  if (count > 11u) { mask |= u32(textureLoad(bwProbes, texel + vec3i(1,0,0), 0).w) << 11u; }
  if (count > 22u) { mask |= u32(textureLoad(bwProbes, texel + vec3i(0,0,1), 0).w) << 22u; }
  return mask;
}

// Unused fourth -Y cluster texel; see probeRoad. Interpolate comparisons,
// not distances: an open ray next to a bumper is not a wall halfway back.
fn bwRoadSlot(slot: u32) -> f32 {
  let texel = vec3u(2u * (slot & 15u) + 1u, 48u + (slot >> 8u), 2u * ((slot >> 4u) & 15u) + 1u);
  return textureLoad(bwProbes, vec3i(texel), 0).w;
}

fn bwLensPassage(lens: u32, slope: f32, travel: f32) -> f32 {
  let coord = 47.5 * (1.0 + slope);
  let index = min(94u, u32(coord));
  let at = 1024u + 96u * lens + index;
  let depth = vec2f(bwRoadSlot(at), bwRoadSlot(at + 1u));
  let clear = smoothstep(vec2f(-0.46), vec2f(0.09), depth - travel);
  return mix(clear.x, clear.y, coord - f32(index));
}

// In the reflected cone a slope error subtends twice its angle in the
// plane of incidence, but only (N.L + N.V) times it across that plane.
// Convolve those widths with the lens and pixel in metres at the lamp.
// A rough patch spreads the same flux; it cannot keep the mirror peak.
fn bwLensImage(delta: vec3f, n: vec3f, reflected: vec3f, nl: f32, nv: f32,
               d2: f32, alpha: f32, pixel: f32) -> f32 {
  let axial = dot(delta, reflected);
  if (axial <= 0.0 || nv <= 0.0 || alpha >= 0.36) { return 0.0; }
  let miss = delta - reflected * axial;
  let rise = dot(miss, n);
  let tall = rise * rise / max(0.001, 1.0 - nv * nv);
  let error = vec2f(max(0.0, dot(miss, miss) - tall), tall);
  // Unresolved film slopes add in variance, not as an isotropic halo.
  // At grazing incidence the along-road image grows while the across-
  // road footprint stays tied to the two real lens positions.
  let ripple = 0.00078 * saturate(4.0 * (n.y - 0.75)) * (1.0 - smoothstep(0.018, 0.095, alpha));
  let width = vec2f(0.029, 0.0064) + pixel * pixel +
              vec2f((nl + nv) * (nl + nv), 4.0) * ((alpha * alpha + ripple) * d2);
  let q = 1.0 + dot(error / width, vec2f(1));
  let aperture = 0.065 * inverseSqrt(0.065 * 0.065 + width.x * width.y);
  return aperture * (1.0 - smoothstep(0.09, 0.36, alpha)) / (q * q);
}

fn bwDippedLight(p: vec3f, n: vec3f, reflection: vec3f, alpha: f32, range: f32,
                 body: vec3f, film: vec3f) -> vec3f {
  let cell = vec2u((p.xz - g.eye.xz) * 0.125 + 16.0);
  var mask = u32(bwRoadSlot(cell.x + 32u * cell.y));
  if (mask == 0u) { return vec3f(0); }
  let nv = dot(n, reflection);
  let pixel = range * g.fwd.w / g.screen.y;
  var result = vec3f(0);
  while (mask != 0u) {
    let index = firstTrailingBit(mask);
    mask &= mask - 1u;
    let car = lightList[32u + index];
    let rel = p - car.pos;
    let r2 = dot(rel, rel);
    if (r2 >= 1024.0) { continue; }
    // pad is the sprung -Z in XZ, power its vertical component. Both
    // banks turn and dive with the car. Only one can face this receiver.
    let pitch = inverseSqrt(max(0.001, dot(car.pad, car.pad)));
    let fwd = car.pad * pitch;
    let side = vec2f(-fwd.y, fwd.x);
    let along = dot(rel.xz, fwd);
    let head = along > 0.0;
    let limit = select(576.0, 1024.0, head);
    if (r2 >= limit) { continue; }
    let run = abs(along) - car.radius / pitch;
    let across = dot(rel.xz, side);
    let spacing = 0.001 * f32(car.color & 65535u);
    let span = run * select(1.32, 0.84, head);
    if (run <= 0.04 || abs(across) > spacing + span) { continue; }
    let elevation = (rel.y - along * car.power * pitch) / run;
    let dip = smoothstep(-0.60, -0.12, elevation) *
              (1.0 - smoothstep(-0.012, select(0.44, 0.046, head), elevation));
    if (dip == 0.0) { continue; }
    // The projector concentrates candela just below its cutoff. Pitch is
    // relative to the sprung chassis, including braking and the road grade.
    let aim = elevation + select(0.0, 0.061, head);
    let vertical = 1.0 + select(10.0, 65.0, head) * aim * aim;
    let gain = f32((car.color >> select(24u, 16u, head)) & 255u) * 0.0625;
    let color = select(vec3f(0.738, 0.0152, 0.00857), vec3f(1, 0.888, 0.6445), head);
    let bank = select(-car.radius, car.radius, head);
    let centre = vec3f(car.pad.x, car.power, car.pad.y) * bank - rel;
    let first = 4u * index + select(2u, 0u, head);
    var pair = vec3f(0);
    for (var j = 0u; j < 2u; j++) {
      let offset = select(-spacing, spacing, j == 1u);
      let slope = (across - offset) / span;
      if (abs(slope) >= 1.0) { continue; }
      let delta = centre + vec3f(side.x, 0, side.y) * offset;
      let cosine = dot(n, delta);
      if (cosine <= 0.0) { continue; }
      let path = length(delta.xz);
      let open = bwLensPassage(first + j, slope, path);
      if (open == 0.0) { continue; }
      let d2 = dot(delta, delta);
      let nl = cosine * inverseSqrt(d2);
      let beam = 1.0 - smoothstep(0.17, 1.0, abs(slope));
      let focus = 1.0 / (vertical + select(1.5, 6.0, head) * slope * slope);
      let intensity = select(0.095 + 0.26 * focus, 1.35 + 7.6 * focus, head);
      let light = intensity * nl / (3.6 + d2);
      let image = bwLensImage(delta, n, reflection, nl, nv, d2, alpha, pixel) * (1.0 + 1.85 * focus);
      pair += (body * light + film * image) * (beam * open / (1.0 + g.sunlight.w * path));
    }
    result += color * pair * (gain * dip * (1.0 - smoothstep(0.47 * limit, limit, r2)));
  }
  return result * (1.0 - smoothstep(104.0, 128.0, range)) * (1.0 - smoothstep(4.0, 7.0, abs(p.y)));
}

fn bwLightResponse(p: vec3f, n: vec3f, reflection: vec3f, rough: f32, night: f32,
                   response: vec2f, candidates: u32) -> BwLocal {
  var result: BwLocal;
  if (candidates == 0u && g.bolt.w <= 0.0) { return result; }
  // In reflection space 1 - cos(theta) spans twice the squared
  // microfacet slope. Rough receivers still see a broad source in the
  // pool, but only a polished face resolves it at three light radii.
  let gloss = 1.0 - smoothstep(0.24, 0.62, rough);
  let alpha = rough * rough;
  let blur = 0.001 + 2.0 * alpha * alpha;
  let spread = min(1.5, 0.25 + 2.0 * blur);
  let poolLimit = 1.0 / (1.0 - 0.6 * night);
  let reach = mix(poolLimit, 9.0, gloss);
  // Keep the ray origin on the air side of the actual supporting face.
  // Rolled normals and finish slopes can redirect an image, not reach
  // through a sill. Terrain, particles and hide have no separate plane.
  let plane = select(n, bwShelter.plane, any(bwShelter.plane != vec3f(0)));
  let receiver = p + plane * vec3f(0.71, 0.44, 0.71);
  let nv = saturate(dot(n, reflection));
  // Bound the *reflected* energy before tracing. A nearly black reverse
  // face can be in range of every emitter without seeing their images.
  let threshold = mix(0.00015, 0.00005, night);
  var mask = candidates;
  while (mask != 0u) {
    let i = firstTrailingBit(mask);
    mask &= mask - 1u;
    let light = lightList[i];
    let delta = light.pos - p;
    let d2 = dot(delta, delta);
    let r2 = light.radius * light.radius;
    let height = dot(plane, delta) * BW_POOL_SPAN;
    if (d2 >= reach * r2 || height <= -light.radius) { continue; }
    let x = d2 / r2;
    let direction = delta * inverseSqrt(max(0.01, d2));
    let incidence = dot(n, direction);
    let miss = max(0.0, 1.0 - dot(reflection, direction));
    let scatter = x < poolLimit && response.x > 0.0;
    let image = incidence > 0.0 && miss < spread && response.y > 0.0;
    if (!scatter && !image) { continue; }
    let sine = bwSourceSine(x);
    // The whole disc has set, including the finite diffuse fringe.
    if (incidence <= -sine) { continue; }
    var gain = vec2f(0);
    if (scatter) {
      gain.x = bwPoolScatter(sine, incidence) * bwPoolWindow(x, night);
    }
    if (image) {
      let fade = (1.0 - smoothstep(0.4 * spread, spread, miss)) * (1.0 - smoothstep(0.25 * reach, reach, x));
      let masking = 2.0 * incidence / (incidence + sqrt(mix(incidence * incidence, 1.0, 0.5 * blur)));
      gain.y = masking * fade * bwFacetImage(sine, miss, blur, incidence, nv);
    }
    let bound = light.power * dot(gain, response);
    if (bound < 0.05 * threshold) { continue; }
    var power = light.power * smoothstep(-light.radius, 0.0, height);
    // Clear the source and receiver skins once for both lobes. Fade
    // participation over the outer tail rather than popping a shadow.
    if (bound > threshold && d2 > 1.69 && (x < poolLimit || miss < 0.18)) {
      let open = bwPoolPassage(receiver, light.pos, direction, light.radius, d2);
      power *= mix(1.0, open, smoothstep(threshold, 4.0 * threshold, bound));
      if (power == 0.0) { continue; }
    }
    let flux = rgb(light.color) * power;
    result.scatter += flux * gain.x;
    result.image += flux * gain.y;
  }
  if (g.bolt.w > 0.0) {
    let moment = bwStrokeMoment(p, n);
    let power = length(moment);
    if (power == 0.0) { return result; }
    let scatter = max(0.0, dot(n, moment));
    // Only the specular image needs the point nearest the mirror ray.
    let start = g.bolt.xyz - p;
    let axis = g.leader.xyz - g.bolt.xyz;
    let tangent = axis - reflection * dot(axis, reflection);
    let pick = saturate(-dot(start, tangent) / max(0.01, dot(tangent, tangent)));
    let image = start + pick * axis;
    let miss = max(0.0, 1.0 - dot(reflection, image) * inverseSqrt(max(0.01, dot(image, image))));
    let cone = blur + 0.004;
    let reflected = power * 0.135 * cone / ((cone + miss) * (cone + miss));
    let bound = dot(vec2f(scatter, reflected), response);
    var open = 1.0;
    if (bound > threshold) {
      let visible = bwStrokeVisibility(p, receiver, moment / power);
      open = mix(1.0, visible, smoothstep(threshold, 4.0 * threshold, bound));
    }
    let flux = BW_STROKE_RGB * open;
    result.scatter += flux * scatter;
    result.image += flux * reflected;
  }
  return result;
}

fn bwLocalLight(p: vec3f, n: vec3f, reflection: vec3f, rough: f32, night: f32) -> BwLocal {
  // The tear-film shader applies its own threefold image gain.
  var local = bwLightResponse(p, n, reflection, rough, night, vec2f(1, 1), bwLightMask(p, rough));
  local.image *= 1.0 / 3.0;
  return local;
}

fn pointLight(p: vec3f, n: vec3f) -> vec3f {
  return bwLightResponse(p, n, vec3f(0.0), 1.0, g.climate.y, vec2f(1, 0), bwAllLights(u32(g.wind.w))).scatter;
}

fn bwPow5(x: f32) -> f32 {
  return x * x * x * x * x;
}

// Estimate the sky opening over an unlit receiver. The middle cascade
// contains off-screen walls, moving floors and their debris. Sample above
// the surface and out towards its open side, not under its own shadow bias.
fn bwCascadeAccess(p: vec3f, n: vec3f, visibility: f32) -> f32 {
  let facing = dot(n, g.sun.xyz);
  let clearRay = visibility * smoothstep(0.0, 0.18, facing);
  let weight = 1.0 - clearRay;
  if (weight <= 0.0) { return 1.0; }
  let m = g.sunVP[1];
  let cone = p + n * 3.4 + vec3f(0.0, 4.7, 0.0);
  let q = (m * vec4f(cone, 1.0)).xyz;
  let inner = 1.0 - smoothstep(0.90, 0.98, max(abs(q.x), abs(q.y)));
  // Hand the opening to the outer cascade, not to a fully open sky
  // at a fixed camera distance. A reflected facade sees the same street.
  var farCover = 0.0;
  if (inner < 1.0) { farCover = bwAirShadow(cone); }
  // A sun-space blocker behind the tangent is poor evidence against
  // light coming from the opposite shore. Keep overhead and contact
  // occlusion; reduce only the inference from the solar direction.
  let lee = smoothstep(-0.12, 0.76, -facing) * (1.0 - abs(n.y));
  let overhead = smoothstep(0.025, 0.48, g.sun.y);
  let loss = weight * (0.44 + 0.16 * overhead + 0.10 * max(0.0, -n.y)) * (1.0 - 0.8 * lee);
  // The single wide sample resolves districts, not awnings.
  let outer = 0.58 * farCover;
  if (inner == 0.0) { return 1.0 - loss * outer; }
  let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
  let spread = 4.8 * length(vec3f(m[0].x, m[1].x, m[2].x)) * 0.5;
  let a = textureSampleCompareLevel(shadowMap, shadowCmp, uv + vec2f(spread, 0.0), 1, q.z);
  let b = textureSampleCompareLevel(shadowMap, shadowCmp, uv - vec2f(spread, 0.0), 1, q.z);
  // The wide pair clears most parapets and awnings. Keep the third probe
  // within a metre of the receiver to catch cover in those recesses.
  let elevated = smoothstep(0.4, 4.0, p.y);
  let up = max(0.0, n.y);
  let pavement = up * (1.0 - elevated);
  let nearOffset = (n * 0.67 + vec3f(0.0, 0.21, 0.0)) * (1.0 - 0.65 * pavement);
  let close = (m * vec4f(p + nearOffset, 1.0)).xyz;
  let c = textureSampleCompareLevel(shadowMap, shadowCmp, close.xy * vec2f(0.5, -0.5) + 0.5, 1, close.z);
  // At grade a chassis can cover the close probe but neither wide probe.
  // Give that obstruction more weight than distant walls on either side.
  let enclosed = 1.0 - mix(0.5 * (a + b), c, 0.33333 + 0.22 * pavement);
  return 1.0 - loss * mix(outer, enclosed, inner);
}

// Geometry starts its survey before the edge roll and finish; terrain enters
// at bwShade. The skin combines a structural overhead test with self-shadow.
struct BwShelter {
  surveyed: bool,
  plane: vec3f,
  weight: f32,
  opening: f32,
  cover: f32,
  support: f32,
  donor: vec3f,
  beam: f32,
  water: f32,
}
var<private> bwShelter: BwShelter;

// Exactly 32 attachment bytes/sample (the WebGPU core limit). City surfaces
// borrow the transport destination and the unused static motion channels.
// A negative roughness tags a receiver; 0 = forward sky/land, +1 = skin.
struct BwReceiver {
  @location(0) chart: vec4f,   // signed axial depth, residual, octahedral finish normal
  @location(1) optics: vec4u,  // support plane + metal, emission, clear coat, shelter + seam
  @location(2) pigment: vec4f, // linear base colour, -roughness
}
const BW_OCT_STEPS = 30718.0;
const BW_PLANE_STEPS = 2046.0;

fn bwEncodePlane(n: vec3f) -> vec2f {
  let oct = n.xy / max(0.00001, dot(abs(n), vec3f(1)));
  return select(oct, bwFoldOct(oct), n.z < 0.0) * 0.5 + 0.5;
}

// Unsigned 11/11/10 floats. Clamp to the largest finite blue value
// before rounding; lobe highlights and emissive signs may exceed 1.
fn bwPackEnergy(c: vec3f) -> u32 {
  let safe = clamp(c, vec3f(0.0), vec3f(64512.0));
  let a = pack2x16float(safe.xy);
  let b = pack2x16float(vec2f(safe.z, 0.0));
  let r = ((a & 32767u) + 8u) >> 4u;
  let g1 = ((a >> 16u) + 8u) >> 4u;
  return r | (g1 << 11u) | (((b + 16u) >> 5u) << 22u);
}
fn bwEnergy(v: u32) -> vec3f {
  let xy = ((v & 0x7ffu) << 4u) | ((v & 0x3ff800u) << 9u);
  return vec3f(unpack2x16float(xy), unpack2x16float((v >> 22u) << 5u).x);
}

// Multiply only incident rain by this fraction, never swash or flood residue.
fn bwRainAccess() -> f32 {
  return 1.0 - bwShelter.cover;
}

fn bwWindow(at: u32, bit: u32) -> vec4u {
  var cells = bwCoverQuad(at) >> vec4u(bit);
  if (bit > 16u) {
    cells |= bwCoverQuad(at + 65536u) << vec4u(32u - bit);
  }
  return cells & vec4u(65535u);
}

// The first two pitches resolve the sill and lintel. Only an overhang
// reaching the second pitch needs a third probe, 4.5 m out. Its clearance
// and run determine the angle of sky visible beneath it. Integrate that
// angle as sin²(theta) on a floor; a wall sees more of the low horizon.
fn bwSector(a: vec4u, b: vec4u, outer: u32, bit: u32, phase: f32,
            vertical: f32, weights: vec4f) -> vec2f {
  let low = ((a & vec4u(3u)) | (b & vec4u(14u))) == vec4u(0u);
  let high = ((a & vec4u(30u)) | (b & vec4u(496u))) == vec4u(0u);
  let canopy = b & vec4u(0xfff0u);
  var shallow = vec4f(1);
  var steep = vec4f(1);
  if (any((canopy != vec4u(0u)) & (low | high) & (weights > vec4f(0)))) {
    let far = bwWindow(outer, bit);
    // A further wall also closes this opening. It cannot open a lower
    // passage by replacing an intervening roof with a higher one.
    let rise = vec4f(countTrailingZeros(canopy)) - phase;
    let limit = min(rise, max(vec4f(0), vec4f(countTrailingZeros(far)) - phase));
    let h = limit * bwCell.y;
    let run = select(vec4f(3.0), vec4f(6.0), far != vec4u(0u));
    let floorView = h * h / (h * h + run * run);
    let wallView = sqrt(floorView) * (1.27 - 0.27 * floorView);
    let aperture = mix(wallView, floorView, vertical);
    // Fade the last metre of the observed height interval, not the
    // underlying visibility of a sill. A missing ceiling has zero weight.
    let roof = 1.0 - smoothstep(vec4f(12), vec4f(15), rise);
    shallow = mix(shallow, saturate(2.0 * aperture), roof);
    steep = mix(steep, saturate(2.0 * aperture - 1.0), roof);
  }
  return vec2f(dot(weights, select(vec4f(0), shallow, low)),
               dot(weights, select(vec4f(0), steep, high)));
}

fn bwOpening(q: vec3f, n: vec3f, rain: bool) -> f32 {
  let base = q.xz - 0.5;
  let cell = vec2u(base);
  let y = u32(q.y);
  let page = y >> 5u;
  let bit = y & 31u;
  let at = cell.x + 256u * cell.y + page * 65536u;
  let w = bwWeights(base);
  let first = bwCoverQuad(at) >> vec4u(bit);
  // Don't pull a vertical receiver's own wall back into the air-side
  // interpolation. A wholly occupied neighbourhood is genuinely closed.
  let air = select(w, vec4f(0), (first & vec4u(1u)) != vec4u(0u));
  let weight = dot(air, vec4f(1));
  if (weight == 0.0) {
    if (rain) { bwShelter.cover = bwShelter.weight; }
    return 0.0;
  }
  let weights = air / max(0.0001, weight);
  var centre = first;
  var roof = first;
  var next = page + 1u;
  if (bit > 16u) {
    let second = bwCoverQuad(at + 65536u);
    centre |= second << vec4u(32u - bit);
    roof |= second;
    next++;
  }
  centre &= vec4u(65535u);
  if (rain) {
    // Diffuse probes are local. Rain instead tests the full column, even
    // through a succession of aligned holes many storeys below the roof.
    for (var j = next; j < 8u && any(roof == vec4u(0u)); j++) {
      roof |= bwCoverQuad(at + (j - page) * 65536u);
    }
    bwShelter.cover = bwShelter.weight * (1.0 - dot(weights, select(vec4f(0), vec4f(1), roof == vec4u(0u))));
  }
  let zenith = dot(weights, select(vec4f(0), vec4f(1), centre == vec4u(0u)));
  // Project the two elevation bands before fetching. A vertical facade
  // needs no samples behind it; the open street needs no outer ring.
  let azimuth = vec4f(-n.x, n.x, -n.z, n.z);
  // Two slots of the same size need not admit the same flux. Project
  // the broad aureole onto both elevation rings, then normalise by the
  // unobstructed response below. This does not count the solar disc.
  let key = vec4f(-g.sun.x, g.sun.x, -g.sun.z, g.sun.z);
  let skew = key * (0.48 + 0.15 * g.climate.w - 0.36 * g.climate.z - 0.38 * g.climate.y);
  let shallow = max(vec4f(0), 0.866 * azimuth + n.y * 0.5) * (0.866 + 0.75 * skew);
  let steep = max(vec4f(0), 0.5 * azimuth + n.y * 0.866) * (0.5 + 0.25 * skew);
  let up = max(0.0, n.y);
  let phase = fract(q.y);
  let projected = shallow + steep;
  var xm: vec2f;
  var xp: vec2f;
  var zm: vec2f;
  var zp: vec2f;
  if (projected.x > 0.0) {
    let west = bwWindow(at - 2u, bit);
    xm = bwSector(vec4u(west.y, centre.x, west.w, centre.z), west, at - 6u, bit, phase, up, weights);
  }
  if (projected.y > 0.0) {
    let east = bwWindow(at + 2u, bit);
    xp = bwSector(vec4u(centre.y, east.x, centre.w, east.z), east, at + 6u, bit, phase, up, weights);
  }
  if (projected.z > 0.0) {
    let north = bwWindow(at - 512u, bit);
    zm = bwSector(vec4u(north.zw, centre.xy), north, at - 1536u, bit, phase, up, weights);
  }
  if (projected.w > 0.0) {
    let south = bwWindow(at + 512u, bit);
    zp = bwSector(vec4u(centre.zw, south.xy), south, at + 1536u, bit, phase, up, weights);
  }
  let flux = dot(shallow, vec4f(xm.x, xp.x, zm.x, zp.x)) +
             dot(steep, vec4f(xm.y, xp.y, zm.y, zp.y)) + 0.54 * up * zenith;
  // At a wall/floor junction the covered part of the footprint receives
  // no sky. Renormalising the lone clear corner lights right through the
  // contact. A vertical face can lose half a footprint to its own wall.
  let contact = min(1.0, weight * (2.0 - up));
  var opening = saturate(flux / max(0.0001, dot(projected, vec4f(1)) + 0.54 * up));
  // A low chassis or projecting lip can fit between all four side
  // probes. Bound the opening by its projected disc R²/(R²+h²), not
  // a second attenuation of the same blocked rays. At four cells of
  // clearance the 68 cm disc fits inside the existing zenith weight.
  if (up > 0.0 && any((centre & vec4u(14u)) != vec4u(0u))) {
    let h = vec4f(countTrailingZeros(centre)) + (1.06 - phase);
    let disc = 2.56 / (2.56 + h * h);
    let covered = dot(weights, select(vec4f(0), disc, centre != vec4u(0u)));
    opening = min(opening, 1.0 - up * covered);
  }
  return contact * opening;
}

// The highest occupied bit below the soffit is the only possible donor.
// Search the current and preceding word (at least 13.6 m); never leap over
// a dark deck to an illuminated one or step sideways around a partition.
fn bwFloorTop(q: vec3f) -> u32 {
  let cell = vec3u(q);
  let page = cell.y >> 5u;
  let at = cell.x + 256u * cell.z + page * 65536u;
  let below = bwCover[at] & (0xffffffffu >> (31u - (cell.y & 31u)));
  if (below != 0u) { return page * 32u + firstLeadingBit(below) + 1u; }
  if (page == 0u) { return 0u; }
  let prior = bwCover[at - 65536u];
  if (prior == 0u) { return 0u; }
  return (page - 1u) * 32u + firstLeadingBit(prior) + 1u;
}

fn bwSurveyGrid(p: vec3f) -> vec3f {
  bwShelter.surveyed = true;
  let grid = (p - bwCoverOrigin()) / bwCell;
  // Reserve a full interpolation footprint and 16 sky bits before blending
  // to the wide cascade. This also protects unsigned neighbour addresses.
  let radial = abs((p.xz - g.focus.xz) / bwCell.xz);
  let edge = 128.0 - max(radial.x, radial.y);
  // Fade at the continuous focus, not at the snapped page origin.
  let height = grid.y - fract(max(96.0, g.focus.y / bwCell.y));
  bwShelter.weight = smoothstep(10.0, 25.0, edge) * smoothstep(3.0, 15.0, min(height, 237.0 - height));
  return grid;
}

// A sun-space silhouette cannot distinguish the back of a moving body
// from the interior of a building. Measure the overhead lobe separately;
// keep the wide probes for the body's own occlusion and the street horizon.
fn bwBodySky(p: vec3f, n: vec3f) {
  let grid = bwSurveyGrid(p);
  if (bwShelter.weight == 0.0) { return; }
  let base = grid.xz + n.xz - 0.5;
  let cell = vec2u(base);
  let y = u32(grid.y + max(0.0, n.y));
  let at = cell.x + 256u * cell.y + (y >> 5u) * 65536u;
  let roof = bwWindow(at, y & 31u);
  bwShelter.opening = dot(bwWeights(base), select(vec4f(0), vec4f(1), roof == vec4u(0u)));
  bwShelter.weight *= 0.45 + 0.32 * n.y;
}

// Mip means of the terrain stocks, in linear light. Paving includes the
// slab multiplier and mean joint losses. Interpolate the reflectances,
// never the numerical material IDs, on the terrain's own triangles.
fn bwStock(code: u32) -> vec3f {
  switch code {
    case ${Material.Road}u: { return vec3f(0.089, 0.090, 0.093); }
    case ${Material.Earth}u: { return vec3f(0.173, 0.090, 0.045); }
    case ${Material.Leaf}u: { return vec3f(0.112, 0.149, 0.047); }
    case ${Material.Sand}u: { return vec3f(0.710, 0.580, 0.380); }
    case ${Material.Ruin}u, ${Material.Stone}u: { return vec3f(0.331, 0.271, 0.225); }
    default: { return vec3f(0.400, 0.364, 0.315); }
  }
}

fn bwLandTint(tile: vec2f, state: texture_2d_array<u32>) -> vec3f {
  let lo = vec2i(tile);
  let hi = min(lo + 1, vec2i(textureDimensions(state)) - 1);
  let f = fract(tile);
  let lower = f.x + f.y > 1.0;
  let corner = bwStock(textureLoad(state, select(lo, hi, lower), 0, 0).r);
  let sw = bwStock(textureLoad(state, vec2i(lo.x, hi.y), 0, 0).r);
  let ne = bwStock(textureLoad(state, vec2i(hi.x, lo.y), 0, 0).r);
  let w = select(f, 1.0 - f.yx, lower);
  let base = corner + (ne - corner) * w.x + (sw - corner) * w.y;
  let post = min(vec2i(tile + 0.5), hi);
  let wet = f32(textureLoad(state, post, 1, 0).r) / 255.0;
  let ash = f32(textureLoad(state, post, 2, 0).r) / 255.0;
  return base * ((1.0 - 0.42 * wet) * (1.0 - 0.89 * ash));
}

fn bwTopTint(p: vec3f) -> vec3f {
  let base = vec3f(0.39, 0.35, 0.30);
  let grid = (p.xz - bwProbeOrigin().xz) / 3.0 - 0.5;
  if (g.climate.y > 0.0 || any(grid < vec2f(0)) || any(grid >= vec2f(63))) { return base; }
  let cell = vec2u(grid);
  let w = bwWeights(grid);
  let tint = bwDeckTint(cell, p.y) * w.x + bwDeckTint(cell + vec2u(1,0), p.y) * w.y +
             bwDeckTint(cell + vec2u(0,1), p.y) * w.z + bwDeckTint(cell + vec2u(1), p.y) * w.w;
  return base * (1.0 - tint.w) + tint.rgb;
}

// A floor and the wall a few metres above share the same cloud column.
// Spend those taps on the donor's shadow footprint instead: both ends
// of a line parallel to the sill, each at its own light-space depth.
fn bwFloorBeam(p: vec3f, side: vec2f) -> f32 {
  let m = g.sunVP[1];
  let q = (m * vec4f(p + vec3f(0, 0.24, 0), 1)).xyz;
  let span = (m * vec4f(side.x, 0, side.y, 0)).xyz;
  if (any(abs(q.xy) + abs(span.xy) >= vec2f(1)) || q.z <= 0.0 || q.z >= 1.0) { return 0.0; }
  let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
  let offset = span.xy * vec2f(0.5, -0.5);
  let left = textureSampleCompareLevel(shadowMap, shadowCmp, uv - offset, 1, q.z - span.z);
  if (all(side == vec2f(0))) { return left; }
  return 0.5 * (left + textureSampleCompareLevel(shadowMap, shadowCmp, uv + offset, 1, q.z + span.z));
}

// Hulls and quay faces see the water on their air side, not an imaginary
// strip of asphalt. Probe the same free surface from both cameras so the
// reflected underside keeps its local return even beyond the shelter grid.
fn bwShoreReturn(p: vec3f, normal: vec3f, state: texture_2d_array<u32>) {
  let height = p.y - g.tide.x;
  if (height < 0.0 || height >= 8.0 || normal.y >= 0.12) { return; }
  let xz = p.xz + normal.xz * min(1.6, 0.33 + 0.48 * height);
  let column = bwFloodAt(xz);
  if (p.y < column.x || !bwOverWater(xz, state, column)) { return; }
  bwShelter.water = (1.0 - smoothstep(1.0, 8.0, height)) * (1.0 - smoothstep(0.0, 0.12, normal.y));
  if (g.sun.w > 0.0 && g.sun.y > 0.0) {
    bwShelter.beam = bwFloorBeam(vec3f(xz.x, column.x, xz.y), vec2f(-normal.z, normal.x) * 0.63);
  }
}

fn bwSurvey(p: vec3f, normal: vec3f, state: texture_2d_array<u32>, sampleSky: bool) {
  bwShelter.plane = normal;
  let grid = bwSurveyGrid(p);
  if (bwShelter.weight == 0.0) {
    bwShoreReturn(p, normal, state);
    return;
  }
  // Cross the quantised face plus the half-column expansion of thin
  // walls. On a floor this is only 45 cm, not several metres of lift.
  let offset = dot(abs(normal), bwCell) + 0.025;
  var q = grid + normal * offset / bwCell;
  var n = normal;
  if (normal.y < 0.12) {
    // Under a slab look straight down. A wall sees a smaller patch of
    // floor, out on its air side. Never use the sea or the zero-height
    // extension of the chart as a sunlit pavement.
    let down = smoothstep(0.0, 0.86, -normal.y);
    let foot = mix(q.xz, grid.xz, down);
    let xz = p.xz + (foot - grid.xz) * bwCell.xz;
    let top = bwFloorTop(vec3f(foot.x, grid.y - 1.0, foot.y));
    let tile = (xz - g.terrain.xy) / g.terrain.z;
    var gap = (grid.y - f32(top)) * bwCell.y;
    if (top == 0u) {
      bwShoreReturn(p, normal, state);
      gap = 0.0;
      if (bwShelter.water == 0.0 && all(tile >= vec2f(0)) && all(tile <= vec2f(textureDimensions(groundTex) - 1u))) {
        let height = p.y - groundAt(xz);
        if (height > 0.28 && height < 10.2 && height < grid.y * bwCell.y &&
            !bwOverWater(xz, state, bwFloodAt(xz))) { gap = height; }
      }
    }
    if (gap > 0.28 && gap < 10.2) {
      let donor = vec3f(xz.x, p.y - gap, xz.y);
      if (top == 0u) { bwShelter.donor = bwLandTint(tile, state); }
      else { bwShelter.donor = bwTopTint(donor); }
      // The near patch occupies more of a wall's lower hemisphere at
      // the base. Retain the wide street lobe as the wall rises away.
      let footprint = mix(0.78, 1.0, down) * (1.0 - smoothstep(0.0, 0.12, normal.y));
      bwShelter.support = footprint * smoothstep(0.28, 0.98, gap) *
                          (1.0 - smoothstep(2.4 + 4.4 * down, 10.2, gap));
      if (g.sun.w > 0.0 && g.sun.y > 0.0) {
        let side = vec2f(-normal.z, normal.x) * min(1.35, 0.24 + 0.21 * gap);
        bwShelter.beam = bwFloorBeam(donor, side);
      }
      // A deck's top is already the first free bit above its quantised
      // thickness. Swing the return toward the floor as the lip turns over.
      let airY = select(grid.y - gap / bwCell.y + 1.0, f32(top), top != 0u);
      q = mix(q, vec3f(foot.x, airY, foot.y), down);
    }
    n = normalize(mix(n, vec3f(0, 1, 0), down));
  }
  if (sampleSky) { bwShelter.opening = bwOpening(q, n, g.climate.z > 0.0 && normal.y > -0.1); }
}

// Each aperture has already been integrated against the intervening city.
// Filter on the receiver's air side; a wall halfway to a contributing
// probe must not bleed the adjacent arcade through its back face.
fn bwStreetTier(base: vec2u, f: vec2f, tier: u32, receiver: vec3f) -> vec3f {
  let weights = bwWeights(f);
  let origin = bwPracticalOrigin();
  var sum = vec3f(0);
  for (var j = 0u; j < 4u; j++) {
    let cell = base + vec2u(j & 1u, j >> 1u);
    let word = bwCover[bwPracticalIndex(cell, tier)];
    if (word == 0u) { continue; }
    let xz = origin + vec2f(cell) * bwPitch;
    let probe = vec3f(xz.x, 1.10 + 3.4 * f32(tier), xz.y);
    // A binary test here would enlarge each column edge to a 1.5 m
    // stair step. Filter visibility, not occupancy or the packed colour.
    let mid = (0.5 * (probe + receiver) - bwCoverOrigin()) / bwCell;
    let chart = mid.xz - 0.5;
    let at = u32(chart.x) + 256u * u32(chart.y) + (u32(mid.y) >> 5u) * 65536u;
    let blocked = bwCoverQuad(at) & vec4u(1u << (u32(mid.y) & 31u));
    let through = dot(bwWeights(chart), select(vec4f(0), vec4f(1), blocked == vec4u(0u)));
    sum += vec3f(bwUnpackSpill(word)) * (weights[j] * through);
  }
  return sum * (1.0 / 512.0);
}

fn bwStreetSpill(p: vec3f, n: vec3f) -> vec3f {
  let extent = abs(p.xz - g.focus.xz);
  let edge = 1.0 - smoothstep(64.0, 75.0, max(extent.x, extent.y));
  let height = smoothstep(-1.6, 0.0, p.y) * (1.0 - smoothstep(7.9, 10.2, p.y));
  if (edge * height * bwShelter.weight == 0.0) { return vec3f(0); }
  let receiver = p + vec3f(0.88, 0.45, 0.88) * n;
  let grid = (receiver.xz - bwPracticalOrigin()) / bwPitch;
  let base = vec2u(grid);
  let f = fract(grid);
  let tier = clamp((receiver.y - 1.10) / 3.4, 0.0, 2.0);
  var spill = bwStreetTier(base, f, u32(tier), receiver);
  if (fract(tier) > 0.0) {
    let upper = bwStreetTier(base, f, u32(tier) + 1u, receiver);
    spill = mix(spill, upper, fract(tier));
  }
  // The batwing is down-firing. As the face turns under, replace its
  // direct share by a single reflection from the supporting stock. A
  // dark carriageway and a white arcade floor cannot return equal flux.
  let paving = vec3f(0.136, 0.119, 0.103);
  let stock = mix(paving, bwShelter.donor, bwShelter.support);
  let projected = mix(vec3f(0.67 + 0.33 * max(0.0, n.y)), stock, max(0.0, -n.y));
  return spill * projected * (edge * height * bwShelter.weight);
}

// Keep the winning light-space sample for receivers that need a normal.
// The coverage-only paths need no extra fetches.
struct BwReflection {
  coverage: f32,
  height: f32,
  travel: f32,
  depth: f32,
  texel: vec2i,
}

// Trace the sun-visible geometry shell, not the active HDR/depth targets.
// A depth residual in orthographic light space is a signed distance along
// the sun ray. A widening cone covers the growing gap between samples without
// treating the entire shadow volume behind a distant blocker as a solid object.
fn bwReflectionHit(p: vec3f, ray: vec3f, range: f32) -> BwReflection {
  var hit: BwReflection;
  let nearField = 1.0 - smoothstep(235.0, 440.0, range);
  if (nearField == 0.0) { return hit; }
  let m = g.sunVP[1];
  let origin = (m * vec4f(p, 1.0)).xyz;
  let direction = (m * vec4f(ray, 0.0)).xyz;
  let dz = -dot(vec3f(m[0].z, m[1].z, m[2].z), g.sun.xyz);
  let metres = 1.0 / max(0.000001, dz);
  for (var i = 1; i <= 13; i++) {
    let t = 0.91 * f32(i * i);
    let q = origin + t * direction;
    let edge = max(abs(q.x), abs(q.y));
    if (edge >= 1.0) {
      // A straight ray can enter the map once, but cannot re-enter.
      if (any((abs(q.xy) >= vec2f(1)) & (q.xy * direction.xy >= vec2f(0)))) { break; }
      continue;
    }
    let pixel = (q.xy * vec2f(0.5, -0.5) + 0.5) * g.terrain.w;
    let depth = textureLoad(shadowMap, vec2i(pixel), 1, 0);
    let delta = (q.z - depth) * metres;
    let height = p.y + ray.y * t + delta * g.sun.y;
    let radius = 0.58 + 0.96 * f32(i);
    let confidence = (1.0 - smoothstep(0.15 * radius, radius, abs(delta))) *
                     smoothstep(-2.0, -0.5, height) * (1.0 - smoothstep(0.88, 1.0, edge));
    if (confidence > hit.coverage && depth < 1.0) {
      hit = BwReflection(confidence, height, t, depth, vec2i(pixel));
      if (confidence >= 0.985) { break; }
    }
  }
  hit.coverage *= nearField;
  return hit;
}

// GGX / height-correlated Smith. Integrate the angular footprint of the
// 0.53 degree disc and pixel in half-vector space; a cloud deck broadens
// the incident cone. The NDF and Lambert terms share the same 1/pi.
fn bwSolarLobe(nh: f32, nl: f32, nv: f32, alpha: f32) -> f32 {
  let pixel = 2.0 * g.fwd.w / g.screen.y;
  let a2 = alpha * alpha + 0.25 * (0.0000216 + pixel * pixel + 0.004 * g.climate.z);
  let d = (1.0 - nh * nh) + nh * nh * a2;
  let distribution = a2 / (d * d);
  let viewMask = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let lightMask = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  let response = (0.5 * nl * 0.31830989) * distribution / (viewMask + lightMask);
  // A polished mirror cannot return more than the sky disc's radiance.
  // Bound the lobe before applying Fresnel, never the composite HDR pixel.
  let disc = mix(12.0, 5.4, g.climate.y);
  let ratio = response / disc;
  return response * inverseSqrt(1.0 + ratio * ratio);
}

// Analytic split-sum fit for GGX environment reflectance. Integrate the
// grazing Fresnel tail over the lobe rather than painting a rim on scales.
fn bwEnvReflectance(f0: vec3f, nv: f32, rough: f32) -> vec3f {
  let c = vec4f(1.0, 0.0425, 1.04, -0.04) - rough * vec4f(1.0, 0.0275, 0.572, -0.022);
  let a = min(c.x * c.x, exp2(-9.28 * nv)) * c.x + c.y;
  let ab = vec2f(-1.04, 1.04) * a + c.zw;
  return saturate(f0 * ab.x + ab.y);
}

// A glazed finish supplies its traced coating separately from powered
// rooms. The trace already includes roofline occlusion. Other invocations
// (including land and skin) start with a zero coating.
var<private> bwCoatImage: vec3f;

// The six cosine lobes occupy disjoint slabs of a single trilinear atlas.
// Bias into the air side; never interpolate through another slab or wrap
// the periodic material sampler around the edge of the neighbourhood.
fn bwSurveyPoint(p: vec3f, n: vec3f) -> vec3f {
  let cell = (p + n * 2.65 - bwProbeOrigin()) / bwProbePitch + vec3f(0, 0.25, 0);
  return clamp(cell, vec3f(0.5), bwProbeSize - 0.5) / bwProbeSize;
}

fn bwProbeLobes(uvw: vec3f, n: vec3f) -> vec4f {
  let slab = vec3f(0, 2, 4) + select(vec3f(0), vec3f(1), n < vec3f(0));
  let v = (uvw.y + slab) / 6.0;
  var x: vec4f;
  var y: vec4f;
  var z: vec4f;
  if (n.x != 0.0) { x = textureSampleLevel(bwProbes, tileSampler, vec3f(uvw.x, v.x, uvw.z), 0.0); }
  if (n.y != 0.0) { y = textureSampleLevel(bwProbes, tileSampler, vec3f(uvw.x, v.y, uvw.z), 0.0); }
  if (n.z != 0.0) { z = textureSampleLevel(bwProbes, tileSampler, vec3f(uvw.x, v.z, uvw.z), 0.0); }
  // Preserve the projected area of the two hemispheres. Squaring the
  // elevation flattens a brow and its underside to nearly the same value.
  // (1 - |y|) / (x² + z²) = 1 / (1 + |y|), including the polar limit.
  let elevation = abs(n.y);
  let horizontal = n.xz * n.xz / (1.0 + elevation);
  // Negative Y sees no sky; the stored alpha contains light masks.
  let vertical = vec4f(y.rgb, select(0.0, y.w, n.y >= 0.0));
  return x * horizontal.x + vertical * elevation + z * horizontal.y;
}

fn bwNeighbourhood(p: vec3f, n: vec3f) -> vec4f {
  return bwProbeLobes(bwSurveyPoint(p, n), n);
}

fn bwProbeReach(p: vec3f) -> f32 {
  let reach = abs(p.xz - g.focus.xz);
  return (1.0 - smoothstep(67.0, 86.0, max(reach.x, reach.y)))
       * (1.0 - smoothstep(88.0, 105.0, p.y));
}

// The cornea has its own image, iris and moving aperture. Supply just
// the exposure of that aperture, not a second specular image. Compare
// the projected field with an open street in the same light. A brow
// blocking the key need not also obscure a bright wall across the road.
fn bwSkyAccess(p: vec3f, n: vec3f, visibility: f32) -> f32 {
  let wide = bwCascadeAccess(p, n, visibility);
  let inside = bwProbeReach(p);
  if (inside == 0.0) { return wide; }
  let transmission = bwSunTransmission(p);
  let sky = bwDiffuseVault(transmission);
  let beam = g.sunlight.rgb * (g.sun.w * transmission * max(0.0, g.sun.y) * 0.31831);
  let ground = vec3f(0.136, 0.119, 0.103) * (sky + beam);
  let reference = mix(ground, sky, 0.5 + 0.5 * n.y);
  let field = bwNeighbourhood(p, n);
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let aperture = saturate(dot(field.rgb, luma) / max(0.0001, dot(reference, luma)));
  return mix(wide, aperture, 0.86 * inside);
}

fn bwLightSurface(p: vec3f, n: vec3f, v: vec3f, albedo: vec3f, roughness: f32,
                  metallic: f32, emissive: vec3f, fractured: bool, scales: bool) -> BwScene {
  let nl = saturate(dot(n, g.sun.xyz));
  let nv = clamp(dot(n, v), 0.001, 1.0);
  let reflection = reflect(-v, n);
  let range = distance(g.eye.xyz, p);
  // The finish already resolves porosity, standing film and surface slope.
  // Do not polish a second, unrelated set of puddles over that material.
  let r = clamp(roughness, 0.045, 1.0);

  let f0 = mix(vec3f(0.04), saturate(albedo), metallic);
  let diffuse = albedo * (1.0 - metallic);
  let alpha = r * r;
  let transmitted = bwSunTransmission(p);
  let sun = g.sunlight.rgb * (g.sun.w * transmitted);
  var visibility = 0.0;
  var direct = vec3f(0.0);
  if (nl > 0.0 && g.sun.w > 0.0) {
    visibility = bwGeometryVisibility(p, n);
    if (visibility > 0.0) {
      let sum = g.sun.xyz + v;
      let h = sum * inverseSqrt(max(0.000001, dot(sum, sum)));
      let nh = saturate(dot(n, h));
      let vh = saturate(dot(v, h));
      let f = f0 + (1.0 - f0) * bwPow5(1.0 - vh);
      let specular = bwSolarLobe(nh, nl, nv, alpha);
      direct = sun * visibility * (diffuse * (1.0 - f) * (nl * 0.31830989) + f * specular);
    }
  }

  // Two diffuse hemispheres in irradiance / pi. The lower one is mean
  // paving reflectance times incoming diffuse and projected beam, not a
  // second key. Nearby coloured interchange is resolved by transport.
  if (scales) { bwBodySky(p, n); }
  var wide = 1.0;
  if (bwShelter.weight < 1.0) { wide = bwCascadeAccess(p, n, visibility); }
  let opening = bwShelter.opening;
  let access = mix(wide, opening, bwShelter.weight);
  let vault = bwDiffuseVault(transmitted);
  // A blocked solid angle sees diffuse masonry instead of a sky image.
  // A partly open bay gets one reflection; a deep return needs two.
  // Neither term borrows energy from the beam, lamps or emissive trim.
  let returned = (1.0 - opening) * mix(0.0529, 0.23, opening);
  let indirect = vault * (bwShelter.weight * returned);
  // Redistribute the diffuse aureole around the key azimuth. This
  // first harmonic integrates to zero on every ring of the vault; the
  // horizontal donor below sees the unchanged hemispherical average.
  let tilt = dot(n.xz, g.sun.xz) * transmitted *
             (0.32 + 0.16 * g.climate.w - 0.23 * g.climate.z - 0.11 * g.climate.y);
  let upper = vault * (1.0 + tilt * g.sunlight.rgb);
  let sky = upper * access + indirect;
  let pavement = vec3f(0.136, 0.119, 0.103) * (1.0 - 0.28 * g.climate.z);
  let projection = 0.31830989 * max(0.0, g.sun.y);
  let street = pavement * (vault * wide + sun * (projection * wide * wide));
  let room = vault * (opening + returned);
  let beam = sun * (projection * bwShelter.beam);
  let floorLight = bwShelter.donor * (room + beam);
  let lower = mix(pavement * room, floorLight, bwShelter.support);
  var ground = select(mix(street, lower, bwShelter.weight), street, scales);
  if (bwShelter.water > 0.0) {
    // Broad return only: hemispherical dielectric reflection plus the
    // transmitted, blue-green column. The mirror owns the sharp glints.
    // The water sees the upper hemisphere, not the side-facing lobe
    // of the hull. Its beam visibility was sampled out on the surface.
    let waterSky = (0.34 * g.zenith.rgb + 0.073 * g.horizon.rgb + bwCloudFill(transmitted)) * access;
    let column = vec3f(0.023, 0.046, 0.063) * (waterSky + beam);
    ground = mix(ground, 0.066 * sky + column, bwShelter.water);
  }
  var skyView = saturate(0.5 + 0.5 * n.y);
  if (fractured) {
    // A rough broken lip admits a wider range of incident elevations.
    skyView = mix(skyView, 0.5, 0.25 * smoothstep(-0.95, -0.25, n.y));
  }
  var ambient = mix(ground, sky, skyView);
  // Continue the open part of the survey's cardinal lobe beyond the
  // lattice. Its upper half carries 0.5 * 0.2779263 of a vertical
  // receiver's flux. Replace that share of the vault, never add a key
  // or light an enclosed room through a measured wall.
  var band = vec3f(0);
  if (g.climate.y == 0.0 && abs(n.y) < 1.0 && (scales || access > 0.0)) {
    let slot = 0.13896315 * (1.0 - abs(n.y));
    band = (bwLowWindow(p, n.xz) - upper) * slot;
    ambient += band * access;
  }
  // At arm's length the fine shelter mask still decides if the receiver
  // is indoors. On moving armour it distinguishes an overhead floor from
  // a body casting its own long shadow across the sun cascade.
  let inside = bwProbeReach(p);
  var incident = vec4f(ambient, access);
  // A half-open threshold still receives the facing wall's radiosity.
  // Below, only the measured sky share is attenuated by its aperture.
  let survey = inside * select(0.58 * smoothstep(0.0, 0.76, access), 0.86, scales);
  var probe: vec3f;
  if (survey > 0.0) {
    probe = bwSurveyPoint(p, n);
    incident = bwProbeLobes(probe, n);
    // Remove only the sky that exceeds the finer opening, including
    // its share of the low strip. A lintel can block that strip without
    // hiding a sunlit opposite wall or the orange return from a fire below.
    let open = select(access, mix(1.0, opening, bwShelter.weight), scales);
    let projected = 0.5 + 0.5 * n.y;
    let missing = max(0.0, incident.w - open * projected);
    let blocked = vault * missing + band * (missing / max(0.001, projected));
    let localField = max(vec3f(0), incident.rgb - blocked);
    // Preserve a measured patch of sun under a slab. Its beam and tint
    // are resolved here, not six metres away. In shade, keep the wider
    // exchange with neighbouring rooms and transient light sources.
    let close = max(bwShelter.water, bwShelter.support * bwShelter.weight * bwShelter.beam);
    ambient = mix(ambient, localField, survey * (1.0 - close * (1.0 - skyView)));
    if (!scales) {
      let lowerBand = (1.0 - smoothstep(-0.48, 0.19, reflection.y)) * (1.0 - bwShelter.water);
      ground = mix(ground, localField, survey * lowerBand * (0.38 + 0.44 * r));
    }
  }

  // Prefilter the two sides of the horizon with the microfacet cone.
  // A wide lobe converges on the irradiance seen along the normal.
  let width = 0.075 + 0.78 * alpha;
  let skyline = smoothstep(-width, width, reflection.y);
  var env = ground;
  if (skyline > 0.0) {
    // A coarse dielectric integrates a large part of the vault, not
    // the radiance of a single bright point just above the horizon.
    // Leave the resolved image and the solar lobe to smoother coatings.
    let broadSky = smoothstep(0.08, 0.25, alpha);
    var field = sky;
    if (broadSky < 1.0) {
      let belt = mix(access, saturate(incident.w / max(0.3, skyView)), survey * alpha);
      field = mix(bwReflectedSky(p, reflection, 2.0 * alpha) * belt + indirect, sky, broadSky);
    }
    env = mix(ground, field, skyline);
  }
  if (scales && survey > 0.0) {
    // A tilted plate can reflect a sunlit facade or the warm pavement
    // even with its own normal in shadow. Integrate about the reflected
    // ray at the same air-side sample, on both sides of the horizon.
    let reflected = bwProbeLobes(probe, reflection);
    let broad = mix(0.38, 0.89, smoothstep(0.16, 0.62, r));
    let shelter = 1.0 - reflected.w * bwShelter.weight * (1.0 - opening);
    // The cosine probe sees a much wider swath of dark pavement than
    // the reflection of a wet scale just above the skyline. Recover
    // the exposed strip, retaining the measured sky fraction so an
    // opposing tower or overhang can still screen the reflection.
    let projected = 0.5 + 0.5 * reflection.y;
    let visible = saturate(reflected.w / max(0.08, projected));
    let strip = max(0.0, skyline - projected) * visible * (1.0 - g.climate.y);
    var image = reflected.rgb;
    if (strip > 0.0) {
      image += max(vec3f(0), bwLowWindow(p, reflection.xz) - ground) * strip;
    }
    env = mix(env, image * shelter, survey * broad);
  }
  if (!bwPlanar && g.climate.z > 0.0 && r < 0.63 && n.y > 0.82 && p.y < 0.4) {
    // Clip wet paving at real rooflines, including beyond the screen.
    let wet = (1.0 - smoothstep(0.30, 0.63, r)) * smoothstep(0.82, 0.98, n.y);
    let hit = bwReflectionHit(p + n * 0.29, reflection, range);
    // A steep mirror ray beneath a canopy also has to clear the
    // measured rain column, including roofs hidden from the key.
    let roof = bwShelter.cover * smoothstep(0.68, 0.98, reflection.y);
    env = mix(env, ground, wet * max(hit.coverage, roof));
  }
  let reflectance = bwEnvReflectance(f0, nv, r);
  let body = diffuse * (1.0 - reflectance);
  let fill = ambient * body + mix(env, ambient, alpha) * reflectance + bwCoatImage;
  let response = vec2f(max(body.r, max(body.g, body.b)), max(reflectance.r, max(reflectance.g, reflectance.b)));
  let local = bwLightResponse(p, n, reflection, r, g.climate.y, response, bwLightMask(p, r));
  var lamps = local.scatter * body + local.image * reflectance;
  if (g.gust.w > 0.0 && range < 128.0 && abs(p.y) < 7.0) {
    lamps += bwDippedLight(p, n, reflection, alpha, range, body, reflectance);
  }
  if (g.climate.y > 0.0 && p.y < 10.2) {
    lamps += bwStreetSpill(p, n) * body;
  }

  // Weight each source by its transmitted spectrum. In-scatter, lamps
  // and self-emission contribute to total luminance but not to either share.
  let lit = fill + direct + lamps + emissive;
  let haze = bwAirColumn(p, transmitted, true);
  let color = lit * haze.transmission + haze.inscatter;
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let weights = luma * haze.transmission / max(0.0000001, dot(color, luma));
  return bwPack(color, n, r, metallic, albedo, saturate(dot(fill, weights)), saturate(dot(direct, weights)));
}

fn bwShade(p: vec3f, n: vec3f, v: vec3f, albedo: vec3f, roughness: f32,
           metallic: f32, emissive: vec3f, fractured: bool) -> BwScene {
  if (!bwShelter.surveyed) {
    // The terrain is a height field. Offset vertically, without letting
    // the asphalt's perturbed normal move the probe through a wall.
    let q = bwSurveyGrid(p);
    if (bwShelter.weight > 0.0) {
      bwShelter.opening = bwOpening(q + vec3f(0, 1.06, 0), n, g.climate.z > 0.0);
    }
  }
  return bwLightSurface(p, n, v, albedo, roughness, metallic, emissive, fractured, false);
}

fn bwRecord(p: vec3f, n: vec3f, albedo: vec3f, roughness: f32, metallic: f32,
            emissive: vec3f, fractured: bool, seam: vec2f) -> BwReceiver {
  let z = dot(p - g.eye.xyz, g.fwd.xyz);
  let metres = quantizeToF16(z);
  let plane = vec2u(round(bwEncodePlane(bwShelter.plane) * BW_PLANE_STEPS));
  // Keep the signed octahedral components in normal, finite half patterns
  // (0x0400 .. 0x7bfe). A second half for z preserves shadow reprojection.
  let oct = bwEncodePlane(n) * 2.0 - 1.0;
  let code = vec2u(round(abs(oct) * BW_OCT_STEPS)) + 1024u + select(vec2u(0), vec2u(32768), oct < vec2f(0));
  let chart = vec4f(select(metres, -metres, fractured), (z - metres) * 512.0,
                    unpack2x16float(code.x | (code.y << 16u)));
  let stock = plane.x | (plane.y << 11u) | (u32(round(1023.0 * saturate(metallic))) << 22u);
  let mask = pack4x8unorm(vec4f(bwShelter.opening, bwShelter.cover, seam));
  let optics = vec4u(stock, bwPackEnergy(emissive), bwPackEnergy(bwCoatImage), mask);
  return BwReceiver(chart, optics, vec4f(albedo, -clamp(roughness, 0.045, 1.0)));
}

fn pbr(p: vec3f, n: vec3f, albedo: vec3f, roughness: f32, metallic: f32, emissive: vec3f) -> BwScene {
  return bwLightSurface(p, n, normalize(g.eye.xyz - p), albedo, roughness, metallic, emissive, false, true);
}

` +
  finishes
