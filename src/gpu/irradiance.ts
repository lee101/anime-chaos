import { Material, Shape } from '../core/scene'
import { atmosphere } from './atmosphere'
import { donorGrid, donorSurvey } from './donor'
import { globals, PROBE_SIZE, WEATHER_SIZE, type Stage } from './frame'
import { OCCLUDER_STRIDE } from './occluders'
import { transient } from './transient'

// Inject one area-weighted surface sample per live structural part into the
// coarse grid. Storage follows the fine cover pages, cleared with them. Using
// integers keeps different workgroup orders and replays bit-identical here.
export const injection = donorGrid + /* wgsl */ `
// A pale substrate and a darker top sheet are not two side-by-side
// donors. Depth-rank the actual horizontal faces at 3 m centres. The
// 14-bit height resolves even thin laminates; max is order independent.
fn geoDeck(item: GeoInstance, size: vec3f, pigment: vec3f) {
  // Resolve the top in its current pose. A floor starting to pitch
  // during collapse must not lose the whole sheet on the first tick.
  let dy = geoLocal(item.rotation, vec3f(0,1,0));
  if (abs(dy.y) < 0.8) { return; }
  let dx = geoLocal(item.rotation, vec3f(1,0,0));
  let dz = geoLocal(item.rotation, vec3f(0,0,1));
  let h = size * 0.5;
  let span = vec2f(dot(abs(dx), h), dot(abs(dz), h));
  let centre = item.centre.xz - bwProbeOrigin().xz - 1.5;
  let first = max(vec2i(0), vec2i(ceil((centre - span) / 3.0)));
  let last = min(vec2i(63), vec2i(floor((centre + span) / 3.0)));
  let c = vec3u(round(63.0 * pigment));
  let color = c.r | (c.g << 6u) | (c.b << 12u);
  let top = sign(dy.y) * h.y;
  for (var z = first.y; z <= last.y; z++) {
    let row = dz * (f32(z) * 3.0 - centre.y);
    for (var x = first.x; x <= last.x; x++) {
      let point = row + dx * (f32(x) * 3.0 - centre.x);
      let lift = (top - point.y) / dy.y;
      let y = item.centre.y + lift;
      if (y > -2.0 && y < 126.0 && all(abs(point.xz + dy.xz * lift) <= h.xz)) {
        let word = (u32((y + 2.0) * 128.0) << 18u) | color;
        atomicMax(&geoCover[bwDeckWord(vec2u(u32(x), u32(z)))], word);
      }
    }
  }
}
fn geoDeposit(item: GeoInstance, shape: u32, mat: u32, retained: u32) {
  if (shape != ${Shape.Box}u && shape != ${Shape.Cylinder}u) { return; }
  let cell = (item.centre - bwProbeOrigin()) / bwProbePitch;
  if (any(cell < vec3f(0)) || any(cell >= bwProbeSize)) { return; }
  let size = abs(item.dimensions);
  let face = size * size.yzx;
  let area = min(60.0, max(face.x, max(face.y, face.z)));
  if (area < 0.19 || mat == ${Material.Marking}u || mat == ${Material.Leaf}u) { return; }
  let s = unpack4x8unorm(item.tag).bgr;
  let rgb = select(pow((s + 0.055) / 1.055, vec3f(2.4)), s / 12.92, s <= vec3f(0.04045));
  let at = bwProbeAddress(vec3u(cell));
  let diffuse = select(0.85, 0.13, mat == ${Material.Glass}u || mat == ${Material.Metal}u);
  let weight = round(64.0 * area);
  let tint = vec3u(round(rgb * (diffuse * weight)));
  atomicAdd(&geoCover[at], tint.r);
  atomicAdd(&geoCover[at + 1u], tint.g);
  atomicAdd(&geoCover[at + 2u], tint.b);
  atomicAdd(&geoCover[at + 3u], u32(weight));
  if (g.climate.y == 0.0 && shape == ${Shape.Box}u && face.z >= 4.5 &&
      min(size.x, size.z) >= max(1.5, 2.0 * size.y)) {
    // Horizontal glass has a transmitted substrate as well as its film.
    geoDeck(item, size, rgb * select(diffuse, 0.58, mat == ${Material.Glass}u));
  }
  if (all(g.climate.yzw == vec3f(0)) || (item.emission < 0.0 && !bwFascia(mat, item.emission))) { return; }
  if (item.emission == 0.0 &&
      (mat != ${Material.Glass}u || size.y <= 1.55 || min(size.x, size.z) > 0.48)) { return; }
  let exitance = geoFlux(item, retained, rgb, max(size.x, size.z));
  if (all(exitance == vec3f(0))) { return; }
  let flux = vec3u(round(min(exitance, vec3f(8)) * weight));
  atomicAdd(&geoCover[at + 4u], flux.r);
  atomicAdd(&geoCover[at + 5u], flux.g);
  atomicAdd(&geoCover[at + 6u], flux.b);
}
`

// A hemispherical sample is not a copy of the sky colormap. Trace the
// structural mask towards it, replacing the blocked part by the spectrum
// of the wall it saw. Lighting and occupancy are freshly integrated each
// frame, including reflections, off-camera rooms and falling structures.
const solve = donorSurvey + /* wgsl */ `
@group(0) @binding(10) var result: texture_storage_3d<rgba16float, write>;
@group(0) @binding(14) var weather: texture_storage_2d<rgba16float, write>;

// One solve for probe, mirror, sky, cockpit and opaque receivers. The
// 4 m grid snaps to world cells so panning cannot drag weather ashore.
@compute @workgroup_size(8,8)
fn traceWeather(@builtin(global_invocation_id) id: vec3u) {
  if (id.y < u32(bwSolarSide)) {
    if (g.sun.y <= 0.0) { return; }
    let scale = 1.0 / max(0.01, g.sun.y);
    let datum = (floor(0.25*g.focus.xz) + vec2f(id.xy) + 0.5 - 0.5*bwSolarSide) * 4.0;
    let trades = bwTrades(vec3f(datum.x, 0, datum.y), g.sun.xyz, scale, 4.0, false);
    var ice = 0.0;
    if ((5400.0 - 975.0) * scale < 36000.0) {
      ice = bwIceColumn(datum + (scale * 5400.0) * g.sun.xz, 4.0);
    }
    textureStore(weather, id.xy, vec4f(trades.depth + bwMarineDepth(scale), ice, 0, 0));
  } else if (id.y < u32(bwWeatherSize.y)) {
    let t = f32(id.x) / (bwSolarSide - 1.0);
    let mu = 1.0 - 2.0*t*t;
    var phase = bwAirPhase(mu);
    var window = (f32(id.y) - bwSolarSide) / bwSkySteps;
    if (window > 1.0) {
      // Low-window diffuse cone: same Rayleigh term, broader aerosol.
      let chord = 1.1849 - 0.86 * mu;
      phase.y = 0.064863 * inverseSqrt(chord) / chord;
      window = 0.0;
    }
    textureStore(weather, id.xy, vec4f(bwSkyProfile(mu, phase, window), 1));
  }
}

fn probeKey(p: vec3f) -> f32 {
  let s = (g.sunVP[1] * vec4f(p, 1)).xyz;
  return textureSampleCompareLevel(shadowMap, shadowCmp, s.xy * vec2f(0.5, -0.5) + 0.5, 1, s.z);
}

fn probeMaterial(at: u32) -> vec3f {
  let tint = vec3f(vec3u(bwCover[at], bwCover[at+1u], bwCover[at+2u]));
  let weight = f32(bwCover[at+3u]);
  // A single steel lintel must not tint an entire storey.
  return (tint + vec3f(134, 126, 112)) / (weight + 512.0);
}

fn probeEmit(at: u32) -> vec3f {
  let flux = vec3f(vec3u(bwCover[at+4u], bwCover[at+5u], bwCover[at+6u]));
  return min(vec3f(1.6), flux / max(64.0 * 40.8, f32(bwCover[at+3u]) * 0.46));
}

// The fourth -Y alpha in each cluster is free (3 x 11 bits cover all
// transients). Use 1024 for a ground-plane light grid and 3072 for 96
// first-blocker distances per lens. Both views have the same horizontal
// eye and car list. Only the eight appended records participate here.
fn probeRoad(id: vec3u) -> f32 {
  let count = u32(g.gust.w);
  let slot = (id.x >> 1u) + 16u * (id.z >> 1u) + 256u * id.y;
  if (slot < 1024u) {
    let cell = vec2u(slot & 31u, slot >> 5u);
    let p = g.eye.xz + (vec2f(cell) - 15.5) * 8.0;
    var mask = 0u;
    for (var j = 0u; j < count; j++) {
      let source = lightList[32u + j];
      let v = p - source.pos.xz;
      let gap = max(vec2f(0), abs(v) - 4.01);
      if (dot(gap, gap) >= 1024.0) { continue; }
      // Bound each cone by the farthest edge projected onto its axis.
      let pitch = inverseSqrt(max(0.001, dot(source.pad, source.pad)));
      let axis = source.pad * pitch;
      let extent = 4.01 * (abs(axis.x) + abs(axis.y));
      let run = dot(v, axis);
      let reach = extent - source.radius / pitch;
      let width = max(0.84 * (run + reach), 1.32 * (reach - run));
      let side = abs(dot(v, vec2f(-axis.y, axis.x)));
      if (width > 0.0 && side < width + extent + 0.001 * f32(source.color & 65535u)) {
        mask |= 1u << j;
      }
    }
    return f32(mask);
  }

  let lens = (slot - 1024u) / 96u;
  let index = lens >> 2u;
  if (index >= count) { return 0.0; }
  let car = lightList[32u + index];
  let head = (lens & 2u) == 0u;
  let along = select(-car.radius, car.radius, head);
  let offset = select(-0.001, 0.001, (lens & 1u) != 0u) * f32(car.color & 65535u);
  let forward = car.pad * inverseSqrt(max(0.001, dot(car.pad, car.pad)));
  let side = vec2f(-forward.y, forward.x);
  let start = car.pos.xz + along * car.pad + offset * side;
  let height = car.pos.y + along * car.power;
  let u = f32((slot - 1024u) % 96u) * (2.0 / 95.0) - 1.0;
  let ray = normalize(select(-forward, forward, head) + side * (u * select(1.32, 0.84, head)));
  let limit = select(24.0, 32.0, head);
  var stop = limit + 2.0;

  // A dipped fan runs close to axle height. Sample one low row of the
  // structural bitfield, above the kerb. Mesh traffic is absent from that
  // field; intersect its oriented bumper-to-bumper footprint separately.
  let origin = (vec3f(start.x, height, start.y) - bwCoverOrigin()) / bwCell;
  if (origin.y >= 0.0 && origin.y < 256.0) {
    let page = (u32(origin.y) >> 5u) * 65536u;
    let bit = 1u << (u32(origin.y) & 31u);
    let step = ray / bwCell.xz;
    for (var t = 0.54; t < limit; t += 0.72) {
      let q = origin.xz + t * step;
      if (any(q < vec2f(0, 2)) || any(q >= vec2f(256, 255))) { break; }
      if ((bwCover[page + u32(q.x) + u32(q.y) * 256u] & bit) == 0u) { continue; }
      stop = t;
      break;
    }
  }
  for (var j = 0u; j < count; j++) {
    if (j == index) { continue; }
    let other = lightList[32u + j];
    if (abs(other.pos.y - height) > 0.80) { continue; }
    let axis = other.pad;
    let local = mat2x2f(vec2f(axis.x, -axis.y), vec2f(axis.y, axis.x));
    let centre = local * (other.pos.xz - start);
    let footprint = vec2f(other.radius, 0.23 + 0.001 * f32(other.color & 65535u));
    let dir = local * ray;
    let inv = select(vec2f(-1), vec2f(1), dir >= vec2f(0)) / max(abs(dir), vec2f(0.00001));
    let mid = centre * inv;
    let extent = footprint * abs(inv);
    let enter = mid - extent;
    let exit = mid + extent;
    let near = max(0.0, max(enter.x, enter.y));
    if (near < min(exit.x, exit.y)) { stop = min(stop, near); }
  }
  // Moving armour casts into this fan even off screen. Cull whole bodies
  // and high joints before intersecting the low cross sections.
  for (var first = 0; first < ${2 * OCCLUDER_STRIDE}; first += ${OCCLUDER_STRIDE}) {
    let bound = g.bodies[first];
    let gap = bound.xz - start;
    if (bound.w == 0.0 || dot(gap, gap) > 2.0 * (bound.w + stop * stop)) { continue; }
    for (var i = 1; i < ${OCCLUDER_STRIDE}; i++) {
      let site = g.bodies[first + i];
      let dy = site.y - height;
      if (dy * dy >= site.w) { continue; }
      let d = site.xz - start;
      let t = dot(ray, d);
      let chord = site.w - dy * dy - dot(d, d) + t * t;
      if (chord > 0.0 && t > 0.0) { stop = min(stop, max(0.0, t - sqrt(chord))); }
    }
  }
  return stop;
}

// The down-facing lobe has exactly zero sky visibility. In its unused
// alpha store conservative light lists, one 2x2x2 block per cluster.
// Two ranges (pool and polished image), three exact 11-bit half-float
// integers each. Clamp the source too: the outside bins extend to infinity.
fn probeLights(id: vec3u) -> f32 {
  let count = u32(g.wind.w);
  let start = 11u * ((id.x & 1u) + 2u * (id.z & 1u));
  if (start == 33u && g.gust.w > 0.0) { return probeRoad(id); }
  if (count <= 3u || start >= count) { return 0.0; }
  let pitch = vec3f(24, 16, 24);
  let focus = vec3f(g.focus.x, 0, g.focus.z);
  let halfGrid = 0.5 * bwProbeSize;
  let centre = vec3f(id >> vec3u(1)) + 0.5;
  let reach = select(1.0 / (1.0 - 0.6 * g.climate.y), 9.0, (id.y & 1u) != 0u);
  var mask = 0u;
  for (var j = start; j < min(count, start + 11u); j++) {
    let light = lightList[j];
    let cell = (light.pos - focus) / pitch + vec3f(8, 0, 8);
    let delta = abs(clamp(cell, vec3f(0), halfGrid) - centre);
    let gap = max(vec3f(0), (delta - 0.5) * pitch - 0.005);
    if (dot(gap, gap) <= reach * light.radius * light.radius) { mask |= 1u << (j - start); }
  }
  return f32(mask);
}

// All 64 sites in a group see the same remote sky. Local cover, clouds
// and the colour of the first solid along a ray still vary at every site.
var<workgroup> probeVault: array<vec3f, 56>;

// Each lane bins the emitters for one 36 m cube. A 4³ group plus the
// longest ray (58 m) fits in the resulting 144 m block. These lists are
// for diffuse donors, not the receiver's direct / polished atlas lists.
var<workgroup> probeCorner: vec3f;
var<workgroup> probeBins: array<u32, 64>;
var<workgroup> probeFlux: array<vec3f, 32>;
var<workgroup> probeSource: array<vec4f, 32>;

fn probeBin(id: vec3u, lane: u32) {
  let centre = bwProbeOrigin() + (vec3f(id & vec3u(0xfffffffcu)) + 2.0) * bwProbePitch;
  let corner = centre - 72.0;
  if (lane == 0u) { probeCorner = corner; }
  let count = u32(g.wind.w);
  if (lane < count) {
    let light = lightList[lane];
    probeFlux[lane] = rgb(light.color) * light.power;
    probeSource[lane] = vec4f(light.pos, light.radius * light.radius);
  }
  let index = (vec3u(lane) >> vec3u(0, 2, 4)) & vec3u(3u);
  let mid = corner + 36.0 * vec3f(index) + 18.0;
  let edge = 1.0 - 0.6 * g.climate.y;
  var mask = 0u;
  for (var j = 0u; j < count; j++) {
    let light = lightList[j];
    let gap = max(vec3f(0), abs(light.pos - mid) - 18.0);
    if (dot(gap, gap) * edge < light.radius * light.radius + 144.0) { mask |= 1u << j; }
  }
  probeBins[lane] = mask;
}

// The return travels source -> first visible wall or floor -> probe.
// This second leg already occupies one angular sector of the quadrature;
// don't attenuate it a second time by inverse distance squared.
fn probeReturn(p: vec3f, n: vec3f, travel: f32, albedo: vec3f) -> vec3f {
  let receiver = p + n * vec3f(0.95, 0.49, 0.95);
  var incoming = vec3f(0);
  if (g.bolt.w > 0.0) {
    let moment = bwStrokeMoment(p, n);
    let irradiance = dot(n, moment);
    if (irradiance > 0.0) {
      let open = bwStrokeVisibility(p, receiver, normalize(moment));
      incoming = BW_STROKE_RGB * (irradiance * open);
    }
  }
  if (g.wind.w > 0.0) {
    let cell = vec3u((p - probeCorner) / 36.0);
    var mask = probeBins[cell.x + 4u * cell.y + 16u * cell.z];
    // Filter a point pool over the projected sector, up to two probe
    // pitches. The second moment of bwPool over a plane is 0.082 R²
    // (0.171 at night). Add the variance of a 1/14-sphere cap and
    // conserve integrated flux by scaling the peak by the area ratio.
    let night = g.climate.y;
    let footprint = min(144.0, travel * travel * (1.74 - 0.91 * night));
    while (mask != 0u) {
      let j = firstTrailingBit(mask);
      mask &= mask - 1u;
      let source = probeSource[j];
      let delta = source.xyz - p;
      let d2 = dot(delta, delta);
      let area = source.w + footprint;
      if (d2 * (1.0 - 0.6 * night) >= area) { continue; }
      let direction = delta * inverseSqrt(max(0.01, d2));
      let x = d2 / area;
      let weight = bwPoolScatter(bwSourceSine(x), dot(n, direction)) * bwPoolWindow(x, night);
      let flux = probeFlux[j] * (weight * (source.w / area));
      if (max(flux.r, max(flux.g, flux.b)) < 0.001) { continue; }
      var open = 1.0;
      if (d2 > 1.69) {
        open = bwPoolPassage(receiver, source.xyz, direction, sqrt(source.w), d2);
      }
      incoming += flux * open;
    }
  }
  // Same finite-donor shoulder as the near-field horizon exchange.
  // Limit the whole spectrum together to preserve hot flame colours.
  let reflected = incoming * albedo;
  let peak = max(reflected.r, max(reflected.g, reflected.b));
  return reflected / (1.0 + 0.36 * max(0.0, peak - 1.0));
}

// A vertical interval occupies at most two pages. Mask off both ends:
// countLeadingZeros on a reversed ray must not see the next storey.
fn probeSlice(column: u32, lo: u32, hi: u32) -> u32 {
  let at = column + (lo >> 5u) * 65536u;
  let bit = lo & 31u;
  var word = bwCover[at] >> bit;
  if ((lo >> 5u) != (hi >> 5u)) { word |= bwCover[at + 65536u] << (32u - bit); }
  return word & (0xffffffffu >> (31u - (hi - lo)));
}

struct ProbeFace {
  p: vec3f,
  n: vec3f,
  travel: f32,
  rim: vec2f,
}

// The lattice lies on column corners. Visit every crossed column near
// the probe, then widen the footprint as the sector diverges. A plumb
// ray can cover 27 height bits at once without missing a single deck.
fn probeTrace(p: vec3f, d: vec3f) -> ProbeFace {
  var face: ProbeFace;
  let grid = (p - bwCoverOrigin()) / bwCell;
  let stride = d / bwCell;
  let level = d.y == 0.0;
  let plumb = abs(d.y) == 1.0;
  let step = select(select(1.2990381, 0.75, level), 27.0 * bwCell.y, plumb);
  var travel = 0.5 * step;
  for (var i = 0; i < 13 && travel < 58.0; i++) {
    let t = travel;
    travel += select(max(step, (t + 0.5 * step) * 0.38), step, plumb);
    let q = grid + stride * t;
    if (q.x < 0.0 || q.x >= 256.0 || q.z < 2.0 || q.z >= 255.0) { break; }
    let reach = select(max(0.375, 0.084 * t) / bwCell.y, 13.5, plumb);
    // Read a margin on diagonals to tell walls from horizontal skins.
    let span = select(reach + select(2.0, 0.0, plumb), 15.0, level);
    if (q.y + span < 0.0 || q.y - span >= 256.0) { continue; }
    let low = u32(max(0.0, q.y - span));
    let high = u32(min(255.0, q.y + span));
    let column = u32(q.x) + 256u * u32(q.z);
    let cells = probeSlice(column, low, high);
    if (cells == 0u) { continue; }
    let hit = p + d * t;
    if (level) {
      // Find the connected wall interval nearest the horizon. A low
      // parapet can fill the lower belt without covering any sky. Never
      // extend it through a gap to a higher, disconnected slab.
      let row = u32(clamp(q.y, f32(low), f32(high))) - low;
      let up = countTrailingZeros(cells >> row);
      let down = countLeadingZeros(cells << (31u - row));
      let pick = select(row + up, row - down, down < up);
      let bottom = pick + 1u - countLeadingZeros(~(cells << (31u - pick)));
      let top = pick + countTrailingZeros(~(cells >> pick));
      let h = (vec2f(vec2u(bottom, top)) + f32(low) - q.y) * bwCell.y;
      if (h.x >= 0.318 * t || h.y <= -0.318 * t) { continue; }
      let centre = clamp(q.y, f32(low + bottom) + 0.5, f32(low + top) - 0.5);
      let y = (centre - q.y) * bwCell.y;
      let rim = h * inverseSqrt(t * t + h * h);
      return ProbeFace(hit + vec3f(0, y, 0), -d, t, rim);
    }

    if (q.y + reach < 0.0 || q.y - reach >= 256.0) { continue; }
    let first = u32(max(0.0, q.y - reach)) - low;
    let last = u32(min(255.0, q.y + reach)) - low;
    let run = cells & (0xffffffffu << first) & (0xffffffffu >> (31u - last));
    if (run == 0u) { continue; }
    let pick = select(firstTrailingBit(run), firstLeadingBit(run), d.y < 0.0);
    let row = low + pick;
    if (!plumb && pick >= 2u && ((cells >> (pick - 2u)) & 17u) == 17u) {
      // At a diagonal corner, which exposed face was actually entered?
      // A south wall must not shine just because the sun is in the west.
      var normal = vec3f(-d.x, 0, -d.z) * 1.22474487;
      let back = vec2i(q.xz) - vec2i(sign(d.xz));
      if (back.x >= 0 && back.x < 256 && back.y >= 2 && back.y < 255) {
        let page = (row >> 5u) * 65536u;
        let bit = 1u << (row & 31u);
        let acrossX = (bwCover[page + u32(back.x) + 256u * u32(q.z)] & bit) != 0u;
        let acrossZ = (bwCover[page + u32(q.x) + 256u * u32(back.y)] & bit) != 0u;
        if (acrossX != acrossZ) {
          normal = select(vec3f(-sign(d.x), 0, 0), vec3f(0, 0, -sign(d.z)), acrossX);
        }
      }
      return ProbeFace(hit, normal, t, vec2f(0));
    }
    let y = bwCoverOrigin().y + f32(row + select(0u, 1u, d.y < 0.0)) * bwCell.y;
    if (y <= 0.0) { break; }
    let point = vec3f(hit.x, y, hit.z);
    return ProbeFace(point, vec3f(0, -sign(d.y), 0), max(0.01, abs(y - p.y) / abs(d.y)), vec2f(0));
  }
  return face;
}

// Test the donor's own air column. An unlit rooftop may have the whole
// vault; the slab directly underneath may see only a low strip of it.
// A cast shadow on its own says nothing about that distinction.
fn probeDiffuse(p: vec3f, n: vec3f) -> f32 {
  let q = (p + n * vec3f(1.5, 0.22, 1.5) - bwCoverOrigin()) / bwCell;
  if (any(q < vec3f(0,0,2)) || any(q >= vec3f(256,256,255))) { return 1.0; }
  let low = u32(q.y);
  let roof = probeSlice(u32(q.x) + 256u * u32(q.z), low, min(255u, low + 15u));
  if (roof == 0u) { return 1.0; }
  let h = max(0.0, f32(countTrailingZeros(roof)) - fract(q.y)) * bwCell.y;
  let floorView = saturate(1.25 * h * h / (h * h + 9.0));
  let opening = select(sqrt(floorView) * (1.27 - 0.27 * floorView), floorView, n.y > 0.0);
  return opening + (1.0 - opening) * mix(0.0529, 0.23, opening);
}

fn probeExchange(face: ProbeFace, sky: vec3f, sun: vec3f) -> vec3f {
  let hit = face.p;
  let n = face.n;
  // A resolved deck top is the first free bit. Look just inside the
  // material for its coarse tint, not in the room on the next floor.
  let cell = (hit - 0.5 * bwCell * n - bwProbeOrigin()) / bwProbePitch;
  let at = bwProbeAddress(vec3u(clamp(cell, vec3f(0), bwProbeSize - 1.0)));
  var albedo = probeMaterial(at);
  if (n.y == 1.0 && g.climate.y == 0.0) {
    let tile = (hit.xz - bwProbeOrigin().xz) / 3.0;
    if (all(tile >= vec2f(0)) && all(tile < vec2f(64))) {
      let deck = bwDeckTint(vec2u(tile), hit.y);
      albedo = albedo * (1.0 - deck.w) + deck.rgb;
    }
  }
  var diffuse = 0.09;
  if (n.y >= 0.0) { diffuse = probeDiffuse(hit, n) * (0.56 + 0.44 * n.y); }
  let cosine = max(0.0, dot(n, g.sun.xyz));
  var received = albedo * (sky * diffuse);
  if (cosine > 0.0) {
    let key = probeKey(hit + n * vec3f(0.71, 0.24, 0.71));
    received += albedo * sun * (cosine * key * 0.31831);
  }
  if (g.wind.w > 0.0 || g.bolt.w > 0.0) { received += probeReturn(hit, n, face.travel, albedo); }
  if (any(g.climate.yzw > vec3f(0))) { received += probeEmit(at); }
  return received;
}

fn probePaving(p: vec3f, d: vec3f, sky: vec3f, sun: vec3f) -> vec3f {
  let travel = p.y / -d.y;
  let foot = p + d * travel;
  let floorKey = probeKey(vec3f(foot.x, 0.55, foot.z));
  // The footprint can be bare paving, or include the lighter lower
  // storey and debris. Blend by deposited area, not by a city-wide tint.
  var road = vec3f(0.136, 0.119, 0.103) * (1.0 - 0.28 * g.climate.z);
  var lamps = vec3f(0);
  let lot = (foot.xz - bwProbeOrigin().xz) / bwProbePitch.xz;
  if (all(lot >= vec2f(0)) && all(lot < bwProbeSize.xz)) {
    let at = bwProbeAddress(vec3u(u32(lot.x), 0u, u32(lot.y)));
    let weight = bwCover[at + 3u];
    if (weight != 0u) {
      let area = f32(weight) / 64.0;
      road = mix(road, probeMaterial(at), 0.62 * area / (area + 28.0));
      if (any(g.climate.yzw > vec3f(0))) { lamps = road * probeEmit(at); }
    }
  }
  if (g.climate.y == 0.0 && all(lot >= vec2f(0)) && all(lot < bwProbeSize.xz)) {
    let deck = bwDeckTint(vec2u(2.0 * lot), 0.425);
    road = road * (1.0 - deck.w) + deck.rgb;
  }
  let diffuse = probeDiffuse(foot, vec3f(0,1,0));
  var street = road * (sky * diffuse + sun * (max(0.0, g.sun.y) * 0.31831 * floorKey)) + lamps;
  // The workgroup's emitter bins only cover the local path.
  if ((g.wind.w > 0.0 || g.bolt.w > 0.0) && travel <= 58.0) {
    street += probeReturn(foot, vec3f(0,1,0), travel, road);
  }
  return street;
}

// Fourteen-point Lebedev rule. Each corner serves three lobes, retaining
// five samples per face while tracing four fewer paths per probe.
const corner = 0.577350269;
const directions = array<vec3f, 14>(
  vec3f(1,0,0), vec3f(-1,0,0), vec3f(0,1,0), vec3f(0,-1,0), vec3f(0,0,1), vec3f(0,0,-1),
  vec3f(1,1,1)*corner, vec3f(-1,1,1)*corner, vec3f(1,-1,1)*corner, vec3f(-1,-1,1)*corner,
  vec3f(1,1,-1)*corner, vec3f(-1,1,-1)*corner, vec3f(1,-1,-1)*corner, vec3f(-1,-1,-1)*corner
);

@compute @workgroup_size(4, 4, 4)
fn illuminate(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  // Four angular strata per open sector. A single ray can sit in a
  // silver lining while the rest of the sector is dark. Include the
  // actual wind-driven deck, as seen by water, but never the disc.
  if (lane < 56u) {
    let ray = directions[lane >> 2u];
    if (ray.y >= 0.0) {
      let axis = normalize(vec3f(ray.x, max(0.24, ray.y), ray.z));
      let side = select(vec3f(-ray.z, 0, ray.x), vec3f(1, 0, 0), ray.y == 1.0);
      let u = normalize(side);
      let v = cross(u, axis);
      let dx = select(-0.25, 0.25, (lane & 1u) != 0u);
      let dy = select(-1.0, 1.0, (lane & 2u) != 0u) * select(0.21, 0.13, ray.y == 0.0);
      let direction = normalize(axis + dx * u + dy * v);
      probeVault[lane] = bwReflectedSky(g.focus.xyz, direction, 0.095);
    }
  }
  if (g.wind.w > 0.0) { probeBin(id, lane); }
  workgroupBarrier();
  // Cell centres coincide with the decks every other storey. Put the
  // survey in the middle of a room, mirrored by bwNeighbourhood.
  let p = bwProbeOrigin() + (vec3f(id) + vec3f(0.5, 0.25, 0.5)) * bwProbePitch;
  let transmission = bwSunTransmission(p);
  let sun = g.sunlight.rgb * (g.sun.w * transmission);
  let sky = bwDiffuseVault(transmission);
  let contrast = 0.62 - 0.47 * g.climate.y - 0.42 * g.climate.z;
  var x = vec4f(0); var y = vec4f(0); var z = vec4f(0);
  var nx = vec4f(0); var ny = vec4f(0); var nz = vec4f(0);
  var highBelt = vec4f(0);
  var lowBelt = vec4f(0);
  var gaps = vec4f(0);
  for (var i = 0; i < 14; i++) {
    let d = directions[i];
    var dome = vec3f(0);
    if (d.y >= 0.0) {
      let j = 4 * i;
      let sector = 0.25 * (probeVault[j] + probeVault[j+1] + probeVault[j+2] + probeVault[j+3]);
      dome = mix(sky, min(sector, 2.8 * sky + vec3f(0.014)), contrast);
      // A vertical receiver sees the low strip nearly square on. The
      // upper two strata are already close to the diagonal sky samples;
      // keep the lower pair and the long salt path between cloud and sea.
      // The actual wall interval below can still replace this whole band.
      if (d.y == 0.0 && g.climate.y == 0.0) {
        let low = 0.5 * (probeVault[j] + probeVault[j+1]);
        dome = mix(bwLowWindow(p, d.xz), min(low, 3.2 * sky), 0.32);
      }
    }
    let face = probeTrace(p, d);
    var incoming = vec4f(dome, 1.0);
    if (face.travel > 0.0) {
      incoming = vec4f(probeExchange(face, sky, sun), 0);
    } else if (d.y < 0.0) {
      incoming = vec4f(probePaving(p, d, sky, sun), 0);
    }
    if (d.y == 0.0) {
      // Project the two sides independently. A sunlit wall below the
      // eye returns light to the jaw but cannot close the overhead sky.
      let above = max(vec2f(0), face.rim);
      let below = max(vec2f(0), -face.rim);
      let wall = vec4f(incoming.rgb, 1);
      highBelt += wall * (above.y * above.y - above.x * above.x);
      lowBelt += wall * (below.x * below.x - below.y * below.y);
      // The axis sample spans +/-17.6 degrees. Leave the lower gap
      // for the solved down lobe rather than projecting an imaginary
      // street (and its lit shopfronts) 58 m away at every elevation.
      let hi = saturate(3.30 * above);
      let lo = saturate(3.30 * below);
      let skyGap = 0.5 * (1.0 - hi.y + hi.x);
      let floorGap = 0.5 * (1.0 - lo.x + lo.y);
      gaps += max(vec4f(0), vec4f(d.x, -d.x, d.z, -d.z)) * floorGap;
      incoming = vec4f(wall.rgb * (1.0 - skyGap - floorGap) + dome * skyGap, skyGap);
    }
    // Ratio of corner to axis solid angles is 9/8. Normalise after
    // cosine projection: axis + 4 * corner / sqrt(3) = 1.
    let l = incoming * select(0.27792630, 0.31266708, i >= 6);
    x += l * max(0.0, d.x); nx += l * max(0.0, -d.x);
    y += l * max(0.0, d.y); ny += l * max(0.0, -d.y);
    z += l * max(0.0, d.z); nz += l * max(0.0, -d.z);
  }
  // Interleave the cardinal horizon with the four diagonal sky rays.
  // Replace only the open share; a roof already hit on the diagonals
  // must not lose the same sky twice. Four equal azimuth sectors.
  highBelt *= 0.25 * 0.42 * y.w;
  lowBelt *= 0.25 * 0.42;
  y = y * (1.0 - highBelt.w) + vec4f(highBelt.rgb, 0);
  ny = vec4f(ny.rgb * (1.0 - lowBelt.w) + lowBelt.rgb, probeLights(id));
  let lower = vec4f(ny.rgb * 0.27792630, 0);
  x += lower * gaps.x; nx += lower * gaps.y;
  z += lower * gaps.z; nz += lower * gaps.w;
  let pitch = vec3u(0, u32(bwProbeSize.y), 0);
  textureStore(result, id, x);
  textureStore(result, id + pitch, nx);
  textureStore(result, id + 2u * pitch, y);
  textureStore(result, id + 3u * pitch, ny);
  textureStore(result, id + 4u * pitch, z);
  textureStore(result, id + 5u * pitch, nz);
}
`

export async function createIrradiance(
  stage: Stage,
  shadows: GPUTextureView,
  compare: GPUSampler,
  sampler: GPUSampler,
  maps: GPUTextureView,
  lights: GPUBufferBinding,
  atlas: GPUTextureView,
  canopy: GPUTextureView,
  field: GPUTextureView,
): Promise<(encoder: GPUCommandEncoder) => void> {
  const { device } = stage
  const module = device.createShaderModule({ label: 'Neighbourhood radiometry', code: globals + atmosphere + transient + solve })
  const [pipeline, tracing] = await Promise.all([
    device.createComputePipelineAsync({
      label: 'Directional irradiance', layout: 'auto', compute: { module, entryPoint: 'illuminate' },
    }),
    device.createComputePipelineAsync({
      label: 'Solar paths', layout: 'auto', compute: { module, entryPoint: 'traceWeather' },
    }),
  ])
  const tracingGroup = device.createBindGroup({
    layout: tracing.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: stage.camera },
      { binding: 3, resource: sampler },
      { binding: 4, resource: maps },
      { binding: 14, resource: field },
    ],
  })
  const group = device.createBindGroup({
    label: 'Sky, local lights and material cells',
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: stage.camera },
      { binding: 1, resource: shadows },
      { binding: 2, resource: compare },
      { binding: 3, resource: sampler },
      { binding: 4, resource: maps },
      { binding: 5, resource: lights },
      { binding: 8, resource: { buffer: stage.shelter } },
      { binding: 10, resource: atlas },
      { binding: 12, resource: canopy },
      { binding: 13, resource: field },
    ],
  })
  return (encoder) => {
    const bake = encoder.beginComputePass({ label: 'Solar paths', timestampWrites: stage.stamp('weather') })
    bake.setPipeline(tracing)
    bake.setBindGroup(0, tracingGroup)
    bake.dispatchWorkgroups(WEATHER_SIZE[0] / 8, Math.ceil(WEATHER_SIZE[1] / 8))
    bake.end()
    const pass = encoder.beginComputePass({label: 'Directional irradiance', timestampWrites: stage.stamp('irradiance')})
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, group)
    pass.dispatchWorkgroups(PROBE_SIZE[0] / 4, PROBE_SIZE[1] / 4, PROBE_SIZE[2] / 4)
    pass.end()
  }
}
