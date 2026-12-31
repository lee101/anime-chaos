import { MachineFinish, Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { globals, sceneTargets } from './frame'
import type { Stage } from './frame'
import { lighting } from './lighting'
import { instanceRecords, Visibility } from './visibility'
import { windPath } from './wind-path'

const geometry = /* wgsl */ `
@group(2) @binding(0) var geoLand: texture_2d_array<u32>;

struct GeoVertex {
  @location(0) local: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) id: u32,
}
struct GeoVaryings {
  @builtin(position) @invariant clip: vec4f,
  @location(0) world: vec3f,
  @location(1) normal: vec3f,
  @location(2) uv: vec2f,
  @location(3) @interpolate(flat) flags: u32,
  @location(4) @interpolate(flat) pigment: vec4f,
  @location(5) edge: vec4f,
  @location(6) tangent: vec4f,
  @location(7) @interpolate(flat) chartSpan: vec2f,
}

// Each box run already has its own indirect command. Specialise at the
// command boundary so the solid program carries no spray, stem or deck code.
override geoBox: bool = false;

fn geoRotate(q: vec4f, v: vec3f) -> vec3f {
  return v + 2.0 * cross(q.xyz, q.w * v + cross(q.xyz, v));
}

fn geoPaint(item: GeoInstance) -> bool {
  return ((item.tag >> 24u) & 15u) == ${Material.Marking}u && abs(item.centre.y) <= 0.2;
}

// Earth slabs are the exposed aggregate directly beneath torn pavement.
// The cap is a rigid plane but the underside keys into the cut triangles.
fn geoSubbase(item: GeoInstance) -> bool {
  return (item.tag >> 24u) == ${(Shape.Slab << 4) | Material.Earth}u;
}

${windPath}

const GEO_SPRAY = 2048u;
const GEO_BARK = 4096u;
const GEO_TWIG = 8192u;
const GEO_PAINT = 16384u;
const GEO_LINE = 32768u;

fn geoStem(v: GeoVertex, item: GeoInstance) -> GeoVaryings {
  var out: GeoVaryings;
  let fork = (item.tag >> 28u) == ${Shape.Box}u;
  let palm = !fork && item.emission == 0.0;
  var radius = select(select(v.normal.x, v.normal.y, fork), v.normal.z, palm);
  let size = item.dimensions;
  let azimuth = dot(item.centre.xz, vec2f(3.16, 1.91));
  let bend = vec2f(cos(azimuth), sin(azimuth)) * select(v.uv.y, 0.29 * v.uv.y, palm);
  let height = v.local.y + 0.5;
  var collar = 0.0;
  if (palm && radius > 0.0) {
    // The short courses underneath the leaf bases swell towards their
    // upper lip. Leave the long canes and squat root plate tapered.
    let aspect = size.y / max(0.01, size.x);
    collar = smoothstep(1.7, 2.6, aspect) * (1.0 - smoothstep(5.1, 7.0, aspect));
    radius += collar * (0.095 * smoothstep(0.2, 0.76, height) - 0.063 * smoothstep(0.76, 1.0, height));
  }
  let section = clamp(v.local.xz * radius + bend, vec2f(-0.5), vec2f(0.5));
  let local = vec3f(section.x, v.local.y, section.y);
  let taper = select(0.38, 0.07, palm) * size.x / max(size.y, 0.01);
  let axial = select(taper, sign(v.local.y), radius == 0.0);
  out.world = item.centre + geoRotate(item.rotation, local * size);
  out.clip = g.vp * vec4f(out.world, 1);
  out.normal = geoRotate(item.rotation, vec3f(v.local.x, axial, v.local.z));
  out.uv = vec2f(v.uv.x - 10.0, v.local.y * size.y * select(0.65, 0.79, palm)) +
           fract(item.centre.zx * vec2f(1.51, 1.31));
  out.edge = vec4f(height, select(0.0, 0.5, palm), collar, 0);
  out.pigment = vec4f(rgb(item.tag & 0xffffffu), 0);
  out.flags = GEO_BARK;
  return out;
}

fn geoLeader(v: GeoVertex, item: GeoInstance) -> GeoVaryings {
  var out: GeoVaryings;
  let size = item.dimensions;
  let socket = unpack4x8snorm(u32(-item.emission * 16777216.0)).xyz;
  let reach = socket * max(size.x, max(size.y, size.z));
  var p = item.centre;
  if (dot(reach, reach) > 0.0) {
    let axis = normalize(reach);
    let basis = select(vec3f(0,1,0), vec3f(1,0,0), abs(axis.y) > 0.94);
    let right = normalize(cross(basis, axis));
    out.normal = right * v.normal.x + cross(right, axis) * v.normal.z;
    p += v.uv.y * reach + out.normal * min(size.x, size.z) * (0.005 + 0.009 * v.uv.y);
  }
  out.world = p;
  out.clip = g.vp * vec4f(p, 1);
  out.flags = GEO_TWIG;
  return out;
}

fn geoSpray(item: GeoInstance, uv: vec2f) -> bool {
  return (item.tag >> 24u) == ${(Shape.Mesh << 4) | Material.Leaf}u && uv.x >= 8.0;
}

// The bearing stays with the palm, even when recorder pages, wind or lens
// change. Size is part of the fixture, unlike its draw index. Only a torn
// feather loses reach; a shed one leaves a short petiole in the sheath.
// Shorten its chart too, so the live wind arm ends at the break.
fn geoFrond(v: ptr<function, GeoVertex>, size: vec3f) -> f32 {
  let rank = floor((*v).uv.x) - 10.0;
  let age = saturate((rank - 1.0) / 14.0);
  let t = fract((*v).uv.x) - 6.0 / 512.0;
  let seed = dot(size, vec3f(3.71, 5.31, 2.29));
  let wear = bwHash2(vec2f(seed, rank));
  let curl = fract(wear * 29.71) - 0.5;
  // The nursery opens successive leaves at the golden angle. Damage
  // from a prevailing gust is confined to one sector, not independent
  // coin flips that can strip the entire skirt.
  let sector = fract(seed + 0.381966 * rank);
  let torn = rank > 4.0 && sector > 0.84;
  let stub = torn && sector > 0.94;
  let reach = select(1.0, select(0.61 + 0.34 * curl, 0.18, stub), torn);
  let p = (*v).local;
  let twist = (fract(wear * 7.91) - 0.5) * (0.19 + 0.18 * t);
  let arm = (p.xz + vec2f(-p.z, p.x) * twist) * (reach * (0.993 + 0.048 * curl));
  let rise = p.y + ((0.09 + 0.1 * age) * curl + 0.44 * (1.0 - reach)) * t;
  (*v).local = clamp(vec3f(arm.x, rise * reach, arm.y), vec3f(-0.439, -0.457, -0.462),
                     vec3f(0.439, 0.457, 0.462));
  (*v).uv.x = 8.0 + (6.0 / 512.0) + t * select(reach, 0.039, stub);
  if (stub) {
    let mid = select(0.625, 0.875, (*v).uv.y >= 0.75);
    (*v).uv.y = mix(mid, (*v).uv.y, 0.074);
  }
  return select(smoothstep(0.61, 1.18, age + 0.23 * curl), 1.0, stub);
}

// Pressure normal to a bough does most of the bending. Propagate the gust
// from the fixed socket to its tips, with faster torsion on free margins.
// Approach a point inside each extent, even under the cyclone's updraft.
fn geoFlex(item: GeoInstance, local: vec3f, chart: vec2f) -> vec3f {
  let palm = chart.y >= 0.5;
  let t = select(chart.y * 2.0 - 1.0 / 256.0, (chart.x - 8.0) - 6.0 / 512.0, palm);
  var air = g.wind.xyz;
  if (g.cyclone.x > 0.0) { air += fxSquall(item.centre, 0.0); }
  let load = air * inverseSqrt(81.0 + dot(air, air));
  let flow = geoRotate(vec4f(-item.rotation.xyz, item.rotation.w), load);
  let arm = local * inverseSqrt(0.007 + dot(local, local));
  let crosswind = flow - arm * (0.74 * dot(flow, arm));
  let phase = dot(item.centre, vec3f(0.45, 0.31, -0.26)) -
              g.eye.w * (1.93 + dot(g.wind.xz, vec2f(0.14, -0.09)));
  let wave = sin(phase - t * 1.81);
  let flutter = sin(3.17 * phase + dot(local, vec3f(9, 5, -8)));
  let rim = select(4.0 * fract(chart.x * 2.0) - 2.0, 2.0 * fract(chart.y * 4.0) - 1.0, palm);
  let roll = flutter * rim * (flow.x * arm.z - flow.z * arm.x);
  let push = crosswind * (0.78 + 0.42 * wave + 0.19 * flutter) + vec3f(0, 0.43 * roll, 0);
  let compliance = select(0.122, 0.144, palm) * t * (0.38 + 0.62 * t);
  return (sign(push) * 0.41 - local) * abs(push) * compliance * min(item.dimensions, vec3f(10.0));
}

fn geoPosition(item: GeoInstance, local: vec3f, uv: vec2f) -> vec3f {
  let follows = geoPaint(item);
  var span = local * item.dimensions;
  if (geoBox) {
    var corner = item.centre + geoRotate(item.rotation, span);
    if (follows) { corner.y += groundAt(corner.xz); }
    return corner;
  }
  if (geoSpray(item, uv)) { span += geoFlex(item, local, uv); }
  if (follows && (item.tag >> 28u) == ${Shape.Wedge}u) {
    // Ground fissures store the arrival time at their inner end in the
    // otherwise unused emission slot. Open from that end, not the centre.
    let tip = (g.eye.w - item.emission) * 56.0;
    span.x = min(span.x, max(0.0, tip) - 0.5 * item.dimensions.x);
    // First a hairline, then the kerf opens behind the travelling tip.
    // Collapse the cross-section too: an unborn wedge has no end face.
    let opening = smoothstep(0.0, 2.4, tip - span.x - 0.5 * item.dimensions.x + clamp(tip, 0.0, 0.7));
    span = vec3f(span.x, span.yz * opening);
  }
  var p = item.centre + geoRotate(item.rotation, span);
  if (follows) {
    let grade = groundAt(p.xz);
    // The thin avenue meshes and their underprints are layered at survey
    // offsets for deep perspective. At street range compress that stack
    // together, retaining its draw order. Not the iron, inset tiles, split
    // wedges or box markings carried on released decks. Use a common point
    // on each shared edge, and the same range either side of the mirror.
    let kind = item.tag >> 28u;
    let height = item.centre.y;
    if ((kind == ${Shape.Mesh}u || kind == ${Shape.Triangle}u) &&
        item.dimensions.y == 0.02 && height > 0.0 && height < 0.055 &&
        item.dimensions.x > 0.29 && item.rotation.x == 0.0 && item.rotation.z == 0.0) {
      let pigment = ((item.tag >> 16u) & 255u) >= 160u && ((item.tag >> 8u) & 255u) >= 128u;
      if (height < 0.029 || pigment) {
        let delta = g.eye.xyz - vec3f(p.x, g.tide.x, p.z);
        // Keep the crown clearance where the panel chord cuts into a
        // vertical curve (the dock sag and the bridge approaches).
        let clearance = max(saturate(abs(grade) / 0.035), smoothstep(144.0, 2116.0, dot(delta, delta)));
        p.y *= 0.18 + 0.82 * clearance;
      }
    }
    p.y += grade;
  }
  if (geoSubbase(item) && local.y < 0.0) {
    p.y = min(p.y, groundAt(p.xz) - 0.12);
  }
  return p;
}

fn geoBroken(cell: vec2i) -> f32 {
  let m = textureLoad(geoLand, cell, 0, 0).r;
  return select(0.0, 1.0, m == ${Material.Earth}u || m == ${Material.Ruin}u || m == ${Material.Stone}u);
}

// Sample the same SW–NE face as groundAt and the landscape. The surviving
// coating depends on the exposed course, not altitude or a guessed slope.
fn geoCoating(xz: vec2f, paint: bool) -> f32 {
  let grid = (xz - g.terrain.xy) / g.terrain.z;
  let last = vec2i(textureDimensions(geoLand)) - vec2i(1);
  if (any(grid < vec2f(0.0)) || any(grid > vec2f(last))) { return 1.0; }
  let nw = vec2i(grid);
  let se = min(nw + vec2i(1), last);
  let f = fract(grid);
  let far = f.x + f.y > 1.0;
  let a = geoBroken(select(nw, se, far));
  let b = geoBroken(vec2i(se.x, nw.y));
  let c = geoBroken(vec2i(nw.x, se.y));
  let w = select(f, 1.0 - f.yx, far);
  let missing = a + dot(w, vec2f(b, c) - a);
  let grit = bwHash2(floor(xz * 5.0));
  if (missing > 0.27 + 0.15 * grit) { return -1.0; }
  if (!paint) { return 1.0; }

  // Dirt and heat catch on thermoplastic too. Select one post with its
  // triangle weight: a broken, feathered boundary with one scorch read.
  let corner = select(nw, se, far);
  let other = select(vec2i(nw.x, se.y), vec2i(se.x, nw.y), grit < w.x);
  let sampleCell = select(corner, other, grit < w.x + w.y);
  let dose = f32(textureLoad(geoLand, sampleCell, 2, 0).r) / 255.0;
  return 1.0 - smoothstep(0.12, 0.91, dose) * (0.82 + 0.15 * grit);
}

fn geoTurn(id: u32) -> vec3f {
  let x = (id & 0x400000u) != 0u;
  let y = (id & 0x800000u) != 0u;
  return select(vec3f(1), vec3f(-1), vec3<bool>(x, y, x != y));
}

@vertex fn geoShadow(v: GeoVertex) -> @builtin(position) vec4f {
  let item = geoRecords[v.id & GEO_INDEX];
  if (!geoBox && v.uv.x >= 10.0 && ((item.tag >> 24u) & 15u) == ${Material.Wood}u) {
    return geoStem(v, item).clip;
  }
  return g.vp * vec4f(geoPosition(item, v.local * geoTurn(v.id), v.uv), 1.0);
}

fn geoProject(vertex: GeoVertex, depth: bool) -> GeoVaryings {
  var v = vertex;
  let item = geoRecords[v.id & GEO_INDEX];
  let mat = (item.tag >> 24u) & 15u;
  let shape = select(item.tag >> 28u, ${Shape.Box}u, geoBox);
  if (!geoBox && v.uv.x >= 10.0 && mat == ${Material.Wood}u) { return geoStem(v, item); }
  if (!geoBox && v.uv.x == 9.5 && mat == ${Material.Leaf}u) { return geoLeader(v, item); }
  // SprayMesh.settle stores the loaded bend in the integer part. The
  // fractional normal is uniformly scaled, so keep it through interpolation.
  // Camera, reflection and sun all feed the same bent pose into geoFlex.
  var out: GeoVaryings;
  if (!geoBox && geoSpray(item, v.uv)) {
    let bend = round(v.normal);
    v.local += bend * (1.0 / 32768.0);
    v.normal -= bend;
    if (v.uv.y >= 0.5) { out.edge.y = geoFrond(&v, item.dimensions); }
  }
  let size = max(abs(item.dimensions), vec3f(0.00001));
  if (shape == ${Shape.Box}u) {
    // Turn the same corners in the same order for exact depth equality.
    // The side charts have +Y up; cap charts have +X right. If that
    // direction turns over, rotate the UV square by pi to restore it.
    let turn = geoTurn(v.id);
    v.local *= turn;
    if (!depth) {
      if (select(turn.y, turn.x, v.normal.y != 0.0) < 0.0) { v.uv = vec2f(1) - v.uv; }
      v.normal *= turn;
    }
  }
  // Keep the inverse-transpose length through interpolation on ellipsoids.
  out.normal = geoRotate(item.rotation, v.normal / size);
  out.world = geoPosition(item, v.local, v.uv);
  out.clip = g.vp * vec4f(out.world, 1.0);
  out.uv = v.uv;
  let follows = geoPaint(item);
  let crack = follows && shape == ${Shape.Wedge}u;
  // The tensile split belongs to the pavement, not the freshly exposed
  // soil beneath it. Mobile scree alone rides on top of the stripped bed.
  let coating = follows && shape != ${Shape.Rock}u;
  out.flags = (v.id & 0xff000000u) | mat | select(0u, 16u, follows) | select(0u, 32u, coating);
  // Marking also covers raised kerbs, paver inserts, ironwork, rubber
  // prints and fissures. Only thin, pigmented street films shed flakes.
  if (coating && size.y <= 0.036 && item.centre.y <= 0.06) {
    let breadth = min(size.x, size.z);
    if ((breadth <= 0.84 || shape == ${Shape.Triangle}u) &&
        ((item.tag >> 16u) & 255u) >= 160u && ((item.tag >> 8u) & 255u) >= 128u) {
      out.flags |= GEO_PAINT | select(0u, GEO_LINE, breadth < 0.24);
    }
  }
  if (geoAirframe(item)) { out.flags |= 256u; }
  if (!geoBox && geoSpray(item, v.uv)) {
    out.flags |= GEO_SPRAY;
    out.uv.x -= 8.0;
    out.edge.x = saturate(2.25 * length(v.local));
  }
  out.pigment = vec4f(rgb(item.tag & 0xffffffu), select(geoEmission(item), 0.0, crack));
  if (mat == ${Material.Metal}u && out.pigment.w <= ${MachineFinish.Registration}) {
    // Select on the original outward normal, not world up. The job
    // plate, radiator and propeller remain legible on a rolling body.
    if (out.pigment.w == ${MachineFinish.Coil}) {
      if (abs(v.normal.x) > 0.99) { out.chartSpan = size.zy; }
      else if (abs(v.normal.z) > 0.99) { out.chartSpan = size.xy; }
      else { out.pigment.w = 0.0; }
    } else if (out.pigment.w <= ${MachineFinish.Fan}) {
      if (v.normal.y > 0.99) { out.chartSpan = size.xz; }
      else { out.pigment.w = 0.0; }
    } else if (v.normal.z > 0.99) {
      out.chartSpan = size.xy;
    } else { out.pigment.w = 0.0; }
  } else if (mat == ${Material.Metal}u && out.pigment.w < 0.0) {
    // Unrolled size belongs to the fitting, not its footprint on the
    // street. Discriminate the actual local face before rotation or roll.
    let chart = u32(-1024.0 * out.pigment.w) & 7u;
    if (chart == 7u && abs(v.normal.y) < 0.01) {
      out.chartSpan = vec2f(3.121445 * size.x, size.y);
    } else if ((chart == 1u && v.normal.x > 0.99) || (chart == 2u && v.normal.x < -0.99)) {
      out.chartSpan = size.zy;
    } else if (chart >= 3u && chart <= 6u && v.normal.y > 0.99) {
      out.chartSpan = size.xz;
    } else {
      out.pigment.w = 0.0;
    }
  }
  if ((!geoBox && geoSubbase(item)) || (shape == ${Shape.Slab}u && mat == ${Material.Road}u && abs(v.normal.y) < 0.999)) {
    out.flags |= select(128u, 64u, mat == ${Material.Earth}u);
    let local = v.local * size;
    out.edge = vec4f(v.local.y + 0.5, local.xz + vec2f(0.67, -0.48) * local.y, size.y);
  } else if (shape == ${Shape.Mesh}u && (mat == ${Material.Sand}u || mat == ${Material.Earth}u)) {
    out.flags |= 512u;
  } else if ((mat == ${Material.Ruin}u && (shape == ${Shape.Mesh}u || shape == ${Shape.Slab}u)) ||
             (mat == ${Material.Stone}u && shape == ${Shape.Slab}u)) {
    // The casting is a strip from the -X return to the torn edge. Slab
    // is a fan with its sole interior vertex on Z=0. Interpolate inwards
    // from the actual chipped outline, not the enclosing rectangle.
    let cap = abs(v.normal.y) == 1.0;
    var inset = 0.0;
    if (shape == ${Shape.Mesh}u) {
      inset = select(0.0, 0.72 * size.x, v.local.x == -0.5);
      // splitCasting projects its flanks along Z and its ends along X.
      // The UV Jacobian would stretch a single seam at every new facet.
      if (!cap) { out.chartSpan = select(size.zy, size.xy, abs(v.normal.z) == 1.0); }
    } else {
      inset = select(0.0, 0.36 * min(size.x, size.z), v.local.z == 0.0);
    }
    out.flags |= 512u;
    out.edge = vec4f(v.local.y + 0.5, size.y, select(0.0, v.normal.y, cap), inset);
  }

  // Analytic edge roll on machined and cast parts. Carry signed face
  // distances independently of the unit UVs used for glazing and trim.
  if (shape == ${Shape.Box}u && mat != ${Material.Glass}u &&
      mat != ${Material.Facade}u && mat != ${Material.Marking}u && mat != ${Material.Road}u) {
    let t = select(vec3f(v.normal.z, 0.0, -v.normal.x), vec3f(1.0, 0.0, 0.0), abs(v.normal.y) > 0.5);
    let axes = abs(vec2f(dot(t, size), dot(cross(v.normal, t), size)));
    let radius = min(0.035, 0.16 * min(size.x, min(size.y, size.z)));
    let width = max(radius, 1.4 * out.clip.w * g.fwd.w / g.screen.y);
    out.edge = vec4f((v.uv - vec2f(0.5)) * axes, 0.5 * axes) / width;
    out.tangent = vec4f(geoRotate(item.rotation, t), radius / width);
    // Uncoated, oxide-coloured square bar stock runs along local Y.
    // A 54 mm tie spans about half a pixel at the chase camera. Resolve
    // its cross section in raster space only; neither endpoint, world
    // position, depth nor the shadow caster moves. Never widen a fitting
    // carrying a contact chart, an airframe member or a point-like stud.
    if (mat == ${Material.Metal}u && item.emission == 0.0 && size.x == size.z &&
        size.x >= 0.03 && size.x <= 0.095 && size.y > 3.0 * size.x &&
        out.pigment.r > 1.3 * out.pigment.g && out.pigment.g > 1.14 * out.pigment.b) {
      out.flags |= 1024u;
      // One strip per visible side. Interpolate the rolled shank across
      // both faces, not a planar bevel with a hard longitudinal corner.
      // The sawn ends retain their flat normals.
      if (!depth && v.normal.y == 0.0) {
        out.normal = geoRotate(item.rotation, vec3f(v.local.x, 0.0, v.local.z));
        out.tangent.w = 0.0;
      }
      let pixel = 2.0 * out.clip.w * g.fwd.w / g.screen.y;
      if (!bwPlanar && pixel > size.x) {
        let extra = min(pixel - size.x, size.x) * smoothstep(1.3, 3.4, size.y / pixel);
        let offset = geoRotate(item.rotation, vec3f(v.local.x, 0.0, v.local.z) * extra);
        out.clip += vec4f(dot(offset, g.right.xyz) / g.right.w, dot(offset, g.up.xyz), 0.0, 0.0) / g.fwd.w;
      }
    }
  } else if (shape == ${Shape.Mesh}u && mat == ${Material.Glass}u &&
             v.uv.x > 1.5 && v.uv.x < 7.5 && v.uv.y < 1.5) {
    // Sedan lights have no box edge roll. Reuse those channels for the
    // actual curved entry point and incident ray in coach metres. Leave
    // the direction unnormalised until after perspective interpolation.
    // The cabin solver's stations are the unscaled pressing. Transform
    // both ends of the ray; short roofs must not move the far aperture.
    let stock = vec3f(1.732, 0.528, 3.012);
    let local = v.local * stock;
    let inverseTurn = vec4f(-item.rotation.xyz, item.rotation.w);
    out.edge = vec4f(local, 0.0);
    out.tangent = vec4f(local + geoRotate(inverseTurn, item.centre - g.eye.xyz) * (stock / size), 0.0);
  }
  return out;
}

@vertex fn geoVertex(v: GeoVertex) -> GeoVaryings {
  return geoProject(v, false);
}

// Use the identical invariant projection, including the raster-width bar,
// without exporting unused charts, tangents and pigment during priming.
struct GeoCoverage {
  @builtin(position) @invariant clip: vec4f,
  @location(0) world: vec3f,
  @location(1) @interpolate(flat) flags: u32,
  @location(2) uv: vec2f,
}

@vertex fn geoPrime(v: GeoVertex) -> GeoCoverage {
  let p = geoProject(v, true);
  return GeoCoverage(p.clip, p.world, p.flags, p.uv);
}

// No wall opening, water plane or back faces in this pipeline. The only
// boxes that need a depth fragment are on displaced ground. Send them to
// the complete coverage shader in their own draw; leave shade order intact.
@vertex fn geoClosed(v: GeoVertex) -> @builtin(position) @invariant vec4f {
  if (geoPaint(geoRecords[v.id & GEO_INDEX])) { return vec4f(0.0, 0.0, -1.0, 1.0); }
  return geoProject(v, true).clip;
}

@fragment fn geoSeal() {}

// Preserve coverage through the same filtered chart in both camera draws
// and the sun maps. Only planted meshes pay for a depth fragment shader.
fn geoCut(uv: vec2f, dx: vec2f, dy: vec2f) -> vec3f {
  let area = abs(dx.x * dy.y - dx.y * dy.x);
  // At grazing angles keep the narrow dimension of a comb resolvable.
  // The two charts cover 39% and 32% of their tiles. A fixed 0.45 cut
  // grows that to 44% and 38% at mip 4, sealing gaps on layered shoots.
  let footprint = max(area, 0.08 * max(dot(dx, dx), dot(dy, dy)));
  var lod = clamp(8.8 + 0.5 * log2(max(footprint, 1e-8)), 0.0, 4.5);
  if (uv.y >= 0.5) {
    // Mip 3 seals adjacent pinnae but erases the narrow basal rib.
    // Resolve the comb one level earlier at street distances; converge
    // again for far crowns except right at the petiole.
    let root = smoothstep(0.045, 0.18, uv.x);
    lod = min(1.5 + 3.0 * root, lod - 0.44 * min(lod, 4.5 - lod));
  }
  let spray = textureSampleLevel(maps, tileSampler, uv, 9, lod).rgb;
  let feather = 0.528 - 0.044 * smoothstep(3.0, 4.5, lod);
  let cut = mix(0.49, select(0.55, feather, uv.y >= 0.5), saturate(lod));
  if (spray.r < cut) { discard; }
  return spray;
}

@fragment fn geoSunCut(v: GeoCoverage, @builtin(front_facing) front: bool) {
  let dx = dpdx(v.uv);
  let dy = dpdy(v.uv);
  if ((v.flags & GEO_SPRAY) != 0u) { _ = geoCut(v.uv, dx, dy); }
  else if (!front) { discard; }
}

// Only resolve a tyre polish on a transverse film at a measured stop.
// Interpolate the same SW-NE pressure and signed carriageway metres as
// landVertex. Don't extrapolate wheels into the crossing or across a kerb.
fn geoStopWear(xz: vec2f, pixel: f32) -> f32 {
  let uv = (xz - g.terrain.xy) / g.terrain.z;
  let nw = vec2i(floor(uv));
  if (any(nw < vec2i(0)) || any(nw + 1 >= vec2i(textureDimensions(geoLand)))) { return 0.0; }
  let f = fract(uv);
  let far = f.x + f.y > 1.0;
  let p = select(nw, nw + 1, far);
  let ne = nw + vec2i(1, 0);
  let sw = nw + vec2i(0, 1);
  let code = vec3u(textureLoad(geoLand, p, 4, 0).r, textureLoad(geoLand, ne, 4, 0).r,
                   textureLoad(geoLand, sw, 4, 0).r);
  let side = select(f, 1.0 - f.yx, far);
  let weight = vec3f(1.0 - side.x - side.y, side);
  let brake = dot(weight, vec3f(select(vec3u(0), code, code < vec3u(32)))) / 31.0;
  if (brake < 0.02) { return 0.0; }
  let lane = vec3u(textureLoad(geoLand, p, 3, 0).r, textureLoad(geoLand, ne, 3, 0).r,
                   textureLoad(geoLand, sw, 3, 0).r);
  let kind = lane >> vec3u(6);
  if (kind.x == 0u || any(kind != kind.xxx)) { return 0.0; }
  let offset = dot(weight, vec3f(lane & vec3u(63)) - 32.0) * (0.5 * g.terrain.z);
  let divided = kind.x == 3u;
  let inner = abs(abs(offset) - select(1.8, 3.3, divided));
  let outer = abs(abs(offset) - select(5.4, 7.5, divided));
  let tread = select(inner, min(inner, outer), kind.x > 1u) - select(0.79, 0.92, divided);
  return brake * (1.0 - smoothstep(0.08, 0.24 + pixel, abs(tread)));
}

// Keep every cut in both draws: another face at the same depth can pass
// the equality test even where its own coating has been torn away.
fn geoCoverage(v: GeoCoverage, paint: bool, front: bool) -> vec3f {
  let dx = dpdx(v.uv);
  let dy = dpdy(v.uv);
  let climb = vec2f(dpdx(v.world.y), dpdy(v.world.y));
  if (!front && (v.flags & GEO_SPRAY) == 0u) { discard; }
  if (bwPlanar) {
    if (v.world.y < g.tide.x) { discard; }
  } else if ((v.flags & (16u | 256u)) == 0u && v.world.y > 0.4 && foregroundCut(v.world, v.clip.xy)) {
    // Airframes keep normal depth occlusion but never inherit a wall's cut.
    discard;
  }
  // A long painted strip may span a freshly opened hole even when both
  // ends are still on the pavement. Never leave it hanging over the void.
  let film = (v.flags & GEO_PAINT) != 0u;
  if ((v.flags & 16u) != 0u) {
    let gap = v.world.y - groundAt(v.world.xz);
    if (gap > 0.24) { discard; }
    if (film && gap > 0.063) {
      // A transverse bar across a grade break has two straight chords.
      // Allow the measured drop along the chart, never the clearance of
      // a whole kerb. A horizontal sheet gets no allowance over a hole.
      let area = max(1e-14, abs(dx.x * dy.y - dx.y * dy.x));
      let rise = max(abs(climb.x * dy.y - climb.y * dx.y), abs(climb.y * dx.x - climb.x * dy.x));
      if (gap > 0.063 + min(0.043, 0.25 * rise / area)) { discard; }
    }
  }
  if ((v.flags & 32u) != 0u) {
    let coat = geoCoating(v.world.xz, paint);
    if (coat < 0.0) { discard; }
    // Leave depth open to the actual running course in both views.
    if (film) {
      let line = (v.flags & GEO_LINE) != 0u;
      if (bwPaintGap(v.world, line)) { discard; }
      // A passing wheel planes the high stones first. The grit follows
      // exactly the road's 2.5 m chart through a bare spot in the film.
      // Only feather the sides: neighbouring lengths share an uncut end.
      let ray = v.world - g.eye.xyz;
      let depth = dot(ray, g.fwd.xyz);
      let pixel = max(0.001, depth * (2.0 * g.fwd.w / g.screen.y) *
                      sqrt(max(0.0, depth) / max(0.08, abs(ray.y))));
      if (pixel < 0.045) {
        let stone = textureSampleLevel(maps, tileSampler, v.world.xz / 2.5, 12, log2(204.8 * pixel)).b - 0.502;
        let contact = 1.0 - smoothstep(0.009, 0.045, pixel);
        let edge = abs(v.uv.y - 0.5);
        let feather = smoothstep(select(0.44, 0.36, line), 0.5, edge);
        var stress = 0.51 * feather + 1.5 * bwPavement.y - 1.9 * bwPavement.z + 3.9 * stone;
        if (!line) {
          let tread = geoStopWear(v.world.xz, pixel);
          stress += 0.48 * tread;
          bwPavement.y += 0.26 * contact * tread;
        }
        let loss = contact * smoothstep(0.28, 0.94, stress);
        if (loss >= 0.98) { discard; }
        bwPavement.x *= 1.0 - loss;
        bwPavement.z += stone * contact * 0.86;
      }
    }
    return vec3f(coat);
  }
  if (!geoBox && (v.flags & GEO_SPRAY) != 0u) { return geoCut(v.uv, dx, dy); }
  return vec3f(1.0);
}

@fragment fn geoDepth(v: GeoCoverage, @builtin(front_facing) front: bool) {
  // The scorch dose affects pigment only, not coverage.
  _ = geoCoverage(v, false, front);
}

// Botany alpha: CC0 Poly Haven Japanese Camphor Bark (Charlotte Baglioni)
// and Palm Tree Bark (Dimitrios Savva, Rico Cilliers), diffuse + relief.
// Wrapped borders keep the two scans separate through the first four mips.
fn geoBark(v: GeoVaryings, normal: vec3f) -> BwReceiver {
  let tile = vec2f((8.0 + 240.0 * fract(v.uv.x)) / 512.0 + v.edge.y, v.uv.y);
  let pixel = max(bwFace.pixel.x * 240.0, bwFace.pixel.y * 512.0);
  let lod = clamp(log2(pixel), 0.0, 3.0);
  let detail = 1.0 - smoothstep(5.0, 25.0, pixel);
  var n = normal;
  var grain = 0.0;
  var relief = vec2f(0);
  if (detail > 0.0) {
    let step = exp2(lod) / 512.0;
    let h = textureSampleLevel(maps, tileSampler, tile, 9, lod).a;
    let u = textureSampleLevel(maps, tileSampler, tile + vec2f(step, 0), 9, lod).a;
    let w = textureSampleLevel(maps, tileSampler, tile + vec2f(0, step), 9, lod).a;
    relief = (h - vec2f(u, w)) * (1.54 * detail);
    grain = (h - 0.555) * detail;
  }
  if (v.edge.y > 0.0) {
    // Ten shed-leaf scars per repeat of the palm scan. The axial
    // footprint, not the grazing circumference, resolves the dry lip
    // and recessed band. Warp the seams with the measured relief.
    let rings = 1.0 - smoothstep(0.013, 0.048, bwFace.pixel.y);
    let phase = 10.0 * v.uv.y + 0.32 * grain + 0.067 * sin(6.283185 * (v.uv.x + v.uv.y));
    let scar = fract(phase - 0.1) - 0.5;
    let groove = 1.0 - smoothstep(0.028, 0.18, abs(scar));
    let lip = 1.0 - smoothstep(0.0, 0.19, abs(scar - 0.17));
    relief.y += (lip - groove) * 0.32 * rings;
    grain = max(-0.49, grain * 1.21 + (0.105 * lip - 0.19 * groove) * rings);
    grain -= 0.18 * v.edge.z * smoothstep(0.39, 0.94, v.edge.x);
  }
  n = bwBend(n, relief);
  let wet = g.climate.z * bwRainAccess();
  let root = smoothstep(-0.07, 0.59, v.world.y);
  let color = v.pigment.rgb * (0.99 + 1.43 * grain) * (0.62 + 0.38 * root) * (1.0 - 0.24 * wet);
  return bwRecord(v.world, n, color, 0.86 - 0.18 * wet - 0.16 * grain, 0.0, vec3f(0), false, vec2f(0));
}

fn geoFoliage(v: GeoVaryings, normal: vec3f, spray: vec3f) -> BwReceiver {
  let eye = normalize(g.eye.xyz - v.world);
  // The oriented chart follows the live bend. Face the whole sheet first,
  // so a vein cannot flip the entire normal across a glancing blade.
  let plane = cross(bwFace.u, bwFace.v);
  let side = select(-plane, plane, dot(plane, eye) >= 0.0);
  // At a tightly folded rachis the smooth normal can be tangent to
  // either wing. Project onto the live side instead of flipping across it.
  let face = normalize(normal * dot(normal, side) + 0.56 * side);
  let slope = vec2f(1.68 * (spray.b - 0.5), 0.86 * (spray.g - 0.52));
  let bent = bwBend(face, slope);
  let n = normalize(bent + eye * max(0.0, 0.09 - dot(bent, eye)));
  bwSurvey(v.world, face, geoLand, true);
  let leaf = smoothstep(0.1, 0.29, spray.g);
  let flush = spray.g * spray.g;
  // Bleaching follows individual ageing fronds, never world height.
  let stock = mix(v.pigment.rgb, vec3f(0.194, 0.102, 0.029), v.edge.y);
  let green = stock * (vec3f(0.39, 0.51, 0.60) + vec3f(2.35, 2.08, 1.46) * flush);
  let exposure = 0.62 + 0.38 * v.edge.x;
  let color = mix(vec3f(0.103, 0.064, 0.033), green, leaf) * exposure;
  // Diffuse sky filters through one lamina; the direct beam also has to
  // clear the sunward side of the same moving, perforated shadow caster.
  let opening = mix(1.0, bwShelter.opening, bwShelter.weight);
  var sky = g.zenith.rgb * 0.33 + g.horizon.rgb * vec3f(0.135, 0.148, 0.226);
  if (g.climate.z > 0.0) { sky += g.horizon.rgb * 0.22; }
  let incidence = -dot(n, g.sun.xyz);
  // The thinner, exposed margins admit more diffuse light than the ribs
  // and overlapping older leaves at the socket.
  let lamina = 0.14 + 0.17 * flush * v.edge.x;
  var back = sky * (opening * lamina * (1.0 - n.y));
  if (incidence > 0.0 && g.sun.w > 0.0) {
    back += g.sunlight.rgb * (g.sun.w * incidence * shadowAt(v.world, -n) * 0.145);
  }
  let through = color * vec3f(0.78, 1.0, 0.51) * back * (leaf * exposure);
  let wax = 0.8 - 0.15 * leaf - 0.078 * g.climate.z * bwRainAccess();
  return bwRecord(v.world, n, color, wax, 0.0, through, false, vec2f(0));
}

// The planting pipeline receives only SprayMesh: perforated wings and
// their single-wound leader. Specialize at pipeline creation, not on every
// leaf quad. This keeps the cab, glazing and masonry shaders out of its
// register budget, and the wind chart out of the opaque material path.
override geoPlanting: bool = false;

@fragment fn geoFragment(v: GeoVaryings, @builtin(front_facing) front: bool) -> BwReceiver {
  bwFaceGradients(v.world, v.uv);
  var pigment = v.pigment.rgb;
  let paint = pigment.r > 0.48 && pigment.g > 0.22;
  let coat = geoCoverage(GeoCoverage(v.clip, v.world, v.flags, v.uv), paint, front);
  var n = v.normal * inverseSqrt(max(dot(v.normal, v.normal), 1e-20));
  if (geoPlanting) {
    if ((v.flags & GEO_SPRAY) != 0u) { return geoFoliage(v, n, coat); }
    bwSurvey(v.world, n, geoLand, true);
    return bwRecord(v.world, n, vec3f(0.087, 0.058, 0.027), 0.83, 0.0, vec3f(0), false, vec2f(0));
  }
  // Use the actual supporting plane, not the rolled edge or finish slope.
  bwSurvey(v.world, n, geoLand, true);
  if (!geoBox && (v.flags & GEO_BARK) != 0u) { return geoBark(v, n); }
  pigment *= coat;
  if (v.tangent.w > 0.0) {
    let band = clamp(vec2f(1.0) + abs(v.edge.xy) - v.edge.zw, vec2f(0.0), vec2f(1.0));
    let bend = sign(v.edge.xy) * band * band * v.tangent.w;
    n = normalize(n + v.tangent.xyz * bend.x + cross(n, v.tangent.xyz) * bend.y);
  }
  if (!geoBox && (v.flags & 192u) != 0u) {
    // Follow the local section, not world elevation. The freshly exposed
    // crushed-stone seam is pale, interrupted by pockets of the darker bed.
    // Aggregate stays with a rolling cap. At distance integrate exposed
    // chips into the binder rather than flashing single coloured pixels.
    let pixel = bwContactPixel(bwFace.span);
    let detail = 1.0 - smoothstep(0.066, 0.24, pixel);
    let grain = mix(0.5, bwHash2(floor(v.edge.yz * 4.3)), detail);
    let section = v.edge.x + 0.18 * (grain - 0.5);
    let blur = min(0.5, 0.36 * pixel / v.edge.w);
    if ((v.flags & 64u) != 0u) {
      let gravel = pigment.rrr * vec3f(1.14, 0.99, 0.78) * (0.64 + 0.69 * grain);
      pigment = mix(pigment * 0.49, gravel, smoothstep(0.24 - blur, 0.51 + blur, section));
      pigment *= 1.0 - 0.76 * smoothstep(0.84 - blur, 1.02 + blur, section);
    } else {
      // The broken flank of the asphalt cap exposes stone in a black
      // binder. Keep its intact upper plane and any stripe independent.
      let chip = mix(0.315, smoothstep(0.51, 0.86, grain), detail) *
                 smoothstep(0.08 - blur, 0.55 + blur, section);
      pigment = pigment * 0.39 + vec3f(0.22, 0.19, 0.15) * chip;
    }
  } else if (!geoBox && (v.flags & 512u) != 0u && v.edge.y == 0.0) {
    // Only the profiled spits and bank returns have no section thickness.
    // Ruin and stone castings carry their own section, even in flight.
    let p = v.world;
    let pixel = max(0.001, bwContactPixel(bwFace.span));
    let turn = mat2x2f(1.0, -1.0, 1.0, 1.0) * (1.0 / 109.0);
    let stock = textureSampleLevel(maps, tileSampler, turn * (p.xz + p.y * vec2f(0.39, -0.67)),
                                   2, log2(6.64 * pixel)).g;
    let broad = clamp(4.0 * (stock - 0.333), -0.6, 0.6);
    let bare = smoothstep(0.014, 0.23, 1.0 - n.y);
    let tint = bwBedTint(p.y, broad, 0.0, pixel * length(n.xz));
    pigment *= (1.0 + 0.48 * broad) * mix(vec3f(1.0), tint * tint, bare);
  }
  if (v.chartSpan.x > 0.0) { bwFace.span = v.chartSpan; }
  if (!geoBox && (v.flags & 512u) != 0u) { bwSection = v.edge; }
  bwOxideBar = (v.flags & 1024u) != 0u;
  bwCabinPoint = v.edge.xyz;
  bwCabinRay = v.tangent.xyz;
  // Preserve the signed finish tag even at zero volts: a dark lens must
  // not become an occupied window, or lose its glass coating.
  let voltage = f32(v.flags >> 24u) / 255.0;
  return surface(v.world, n, v.uv, pigment, v.flags & 15u, v.pigment.w, voltage, geoLand, geoBox);
}

@group(1) @binding(1) var geoChart: texture_2d<f32>;
@group(1) @binding(2) var geoOptics: texture_2d<u32>;
@group(1) @binding(3) var geoPigment: texture_2d<f32>;
@vertex fn geoScreen(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
var<private> geoDepthMetres: f32;
fn geoIlluminate(xy: vec4f) -> BwScene {
  let pixel = vec2i(xy.xy);
  let pigment = textureLoad(geoPigment, pixel, 0);
  if (pigment.w >= 0.0) { discard; }
  let chart = textureLoad(geoChart, pixel, 0);
  let optics = textureLoad(geoOptics, pixel, 0);
  let z = abs(chart.x) + chart.y / 512.0;
  geoDepthMetres = z;
  let uv = xy.xy / g.screen.xy + g.sampleGrid.xy / vec2f(textureDimensions(geoChart)) - 0.5;
  let extent = uv * vec2f(g.right.w, -1.0) * (2.0 * g.fwd.w);
  let line = g.fwd.xyz + extent.x * g.right.xyz + extent.y * g.up.xyz;
  let v = normalize(-line);
  let p = g.eye.xyz + line * z;
  let bits = pack2x16float(chart.zw);
  let code = vec2u(bits, bits >> 16u) & vec2u(32767);
  let n = bwNormal(0.5 + (vec2f(code) - 1024.0) * sign(chart.zw) * (0.5 / BW_OCT_STEPS));
  let stock = bwNormal(vec2f(vec2u(optics.x, optics.x >> 11u) & vec2u(2047u)) * (1.0 / BW_PLANE_STEPS));
  let mask = unpack4x8unorm(optics.w);
  bwShelter.opening = mask.x;
  bwShelter.cover = mask.y;
  // The expensive sky taps are already cached. Reconstruct the donor
  // floor and its directional light from the unperturbed support plane.
  bwSurvey(p, stock, geoLand, false);
  bwCoatImage = bwEnergy(optics.z);
  let metallic = f32(optics.x >> 22u) * (1.0 / 1023.0);
  var result = bwLightSurface(p, n, v, pigment.rgb, -pigment.w, metallic,
    bwEnergy(optics.y), chart.x < 0.0, false);
  if ((optics.w >> 16u) != 0u) {
    let depth = 0.24 * mask.z / max(0.001, 1.0 - mask.z);
    let transmission = exp(-depth * vec3f(3.7, 2.0, 1.45));
    let vault = 0.67 * g.horizon.rgb + 0.33 * g.zenith.rgb;
    let dry = result.light.rgb;
    let wet = mix(vault * vec3f(0.028, 0.056, 0.076), dry, transmission);
    let pixel = z * (2.0 * g.fwd.w / g.screen.y);
    result.light = vec4f(mix(wet + vault * (mask.w * 0.5), dry, smoothstep(0.22, 0.42, pixel)), result.light.a);
  }
  return result;
}

struct GeoLit {
  @location(0) light: vec4f,
  @location(1) normal: vec4f,
  @location(2) pigment: vec4f,
}
@fragment fn geoReceive(@builtin(position) xy: vec4f) -> GeoLit {
  let s = geoIlluminate(xy);
  return GeoLit(s.light, s.normal, s.pigment);
}
@fragment fn geoReflect(@builtin(position) xy: vec4f) -> @location(0) vec4f {
  let lit = geoIlluminate(xy);
  return vec4f(lit.light.rgb, geoDepthMetres);
}

// Free, fractured sheets alone. Blend over the real room, mullions and
// occupants once those receivers have been lit. Leave their depth, motion,
// finish and irradiance weights (including the mirror's range) intact.
@group(2) @binding(1) var geoBehind: texture_depth_2d;
struct GeoSheet {
  @builtin(position) clip: vec4f,
  @location(0) world: vec3f,
  @location(1) @interpolate(flat) normal: vec3f,
  @location(2) cut: vec2f,
  @location(3) @interpolate(flat) coating: vec3f,
}
@vertex fn geoSheet(v: GeoVertex) -> GeoSheet {
  let item = geoRecords[v.id & GEO_INDEX];
  let p = item.centre + geoRotate(item.rotation, v.local * item.dimensions);
  let n = geoRotate(item.rotation, normalize(v.normal / item.dimensions));
  return GeoSheet(g.vp * vec4f(p, 1), p, n, v.uv, rgb(item.tag & 0xffffffu));
}
@fragment fn geoTransmission(s: GeoSheet) -> @location(0) vec4f {
  let bary = vec3f(s.cut, 1.0 - s.cut.x - s.cut.y);
  let pixels = bary / max(fwidth(bary), vec3f(0.000001));
  if (s.clip.z >= textureLoad(geoBehind, vec2i(s.clip.xy), 0)) { discard; }
  let p = s.world;
  if (bwPlanar) {
    if (p.y < g.tide.x) { discard; }
  } else if (p.y > 0.4 && foregroundCut(p, s.clip.xy)) { discard; }

  // The section is real geometry. On the cap a chipped lip scatters
  // along each radial split. Integrate a 2 mm band when subpixel rather
  // than letting scores turn a distant pane into a white opaque star.
  let width = 0.002 * s.clip.w * g.screen.y / (2.0 * g.fwd.w);
  let nearest = min(pixels.x, min(pixels.y, pixels.z));
  let seam = saturate(width) * (1.0 - smoothstep(max(0.0, width - 0.5), width + 0.5, nearest));
  let cut = select(seam, 1.0, s.cut.x < -0.5);
  let n = s.normal;
  let v = normalize(g.eye.xyz - p);
  let nv = clamp(dot(n, v), 0.001, 1.0);
  // Incoherent front and rear interfaces of float glass (n ~ 1.52).
  // Count the return through the first surface, not two opaque coats.
  let f = 0.043 + 0.957 * bwPow5(1.0 - nv);
  let reflectance = 2.0 * f / (1.0 + f);
  let tint = mix(vec3f(0.79), vec3f(1.0), saturate(3.0 * s.coating));
  let loss = (0.058 + 0.056 * (1.0 - tint.g)) * inverseSqrt(0.567 + 0.433 * nv * nv);
  let opacity = 1.0 - (1.0 - reflectance) * (1.0 - loss) * (1.0 - 0.71 * cut);
  let rough = mix(0.085, 0.26, cut);
  let ray = reflect(-v, n);
  bwShelter.weight = bwProbeReach(p);
  let environment = bwWindowImage(p, n, v, 1.0, 0.0);
  let local = bwLightResponse(p, n, ray, rough, g.climate.y, vec2f(cut, reflectance), bwLightMask(p, rough));
  let transmission = bwSunTransmission(p);
  let nl = saturate(dot(n, g.sun.xyz));
  var specular = vec3f(0);
  if (nl > 0.0 && g.sun.w > 0.0) {
    let nh = saturate(dot(n, normalize(g.sun.xyz + v)));
    let sun = g.sunlight.rgb * (g.sun.w * transmission * bwGeometryVisibility(p, n));
    specular = sun * bwSolarLobe(nh, nl, nv, rough * rough);
  }
  let image = (environment * tint + specular + local.image) * reflectance;
  let scatter = (0.5 * bwDiffuseVault(transmission) + local.scatter) *
                vec3f(0.49, 0.79, 0.73) * (cut * (1.0 - reflectance));
  let air = bwAirColumn(p, transmission, true);
  return vec4f((image + scatter) * air.transmission + air.inscatter * opacity, opacity);
}
`

interface RasterPair {
  closed?: GPURenderPipeline
  box: GPURenderPipeline
  solid: GPURenderPipeline
  cutout: GPURenderPipeline
}

interface CityPipelines {
  prime: RasterPair
  shade: RasterPair
  glass: GPURenderPipeline
}

export class Geometry {
  private constructor(
    private readonly visibility: Visibility,
    private readonly main: CityPipelines,
    private readonly shadow: RasterPair,
    private readonly mirror: CityPipelines,
    readonly cacheLayout: GPUBindGroupLayout,
    readonly relight: GPURenderPipeline,
    readonly reflect: GPURenderPipeline,
  ) {}

  static async create(stage: Stage): Promise<Geometry> {
    const device = stage.device
    const records = device.createBindGroupLayout({
      label: 'City instance records',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.COMPUTE,
          buffer: { type: 'read-only-storage' },
        },
      ],
    })
    // Group-compatible with Landscape's existing channels; never upload a
    // second damage map. Ground coatings are excluded from the caster list.
    const terrain = device.createBindGroupLayout({
      label: 'City terrain channels',
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'uint', viewDimension: '2d-array' },
        },
      ],
    })
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [stage.layout, records, terrain],
    })
    const shadowLayout = device.createPipelineLayout({ bindGroupLayouts: [stage.layout, records] })
    const cacheLayout = device.createBindGroupLayout({
      entries: [1, 2, 3].map((binding): GPUBindGroupLayoutEntry => ({
        binding, visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: binding === 2 ? 'uint' : 'unfilterable-float' },
      })),
    })
    const later = device.createPipelineLayout({ bindGroupLayouts: [stage.layout, cacheLayout, terrain] })
    const sheet = device.createPipelineLayout({
      bindGroupLayouts: [stage.layout, records, device.createBindGroupLayout({
        entries: [{ binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } }],
      })],
    })
    const module = device.createShaderModule({
      label: 'City geometry',
      code: globals + lighting + instanceRecords + geometry,
    })
    const ids: GPUVertexBufferLayout = {
      arrayStride: 4,
      stepMode: 'instance',
      attributes: [{ shaderLocation: 3, format: 'uint32', offset: 0 }],
    }
    const position: GPUVertexAttribute = { shaderLocation: 0, format: 'float32x3', offset: 0 }
    const vertices: GPUVertexBufferLayout = {
      arrayStride: 32,
      attributes: [
        position,
        { shaderLocation: 1, format: 'float32x3', offset: 12 },
        { shaderLocation: 2, format: 'float32x2', offset: 24 },
      ],
    }
    const primitive: GPUPrimitiveState = {
      topology: 'triangle-list',
      frontFace: 'ccw',
      cullMode: 'back',
    }
    const depth: GPUDepthStencilState = {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'less',
    }
    const boxed = (desc: GPURenderPipelineDescriptor, shade = false) => device.createRenderPipelineAsync({
      ...desc,
      label: `${desc.label} box`,
      vertex: { ...desc.vertex, constants: { ...desc.vertex.constants, geoBox: 1 } },
      fragment: shade ? { ...desc.fragment!, constants: { ...desc.fragment!.constants, geoBox: 1 } } : desc.fragment,
    })
    const pair = async (desc: GPURenderPipelineDescriptor, shade = false): Promise<RasterPair> => {
      const [box, solid, cutout] = await Promise.all([
        boxed(desc, shade),
        device.createRenderPipelineAsync(desc),
        device.createRenderPipelineAsync({
          ...desc,
          label: `${desc.label} planting`,
          primitive: { ...desc.primitive, cullMode: 'none' },
          fragment: shade
            ? { ...desc.fragment!, constants: { ...desc.fragment!.constants, geoPlanting: 1 } }
            : desc.fragment,
        }),
      ])
      return { box, solid, cutout }
    }
    // Prime and record must produce bit-identical depth, including the mirror.
    const city = async (
      label: string,
      planar: boolean,
      raster: GPUPrimitiveState,
      targets: GPUColorTargetState[],
    ): Promise<CityPipelines> => {
      // Keep the cutaway and subpixel-width tests identical in both
      // stages of prime and resolve, including the double-sided draws.
      const constants = { bwPlanar: Number(planar) }
      const vertex = { module, entryPoint: 'geoVertex', buffers: [vertices, ids], constants }
      const [prime, shade, closed, glass] = await Promise.all([
        pair({
          label: `${label} depth`,
          layout,
          primitive: raster,
          vertex: { ...vertex, entryPoint: 'geoPrime' },
          depthStencil: depth,
          fragment: {
            module,
            entryPoint: 'geoDepth',
            constants,
            targets: targets.map(({ format }) => ({ format, writeMask: 0 })),
          },
        }),
        pair({
          label,
          layout,
          primitive: raster,
          vertex,
          depthStencil: { ...depth, depthWriteEnabled: false, depthCompare: 'equal' },
          fragment: {
            module, entryPoint: 'geoFragment', constants,
            targets: [{ format: 'rgba16float' }, { format: 'rgba32uint' }, { format: 'rgba16float' }],
          },
        }, true),
        planar ? undefined : boxed({
          label: 'City unobstructed depth',
          layout,
          primitive: raster,
          vertex: { ...vertex, entryPoint: 'geoClosed' },
          depthStencil: depth,
          fragment: {
            module,
            entryPoint: 'geoSeal',
            targets: targets.map(({ format }) => ({ format, writeMask: 0 })),
          },
        }),
        device.createRenderPipelineAsync({
          label: `${label} released glass`,
          layout: sheet,
          primitive: raster,
          vertex: { module, entryPoint: 'geoSheet', buffers: [vertices, ids] },
          fragment: {
            module, entryPoint: 'geoTransmission', constants,
            targets: targets.slice(0, 3).map(({ format }, i): GPUColorTargetState =>
              i ? { format, writeMask: 0 } : {
                format, writeMask: GPUColorWrite.RED | GPUColorWrite.GREEN | GPUColorWrite.BLUE,
                blend: {
                  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
                  alpha: { srcFactor: 'zero', dstFactor: 'one' },
                },
              }),
          },
        }),
      ])
      if (closed) prime.closed = closed
      return { prime, shade, glass }
    }
    const caster = (cutout: boolean): GPURenderPipelineDescriptor =>
      ({
        label: cutout ? 'Planting sun depth' : 'City sun depth',
        layout: shadowLayout,
        primitive: cutout ? { ...primitive, cullMode: 'none' } : primitive,
        depthStencil: { ...depth, depthBias: 2, depthBiasSlopeScale: 1.35 },
        vertex: { module, entryPoint: cutout ? 'geoPrime' : 'geoShadow', buffers: [vertices, ids] },
        fragment: cutout ? { module, entryPoint: 'geoSunCut', targets: [] } : undefined,
      })
    const [visibility, main, box, solid, cutout, mirror, relight, reflect] = await Promise.all([
      Visibility.create(stage, records),
      city('City materials', false, primitive, sceneTargets),
      boxed(caster(false)),
      device.createRenderPipelineAsync(caster(false)),
      device.createRenderPipelineAsync(caster(true)),
      city('City planar reflection', true, { ...primitive, frontFace: 'cw' }, [
        { format: 'rgba16float' },
      ]),
      device.createRenderPipelineAsync({
        label: 'Covered samples', layout: later,
        vertex: { module, entryPoint: 'geoScreen' },
        fragment: { module, entryPoint: 'geoReceive', targets: sceneTargets.slice(0, 3), constants: { bwPlanar: 0 } },
      }),
      device.createRenderPipelineAsync({
        label: 'Reflected samples', layout: later,
        vertex: { module, entryPoint: 'geoScreen' },
        fragment: { module, entryPoint: 'geoReflect', targets: [{ format: 'rgba16float' }], constants: { bwPlanar: 1 } },
      }),
    ])
    return new Geometry(visibility, main, { box, solid, cutout }, mirror, cacheLayout, relight, reflect)
  }

  prepare(frame: DrawFrame, encoder: GPUCommandEncoder): void {
    this.visibility.prepare(frame, encoder)
  }

  depth(pass: GPURenderPassEncoder, view: number, landState: GPUBindGroup): void {
    if (view === 0 || view === 4) {
      pass.setBindGroup(2, landState)
      this.visibility.draw(pass, view, true, (view === 0 ? this.main : this.mirror).prime)
    } else {
      this.visibility.draw(pass, view, false, this.shadow)
    }
  }

  resolve(pass: GPURenderPassEncoder, view: number, landState: GPUBindGroup): void {
    pass.setBindGroup(2, landState)
    this.visibility.draw(pass, view, false, (view === 0 ? this.main : this.mirror).shade)
  }

  transmit(pass: GPURenderPassEncoder, view: number, depth: GPUTextureView): void {
    this.visibility.drawGlass(pass, view, (view === 0 ? this.main : this.mirror).glass, depth)
  }

  destroy(): void {
    this.visibility.destroy()
  }
}
