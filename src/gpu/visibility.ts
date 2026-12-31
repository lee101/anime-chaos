import { leaves, Planting, SprayMesh, stemMesh } from '../city/canopy'
import { INSTANCE_WORDS, Material, Shape } from '../core/scene'
import type { Batch, DrawFrame, IndexedMesh } from '../core/scene'
import { looseLight } from '../sim/glazing'
import { boxRuns, boxTurnFix, orderBox } from './box-runs'
import { practicals } from './finishes'
import { globals } from './frame'
import { injection } from './irradiance'
import type { Stage } from './frame'
import { primitives } from './primitives'
import { ReflectionChart } from './reflect-cull'

const LANES = 128
const BLOCK_WORDS = 12
const PLANAR = 4
const VIEWS = PLANAR + 1
const OPAQUE_VIEWS = 1 | (1 << PLANAR)
const SHADOW_VIEWS = 0b01110
// GeoBlock.views packs the pass membership and shape eligibility below
// the index of the first block of this batch.
const HAS_BOX = 1 << VIEWS
const HAS_SHELTER = HAS_BOX << 1
const OWNER_SHIFT = VIEWS + 2
const EXTRA_BOX_RUNS = boxRuns.length - 1
const SHAPES = Shape.Mesh + 1
// Custom mesh indices follow the primitive set and the planting lathe.
const STEM = Shape.Mesh
const COMMAND_WORDS = 6
// A partial corner has no sun draw. Borrow one of those empty commands
// for a complete, terrain-conforming box in the main depth pass alone.
const GRADED = 2 * VIEWS + 1
const INSTANCE_BYTES = INSTANCE_WORDS * 4
const TILE_COLS = 512
const TILE_ROWS = 320
const TILE_COUNT = TILE_COLS * TILE_ROWS

// The tag must never be fetched as a float: 0x7f...... can be a NaN.
export const instanceRecords = /* wgsl */ `
// A full 128 MiB binding holds fewer than 2^22 records. Two bits select
// a half-turn of a box, independently of the high byte of lamp voltage.
const GEO_INDEX = 0x3fffffu;
struct GeoInstance {
  centre: vec3f,
  emission: f32,
  dimensions: vec3f,
  tag: u32,
  rotation: vec4f,
}
@group(1) @binding(0) var<storage, read> geoRecords: array<GeoInstance>;

// drawFleet stores -(1 + emission) on complete small airframes inside
// the boom. Handled metal and disconnected panes keep their wall cut.
fn geoAirframe(item: GeoInstance) -> bool {
  return item.emission <= -1.0;
}

fn geoEmission(item: GeoInstance) -> f32 {
  return select(item.emission, -1.0 - item.emission, geoAirframe(item));
}
`

const cull = /* wgsl */ `
struct GeoBlock {
  first: u32,
  endIndex: u32,
  meshBucket: u32,
  views: u32,
  sphere: vec4f,
  meshExtent: vec3f,
  retained: u32,
}
// First five words are WebGPU drawIndexedIndirect. The last is a private
// prefix sum into geoVisible. Without the optional feature every draw
// starts at instance zero and owns a separate vertex range.
override geoPaired: bool = false;
struct GeoCommand {
  indexCount: u32,
  count: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: atomic<u32>,
  start: u32,
}
@group(2) @binding(0) var<storage, read> geoBlocks: array<GeoBlock>;
@group(2) @binding(1) var<storage, read_write> geoCommands: array<GeoCommand>;
@group(2) @binding(2) var<storage, read_write> geoVisible: array<u32>;
@group(2) @binding(3) var<storage, read_write> geoCover: array<atomic<u32>>;

struct GeoCoast {
  pitch: u32,
  lastX: u32,
  lastZ: u32,
  row: u32,
  sums: array<u32>,
}
@group(2) @binding(4) var<storage, read> geoCoast: GeoCoast;
@group(2) @binding(5) var<storage, read_write> geoTiles: array<atomic<u32>>;

fn geoSupply(item: GeoInstance, retained: u32) -> f32 {
  if (retained == 0u) {
    return select(1.0, 0.0, bwFascia((item.tag >> 24u) & 15u, item.emission));
  }
  if (item.emission > 0.0) { return bwLampSupply(item.centre.xz, item.tag); }
  return bwVoltage(item.centre.xz);
}

// The near spill lattice and the long probe rays must see the same rooms,
// including off-camera sheets. Average the drape and clear area only once.
fn geoFlux(item: GeoInstance, retained: u32, base: vec3f, width: f32) -> vec3f {
  let voltage = geoSupply(item, retained);
  if (voltage == 0.0) { return vec3f(0); }
  if (item.emission > 0.0) { return base * (item.emission * voltage); }
  if (item.emission < 0.0) {
    return bwLetterLight(item.emission, voltage, base) * bwLetterArea(bwPlate(item.emission));
  }
  let count = u32(clamp(round(width / 1.5), 1.0, 4.0));
  var flux = vec3f(0);
  for (var pane = 0u; pane < count; pane++) { flux += bwCircuit(base, count, pane, voltage); }
  return flux * (0.42 / f32(count));
}
${injection}

// Square orthographic maps: clip units per metre across the map and in depth.
fn geoScale(m: mat4x4f) -> vec2f {
  return sqrt(m[0].xz * m[0].xz + m[1].xz * m[1].xz + m[2].xz * m[2].xz);
}

fn geoInMap(q: vec3f, span: vec2f) -> bool {
  return max(abs(q.x), abs(q.y)) <= 1.0 + span.x && abs(q.z - 0.5) <= 0.5 + span.y;
}

// Cull from the main uniforms. Flipping Y on a ray before projection
// reflects all three camera axes, including roll. The local footprint
// instead needs the unflipped world ray from the reflected eye.
const geoFlip = vec3f(1.0, -1.0, 1.0);
fn geoMirrorRay(p: vec3f) -> vec3f {
  return p - vec3f(g.eye.x, 2.0 * g.tide.x - g.eye.y, g.eye.z);
}

fn geoCamera(ray: vec3f) -> vec3f {
  return vec3f(dot(ray, g.right.xyz), dot(ray, g.up.xyz), dot(ray, g.fwd.xyz));
}

fn geoInView(q: vec3f, radius: f32, slopes: vec2f, normals: vec2f) -> bool {
  return q.z + radius >= g.zenith.w && q.z - radius <= g.horizon.w &&
         all(abs(q.xy) <= q.z * slopes + radius * normals);
}

// Only a plane separating BOTH ends of the down-sun sweep can exclude
// an offscreen caster. Return the greatest separating gap on each axis.
fn geoSweepGap(a: vec3f, b: vec3f, slopes: vec2f) -> vec2f {
  let start = a.z * slopes;
  let finish = b.z * slopes;
  return max(min(a.xy - start, b.xy - finish), min(-a.xy - start, -b.xy - finish));
}

// Keep the two camera-space centres for the sample tests. The reflected
// projection is also needed for off-camera casters on the water side.
struct GeoViews {
  mask: u32,
  camera: vec3f,
  mirror: vec3f,
}

fn geoViews(p: vec3f, radius: f32, mask: u32) -> GeoViews {
  let slopes = g.fwd.w * vec2f(g.right.w, 1.0);
  let normals = sqrt(vec2f(1.0) + slopes * slopes);
  let camera = geoCamera(p - g.eye.xyz);
  var bits = 0u;
  if ((mask & 1u) != 0u && geoInView(camera, radius, slopes, normals)) { bits |= 1u; }
  let planar = g.tide.w > 0.0 && p.y + radius >= g.tide.x;
  var mirror: vec3f;
  if (planar) {
    mirror = geoCamera(geoMirrorRay(p) * geoFlip);
    if ((mask & 16u) != 0u && geoInView(mirror, radius, slopes, normals)) { bits |= 16u; }
  }
  if ((mask & ${SHADOW_VIEWS}u) == 0u) { return GeoViews(bits, camera, mirror); }

  let floorY = select(-64.0, min(-64.0, g.tide.x), planar);
  let travel = max(0.0, p.y + radius - floorY) / max(g.sun.y, 0.001);
  var direct = true;
  // An accepted camera sphere already passes every side plane at the
  // start of its sweep. Taking min(start, finish) then adding the caster
  // margin cannot separate it. This holds for the reflected eye too.
  if (bits == 0u && g.sun.y >= 0.001) {
    let gap = geoSweepGap(camera, camera - travel * geoCamera(g.sun.xyz), slopes);
    direct = all(gap <= (radius + 64.0) * normals);
    // A caster outside both cameras can still shade a mirror-only receiver.
    // The reflected sweep can stop at the mean plane, allowing for PCF.
    if (!direct && planar) {
      let reach = (p.y + radius - g.tide.x) / g.sun.y;
      let endPoint = mirror - reach * geoCamera(g.sun.xyz * geoFlip);
      direct = all(geoSweepGap(mirror, endPoint, slopes) <= (radius + 8.0) * normals);
    }
    // Keep the wider middle layer for offscreen environment lookups.
    if (!direct && any(gap > (radius + 176.0) * normals)) { return GeoViews(bits, camera, mirror); }
  }

  let mid = (g.sunVP[1] * vec4f(p, 1.0)).xyz;
  let scale = geoScale(g.sunVP[1]);
  if ((mask & 4u) != 0u && geoInMap(mid, radius * scale)) { bits |= 4u; }
  if (!direct) { return GeoViews(bits, camera, mirror); }
  if ((mask & 2u) != 0u && geoInMap((g.sunVP[0] * vec4f(p, 1.0)).xyz,
                                    radius * geoScale(g.sunVP[0]))) { bits |= 2u; }
  if ((mask & 8u) != 0u) {
    // shadowAt never reaches layer 2 inside layer 1's unfaded core.
    // Test the entire ray in depth and pad for far PCF and receiver bias.
    // Do not hollow out layer 1: sky access and reflections read it directly.
    let farScale = geoScale(g.sunVP[2]);
    let guard = (radius + 8.0 / (g.terrain.w * farScale.x)) * scale;
    let covered = g.sun.y >= 0.001 && max(abs(mid.x), abs(mid.y)) + guard.x < 0.88 &&
                  mid.z > guard.y && mid.z + guard.y + travel * scale.y < 1.0;
    if (!covered && geoInMap((g.sunVP[2] * vec4f(p, 1.0)).xyz, radius * farScale)) { bits |= 8u; }
  }
  return GeoViews(bits, camera, mirror);
}

// Inverse unit quaternion. Project the enclosing box once in its local
// axes; all three sunlight views have the same direction.
fn geoLocal(q: vec4f, v: vec3f) -> vec3f {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) - q.w * v);
}

// An upright box has the same vertical interval across its entire footprint.
// Clip the horizontal scanline against its two local slabs once per row.
// This avoids marching the empty corners of long diagonal retaining walls.
fn geoUpright(centre: vec3f, h: vec3f, dx: vec2f, dz: vec2f, first: vec2i, last: vec2i) {
  let interval = (centre.y + vec2f(-h.y, h.y)) / bwCell.y;
  if (interval.y < 0.0 || interval.x >= 256.0) { return; }
  let bits = vec2u(clamp(interval, vec2f(0), vec2f(255)));
  let pages = bits >> vec2u(5);
  let start = 0xffffffffu << (bits.x & 31u);
  let end = 0xffffffffu >> (31u - (bits.y & 31u));
  let side = select(vec2f(-1), vec2f(1), dx >= vec2f(0));
  let inv = side / max(abs(dx), vec2f(0.0000001));
  let extent = h.xz * side;
  for (var z = first.y; z <= last.y; z++) {
    let row = dz * ((f32(z) + 0.5) * bwCell.z - centre.z);
    let enter = (-extent - row) * inv;
    let leave = (extent - row) * inv;
    let lo = max(first.x, i32(ceil((centre.x + max(enter.x, enter.y)) / bwCell.x - 0.5)));
    let hi = min(last.x, i32(floor((centre.x + min(leave.x, leave.y)) / bwCell.x - 0.5)));
    for (var page = pages.x; page <= pages.y; page++) {
      let mask = select(0xffffffffu, start, page == pages.x) & select(0xffffffffu, end, page == pages.y);
      let base = page * 65536u + u32(z) * 256u;
      for (var x = lo; x <= hi; x++) {
        atomicOr(&geoCover[base + u32(x)], mask);
      }
    }
  }
}

// Intersect vertical lines with the actual moving solids, never the bay
// bounds. Thicken only unresolved cross sections to the projected width
// of one column. This catches a 16 cm partition at any yaw without growing
// the footprint or thickness of a horizontal deck into its neighbour.
@compute @workgroup_size(${LANES})
fn geoShelter(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_index) lane: u32) {
  let page = geoBlocks[groupId.x];
  let block = page.sphere;
  // The whole batch has one sphere and one shadow membership, even
  // when a high-rise occupies many blocks. Publish once before any
  // shelter rejection: an off-grid roof can still be a visible caster.
  let owner = page.views >> ${OWNER_SHIFT}u;
  if (groupId.x == owner && lane == 0u) {
    var mask = page.views & ${OPAQUE_VIEWS | SHADOW_VIEWS}u;
    if (block.w >= 0.0) { mask = geoViews(block.xyz, block.w, mask).mask; }
    geoVisible[owner] = mask;
  }
  let id = page.first + lane;
  if (id >= page.endIndex || (page.views & ${HAS_SHELTER}u) == 0u) { return; }
  let origin = bwCoverOrigin();
  let halfGrid = 128.0 * bwCell;
  if (block.w >= 0.0 && any(abs(block.xyz - origin - halfGrid) > halfGrid + block.w)) { return; }

  let item = geoRecords[id];
  let shape = item.tag >> 28u;
  let mat = (item.tag >> 24u) & 15u;
  geoDeposit(item, shape, mat, page.retained);
  if ((shape != ${Shape.Box}u && shape != ${Shape.Cylinder}u) ||
      mat == ${Material.Glass}u || mat == ${Material.Marking}u || mat == ${Material.Leaf}u) { return; }
  let size = abs(item.dimensions);
  let area = size * size.yzx;
  // Reject wires and battens even on a very long run.
  if (max(area.x, max(area.y, area.z)) < 1.0 || any(size <= vec3f(0.0)) ||
      all(min(size, size.yzx) < vec3f(0.38))) { return; }
  let centre = item.centre - origin;
  if (any(abs(centre - halfGrid) > halfGrid + 0.5 * length(size))) { return; }
  let dx = geoLocal(item.rotation, vec3f(1, 0, 0));
  let dy = geoLocal(item.rotation, vec3f(0, 1, 0));
  let dz = geoLocal(item.rotation, vec3f(0, 0, 1));
  let h = max(size * 0.5, (abs(dx) + abs(dz)) * (0.5 * bwCell.x)) + 0.002;
  let span = vec3f(dot(abs(dx), h), dot(abs(dy), h), dot(abs(dz), h));
  // bwSurveyGrid fades out ten cells before the unsnapped edge. Even
  // at full tilt (<1.31 cells of horizontal bias), half-cell interpolation
  // and the outer six-cell sky tap can only address rows 2 through 254.
  let first = max(vec2i(0, 2), vec2i(ceil((centre.xz - span.xz) / bwCell.x - 0.5)));
  let last = min(vec2i(255, 254), vec2i(floor((centre.xz + span.xz) / bwCell.x - 0.5)));
  if (shape == ${Shape.Box}u && all(dy.xz == vec2f(0))) {
    geoUpright(centre, h, dx.xz, dz.xz, first, last);
    return;
  }
  let side = select(vec3f(-1), vec3f(1), dy >= vec3f(0));
  let inv = side / max(abs(dy), vec3f(0.0000001));
  let extent = h * side;
  for (var z = first.y; z <= last.y; z++) {
    let row = dz * ((f32(z) + 0.5) * bwCell.z - centre.z);
    for (var x = first.x; x <= last.x; x++) {
      let o = row + dx * ((f32(x) + 0.5) * bwCell.x - centre.x);
      let entry = (-extent - o) * inv;
      let exit = (extent - o) * inv;
      var lo = max(entry.x, max(entry.y, entry.z));
      var hi = min(exit.x, min(exit.y, exit.z));
      if (lo > hi) { continue; }
      if (shape == ${Shape.Cylinder}u) {
        // Rounded balcony infills: clip the box interval to the elliptical
        // wall, including when the axis has tipped away from vertical.
        let d = dy.xz / h.xz;
        let r = o.xz / h.xz;
        let a = dot(d, d);
        let b = dot(d, r);
        let c = dot(r, r) - 1.0;
        if (a < 1e-12) {
          if (c > 0.0) { continue; }
        } else {
          let disc = b * b - a * c;
          if (disc < 0.0) { continue; }
          let root = sqrt(disc);
          lo = max(lo, (-b - root) / a);
          hi = min(hi, (-b + root) / a);
          if (lo > hi) { continue; }
        }
      }
      let interval = (vec2f(lo, hi) + centre.y) / bwCell.y;
      if (interval.y < 0.0 || interval.x >= 256.0) { continue; }
      let bits = vec2u(clamp(interval, vec2f(0), vec2f(255)));
      let pages = bits >> vec2u(5);
      let column = u32(x + 256 * z);
      var mask = 0xffffffffu << (bits.x & 31u);
      for (var i = pages.x; i < pages.y; i++) {
        atomicOr(&geoCover[column + i * 65536u], mask);
        mask = 0xffffffffu;
      }
      atomicOr(&geoCover[column + pages.y * 65536u], mask & (0xffffffffu >> (31u - (bits.y & 31u))));
    }
  }
}

// Fixed-point linear irradiance / pi, not three independent additions
// with cross-channel carries. Saturation is per channel and order independent.
fn geoAccumulate(at: u32, value: vec3f) {
  let increment = vec3u(round(min(value, vec3f(1.998)) * 512.0));
  if (all(increment == vec3u(0u))) { return; }
  var old = atomicLoad(&geoCover[at]);
  loop {
    let sum = min(vec3u(1023u), bwUnpackSpill(old) + increment);
    let next = sum.r | (sum.g << 10u) | (sum.b << 20u);
    if (next == old) { break; }
    let attempt = atomicCompareExchangeWeak(&geoCover[at], old, next);
    if (attempt.exchanged) { break; }
    old = attempt.old_value;
  }
}

// Sample the completed structural mask, never the current screen. The
// emitting face can sit in a quantised lintel; start beyond that first
// half-column. A closed deck or intervening wall stops the contribution.
fn geoPassage(probe: vec3f, ray: vec3f) -> bool {
  let extent = abs(ray);
  let steps = max(1.0, ceil(max(extent.x, max(extent.y, extent.z))));
  let stride = ray / steps;
  for (var i = 0.0; i < steps - 0.75; i += 1.0) {
    let cell = vec3u(probe + stride * i);
    let at = cell.x + 256u * cell.z + (cell.y >> 5u) * 65536u;
    if ((atomicLoad(&geoCover[at]) & (1u << (cell.y & 31u))) != 0u) { return false; }
  }
  return true;
}

// A single street reflector can reach 13 x 13 cells on each tier. Don't
// serialize every passage ray in the one lane that found the reflector.
// Compact each 32-record strip, then divide its receivers over an 8 x 4 team.
struct GeoLamp {
  p: vec3f,
  radius: f32,
  flux: vec3f,
  area: f32,
  across: vec3f,
  aperture: f32,
  head: bool,
  upright: bool,
}
var<workgroup> geoLamps: array<GeoLamp, 32>;
var<workgroup> geoLampCount: atomic<u32>;

fn geoGatherLamp(page: GeoBlock, id: u32) {
  if (id >= page.endIndex || (page.views & ${HAS_BOX}u) == 0u) { return; }
  let block = page.sphere;
  if (block.w >= 0.0 && (block.y > 18.0 + block.w ||
      any(abs(block.xz - g.focus.xz) > vec2f(96.0 + block.w)))) { return; }
  let item = geoRecords[id];
  let mat = (item.tag >> 24u) & 15u;
  if ((item.tag >> 28u) != ${Shape.Box}u ||
      (item.emission < 0.0 && !bwFascia(mat, item.emission)) ||
      (mat != ${Material.Glass}u && item.emission == 0.0) ||
      (mat != ${Material.Glass}u && mat != ${Material.Paint}u && mat != ${Material.Metal}u)) { return; }

  let p = item.centre;
  let grid = (p - bwCoverOrigin()) / bwCell;
  if (p.y < 0.0 || p.y > 18.0 || grid.y < 0.0 || grid.y >= 256.0 ||
      any(grid.xz < vec2f(2.0)) || any(grid.xz >= vec2f(255.0))) { return; }
  let size = abs(item.dimensions);
  let width = max(size.x, size.z);
  let thin = min(size.x, size.z);
  if (width < 0.48 || thin == 0.0 || size.y == 0.0) { return; }
  let window = item.emission == 0.0;
  if (window && (size.y <= 1.55 || thin > 0.48)) { return; }

  let s = unpack4x8unorm(item.tag).bgr;
  let base = select(pow((s + 0.055) / 1.055, vec3f(2.4)), s / 12.92, s <= vec3f(0.04045));
  let flux = geoFlux(item, page.retained, base, width);
  if (all(flux == vec3f(0))) { return; }

  let head = mat == ${Material.Paint}u && p.y > 5.0 && size.y * 2.0 < thin && width > 1.5 * thin;
  let area = width * max(thin, size.y);
  let axis = select(vec3f(0, 0, 1), vec3f(1, 0, 0), size.x < size.z);
  let across = geoLocal(vec4f(-item.rotation.xyz, item.rotation.w), axis);
  let radius = select(min(13.0, 6.0 + width), 24.0, head);
  let slot = atomicAdd(&geoLampCount, 1u);
  geoLamps[slot] = GeoLamp(p, radius, flux, area, across, select(2.35, 0.68, window), head, size.y >= thin);
}

// Project occupied windows, shop strips and the outer batwing of a live
// street reflector onto the lower storeys. The core and mirror image of a
// municipal fitting already belong to the retained practical pass.
fn geoSpread(lamp: GeoLamp, offset: vec2i) {
  let p = lamp.p;
  let radius = lamp.radius;
  let area = lamp.area;
  let grid = (p - bwCoverOrigin()) / bwCell;
  let origin = bwPracticalOrigin();
  let lo = max(vec2i(0), vec2i(ceil((p.xz - radius - origin) / bwPitch))) + offset;
  let hi = min(vec2i(43), vec2i(floor((p.xz + radius - origin) / bwPitch)));
  for (var tier = 0u; tier < 3u; tier++) {
    let y = 1.10 + f32(tier) * 3.4;
    if (abs(p.y - y) >= radius || (lamp.head && p.y <= y)) { continue; }
    for (var z = lo.y; z <= hi.y; z += 4) {
      for (var x = lo.x; x <= hi.x; x += 8) {
        let xz = origin + vec2f(f32(x), f32(z)) * bwPitch;
        let node = vec3f(xz.x, y, xz.y);
        let delta = p - node;
        let d2 = dot(delta, delta);
        if (d2 >= radius * radius) { continue; }
        let l = delta * inverseSqrt(max(0.01, d2));
        let projected = abs(dot(lamp.across, l));
        var response: f32;
        if (lamp.head) {
          let wing = smoothstep(0.24, 0.88, projected) * smoothstep(0.12, 0.36, l.y);
          response = wing * smoothstep(45.0, 195.0, d2) * 38.0 * area / (d2 + 48.0);
        } else {
          let cosine = select(max(0.0, l.y), projected, lamp.upright);
          response = lamp.aperture * area * (0.16 + 0.84 * cosine) / (d2 + area + 1.2);
        }
        let edge = 1.0 - smoothstep(0.44, 1.0, d2 / (radius * radius));
        let value = lamp.flux * (response * edge);
        if (max(value.r, max(value.g, value.b)) < 0.00098) { continue; }
        let probe = (node - bwCoverOrigin()) / bwCell;
        if (probe.y >= 0.0 && probe.y < 256.0 && geoPassage(probe, grid - probe)) {
          geoAccumulate(bwPracticalIndex(vec2u(u32(x), u32(z)), tier), value);
        }
      }
    }
  }
}

@compute @workgroup_size(32)
fn geoPracticals(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_index) lane: u32) {
  let page = geoBlocks[groupId.x];
  geoGatherLamp(page, page.first + 32u * groupId.y + lane);
  workgroupBarrier();
  let count = atomicLoad(&geoLampCount);
  let offset = vec2i(i32(lane & 7u), i32(lane >> 3u));
  for (var i = 0u; i < count; i++) { geoSpread(geoLamps[i], offset); }
}

// Perspective area element = fx fy |n·ray| dA / z³. Use the nearest
// possible depth for all front faces, including at the screen edges.
fn geoTiny(size: vec3f, faces: vec3f, localEye: vec3f, nearest: f32, pixels: vec2f) -> bool {
  let distanceToFaces = max(abs(localEye) - 0.5 * size, vec3f(0.0));
  let span = nearest * (2.0 * g.fwd.w);
  let pixelArea = span * span * (g.right.w / (pixels.x * pixels.y));
  return dot(faces, distanceToFaces) < 0.32 * pixelArea * nearest;
}

// For a level receiver, waterReflection starts at the projection of the
// water point itself. The bend is bounded by 8.5% of the image height;
// add the 1.75 texel cone, bilinear support and raster/float guard. At the
// furthest object depth, all those rays still pass through this sphere.
// Intersect its tangent cone with the tide: the extrema of x/y and z/y
// bound every potential receiver, even at oblique bearings and with roll.
fn geoOverDryLand(ray: vec3f, depth: f32, radius: f32, pitch: vec2f, height: f32) -> bool {
  // waterStroke also tests the channel itself against the mirror depth,
  // independently of the water point's bent ray.
  if (geoCoast.pitch == 0u || g.bolt.w > 0.0) { return false; }
  let bend = (0.085 * height + 4.0) * max(pitch.x, pitch.y);
  let r = radius + (depth + radius) * bend + 0.025;
  if (ray.y <= r) { return false; }
  let d = (ray.y - r) * (ray.y + r);
  let k = (g.eye.y - g.tide.x) / (d * g.terrain.z);
  let centre = (g.eye.xz - g.terrain.xy) / g.terrain.z + (k * ray.y) * ray.xz;
  let span = (k * r) * sqrt(ray.xz * ray.xz + d) + 1.5;
  let a = centre - span;
  let b = centre + span;
  // Outside the chart is open ocean, not an extension of the last bin.
  if (any(a < vec2f(0)) || b.x > f32(geoCoast.lastX) || b.y > f32(geoCoast.lastZ)) { return false; }
  let cells = vec4u(vec4f(a, b) / f32(geoCoast.pitch));
  let x = cells.x;
  let y = cells.y * geoCoast.row;
  let endX = cells.z + 1u;
  let endY = (cells.w + 1u) * geoCoast.row;
  return geoCoast.sums[x + y] + geoCoast.sums[endX + endY] ==
         geoCoast.sums[x + endY] + geoCoast.sums[endX + y];
}

// A tile is a proof about *all* its sample centres, not a downsample
// of the nearest depth. Keep the two eyes independent, including jitter,
// odd mirror sizes, foreground cutaways and the clip at the tide.
fn geoTilePitch(pixels: vec2f, planar: bool) -> f32 {
  let fit = ceil(pixels / vec2f(${TILE_COLS}, ${TILE_ROWS}));
  return max(select(4.0, 2.0, planar), max(fit.x, fit.y));
}

fn geoTileIndex(p: vec2u, planar: bool) -> u32 {
  return select(0u, ${TILE_COUNT}u, planar) + p.x + p.y * ${TILE_COLS}u;
}

fn geoGridOrigin(pixels: vec2f) -> vec2f {
  return 0.5 * pixels + g.sampleGrid.xy * vec2f(-1, 1) * (pixels / g.screen.xy);
}

fn geoError(item: GeoInstance, size: vec3f) -> f32 {
  let scale = dot(abs(item.centre) + abs(g.eye.xyz) + size, vec3f(1.0)) + 2.0 * abs(g.tide.x);
  return 0.000004 * scale;
}

// Fix the most exposed axis at its facing end and walk the other
// two around the rim. Use actual perspective-divided corners, not
// a flat billboard through the middle of the box.
fn geoRim(axis: vec3f, major: u32) -> vec4f {
  let a = select(select(axis, axis.yzx, major == 1u), axis.zxy, major == 2u);
  return a.x + vec4f(a.y, a.y, -a.y, -a.y) + vec4f(-a.z, a.z, a.z, -a.z);
}

fn geoOcclude(item: GeoInstance, size: vec3f, radius: f32, planar: bool) {
  let flip = select(vec3f(1), geoFlip, planar);
  let ray = select(item.centre - g.eye.xyz, geoMirrorRay(item.centre), planar);
  let centre = geoCamera(ray * flip);
  let nearest = centre.z - radius;
  if (nearest <= g.zenith.w + 0.25 || centre.z + radius >= g.horizon.w) { return; }
  if (!planar && g.focus.w > 0.0 && nearest < dot(g.focus.xyz - g.eye.xyz, g.fwd.xyz) + 0.25) { return; }
  let pixels = select(g.screen.xy, g.mirrorSize, planar);
  let pitch = (2.0 * g.fwd.w) * vec2f(g.right.w, 1.0) / pixels;
  let eye = geoLocal(item.rotation, -ray);
  let h = size * 0.5;
  let areas = (abs(eye) - h) * (size.yzx * size.zxy);
  let peak = max(areas.x, max(areas.y, areas.z));
  // This face alone clears geoTiny. Never rely on a missing draw
  // (including a dry-coast rejection) to cover something behind it.
  if (peak < 6.0 * pitch.x * pitch.y * nearest * nearest * nearest) { return; }
  if (planar) {
    let span = dot(h, abs(geoLocal(item.rotation, vec3f(0, 1, 0))));
    if (item.centre.y - span <= g.tide.x + 0.125 ||
        geoOverDryLand(ray, centre.z, radius, pitch, pixels.y)) { return; }
  }
  let major = select(select(2u, 1u, peak == areas.y), 0u, peak == areas.x);
  let corner = select(-h, h, eye >= vec3f(0));
  let z = centre.z + geoRim(corner * geoLocal(item.rotation, flip * g.fwd.xyz), major);
  let x = centre.x + geoRim(corner * geoLocal(item.rotation, flip * g.right.xyz), major);
  let y = centre.y + geoRim(corner * geoLocal(item.rotation, flip * g.up.xyz), major);
  let tile = geoTilePitch(pixels, planar);
  let origin = geoGridOrigin(pixels);
  let u = (origin.x + x / (pitch.x * z)) / tile;
  let v = (origin.y + y / (pitch.y * z)) / tile;
  let lo = vec2f(min(min(u.x, u.y), min(u.z, u.w)), min(min(v.x, v.y), min(v.z, v.w)));
  let hi = vec2f(max(max(u.x, u.y), max(u.z, u.w)), max(max(v.x, v.y), max(v.z, v.w)));
  if (any(lo <= vec2f(0)) || any(hi * tile >= pixels)) { return; }

  // Shrink every edge by the support of a tile's sample square plus
  // raster snap and VP roundoff. Entirely clipped or very large spans
  // need not be occluders. The work per producer is strictly bounded.
  let guard = 0.125 + geoError(item, size) * (1.0 + g.fwd.w * max(1.0, g.right.w)) /
                      (nearest * min(pitch.x, pitch.y));
  let inset = 0.5 + (guard - 0.5) / tile;
  let first = vec2u(ceil(lo + inset - 0.5));
  let end = vec2u(hi - inset + 0.5);
  if (any(first >= end) || (end.x - first.x) * (end.y - first.y) > 128u) { return; }
  let du = u.yzwx - u;
  let dv = v.yzwx - v;
  let winding = sign(du.x * dv.y - dv.x * du.y);
  let edgeX = -winding * dv;
  let edgeY = winding * du;
  let limit = edgeX * u + edgeY * v + inset * (abs(edgeX) + abs(edgeY));
  let depth = ~bitcast<u32>(max(max(z.x, z.y), max(z.z, z.w)));
  for (var row = first.y; row < end.y; row++) {
    let rowLimit = limit - (f32(row) + 0.5) * edgeY;
    let start = geoTileIndex(vec2u(0u, row), planar);
    for (var col = first.x; col < end.x; col++) {
      if (all((f32(col) + 0.5) * edgeX > rowLimit)) {
        atomicMax(&geoTiles[start + col], depth);
      }
    }
  }
}

// Only opaque rigid box faces can publish depth. The consumer tests the
// whole projected support, so a long rail crossing even one uncovered
// tile survives. Require a strict separation in depth32, not a tie.
fn geoHidden(grid: vec2f, reach: vec2f, nearest: f32, pixels: vec2f, planar: bool) -> bool {
  let tile = geoTilePitch(pixels, planar);
  let lo = max(vec2f(0), ceil(grid - reach - 0.5));
  let hi = min(pixels - 1.0, floor(grid + reach - 0.5));
  if (any(lo > hi)) { return false; }
  // Address sample centres rather than boundaries, including tile
  // widths whose reciprocal cannot be represented exactly.
  let first = vec2u((lo + 0.5) / tile);
  let last = vec2u((hi + 0.5) / tile);
  if (any(last - first > vec2u(4))) { return false; }
  let before = nearest - 0.08 - (0.000004 * nearest * nearest) / g.zenith.w;
  if (before <= g.zenith.w) { return false; }
  let depth = ~bitcast<u32>(before);
  for (var row = first.y; row <= last.y; row++) {
    let start = geoTileIndex(vec2u(0u, row), planar);
    for (var col = first.x; col <= last.x; col++) {
      if (atomicLoad(&geoTiles[start + col]) <= depth) { return false; }
    }
  }
  return true;
}

// Three parallel tests, one per facing quad. Holding its local axis
// fixed leaves just the other two half-edges to span a sample line.
// The offset of a point from the box centre in slope space is
// (fixed + other) / (z + dz). Centre the test at fixed / z: the residual
// numerator is other - fixed * dz/z, including at oblique incidence.
fn geoFaceLines(grid: f32, axis: vec3f, pitch: f32, z: f32, nearest: f32, error: f32) -> vec3<bool> {
  let offset = axis / z;
  let sampleAt = grid + offset / pitch;
  let gap = (abs(fract(sampleAt) - 0.5) - 0.0625) * (nearest * pitch) - error;
  let reach = abs(axis.yzx) + abs(axis.zxy) + abs(offset) * (z - nearest);
  return gap <= reach;
}

// Both views are single-sampled. A primitive's projection must reach
// both a sample row and a sample column. For one axis, the change
// in slope is (dx - (x/z) * dz) / (z + dz). Bound its numerator by the
// support of the oriented box and its denominator by the nearest depth.
// This also covers a rolled view and the actual rounded-up mirror size.
fn geoFaces(item: GeoInstance, size: vec3f, centre: vec3f, nearest: f32, pixels: vec2f,
            pitch: vec2f, planar: bool, localEye: vec3f, box: bool) -> u32 {
  if (nearest <= g.zenith.w) { return 7u; }
  let slope = centre.xy / centre.z;
  // Raster jitter is specified in main pixels, with Y down. Both VPs
  // carry the same clip-space shift, including for odd viewport sizes.
  let grid = geoGridOrigin(pixels) + slope / pitch;
  let closest = clamp(floor(grid), vec2f(0.0), pixels - 1.0) + 0.5;
  // Pad for raster subpixel snapping and for world/VP float roundoff
  // before rejecting even an emissive fitting between two samples.
  let error = geoError(item, size) * (1.0 + abs(slope));
  let gap = (abs(grid - closest) - 0.0625) * (nearest * pitch) - error;
  let h = 0.5 * size;
  let axes = select(vec3f(1), geoFlip, planar);
  let x = geoLocal(item.rotation, axes * (g.right.xyz - slope.x * g.fwd.xyz));
  let y = geoLocal(item.rotation, axes * (g.up.xyz - slope.y * g.fwd.xyz));
  let support = vec2f(dot(h, abs(x)), dot(h, abs(y)));
  if (any(gap > support)) { return 0u; }
  // A spray's live leader can run back to the socket beyond its blades.
  if ((item.tag >> 24u) != ${(Shape.Mesh << 4) | Material.Leaf}u &&
      geoHidden(grid, (support + error) / (nearest * pitch) + 0.0625, nearest, pixels, planar)) { return 0u; }
  if (!box) { return 7u; }
  // Match geoBox's tie-break on a slab through the eye, too.
  let base = h * vec3f(1, -1, -1);
  let corner = select(base, -base, localEye * vec3f(1, -1, -1) < vec3f(0));
  let columns = geoFaceLines(grid.x, corner * x, pitch.x, centre.z, nearest, error.x);
  let rows = geoFaceLines(grid.y, corner * y, pitch.y, centre.z, nearest, error.y);
  let keep = select(vec3u(0), vec3u(1, 2, 4), columns & rows);
  return keep.x | keep.y | keep.z;
}

fn geoAppend(command: u32, value: u32) {
  var slot = atomicAdd(&geoCommands[command].count, 1u);
  // Runs 4..7 are partial corners, never shadow commands. A box can
  // issue both full corners OR one partial corner, not both. A paired
  // partial draw therefore fits from the opposite end of the same range.
  if (geoPaired && command >= ${4 * VIEWS}u && command < ${boxRuns.length * VIEWS}u) {
    slot = atomicSub(&geoCommands[command].firstInstance, 1u) - 1u;
  }
  geoVisible[geoCommands[command].start + slot] = value;
}

// Return the first command and the half-turn to OR into the ID. Opposite
// corners and even sign flips preserve winding, diagonals and UVs.
fn geoBoxRun(toward: vec3f, faces: u32) -> vec2u {
  let flip = select(vec3u(0), vec3u(1), toward * vec3f(1, -1, -1) < vec3f(0));
  let corner = flip.x ^ flip.y ^ flip.z;
  let fix = (${boxTurnFix}u >> (16u * corner + 2u * faces)) & 3u;
  let turn = (flip.x | (flip.y << 1u)) ^ fix;
  let run = select(1u + faces, corner, faces == 7u);
  return vec2u(run * ${VIEWS}u, turn << 22u);
}

fn geoBoth(view: u32, value: u32) {
  geoAppend(view, value);
  geoAppend(${VIEWS}u + view, value);
}

// Keep the camera-local eye and face mask live only until this view is
// emitted. In particular, don't rotate the ray again in a mixed-view loop.
fn geoPerspective(view: u32, item: GeoInstance, size: vec3f, faces: vec3f, radius: f32,
                  centre: vec3f, bucket: u32, follows: bool, flexible: bool, value: u32) {
  let planar = view == ${PLANAR}u;
  let box = bucket == ${Shape.Box}u;
  if (!follows) {
    let ray = select(item.centre - g.eye.xyz, geoMirrorRay(item.centre), planar);
    let nearest = centre.z - radius;
    let pixels = select(g.screen.xy, g.mirrorSize, planar);
    let localEye = geoLocal(item.rotation, -ray);
    if (geoEmission(item) <= 0.0 && geoTiny(size, faces, localEye, nearest, pixels)) { return; }
    // The subbase follows the excavated bed. A bar can widen only in
    // the main view, and conforming paint bypasses both sample tests.
    if ((item.tag >> 24u) != ${(Shape.Slab << 4) | Material.Earth}u && (planar || !flexible)) {
      let pitch = (2.0 * g.fwd.w) * vec2f(g.right.w, 1.0) / pixels;
      if (planar && geoOverDryLand(ray, centre.z, radius, pitch, pixels.y)) { return; }
      let keep = geoFaces(item, size, centre, nearest, pixels, pitch, planar, localEye, box && !flexible);
      if (keep == 0u) { return; }
      if (box && !flexible) {
        let run = geoBoxRun(localEye, keep);
        geoAppend(run.x + view, value | run.y);
        return;
      }
    }
  }
  if (box) {
    geoBoth(view, value);
    if (follows && !planar && g.focus.w <= 0.0) { geoAppend(${GRADED}u, value); }
  } else { geoAppend((bucket + ${EXTRA_BOX_RUNS}u) * ${VIEWS}u + view, value); }
}

// A grazing face can change winding at subpixel snap. Use the hardware
// test on both sides only in the layers whose texel size requires it.
fn geoCaster(view: u32, run: vec2u, value: u32, edge: f32, error: f32, scale: f32) {
  let texel = 2.0 / (g.terrain.w * scale);
  if (edge <= 0.025 * texel + error) { geoBoth(view, value); }
  else { geoAppend(run.x + view, value | run.y); }
}

fn geoShadows(item: GeoInstance, size: vec3f, faces: vec3f, bucket: u32, mask: u32, id: u32) {
  let sun = geoLocal(item.rotation, g.sun.xyz);
  let area = dot(faces, abs(sun));
  // The silhouette contains the parallelograms swept along its longest
  // projected edge. Area / edge length therefore bounds transverse width
  // from above, even for diagonal wires, edge-on panels and tumbling slabs.
  let edges2 = size * size * (vec3f(1.0) - sun * sun);
  let longest2 = max(edges2.x, max(edges2.y, edges2.z));
  let mapScale = vec3f(geoScale(g.sunVP[0]).x, geoScale(g.sunVP[1]).x, geoScale(g.sunVP[2]).x);
  let scale = mapScale * (0.5 * g.terrain.w);
  let samples = area * scale * scale;
  let width = vec3f(0.22, 0.56, 0.68);
  let strip = area * samples < longest2 * width * width;
  let tiny = samples < vec3f(0.65, 1.6, 2.0);
  let remove = select(vec3u(0), vec3u(2, 4, 8), tiny | strip);
  let bits = (mask & ${SHADOW_VIEWS}u) & ~(remove.x | remove.y | remove.z);
  if (bits == 0u) { return; }
  // Sun depth has no voltage. The three layers share one facing corner,
  // and fixed layer indices avoid a dynamic matrix lookup per survivor.
  if (bucket != ${Shape.Box}u) {
    let first = (bucket + ${EXTRA_BOX_RUNS}u) * ${VIEWS}u;
    if ((bits & 2u) != 0u) { geoAppend(first + 1u, id); }
    if ((bits & 4u) != 0u) { geoAppend(first + 2u, id); }
    if ((bits & 8u) != 0u) { geoAppend(first + 3u, id); }
    return;
  }
  let run = geoBoxRun(sun, 7u);
  let span = abs(sun) * min(size.yzx, size.zxy);
  let edge = select(min(span.x, min(span.y, span.z)), 0.0, any(item.dimensions <= vec3f(0)));
  let error = 0.000004 * dot(abs(item.centre) + size, vec3f(1.0));
  if ((bits & 2u) != 0u) { geoCaster(1u, run, id, edge, error, mapScale.x); }
  if ((bits & 4u) != 0u) { geoCaster(2u, run, id, edge, error, mapScale.y); }
  if ((bits & 8u) != 0u) { geoCaster(3u, run, id, edge, error, mapScale.z); }
}

// Separate dispatches make shelter's writes visible. No lane-zero
// frustum test or workgroup rendezvous in either consumer.
fn geoBatchMask(page: GeoBlock) -> u32 {
  return geoVisible[page.views >> ${OWNER_SHIFT}u];
}

fn geoBar(item: GeoInstance, mat: u32, size: vec3f) -> bool {
  return mat == ${Material.Metal}u && item.emission == 0.0 && size.x == size.z &&
         size.x >= 0.03 && size.x <= 0.095 && size.y > 3.0 * size.x;
}

@compute @workgroup_size(${LANES})
fn geoMaskDepth(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_index) lane: u32) {
  let page = geoBlocks[groupId.x];
  if ((page.views & ${HAS_BOX}u) == 0u) { return; }
  let mask = geoBatchMask(page) & ${OPAQUE_VIEWS}u;
  let id = page.first + lane;
  if (mask == 0u || id >= page.endIndex) { return; }
  let item = geoRecords[id];
  let size = item.dimensions;
  let mat = (item.tag >> 24u) & 15u;
  if ((item.tag >> 28u) != ${Shape.Box}u || mat == ${Material.Marking}u ||
      (page.retained == 2u && mat == ${Material.Wood}u) || any(size <= vec3f(0)) ||
      geoBar(item, mat, size)) { return; }
  let radius = 0.5 * length(size);
  if ((mask & 1u) != 0u) { geoOcclude(item, size, radius, false); }
  if ((mask & 16u) != 0u && g.tide.w > 0.0) { geoOcclude(item, size, radius, true); }
}

@compute @workgroup_size(${LANES})
fn geoCull(@builtin(workgroup_id) groupId: vec3u, @builtin(local_invocation_index) lane: u32) {
  let page = geoBlocks[groupId.x];
  let blockMask = geoBatchMask(page);
  let id = page.first + lane;
  if (blockMask == 0u || id >= page.endIndex) { return; }
  let item = geoRecords[id];
  let shape = item.tag >> 28u;
  let custom = shape == ${Shape.Mesh}u;
  let mat = (item.tag >> 24u) & 15u;
  let stem = page.retained == 2u && mat == ${Material.Wood}u;
  let bucket = select(select(shape, page.meshBucket, custom), ${STEM}u, stem);
  var size = abs(item.dimensions) * select(vec3f(1.0), 2.0 * page.meshExtent, custom);
  if (shape == ${Shape.Triangle}u) { size.y = 0.0; }
  let radius = 0.5 * length(size);
  // Conforming paint follows displaced terrain. Its fragment cut across
  // fresh craters has no depth-only equivalent; never cast a floating stripe.
  let follows = mat == ${Material.Marking}u && abs(item.centre.y) <= 0.2;
  let views = geoViews(item.centre, select(radius, radius + 12.0, follows),
                       select(blockMask, blockMask & ${OPAQUE_VIEWS}u, follows));
  let mask = views.mask;
  let faces = size.yzx * size.zxy;
  if ((mask & ${SHADOW_VIEWS}u) != 0u) { geoShadows(item, size, faces, bucket, mask, id); }
  if ((mask & ${OPAQUE_VIEWS}u) == 0u) { return; }
  // The regular box draw selects the camera-facing member of each pair.
  // Displaced paint and screen-width bars are not rigid in raster space.
  let bar = geoBar(item, mat, size);
  let flexible = shape == ${Shape.Box}u && !stem && (follows || bar || any(item.dimensions <= vec3f(0)));
  // At 48 B/record the 128 MiB storage binding leaves a full byte free.
  // Resolve once for both views, not per face or per fragment. Retained
  // car lenses are custom meshes; the rest of the fleet is transient.
  var voltage = 1.0;
  if (!custom && mat != ${Material.Marking}u &&
      (item.emission > 0.0 || bwFascia(mat, item.emission) ||
       (item.emission == 0.0 && (mat == ${Material.Glass}u || mat == ${Material.Facade}u)))) {
    voltage = geoSupply(item, page.retained);
  }
  let visible = id | (u32(round(255.0 * voltage)) << 24u);
  if ((mask & 1u) != 0u) {
    geoPerspective(0u, item, size, faces, radius, views.camera, bucket, follows, flexible, visible);
  }
  if ((mask & 16u) != 0u) {
    geoPerspective(${PLANAR}u, item, size, faces, radius, views.mirror, bucket, follows, flexible, visible);
  }
}
`

class Stream {
  private allocation?: GPUBuffer

  constructor(
    private readonly label: string,
    private readonly usage: GPUBufferUsageFlags,
  ) {}

  get buffer(): GPUBuffer {
    return this.allocation!
  }

  ensure(device: GPUDevice, bytes: number, mappedAtCreation = false): boolean {
    if (this.allocation && this.allocation.size >= bytes) return false
    this.destroy()
    const size = Math.max(256, 2 ** Math.ceil(Math.log2(bytes)))
    this.allocation = device.createBuffer({ label: this.label, usage: this.usage, size, mappedAtCreation })
    return true
  }

  destroy(): void {
    this.allocation?.destroy()
    this.allocation = undefined
  }
}

function upload(
  stage: Stage,
  buffer: GPUBuffer,
  offset: number,
  src: Uint32Array,
  words: number,
  start = 0,
): void {
  const bytes = words * 4
  stage.device.queue.writeBuffer(
    buffer,
    offset,
    src.buffer as ArrayBuffer,
    src.byteOffset + start * 4,
    bytes,
  )
  stage.stats.uploadBytes += bytes
}

// Large streams can reuse mapped transfer memory. Leave small patches and
// frames with all slots in flight on writeBuffer; never wait for a mapping.
class UploadRing {
  private readonly slots: GPUBuffer[] = []
  private previous?: GPUBuffer

  acquire(device: GPUDevice, bytes: number): GPUBuffer | undefined {
    // The preceding frame's encoder has been submitted by now. Mapping any
    // earlier would make its copy source unavailable to queue.submit.
    if (this.previous) {
      const slot = this.previous
      this.previous = undefined
      void slot.mapAsync(GPUMapMode.WRITE).catch((error: unknown) => {
        // Destroying the renderer also cancels outstanding mappings.
        if (this.slots.includes(slot)) throw error
      })
    }
    if (bytes < 128 * 1024) return
    let index = this.slots.length
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]
      if (slot.mapState !== 'mapped') continue
      if (slot.size >= bytes) return (this.previous = slot)
      index = i
    }
    if (index === 3) return
    this.slots[index]?.destroy()
    const slot = device.createBuffer({
      label: 'City upload',
      size: 2 ** Math.ceil(Math.log2(bytes)),
      usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.MAP_WRITE,
      mappedAtCreation: true,
    })
    this.slots[index] = slot
    this.previous = slot
    return slot
  }

  destroy(): void {
    for (const slot of this.slots) slot.destroy()
    this.slots.length = 0
    this.previous = undefined
  }
}

// The table holds first vertex + 1, at most half full even for an
// entirely unwelded mesh. One registration consumes it synchronously.
const WELD_LIMIT = 1024
const weldSlots = new Uint16Array(2 * WELD_LIMIT)

// Weld split hard edges for depth only. Include small instanced custom
// meshes (e.g. vehicle pressings), never the large terrain sheets or
// UV-driven spray, leader and bark vertices. Keep all colour seams intact.
function depthVertices(mesh: IndexedMesh, remap: Uint16Array, start: number): boolean {
  const { count, data, words, stride } = mesh
  if (!mesh.indexCount || count > WELD_LIMIT || mesh instanceof SprayMesh) return false
  weldSlots.fill(0)
  let shared = false
  for (let i = 0, a = 0; i < count; i++, a += stride) {
    if (data[a + 6] >= 8) return false
    const x = data[a], y = data[a + 1], z = data[a + 2]
    // Equal floats must hash together, including opposite signed zeroes.
    // Collisions never weld: compare all three original coordinates.
    const hash = Math.imul(x === 0 ? 0 : words[a], 73856093) ^
      Math.imul(y === 0 ? 0 : words[a + 1], 19349663) ^
      Math.imul(z === 0 ? 0 : words[a + 2], 83492791)
    let slot = (hash ^ (hash >>> 16)) & (weldSlots.length - 1)
    while (weldSlots[slot]) {
      const b = (weldSlots[slot] - 1) * stride
      if (data[b] === x && data[b + 1] === y && data[b + 2] === z) break
      slot = (slot + 1) & (weldSlots.length - 1)
    }
    if (!weldSlots[slot]) weldSlots[slot] = i + 1
    else shared = true
    remap[start + i] = weldSlots[slot] - 1
  }
  return shared
}

// SprayMesh.blade emits (a,b,c),(c,b,a) with shared normals, chart and
// live bend. Submit just one triangle to the two-sided planting pipelines.
// The single-wound woody leader still needs its original front-face test.
function sprayIndices(mesh: IndexedMesh): Uint32Array {
  const { indexCount, indices } = mesh
  const packed = new Uint32Array(indexCount)
  let n = 0
  for (let i = 0; i < indexCount; i += 3) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2]
    packed[n++] = a
    packed[n++] = b
    packed[n++] = c
    if (i + 5 < indexCount && indices[i + 3] === c && indices[i + 4] === b && indices[i + 5] === a) i += 3
  }
  return packed.subarray(0, n)
}

function shadowView(view: number): boolean {
  return (SHADOW_VIEWS & (1 << view)) !== 0
}

class Bucket {
  buffer!: GPUBuffer
  readonly indexFormat: GPUIndexFormat
  readonly firstIndex: number
  readonly indexCount: number
  readonly drawCount: number
  readonly shadowFirst: number
  readonly cutout: boolean
  // A custom mesh can be translated in local space, or much larger than a
  // unit cube. Bound it about the actual pivot, once, before instancing.
  x = 0
  y = 0
  z = 0
  count = 0
  casters = 0

  constructor(
    mesh: IndexedMesh,
    readonly box: boolean,
    readonly baseVertex: number,
    indexByte: number,
    depth: boolean,
    source: Uint32Array,
  ) {
    this.indexCount = mesh.indexCount
    this.shadowFirst = depth ? mesh.indexCount + (mesh.indexCount & 1) : 0
    this.cutout = mesh instanceof SprayMesh
    this.drawCount = this.cutout ? source.length : mesh.indexCount
    this.indexFormat = mesh.count <= 65536 ? 'uint16' : 'uint32'
    this.firstIndex = indexByte / (this.indexFormat === 'uint16' ? 2 : 4)
    const { data, stride, count } = mesh
    for (let i = 0; i < count * stride; i += stride) {
      this.x = Math.max(this.x, Math.abs(data[i]))
      this.y = Math.max(this.y, Math.abs(data[i + 1]))
      this.z = Math.max(this.z, Math.abs(data[i + 2]))
    }
  }
}

// One immutable allocation per set of new topologies, not two buffers
// and a queue write per car pressing. Local indices stay narrow even when
// the combined set exceeds 64K vertices. Both streams bind at byte zero:
// firstIndex skips the vertex prefix, baseVertex selects the local pivot.
function packMeshes(stage: Stage, meshes: IndexedMesh[], buckets: Bucket[]): GPUBuffer {
  let bytes = 0,
    small = 0
  for (const mesh of meshes) {
    bytes += mesh.count * 32
    if (mesh.count <= WELD_LIMIT && !(mesh instanceof SprayMesh)) small += mesh.count
  }
  const remap = new Uint16Array(small)
  const sources = meshes.map(mesh => mesh instanceof SprayMesh ? sprayIndices(mesh) : mesh.indices)
  const first = buckets.length
  let vertex = 0,
    welded = 0
  for (let i = 0; i < meshes.length; i++) {
    const mesh = meshes[i]
    const depth = depthVertices(mesh, remap, welded)
    const bucket = new Bucket(mesh, !buckets.length, vertex, bytes, depth, sources[i])
    buckets.push(bucket)
    vertex += mesh.count
    if (depth) welded += mesh.count
    const size = (bucket.drawCount + bucket.shadowFirst) * (bucket.indexFormat === 'uint16' ? 2 : 4)
    bytes += Math.ceil(size / 4) * 4
  }
  const buffer = stage.device.createBuffer({
    label: 'City meshes',
    size: Math.max(4, bytes),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX,
    mappedAtCreation: true,
  })
  const words = new Uint32Array(buffer.getMappedRange())
  const shorts = new Uint16Array(words.buffer)
  welded = 0
  for (let i = 0; i < meshes.length; i++) {
    const mesh = meshes[i], bucket = buckets[first + i], source = sources[i]
    bucket.buffer = buffer
    if (bucket.box) orderBox(mesh.indices)
    const live = mesh.count * mesh.stride
    words.set(live === mesh.words.length ? mesh.words : mesh.words.subarray(0, live), bucket.baseVertex * mesh.stride)
    const indices = bucket.indexFormat === 'uint16' ? shorts : words
    indices.set(source.length === bucket.drawCount ? source : source.subarray(0, bucket.drawCount), bucket.firstIndex)
    if (bucket.shadowFirst) {
      const at = bucket.firstIndex + bucket.shadowFirst
      for (let j = 0; j < bucket.drawCount; j++) indices[at + j] = remap[welded + source[j]]
      welded += mesh.count
    }
  }
  buffer.unmap()
  stage.stats.uploadBytes += bytes
  return buffer
}

class Page {
  revision = -1
  views = 0
  eligibility = 0
  first = -1
  capacity = 0
  blockWord = -1
  blockCount = 0

  constructor(
    public batch: Batch,
    readonly meshBucket: number,
  ) {}
}

export class Visibility {
  private readonly pages: Page[] = []
  private readonly pending: number[] = []
  private readonly active: number[] = []
  private activeCount = 0
  private readonly casting: number[] = []
  private castingCount = 0
  private glassRun = -1
  private glassDepth?: GPUTextureView
  private glassGroup!: GPUBindGroup
  private histograms = new Uint32Array(0)
  private readonly buckets: Bucket[] = []
  private readonly meshes: GPUBuffer[]
  private readonly custom = new Map<IndexedMesh, number>()
  private nextRecord = 0
  private readonly gaps: number[] = [] // disjoint [first, end) pairs in retained instance space
  private readonly uploads = new UploadRing()
  private readonly chart = new ReflectionChart()
  private readonly coast: GPUBuffer
  private readonly tiles: GPUBuffer
  private readonly records = new Stream(
    'City instances',
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  )
  private readonly blocks = new Stream(
    'City blocks',
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  )
  private readonly commands = new Stream(
    'City draws',
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.INDIRECT,
  )
  private readonly ids = new Stream(
    'City visible IDs',
    GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
  )
  private recordGroup!: GPUBindGroup
  private cullGroup!: GPUBindGroup
  private table = new Uint32Array(0)
  private floats = new Float32Array(0)
  private args = new Uint32Array(0)
  private groups = 0
  private hasMirror = false
  private layoutGroups = 0
  private idCount = 0
  private triangles = 0
  private commandEnd = 0
  private gapStart = 0
  private gapEnd = 0
  private closed = false
  private readonly paired: boolean

  private constructor(
    private readonly stage: Stage,
    private readonly pipeline: GPUComputePipeline,
    private readonly shelter: GPUComputePipeline,
    private readonly practical: GPUComputePipeline,
    private readonly maskDepth: GPUComputePipeline,
    private readonly camera: GPUBindGroup,
  ) {
    this.paired = stage.device.features.has('indirect-first-instance')
    this.tiles = stage.device.createBuffer({
      label: 'City opaque tiles',
      size: 2 * TILE_COUNT * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.coast = stage.device.createBuffer({
      label: 'Reflection receiver chart',
      size: this.chart.words.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    const shapes = primitives()
    shapes.push(stemMesh())
    this.meshes = [packMeshes(stage, shapes, this.buckets)]
  }

  static async create(stage: Stage, records: GPUBindGroupLayout): Promise<Visibility> {
    const device = stage.device
    // Do not bind the render group's read-only alias of the atomic target
    // during any dispatch. Only the first view and grid supply are shared.
    const cameraLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 11, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      ],
    })
    const camera = device.createBindGroup({
      layout: cameraLayout,
      entries: [
        { binding: 0, resource: stage.camera },
        { binding: 11, resource: { buffer: stage.supply } },
      ],
    })
    const resources = device.createBindGroupLayout({
      label: 'City cull streams',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const module = device.createShaderModule({
      label: 'City visibility',
      code: globals + practicals + instanceRecords + cull,
    })
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [cameraLayout, records, resources],
    })
    const [pipeline, shelter, practical, maskDepth] = await Promise.all([
      device.createComputePipelineAsync({
        label: 'City visibility',
        layout,
        compute: {
          module,
          entryPoint: 'geoCull',
          constants: { geoPaired: Number(device.features.has('indirect-first-instance')) },
        },
      }),
      device.createComputePipelineAsync({
        label: 'Structural shelter',
        layout,
        compute: { module, entryPoint: 'geoShelter' },
      }),
      device.createComputePipelineAsync({
        label: 'Street irradiance',
        layout,
        compute: { module, entryPoint: 'geoPracticals' },
      }),
      device.createComputePipelineAsync({
        label: 'City opaque tile coverage',
        layout,
        compute: { module, entryPoint: 'geoMaskDepth' },
      }),
    ])
    return new Visibility(stage, pipeline, shelter, practical, maskDepth, camera)
  }

  // A replay and its live city have the same mesh table even when the
  // camera has crossed a collapse. Rebinding does not require destroying
  // all the immutable vertex/index buffers or evicting the district.
  private rebind(frame: DrawFrame): boolean {
    const n = frame.retained.length
    for (let i = 0; i <= n; i++) {
      const next = i === n ? frame.dynamic : frame.retained[i]
      const page = this.pages[i]
      const prev = page.batch
      if (prev === next) continue
      // register discards every page on a topology mismatch.
      if (prev.mesh !== next.mesh || (prev instanceof Planting) !== (next instanceof Planting))
        return false
      // Revisions are local to the producing batch, not global epochs.
      // Never infer identical contents from layout or a counter alone.
      const shared = page.revision === prev.revision && prev.count === next.count &&
        ((prev.recorded?.source === next && prev.recorded.revision === next.revision) ||
         (next.recorded?.source === prev && next.recorded.revision === prev.revision))
      page.batch = next
      page.revision = shared ? next.revision : -1
    }
    return true
  }

  private register(frame: DrawFrame): void {
    const n = frame.retained.length
    let i = 0
    while (i < n && i + 1 < this.pages.length && this.pages[i].batch === frame.retained[i]) i++
    // Ground damage appends retained batches. Keep the resident city and
    // meshes; only replacing a scene invalidates the existing prefix.
    if (i === this.pages.length - 1 && this.pages[i].batch === frame.dynamic) {
      if (i === n) return
      if (this.pages[i].views) this.tally(i, 0)
      this.pages.pop()
    } else {
      if (this.pages.length === n + 1 && this.rebind(frame)) return
      while (this.meshes.length > 1) this.meshes.pop()!.destroy()
      this.buckets.length = STEM + 1
      for (const bucket of this.buckets) bucket.count = bucket.casters = 0
      this.custom.clear()
      this.nextRecord = this.gaps.length = 0
      this.pages.length = i = 0
    }
    const needed = (n + 1) * SHAPES
    if (needed > this.histograms.length) {
      const previous = this.histograms
      this.histograms = new Uint32Array(Math.max(needed, previous.length * 2))
      if (i) this.histograms.set(previous)
    }
    const added: IndexedMesh[] = []
    for (; i <= n; i++) {
      const batch = i === n ? frame.dynamic : frame.retained[i]
      // Mixed building and rubble pages carry the same rooftop sprays
      // as the nursery. Primitive records never address this mesh slot.
      const mesh = batch.mesh ?? leaves
      let bucket = this.custom.get(mesh)
      if (bucket === undefined) {
        bucket = this.buckets.length + added.length
        this.custom.set(mesh, bucket)
        added.push(mesh)
      }
      this.pages.push(new Page(batch, bucket))
    }
    if (!added.length) return
    this.meshes.push(packMeshes(this.stage, added, this.buckets))
    this.layoutGroups = 0
    const words = (this.buckets.length + EXTRA_BOX_RUNS) * VIEWS * COMMAND_WORDS
    if (this.args.length !== words) this.args = new Uint32Array(words)
    let cursor = 0
    for (let i = 0; i < this.buckets.length + EXTRA_BOX_RUNS; i++) {
      const bucket = this.drawBucket(i)
      const count = bucket.box ? 6 * boxRuns[i][1] : bucket.drawCount
      const first = bucket.box ? 6 * boxRuns[i][0] : 0
      for (let view = 0; view < VIEWS; view++) {
        this.args[cursor] = count
        this.args[cursor + 2] = bucket.firstIndex + first + (shadowView(view) ? bucket.shadowFirst : 0)
        this.args[cursor + 3] = bucket.baseVertex
        cursor += COMMAND_WORDS
      }
    }
  }

  // All box runs share a mesh and histogram. The sun only needs the two
  // complete corners; don't reserve any IDs for partial shadow commands.
  private drawBucket(i: number): Bucket {
    return this.buckets[Math.max(0, i - EXTRA_BOX_RUNS)]
  }

  // Batch.shapeCounts is borrowed only until the next edit. Own the last
  // contribution of each active page so edits and hides can replace it in place.
  private tally(index: number, views: number): void {
    const page = this.pages[index]
    const hist = views ? page.batch.shapeCounts : null
    // Use the original shape tags, not the substituted planting mesh:
    // timber still contributes to shelter. Same-size edits can change
    // eligibility without moving the owner's record or its last block.
    const eligibility = hist?.[Shape.Box] ? HAS_BOX | HAS_SHELTER :
      hist?.[Shape.Cylinder] ? HAS_SHELTER : 0
    if (page.eligibility !== eligibility) {
      page.eligibility = eligibility
      page.blockCount = 0
    }
    const offset = index * SHAPES
    const planting = page.batch instanceof Planting ? page.batch : undefined
    const forks = hist && planting ? planting.forks : 0
    const casts = views & SHADOW_VIEWS
    const wasCasting = page.views & SHADOW_VIEWS
    for (let shape = 0; shape < SHAPES; shape++) {
      const old = page.views ? this.histograms[offset + shape] : 0
      let next = hist ? hist[shape] : 0
      if (shape === Shape.Box) next -= forks
      if (shape === Shape.Cylinder) next += forks
      this.histograms[offset + shape] = next
      if (old === next && (!next || casts === wasCasting)) continue
      this.layoutGroups = 0
      const primitive = planting && shape === Shape.Cylinder ? STEM : shape
      const bucket = this.buckets[shape === Shape.Mesh ? page.meshBucket : primitive]
      bucket.count += next - old
      bucket.casters += (casts ? next : 0) - (wasCasting ? old : 0)
    }
    page.views = views
  }

  private removeGap(i: number): void {
    const gaps = this.gaps
    gaps[i] = gaps[gaps.length - 2]
    gaps[i + 1] = gaps[gaps.length - 1]
    gaps.length -= 2
  }

  // A growing patch leaves its old range behind. Reuse those records for
  // later patches rather than moving and re-uploading the entire city when
  // the transient tail reaches the buffer limit. Only growth scans gaps.
  private grow(page: Page): void {
    const gaps = this.gaps
    if (page.first >= 0) {
      let first = page.first,
        end = first + page.capacity
      // Coalesce both neighbours. Swap removal preserves the unscanned prefix.
      for (let i = gaps.length - 2; i >= 0; i -= 2) {
        if (gaps[i + 1] === first) first = gaps[i]
        else if (gaps[i] === end) end = gaps[i + 1]
        else continue
        this.removeGap(i)
      }
      if (end === this.nextRecord) {
        this.nextRecord = first
        // The transient page can be hidden while its old tail gets reused.
        this.pages[this.pages.length - 1].first = -1
      } else gaps.push(first, end)
    }
    page.capacity = Math.max(page.batch.count, page.capacity * 2)
    // A gap is assigned here, before prepare compares the destination
    // against page.first. Never treat its previous occupant as resident.
    page.revision = -1
    page.first = -1
    let best = -1,
      spare = Infinity
    for (let i = 0; i < gaps.length; i += 2) {
      const left = gaps[i + 1] - gaps[i] - page.capacity
      if (left < 0 || left >= spare) continue
      best = i
      spare = left
      if (!left) break
    }
    if (best < 0) return // Allocate at the tail after reserve.
    page.first = gaps[best]
    if (!spare) this.removeGap(best)
    else gaps[best] += page.capacity
  }

  // A wall shedding its first pieces can briefly grow by a few records
  // before most of it becomes rubble. Under pressure don't strand a second
  // tower's worth of space: keep one block or 1/8 spare, whichever is larger.
  private reclaim(resident: boolean): number {
    let released = 0
    for (const page of this.pages) {
      if (!page.views || (page.first >= 0) !== resident) continue
      const count = page.batch.count
      const limit = count + Math.max(LANES, count >>> 3)
      if (limit >= page.capacity) continue
      released += page.capacity - limit
      page.capacity = limit
    }
    return released
  }

  private reserve(capacity: number, idCount: number, repack: boolean): boolean {
    const device = this.stage.device
    const changed = this.records.ensure(device, capacity * INSTANCE_BYTES, true)
    if (changed) {
      this.recordGroup = device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(1),
        entries: [{ binding: 0, resource: { buffer: this.records.buffer } }],
      })
    }
    const resized = this.blocks.ensure(device, this.groups * BLOCK_WORDS * 4)
    const commandResize = this.commands.ensure(device, this.args.byteLength)
    const idResize = this.ids.ensure(device, idCount * 4)
    if (resized) {
      this.table = new Uint32Array(this.blocks.buffer.size / 4)
      this.floats = new Float32Array(this.table.buffer)
    }
    if (repack || resized) {
      if (repack) this.nextRecord = this.gaps.length = 0
      for (const page of this.pages) {
        // Keep the old destination for comparison on an in-place repack.
        // Hidden pages lose their ranges, even if they return unedited.
        if (changed || (repack && !page.views)) page.first = -1
        if (resized) page.blockCount = 0
      }
    }
    if (resized || commandResize || idResize) {
      this.cullGroup = device.createBindGroup({
        layout: this.pipeline.getBindGroupLayout(2),
        entries: [
          { binding: 0, resource: { buffer: this.blocks.buffer } },
          { binding: 1, resource: { buffer: this.commands.buffer } },
          { binding: 2, resource: { buffer: this.ids.buffer } },
          { binding: 3, resource: { buffer: this.stage.shelter } },
          { binding: 4, resource: { buffer: this.coast } },
          { binding: 5, resource: { buffer: this.tiles } },
        ],
      })
    }
    return repack || resized
  }

  prepare(frame: DrawFrame, encoder: GPUCommandEncoder): void {
    this.register(frame)
    let groups = 0
    const mirror = frame.water.length > 0
    const closed = frame.camera.cutawayRadius <= 0
    if (this.hasMirror !== mirror || this.closed !== closed) {
      this.hasMirror = mirror
      this.closed = closed
      this.layoutGroups = 0
    }
    const chartWords = this.chart.update(frame)
    if (chartWords) upload(this.stage, this.coast, 0, this.chart.words, chartWords)
    const dynamic = this.pages.length - 1
    let capacity = 0,
      total = 0,
      tail = 0,
      changed = 0,
      pending = 0
    const previous = this.floats
    for (let i = 0; i < this.pages.length; i++) {
      const page = this.pages[i],
        b = page.batch
      if (!b.visible || !b.count) {
        if (page.views) this.tally(i, 0)
        continue
      }
      // Only retained pages benefit from spare room. The dynamic tail moves
      // as they grow and can always use the entire remainder of the stream.
      if (i === dynamic) page.capacity = b.count
      else if (page.capacity < b.count) this.grow(page)
      const dirty = page.revision !== b.revision
      // Keep resident block masks independent of sea availability. g.tide.w
      // disables the fifth stream without re-uploading the entire city.
      const views = OPAQUE_VIEWS | (b.castShadow ? SHADOW_VIEWS : 0)
      const word = groups * BLOCK_WORDS
      const bounds = b.bounds
      // Bounds, shadow membership and preceding block ranges can change
      // independently of the records. Invalidate only the affected ranges.
      if (
        page.blockWord !== word ||
        page.views !== views ||
        previous[word + 7] !== (bounds ? Math.fround(bounds.radius) : -1) ||
        (bounds &&
          (previous[word + 4] !== Math.fround(bounds.center.x) ||
            previous[word + 5] !== Math.fround(bounds.center.y) ||
            previous[word + 6] !== Math.fround(bounds.center.z)))
      ) {
        page.blockWord = word
        page.blockCount = 0
      }
      if (dirty || page.views !== views) this.tally(i, views)
      if (dirty) changed += b.count
      groups += Math.ceil(b.count / LANES)
      total += b.count
      capacity += page.capacity
      const moving = page.first < 0 || i === dynamic
      if (moving) tail += page.capacity
      if (dirty || moving || !page.blockCount) this.pending[pending++] = i
    }
    this.groups = groups
    // Even an empty replacement scene must lose the preceding roof.
    encoder.clearBuffer(this.stage.shelter)
    if (!total) return
    encoder.clearBuffer(this.tiles, 0, (this.hasMirror ? 2 : 1) * TILE_COUNT * 4)
    if (this.layoutGroups !== groups) this.layout()
    const stage = this.stage
    stage.stats.triangles += this.triangles
    stage.stats.instances += total
    this.transfer(encoder, tail, capacity, changed, pending)
    const pass = encoder.beginComputePass({
      label: 'City visibility',
      timestampWrites: stage.stamp('visibility'),
    })
    pass.setPipeline(this.shelter)
    pass.setBindGroup(0, this.camera)
    pass.setBindGroup(1, this.recordGroup)
    pass.setBindGroup(2, this.cullGroup)
    pass.dispatchWorkgroups(this.groups)
    if (frame.sky.night) {
      pass.setPipeline(this.practical)
      pass.dispatchWorkgroups(this.groups, LANES / 32)
    }
    pass.setPipeline(this.maskDepth)
    pass.dispatchWorkgroups(this.groups)
    pass.setPipeline(this.pipeline)
    pass.dispatchWorkgroups(this.groups)
    pass.end()
  }

  // A camera move or a record rewrite need not move any ID ranges.
  // Only changes to the owner prefix, bucket totals, topology or the
  // mirror and aperture modes invalidate their offsets and draw lists.
  private layout(): void {
    this.layoutGroups = this.groups
    this.triangles = this.commandEnd = this.gapStart = this.gapEnd = 0
    // Reserve a disjoint word for every possible batch owner. All draw
    // offsets already address this stream in words, including dry frames.
    let idCount = this.groups,
      cursor = 0
    this.activeCount = this.castingCount = 0
    this.glassRun = -1
    const glass = this.custom.get(looseLight)
    for (let i = 0; i < this.buckets.length + EXTRA_BOX_RUNS; i++) {
      const bucket = this.drawBucket(i)
      // Keep all indirect slots stable, but visit only populated runs in
      // the seven depth, shadow and shade loops. All cascades share a size.
      const count = bucket.count
      const casters = bucket.box && i >= 2 ? 0 : bucket.casters
      if (count) {
        // Parked vehicle parts can leave a long run of empty commands.
        // Keep their indices, but don't send counters no invocation can use.
        if (cursor - this.commandEnd > Math.max(2048, this.gapEnd - this.gapStart)) {
          this.gapStart = this.commandEnd
          this.gapEnd = cursor
        }
        this.commandEnd = cursor + VIEWS * COMMAND_WORDS
      }
      if (count && bucket.indexCount) {
        // The freed sheet uses the same visibility and indirect stream,
        // but only one forward draw, never an opaque depth or colour write.
        if (i - EXTRA_BOX_RUNS === glass) this.glassRun = i
        else this.active[this.activeCount++] = i
        if (casters) this.casting[this.castingCount++] = i
      }
      if (this.paired && bucket.box && i >= 4) {
        // Pair 4..7 with 0..3, independently for each eye. Caster
        // commands for these partial corners are never dispatched.
        const next = cursor + PLANAR * COMMAND_WORDS
        const back = 4 * VIEWS * COMMAND_WORDS
        this.args[cursor + 4] = this.args[next + 4] = count
        this.args[cursor + 5] = this.args[cursor + 5 - back]
        this.args[next + 5] = this.args[next + 5 - back]
        cursor += VIEWS * COMMAND_WORDS
        continue
      }
      this.args[cursor + 5] = idCount
      idCount += count
      this.args[cursor + COMMAND_WORDS + 5] = idCount
      this.args[cursor + 2 * COMMAND_WORDS + 5] = idCount + casters
      this.args[cursor + 3 * COMMAND_WORDS + 5] = idCount + 2 * casters
      idCount += 3 * casters
      this.args[cursor + PLANAR * COMMAND_WORDS + 5] = idCount
      if (this.hasMirror) idCount += count
      cursor += VIEWS * COMMAND_WORDS
      // CPU statistics count main-view candidates, not GPU survivors.
      if (!bucket.box || i === 0) this.triangles += bucket.count * (bucket.indexCount / 3)
    }
    if (this.closed && this.buckets[Shape.Box].count) {
      const box = this.buckets[Shape.Box]
      const offset = GRADED * COMMAND_WORDS
      this.args[offset] = box.indexCount
      this.args[offset + 2] = box.firstIndex
      this.args[offset + 5] = idCount
      idCount += box.count
    }
    this.idCount = idCount
  }

  private transfer(
    encoder: GPUCommandEncoder,
    tail: number,
    capacity: number,
    changed: number,
    pending: number,
  ): void {
    const stage = this.stage
    const dynamic = this.pages.length - 1
    // Try shortening unplaced reservations before moving anything. Only
    // an actual repack can reclaim slack from already assigned ranges.
    const room = Math.floor((this.records.buffer?.size ?? 0) / INSTANCE_BYTES)
    if (this.nextRecord && this.nextRecord + tail > room) {
      const released = this.reclaim(false)
      capacity -= released
      tail -= released
    }
    const repack = this.nextRecord + tail > room
    let spare = 0
    if (repack && this.nextRecord) {
      capacity -= this.reclaim(true)
      spare = room - capacity
    }
    const rebuild = this.reserve(capacity, this.idCount, repack)
    if (rebuild) pending = this.pages.length
    const table = this.table,
      f = this.floats
    // Fill a fresh allocation in place instead of scheduling a separate
    // write for every retained page. A same-buffer repack isn't mapped.
    const records = this.records.buffer
    const initial = rebuild && records.mapState === 'mapped'
      ? new Uint32Array(records.getMappedRange())
      : undefined
    // Do not size the streaming pool to an initial city load or a repack.
    const bytes = this.nextRecord ? changed * INSTANCE_BYTES : 0
    const source = this.uploads.acquire(stage.device, bytes)
    const mapped = source && new Uint32Array(source.getMappedRange(0, bytes))
    let staged = 0,
      runStart = 0,
      runTarget = 0,
      dirtyWord = -1,
      dirtyEnd = 0
    for (let i = 0; i < pending; i++) {
      const index = rebuild ? i : this.pending[i]
      const page = this.pages[index]
      if (!page.views) continue
      const b = page.batch
      const dirty = page.revision !== b.revision
      // A hole after a collapsed building needn't shift the intact district
      // behind it. Keep the old address only if every later reservation
      // (including the dynamic tail) still fits, and recycle the hole.
      if (repack && !dirty && index !== dynamic && page.first > this.nextRecord) {
        const gap = page.first - this.nextRecord
        if (gap <= spare) {
          spare -= gap
          this.gaps.push(this.nextRecord, page.first)
          this.nextRecord = page.first
        }
      }
      // Only the final page borrows the tail, even if a retained page
      // happens to reference the same batch.
      const place = repack || page.first < 0
      const first = index === dynamic || place ? this.nextRecord : page.first
      if (index !== dynamic && place) this.nextRecord += page.capacity
      if (dirty || page.first !== first) {
        const words = b.count * INSTANCE_WORDS
        if (initial) {
          initial.set(words === b.words.length ? b.words : b.words.subarray(0, words), first * INSTANCE_WORDS)
          stage.stats.uploadBytes += words * 4
        } else if (dirty && source && mapped) {
          mapped.set(words === b.words.length ? b.words : b.words.subarray(0, words), staged)
          // Moving trim and wheels often occupy many consecutive pages.
          // Join only exact neighbours, never a gap or unused capacity.
          const target = first * INSTANCE_WORDS
          if (target !== runTarget + staged - runStart) {
            if (staged > runStart)
              encoder.copyBufferToBuffer(
                source, runStart * 4, this.records.buffer, runTarget * 4, (staged - runStart) * 4,
              )
            runStart = staged
            runTarget = target
          }
          staged += words
        } else {
          upload(stage, this.records.buffer, first * INSTANCE_BYTES, b.words, words)
        }
        page.revision = b.revision
        page.first = first
      }
      // Each full block ends at its own lane boundary. A growing or
      // shrinking page only changes its partial block and any new blocks.
      const bounds = b.bounds,
        end = first + b.count,
        blocks = Math.ceil(b.count / LANES)
      let start = first,
        word = page.blockWord
      if (page.blockCount && table[word] === first) {
        const full = Math.min(blocks, page.blockCount) - 1
        word += full * BLOCK_WORDS
        if (blocks === page.blockCount && table[word + 1] === end) continue
        start += full * LANES
      }
      if (dirtyWord < 0) dirtyWord = word
      page.blockCount = blocks
      const mesh = this.buckets[page.meshBucket]
      const retained = b instanceof Planting ? 2 : +(index !== dynamic)
      const views = page.views | page.eligibility | ((page.blockWord / BLOCK_WORDS) << OWNER_SHIFT)
      for (let i = start; i < end; i += LANES) {
        table[word] = i
        table[word + 1] = Math.min(i + LANES, end)
        table[word + 2] = page.meshBucket
        table[word + 3] = views
        if (bounds) {
          f[word + 4] = bounds.center.x
          f[word + 5] = bounds.center.y
          f[word + 6] = bounds.center.z
        }
        f[word + 7] = bounds ? bounds.radius : -1
        f[word + 8] = mesh.x
        f[word + 9] = mesh.y
        f[word + 10] = mesh.z
        table[word + 11] = retained
        word += BLOCK_WORDS
      }
      dirtyEnd = word
    }
    if (initial) records.unmap()
    if (source) {
      encoder.copyBufferToBuffer(
        source, runStart * 4, this.records.buffer, runTarget * 4, (staged - runStart) * 4,
      )
      source.unmap()
      stage.stats.uploadBytes += staged * 4
    }
    if (dirtyWord >= 0)
      upload(stage, this.blocks.buffer, dirtyWord * 4, table, dirtyEnd - dirtyWord, dirtyWord)
    // Even on a layout hit reset every potentially used GPU atomic.
    if (this.gapStart) upload(stage, this.commands.buffer, 0, this.args, this.gapStart)
    upload(stage, this.commands.buffer, this.gapEnd * 4, this.args, this.commandEnd - this.gapEnd, this.gapEnd)
  }

  draw(
    pass: GPURenderPassEncoder,
    view: number,
    prime = false,
    variants?: { solid: GPURenderPipeline; cutout: GPURenderPipeline; box: GPURenderPipeline; closed?: GPURenderPipeline },
  ): void {
    if (!this.groups || (view === PLANAR && !this.hasMirror)) return
    pass.setBindGroup(1, this.recordGroup)
    const shadow = shadowView(view)
    const closed = this.closed && variants?.closed
    let boundPipeline: GPURenderPipeline | undefined
    let bound: Bucket | undefined
    const ids = this.ids.buffer, commands = this.commands.buffer
    const active = shadow ? this.casting : this.active
    const n = shadow ? this.castingCount : this.activeCount
    // Equal-depth shading is last-writer-wins. Reverse only the colour
    // draw to retain the original first bucket's priority at exact ties.
    const step = prime || shadow ? 1 : -1
    for (let j = step === 1 ? 0 : n - 1; j >= 0 && j < n; j += step) {
      const i = active[j]
      const bucket = this.drawBucket(i)
      const count = shadow ? bucket.casters : bucket.count
      if (variants) {
        const next = bucket.box ? closed || variants.box : bucket.cutout ? variants.cutout : variants.solid
        if (next !== boundPipeline) {
          pass.setPipeline(next)
          boundPipeline = next
        }
      }
      const offset = (i * VIEWS + view) * COMMAND_WORDS
      const changed = bound?.buffer !== bucket.buffer
      if (changed) pass.setVertexBuffer(0, bucket.buffer)
      if (!bound || changed || bound.indexFormat !== bucket.indexFormat ||
          (prime && bound.shadowFirst !== bucket.shadowFirst)) {
        const indexSize = bucket.indexFormat === 'uint16' ? 2 : 4
        pass.setIndexBuffer(bucket.buffer, bucket.indexFormat, prime ? bucket.shadowFirst * indexSize : 0)
      }
      if (closed && i === 0) {
        const graded = GRADED * COMMAND_WORDS
        pass.setPipeline(variants!.box)
        pass.setVertexBuffer(1, ids, this.args[graded + 5] * 4, count * 4)
        pass.drawIndexedIndirect(commands, graded * 4)
        this.stage.stats.drawCalls++
        pass.setPipeline(closed)
      }
      bound = bucket
      pass.setVertexBuffer(1, ids, this.args[offset + 5] * 4, count * 4)
      pass.drawIndexedIndirect(commands, offset * 4)
    }
    this.stage.stats.drawCalls += n
  }

  drawGlass(pass: GPURenderPassEncoder, view: number, pipeline: GPURenderPipeline, depth: GPUTextureView): void {
    const run = this.glassRun
    if (run < 0 || !this.groups || (view === PLANAR && !this.hasMirror)) return
    if (depth !== this.glassDepth) {
      this.glassGroup = this.stage.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(2),
        entries: [{ binding: 1, resource: depth }],
      })
      this.glassDepth = depth
    }
    const bucket = this.drawBucket(run)
    const offset = (run * VIEWS + view) * COMMAND_WORDS
    pass.setPipeline(pipeline)
    pass.setBindGroup(1, this.recordGroup)
    pass.setBindGroup(2, this.glassGroup)
    pass.setVertexBuffer(0, bucket.buffer)
    pass.setVertexBuffer(1, this.ids.buffer, this.args[offset + 5] * 4, bucket.count * 4)
    pass.setIndexBuffer(bucket.buffer, bucket.indexFormat)
    pass.drawIndexedIndirect(this.commands.buffer, offset * 4)
    this.stage.stats.drawCalls++
  }

  destroy(): void {
    for (const buffer of this.meshes) buffer.destroy()
    this.meshes.length = 0
    this.pages.length = this.buckets.length = 0
    this.custom.clear()
    this.uploads.destroy()
    this.coast.destroy()
    this.tiles.destroy()
    this.records.destroy()
    this.blocks.destroy()
    this.commands.destroy()
    this.ids.destroy()
  }
}
