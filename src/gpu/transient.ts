// The direct receiver and the first diffuse donor see the same emitters.
// All returns here are in the scene's irradiance / pi units.
export const transient = /* wgsl */ `
fn rgb(c: u32) -> vec3f {
  let s = unpack4x8unorm(c).bgr;
  return select(pow((s + 0.055) / 1.055, vec3f(2.4)), s / 12.92, s <= vec3f(0.04045));
}

// Radius bounds the pool, not the luminous body. The flame and wick
// records put that bound at 14 source widths. A disc of radius a at
// distance d subtends a projected fraction sin²(theta) = a²/(d²+a²).
// The night cutoff reveals its tail without changing the inverse square.
const BW_POOL_SPAN = 14.0;
fn bwSourceSine(x: f32) -> f32 {
  return inverseSqrt(1.0 + BW_POOL_SPAN * BW_POOL_SPAN * x);
}

fn bwPoolWindow(x: f32, night: f32) -> f32 {
  let edge = max(0.0, 1.0 - x * (1.0 - 0.6 * night));
  return edge * edge;
}

fn bwPool(x: f32, night: f32) -> f32 {
  let span = bwSourceSine(x);
  return bwPoolWindow(x, night) * span * span;
}

// A suspended parcel receives the pool over an area, not at a point.
// Broaden the apparent source by the transverse variance of a parabolic
// sphere (R²/7), keeping the numerator fixed. The far field and the
// zero-width limit then agree with bwPool, even for a very large flash.
fn bwParcelPool(d2: f32, radius: f32, width: f32) -> f32 {
  let a2 = radius * radius / (BW_POOL_SPAN * BW_POOL_SPAN);
  let reach = radius + 0.36 * width;
  return bwPoolWindow(d2 / (reach * reach), g.climate.y) * a2 / (a2 + d2 + width * width / 28.0);
}

fn bwPoolScatter(span: f32, incidence: f32) -> f32 {
  // Integrate a linear cosine across the apparent source diameter,
  // clipping at the receiver's horizon. Once the last edge disappears
  // the reverse face gets only the measured wall/floor return.
  let fringe = max(0.0, span - abs(incidence));
  let projected = max(0.0, incidence) * span + 0.25 * fringe * fringe;
  // A nearby diffuse receiver sees the flanks of the luminous volume,
  // not just its compact image. A diameter-tall mantle presents 4a²
  // beside the πa² disc. Mask it by the unfilled angular fraction on
  // both legs; it disappears at contact and beyond eight source radii.
  // Keep the same horizon, passage and material response for this light.
  let free = 1.0 - span * span;
  let side = 1.27324 * free * free * smoothstep(0.125, 0.31, span);
  return projected * span * (1.0 + side);
}

// Both legs use the same sub-cell clearance. Don't skip a whole inner
// partition to escape the end voxels of a large pool.
fn bwPoolPassage(receiver: vec3f, source: vec3f, direction: vec3f, radius: f32, d2: f32) -> f32 {
  // A bright, large source cannot buy a passage through the last wall
  // or floor. Bound the clearance in cells, including for steep paths.
  let clearance = min(0.32 + 0.012 * radius, 0.48 - 0.21 * abs(direction.y));
  let stop = source - direction * clearance;
  return mix(1.0, bwThrough(receiver, stop), smoothstep(1.69, 5.76, d2));
}

const BW_STROKE_RGB = vec3f(0.66, 0.78, 1.0);

// First moment of the visible line: integral of r ds / (r.r + a²)^(3/2).
// Clip to the receiving hemisphere *before* integration. The endpoint
// form stays finite beneath the contact, where the apparent angular span
// vanishes but the inverse-square integral along the channel does not.
fn bwStrokeMoment(p: vec3f, n: vec3f) -> vec3f {
  var a = g.bolt.xyz - p;
  var b = g.leader.xyz - p;
  let lo = dot(a, n);
  let hi = dot(b, n);
  if (max(lo, hi) <= 0.0) { return vec3f(0); }
  if (min(lo, hi) < 0.0) {
    let horizon = mix(a, b, lo / (lo - hi));
    if (lo < 0.0) { a = horizon; } else { b = horizon; }
  }
  // The six-metre core is shared with the strike footprint. By Cauchy,
  // the denominator is at least 2a² even for opposing endpoint vectors.
  let r = sqrt(vec2f(dot(a, a), dot(b, b)) + 36.0);
  let scale = 42.0 * g.bolt.w * length(b - a) / max(72.0, r.x * r.y + dot(a, b) + 36.0);
  return (a / r.x + b / r.y) * scale;
}

fn bwStrokeVisibility(p: vec3f, receiver: vec3f, direction: vec3f) -> f32 {
  let beam = bwBoltPoint(p) - p;
  let reach = min(23.0, sqrt(36.0 + dot(beam, beam)));
  return bwThrough(receiver, p + direction * reach);
}
`
