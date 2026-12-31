import { FAN_CODE, FEED_SIDE, FEED_STEP, MachineFinish, Material, UNPOWERED_GLASS } from '../core/scene'
import { STEP } from '../core/world'
import { signPower, signSurface } from './signage'

// Only powered, saturated red/green signal lenses have a standby circuit.
// The warm street reflectors, shop panels and orange kiln throats do not.
// Use the same output fraction for the lens, spill and virtual sea image.
export const lampSupply = /* wgsl */ `
fn bwLampSupply(xz: vec2f, tag: u32) -> f32 {
  let voltage = bwVoltage(xz);
  if (voltage >= 0.2) { return voltage; }
  let tint = unpack4x8unorm(tag).bgr;
  let red = tint.r > 3.0 * max(tint.g, tint.b);
  let green = tint.g > 2.4 * tint.r && tint.g > 1.32 * tint.b;
  return select(voltage, 0.2, red || green);
}
`

// Shared by the glass and the structural light survey. A suite's circuit
// belongs to its local sheet, not to a moving world-space cell or draw ID.
export const practicals = /* wgsl */ `
${lampSupply}

// Different ballasts strike at different voltages. Keep the cut-in fixed
// per tenant through a dip, even if the camera or the shadow map moves.
fn bwBallast(voltage: f32, trim: f32) -> f32 {
  let start = 0.16 + 0.46 * trim;
  return voltage * smoothstep(start, start + 0.22, voltage);
}

${signPower}

// Occupancy rank, dimmer, lamp family and cut-in. The same pair of
// lights owns the shade tracks and the room even in unpowered daylight.
fn bwLease(base: vec3f, count: u32, pane: u32) -> vec4f {
  let tint = vec3u(round(base * 255.0));
  let key = tint.r | (tint.g << 8u) | (tint.b << 16u) | (count << 24u);
  // A common feed per pair of lights; tenants on the same sheet are more
  // likely to have the same temperature than to have the same dimmer.
  let feed = key * 747796405u + 2891336453u;
  let suite = feed + (pane >> 1u) * 2246822519u;
  let word = ((suite >> ((suite >> 28u) + 4u)) ^ suite) * 277803737u;
  let unit = unpack4x8unorm(word ^ (word >> 22u));
  let tenant = unpack4x8unorm(feed);
  return vec4f(0.74 * unit.x + 0.26 * tenant.z, unit.y, 0.76 * tenant.w + 0.24 * unit.z, unit.w);
}

fn bwSuiteLamp(lease: vec4f, voltage: f32) -> vec3f {
  let night = g.climate.y > 0.0;
  let dim = 0.57 * g.climate.w + 0.43 * g.climate.z;
  let start = select(0.80 - 0.25 * dim, 0.52, night);
  let occupied = smoothstep(start - 0.04, start + 0.04, lease.x);
  let tungsten = vec3f(1.0, 0.35 + 0.36 * lease.z, 0.105 + 0.32 * lease.z);
  // Neutral task lighting through the cool solar-control film. Use the
  // same white point for the street spill as for the transmitted image.
  let lamp = mix(tungsten, vec3f(0.79, 0.92, 1.0), smoothstep(0.47, 0.91, lease.z));
  let power = (0.42 + 2.14 * lease.y * lease.y) * occupied * bwBallast(voltage, lease.w);
  return lamp * (power * select(0.25 + dim, 1.0, night));
}

fn bwCircuit(base: vec3f, count: u32, pane: u32, voltage: f32) -> vec3f {
  return bwSuiteLamp(bwLease(base, count, pane), voltage);
}

// Three 44 x 44 irradiance planes in the shelter's unused boundary rows.
// One tier fits into one row across eight pages. Snap the lattice, not
// the falloff, to keep illumination fixed during travel and reflection.
const bwPitch = 3.75;
fn bwPracticalOrigin() -> vec2f {
  return (floor(g.focus.xz / bwPitch) - 21.5) * bwPitch;
}

fn bwPracticalIndex(cell: vec2u, tier: u32) -> u32 {
  let index = cell.x + 44u * cell.y;
  let row = select(tier, 255u, tier == 2u);
  return (index & 255u) + row * 256u + (index >> 8u) * 65536u;
}

fn bwUnpackSpill(word: u32) -> vec3u {
  return vec3u(word, word >> 10u, word >> 20u) & vec3u(1023u);
}
`

export const finishes =
  practicals +
  /* wgsl */ `
// Capture once at the geometry fragment entry, before any cut or clip.
// Invert the UV Jacobian to recover metres and the two *oriented* sheet
// axes. Neither rolling a slab nor pitching a window through horizontal
// changes the grain, mullion spacing, room coordinates or surface relief.
struct BwFace {
  u: vec3f,
  v: vec3f,
  span: vec2f,
  pixel: vec2f,
}
var<private> bwFace: BwFace;
// geoSurface can replace span with the projection of the entire casting.
// Keep the actual facet lengths as well: the cut is often very oblique.
var<private> bwFacetSpan: vec2f;
// Cast section: fractional height, thickness in metres, signed cap,
// setback from the torn contour. Loose stones have no bonded courses.
var<private> bwSection: vec4f;
var<private> bwOxideBar: bool;

fn bwFaceGradients(p: vec3f, uv: vec2f) {
  let px = dpdx(p);
  let py = dpdy(p);
  let dx = dpdx(uv);
  let dy = dpdy(uv);
  let det = dx.x * dy.y - dx.y * dy.x;
  let inv = sign(det) / max(abs(det), 1e-14);
  let du = (px * dy.y - py * dx.y) * inv;
  let dv = (py * dx.x - px * dy.x) * inv;
  let span = max(vec2f(length(du), length(dv)), vec2f(0.0001));
  bwFacetSpan = span;
  bwFace = BwFace(du / span.x, dv / span.y, span, max(vec2f(0.00001), sqrt(dx * dx + dy * dy)));
}

fn bwBend(n: vec3f, slope: vec2f) -> vec3f {
  return normalize(n + bwFace.u * slope.x + bwFace.v * slope.y);
}

// Use one shared metric weather field on the wearing course, bridge deck
// and overlying paint. Filter at the projected ground footprint; a close
// pass resolves the aggregate, a long view only the broader discoloration.
fn bwBinder(xz: vec2f, footprint: f32) -> f32 {
  let weather = textureSampleLevel(maps, tileSampler, xz / 38.0, 5, log2(13.5 * footprint)).g;
  return clamp((weather - 0.533) * 3.9, -0.32, 0.27);
}

fn bwWear(xz: vec2f, footprint: f32) -> f32 {
  // The same hollows that still hold binder-dark water leave a pale
  // evaporite margin as they dry. Widen and dilute it over a distant pixel.
  let stain = bwBinder(xz, footprint);
  let width = 0.014 + 0.085 * footprint;
  let salt = (1.0 - smoothstep(0.0, width, abs(stain + 0.098))) * (0.014 / width);
  return 0.82 * stain + 0.19 * salt * (1.0 - g.climate.z) -
         0.087 * (1.0 - smoothstep(-0.28, -0.10, stain));
}

// Local water budget of the wearing course and its paint. A half-metre
// sample locates settled patches beneath both. Head is in mm relative to
// the high stones at storm supply (180/255), NOT a water-surface elevation.
// Pores darken first; only water above the grain tops carries a sharp image.
fn bwStreetFilm(xz: vec2f, pixel: f32, supply: f32, wear: f32, head: f32) -> vec2f {
  let sag = bwBinder(xz, max(0.56, pixel));
  let depth = head + 3.6 * (supply - 0.706) - 7.4 * sag - 1.65 * wear;
  let spread = 0.17 + 0.80 * saturate(2.0 * pixel);
  let soak = 0.21 + 0.63 * smoothstep(-1.56, -0.10, depth);
  return saturate(1.417 * supply) * vec2f(soak, smoothstep(-spread, spread, depth));
}

// Surviving paint, underlying binder and grain height. The solid inserts
// have zero paint coverage and supply their own porosity and relief.
var<private> bwPavement: vec3f;
// Measure the same footprint in the depth and colour passes without a UV
// derivative: box priming can reverse a chart and a bar spans two faces.
fn bwPaintGap(p: vec3f, line: bool) -> bool {
  let ray = p - g.eye.xyz;
  let z = dot(ray, g.fwd.xyz);
  let width = z * (2.0 * g.fwd.w / g.screen.y);
  let pixel = clamp(width * sqrt(z / max(0.08, abs(ray.y))), 0.001, 0.32);
  // Loss clusters on patches of spent binder, then follows individual
  // grains in the 11 m asphalt stock. Rain changes neither boundary.
  let binder = bwBinder(p.xz, pixel + 0.095);
  let grain = textureSampleLevel(maps, tileSampler, p.xz / 11.0, 1, log2(46.5 * pixel)).g - 0.331;
  let margin = select(0.165, 0.113, line) + 2.1 * grain - 1.4 * binder;
  let aa = 0.025 + 0.83 * pixel;
  bwPavement = vec3f(smoothstep(-aa, aa, margin), binder, grain);
  return margin <= -aa;
}

fn bwRepair(xz: vec2f, footprint: f32, wear: f32) -> f32 {
  // Scattered saw cuts with a thin bituminous seam. Inset each footprint
  // so no join is visible between adjacent random cells.
  let tile = xz / 13.0;
  if (footprint >= 1.8) { return 0.0; }
  let seed = bwHash2(floor(tile));
  if (seed < 0.47) { return 0.0; }
  let shift = fract(seed * vec2f(19.7, 71.1)) - 0.5;
  let halfSize = vec2f(0.65, 1.6) + fract(seed * vec2f(31.1, 8.3)) * vec2f(1.05, 2.6);
  let side = select(halfSize, halfSize.yx, seed > 0.74);
  let edge = abs(13.0 * (fract(tile) - 0.5) + shift * (10.0 - 2.0 * side)) - side;
  // The saw stays straight. A few centimetres of the old course ravel
  // outward; the hot seal floods the wider bites before it sets.
  let bite = saturate(0.32 - 1.65 * wear);
  let d = max(edge.x, edge.y) - 0.041 * bite;
  let aa = 0.009 + 0.56 * footprint;
  let seam = bwBand(d, 0.012 + 0.017 * bite, 2.0 * aa);
  let course = (1.0 - smoothstep(-aa, aa, d)) * (0.22 + 0.36 * fract(seed * 24.2));
  let gravel = bwBand(d - 0.067, 0.033, 2.0 * aa);
  return (course + seam * 0.63 - gravel * (0.06 + 0.23 * bite)) *
         (1.0 - smoothstep(0.46, 1.8, footprint));
}

struct BwFinish {
  color: vec3f,
  roughness: f32,
  metal: f32,
  glow: vec3f,
  slope: vec2f,
}

// Smoke-stained bays and charred stock carry the deposit in the baked
// pigment. Warm carbon black scatters like powder, not like blue gunmetal.
// Keep this response on the part, including in the reflected view.
fn bwCarbon(base: vec3f) -> f32 {
  let dark = 1.0 - smoothstep(0.026, 0.081, max(base.r, max(base.g, base.b)));
  return dark * saturate(0.5 + 160.0 * (base.r - base.b));
}

${signSurface}

// Mean unorm RGB of the six photographic swatches, in array-layer order.
// The map is a relative albedo: the mean swatch reproduces the authored
// color exactly. The +0.055 cancels the sRGB toe offset in the ratio.
const bwMeans = array<vec3f, 6>(
  vec3f(212.0, 204.0, 191.0), vec3f(84.0, 84.0, 86.0), vec3f(116.0, 85.0, 60.0),
  vec3f(156.0, 142.0, 130.0), vec3f(108.0, 102.0, 45.0), vec3f(140.0, 136.0, 133.0));
const bwRepeat = array<f32, 6>(5.5, 7.5, 3.8, 4.7, 6.0, 6.75);
const bwRough = array<f32, 6>(0.81, 0.86, 0.97, 0.91, 0.69, 0.77);

fn bwSwatch(st: vec2f, layer: u32, lod: f32) -> vec3f {
  let raw = textureSampleLevel(maps, tileSampler, st, i32(layer), lod).rgb;
  let relative = (raw + 0.055) / (bwMeans[layer] / 255.0 + 0.055);
  return pow(relative, vec3f(2.4));
}

// Signed RG slopes and B height from the same 2.5 m aggregate scan as
// the street. One filtered read replaces two neighbouring albedo taps;
// an inclusion can now catch light without being a bright paint fleck.
fn bwAggregate(q: vec2f, width: f32) -> vec3f {
  if (width >= 0.12 || bwPlanar) { return vec3f(0.0); }
  let stock = textureSampleLevel(maps, tileSampler, q / 2.5, 12, log2(204.8 * width)).rgb;
  return (stock - 0.502) * (1.0 - smoothstep(0.036, 0.12, width));
}

// A pair of opposed facets, filtered independently. Integrate both slopes
// into one pixel and the V retains its dark throat but no false highlight.
fn bwToolJoint(d: f32, pixel: f32, shoulder: f32) -> vec2f {
  let radius = 0.5 * shoulder;
  let slope = bwBand(d + radius, radius, pixel) - bwBand(d - radius, radius, pixel);
  return vec2f(bwBand(d, 0.27 * shoulder, pixel), slope);
}

// Raised footways, individual pavers and kerbs share the drainage field
// with the carriageway. Unlike the painted bars they also have a riser.
// Shear the scan down it instead of projecting the same texel to its foot.
fn bwPaving(p: vec3f, uv: vec2f, base: vec3f, footprint: f32) -> BwFinish {
  let wear = bwWear(p.xz, footprint);
  let span = bwFace.span;
  let pixel = span * bwFace.pixel;
  let width = max(footprint, 0.58 * max(pixel.x, pixel.y));
  let skew = vec2f(0.68, -0.74);
  let stone = bwAggregate(p.xz + p.y * skew, width);
  let relief = vec3f(stone.x, dot(stone.xy, skew), stone.y);
  var slope = vec2f(dot(relief, bwFace.u), dot(relief, bwFace.v));
  let pits = saturate(-5.6 * stone.z - 0.97 * wear);
  let castStone = smoothstep(0.065, 0.19, base.g);
  var joint = 0.0;
  var spall = 0.0;
  var polish = 0.0;
  var wick = 0.0;
  if (width < 0.25 && castStone > 0.0 && !bwPlanar) {
    // Keep the ends on the mesh boundaries. A long cast has intermediate
    // tooling at the quarter points; a single brick has only its perimeter.
    let resolved = castStone * (1.0 - smoothstep(0.076, 0.25, width));
    let pitch = select(1.0, 4.0, span.x > 1.8);
    let grid = uv * vec2f(pitch, 1.0);
    let station = round(grid);
    let d = (grid - station) * (span / vec2f(pitch, 1.0));
    let inner = station.x > 0.0 && station.x < pitch;
    let strength = select(1.0, smoothstep(2.1, 3.6, span.x), inner);
    let radius = 0.016 + 0.024 * pits;
    let end = bwToolJoint(d.x, pixel.x, radius) * strength;
    let nose = bwToolJoint(d.y, pixel.y, radius);
    let rim = vec2f(bwBand(d.x, 0.058, pixel.x) * strength, bwBand(d.y, 0.058, pixel.y));
    let lip = max(rim.x, rim.y) * resolved;
    joint = max(end.x, nose.x) * resolved;
    spall = lip * pits;
    polish = lip * saturate(0.66 + 2.7 * stone.z + wear) * (1.0 - joint);
    // On the upright return the sheltered toe collects silt instead
    // of polishing like the tread. End that line at the actual bevel.
    let toe = saturate(bwFace.v.y) * bwBand(uv.y * span.y, 0.032 + 0.024 * pits, pixel.y) * resolved;
    wick = max(toe, lip * saturate(0.34 + 1.7 * pits - 1.2 * wear));
    polish *= 1.0 - toe;
    slope += (0.38 + 0.29 * pits) * resolved * vec2f(end.y, nose.y);
  }
  // High stones break through the film, a porous edge wicks it up,
  // and an open slot drains it before it can carry a sky image.
  bwPavement = vec3f(0.0, wear, stone.z - 0.14 * wick + 0.41 * joint);
  let paste = max(0.29, 0.96 + 0.38 * wear + 1.54 * stone.z - 0.22 * pits);
  let tone = paste * (1.0 + 0.23 * polish - 0.29 * wick - 0.59 * joint);
  let color = mix(base * tone, base * vec3f(0.69, 0.65, 0.57), 0.58 * spall);
  let rough = 0.72 + 0.18 * wear + 0.15 * pits - 0.23 * polish + 0.14 * joint;
  return BwFinish(color, rough, 0.0, vec3f(0.0), slope);
}

// Exact box-filtered coverage of a periodic stripe, including subpixel
// mullions and skyline windows covering less than one pixel per storey.
fn bwStripe(q: f32, width: f32, footprint: f32) -> f32 {
  let bounds = q + 0.5 * width + vec2f(-0.5, 0.5) * footprint;
  let integral = floor(bounds) * width + min(fract(bounds), vec2f(width));
  return clamp((integral.y - integral.x) / footprint, 0.0, 1.0);
}

// The compacted pale base, iron-rich lower fill and shell lens stay put
// when a cut deepens. Filter each contact along the vertical pixel span.
fn bwBedTint(y: f32, broad: f32, grit: f32, vertical: f32) -> vec3f {
  let depth = -y + 0.54 * broad + 0.13 * grit;
  let base = bwBand(depth - 0.42, 0.155, vertical + 0.14);
  let clay = smoothstep(0.67 - 0.5 * vertical, 1.14 + 0.5 * vertical, depth);
  let shell = bwBand(depth - 1.63 + 0.28 * broad, 0.096, vertical + 0.11);
  let deep = smoothstep(2.0 - 0.5 * vertical, 2.55 + 0.5 * vertical, depth);
  let matrix = mix(vec3f(1.06, 1.05, 0.98), vec3f(0.91, 0.78, 0.69), clay);
  return mix(matrix, vec3f(0.78, 0.88, 0.95), deep) +
         vec3f(0.11, 0.19, 0.24) * base + vec3f(0.23, 0.29, 0.31) * shell;
}

// Only on connected shore. Saturated pores below the drying front,
// then a narrow, broken mineral residue at the limit of capillary rise.
fn bwBankWash(height: f32, sand: f32, grit: f32, vertical: f32) -> vec2f {
  let margin = height - (0.19 + 1.32 * g.tide.y + 0.29 * sand) + 0.23 * grit;
  let damp = 1.0 - smoothstep(-0.22 - 0.5 * vertical, 0.13 + 0.5 * vertical, margin);
  let salt = bwBand(margin - 0.09, 0.059, vertical + 0.083) * saturate(0.65 - grit);
  return vec2f(damp, salt);
}

// The coarse aggregate mip is a district-scale exposure field, not dirt
// painted on the surface. Its 16 m cells span several bays and its slow
// vertical drift keeps adjacent storeys together. Only the finish lifetime
// varies at this scale; cuts, runs and repairs stay on the local sheet.
fn bwExposure(p: vec3f, batch: f32) -> f32 {
  let district = (p.xz + p.y * vec2f(0.24, -0.36)) / 256.0;
  let field = textureSampleLevel(maps, tileSampler, district, 3, 5.0).g;
  return saturate(0.47 + 14.0 * (0.557 - field) + 0.38 * (batch - 0.5) + 0.24 * bwShelter.water);
}

fn bwFaceDetail(footprint: f32) -> f32 {
  if (bwPlanar) { return 0.0; }
  return (1.0 - smoothstep(0.13, 0.46, footprint)) *
         (1.0 - smoothstep(0.21, 0.84, max(bwFace.pixel.x, bwFace.pixel.y)));
}

// Only the incoming rain turns with the wind. The head, foot, joints and
// mineral deposits below are all measured on the original cast face.
fn bwDrivingRain(normal: vec3f) -> f32 {
  if (g.climate.z == 0.0) { return 0.0; }
  let wind = g.wind.xz;
  let impact = saturate(-dot(normal.xz, wind) * inverseSqrt(16.0 + dot(wind, wind)));
  return g.climate.z * bwRainAccess() * (0.14 + 0.86 * impact);
}

fn bwFacing(p: vec3f, uv: vec2f, base: vec3f, layer: u32, batch: vec2f,
            footprint: f32, detail: f32) -> BwFinish {
  let span = bwFace.span;
  let stone = layer == ${Material.Ruin}u;
  let finished = smoothstep(0.22, 0.57, base.g) * smoothstep(0.35, 1.65, max(span.x, span.y));
  // Unfinished stock only needs the district survey to resolve its
  // pores or take up rain. A dry, integrated cut is the stock itself.
  if (detail == 0.0 && finished == 0.0 && g.climate.z == 0.0) {
    return BwFinish(base, bwRough[layer], 0.0, vec3f(0), vec2f(0));
  }
  let shade = bwShelter.weight * (1.0 - bwShelter.opening);
  // A drop of render ages together over several floors but not over
  // the full frontage. The projecting slab edges take more of the wash
  // than the piers. Keep this contrast past the last resolved sill.
  let age = bwExposure(p * vec3f(2.35, 0.64, 2.35), batch.x);
  let spent = smoothstep(0.15, 0.90, age + 0.12 * shade);
  let shell = mix(vec3f(0.56, 0.64, 0.68), vec3f(0.76, 0.61, 0.46), batch.y);
  let chalk = mix(vec3f(1.02, 1.04, 1.06), shell, spent);
  let normal = cross(bwFace.u, bwFace.v);
  let wall = saturate(1.0 - normal.y * normal.y);
  let fascia = wall * smoothstep(1.3, 3.0, span.x / span.y);
  let washLoss = fascia * (0.055 + 0.29 * spent + 0.12 * shade);
  let rain = bwDrivingRain(normal) * wall;
  var color = base * mix(vec3f(1.0), chalk * (1.0 - washLoss), finished);
  var rough = mix(bwRough[layer], 0.48 + 0.38 * spent + 0.21 * washLoss, finished);
  var slope = vec2f(0.0);
  var wet = rain * (0.35 + 0.32 * spent);
  if (detail > 0.0) {
    let q = (uv - 0.5) * span;
    let pixel = bwFace.pixel * span;
    let rim = 0.5 * span - abs(q);
    let rise = uv.y * span.y;
    let fall = (1.0 - uv.y) * span.y;
    // Cut the long dimension into whole facing units: long lintels have
    // upright joints, dressed piers have beds. No sliver at either end.
    let units = span * vec2f(0.47, 0.71);
    let upright = units.x > units.y;
    let count = max(1.0, floor(max(units.x, units.y) + 0.45));
    let chart = select(uv.y, uv.x, upright) * count;
    let pitch = select(span.y, span.x, upright) / count;
    let d = (fract(chart + 0.5) - 0.5) * pitch;
    let width = select(pixel.y, pixel.x, upright);
    let clad = wall * smoothstep(0.24, 0.57, min(span.x, span.y)) *
               smoothstep(0.86, 1.84, max(span.x, span.y));
    let tread = select(0.0, 1.0 - wall, normal.y > 0.0) * smoothstep(0.36, 0.85, min(span.x, span.y));
    let tooling = bwToolJoint(d, width, 0.034);
    let seal = tooling.x * (clad + 0.81 * tread);
    let bevel = tooling.y * (clad + tread);

    // A new piece exposes a different cut of the same stock. Use the
    // linear tangent of its swatch response; the dressed face shows only
    // a little of this contrast, unlike a fresh fracture.
    let fine = 1.0 - smoothstep(0.072, 0.18, footprint);
    var grit = 0.0;
    var grain = vec3f(0.0);
    if (fine > 0.0) {
      let piece = floor(min(chart, count - 0.0001));
      let scale = select(0.27, 0.21, stone);
      let st = q * scale + batch + piece * vec2f(0.417, 0.681);
      let lod = log2(512.0 * scale * footprint);
      let center = textureSampleLevel(maps, tileSampler, st, i32(layer), lod).g;
      let mean = bwMeans[layer].g / 255.0;
      let gain = select(2.81, 1.07 - 0.57 * finished, stone);
      grit = clamp((center - mean) * gain, -0.52, 0.34) * fine;
      grain = bwAggregate(q + 2.5 * batch.yx, footprint);
      slope = grain.xy * (0.36 + 0.31 * spent);
    }

    // The wetting front runs down from the exposed head, fastest beside
    // the joint shoulders. Broad runs survive longer than the narrow drip
    // off the lip. Filter along each axis, including on a grazing wall.
    let wash = vec2f(q.x * 0.164 + 0.003 * fall, q.y * 0.031) + batch.yx;
    let lod = max(1.25, log2(max(84.0 * pixel.x, 16.0 * pixel.y)));
    let binder = textureSampleLevel(maps, tileSampler, wash, 5, lod).g;
    let pores = clamp((0.533 - binder) * 13.5 - 0.66 * grit, -0.55, 0.75);
    let joint = clad * (1.0 - smoothstep(0.0, 0.16 + width, abs(d)));
    let head = 1.0 - smoothstep(0.0, 0.31 + footprint, fall);
    let foot = 1.0 - smoothstep(0.0, 0.24 + footprint, rise);
    let edge = min(rim.x, rim.y);
    let arris = 1.0 - smoothstep(0.0, 0.074 + footprint, edge);
    let absorb = saturate(0.31 + pores + 0.35 * spent);
    let shoulder = select(rim.x, abs(d), upright) - (0.058 + 0.026 * pores + 0.012 * fall);
    let drip = bwBand(shoulder, 0.021, pixel.x + 0.012);
    let reach = 0.15 + 1.24 * absorb * absorb + 0.42 * joint;
    let run = (1.0 - smoothstep(0.04, reach, fall)) * (0.32 + 0.68 * spent);
    let ingress = wall * (run * (0.48 + 0.58 * drip) + head * (0.24 + 0.53 * joint) +
                          0.65 * foot + 0.31 * joint);
    let under = saturate(-normal.y) * (0.23 + 0.32 * arris + 0.23 * shade);
    let soil = min(1.32, absorb * (ingress + under));
    // Salt precipitates just above the drying front; an open pore at
    // an arris instead loses its lime and shows the rough bed beneath.
    let front = rise - (0.092 + 0.082 * absorb + 0.048 * joint);
    let salt = bwBand(front, 0.019, pixel.y + 0.016) * wall * absorb * (1.0 - rain);
    let pit = smoothstep(0.14, 0.43, -grit - 1.37 * grain.z);
    let loss = max(arris, 0.61 * joint) * smoothstep(0.21, 0.58, pores - grit + 0.11 * spent + 0.47 * pit);
    let throat = fascia * clad;
    let cut = rise - 0.093;
    let groove = throat * bwBand(cut, 0.022, pixel.y);
    let lip = throat * bwBand(cut - 0.043, 0.019, pixel.y);
    // The high-pass residual of the fissure scan retains fine forks
    // without stamping tyre tracks on the wall. Confine shrinkage to
    // older facing pieces and stop the line at a sealed joint.
    var crack = 0.0;
    if (clad > 0.0 && footprint < 0.055 && spent > 0.31) {
      let origin = batch + floor(chart) * vec2f(0.41, 0.73);
      let st = mat2x2f(0.23, 0.085, -0.085, 0.23) * q + origin;
      let split = textureSampleLevel(maps, tileSampler, st, 13, log2(126.0 * footprint)).rb;
      crack = smoothstep(0.065, 0.162, split.y - split.x) * smoothstep(0.31, 0.86, spent) *
              (1.0 - seal) * clad;
    }
    let patina = (0.095 + 0.17 * spent) * pores + (0.24 + 0.23 * spent) * soil;
    color *= (1.0 - vec3f(0.81, 0.94, 1.0) * (patina * detail)) * (1.0 - 0.68 * crack);
    color *= 1.0 + detail * (grit * (0.54 + 0.36 * spent) + 0.29 * salt +
                             0.17 * lip - max(0.48 * groove, 0.51 * seal));
    color = mix(color, base * shell * (0.59 + grit), 0.74 * loss * detail);
    color *= max(0.32, 1.0 + (0.44 + 1.42 * loss) * grain.z - 0.38 * pit);
    rough += detail * (0.18 * pores + 0.14 * loss + 0.08 * salt + 0.09 * groove - 0.16 * seal + 0.16 * crack + 0.14 * pit);
    wet += rain * detail * (0.45 * soil + 0.25 * pores + 0.18 * groove + 0.22 * crack + 0.36 * pit);
    slope += grain.xy * loss + select(vec2f(0, bevel), vec2f(bevel, 0), upright) * (0.26 * detail);
    slope.y += (groove - 1.16 * lip) * (0.16 * detail);
  }
  wet = saturate(wet);
  return BwFinish(color * (1.0 - 0.27 * wet), mix(rough, 0.32, wet), 0.0, vec3f(0.0), slope);
}

// A split pour has two charts. Height and setback belong to the whole
// section; stone sizes and slopes belong to the *surface* of each tooth.
// Unfold both UV edges into an orthonormal plane, including the shear of
// the triangular slab charts. Use that same frame for bwBend on exit.
fn bwCasting(n: vec3f, uv: vec2f, base: vec3f, skin: bool, width: f32) -> BwFinish {
  let edge = (uv - 0.5) * bwFacetSpan;
  let across = cross(n, bwFace.u);
  let q = vec2f(edge.x, 0.0) + edge.y * vec2f(dot(bwFace.u, bwFace.v), dot(across, bwFace.v));
  bwFace.v = across;
  let thickness = bwSection.y;
  let seed = vec2f(0.39, 0.74) + thickness * vec2f(0.82, 1.37);
  let cap = abs(bwSection.z);
  let depth = bwSection.x * thickness;

  // Coarse chipped paste, not enlarged stones. Separate the two slopes
  // from the common component of the packed scan. A hollow can break
  // through the trowelled skin, opening a pocket of the mix underneath.
  var paste = vec3f(0.0);
  if (!bwPlanar && width < 0.15) {
    let bed = textureSampleLevel(maps, tileSampler, q / 7.68 + seed, 12, log2(66.667 * width)).rgb;
    paste = (bed - 0.502) * (1.0 - smoothstep(0.043, 0.15, width));
  }
  let tooth = clamp(4.2 * paste.z, -1.0, 1.0);
  let pocket = smoothstep(0.22, 0.84, -tooth);
  let margin = bwSection.w + 0.063 * tooth;
  let cover = cap * smoothstep(0.012, 0.122 + width, margin);
  let exposed = (1.0 - 0.82 * cover) * select(1.0, 0.62, skin);
  var slope = (paste.xy - 0.32 * paste.yx) * 3.65;

  // At 0.40 m per tile the 512-wide broken-rock scan gives 0.78 mm
  // texels. Typical exposed chips are 5–19 mm across, with fine sand
  // between them. Retain the integrated mix as the grains disappear.
  var stock = vec3f(0.78, 0.79, 0.80);
  var stone = 0.30;
  var pore = 0.18;
  if (!bwPlanar && width < 0.015) {
    let turn = mat2x2f(0.92, 0.392, -0.392, 0.92);
    let st = turn * q * 2.5 + seed;
    let lod = log2(1280.0 * width);
    let chip = textureSampleLevel(maps, tileSampler, st, ${Material.Ruin}, lod).rgb;
    let resolved = 1.0 - smoothstep(0.003, 0.015, width);
    // Mips average the pale inclusions into their dark sockets. Restore
    // some separation while still resolved, not a binary threshold.
    let relief = (chip.g - 0.557) * (1.0 + min(0.72, 146.0 * width)) + 0.06 * tooth;
    let face = smoothstep(0.013, 0.163, relief);
    let pit = smoothstep(0.043, 0.214, -relief);
    let iron = clamp(15.0 * (chip.r - chip.b - 0.098), -0.72, 1.0);
    let mineral = vec3f(0.53, 0.55, 0.57) + iron * vec3f(0.46, 0.39, 0.32);
    stock = mix(stock, mix(vec3f(1), mineral, face) * (1.0 - 0.71 * pit), resolved);
    stone = mix(stone, face, resolved);
    pore = mix(pore, pit, resolved);

    // Catch the sun on the actual lip of a grain. Differentiate only
    // over resolved distances, then rotate back into the facet frame.
    if (width < 0.008) {
      let step = max(0.00215, 0.92 * width);
      let dx = textureSampleLevel(maps, tileSampler, st + vec2f(step * 2.5, 0), ${Material.Ruin}, lod).g;
      let dy = textureSampleLevel(maps, tileSampler, st + vec2f(0, step * 2.5), ${Material.Ruin}, lod).g;
      let rise = 0.0039 * (1.0 - smoothstep(0.0026, 0.008, width));
      slope += ((chip.g - vec2f(dx, dy)) * turn) * (rise / step);
    }
  }

  // Bedding loss follows the steel line even where the triangle turns.
  // Carry the darker soffit up the return, but not through the screed.
  let flank = 1.0 - cap;
  let core = flank * smoothstep(0.068, 0.21, thickness);
  let joint = depth - 0.29 * thickness + tooth * min(0.031, 0.086 * thickness);
  let socket = core * bwBand(joint, 0.026, width) * saturate(0.74 - 0.65 * tooth);
  let screed = core * (1.0 - smoothstep(0.009, 0.046 + width, thickness - depth - 0.025 * tooth));
  let soffit = max(0.0, -bwSection.z) + flank * (1.0 - smoothstep(0.004, 0.029 + width, depth + 0.016 * tooth));
  let fresh = (1.0 - cover) * (1.0 - 0.23 * soffit);
  let buried = bwShelter.weight * (1.0 - bwShelter.opening);
  let dirt = (0.18 * (1.0 - fresh) + 0.21 * buried) * saturate(0.44 - 0.77 * tooth);
  let cement = mix(base, vec3f(dot(base, vec3f(1.0 / 3.0))), 0.53 * fresh);
  let chalk = 1.18 - 0.68 * base.g + fresh * (0.29 - 0.54 * base.g);
  let shade = (1.0 + 0.47 * tooth - 0.26 * pocket) *
              (1.0 - 0.46 * socket + 0.125 * screed - 0.19 * soffit);
  let color = cement * (chalk * shade) * mix(vec3f(1.0), stock, exposed) *
              (1.0 - vec3f(0.69, 0.86, 1.0) * dirt);
  // Open mortar wicks first; dense cleaved stone retains a drier crown.
  // Leave standing water on the upturned plate to the common film pass.
  let wick = exposed * (0.37 + 0.64 * pore + 0.29 * pocket - 0.26 * stone) + 0.41 * socket;
  let soak = bwDrivingRain(n) * saturate(wick);
  let rough = 0.79 + 0.12 * fresh + exposed * (0.09 * pore - 0.24 * stone);
  return BwFinish(color * (1.0 - 0.34 * soak), mix(rough, 0.43, soak), 0.0, vec3f(0), slope * exposed);
}

fn bwMasonry(p: vec3f, uv: vec2f, mat: u32, base: vec3f, footprint: f32) -> BwFinish {
  var layer = mat;
  if (mat == ${Material.Marking}u) {
    // Only the antialiased chip edge mixes with asphalt. A fully bare
    // patch has already left the depth pass, with its wet road intact.
    if (bwPavement.x > 0.0) {
      let coverage = bwPavement.x;
      let wear = bwPavement.y;
      let grit = clamp(5.9 * bwPavement.z, -0.52, 0.56);
      let paint = base * (0.91 + 0.28 * grit - 0.55 * wear);
      // The paint cut admits only bright markings (G >= 128 sRGB).
      // Carry its existing scorch attenuation through to exposed binder
      // at the chip, or the blackened line gets a pale, glossy outline.
      let ash = 1.0 - smoothstep(0.054, 0.215, base.g);
      let road = vec3f(0.114, 0.102, 0.092) * (1.0 + grit + wear) * (1.0 - 0.73 * ash);
      let rough = mix(0.78, 0.57 + 0.25 * wear + 0.14 * grit, coverage);
      return BwFinish(mix(road, paint, coverage), mix(rough, 0.83, ash), 0.0, vec3f(0), vec2f(0));
    }
    return bwPaving(p, uv, base, footprint);
  }
  if (mat == ${Material.Stone}u) { layer = ${Material.Ruin}u; }
  if (mat == ${Material.Sand}u) { layer = ${Material.Earth}u; }
  let facing = mat == ${Material.Concrete}u || mat == ${Material.Stone}u;
  let roof = mat == ${Material.Roof}u;
  let width = select(footprint, max(footprint, bwContactPixel(bwFace.span)), facing || roof);
  let resolution = bwFaceDetail(width);
  // A reflected or subpixel face still belongs to the same maintenance
  // district. Do not fetch its stock, grain gradients or individual joints.
  let seed = fract(round(base.rb * 255.0) * vec2f(0.317, 0.761));
  if (facing) { return bwFacing(p, uv, base, layer, seed, width, resolution); }
  let membrane = roof && base.r <= 1.65 * base.g && min(bwFace.span.x, bwFace.span.y) > 0.5;
  var roofTone = vec3f(1.0);
  var age = 0.5;
  if (membrane) {
    // A pale recoat seals several neighbouring rolls in a single job.
    // The old mineral surfacing loses most of its binder in the hollows.
    age = bwExposure(p, seed.y);
    let mineral = smoothstep(0.12, 0.47, base.g);
    roofTone = mix(vec3f(1.09, 1.12, 1.14), vec3f(0.68, 0.62, 0.54), age) * (0.9 + 0.14 * mineral);
  }
  if (resolution == 0.0 && (roof || mat == ${Material.Leaf}u)) {
    return BwFinish(base * roofTone, bwRough[layer], 0.0, vec3f(0.0), vec2f(0.0));
  }
  let period = bwRepeat[layer];
  let q = (uv - 0.5) * bwFace.span;
  // The exposed edge of a sheared road skin has a changing aggregate
  // fraction, not a constant base colour. Keep its origin on the chart.
  let meters = select(q + period * seed, q, layer == ${Material.Road}u);
  let st = meters / period;
  let lod = log2(512.0 * width / period);
  var sampleColor = bwSwatch(st, layer, lod);
  if (roof || mat == ${Material.Leaf}u) {
    sampleColor = mix(vec3f(1.0), sampleColor, resolution);
  }
  var roughness = bwRough[layer];
  var tint = sampleColor;
  var slope = vec2f(0.0);
  let detail = 1.0 - smoothstep(0.19, 0.56, footprint);
  if (layer == ${Material.Road}u) {
    let wear = bwWear(meters, footprint);
    let grit = clamp(sampleColor.g - 1.0, -0.62, 0.6);
    let tooth = bwAggregate(meters, max(width, 0.58 * bwContactPixel(bwFace.span)));
    let repair = bwRepair(meters, footprint, wear - 0.82 * tooth.z);
    let soak = g.climate.z * bwRainAccess() * saturate(0.24 - 2.6 * wear - 3.8 * tooth.z);
    tint *= vec3f(1.12, 1.04, 0.97) * max(0.30, 1.0 + wear + 1.72 * tooth.z - 0.52 * repair - 0.22 * soak);
    slope = tooth.xy * (0.95 - 0.58 * soak);
    roughness = 0.76 + 0.23 * wear - 0.12 * repair - 0.31 * soak + 0.09 * grit + 0.69 * tooth.z;
    return BwFinish(base * tint, roughness, 0.0, vec3f(0.0), slope);
  }
  if (mat == ${Material.Sand}u) {
    tint = mix(vec3f(1.0), sampleColor, 0.34);
  }
  if (mat == ${Material.Ruin}u) {
    // Loose rock and unsectioned remnants have no bonded courses.
    let grit = clamp(sampleColor.g - 1.0, -0.64, 0.64);
    let buried = bwShelter.weight * (1.0 - bwShelter.opening);
    let dirt = (0.23 * buried + 0.19 * detail) * (1.0 - smoothstep(-0.47, 0.32, grit));
    tint = mix(vec3f(1.0), sampleColor, 0.68);
    tint *= 1.0 - vec3f(0.70, 0.86, 1.0) * dirt;
    roughness += 0.07 * dirt + 0.08 * grit;
    let grain = bwAggregate(meters, max(width, 0.58 * bwContactPixel(bwFace.span)));
    let face = detail * smoothstep(0.04, 0.51, grit + 1.36 * grain.z);
    let pore = detail * smoothstep(0.19, 0.61, -grit - 1.74 * grain.z);
    tint *= max(0.21, 1.0 + 0.28 * face - 0.39 * pore + 2.03 * grain.z * detail);
    slope = grain.xy * (0.36 + 1.35 * detail);
    roughness += 0.12 * pore - 0.21 * face;
  }
  if (mat == ${Material.Leaf}u) {
    // Preserve hue on small palm fronds despite the yellow lawn stock.
    tint = mix(vec3f(dot(sampleColor, vec3f(0.3, 0.61, 0.09))), sampleColor, 0.25);
  }
  var coarse = 0.0;
  if (lod < 7.0 && !bwPlanar && mat != ${Material.Leaf}u) {
    // Only the green channel drives the relief at this second scale.
    let turn = mat2x2f(0.219, 0.137, -0.137, 0.219);
    let broad = textureSampleLevel(maps, tileSampler, turn * st + 0.31, i32(layer), lod - 1.95).g;
    let mean = bwMeans[layer].g / 255.0;
    let contrast = (broad - mean) * (2.4 / (mean + 0.055));
    coarse = clamp(contrast, -0.6, 0.55) * (1.0 - smoothstep(5.2, 7.0, lod));
    if (roof) { coarse *= resolution; }
    tint *= 1.0 + coarse * select(0.39, 1.18, layer == ${Material.Roof}u);
    roughness += 0.13 * coarse;
  }
  if (mat == ${Material.Roof}u && base.r > 1.65 * base.g) {
    // Overlapping fired-clay pans, with a dark underside at each course.
    let clay = st * period / vec2f(0.24, 0.39);
    let seam = bwStripe(clay.y, 0.105, width / 0.39);
    let rib = 1.0 - smoothstep(0.045, 0.14, width);
    tint *= 1.0 + resolution * (0.05 - seam * 0.45) + cos(clay.x * 6.2831853) * rib * 0.23;
    slope.x = 0.22 * sin(clay.x * 6.2831853) * rib;
  } else if (membrane) {
    // Stagger the laps of the mineral membrane. Keep both the joint and
    // its lighter sealed edge filtered at a high camera angle.
    let pitch = vec2f(1.26, 5.8);
    let roll = meters / pitch;
    let grid = vec2f(roll.x, roll.y + floor(roll.x) * 0.37);
    let pixel = bwFace.span * bwFace.pixel;
    let lap = bwStripe(grid.x, 0.045, pixel.x / pitch.x);
    let seam = max(lap, bwStripe(grid.y, 0.013, pixel.y / pitch.y));
    let seal = bwStripe(grid.x - 0.051, 0.036, pixel.x / pitch.x);
    let strip = bwHash2(floor(grid) + round(base.gb * 255.0));
    let wear = (strip - 0.5) * resolution;
    tint *= roofTone * (1.0 + 0.17 * wear + resolution * (0.23 * seal - 0.53 * seam));
    roughness += 0.12 * wear + resolution * (0.19 * (age - 0.5) - 0.18 * seal);
    slope.x = 0.09 * (lap - 1.25 * seal) * resolution;
    if (width < 0.32) {
      let resolved = (1.0 - smoothstep(0.12, 0.32, width)) * resolution;
      // The oldest low spots hold rain and lose granules first. A pale
      // evaporation line surrounds the same shallow bowls on clear days.
      let low = coarse + 0.35 * (sampleColor.g - 1.0) + 0.046 * wear;
      let basin = (1.0 - smoothstep(-0.12, -0.014, low)) * resolved * (0.33 + 0.81 * age);
      let dry = 1.0 - g.climate.z * bwRainAccess();
      let scale = bwBand(low + 0.046, 0.013, 0.03 + 0.21 * width) * dry * resolved * age;
      tint *= 1.0 - vec3f(0.30, 0.34, 0.37) * basin + vec3f(0.51, 0.49, 0.42) * scale;
      roughness += 0.11 * scale - (0.35 - 0.20 * dry) * basin;
      // A roofer cuts a short matching piece from the roll and beds it
      // in a wider rectangle of mastic. Keep both inside their parent lap.
      if (strip > 0.79) {
        let offset = (fract(grid) - vec2f(0.5, 0.23 + 0.54 * fract(strip * 29.3))) * pitch;
        let halfRun = 0.38 + 0.81 * fract(strip * 57.7);
        let inlay = bwBand(offset.x, 0.41, pixel.x) * bwBand(offset.y, halfRun, pixel.y);
        let bed = bwBand(offset.x, 0.49, pixel.x) * bwBand(offset.y, halfRun + 0.088, pixel.y);
        let repair = resolved * (0.57 * bed - (0.23 + 0.64 * age) * inlay);
        tint *= 1.0 - repair;
        roughness -= 0.38 * repair;
      }
    }
  }
  return BwFinish(base * tint, roughness, 0.0, vec3f(0.0), slope);
}

fn bwRoomLight(seed: f32, row: f32, shade: f32, resolved: f32) -> vec3f {
  let demand = g.climate.y + 0.57 * g.climate.w + 0.43 * g.climate.z;
  if (demand == 0.0) {
    let occupancy = smoothstep(0.79, 0.85, seed * 0.78 + row * 0.22);
    let lamp = mix(vec3f(1.0, 0.53, 0.23), vec3f(0.82, 0.89, 1.0), smoothstep(0.71, 0.96, row));
    return lamp * (0.24 * shade * occupancy * resolved);
  }
  // The lease, lamp temperature and blinds vary independently. Beyond
  // one pixel per room retain a floor's mean flux rather than blinking
  // unfiltered windows into view or switching off the opposite shore.
  let lease = smoothstep(0.19, 0.46, row);
  let probability = (0.025 + 0.42 * lease) * demand;
  let lit = smoothstep(0.97 - probability, 1.03 - probability, seed);
  let bulb = fract(row * 17.32 + 0.29);
  let lamp = mix(vec3f(1.0, 0.50, 0.17), vec3f(0.57, 0.81, 1.0), smoothstep(0.44, 0.91, bulb));
  let power = 0.35 + 0.81 * fract(seed * 7.64);
  let flux = mix(0.56 * probability, shade * power * lit, resolved);
  return lamp * (flux * (1.0 + 0.37 * g.climate.y));
}

// Additional solar-control film over the ordinary dielectric response.
// Use the world ray for the view of the coast, the local bow for distortion.
// No sun disc, point lights or room lamps here; this is environment light.
fn bwGlassImage(p: vec3f, n: vec3f, v: vec3f, seed: f32, resolved: f32, coastal: f32) -> vec3f {
  let ray = reflect(-v, n);
  let elevation = ray.y + clamp(p.y * 0.00135, 0.0, 0.085);
  let horizon = smoothstep(-0.23, 0.21, elevation);
  let ground = 0.056 * g.horizon.rgb + 0.086 * g.zenith.rgb;
  var image = ground;
  if (horizon > 0.0) { image = mix(ground, bwSkyField(ray), horizon); }
  // Secondary silhouettes can only displace a few pixels of a small
  // pane. Integrate them out before tracing the thirteen shell samples.
  let range = distance(p, g.eye.xyz);
  let trace = resolved * (1.0 - smoothstep(82.0, 192.0, range));
  if (trace > 0.0 && !bwPlanar) {
    let hit = bwReflectionHit(p + n * 0.48, ray, range);
    // Ignore the sheet's own return in the light-space shell. A real
    // neighbouring elevation still cuts into the reflected sky.
    let blocker = hit.coverage * smoothstep(1.0, 4.7, hit.travel) * trace;
    let floors = mix(0.31, bwStripe(hit.height / 3.4, 0.31, 1.0 - 0.84 * trace), trace);
    let wall = g.horizon.rgb * (0.056 + 0.22 * floors) + g.zenith.rgb * 0.078;
    image = mix(image, wall, blocker);
  }
  let bank = 0.54 * g.horizon.rgb + 0.28 * g.zenith.rgb;
  image = mix(image, bank, 0.48 * bwLowSun() * coastal);
  let incidence = clamp(dot(v, n), 0.0, 1.0);
  let variation = mix(0.5, seed, resolved);
  let coat = 0.135 + 0.106 * variation + 0.16 * bwPow5(1.0 - incidence);
  let tint = mix(vec3f(0.54, 0.89, 0.94), vec3f(0.84, 0.97, 1.0), horizon);
  return image * tint * (coat * (1.0 - 0.39 * g.climate.y));
}

// A curtain wall shares the view outside, not the tint of each tenant.
// Look into the outgoing lobe *in the air*, one probe pitch along the
// mirror ray. Its alpha measures clear sky; the RGB includes the actual
// neighbouring masonry, street lights and windows, even behind the eye.
// Keep the finer sun-shell silhouette but don't paint floors on the hit.
fn bwWindowImage(p: vec3f, n: vec3f, v: vec3f, resolved: f32, coastal: f32) -> vec3f {
  let ray = reflect(-v, n);
  let sky = smoothstep(-0.095, 0.095, ray.y);
  let ground = 0.062 * g.horizon.rgb + 0.071 * g.zenith.rgb;
  var image = ground;
  // Carry the coefficient of (sky - ground) through both occluders.
  // A solid return needs neither the angular cloud lookup nor its phase
  // calculation. Partial hits keep the full, unshifted sky ray.
  var visible = sky;
  if (resolved > 0.0) {
    let range = distance(p, g.eye.xyz);
    let trace = resolved * (1.0 - smoothstep(78.0, 168.0, range));
    var wall = ground;
    let local = trace * bwShelter.weight;
    if (local > 0.0) {
      let outside = bwNeighbourhood(p + 3.35 * ray, ray);
      // A cosine lobe sees half a vault at the horizon. Keep the
      // directional sky where clear, and the local return on a down-ray.
      let opening = saturate(outside.a / max(0.32, 0.5 + 0.5 * ray.y));
      let cover = 1.0 - opening;
      wall = mix(ground, outside.rgb, local * cover);
      let weight = local * (0.76 - 0.68 * sky * opening);
      image = mix(ground, outside.rgb, weight);
      visible *= 1.0 - weight;
    }
    // Below the horizon the irradiance already accounts for walls and
    // decks. Trace the fine silhouette only where it can cut into sky.
    if (sky > 0.0 && trace > 0.0) {
      let hit = bwReflectionHit(p + n * 0.48, ray, range);
      let blocked = sky * hit.coverage * smoothstep(1.0, 4.7, hit.travel) * trace;
      image = mix(image, wall, blocked);
      visible *= 1.0 - blocked;
    }
  }
  if (visible > 0.0) { image += (bwSkyField(ray) - ground) * visible; }
  let bank = 0.54 * g.horizon.rgb + 0.28 * g.zenith.rgb;
  return mix(image, bank, 0.48 * bwLowSun() * coastal);
}

fn bwFacade(p: vec3f, n: vec3f, v: vec3f, uv: vec2f, base: vec3f, pixel: f32, coastal: f32,
            voltage: f32) -> BwFinish {
  // The shading normal turns continuously on a cylindrical tower. Using
  // dot(p,n) as a room key changed the entire lease every few centimetres.
  // Lay out openings in chart metres and keep the lease on the tint.
  let unit = round(base * 255.0);
  let style = bwHash2(unit.rg);
  let age = bwExposure(p, style);
  let film = fract(dot(unit.rb, vec2f(0.317, 0.761)));
  // Set out individual punched lights and curtain-wall modules, not
  // entire rooms. At six pixels/storey a light is still 2–3 pixels wide.
  let pitch = vec2f(1.34 + 0.33 * style + 0.19 * film, 3.4);
  let along = (uv.x - 0.5) * bwFace.span.x;
  let grid = vec2f(along, p.y) / pitch + vec2f(style, 0.0);
  let footprint = max(vec2f(pixel), bwFace.pixel * bwFace.span) / pitch;
  let bands = 1.0 - smoothstep(vec2f(0.30), vec2f(0.61), footprint);
  let resolved = min(bands.x, bands.y);
  let detail = select(1.0 - smoothstep(0.074, 0.24, max(footprint.x, footprint.y)),
                      0.0, bwPlanar);
  let lobby = 1.0 - smoothstep(3.4 - pixel, 3.4 + pixel, p.y);
  let ribbon = smoothstep(0.4, 0.72, style);
  let width = mix(0.45 + style * 0.31, 0.74 + 0.14 * film, ribbon);
  let height = mix(0.54 + style * 0.18 + 0.08 * film, 0.84, lobby);
  var across = width;
  var lining = 0.0;
  var opening = height;
  var story = 0.5;
  var room = 0.5;
  var arcade = 1.0 - 0.096 * lobby;
  var weather = 0.86;
  if (bands.y > 0.0) {
    // Group tenants by frontage, not by pigment alone. Subtracting the
    // chart run keeps the block key constant over the planar elevation.
    let block = floor((p.xz - bwFace.u.xz * along) / 24.0 + vec2f(0.413, 0.717));
    // Integer block offsets would just repeat the next tower's leases
    // shifted by a floor or a bay. Separate frontage and room addresses.
    let frontage = mat2x2f(2.17, -3.61, 5.43, 1.87) * block + unit.gb;
    story = bwHash2(frontage + vec2f(unit.r, floor(grid.y)));
    if (resolved > 0.0) { room = bwHash2(floor(grid) + frontage); }
    opening = mix(height, bwStripe(grid.y - 0.53, height, footprint.y), bands.y);
    weather += 0.14 * (story - 0.5) * bands.y;
  }
  if (bands.x > 0.0) {
    let face = bwStripe(grid.x - 0.5, width, footprint.x);
    across = mix(width, face, bands.x);
    if (resolved > 0.0 && !bwPlanar) {
      // The stop lies 65–210 mm behind the render. Intersect the front
      // and back apertures BEFORE filtering: the far jamb consumes glass
      // on only one side, even when it is a fraction of a pixel wide.
      let shift = (0.21 - 0.145 * ribbon) * dot(bwFace.u, v) / (pitch.x * max(0.14, dot(n, v)));
      let clear = max(0.0, width - abs(shift) - 0.084 / pitch.x);
      let back = bwStripe(grid.x - 0.5 - 0.5 * shift, clear, footprint.x);
      lining = max(0.0, face - back) * resolved;
    }
    if (lobby > 0.0) {
      arcade = 1.0 - lobby * mix(0.096, bwStripe(grid.x / 3.0, 0.096, footprint.x / 3.0), bands.x);
    }
  }
  let local = fract(grid) - vec2f(0.5, 0.53);
  var relief = vec2f(0.0);
  if (detail > 0.0) {
    let ledge = bwStripe(grid.y - (0.50 - height * 0.5), 0.052, footprint.y);
    let reveal = bwStripe(grid.y - (0.54 + height * 0.5), 0.078, footprint.y);
    weather += detail * across * (0.27 * ledge - (0.36 + 0.18 * age) * reveal);
    relief = vec2f(-sign(local.x) * lining * opening, (ledge - reveal) * across) * (0.19 * detail);
  }
  let returnWall = smoothstep(0.0, 0.024 + bwFace.pixel.x, min(uv.x, 1.0 - uv.x));
  let veil = 0.22 * bwLowSun() * coastal;
  let coverage = mix(across * opening, width * height, veil) * arcade * returnWall;
  let jamb = lining * opening * arcade * returnWall * (1.0 - veil);
  let panes = coverage - jamb;
  let stone = mix(vec3f(1.07, 1.02, 0.93), vec3f(0.86, 0.97, 1.09), style);
  let plaster = mix(vec3f(1.08, 1.10, 1.11), vec3f(0.82, 0.75, 0.67), age);
  let rain = bwDrivingRain(n) * (0.37 + 0.34 * age);
  let wall = base * stone * plaster * (weather * (1.0 - 0.52 * lobby * arcade) * (1.0 - 0.27 * rain));
  let renderRough = mix(0.56 + 0.32 * age, 0.32, rain);
  let render = wall * (1.0 - coverage + 0.32 * jamb);
  // A night strip can light a solid jamb even with no glazing in the
  // pixel. Otherwise the plaster and its filtered relief are complete.
  let strip = detail > 0.0 && g.climate.y > 0.0 && voltage > 0.16;
  if (panes == 0.0 && !strip) {
    return BwFinish(render, renderRough, 0.0, vec3f(0), relief);
  }
  // Converge to the common floor average across a party line. Once the
  // tenant is unresolved even the projected area of its blind drops out.
  var tenancy = 0.0;
  var fabric = 0.28;
  if (resolved > 0.0) {
    tenancy = resolved * saturate((1.0 - 2.0 * abs(local.x)) / footprint.x);
    let draw = 0.92 * smoothstep(0.42, 0.86, fract(4.37 * room + 0.71 * story));
    let drop = height * (0.5 - draw);
    let hem = saturate(min(height * draw, local.y - drop + 0.5 * footprint.y) / footprint.y);
    fabric = mix(fabric, mix(draw, hem, resolved), tenancy);
  }
  fabric *= 1.0 - lobby;
  let variation = mix(0.5, room, tenancy);
  let backing = mix(vec3f(0.038, 0.043, 0.048), vec3f(0.025, 0.057, 0.064), style);
  let linen = mix(vec3f(0.23, 0.179, 0.122), vec3f(0.142, 0.183, 0.215), film);
  let grazing = bwPow5(1.0 - saturate(dot(n, v)));
  let paneColor = mix(backing, linen, fabric) * ((1.0 - 0.56 * lobby) * (1.0 - grazing));
  var light = vec3f(0);
  if (voltage > 0.16) {
    // Integrate the lease as well as the geometry. An unresolved storey
    // has neither the bulb colour nor the dimmer of a single lucky suite.
    let demand = g.climate.y + 0.57 * g.climate.w + 0.43 * g.climate.z;
    var lamp = vec3f(0.80, 0.64, 0.53) * (0.175 * demand * (1.0 + 0.37 * g.climate.y) *
                                            bwBallast(voltage, 0.5));
    if (bands.y > 0.0) {
      let row = bwRoomLight(room, story, 0.35 + 0.65 * variation, tenancy) * bwBallast(voltage, story);
      lamp = mix(lamp, row, bands.y);
    }
    light = lamp * (panes * (1.0 - 0.57 * fabric) * (1.0 - grazing));
    if (strip) {
      let reveal = max(0.0, bwStripe(grid.y - 0.53, height + 0.13, footprint.y) - opening);
      let rim = max(0.0, bwStripe(grid.x - 0.5, min(1.0, width + 0.08), footprint.x) - across);
      light += lamp * wall * ((across * reveal + rim * opening) * arcade * returnWall * 0.36 * detail);
    }
  }
  let bow = (fract(grid) - 0.5) * (0.024 * panes * detail);
  if (panes > 0.0) {
    let filmTint = mix(vec3f(0.93, 0.94, 0.95), vec3f(0.60, 0.91, 1.0), film);
    bwCoatImage = bwWindowImage(p, bwBend(n, bow), v, detail, coastal) *
                  filmTint * (panes * (0.093 + 0.064 * ribbon) * (1.0 - grazing));
  }
  let rough = mix(0.39, 0.20 + 0.14 * variation + 0.06 * age, resolved);
  return BwFinish(render + paneColor * panes, mix(renderRough, rough, panes),
                  0.09 * panes, light, bow + relief * (1.0 - panes));
}

// Optical displacement through a parallel-sided pane (n = 1.52). The ray
// resumes its incident bearing after passing the inner interface.
fn bwPaneShift(lateral: vec2f, thickness: f32) -> vec2f {
  return lateral * (thickness * inverseSqrt(2.3104 - min(1.0, dot(lateral, lateral))));
}

// Four 256-square suites. Each has five inward-facing charts, a solid
// bed/table/counter/desk and a cutout through its fittings and pendants.
// The atlas is data, not sRGB: root radiance under the tenant's lamps,
// with daylight transfer in A. Only the cutout uses A for coverage.
struct BwRoom {
  daylight: vec3f,
  electric: vec3f,
}

fn bwRoomChart(tile: vec2f, chart: vec4f, uv: vec2f, texels: f32) -> vec4f {
  // All chart boundaries are multiples of 16. Confine both trilinear
  // footprints to this chart, including on a foreshortened return.
  let guard = vec2f(clamp(texels, 0.5, 8.0));
  let xy = tile + chart.xy + clamp(uv * chart.zw, guard, chart.zw - guard);
  return textureSampleLevel(maps, tileSampler, xy / 512.0, 14, clamp(log2(texels), 0.0, 3.0));
}

fn bwInterior(kind: f32, entry: vec2f, ray: vec2f, texels: f32) -> BwRoom {
  let tile = vec2f(fract(kind * 0.5) * 512.0, floor(kind * 0.5) * 256.0);
  // Unit cube: positive y up the chart; z runs inward from the window.
  // The two lights share one origin and one set of bounds. Mirror the
  // whole tenancy, never just the pattern on a particular wall.
  let inv = select(vec2f(-1), vec2f(1), ray >= vec2f(0)) / max(abs(ray), vec2f(0.00001));
  let exit = (select(vec2f(0), vec2f(1), ray >= vec2f(0)) - entry) * inv;
  var hit = min(1.0, min(exit.x, exit.y));
  let wall = entry + hit * ray;
  var chart = vec4f(0, 0, 128, 128);
  var st = vec2f(wall.x, 1.0 - wall.y);
  var stretch = 1.0;
  if (hit < 1.0) {
    if (exit.x < exit.y) {
      chart = vec4f(select(128.0, 192.0, ray.x > 0.0), 0, 64, 128);
      st = vec2f(hit, 1.0 - wall.y);
      stretch = max(1.0, (0.5 + abs(ray.y)) * abs(inv.x));
    } else {
      chart = vec4f(0, select(176.0, 128.0, ray.y > 0.0), 128, 48);
      st = vec2f(wall.x, hit);
      stretch = max(1.0, (0.375 + abs(ray.x)) * abs(inv.y));
    }
  }

  // Baked plan bounds x0,x1,z0,z1; elevation and fitting depth.
  var plan = vec4f(0.19, 0.81, 0.21, 0.90);
  var section = vec2f(0.214, 0.835);
  if (kind == 1.0) {
    plan = vec4f(0.15, 0.69, 0.245, 0.50);
    section = vec2f(0.157, 0.416);
  } else if (kind == 2.0) {
    plan = vec4f(0.035, 0.775, 0.317, 0.55);
    section = vec2f(0.332, 0.44);
  } else if (kind == 3.0) {
    plan = vec4f(0.15, 0.90, 0.275, 0.485);
    section = vec2f(0.25, 0.411);
  }
  // A ray reaching a return before the furniture, or passing above
  // the entire top, cannot hit any of its three charts.
  if (hit > plan.z && min(entry.y, wall.y) < section.x + 0.00001) {
    let lo = vec2f(plan.x, 0.0);
    let hi = vec2f(plan.y, section.x);
    let a = (lo - entry) * inv;
    let b = (hi - entry) * inv;
    let first = min(a, b);
    let last = max(a, b);
    let front = max(plan.z, max(first.x, first.y));
    if (front < min(min(hit, plan.w), min(last.x, last.y))) {
      hit = front;
      let p = (entry + ray * front - lo) / (hi - lo);
      let along = (front - plan.z) / (plan.w - plan.z);
      if (front == plan.z) {
        chart = vec4f(128, 224, 96, 32);
        st = vec2f(p.x, 1.0 - p.y);
        stretch = 1.25;
      } else if (first.x > first.y) {
        chart = vec4f(224, 224, 32, 32);
        st = vec2f(along, 1.0 - p.y);
        stretch = max(1.0, abs(inv.x));
      } else {
        chart = vec4f(0, 224, 128, 32);
        st = vec2f(p.x, along);
        stretch = max(1.5, abs(inv.y));
      }
    }
  }

  // Only fetch the winning opaque face. A nearer shade, plant or
  // monitor occludes it only if the ray actually reaches that slice.
  let surfaceMap = bwRoomChart(tile, chart, st, texels * stretch);
  // Dark returns follow the room intersection, not the pane. A ray
  // looking along a wall sees the pocket immediately behind the jamb;
  // looking squarely through the same light exposes the full back wall.
  let margin = min(st, 1.0 - st);
  let corner = smoothstep(0.0, 0.115, min(margin.x, margin.y));
  let pocket = smoothstep(0.0, 0.21, hit);
  var electric = surfaceMap.rgb * surfaceMap.rgb * ((0.53 + 0.51 * corner) * (0.42 + 0.58 * pocket));
  var daylight = electric * (surfaceMap.a * surfaceMap.a * (1.37 - 0.48 * hit));
  if (hit > section.y) {
    let q = entry + section.y * ray;
    let mask = bwRoomChart(tile, vec4f(128, 128, 128, 96), vec2f(q.x, 1.0 - q.y), texels);
    let root = mask.rgb / max(0.08, mask.a);
    let prop = root * root;
    electric = mix(electric, prop, mask.a);
    daylight = mix(daylight, prop * (0.28 / (0.45 + prop.g)), mask.a);
  }
  return BwRoom(daylight * 1.16, electric * 4.5);
}

// The open room has actual returns, furniture and hanging cloth. Map the
// same charts directly onto their bearings; there is no ray, film, wash,
// reflection or sheet at the opening. A cut feed removes only lamp light.
fn bwJoinery(uv: vec2f, base: vec3f, emission: f32) -> BwFinish {
  let code = u32(-emission * 16777216.0);
  let kind = f32((code >> 15u) & 3u);
  let part = (code >> 17u) & 7u;
  let hand = (code & 16384u) != 0u;
  let x = select(uv.x, 1.0 - uv.x, hand);
  let tile = vec2f(fract(kind * 0.5) * 512.0, floor(kind * 0.5) * 256.0);
  let span = bwFace.span;
  let px = bwFace.pixel;
  var lamp = vec3f(0);
  if (emission > -0.75) {
    let service = code & 8191u;
    var supply = 1.0;
    if (service != 0u && g.sampleGrid.w != 0.0) {
      let index = service - 1u;
      let cell = vec2u(index % ${FEED_SIDE}u, index / ${FEED_SIDE}u);
      supply = bwVoltage((vec2f(cell) + 0.5 - ${FEED_SIDE / 2}.0) * ${FEED_STEP}.0);
    }
    lamp = bwCircuit(base, 4u, (code >> 12u) & 2u, supply);
  }
  if (part == 4u || part == 5u) {
    let gathered = part == 4u;
    let pitch = select(13.46, 5.2, gathered);
    let cycle = select(uv.y * span.y, uv.x * span.x, gathered) * pitch;
    let blur = select(px.y * span.y, px.x * span.x, gathered) * pitch;
    let fine = 1.0 - smoothstep(0.18, 0.52, blur);
    let fold = cos(6.2831853 * cycle) * fine;
    let hem = bwBand(uv.y * span.y - 0.022, 0.011, px.y * span.y);
    let tint = round(base * 255.0);
    let row = fract(dot(tint.gb, vec2f(91.0, 195.0) / 256.0));
    let pair = f32((code >> 19u) & 2u);
    let suite = fract(0.347 * row + 0.781 * pair + dot(tint.rb, vec2f(0.229, 0.613)));
    let cloth = mix(vec3f(0.32, 0.238, 0.155), vec3f(0.149, 0.193, 0.208), 0.65 * row + 0.35 * suite);
    let shade = cloth * ((0.72 + select(0.112, 0.36, gathered) * fold) * (1.0 - 0.56 * hem));
    let bend = select(vec2f(0, 0.12), vec2f(0.31, 0), gathered) * sin(6.2831853 * cycle) * fine;
    return BwFinish(shade, 0.86, 0.0, shade * lamp * 1.38, bend);
  }

  var chart = vec4f(0, 0, 128, 128);
  var st = vec2f(x, 1.0 - uv.y);
  var depth = 1.0;
  var cutout = false;
  var backing = vec3f(0.093, 0.057, 0.034);
  if (part == 1u) {
    // The top chart runs from the near edge towards the rear wall.
    let top = select(select(0.668, 0.49, kind == 1.0), 0.78, kind == 3.0);
    let depthSpan = select(select(1.80, 0.76, kind == 1.0), 0.63, kind == 3.0);
    let lid = abs(span.y - depthSpan) < abs(span.y - top);
    depth = 0.25;
    if (lid) {
      chart = vec4f(0, 224, 128, 32);
      st.y = uv.y;
    } else if (abs(span.x - depthSpan) < 0.026 || (kind == 0.0 && span.x > 1.98)) {
      chart = vec4f(224, 224, 32, 32);
    } else {
      chart = vec4f(128, 224, 96, 32);
    }
  } else if (part == 6u) {
    chart = vec4f(0, 128, 128, 48);
    depth = st.y;
  } else if (part != 0u) {
    // These cutouts now have solid silhouettes. The upholstered return
    // or the monitor housing underlies the soft edge of its original mask.
    cutout = true;
    if (part == 2u) {
      chart = vec4f(152, 184, 80, 22);
      backing = vec3f(0.52, 0.44, 0.34);
    } else if (part == 3u) {
      chart = vec4f(149, 175, 34, 20);
      backing = vec3f(0.021, 0.029, 0.034);
    } else {
      chart = vec4f(167, 148, 28, 21);
      backing = vec3f(0.29, 0.18, 0.071);
    }
  }
  if (part != 1u && min(span.x, span.y) < 0.205) {
    return BwFinish(backing, 0.69, 0.0, backing * lamp, vec2f(0));
  }
  let texels = max(chart.z * px.x, chart.w * px.y);
  let tex = bwRoomChart(tile, chart, st, texels);
  let edge = min(st, 1.0 - st);
  let recess = 0.53 + 0.51 * smoothstep(0.0, 0.115, min(edge.x, edge.y));
  var lit = tex.rgb * tex.rgb * recess;
  var day = lit * (tex.a * tex.a * (1.37 - 0.48 * depth));
  if (cutout) {
    let root = tex.rgb / max(0.08, tex.a);
    lit = mix(0.32 * backing, root * root, tex.a);
    day = mix(backing, lit * (0.28 / (0.45 + lit.g)), tex.a);
  }
  return BwFinish(1.16 * day, 0.72, 0.0, lamp * lit * 4.5, vec2f(0));
}

fn bwGlazing(p: vec3f, n: vec3f, v: vec3f, uv: vec2f, base: vec3f, coastal: f32,
             voltage: f32, connected: bool, emission: f32) -> BwFinish {
  // The standard six-metre ribbon has four lights. A corner chord or a
  // torn half-bay carries fewer, not four miniaturised copies of the room.
  let count = clamp(round(bwFace.span.x / 1.5), 1.0, 4.0);
  let grid = vec2f(count, 1.0);
  let pane = uv * grid;
  let footprint = bwFace.pixel * grid;
  let sizePixel = max(footprint.x, footprint.y);
  let ordinal = floor(min(pane.x, count - 0.0001));
  let pair = 2.0 * floor(ordinal * 0.5);
  let span = vec2f(min(2.0, count - pair), 1.0);
  let cell = bwFace.span / grid;
  let size = cell * span;
  let px = bwFace.span * bwFace.pixel;
  let pixel = footprint / span;
  let local = (pane - vec2f(pair, 0)) * cell;
  // Three distinct cutoffs: filtered sections, rubber/bevel, reflection.
  // Don't pay for the trace or the wash to see a two-pixel light.
  let suitePixel = max(pixel.x, pixel.y);
  let facing = max(0.055, abs(dot(n, v)));
  var profile = 0.0;
  var fine = 0.0;
  var view = 0.0;
  var detail = 0.0;
  var tracks = 0.0;
  var slope = vec2f(0);
  var shift = vec2f(0);
  // A pair can still resolve the shade tracks after a single pane has
  // lost its profile. Only their common mean needs no displaced ray.
  if (!bwPlanar && (sizePixel < 0.62 || suitePixel < 0.43)) {
    profile = 1.0 - smoothstep(0.30, 0.62, sizePixel);
    fine = 1.0 - smoothstep(0.068, 0.18, sizePixel);
    view = (1.0 - smoothstep(0.034, 0.106, sizePixel)) * fine * (1.0 - 0.09 * coastal);
    // The last guarded mip has sixteen samples across the back wall.
    detail = 1.0 - smoothstep(0.046, 0.12, suitePixel);
    tracks = 1.0 - smoothstep(0.17, 0.43, suitePixel);
    let lateral = vec2f(dot(bwFace.u, v), dot(bwFace.v, v));
    slope = lateral / facing;
    // Two lites totalling 14 mm at the back of the recessed track.
    shift = bwPaneShift(lateral, 0.014) + 0.096 * slope;
  }
  // Exchange the two equal feeds on selected storeys. The light survey
  // still sees exactly the sum of both circuits, including during a sag.
  // Never swap a short return with a full pair. Only the powered controls
  // use the address; a detached room keeps its plan, fabric and furniture.
  let tint = round(base * 255.0);
  // Odd strides permute the 256 tint codes; the phase is exact in f32.
  let row = fract(dot(tint.gb, vec2f(91.0, 195.0) / 256.0));
  let offset = (0.5 - uv) * bwFace.span;
  let centre = p + bwFace.u * offset.x + bwFace.v * offset.y;
  let floorNo = floor(centre.y / 3.4);
  // Only switch on the storey index. Horizontal reconstruction from
  // derivatives is accurate for a continuous blind, not a binary relay.
  let phase = fract(0.618034 * floorNo + row);
  let suite = fract(0.347 * row + 0.781 * pair + dot(tint.rb, vec2f(0.229, 0.613)));
  // Let the shared floor setting fan out by lease. A fixed half-cycle
  // between neighbours forced one blind shut whenever the other opened.
  let station = phase + dot(centre.xz, vec2f(0.068, -0.083));
  let setting = abs(2.0 * fract(station + phase * suite) - 1.0);
  let draw = smoothstep(0.18, 0.88, select(suite, setting, connected));
  let textile = mix(vec3f(0.32, 0.238, 0.155), vec3f(0.149, 0.193, 0.208), 0.65 * row + 0.35 * suite);
  // Paired balcony doors have a boxed party jamb and two meeting stiles.
  // Keep the slimmer commercial section on shopfronts and blue office stock.
  let commercial = base.b > 1.54 * base.g;
  let slim = commercial || bwFace.span.y < 2.86;
  let gauge = select(0.10, 0.05, slim);
  let rail = vec2f(min(1.5, cell.x) * gauge, 0.041);
  let stile = select(rail.x, 0.60 * rail.x, span.x == 2.0);
  var seed = 0.5;
  // At distance retain both sightlines and two horizontal bars per storey.
  var frame = 0.053 + 1.51 * gauge;
  var seat = 0.057;
  var recess = 0.0;
  var deposit = 0.047;
  var wet = 0.0;
  var normal = n;
  var bow = vec2f(0);
  var lip = vec2f(0);
  var prism = 0.0;
  let transom = 0.805;
  if (profile > 0.0) {
    seed = fract(suite + 0.413 * ordinal);
    let upper = uv.y > transom;
    let extent = cell * vec2f(1.0, select(transom, 1.0 - transom, upper));
    let q = cell * vec2f(pane.x - ordinal, uv.y - select(0.0, transom, upper));
    let mid = q - 0.5 * extent;
    // Integrate front cap and swept stop in parallel. At a rake one
    // pixel can see BOTH the meeting stile and the return of a jamb.
    let travel = vec2f(0, 0.5 * shift.x);
    // Fold at the shared jamb so the same stop continues across the
    // lease boundary. A single light has another jamb, not a stile.
    let jamb = abs(0.5 * size.x - abs(local.x - 0.5 * size.x - travel));
    let post = rail.x + abs(travel);
    let join = stile + abs(travel);
    let outer = jamb - post;
    let inner = cell.x - jamb - join;
    let sides = saturate((max(vec2f(0), min(2.0 * post, 0.5 * px.x - outer)) +
                          max(vec2f(0), min(2.0 * join, 0.5 * px.x - inner))) / px.x);
    // Head, foot and transom can merge while the verticals are still
    // distinct. Replace them with their area, not a thicker stroke.
    let rise = vec2f(0, 0.5 * shift.y);
    let radius = rail.y + abs(rise);
    let edge = abs(0.5 * extent.y - abs(mid.y - rise)) - radius;
    let cover = saturate(min(2.0 * radius, 0.5 * px.y - edge) / px.y);
    let crossbar = 1.0 - smoothstep(0.12, 0.23, footprint.y);
    let bars = mix(min(vec2f(1), 4.0 * radius / cell.y), cover, crossbar);
    let section = 1.0 - (1.0 - sides) * (1.0 - bars);
    let front = section.x;
    let total = section.y;
    let gap = vec2f(min(outer.x, inner.x), edge.x);
    let inset = vec2f(min(outer.y, inner.y), edge.y);
    frame = mix(frame, total, profile);
    recess = (total - front) * profile;
    if (fine > 0.0) {
      let seal = 1.0 - smoothstep(vec2f(0.0), 0.031 + 0.58 * px, inset);
      seat = mix(seat, max(seal.x, seal.y) * min(1.0, 0.043 / max(px.x, px.y)), fine);
      let bevel = 1.0 - smoothstep(vec2f(0.0), 0.013 + 0.5 * px, abs(gap));
      lip = -sign(mid) * bevel * min(vec2f(1.0), 0.014 / px) * fine;
    }
    let salt = 0.57 + 0.85 * seed;
    let sillDistance = abs(abs(mid.y - 0.09) - 0.5 * extent.y);
    let tideMark = mix(0.36 / cell.y, bwBand(sillDistance, 0.09, px.y), crossbar);
    deposit = mix(deposit, salt * (0.037 + 0.16 * tideMark), profile);

    // A single filtered wash supplies the dry tide mark and the narrow
    // streams through it. The transom interrupts flow and supports its
    // own smaller, stiffer light. Only exposed faces take driving rain.
    if (view > 0.0) {
      let st = q * vec2f(0.23, 0.031) + vec2f(seed, suite);
      let lod = log2(max(1.0, max(118.0 * px.x, 15.9 * px.y)));
      let residue = textureSampleLevel(maps, tileSampler, st, 5, lod).g;
      let trail = saturate(0.32 + 13.0 * (0.533 - residue));
      let sheltered = 1.0 - smoothstep(0.0, 0.096, min(gap.x, gap.y));
      let sill = 1.0 - smoothstep(0.048, 0.18 + 0.19 * trail, q.y);
      let stream = bwDrivingRain(n) * trail * view;
      wet = stream * (1.0 - 0.74 * sheltered);
      let scale = (0.083 + 0.42 * sheltered + 0.65 * sill) * (0.19 + 0.81 * trail);
      deposit = mix(deposit, saturate(salt * scale) * (1.0 - 0.77 * wet), view);
      // Bow is greatest along the short axis. The same water wedge
      // perturbs transmission and the exterior reflection, not the seal.
      let aspect = extent / max(extent.x, extent.y);
      let stress = (mid / extent) * aspect.yx * (0.024 + 0.018 * seed);
      // A narrow bead retained against the lower seal bends the image
      // vertically. It stops at each jamb and starts again above a bar.
      let bead = stream * bwBand(q.y - rail.y - 0.008, 0.007, px.y) * saturate(gap.x / 0.028);
      wet = max(wet, bead);
      prism = wet * (trail - 0.72) * 0.046;
      bow = (stress + (vec2f(seed, row) - 0.5) * 0.009) * view + vec2f(prism, 0.084 * bead);
      normal = bwBend(n, bow);
    }
  }
  let clear = (1.0 - frame) * (1.0 - 0.76 * seat);
  // Only a low shop head admits a reception counter. Tall bays are
  // dwellings or workrooms, not another copy of the shop downstairs.
  let plan = fract(suite * 13.73 + row);
  let office = commercial || plan >= 0.72;
  let shop = bwFace.span.y < 2.86 && pair == 0.0;
  let kind = select(select(step(0.36, plan), 3.0, office), 2.0, shop);
  let drape = 0.031 + 0.84 * draw * draw;
  let drop = 0.016 + select(plan, 0.96, office) * draw;
  var interior = vec3f(0);
  var flux = vec3f(0);
  if (tracks < 1.0) {
    // Match the projected area of the same drapes beyond atlas range.
    let sheet = 1.0 - smoothstep(0.39, 1.0, max(bwFace.pixel.x, bwFace.pixel.y));
    let coverage = select(drape + (1.0 - drape) * drop, drop, kind == 3.0);
    let screen = mix(0.24, select(coverage, 0.0, kind == 2.0), sheet);
    interior = mix(base * 0.36, textile * 0.82, screen);
    flux = vec3f(0.65 - 0.41 * screen);
  }
  if (tracks > 0.0 && clear > 0.0) {
    let hand = vec2f(select(-1.0, 1.0, suite > 0.5), 1.0);
    let opening = (local - shift) / size;
    let entry = saturate(0.5 + hand * (opening - 0.5));
    let direction = -hand * (slope + vec2f(prism, 0.0)) / size;
    // Before the room atlas resolves, the same tracks divide the
    // daylight and lamp averages. No second distant pattern or texture.
    var fabric = vec3f(0);
    var daylight = 1.0;
    var through = 1.0;

    // The fabric crosses the ray on a separate track just inside the
    // reveal. Clip all four edges so a return can hide a curtain.
    if (kind != 2.0) {
      let setback = 0.14 + 0.18 * row;
      let q = entry + direction * setback;
      let blur = pixel + 0.008;
      let edge = saturate(0.5 + min(q, 1.0 - q) / blur);
      let track = edge.x * edge.y;
      // The two stacks needn't be drawn equally. Integrate the clear
      // interval itself so the last slit closes even below a pixel.
      let centreGap = 0.5 + (suite - 0.5) * drape;
      let reach = 0.5 * (1.0 - drape + blur.x) - abs(q.x - centreGap);
      let gap = saturate(min(reach, 1.0 - drape) / blur.x);
      let cloth = select(max(0.0, edge.x - gap) * edge.y, 0.0, kind == 3.0);
      var folds = 0.72;
      if (cloth > 0.0 && pixel.x < 0.036) {
        folds += 0.36 * cos(q.x * 98.0) * (1.0 - smoothstep(0.011, 0.036, pixel.x));
      }
      // Two linked drops with independent stops. Split at the track in
      // room coordinates: a raking view sees the hem pass behind the post.
      let split = clamp((q.x - 0.5) / blur.x, -0.5, 0.5);
      let fall = drop + select(0.0, 0.94 * split * draw * (1.0 - draw), office && span.x == 2.0);
      let edgeY = q.y - (1.0 - fall);
      let blind = saturate(0.5 + edgeY / blur.y) * (track - cloth);
      let hem = bwBand(edgeY, 0.012, blur.y);
      var slats = 0.80;
      if (office && blind > 0.0) {
        let blade = saturate(0.55 + 0.34 * draw + 0.48 * abs(slope.y - 0.31));
        slats = blade;
        // Project the cap and transom onto the recessed office blind.
        // Its shadow moves behind the post with the eye, and ends at
        // the same hem. Never darken the electric return or the sky.
        let sun = dot(n, g.sun.xyz);
        if (detail > 0.0 && sun > 0.0 && g.climate.y == 0.0 && g.climate.z == 0.0) {
          let light = vec2f(dot(bwFace.u, g.sun.xyz), dot(bwFace.v, g.sun.xyz));
          let path = bwPaneShift(light, 0.014) + light * ((setback + 0.096) / max(0.08, sun));
          let paneHit = q * size + hand * path;
          let blurM = px + 0.024;
          let rim = min(paneHit, size - paneHit) - rail;
          let aperture = saturate(0.5 + rim / blurM);
          let post = select(0.0, bwBand(paneHit.x - 0.5 * size.x, stile, blurM.x), span.x == 2.0);
          let bar = bwBand(paneHit.y - transom * size.y, rail.y, blurM.y);
          let sky = max(0.0, aperture.x - post) * max(0.0, aperture.y - bar);
          daylight -= (1.0 - sky) * (0.51 * detail * smoothstep(0.0, 0.46, sun));
        }
        if (pixel.y < 0.026) {
          slats = mix(blade, bwStripe(edgeY * 42.0, blade, pixel.y * 42.0),
                      1.0 - smoothstep(0.009, 0.026, pixel.y));
        }
      }
      fabric = textile * (cloth * folds + 0.91 * slats * blind * (1.0 - 0.64 * hem));
      through = saturate(1.0 - 0.97 * cloth - slats * blind);
    }
    // A dark pocket behind each party jamb, not at every glass joint.
    // Clip the average too, so opening up the atlas doesn't move a post.
    let side = min(entry.x, 1.0 - entry.x) * size.x;
    let pocket = 0.24 + 0.76 * saturate(0.5 + (side - rail.x - 0.104) / (0.08 + px.x));
    var day = base * (0.36 * pocket);
    var lit = vec3f(0.65 * pocket);
    if (detail > 0.0 && through > 0.0) {
      let depth = 2.52 + 0.74 * row + 0.65 * suite;
      let room = bwInterior(kind, entry, direction * depth, 128.0 * suitePixel);
      day = mix(day, room.daylight, detail);
      lit = mix(lit, room.electric, detail);
    }
    interior = mix(interior, fabric * daylight + day * through, tracks);
    flux = mix(flux, fabric * 1.38 + lit * through, tracks);
  }
  var lamp = vec3f(0.0);
  if (connected && voltage > 0.16) {
    let flip = count == 4.0 && phase >= 0.5;
    let circuit = select(pair, 2.0 - pair, flip);
    lamp = bwCircuit(base, u32(count), u32(circuit), voltage);
    // At most two suites. Integrate their actual powered contributions
    // across the shared jamb instead of switching dimmers on a thin ray.
    let left = max(0.0, pane.x - 0.5 * footprint.x);
    let right = min(count, pane.x + 0.5 * footprint.x);
    if (left < 2.0 && right > 2.0) {
      let other = bwCircuit(base, u32(count), u32(2.0 - circuit), voltage);
      let overlap = select(right - 2.0, 2.0 - left, pair == 2.0);
      lamp = mix(lamp, other, overlap / (right - left));
    }
  }
  let grazing = bwPow5(1.0 - min(1.0, facing));
  // Copper, sea-green and blue stock follow the actual architectural
  // swatch. A common sky crosses the whole sheet; only the wash and
  // glass bow vary from light to light.
  let film = saturate((dot(base, vec3f(-1.32, 1.0, 0.32)) + 0.022) / 0.116);
  let blue = saturate((base.b - base.g + 0.022) / 0.09);
  let marine = mix(vec3f(0.53, 0.96, 0.81), vec3f(0.51, 0.81, 1.0), blue);
  let coating = mix(vec3f(0.99, 0.89, 0.78), marine, film);
  // The outer dielectric and sun disc belong to bwShade. The inner
  // film only divides what got through it; it cannot add a second rim.
  let solar = 0.132 + 0.082 * film + 0.11 * grazing;
  let transmission = (1.0 - solar) * (1.0 - grazing) * (1.0 - 0.54 * deposit);
  // The pale powder coat is continuous across the sliding doors, even
  // where neighbouring rooms use different lamps and drapery.
  let metal = mix(vec3f(0.205, 0.165, 0.133), vec3f(0.65, 0.68, 0.67), film);
  // Stops shadow the room, not the front reflection. Dust scatters the
  // exterior image; it cannot turn off a lamp or move onto the shade.
  let shade = bwShelter.weight * (1.0 - bwShelter.opening);
  var glass = interior * (transmission * clear * (1.0 - 0.24 * shade)) +
              vec3f(0.128, 0.117, 0.092) * (deposit * (1.0 - frame));
  let polish = (1.0 - frame) * (1.0 - 0.66 * deposit) * (1.0 - 0.37 * seat);
  if (polish > 0.0) {
    let image = bwWindowImage(p, normal, v, view, coastal);
    bwCoatImage = image * coating * (polish * solar * (1.0 - grazing) * (1.0 - 0.36 * shade));
  }
  let reveal = metal * (0.34 * recess + 0.066 * frame + 0.13 * seat * (1.0 - frame));
  // Only the leading edge of the extrusion is wiped clean. The stop
  // behind it still carries the wash and stays dark at grazing angles.
  let wiped = max(abs(lip.x), abs(lip.y)) * max(0.0, frame - recess);
  let trim = (frame - 0.71 * recess) * (1.0 - 0.38 * view * deposit) + 0.23 * wiped;
  let rough = 0.269 + (0.15 * seed - 0.163) * fine + 0.19 * frame + 0.16 * seat +
              0.32 * deposit - 0.077 * wet - 0.17 * wiped;
  var glow = lamp * (flux * clear * transmission + reveal);
  if (emission < ${UNPOWERED_GLASS}) {
    // The film is on the room side of the glazing. The outer reflection,
    // rubber seat and wet, bowed light still reflect a common street.
    let code = u32((${UNPOWERED_GLASS} - emission) * 16777216.0);
    let roomId = f32(code >> 3u);
    let load = f32(code & 7u) / 7.0;
    let q = uv * bwFace.span;
    let soot = textureSampleLevel(maps, tileSampler, q * vec2f(0.36, 0.18) + row, 2,
                                 log2(max(0.5, 185.0 * max(px.x, px.y)))).g;
    let rise = uv.y + 0.27 * (soot - 0.36) + 0.06 * (suite - 0.5);
    let band = smoothstep(0.62 - 0.66 * load, 1.17 - 0.52 * load, rise);
    let filmDepth = load * (0.32 + 3.3 * band) / max(0.56, facing);
    var layer = 0.0;
    var hearth = vec3f(0);
    // Distant fires, headlights, a vented plume and a quench have no
    // interior image. Both the mirror and replay use their own live list.
    for (var i = 0u; i < u32(g.wind.w); i++) {
      let source = lightList[i];
      if (source.pad.x != roomId) { continue; }
      let delta = source.pos - p;
      let behind = -dot(delta, n);
      if (behind <= 0.0) { continue; }
      let miss = delta + v * (behind / facing);
      let vertical = dot(miss, bwFace.v);
      let spread = 0.32 + 0.06 * source.radius;
      let dx = dot(miss, bwFace.u) / spread;
      let dy = (vertical + 0.24) / (spread * 1.7);
      let core = 1.0 / (1.0 + dx * dx + dy * dy);
      layer = max(layer, source.pad.y * (0.14 + 1.8 * smoothstep(0.19, 0.98, rise)));
      hearth += rgb(source.color) * source.power * (0.042 + 0.43 * core) *
                (0.18 + 0.82 * min(1.0, flux.g + 0.36 * core));
    }
    let visibility = exp2(-filmDepth - layer);
    glass = glass * visibility + vec3f(0.022, 0.017, 0.014) * (1.0 - visibility) * clear;
    glow = hearth * (transmission * clear * visibility);
  }
  return BwFinish(glass + metal * trim, rough,
                  0.035 + select(0.24, 0.56, slim) * frame,
                  glow, bow + lip * 0.28);
}

// The larger screen gradient in sheet metres also covers a foreshortened
// print. For tagged stock geoSurface supplies the actual manufactured span.
fn bwContactPixel(span: vec2f) -> f32 {
  let width = span * bwFace.pixel;
  return max(width.x, width.y);
}

// Box-filter the overlap, not just the edge. A subpixel trail loses
// contrast in proportion to its width instead of growing with distance.
fn bwBand(d: f32, radius: f32, pixel: f32) -> f32 {
  let width = max(pixel, 0.82 * radius);
  return saturate(min(2.0 * radius, radius + 0.5 * width - abs(d)) / width);
}

fn bwStroke(q: vec2f, extent: vec2f, pixel: f32) -> f32 {
  let pressure = 1.0 - smoothstep(0.38 * extent.x, extent.x, abs(q.x));
  return pressure * bwBand(q.y, extent.y * pressure, pixel);
}

// Four stamped numerals, ordered by the fleet and not by a draw slot.
// The odd factor permutes 0000..9999 without repeating a registration.
fn bwRegistration(f: BwFinish, uv: vec2f, tag: f32) -> BwFinish {
  var out = f;
  let pixel = bwContactPixel(bwFace.span);
  out.metal = 0.16;
  out.roughness = 0.47;
  let visible = 1.0 - smoothstep(0.016, 0.057, pixel);
  if (visible == 0.0) { return out; }
  let serial = u32(round(65536.0 * (${MachineFinish.Registration} - tag)));
  let number = (3769u * serial + 1371u) % 10000u;
  let q = (uv - 0.5) * vec2f(0.426, 0.123);
  let x = abs(q.x);
  let outer = x > 0.083;
  let scale = select(select(100u, 1000u, outer), select(10u, 1u, outer), q.x > 0.0);
  let digit = (number / scale) % 10u;
  const punches = array<u32, 10>(63,6,91,79,102,109,125,7,127,111);
  let bits = punches[digit];
  let p = q - vec2f(sign(q.x) * select(0.049, 0.117, outer), -0.003);
  let a = abs(p);
  let y = select(0.0, sign(p.y) * 0.035, a.y > 0.0175);
  let rail = select(64u, select(8u, 1u, y > 0.0), y != 0.0);
  let post = select(select(16u, 32u, p.y > 0.0), select(4u, 2u, p.y > 0.0), p.x > 0.0);
  let bar = bwBand(p.y - y, 0.0052, pixel) * bwBand(p.x, 0.021, pixel);
  let leg = bwBand(a.x - 0.019, 0.0057, pixel) * bwBand(a.y - 0.0175, 0.016, pixel);
  let dash = bwBand(x, 0.012, pixel) * bwBand(q.y, 0.004, pixel);
  let ink = max(dash, max(select(0.0, bar, (bits & rail) != 0u), select(0.0, leg, (bits & post) != 0u)));
  let bead = bwBand(min(0.206 - x, 0.055 - abs(q.y)), 0.0019, pixel);
  let stud = bwBand(distance(vec2f(x, q.y), vec2f(0.176, 0.023)), 0.0053, pixel);
  let stamp = max(ink, max(stud, bead * 0.69));
  out.color = mix(out.color, vec3f(0.009, 0.018, 0.026), visible * stamp);
  out.roughness -= 0.18 * visible * bead;
  out.slope += visible * ink * vec2f(sign(p.x) * leg, sign(p.y - y) * bar) * 0.21;
  return out;
}

// Thin folded returns on the louvre bank. Integrate neighbouring slots
// into the dark opening before the slats fall below one screen sample.
fn bwCoil(f: BwFinish, uv: vec2f, eye: vec3f) -> BwFinish {
  let span = bwFace.span;
  if (min(span.x, span.y) < 0.24) { return f; }
  let pixel = span * bwFace.pixel;
  let rim = (0.5 - abs(uv - 0.5)) * span;
  let pitch = span / max(vec2f(1.0), round(span / vec2f(0.93, 0.052)));
  let seam = (fract(uv * span / pitch + 0.5) - 0.5) * pitch;
  let brace = bwBand(seam.x, 0.014, pixel.x);
  let lip = bwBand(seam.y, 0.006, pixel.y);
  let frame = max(bwBand(rim.x, 0.028, pixel.x), bwBand(rim.y, 0.028, pixel.y));
  let land = max(frame, brace);
  let edge = 1.0 - smoothstep(0.014, 0.057, pixel.y);
  let shine = saturate(0.44 + 0.92 * dot(eye, bwFace.v));
  var out = f;
  out.color *= 0.26 + 0.29 * shine + (1.08 + 0.9 * shine) * lip;
  out.color = mix(out.color, 2.28 * f.color, land);
  out.roughness = mix(0.67 - 0.19 * lip, f.roughness, land);
  out.slope.y += (0.49 - 0.71 * lip) * (1.0 - land) * edge;
  return out;
}

// The propeller is several centimetres below the stationary wire guard.
// Shift only the rotor plane with the eye; the guard and fixed bridge
// must not rotate. On release integrate bearing drag in closed form,
// including in the first exposure of a rewind and on a parked body.
fn bwFan(f: BwFinish, p: vec3f, uv: vec2f, v: vec3f, tag: f32) -> BwFinish {
  let diameter = bwFace.span.x;
  let pixel = bwContactPixel(bwFace.span);
  let resolved = 1.0 - smoothstep(0.045, 0.13, pixel / diameter);
  if (resolved == 0.0) { return f; }
  let q = uv - 0.5;
  let r = length(q);
  let radial = q / max(0.0001, r);
  let screen = pixel / diameter;
  let rim = smoothstep(0.444 - screen, 0.477 + screen, r);
  let side = vec2f(dot(bwFace.u, v), dot(bwFace.v, v));
  let rotor = q - side * (0.057 / max(0.13, dot(cross(bwFace.u, bwFace.v), v)));
  let speed = 4.1 + 0.83 / diameter;
  var phase = 0.09;
  var pace = 0.0;
  var hand = select(-1.0, 1.0, tag == ${MachineFinish.CounterFan});
  if (tag <= ${MachineFinish.Unplugged}) {
    let stamp = u32((${MachineFinish.Unplugged} - tag) * ${FAN_CODE}.0);
    hand = select(-1.0, 1.0, (stamp & 1u) != 0u);
    if (stamp >= 2u) {
      let cut = f32((stamp >> 1u) - 1u) * ${STEP};
      let time = max(0.0, g.eye.w - cut);
      let tau = 0.86 + 0.72 * diameter;
      pace = exp(-time / tau);
      phase += speed * (cut + tau * (1.0 - pace));
    }
  } else {
    let centre = p.xz - (bwFace.u.xz * q.x + bwFace.v.xz * q.y) * diameter;
    if (bwVoltage(centre) >= 0.2) { phase += g.eye.w * speed; pace = 1.0; }
  }
  let reach = length(rotor);
  let angle = atan2(rotor.y, rotor.x + 0.000001) * 0.15915494;
  let vane = fract(5.0 * (angle * hand - phase + 0.38 * reach));
  let sweep = max(0.028, 0.051 * speed * pace);
  let blade = bwBand(vane - 0.5, 0.21, sweep + 1.4 * screen / max(0.1, reach));
  let sweepLight = mix(0.52, 1.13 + 1.16 * vane, blade);
  let motor = 1.0 - smoothstep(0.091 - screen, 0.12 + screen, reach);
  let inside = mix(0.22, mix(sweepLight, 2.19, motor), 1.0 - smoothstep(0.41, 0.45, reach));
  let ring = bwBand(fract(r * 17.0) - 0.5, 0.057, min(1.0, 17.0 * screen));
  let spoke = bwBand(min(min(abs(q.x), abs(q.y)), abs(abs(q.x) - abs(q.y)) * 0.707), 0.008, screen);
  let steel = max(max(spoke, ring), rim);
  let bevel = bwBand(r - 0.463, 0.014, screen);
  var out = f;
  out.color *= mix(1.0, mix(inside, 3.17 - 0.58 * rim, steel), resolved);
  out.roughness = mix(f.roughness, 0.65 - 0.27 * steel, resolved);
  out.slope += radial * (0.28 * resolved * bevel);
  return out;
}

// One 14 x 20 mm impression in finger coordinates (+Y to the fingertip).
// A displaced core recurves into two open legs. Below ridge resolution
// retain the mean transfer, then integrate away the entire pad.
// X is fractional transfer, YZ the normal tilt in the finger frame.
fn bwHandling(q: vec2f, footprint: f32) -> vec3f {
  if (footprint >= 0.014) { return vec3f(0.0); }
  let r = length(q * vec2f(1.42857, 1.0));
  let aa = 0.0018 + 0.55 * footprint;
  let pressure = (1.0 - smoothstep(0.010 - aa, 0.010 + aa, r)) *
                 (1.0 - smoothstep(0.004, 0.014, footprint));
  if (pressure == 0.0 || footprint >= 0.00025) {
    return vec3f(pressure * 0.39, 0.0, 0.0);
  }
  let y = q.y - 0.0016;
  let x = q.x + 0.00085 + y * (0.09 + 8.0 * y);
  let leg = select(1.0, 0.24, y < 0.0);
  let radius = length(vec2f(x, leg * y));
  let gradient = vec2f(x, leg * leg * y + (0.09 + 16.0 * y) * x) / max(radius, 0.00028);
  // A discontinuous transfer, not a set of embossed rings. The film is
  // under a micron high. Remove both slopes and contrast before Nyquist.
  let phase = radius * (6.2831853 / 0.00053);
  let resolved = 1.0 - smoothstep(0.000105, 0.00025, footprint * max(1.0, length(gradient)));
  let load = smoothstep(0.09, 0.55, bwNoise(q * vec2f(1250.0, 940.0)));
  let ridges = load * (0.48 + 0.46 * cos(phase));
  return pressure * vec3f(mix(0.39, ridges, resolved), gradient * (0.009 * load * resolved * sin(phase)));
}

// Two fingers lift at different times. A short drag remains behind the
// heavier pad, with a fine deposit at one side of the swept film.
fn bwLift(q: vec2f, pixel: f32) -> vec3f {
  if (pixel >= 0.014 || any(abs(q) > vec2f(0.048))) { return vec3f(0.0); }
  let d = vec2f(dot(q, vec2f(0.8, -0.6)), dot(q, vec2f(0.6, 0.8)));
  let pad = bwHandling(d, pixel);
  let partial = bwHandling(d - vec2f(0.018, -0.004), pixel) * smoothstep(-0.009, 0.0, d.y);
  let tail = d.yx + vec2f(0.017, 0.0);
  let drag = bwStroke(tail, vec2f(0.018, 0.005), pixel) * 0.22 +
             bwStroke(tail - vec2f(0.0, 0.004), vec2f(0.015, 0.00065), pixel) * 0.36;
  let film = select(pad, 0.74 * partial, pad.x < 0.74 * partial.x);
  let slope = vec2f(0.8, -0.6) * film.y + vec2f(0.6, 0.8) * film.z;
  return vec3f(film.x + drag * (1.0 - smoothstep(0.004, 0.014, pixel)), slope);
}

// A V cut has two facets, not a dark pencil line. Integrate each half
// separately: a pixel containing both sees roughness but no net slope.
fn bwScratch(q: vec2f, footprint: f32) -> f32 {
  if (footprint >= 0.0006) { return 0.0; }
  let side = 0.5 * q.x;
  let difference = bwBand(q.y - side, side, footprint) - bwBand(q.y + side, side, footprint);
  return difference * (1.0 - smoothstep(0.0002, 0.0006, footprint));
}

// The low three bits name a specific local contact face. The remaining
// six pick a resting position, never a world cell or a draw-stream index.
fn bwContactMetal(stock: BwFinish, uv: vec2f, code: u32, incidence: f32) -> BwFinish {
  let span = bwFace.span;
  let pixel = bwContactPixel(span);
  let role = code & 7u;
  let pull = role <= 2u;
  let reach = select(0.060, 0.020, pull);
  if (pixel >= reach) { return stock; }
  let fade = 1.0 - smoothstep(0.33 * reach, reach, pixel);
  let seed = bwHash2(vec2f(f32(code >> 3u), f32(role)));
  let shift = seed - 0.5;
  let local = (uv - 0.5) * span;
  var along = vec2f(1.0, 0.0);
  var across = vec2f(0.0, 1.0);
  var polish = 0.0;
  var film = vec3f(0.0);
  var dirt = 0.0;
  var brush: vec2f;
  var score: vec2f;
  var cant = 0.0;
  var run = 0.0;

  if (pull) {
    // +X and -X door faces have opposite U. Work along the car's +Z,
    // with the thumb just above the 90 x 20 mm polished grip.
    if (role == 1u) { along.x = -1.0; }
    let q = vec2f(local.x * along.x - 0.036 * shift, local.y);
    polish = bwStroke(q, vec2f(0.045, 0.010), pixel);
    let thumb = q - vec2f(0.011, 0.007);
    let impression = bwHandling(vec2f(dot(thumb, vec2f(0.8, 0.6)), dot(thumb, vec2f(-0.6, 0.8))), pixel);
    film = vec3f(impression.x, vec2f(0.8, 0.6) * impression.y + vec2f(-0.6, 0.8) * impression.z);
    brush = q;
    dirt = bwStroke(q + vec2f(0.006, 0.013), vec2f(0.054, 0.0025), pixel);
    score = q + vec2f(0.018, 0.004);
    cant = 0.17 + 0.21 * shift;
    run = 0.021;
  } else if (role == 7u) {
    // Bitt: U winds from +X towards -Z, V rises up the drum. Two
    // overlapping rope turns scour the shaft; no hand oil or cap rings.
    if (uv.y < 0.25 || uv.y > 0.80) { return stock; }
    let bearing = cos(6.2831853 * (uv.x - seed));
    let track = local.y - 0.012 - 0.034 * shift - 0.012 * bearing;
    let load = 0.73 + 0.27 * bearing;
    polish = load * (bwBand(track, 0.024, pixel) + 0.78 * bwBand(track + 0.047, 0.022, pixel));
    dirt = bwBand(track - 0.028, 0.004, pixel) * load;
    // Periodic at the unrolled seam, following the rope rather than V.
    brush = vec2f(0.16 * bearing, track);
    score = vec2f(local.x - 0.58 * shift * span.x, track + 0.010);
    cant = 0.052 * shift;
    run = 0.085;
  } else {
    // Coping top: UV is (+X,-Z). Rotate to (facade right, outward)
    // for -X,+X,-Z,+Z respectively. Measure from the room-side lip.
    if (role <= 4u) {
      along = vec2f(0.0, select(-1.0, 1.0, role == 4u));
    } else if (role == 5u) {
      along.x = -1.0;
    }
    across = vec2f(along.y, -along.x);
    let x = dot(local, along) - 0.58 * shift * dot(span, abs(along));
    let y = dot(local, across) + 0.5 * dot(span, abs(across)) - 0.050;
    if (abs(y) > 0.075 || abs(x) > 0.88) { return stock; }
    let rest = 0.19 + 0.068 * shift;
    let lane = vec2f(abs(x) - rest, y + 0.012 * x);
    polish = 0.49 * bwStroke(lane, vec2f(0.64, 0.030), pixel) +
             0.51 * bwStroke(lane, vec2f(0.096, 0.025), pixel);
    dirt = bwStroke(lane - vec2f(0.032, 0.031), vec2f(0.31, 0.003), pixel);
    film = bwLift(vec2f(x + rest, y - 0.017), pixel);
    brush = vec2f(x, y);
    score = vec2f(x - rest, y + 0.005);
    cant = 0.054 + 0.083 * shift;
    run = 0.048;
  }

  var finish = stock;
  var scuff = 0.0;
  if (pixel < 0.014 && abs(score.x) < run) {
    // A ring or trapped grit drags one tapered 0.4 mm score through
    // the broader haze of micro-abrasions. Transform back to the UV basis.
    let d = score.y - cant * score.x;
    let radius = 0.0002 * (1.0 - smoothstep(0.32 * run, run, abs(score.x)));
    let groove = bwBand(d, radius, pixel);
    let haze = bwStroke(vec2f(score.x, d + 0.001), vec2f(run, 0.0021), pixel);
    scuff = max(groove, 0.46 * haze) * (1.0 - smoothstep(0.004, 0.014, pixel));
    finish.slope -= (across - cant * along) * (0.105 * bwScratch(vec2f(radius, d), pixel));
  }
  // The pressed pull has a shallow crown inside its rolled edges.
  if (pull) { finish.slope += local * vec2f(0.28, 3.4) * fade; }
  // Directional tooth worn down on the bearing and clogged at its lip.
  // Keep the fine brushing out of distant passes, including oblique ones.
  var tooth = 0.0;
  if (pixel < 0.0012 && (pull || polish + dirt > 0.0)) {
    let grain = bwNoise(brush * vec2f(115.0, 660.0) + seed * 13.0) - 0.5;
    let coarse = grain * (1.0 - smoothstep(0.00048, 0.0012, pixel));
    dirt *= 1.0 + 1.52 * coarse;
    tooth = 0.42 * coarse;
    if (pixel < 0.00024) {
      let fine = bwNoise(brush * vec2f(77.0, 3850.0) + seed * 29.0) - 0.5;
      tooth += fine * (1.0 - smoothstep(0.000086, 0.00024, pixel));
    }
    tooth *= select(0.37 * polish, 0.46 - 0.24 * polish, pull);
    finish.slope += across * (0.026 * tooth);
  }
  // The oil/metal interface loses conductor contrast even in shade.
  // At grazing incidence the outer dielectric reflection takes over.
  let oil = saturate(film.x) * fade;
  finish.slope += along * film.y + across * film.z;
  finish.roughness += fade * (0.14 * film.x - 0.087 * polish + 0.13 * scuff + 0.17 * dirt + 0.108 * tooth);
  finish.metal += fade * (0.095 * polish - 0.32 * dirt);
  finish.color *= 1.0 + 0.088 * tooth - fade * dirt * vec3f(0.21, 0.29, 0.37);
  finish.color *= 1.0 - oil * saturate(1.55 * incidence) * vec3f(0.205, 0.242, 0.265);
  return finish;
}

fn bwCanopy(p: vec3f, n: vec3f, v: vec3f, uv: vec2f, base: vec3f, footprint: f32) -> BwFinish {
  let q = (uv - 0.5) * bwFace.span;
  let rim = 0.5 * bwFace.span - abs(q);
  let edge = min(rim.x, rim.y);
  let aa = 0.008 + footprint * 0.52;
  let clear = smoothstep(0.026 - aa, 0.026 + aa, edge);
  let resolved = (1.0 - smoothstep(0.11, 0.41, footprint)) *
                 (1.0 - smoothstep(0.19, 0.63, max(bwFace.pixel.x, bwFace.pixel.y)));
  let curve = (uv - 0.5) * vec2f(0.12, 0.055) * resolved;
  let lateral = vec2f(dot(bwFace.u, v), dot(bwFace.v, v));
  let inside = uv - (bwPaneShift(lateral, 0.009) + lateral * 0.24) / bwFace.span;
  let dash = smoothstep(0.04, 0.37, inside.y);
  let interior = base * (0.12 + clear * mix(0.25, 0.13 + 0.28 * dash, resolved));
  bwCoatImage = bwGlassImage(p, bwBend(n, curve), v, 0.52, resolved, 0.0) * (0.27 + 0.67 * clear);
  return BwFinish(interior, 0.155 + 0.15 * (1.0 - clear), 0.045, vec3f(0.0), curve);
}

// Rounded, filtered cross-section of a padded seat or head restraint.
fn bwUpholstery(q: vec2f, size: vec2f, aa: f32) -> f32 {
  let d = abs(q) - size + 0.043;
  let edge = length(max(d, vec2f(0.0))) + min(0.0, max(d.x, d.y)) - 0.043;
  return 1.0 - smoothstep(-aa, aa, edge);
}

// Only the sedan's three cabin charts use this ray. All four windows
// share the origin halfway between the belt and the headlining. The
// actual mesh bows; the far aperture uses its raked station planes.
var<private> bwCabinPoint: vec3f;
var<private> bwCabinRay: vec3f;

// RGB: reflected upholstery and trim. A: transmission through the
// opposite window, after the posts, seats and belt occlude it.
fn bwSedan(flank: bool, rear: bool, tint: f32, aa: f32, tag: f32,
           glance: f32, brace: f32) -> vec4f {
  let d = normalize(bwCabinRay);
  // The estate's longer roof moves the upper return, not the parcel shelf.
  let tail = select(0.637, 0.196, tag == -0.125 || tag <= -0.375);
  let outside = select(vec3f(0.0, 0.855, -0.528), vec3f(0.0, tail, 0.528), rear);
  let face = normalize(select(outside, vec3f(sign(bwCabinPoint.x) * 0.528, 0.168, 0.0), flank));
  // Refract across the 6 mm laminate, then resume the original bearing.
  let cosine = saturate(-dot(d, face));
  let through = (d + face * cosine) * inverseSqrt(1.3104 + cosine * cosine) - face;
  let entry = bwCabinPoint + vec3f(0.0, 0.264, 0.0) + 0.006 * through;
  let rake = vec4f(0.168, 0.168, 0.855, tail) / 0.528;
  let width = vec4f(0.866, 0.866, 1.506, 1.506);
  let gap = width - rake * entry.y - vec4f(entry.x, -entry.x, -entry.z, entry.z);
  let rate = vec4f(d.x, -d.x, -d.z, d.z) + rake * d.y;
  let travel = max(gap, vec4f(0.008)) / max(rate, vec4f(0.001));
  let side = min(travel.x, travel.y);
  let end = min(travel.z, travel.w);
  let depth = min(3.5, min(side, end));
  let back = entry + d * depth;
  let rim = width - rake * back.y - vec4f(back.x, -back.x, -back.z, back.z);
  let divider = abs(back.z - 0.015 - 0.11 * back.y) - 0.063;
  let border = select(min(rim.x, rim.y), min(rim.z, rim.w), side < end) - 0.17;
  let aperture = min(min(back.y - 0.044, 0.49 - back.y),
                     select(border, min(divider, border), side < end));
  let blur = aa * (1.0 + 0.39 * depth);
  var light = smoothstep(-blur, blur, aperture);
  let reveal = smoothstep(-0.12, 0.065, aperture);
  let card = smoothstep(-0.32, 0.03, back.y);
  var inside = mix(vec3f(0.008, 0.011, 0.014), vec3f(0.026, 0.028, 0.028), card);
  inside *= 0.53 + 0.55 * reveal;
  light *= 0.68 + 0.32 * smoothstep(0.0, 0.14, aperture);

  // Project each of the four squabs onto the vertical plane normal to
  // the sightline. A head restraint is narrow edge-on; its stems and the
  // setback of the shoulders remain fixed when viewed through another light.
  let reach = max(length(d.xz), 0.001);
  let axis = d.xz / reach;
  let x = vec4f(-0.408, 0.408, -0.408, 0.408) - entry.x;
  let z = vec4f(-0.158, -0.158, 0.812, 0.812) - entry.z;
  let t = (x * axis.x + z * axis.y) / reach;
  let height = entry.y + d.y * t;
  let u = x * axis.y - z * axis.x;
  let clip = max(-t, t - depth);
  let shoulder = vec4f(0.159, 0.159, 0.102, 0.102);
  let y = height - shoulder;
  let across = abs(u - axis.x * height * 0.22);
  let seatWidth = 0.103 + 0.152 * axis.y * axis.y;
  let cushion = max(across - seatWidth, y + across * across * 0.72);
  let rest = abs(u - 0.048 * axis.x);
  let padWidth = 0.076 + 0.069 * axis.y * axis.y;
  let pad = max(rest - padWidth, abs(y - 0.125) - 0.096 + rest * rest * 1.32);
  let stem = max(abs(rest - 0.055 * abs(axis.y)) - 0.009, abs(y - 0.012) - 0.031);
  let edge = max(clip, min(cushion, min(pad, stem)));
  let nearest = min(min(edge.x, edge.y), min(edge.z, edge.w));
  let cover = 1.0 - smoothstep(-aa, aa, nearest);
  // Rounded bolsters take light from the opposite window. Leave a dark
  // welt around the inset panel rather than outlining all four seats.
  let cloth = mix(vec3f(0.026, 0.034, 0.039), vec3f(0.155, 0.119, 0.078), tint);
  let roll = smoothstep(-0.054, 0.0, nearest);
  let welt = 1.0 - smoothstep(0.0, 0.006 + aa, abs(nearest + 0.031));
  inside = mix(inside, cloth * (0.36 + 0.73 * roll - 0.18 * welt), cover);
  light *= 1.0 - cover;

  let first = select(vec4f(depth), t, edge < vec4f(0.0));
  var stop = min(min(first.x, first.y), min(first.z, first.w));
  if (tag <= -0.25) {
    // Occupied long-roof cars carry a rider on the rear kerb-side seat.
    // Reuse that seat's projection, shifting forward of its restraint.
    // Test against all four seats and also close the ray for the driver.
    if (tag <= -0.375) {
      let lean = 0.18 + 0.118 * brace;
      let row = t.w - lean * axis.y / reach;
      let q = vec2f(u.w + lean * axis.x, entry.y + d.y * row);
      let head = q - vec2f(0.0, 0.296 - 0.049 * brace);
      let skull = length(head * vec2f(1.0, 0.788)) - 0.101;
      let jacket = length(vec2f(q.x / (0.118 + 0.089 * axis.y * axis.y), (q.y - 0.024) * 5.1));
      let edge = max(min(skull, (jacket - 1.0) * 0.151), max(-row, row - stop));
      let rider = 1.0 - smoothstep(-aa, aa, edge);
      let fringe = head.y + q.x * axis.x * 0.68 - 0.097 * axis.y;
      let face = mix(vec3f(0.224, 0.113, 0.069), vec3f(0.026, 0.017, 0.012),
                     smoothstep(-0.057 - aa, -0.008 + aa, fringe));
      let fabric = mix(vec3f(0.119, 0.041, 0.029), vec3f(0.079, 0.129, 0.136), tint);
      inside = mix(inside, mix(face, fabric, smoothstep(-aa, aa, skull)), rider);
      light *= 1.0 - rider;
      stop = select(stop, row, edge < 0.0);
    }
    // The driver leans forward of the left restraint. Project the skull,
    // jacket and hands separately. Clip them against *nearer* upholstery:
    // from behind the driver can only be seen above or beside a headrest.
    let dx = vec4f(-0.379 + 0.054 * glance, -0.402, -0.545, -0.251) - entry.x;
    let dz = vec4f(-0.33 - 0.093 * brace, -0.266 - 0.048 * brace, -0.601, -0.601) - entry.z;
    let reachT = (dx * axis.x + dz * axis.y) / reach;
    let lateral = dx * axis.y - dz * axis.x;
    let above = entry.y + reachT * d.y - vec4f(0.326 - 0.041 * brace, 0.053, 0.157, 0.157);
    let wide = vec4f(0.107, 0.118 + 0.101 * axis.y * axis.y, 0.049, 0.049);
    let vertical = vec4f(0.134, 0.191, 0.058, 0.058);
    let radius = lateral * lateral / (wide * wide) + above * above / (vertical * vertical);
    let limit = max(-reachT, reachT - depth);
    let silhouette = max((radius - 1.0) * (0.5 * min(wide, vertical)), limit);
    let visible = 1.0 - smoothstep(vec4f(-aa), vec4f(aa), max(silhouette, reachT - stop));
    // Rotate the exposed cheek from forehead to nape independently of
    // the sprung body. The hairline stays legible from the kerb.
    let gaze = vec2f(glance, sqrt(1.0 - glance * glance));
    let cheek = (axis.y * gaze.y - axis.x * gaze.x) * sqrt(saturate(1.0 - radius.x)) -
                dot(axis, gaze.yx) * lateral.x * 9.35;
    let brow = above.x + 0.017 * brace - 0.092 * cheek;
    let faceLight = 1.0 - smoothstep(-0.032 - aa, 0.008 + aa, brow);
    let skin = vec3f(0.235, 0.126, 0.072) * (0.7 + 0.54 * tint);
    let hair = vec3f(0.015, 0.012, 0.009);
    let coat = mix(vec3f(0.029, 0.053, 0.081), vec3f(0.105, 0.083, 0.067), tint);
    var jacket = coat * (0.61 + 0.72 * smoothstep(-0.06, 0.126, above.y));
    if (aa < 0.046) {
      // Follow both wrists down to the elbows in the same projected
      // plane as the driver. Clip at the nearer seat, not the door.
      let elbow = 0.272 - 0.048 * brace;
      let run = axis.y * vec2f(0.048, -0.048) - axis.x * elbow;
      let along = (axis.x * vec2f(0.048, -0.048) + axis.y * elbow) / reach;
      let drop = d.y * along + 0.127;
      let s = saturate((run * lateral.zw + drop * above.zw) * -1.0 /
                       max(vec2f(0.0001), run * run + drop * drop));
      let du = lateral.zw + s * run;
      let dh = above.zw + s * drop;
      let arm = sqrt(du * du + dh * dh) - (0.041 + 0.031 * s);
      let at = reachT.zw + along * s;
      let sleeve = max(arm, max(-at, at - stop));
      let arms = 1.0 - smoothstep(-aa, aa, min(sleeve.x, sleeve.y));
      inside = mix(inside, coat, arms);
      light *= 1.0 - arms;
      // Diagonal webbing runs from the outboard shoulder to the inboard
      // hip. Its apparent width contracts to the side of the squab.
      let strap = abs(lateral.y - (0.036 + 0.84 * above.y) * axis.y + 0.077 * axis.x);
      let web = (1.0 - smoothstep(0.029 - aa, 0.029 + aa, strap)) * smoothstep(0.08, 0.55, axis.y);
      jacket = mix(jacket, vec3f(0.009, 0.011, 0.013), web);
    }
    inside = mix(inside, jacket, visible.y);
    inside = mix(inside, mix(hair, skin * (0.73 + 0.47 * cheek), faceLight), visible.x);
    light *= 1.0 - max(visible.x, visible.y);
    // The wheel is a tilted hoop between the wrists and instrument hood.
    let tilt = d.z - 0.39 * d.y;
    let hit = -(entry.z + 0.602 - 0.39 * (entry.y - 0.107)) * sign(tilt) / max(abs(tilt), 0.001);
    let at = entry.xy + d.xy * hit + vec2f(0.398, -0.107);
    let hoop = abs(length(at * vec2f(1.0, 1.073)) - 0.17) - 0.018;
    let wheel = 1.0 - smoothstep(-aa, aa, max(hoop, max(-hit, hit - stop)));
    let grip = max(visible.z, visible.w);
    inside = mix(mix(inside, vec3f(0.011), wheel), skin, grip);
    light *= 1.0 - max(grip, wheel);
  }

  // The dash and parcel shelf cut across the lower part of the raked
  // screens. A raised instrument binnacle sits on the driver's side.
  let belt = entry.xz + d.xz * clamp((entry.y - 0.048) / max(0.001, -d.y), 0.0, depth);
  let hood = 1.0 - smoothstep(0.135, 0.243, abs(belt.x + 0.395));
  let lip = max(-belt.y - 0.746 + 0.10 * hood, belt.y - 0.89);
  let deck = smoothstep(-aa, aa, lip) * (1.0 - smoothstep(0.048 - aa, 0.048 + aa, back.y));
  inside = mix(inside, vec3f(0.032, 0.034, 0.035) * (1.0 - 0.43 * hood), deck);
  // A mirror on a short header stem cuts the bright exit pupil when
  // seen through the backlight as well as through the windscreen.
  if (aa < 0.048 && abs(d.z) > 0.01) {
    let hit = (-0.649 - entry.z) / d.z;
    let q = entry.xy + d.xy * hit - vec2f(0.0, 0.418);
    let rim = max(abs(q.x) - 0.127, abs(q.y) + 0.77 * q.x * q.x - 0.043);
    let mount = max(abs(q.x) - 0.014, abs(q.y - 0.076) - 0.047);
    let edge = max(min(rim, mount), max(-hit, hit - stop));
    let mirror = (1.0 - smoothstep(-aa, aa, edge)) * (1.0 - smoothstep(0.022, 0.048, aa));
    inside = mix(inside, vec3f(0.012, 0.014, 0.016), mirror);
    light *= 1.0 - mirror;
  }
  return vec4f(inside, light * (1.0 - deck));
}

// The vehicle meshes put the four large sheets on separate UV islands.
// U runs along the axle or wheelbase, V measures true height above the
// belt. Undo the rake of this sheet before projecting into the cabin:
// an eye at headrest height sees a level row even through a sloped screen.
fn bwCabin(p: vec3f, n: vec3f, v: vec3f, uv: vec2f, base: vec3f, footprint: f32,
           pane: f32, model: f32, tag: f32) -> BwFinish {
  let flank = pane == 3.0;
  let rear = pane == 2.0;
  let sedan = model == 0.0;
  let bus = model == 1.0;
  let rise = select(select(0.845, 0.991, model == 2.0), select(0.528, 1.26, bus), model < 2.0);
  let halfSpan = 0.5 * bwFace.span.x;
  let rake = sqrt(max(0.0, bwFace.span.y * bwFace.span.y - rise * rise));
  let incidence = clamp(dot(n, v), 0.0, 1.0);
  let lateral = vec2f(dot(bwFace.u, v), dot(bwFace.v, v));
  let q = vec2f((uv.x - 0.5) * bwFace.span.x, uv.y * rise);
  let rim = min(halfSpan - abs(q.x), min(uv.y, 1.0 - uv.y) * bwFace.span.y);
  let aa = 0.006 + 0.57 * footprint;
  let clear = smoothstep(0.033 - aa, 0.033 + aa, rim);
  let detail = (1.0 - smoothstep(0.066, 0.19, footprint)) *
               (1.0 - smoothstep(0.13, 0.46, max(bwFace.pixel.x, bwFace.pixel.y)));
  let tint = clamp(9.0 * base.g - 0.19, 0.0, 1.0);
  let dust = smoothstep(0.065, 0.15, base.r);
  var cabin = base * 0.37;
  var light = vec3f(0.0);
  let pose = u32(-tag * 32768.0);
  let glance = f32(pose & 31u) * select(0.028, -0.028, (pose & 32u) != 0u);
  let brace = f32((pose >> 6u) & 63u) / 63.0;
  if (sedan && detail > 0.0 && !bwPlanar) {
    let view = bwSedan(flank, rear, tint, aa, tag, glance, brace);
    cabin = mix(cabin, view.rgb, detail);
    // Through two tinted sheets the horizon is cooler and brighter
    // than the road. This is admitted daylight, not a powered room.
    let outside = mix(vec3f(0.039, 0.043, 0.041), vec3f(0.105, 0.163, 0.181),
                      smoothstep(-0.32, 0.045, -v.y));
    light = g.horizon.rgb * outside * ((0.59 + 0.73 * tint) * view.a * detail);
  } else if (!sedan && detail > 0.0 && !bwPlanar) {
    let upright = (lateral.y * rise + incidence * rake) / bwFace.span.y;
    let outward = (incidence * rise - lateral.y * rake) / bwFace.span.y;
    let slope = vec2f(lateral.x, upright) / max(0.12, outward);
    let entry = q - bwPaneShift(lateral, 0.006);
    let inset = rake * uv.y;
    let softness = aa * (1.0 + 0.29 * min(length(slope), 4.0));
    // The far window admits sky light only between the belt and header.
    // The cargo bulkhead and the sleeper close the rear of the short cabs.
    let depth = select(1.74, 2.23, flank);
    let back = entry - slope * (depth - inset);
    let opening = min(halfSpan - abs(back.x) - 0.16, min(back.y - 0.042, rise - back.y - 0.04));
    let sky = smoothstep(-softness, softness, opening) * select(0.0, 1.0, flank || bus);
    let roof = smoothstep(rise - softness, rise + softness, back.y);
    var inside = base * (0.21 + 0.8 * sky + 0.16 * roof);
    let seatZ = select(0.27, 0.27 - 5.0 * 0.878, bus);
    let depthZ = select(select(1.232, 1.0, model == 3.0), 1.22, bus);
    let cabWidth = select(select(1.145, 0.963, model == 3.0), 1.214, bus);
    let seatDepth = select(select(depthZ, 1.02, rear), cabWidth - 0.533, flank);
    let seat = entry - slope * max(0.0, seatDepth - inset);
    var offset = abs(seat.x) - 0.533;
    if (flank) {
      offset = seat.x - 0.27;
      if (bus) { offset -= round(offset / 0.878) * 0.878; }
    }
    let shoulder = rise * (0.29 + 0.066 * tint);
    let cushion = bwUpholstery(vec2f(offset - select(0.0, 0.16 * seat.y, flank), seat.y),
                               vec2f(select(0.24, 0.099, flank), shoulder), softness);
    let pad = bwUpholstery(vec2f(offset - select(0.0, 0.047, flank), seat.y - shoulder - 0.126),
                           vec2f(select(0.14, 0.079, flank), 0.103), softness);
    let cloth = mix(vec3f(0.013, 0.016, 0.018), vec3f(0.128, 0.106, 0.075), tint);
    inside = mix(inside, cloth * (0.41 + 0.34 * pad), max(pad, cushion));
    var cover = max(pad, cushion);
    // The front row has a driver only with the same live-cabin tag as
    // a saloon. The side chart runs towards the back on both flanks.
    if (tag <= -0.25 && !rear) {
      let left = dot(cross(bwFace.u, bwFace.v), n) > 0.0;
      let across = cabWidth + select(0.533, -0.533, left);
      let reach = select(depthZ - 0.19 - 0.076 * brace, across, flank);
      let at = entry - slope * max(0.0, reach - inset);
      let q = at - vec2f(select(-0.533, seatZ - 0.19, flank), shoulder);
      let body = bwUpholstery(q + vec2f(select(0.0, -0.07, flank), 0.145),
                              vec2f(select(0.219, 0.135, flank), 0.201), softness);
      let head = q - vec2f(select(0.068 * glance, -0.098 * brace, flank), 0.174 - 0.048 * brace);
      let face = 1.0 - smoothstep(0.113 - softness, 0.113 + softness, length(head * vec2f(1.0, 0.79)));
      let turn = select(-head.x * glance, head.x * 0.6 + select(-0.08, 0.08, left) * glance, flank);
      let hair = smoothstep(0.03 - softness, 0.071 + softness, head.y + turn);
      let skin = vec3f(0.238, 0.137, 0.079) * (0.72 + 0.43 * tint);
      let visible = select(1.0, 1.0 - cover, flank && !left);
      let strap = abs(q.x + 0.139 + 0.81 * q.y);
      let web = select(1.0 - smoothstep(0.03 - softness, 0.03 + softness, strap), 0.0, flank);
      let shirt = mix(vec3f(0.044, 0.077, 0.109), vec3f(0.011), web);
      inside = mix(inside, shirt, body * visible);
      inside = mix(inside, mix(skin, vec3f(0.013, 0.011, 0.009), hair), face * visible);
      cover = max(cover, max(body, face));
    }
    if (bus) {
      if (flank && tag <= -0.25) {
        // Nearest window row, in the same metric seat chart on both
        // sides. Leave the front cab and the two boarding wells open.
        let row = round((seat.x - 0.27 + 0.24) / 0.878);
        let left = dot(cross(bwFace.u, bwFace.v), n) > 0.0;
        let rider = fract(0.47 * row + tint + select(0.0, 0.34, left));
        let door = !left && (row < -3.0 || row == 1.0);
        if (row > -5.0 && row < 6.0 && rider > 0.27 && !door) {
          let lean = 0.194 + 0.056 * rider + (0.085 + 0.04 * rider) * brace;
          let q = vec2f(seat.x - 0.27 - 0.878 * row + lean, seat.y - shoulder - 0.082 * rider);
          let head = q - vec2f(0.0, 0.138 - 0.053 * brace);
          let face = 1.0 - smoothstep(0.102 - softness, 0.102 + softness, length(head * vec2f(1.0, 0.8)));
          let hair = smoothstep(-softness, 0.058 + softness, head.y + head.x * 0.69);
          let skin = vec3f(0.226, 0.121, 0.071) * (0.38 + rider);
          let coat = mix(vec3f(0.171, 0.048, 0.02), vec3f(0.036, 0.122, 0.144), rider);
          let body = bwUpholstery(q - vec2f(0.07, -0.153), vec2f(0.133, 0.211), softness);
          inside = mix(inside, coat, body);
          inside = mix(inside, mix(skin, vec3f(0.018, 0.014, 0.011), hair), face);
          cover = max(cover, max(body, face));
        }
      }
      // Brass stanchions on the aisle, behind the near seat backs.
      let aisle = entry - slope * max(0.0, select(1.58, 0.82, flank) - inset);
      let gap = select(abs(aisle.x - 0.286), abs(aisle.x - round(aisle.x / 1.756) * 1.756), flank);
      let bar = (1.0 - smoothstep(0.0, 0.037 + softness, gap)) * 0.037 / max(0.037, softness);
      inside = mix(inside, vec3f(0.25, 0.135, 0.036), bar * (1.0 - cover));
      cover = max(cover, bar);
    }
    // Dash, rear parcel shelf and the roll at the top of the door card
    // lie nearer than the seats and therefore cross them as the eye moves.
    let dash = entry - slope * max(0.0, select(0.49, 0.105, flank) - inset);
    let lip = select(0.056, 0.013, rear || flank) - 0.039 * dash.x * dash.x;
    let panel = 1.0 - smoothstep(lip - softness, lip + softness, dash.y);
    inside = mix(inside, vec3f(0.012, 0.016, 0.018), panel);
    cabin = mix(cabin, inside, detail);
    light = g.horizon.rgb * (0.092 * detail * sky * (1.0 - max(panel, cover)));
  }
  var oil = 0.0;
  var relief = vec2f(0.0);
  if (flank && sedan && !bwPlanar && footprint < 0.014) {
    // Both flank islands run towards +Z. The front pull at Z=-0.099
    // is 190 mm forward of the UV midpoint. V includes the glass rake.
    let span = vec2f(3.012, length(vec2f(0.528, 0.168)));
    let side = select(-1.0, 1.0, dot(cross(bwFace.u, bwFace.v), n) < 0.0);
    let contact = vec2f(side * ((uv.x - 0.5) * span.x + 0.190), (uv.y - 0.38) * span.y);
    let transfer = bwLift(contact, bwContactPixel(span)) * clear * (1.0 - dust);
    oil = saturate(transfer.x);
    relief = transfer.yz * vec2f(side, 1.0);
  }
  let bow = (uv - 0.5) * vec2f(select(0.227, 0.11, flank), 0.069);
  let curve = bow * detail + relief;
  let fresnel = bwPow5(1.0 - incidence);
  let transmission = clear * (1.0 - fresnel) * (1.0 - 0.81 * dust) * (1.0 - 0.16 * oil);
  let image = bwGlassImage(p, bwBend(n, curve), v, tint, detail, 0.0);
  // The clear laminate already reflects at its first surface in bwShade.
  // Only the residual return from the tinted backing belongs in the coat.
  // Clearer laminated front lights on working cabs. The oblique image
  // still takes over at grazing incidence, regardless of the tint.
  let backing = select(select(0.032 + 0.092 * tint, 0.061 + 0.143 * tint, flank || rear),
                       0.018 + 0.074 * tint, sedan);
  bwCoatImage = image * (0.052 + clear * (backing + 0.61 * fresnel)) /
                (1.0 + 1.4 * dust + 0.68 * oil);
  let frit = mix(vec3f(0.009, 0.012, 0.014), base, dust);
  let haze = mix(frit, cabin, transmission) + vec3f(0.017, 0.016, 0.014) * oil;
  return BwFinish(haze, 0.128 + 0.13 * (1.0 - clear) + 0.27 * dust + 0.16 * oil,
                  0.016, light * transmission, curve);
}

// Two scales of the existing coating scan: chalky islands in the paint
// and narrow paths where water has carried fines away from a fitting.
fn bwFreightWash(q: vec2f, pixel: vec2f) -> vec2f {
  let ground = vec2f(0.167, 0.229);
  let flow = vec2f(0.78, 0.1145);
  let a = textureSampleLevel(maps, tileSampler, q * ground, 5,
            max(1.0, log2(512.0 * max(pixel.x * ground.x, pixel.y * ground.y)))).g;
  let b = textureSampleLevel(maps, tileSampler, q * flow + vec2f(0.31, 0.67), 5,
            max(1.0, log2(512.0 * max(pixel.x * flow.x, pixel.y * flow.y)))).g;
  return clamp((vec2f(0.533) - vec2f(a, b)) * 12.0, vec2f(-0.6), vec2f(0.6));
}

fn bwFreight(uv: vec2f, base: vec3f, tag: f32, footprint: f32) -> BwFinish {
  let carbon = bwCarbon(base);
  var coat = BwFinish(base, mix(0.39, 0.79, carbon), 0.07 * (1.0 - carbon), vec3f(0), vec2f(0));
  let detail = bwFaceDetail(footprint);
  if (detail == 0.0) { return coat; }
  var wash = vec2f(0);
  var dirt = 0.0;
  var scuff = 0.0;
  var oil = 0.0;
  var fade = 0.0;
  if (tag <= -0.25) {
    // Forty-foot box. Register each crown with its own press station;
    // use fixed sheet dimensions rather than screen derivatives as UVs.
    let span = bwFace.span;
    let rib = tag < -0.25;
    let roof = select(span.y > 6.0, span.y < 0.5, rib);
    let station = round(-256.0 * tag) - 96.0;
    let z = select(11.93 * (uv.x - 0.5), station * 0.274 + (uv.x - 0.5) * 0.146, rib);
    let y = 2.4 * (uv.y - 0.5);
    let q = select(vec2f(z, y), vec2f(2.4 * (uv.x - 0.5),
      select(11.93 * (0.5 - uv.y), station * 0.274 + (0.5 - uv.y) * 0.146, rib)), roof);
    let pixel = bwFace.pixel * span;
    wash = bwFreightWash(q, pixel);
    let edge = select(1.18 - abs(y), 1.16 - abs(q.x), roof);
    let rim = 1.0 - smoothstep(0.03, 0.32, edge - 0.19 * wash.y);
    let kick = select(1.0 - smoothstep(-1.15, -0.64, y - 0.28 * wash.x), 0.0, roof);
    dirt = 0.29 * rim + 0.44 * kick + select(0.12, 0.0, rib);
    scuff = rim * saturate(0.13 + wash.x + wash.y);
    fade = select(0.03, 0.21, roof);
    // Rounded press edges. Don't emboss the broad sheet between ribs.
    if (rib && span.x < 0.3) {
      let lip = bwBand(0.146 * (0.5 - abs(uv.x - 0.5)), 0.019, pixel.x);
      coat.slope.x = sign(uv.x - 0.5) * 0.32 * lip * detail;
      fade += lip * 0.12;
    }
  } else if (tag > -0.09375) {
    // Cylinder U runs from +X over the crown; V is the train's +Z.
    // Put the wash join underneath, not down the visible right flank.
    let arc = 8.734 * (fract(uv.x + 0.25) - 0.5);
    let z = 11.2 * (uv.y - 0.5);
    let pixel = bwFace.pixel.yx * vec2f(11.2, 8.734);
    wash = bwFreightWash(vec2f(z, arc), pixel);
    let side = abs(arc);
    let saddle = abs(z) - 4.6;
    let end = 5.6 - abs(z);
    let shoulder = min(abs(saddle), end);
    let seat = 1.0 - smoothstep(0.067, 0.34, shoulder - 0.13 * wash.x);
    let joint = abs(z) - 1.32;
    let bead = bwToolJoint(joint, pixel.x, 0.029);
    let stripe = bwBand(joint, 0.114, pixel.x + 0.03);
    let heel = smoothstep(2.28, 4.19, side + 0.41 * wash.x);
    // Runoff is concentrated below the manway and access ladder, not
    // repeated at every weld. A brushed repair stripe seals each joint.
    let spill = 1.0 - smoothstep(0.19, 0.86, abs(z + 0.337) - 0.24 * wash.y);
    oil = spill * (1.0 - smoothstep(0.35, 3.56, side - 1.15 * wash.y));
    dirt = 0.36 * heel + 0.39 * seat + 0.15 * stripe + 0.55 * bead.x;
    scuff = seat * saturate(0.18 + wash.x + 0.59 * wash.y);
    fade = select(0.0, -0.11, joint < 0.0) + 0.13 * bead.x;
    coat.slope.y = -sign(z) * 0.24 * bead.y * detail;
    coat.roughness -= 0.09 * stripe * detail;
  } else {
    // Project the dished head onto its original transverse plane. Both
    // poles close cleanly. Two fans of road dirt rise behind the wheels.
    let radius = 1.4 * cos(3.141593 * (uv.y - 0.5));
    let a = 6.283185 * uv.x;
    let xy = radius * vec2f(cos(a), sin(a));
    wash = bwFreightWash(xy + vec2f(tag * 17.0, 0.0), vec2f(footprint));
    let wheels = 1.0 - smoothstep(0.069, 0.31, abs(abs(xy.x) - 0.75) - 0.14 * wash.y);
    let low = 1.0 - smoothstep(-1.27, 0.15, xy.y - 0.38 * wash.y);
    let rim = smoothstep(1.15, 1.4, radius + 0.14 * wash.x);
    dirt = (0.38 + 0.59 * wheels) * low + 0.26 * rim;
    scuff = rim * smoothstep(0.45, 1.16, xy.y) * saturate(0.36 + wash.x + wash.y);
  }
  let deposit = saturate(dirt + 0.18 * wash.x + 0.12 * wash.y);
  let fresh = detail * (1.0 - carbon);
  let chalk = fade - 0.21 * wash.x - 0.1 * wash.y;
  coat.color *= 1.0 + detail * (chalk - deposit * vec3f(0.56, 0.63, 0.69) - 0.43 * oil);
  coat.color = mix(coat.color, vec3f(0.184, 0.076, 0.031), 0.72 * scuff * fresh);
  coat.roughness += fresh * (0.26 * deposit + 0.14 * scuff - 0.11 * oil + 0.12 * wash.x);
  return coat;
}

fn bwPlating(uv: vec2f, base: vec3f, metal: bool, footprint: f32) -> BwFinish {
  if (bwOxideBar) {
    // Rust is a rough dielectric over the conductor. Leave some burnished
    // iron on the rolled ribs and a dark root on each bent segment.
    let q = uv * bwFace.span;
    var rib = 0.23;
    if (footprint < 0.044 && !bwPlanar) {
      rib = mix(rib, bwStripe((q.y + 0.41 * q.x) / 0.063, 0.23, footprint / 0.063),
                1.0 - smoothstep(0.015, 0.044, footprint));
    }
    let root = 1.0 - smoothstep(0.0, 0.14 + footprint, q.y);
    let scale = vec3f(1.05, 1.09, 1.02) * (1.0 - 0.46 * root);
    return BwFinish(base * scale * (1.0 + 0.58 * rib), 0.73 - 0.32 * rib,
                    0.11 + 0.53 * rib, vec3f(0.0), vec2f(0.0));
  }
  let span = bwFace.span;
  let small = min(span.x, span.y);
  // A rail narrower than a pixel integrates both rolled sides of its
  // section. Widen the specular lobe instead of flashing a mirror facet.
  let fine = smoothstep(0.19, 0.92, max(bwFace.pixel.x, bwFace.pixel.y));
  let rough = select(0.31, 0.355 + 0.055 * g.climate.y, metal) + 0.17 * fine;
  let carbon = bwCarbon(base);
  var finish = BwFinish(base, mix(rough, 0.79, carbon), select(0.08, 0.67, metal) * (1.0 - carbon),
                        vec3f(0.0), vec2f(0.0));
  let detail = bwFaceDetail(footprint);
  if (detail == 0.0 || small < 0.016) { return finish; }
  let q = (uv - 0.5) * span;
  let rim = 0.5 * span - abs(q);
  let edge = min(rim.x, rim.y);
  let pixel = span * bwFace.pixel;
  // A streak in the coating controls its local adhesion, not the colour
  // of the entire blank. Keep the stock in register after a fire repaint.
  let scale = vec2f(0.126, 0.048);
  let origin = span * vec2f(0.057, 0.089);
  let grain = textureSampleLevel(maps, tileSampler, q * scale + origin, 5,
                                 max(1.6, log2(512.0 * max(pixel.x * scale.x, pixel.y * scale.y)))).g;
  let wear = clamp(12.0 * (0.533 - grain), -0.42, 0.56);
  let radius = min(0.19 * small, 0.023 + 0.024 * wear);
  let loss = max(bwBand(rim.x, radius, pixel.x), bwBand(rim.y, radius, pixel.y)) * detail;
  finish.color *= 1.0 - wear * 0.14 * detail - 0.15 * loss;
  finish.roughness += 0.14 * wear * detail + 0.079 * loss;
  var joint = 0.0;
  var fall = (1.0 - uv.y) * span.y;
  // A standing leaf is a single folded blank, not a section of the
  // running sheet stock. The lock and panic bar bridge no random laps.
  if (metal && span.x > 0.65 && span.x < span.y && span.y > 1.8 && span.y < 2.65) {
    let fold = edge - 0.041;
    let width = select(pixel.y, pixel.x, rim.x < rim.y);
    let seam = bwBand(fold, 0.009, width) * detail;
    let turn = bwBand(fold - 0.015, 0.012, width) * detail;
    joint = seam;
    let bevel = select(vec2f(0, sign(q.y)), vec2f(sign(q.x), 0), rim.x < rim.y);
    let foot = 1.0 - smoothstep(0.032, 0.28, q.y + 0.5 * span.y + 0.12 * wear);
    let scuff = foot * saturate(0.45 + 1.46 * wear) * detail;
    finish.color *= 1.0 - 0.76 * seam - 0.25 * loss + 0.19 * turn;
    finish.color = mix(finish.color, vec3f(0.24, 0.211, 0.16), 0.37 * scuff);
    finish.metal *= 1.0 - 0.68 * seam;
    finish.roughness += 0.22 * seam + 0.24 * scuff - 0.13 * turn;
    finish.slope = bevel * (0.27 * turn - 0.17 * seam);
  } else if (small > 1.38 && (span.x > 8.7 || span.y > 3.9)) {
    // Whole courses of rolled stock. Neither a pigment change nor the
    // loss of a lamp can move a weld. No lap across a one-piece cowling.
    let count = max(vec2f(1), round(span / vec2f(5.8, 2.6)));
    let grid = uv * count;
    let pitch = span / count;
    let d = (fract(grid + 0.5) - 0.5) * pitch;
    let panel = bwHash2(floor(grid) + vec2f(7, 23)) - 0.5;
    let press = (fract(grid) - 0.5) * panel;
    let u = bwToolJoint(d.x, pixel.x, 0.018);
    let v = bwToolJoint(d.y, pixel.y, 0.018);
    let crown = max(u.x, v.x) * detail;
    joint = max(bwBand(d.x, 0.023, pixel.x), bwBand(d.y, 0.023, pixel.y)) * detail;
    fall = (1.0 - fract(grid.y)) * pitch.y;
    // A brush-width stripe coat seals the heat-affected zone. When the
    // coat fails, straw oxide grades to blue scale against the hot bead.
    let brush = 0.082 - 0.041 * wear;
    let stripe = max(bwBand(d.x, brush, pixel.x + 0.026), bwBand(d.y, brush, pixel.y + 0.026)) * detail;
    let exposed = saturate(0.13 + wear + 0.62 * carbon);
    finish.color *= 1.0 + 0.13 * panel * detail - 0.38 * joint + 0.21 * crown;
    finish.color *= 1.0 - exposed * (vec3f(0.06, 0.17, 0.29) * stripe + vec3f(0.42, 0.16, -0.25) * joint);
    finish.roughness += 0.089 * panel * detail - 0.09 * stripe * (1.0 - exposed) + 0.22 * joint - 0.13 * crown;
    finish.slope = (press * 0.055 - vec2f(u.y, v.y) * 0.21) * detail;
  }

  // Water starts below a seam. Leave a short stain and, when dry, the
  // mineral front at its end. A slender flange cannot support a broad
  // rust field; even a long sill keeps most of its original coating.
  let opening = max(loss, joint);
  var breach = 0.0;
  let corrosion = wear + 0.14 * bwShelter.water;
  if (max(span.x, span.y) > 0.48 && corrosion > 0.12) {
    let pits = smoothstep(0.12, 0.49, corrosion);
    let reach = min(0.43 * span.y, 0.047 + 0.37 * pits * pits);
    let run = detail * pits * (1.0 - smoothstep(0.0, reach + pixel.y, fall));
    let salt = bwBand(fall - 0.79 * reach, 0.009, pixel.y + 0.012) * pits * detail *
               (1.0 - g.climate.z) * smoothstep(0.11, 0.29, span.y);
    breach = opening * pits * (1.0 - carbon);
    let oxide = breach * select(0.61, 0.86, metal);
    finish.color *= 1.0 - vec3f(0.24, 0.34, 0.42) * run;
    finish.color = mix(finish.color, vec3f(0.142, 0.051, 0.021), oxide);
    finish.color = mix(finish.color, vec3f(0.46, 0.4, 0.31), 0.19 * salt * (1.0 - carbon));
    finish.roughness = mix(finish.roughness + 0.14 * run + 0.064 * salt, 0.78, oxide);
    finish.metal *= 1.0 - oxide;
  }

  // Roll marks run along the long axis. Resolve the transverse tooth
  // separately so a grazing view along a bar still picks up the brush.
  // Only the highest points in a breach polish back through the oxide.
  if ((metal || breach > 0.0) && footprint < 0.036) {
    let draw = select(vec2f(1.21, 0.16), vec2f(0.16, 1.21), span.x >= span.y);
    let texel = 512.0 * pixel * draw;
    let width = max(texel.x, texel.y);
    if (width < 16.0) {
      let stock = textureSampleLevel(maps, tileSampler, q * draw + origin.yx, 12, log2(width)).rgb - 0.502;
      let fineWear = detail * (1.0 - smoothstep(4.0, 16.0, width)) * (1.0 - carbon);
      let buff = max(breach, select(0.0, loss, metal)) * smoothstep(0.006, 0.091, stock.z) * fineWear;
      let tooth = fineWear * select(breach, 1.0, metal);
      finish.slope += stock.xy * draw * (0.39 * tooth);
      finish.color = mix(finish.color, vec3f(0.38, 0.36, 0.329), 0.37 * buff);
      finish.roughness = mix(max(0.19, finish.roughness - 0.84 * stock.z * tooth), 0.23, buff);
      finish.metal = mix(finish.metal, 0.87, buff);
    }
  }
  return finish;
}

fn surface(p: vec3f, n: vec3f, uv: vec2f, base: vec3f, mat: u32, emission: f32,
           voltage: f32, state: texture_2d_array<u32>, box: bool) -> BwReceiver {
  let eye = g.eye.xyz - p;
  let v = normalize(eye);
  let pixel = max(0.00005, -dot(eye, g.fwd.xyz) * (2.0 * g.fwd.w / g.screen.y));
  let footprint = pixel * inverseSqrt(max(0.04, abs(dot(n, v))));
  let coastal = bwCoastalLayer(length(eye), p.y);
  var finish = BwFinish(base, 0.72, 0.0, vec3f(0.0), vec2f(0.0));
  var sheet = uv;
  var power = emission;
  let roofCap = mat == ${Material.Facade}u && abs(n.y) >= 0.72;
  if (!box && bwSection.y > 0.0) {
    // Bound the grazing footprint in the unfolded plane, independent of
    // how narrowly a sliver projects onto its parent's section chart.
    let width = max(footprint, 0.88 * pixel / max(0.001, abs(dot(n, v))));
    finish = bwCasting(n, uv, base, mat == ${Material.Stone}u, width);
  } else if (mat <= ${Material.Roof}u || mat >= ${Material.Sand}u || roofCap) {
    finish = bwMasonry(p, uv, select(mat, ${Material.Roof}u, roofCap), base, footprint);
  } else if (mat == ${Material.Facade}u) {
    finish = bwFacade(p, n, v, uv, base, pixel, coastal, voltage);
  } else if (mat == ${Material.Glass}u) {
    // A pane does not turn into a windscreen as it tips. Thin edge faces,
    // vehicle glazing and cockpit glass have no office behind them.
    let disconnected = emission <= ${UNPOWERED_GLASS};
    let architectural = bwFace.span.y > 1.55 && bwFace.span.x > 0.48;
    // Hard-edged boxes have only the unit chart, including turned
    // corners. The fluted lamp and cabin islands live on indexed meshes.
    if (!box && uv.x > 9.5) {
      // Fluted vehicle lens. The die supplies interpolated transmission
      // and the rolled surface normal; the circuit supplies the bulb.
      let throughput = saturate(uv.x - 10.0);
      // Redistribute the flux across the flutes, not over their
      // bounding rectangle. Projector peaks occupy the smaller area.
      power *= throughput * select(1.4, 2.3, base.g > 0.5);
      finish = BwFinish(base * (0.12 + 0.36 * throughput), 0.137, 0.09, vec3f(0.0), vec2f(0.0));
    } else if (!box && uv.x > 1.5 && emission <= 0.0 && emission > ${UNPOWERED_GLASS}) {
      let island = floor(uv * 0.5 + 0.25);
      sheet = uv - 2.0 * island;
      if (island.x == 4.0 && island.y == 3.0) {
        // Van door glass uses the cab's metric projection but looks into
        // a sealed load bay. Project the row of taped cartons behind both
        // panes before framing it at the split between the two doors.
        let local = (sheet - 0.5) * vec2f(1.926, 0.845) - vec2f(0.0, 0.1275);
        let pane = (local - vec2f(sign(local.x) * 0.47, 0.0)) / vec2f(0.76, 0.73) + 0.5;
        finish = bwCanopy(p, n, v, pane, base, footprint);
        let angle = vec2f(dot(bwFace.u, v), dot(bwFace.v, v)) / max(0.14, dot(n, v));
        let box = local - angle * 0.31;
        let column = round(box.x / 0.52);
        let x = abs(box.x - column * 0.52);
        let aa = 0.005 + footprint;
        let top = -0.145 + column * 0.097;
        let edge = max(max(x - 0.253, abs(box.x) - 0.773), box.y - top);
        let seen = (1.0 - smoothstep(-aa, aa, edge)) * smoothstep(0.28, 0.89, dot(n, v));
        let tape = 1.0 - smoothstep(0.022 - aa, 0.022 + aa, x);
        let kraft = vec3f(0.102, 0.063, 0.035) * (0.88 + 0.19 * column + 0.48 * tape);
        finish.color = mix(finish.color, kraft, seen * (1.0 - smoothstep(0.065, 0.15, base.r)));
      } else if (island.x == 4.0) {
        finish = bwCanopy(p, n, v, sheet, base, footprint);
      } else {
        finish = bwCabin(p, n, v, sheet, base, footprint, island.x, island.y, emission);
      }
    } else if ((disconnected || emission == 0.0) && architectural) {
      finish = bwGlazing(p, n, v, uv, base, coastal, voltage, !disconnected, emission);
    } else if (emission <= 0.0) {
      finish = bwCanopy(p, n, v, uv, base, footprint);
    } else {
      finish = BwFinish(base * 0.54, 0.21, 0.12, vec3f(0.0), vec2f(0.0));
    }
  } else if (mat == ${Material.Metal}u || mat == ${Material.Paint}u) {
    // Aircraft use dark blue metallised canopy stock rather than the
    // architectural glass tag. Keep these continuous, not pressed sheets.
    let optical = mat == ${Material.Metal}u && base.b > 1.55 * base.g &&
                  base.g > 2.4 * base.r && base.b < 0.2;
    if (mat == ${Material.Paint}u && emission < 0.0) {
      if (bwFascia(mat, emission)) {
        finish = bwLightbox(uv, base, emission, voltage);
      } else {
        finish = bwFreight(uv, base, emission, footprint);
      }
    } else if (optical) {
      finish = bwCanopy(p, n, v, uv, base, footprint);
    } else {
      finish = bwPlating(uv, base, mat == ${Material.Metal}u, footprint);
      if (mat == ${Material.Metal}u && emission < 0.0) {
        if (emission > ${MachineFinish.Registration}) {
          if (!bwPlanar) { finish = bwContactMetal(finish, uv, u32(-1024.0 * emission), dot(n, v)); }
        } else if (emission == ${MachineFinish.Coil}) {
          finish = bwCoil(finish, uv, v);
        } else if (emission <= ${MachineFinish.Fan}) {
          finish = bwFan(finish, p, uv, v, emission);
        } else {
          finish = bwRegistration(finish, uv, emission);
        }
      }
    }
  } else if (mat == ${Material.Wood}u && emission <= -0.5) {
    finish = bwJoinery(uv, base, emission);
  } else if (mat == ${Material.Wood}u) {
    let grain = textureSampleLevel(maps, tileSampler, uv * bwFace.span * vec2f(1.2, 0.18), 2,
                                   log2(614.4 * footprint)).r;
    finish.color *= 0.53 + grain;
    finish.roughness += 0.32 * (grain - 0.45);
  } else if (mat == ${Material.Rubber}u) {
    finish.roughness = 0.91;
  }
  let plated = mat == ${Material.Metal}u || mat == ${Material.Paint}u || mat == ${Material.Glass}u;
  let reach = select(0.54, 0.94, plated) + 1.5 * g.tide.y;
  let live = bwFlood.size.x != 0u;
  let low = select(g.tide.x, min(g.tide.x, bwFlood.low), live);
  let high = select(g.tide.x, max(g.tide.x, bwFlood.high), live);
  let bank = mat == ${Material.Stone}u || mat == ${Material.Sand}u || mat == ${Material.Earth}u;
  let fringe = select(reach, 1.02 + 1.32 * g.tide.y, bank);
  let nearSeam = !bwPlanar && pixel < 0.42 && p.y >= low && p.y < high + reach;
  let nearBank = bank && pixel < 1.6 && p.y >= low && p.y < high + fringe;
  var column = vec4f(g.tide.x, 0, 0, 0);
  var moisture = g.climate.z * bwRainAccess();
  if (live && (nearBank || nearSeam || (p.y < high + 0.18 && n.y > 0.0 && finish.roughness > 0.48))) {
    column = bwFloodAt(p.xz);
    // Residue follows the exposed bed and its markings, not decks above it.
    if (column.w > moisture && n.y > 0.0 && finish.roughness > 0.48) {
      let contact = 1.0 - smoothstep(0.08, 0.18, abs(p.y - groundAt(p.xz)));
      moisture = max(moisture, contact * column.w);
    }
  }
  if (moisture > 0.0 && mat == ${Material.Marking}u && n.y > 0.94) {
    // Thermoplastic sheds before the bare breaks in its edge. A raised
    // insert drains faster still, except where the tooling has chipped.
    let stand = select(0.87, 0.46 * bwPavement.x, bwPavement.x > 0.0);
    let head = -stand - 5.25 * bwPavement.z;
    let water = bwStreetFilm(p.xz, footprint, 0.706 * moisture, bwPavement.y, head);
    let coat = water.y * smoothstep(0.994, 0.9998, n.y);
    finish.color *= 1.0 - 0.23 * water.x - 0.34 * coat;
    finish.roughness = mix(mix(finish.roughness, 0.32, water.x), 0.13, coat);
    finish.slope *= 1.0 - 0.91 * coat;
  } else if (moisture > 0.0 && finish.roughness > 0.48) {
    let film = moisture * smoothstep(-0.1, 0.94, n.y);
    finish.color *= 1.0 - 0.19 * film;
    finish.roughness = mix(finish.roughness, 0.36, film * 0.81);
  }
  let height = p.y - column.x;
  let overWater = (nearSeam || nearBank) && height >= 0.0 && height < fringe && bwOverWater(p.xz, state, column);
  if (bank && overWater) {
    let grit = clamp(1.9 * (finish.color.g / max(0.025, base.g) - 1.0), -0.65, 0.65);
    let wash = bwBankWash(height, select(0.0, 1.0, mat == ${Material.Sand}u), grit,
                          footprint * length(n.xz)) * (1.0 - smoothstep(0.55, 1.6, pixel));
    finish.color *= 1.0 + 0.32 * wash.y - vec3f(0.57, 0.45, 0.40) * wash.x;
    finish.roughness = mix(finish.roughness, 0.35, wash.x);
  }
  // The survey already tests connected water on the air side of a pier.
  // Its salt front can sit above the instantaneous swash and above dry
  // terrain under a projecting coping. Keep the zone off roofs and glass.
  let iron = mat == ${Material.Metal}u || mat == ${Material.Paint}u;
  if (bwShelter.water > 0.0 && (iron || mat == ${Material.Concrete}u || mat == ${Material.Stone}u)) {
    let porous = saturate(1.0 - abs(n.y));
    let breakUp = clamp(finish.roughness - select(0.74, 0.39, iron), -0.24, 0.24);
    let front = p.y - g.tide.x - (0.67 + 1.5 * g.tide.y + 1.3 * breakUp);
    let spray = porous * bwShelter.water * (1.0 - smoothstep(0.44, 1.27, footprint));
    let residue = bwBand(front, 0.11, 0.14 + footprint) * spray;
    let soak = (1.0 - smoothstep(-0.52 - footprint, 0.19 + footprint, front)) * spray;
    if (iron) {
      let oxide = soak * saturate(0.31 + 1.75 * breakUp);
      finish.color = mix(finish.color, vec3f(0.147, 0.052, 0.023), oxide);
      finish.metal *= 1.0 - oxide;
      finish.roughness = mix(finish.roughness, 0.78, oxide);
    } else {
      finish.color *= 1.0 - vec3f(0.45, 0.29, 0.36) * soak;
      finish.roughness = mix(finish.roughness, 0.46, soak);
    }
    finish.color += vec3f(0.13, 0.122, 0.094) * residue;
    finish.roughness += 0.11 * residue;
  }
  // Ease pigment contrast without greying the solar key, room lights or fire.
  let gray = dot(finish.color, vec3f(0.2126, 0.7152, 0.0722));
  finish.color = mix(finish.color, vec3f(gray), 0.17 * coastal);
  let normal = bwBend(n, finish.slope);
  let light = finish.glow + base * (max(0.0, power) * voltage);
  let broken = mat == ${Material.Ruin}u;

  // Restrict the wet seam to actual freeboard above flooded terrain. A
  // vertical or sloping plate catches a brighter meniscus than a flat deck.
  if (!nearSeam || !overWater || height >= reach) {
    return bwRecord(p, normal, finish.color, finish.roughness, finish.metal, light, broken, vec2f(0));
  }
  let wash = bwSwash(p.xz);
  let rise = g.tide.y * (0.24 + 1.74 * wash);
  let depth = max(0.0, rise - height) / max(0.38, v.y);
  let seam = 1.0 - smoothstep(0.02, 0.15 + pixel, abs(height - rise));
  let rim = min(sheet, 1.0 - sheet);
  let lip = 1.0 - smoothstep(0.0, 0.035, min(rim.x, rim.y));
  let grazing = 1.0 - clamp(dot(n, v), 0.0, 1.0);
  let coat = (1.0 - smoothstep(0.0, reach, height)) * (0.018 + 0.12 * lip + 0.085 * grazing * grazing);
  let flecks = smoothstep(0.3, 0.79, wash);
  let glint = (coat + seam * (0.21 - 0.14 * abs(n.y))) * (0.12 + 0.88 * flecks);
  let meniscus = vec2f(depth / (0.24 + depth), 2.0 * glint);
  return bwRecord(p, normal, finish.color, finish.roughness, finish.metal, light, broken, meniscus);
}
`
