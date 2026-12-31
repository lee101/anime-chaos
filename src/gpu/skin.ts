import { Bone, RIG_VERTEX_STRIDE } from '../core/rig'
import type { Rig } from '../core/rig'
import type { SkinPose } from '../core/scene'
import { SCUTE_LIMIT, SCUTE_WORDS } from '../sim/scute-wear'
import { globals, sceneTargets } from './frame'
import type { Stage } from './frame'
import { lighting } from './lighting'
import { SCUTE_SIDE, scuteVolume } from './scute-volume'
import { texture2D } from './textures'
import { weightGradients } from './weight-gradient'

const vertexLayout: GPUVertexBufferLayout = {
  arrayStride: RIG_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'float32x3' },
    { shaderLocation: 2, offset: 24, format: 'float32x2' },
    { shaderLocation: 3, offset: 32, format: 'float32x4' },
    { shaderLocation: 4, offset: 48, format: 'uint8x4' },
    { shaderLocation: 5, offset: 52, format: 'unorm8x4' },
    { shaderLocation: 6, offset: 56, format: 'float32x2' },
  ],
}

const pressureOffset = 4 + SCUTE_LIMIT * SCUTE_WORDS
const pressureBit = 0x40000000

const gradientLayout: GPUVertexBufferLayout = {
  arrayStride: 16,
  attributes: [
    { shaderLocation: 7, offset: 0, format: 'snorm16x2' },
    { shaderLocation: 8, offset: 4, format: 'snorm16x2' },
    { shaderLocation: 9, offset: 8, format: 'snorm16x2' },
    { shaderLocation: 10, offset: 12, format: 'snorm16x2' },
  ],
}

function skinShader(rig: Rig): string {
  const shoulder = 3 * Bone.RightUpperArm
  const elbow = 3 * Bone.RightForearm
  const leftShoulder = 3 * Bone.LeftUpperArm
  const leftElbow = 3 * Bone.LeftForearm
  const wrist = 3 * Bone.RightClaw
  const leftWrist = 3 * Bone.LeftClaw
  const hinge = 3 * Bone.Jaw
  const p = rig.pivots
  const vesper = rig.id === 'vesper'
  const caldera = rig.id === 'caldera'
  return (
    globals +
    lighting +
    /* wgsl */ `
// Each pipeline belongs to one rig. Specialize the mask response at compile
// time: silver chevrons, open flues and shell resonators use different bakes.
const vesper = ${vesper};
const caldera = ${caldera};

struct ScuteSplit {
  site: vec4f,
  bank: vec4f,
  history: vec4f,
}
struct SkinUniform {
  bones: array<mat4x4f, ${rig.boneCount}>,
  charge: f32,
  power: f32,
  tint: u32,
  hide: u32,
  scars: array<ScuteSplit, ${SCUTE_LIMIT}>,
  seat: vec4f,
  press: vec4f,
}
@group(1) @binding(0) var<uniform> pose: SkinUniform;
@group(1) @binding(1) var skinColor: texture_2d<f32>;
@group(1) @binding(2) var skinNormal: texture_2d<f32>;
@group(1) @binding(3) var skinORM: texture_2d<f32>;
@group(1) @binding(4) var<uniform> priorPose: SkinUniform;
@group(1) @binding(5) var rindMap: texture_3d<f32>;
@group(1) @binding(6) var rindSampler: sampler;
override trackSkin: bool = false;

struct SkinVertex {
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) uv: vec2f,
  @location(3) tangent: vec4f,
  @location(4) joints: vec4u,
  @location(5) weights: vec4f,
  @location(6) dorsal: vec2f,
  @location(7) dw1: vec2f,
  @location(8) dw2: vec2f,
  @location(9) dw3: vec2f,
  @location(10) turn: vec2f,
}
struct SkinSurface {
  @builtin(position) @invariant clip: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) uv: vec2f,
  @location(3) tangent: vec4f,
  @location(4) dorsal: vec4f, // negative X: palm coverage, Y: local compression
  @location(5) anatomy: vec4f,
  @location(6) humerus: vec4f, // limb frame or basalt strain/glove/barrel; W = gathered hide
  @location(7) courses: vec4f, // on the hand XY carry opposed weights and shear
  @location(8) bindPoint: vec3f,
  @location(9) lattice: vec4f,
  @location(10) grainAxis: vec4f, // W above one is the digit share
  @location(11) displacement: vec3f,
  @location(12) turn: vec3f, // bind convexity, concavity, signed live stretch
}

// BWT1 weights sum to 255 before UNORM conversion. Matrices already include
// the inverse bind and the world transform, even in the three light views.
fn skinTransform(j: vec4u, w: vec4f) -> mat4x4f {
  return pose.bones[j.x] * w.x + pose.bones[j.y] * w.y +
         pose.bones[j.z] * w.z + pose.bones[j.w] * w.w;
}

// The jaw rotates about bind X under Head. Use its actual separation,
// including a bite or recoil without any charge, not the animation clock.
fn gapeSin() -> f32 {
  return saturate(dot(pose.bones[${Bone.Head}][1].xyz, pose.bones[${Bone.Jaw}][2].xyz));
}

const toothHeight = ${vesper ? 0.56 : caldera ? 1.2 : 0.65};
const lipSlope = ${vesper ? 0.36 : caldera ? 0.2 : 0.5};
const jawHinge = vec3f(${p[hinge]}, ${p[hinge + 1]}, ${p[hinge + 2]});

// Continuous station along the six tooth centres from maw.py. The front
// of the arc turns inwards: spacing in Z alone is not uniform. The fits
// stay within 0.062 of a socket, including Caldera's two outermost pairs.
fn dentalCourse(forward: f32) -> f32 {
  let fit = select(select(vec3f(-3.793,1.0743,-0.01379), vec3f(-2.321,0.3565,0.07114), caldera),
                   vec3f(-2.718,0.7005,0.06329), vesper);
  return fit.x + forward * (fit.y + fit.z*forward);
}

// Bind-space aperture half-width, half-height and dome lift from orbit.py.
// Nose to temple on BOTH sides: only one of these frames is right handed.
const globe = vec3f(${vesper ? '1.03,0.374,0.50' : caldera ? '1.37,0.704,0.62' : '0.786,0.693,0.785'});
const aspect = globe.x / globe.y;
const vertical = 0.39 + 0.49 / (aspect * aspect);

fn orbitBasis(side: f32) -> mat3x3f {
  let aim = select(select(vec3f(0.916,-0.06,-0.41), vec3f(0.69,-0.14,-0.71), caldera),
                   vec3f(0.75,-0.12,-0.66), vesper);
  let rake = select(select(0.056, 0.224, caldera), 0.355, vesper);
  let axis = normalize(aim * vec3f(side, 1.0, 1.0));
  let u = normalize(cross(axis, vec3f(0,1,0))) * side;
  let v = cross(u, axis) * side;
  let c = cos(rake);
  let s = sin(rake);
  return mat3x3f(c*u+s*v, c*v-s*u, axis);
}

fn orbitCoords(p: vec3f, frame: mat3x3f) -> vec2f {
  let right = p.x > 0.0;
  var center = select(vec3f(-9.56,67.37,-10.49), vec3f(9.93,67.37,-10.51), right);
  if (vesper) { center = vec3f(select(-2.93,2.90,right),55.80,-5.04); }
  if (caldera) { center = vec3f(select(-4.94,5.15,right),39.64,-37.08); }
  return ((p - center) * frame).xy / globe.xy;
}

fn lidGuard(charge: f32, gape: f32) -> f32 {
  let brace = smoothstep(0.08, 0.88, charge);
  let pull = smoothstep(0.065, 0.69, gape);
  return 0.045 + select(0.32, 0.26, vesper) * max(pull, 0.70 * brace) + 0.095 * brace;
}

fn domeHeight(xy: vec2f) -> f32 {
  return sqrt(max(0.04, 1.0 - 0.88*xy.x*xy.x - vertical*xy.y*xy.y));
}

// The transparent cap is rounder than the aperture, especially on Vesper.
// Return -dh/dx, -dh/dy and protrusion in half-heights. Both the surface
// and its slope vanish at the join. The closing lid rides over this cap.
fn cornealCap(xy: vec2f) -> vec3f {
  let p = xy * vec2f(aspect,1.0);
  // A long, shallow return keeps curvature positive on the long axis;
  // a circular bump here would give the same lamp two extra images.
  let wide = vesper || caldera;
  let q = p * select(vec2f(1.09,1.14),vec2f(0.35,0.89),wide);
  let bank = saturate(1.0 - dot(p,q));
  let taper = select(0.0,1.8,wide);
  let profile = bank / (1.0 + taper*(1.0-bank));
  let rise = select(0.068,0.112,wide) * profile;
  return vec3f(2.0*rise*(2.0 + taper*profile)*q, rise*bank);
}

// Slide the two courses over the globe. The upper travels farther, the
// canthi stay put and the outer attachment stays skinned to the cheek.
// The chart split has two different UV scales but identical bind points;
// use those points for both sides of the seam and for the shadow caster.
fn lidPoint(p: vec3f, level: f32, guard: f32) -> vec3f {
  let frame = orbitBasis(sign(p.x));
  let xy = orbitCoords(p, frame);
  let draw = guard * (1.0 - smoothstep(1.04, 1.52, level));
  let dy = -draw * (xy.y + select(0.38, 0.20, !vesper && !caldera) * saturate(1.0 - xy.x*xy.x));
  let drawn = xy + vec2f(0,dy);
  let lift = 0.925 * globe.z * (domeHeight(drawn) - domeHeight(xy));
  return p + frame[1] * (globe.y * dy) + frame[2] * (lift + globe.y * cornealCap(drawn).z);
}

// Differential erosion along a fault. Leave the projected foot and buried
// skirt fixed. Warp the cap fan with its rim, before skinning, in every view.
fn skinPoint(p: vec3f, uv: vec2f) -> vec3f {
  if (uv.x < -2.5 && uv.x > -4.5) { return lidPoint(p, uv.y, lidGuard(pose.charge, gapeSin())); }
  if (caldera && uv.x < -4.5) {
    let fault = sin(dot(p, vec3f(0.84, -0.26, 1.13)));
    let flake = bwNoise(1.18 * p.xz + 0.15 * p.y) - 0.5;
    let shift = vec3f(0.19 * flake, 0.56 * flake + 0.13 * fault - 0.07, 0.09 * fault);
    return p + shift * smoothstep(0.14, 0.93, uv.y);
  }
  return p;
}

// A depressed core and a rolled-up bank. Integral over a flat patch
// vanishes (q = radius squared); height and slope vanish at the edge.
// Bind metres keep both sides of an atlas cut together through a twist.
fn collar(j: vec4u) -> vec4f {
  return select(vec4f(0), vec4f(1), (j == vec4u(${Bone.Neck}u)) | (j == vec4u(${Bone.Nape}u)));
}

fn pressed(world: vec3f, p: vec3f, j: vec4u, w: vec4f, seat: vec4f, press: vec4f) -> vec3f {
  let d = p - seat.xyz;
  let q = dot(d,d) * seat.w;
  if (q >= 1.0) { return world; }
  let u = 1.0 - q;
  let h = u*u * (1.0 - 4.0*q) * dot(w, collar(j));
  return world - press.xyz * (press.w * h);
}

@vertex fn skinDepth(@location(0) p: vec3f, @location(2) uv: vec2f, @location(4) j: vec4u,
                     @location(5) w: vec4f) -> @builtin(position) @invariant vec4f {
  var world = (skinTransform(j, w) * vec4f(skinPoint(p, uv), 1.0)).xyz;
  if ((pose.tint & ${pressureBit}u) != 0u && uv.x >= 0.0) {
    world = pressed(world, p, j, w, pose.seat, pose.press);
  }
  return g.vp * vec4f(world, 1.0);
}

fn jointWeight(v: SkinVertex, bone: u32) -> f32 {
  return dot(v.weights, select(vec4f(0.0), vec4f(1.0), v.joints == vec4u(bone)));
}

// Length change of a strip bridging two attachments. The local weight
// differential sees only the few rows of blended vertices; this longer
// baseline also feels the bend on the single-bone banks of a joint.
// A common rigid motion cancels. Positive on the outside of the bend.
fn stripStrain(center: vec3f, halfRun: vec3f, end: u32, start: u32) -> f32 {
  let a = pose.bones[end];
  let b = pose.bones[start];
  let span = ((a-b)*vec4f(center,1) + (a+b)*vec4f(halfRun,0)).xyz;
  let rest = 4.0 * dot(halfRun,halfRun);
  let now = dot(span,span);
  return (now-rest) / (now+rest);
}

fn gatherHide(strain: f32) -> f32 {
  return 0.76 + 0.53*smoothstep(0.0,0.24,-strain) - 0.65*smoothstep(0.0,0.29,strain);
}

// The ignition mask saturates even on the inner walls. Measure the actual
// excavation along each tilted bore in the bind pose, not from its UVs or
// screen silhouette. The last two shallow cups end above the main roof.
fn flueCut(delta: vec3f, tilt: vec2f, floorDepth: f32, radius: f32) -> vec2f {
  let axis = normalize(vec3f(tilt.x, 1.0, tilt.y));
  let h = dot(delta, axis);
  return vec2f(-h / floorDepth, length(delta - axis*h) / radius);
}

// Rim stations and slopes from fit_caldera.py; floor depths from the mesh.
// Only the heated vertices need a profile. Opposite ranks share a section,
// but not their fault patterns or their position in the advancing wave.
fn flueSection(point: vec3f) -> vec2f {
  let p = vec3f(abs(point.x), point.yz);
  if (p.x > 3.6) {
    if (p.z > 3.5) { return flueCut(p-vec3f(8,60,9.3), vec2f(0.55,0.55), 3.88, 1.48); }
    if (p.z > -4.0) { return flueCut(p-vec3f(7,64.85,-1), vec2f(0.36,0.06), 3.4, 1.12); }
    return flueCut(p-vec3f(5.8,62.2,-6), vec2f(0.35,0), 0.72, 0.67);
  }
  if (p.z > 15.0) { return flueCut(p-vec3f(0,55.4,18.3), vec2f(0,0.73), 2.1, 1.12); }
  if (p.z > 7.5) { return flueCut(p-vec3f(0,62.5,12.2), vec2f(0,0.56), 3.8, 1.43); }
  if (p.z > -0.5) { return flueCut(p-vec3f(0,68.3,4.3), vec2f(0,0.30), 4.1, 1.46); }
  if (p.z > -9.5) { return flueCut(p-vec3f(0,68.4,-5.5), vec2f(0,0.07), 4.2, 1.45); }
  if (p.z > -16.0) { return flueCut(p-vec3f(0,64.7,-13.3), vec2f(0,-0.12), 2.55, 1.08); }
  return flueCut(p-vec3f(0,61.6,-19.2), vec2f(0,-0.10), 0.70, 0.67);
}

@vertex fn skinVertex(v: SkinVertex) -> SkinSurface {
  let deform = skinTransform(v.joints, v.weights);
  let point = skinPoint(v.p, v.uv);
  var world = (deform * vec4f(point, 1.0)).xyz;
  let loaded = (pose.tint & ${pressureBit}u) != 0u && v.uv.x >= 0.0;
  if (loaded) {
    world = pressed(world, v.p, v.joints, v.weights, pose.seat, pose.press);
  }
  // Only the eye pass specializes this on. Keep the difference in metres
  // through perspective interpolation; projecting at the vertices would
  // mix two different clip W's on a turning limb.
  var displacement = vec3f(0);
  if (trackSkin && g.sampleGrid.z != 0.0 && (pose.tint & 0x80000000u) != 0u) {
    let j = v.joints;
    let w = v.weights;
    let previous = priorPose.bones[j.x] * w.x + priorPose.bones[j.y] * w.y +
                   priorPose.bones[j.z] * w.z + priorPose.bones[j.w] * w.w;
    // The fault erosion is fixed in bind space. Only the lid changes
    // its bind point as well as following the moving skeleton.
    var rest = point;
    if (v.uv.x < -2.5 && v.uv.x > -4.5) {
      let gape = saturate(dot(priorPose.bones[${Bone.Head}][1].xyz, priorPose.bones[${Bone.Jaw}][2].xyz));
      rest = lidPoint(v.p, v.uv.y, lidGuard(priorPose.charge, gape));
    }
    var prior = (previous * vec4f(rest, 1.0)).xyz;
    if ((priorPose.tint & ${pressureBit}u) != 0u && v.uv.x >= 0.0) {
      prior = pressed(prior, v.p, j, w, priorPose.seat, priorPose.press);
    }
    displacement = prior - world;
  }
  // A blend of rigid transforms isn't rigid. Transform both surface axes
  // and recover their perpendicular rather than rotating the rest normal.
  let basis = mat3x3f(deform[0].xyz, deform[1].xyz, deform[2].xyz);
  let bindB = cross(v.n, v.tangent.xyz);
  var t = basis * v.tangent.xyz;
  var b = basis * bindB;
  // The skin matrix varies over the surface. The second term in the
  // product rule matters most as a web unfolds between moving joints.
  // Take differences from the primary joint: a common translation adds
  // no slope. Subtract the matrices before projecting a distant vertex.
  if (v.weights.y > 0.0 && v.uv.x >= -0.75) {
    let p = vec4f(v.p, 1.0);
    let anchor = pose.bones[v.joints.x];
    let a1 = ((pose.bones[v.joints.y] - anchor) * p).xyz;
    let a2 = ((pose.bones[v.joints.z] - anchor) * p).xyz;
    let a3 = ((pose.bones[v.joints.w] - anchor) * p).xyz;
    t += a1*v.dw1.x + a2*v.dw2.x + a3*v.dw3.x;
    b += a1*v.dw1.y + a2*v.dw2.y + a3*v.dw3.y;
  }
  // Differentiate the same displacement along both surface axes,
  // including the compliant neck's changing share at the skull.
  if (loaded) {
    let d = v.p - pose.seat.xyz;
    let q = dot(d,d) * pose.seat.w;
    if (q < 1.0) {
      let u = 1.0 - q;
      let mask = collar(v.joints);
      let delta = mask.yzw - mask.xxx;
      let dw = v.dw1*delta.x + v.dw2*delta.y + v.dw3*delta.z;
      let grad = vec2f(dot(d,v.tangent.xyz), dot(d,bindB)) * (12.0*pose.seat.w*u*(2.0*q-1.0));
      let slope = pose.press.w * (dot(v.weights,mask)*grad + u*u*(1.0-4.0*q)*dw);
      t -= pose.press.xyz * slope.x;
      b -= pose.press.xyz * slope.y;
    }
  }
  let sheet = cross(t, b);
  // Squared area ratio of the moving tangent patch. A common rigid
  // transform leaves this at zero, even after a cut or a camera jump.
  let area2 = dot(sheet,sheet);
  var stretch = (area2 - 1.0) / (area2 + 1.0);
  var n = normalize(sheet);
  let tangent = normalize(t);
  var hand = v.tangent.w;
  // Bind-space rake distinguishes each overhanging lip from the broad
  // silver face even when the neck bows or the tail turns horizontal.
  let rake = v.n.y - v.n.z * (1.0 - smoothstep(0.04, 0.15, v.dorsal.y));
  let mantle = smoothstep(4.0, 10.0, abs(v.p.x)) * smoothstep(10.0, 25.0, v.p.y);
  var chart = v.dorsal;
  var profile = vec2f(rake, mantle);
  var anatomy = vec4f(0.0);
  var humerus = vec4f(0.0);
  var courses = vec4f(0.0);
  // Between shoulder and hip the axilla opens to nearly three times
  // its folded length. Store spare skin in the rest chart rather than
  // scaling UVs with pose. Carry its falloff through the fitted armour.
  var pleat = 0.0;
  var panel = 0.0;
  if (caldera && abs(v.p.x) > 5.0 && v.p.y > 12.0 && v.p.y < 49.0) {
    let dz = v.p.z - 2.6;
    let flank = smoothstep(5.0,13.0,abs(v.p.x)) * smoothstep(12.0,22.0,v.p.y)
              * (1.0 - smoothstep(39.0,49.0,v.p.y));
    panel = flank * (1.0 - smoothstep(7.0,17.0,abs(dz)));
    pleat = flank * (1.0 - smoothstep(6.0,30.0,abs(dz))) * (1.65*dz / (1.0 + 0.026*dz*dz));
  }
  if (v.uv.x < -4.5) {
    // Reuse the anatomy lanes for a cut from the parent atlas (xy) and a
    // second, crossing fracture chart (zw). Offset both in bind space, not
    // by spoke index: the closing edge and the cap share the same field.
    let a = v.dorsal.x;
    let b = v.dorsal.y;
    let h = v.uv.y - 0.5;
    let bed = vec2f(dot(v.p, vec3f(0.77, -0.43, 0.29)), dot(v.p, vec3f(-0.36, 0.22, 0.91)));
    let drift = sin(bed);
    if (caldera) {
      // Knotted shoulder hide. Shear the cut across the block so the last
      // horizontal fan still has two independent texture directions.
      let uv = vec2f(0.291 + 0.012*a + 0.010*b, 0.431 + 0.046*h + 0.007*(b-a));
      let q = vec2f(3.8*b - 1.6*a + 2.1*h, 7.1*h + 1.8*a) + bed;
      anatomy = vec4f(uv + vec2f(0.008,0.012)*drift, q);
      profile = vec2f(19.0*h + 3.1*a - 2.3*b + 2.8*drift.x, v.n.y);
    } else if (vesper) {
      // Blue fluting parallel to the long shoulder sail.
      let uv = vec2f(0.765 + 0.014*a, 0.484 + 0.032*b);
      anatomy = vec4f(uv + vec2f(0.005,0.010)*drift, vec2f(6.4*a, 2.3*b) + bed);
      profile = vec2f(24.0*a + 1.8*b + 2.1*drift.y, v.n.z);
    } else {
      // Ivory fan. Lay the long grain along the arch, then turn growth
      // lines across it as the forward edge curls back over the hollow.
      let uv = vec2f(0.690 + 0.009*b + 0.005*h, 0.568 + 0.052*a);
      anatomy = vec4f(uv + vec2f(0.003,0.018)*drift, vec2f(4.4*a, 3.6*b - 2.2*h) + bed);
      profile = vec2f(33.0*h + 5.2*b + 2.8*a + 1.9*drift.x, v.n.z);
    }
  } else if (v.uv.x < -2.5) {
    // The lid loft stores a / max(root_x), b / max(root_y); the lens
    // stores a,b. Recover one continuous material chart across that seam
    // for the tear line, distinct from the sliding optical aperture.
    let rest = v.dorsal * select(vec2f(1), vec2f(1.55,1.649), v.uv.x < -3.5);
    chart = orbitCoords(point, orbitBasis(sign(v.p.x)));
    anatomy = vec4f(rest,0,0);
    profile = vec2f(lidGuard(pose.charge, gapeSin()), rest.y);
  } else if (v.uv.x == -0.75) {
    // The arch has its own continuous pleat chart, not dental sockets.
    profile = vec2f(stretch, gapeSin());
  } else if (v.uv.x < -0.5) {
    // Each lower row is set back 0.33 tooth lengths. Undo this only in
    // the socket chart, never in world space. The gum fan has one hub;
    // interpolate signed X through it before folding the two rows together.
    let lower = select(v.n.y > 0.0, v.joints.x == ${Bone.Jaw}u, v.uv.x < -1.5);
    let d = v.p - jawHinge;
    // Project along the actual insertion normal (0,1,-slope). Using
    // world Z alone shifts Nacre's buried roots 0.20 crown lengths.
    let inv = inverseSqrt(1.0 + lipSlope*lipSlope);
    let above = (d.y - lipSlope*d.z) * inv;
    chart = vec2f(d.x, -v.p.z - above * lipSlope * inv + select(0.0, 0.33 * toothHeight, lower));
    profile = vec2f(select(-above, above, lower) / toothHeight, gapeSin());
    // Radius about the hinge along the incision, not world height.
    // The unused arm frame points into the opposing bank for these
    // charts. Test reflections against the moving plane, not world up.
    anatomy.y = -(d.z + lipSlope*d.y) * inv / toothHeight;
    let opposite = pose.bones[select(${Bone.Jaw}u,${Bone.Head}u,lower)];
    let across = (opposite[1].xyz - lipSlope*opposite[2].xyz) * inv;
    humerus = vec4f(select(-across,across,lower),0);
    // At a tusk the actual socket can sit a whole tooth above the
    // incision plane. The crown carries its own wear and signed rise.
    if (v.uv.x < -1.5) {
      anatomy.x = v.dorsal.x;
      profile.x = v.dorsal.y;
    }
  } else if (!caldera) {
    // Nacre's left cuff trails the right. Project each arm onto its own
    // rest axis and across the outer biceps, independent of atlas splits.
    let right = v.p.x > 0.0;
    let shoulder = select(vec3f(${p[leftShoulder]}, ${p[leftShoulder + 1]}, ${p[leftShoulder + 2]}),
                          vec3f(${p[shoulder]}, ${p[shoulder + 1]}, ${p[shoulder + 2]}), right);
    let elbow = select(vec3f(${p[leftElbow]}, ${p[leftElbow + 1]}, ${p[leftElbow + 2]}),
                       vec3f(${p[elbow]}, ${p[elbow + 1]}, ${p[elbow + 2]}), right);
    let axis = normalize(elbow - shoulder);
    let across = normalize(cross(axis, vec3f(sign(v.p.x), 0.0, -0.42)));
    let offset = v.p - shoulder;
    // Carry a second chart across the atlas splits. Growth turns down
    // from the dorsal keel on Vesper and sweeps up Nacre's cupped fans.
    let sweep = select(-0.31, 0.58, vesper);
    let plate = vec2f(v.p.x + 0.36*v.p.z, v.p.y + sweep*abs(v.p.x) - 0.29*v.p.z);
    courses = vec4f(dot(offset, across), dot(offset, axis), plate);

    // The shoulder cap rides the same joint as the hide below it. Stop
    // short of the cap, but carry the blend through the elbow crease.
    let upper = jointWeight(v, ${Bone.LeftUpperArm}u) + jointWeight(v, ${Bone.RightUpperArm}u);
    let arm = upper + jointWeight(v, ${Bone.LeftForearm}u) + jointWeight(v, ${Bone.RightForearm}u);
    let flex = upper * (1.0 - smoothstep(shoulder.y - 2.8, shoulder.y - 0.6, v.p.y));
    if (vesper) {
      humerus = vec4f(normalize(basis * (elbow - shoulder)), 0.0);

      // Horn sockets sit above the visor, outside the nape chevrons. Growth
      // runs up AND back from the skull; height alone misses the curved roots.
      let horn = jointWeight(v, ${Bone.Head}u) * smoothstep(56.8, 58.9, v.p.y)
               * smoothstep(2.1, 3.5, abs(v.p.x));
      let growth = saturate((v.p.y + v.p.z - 56.0) / 23.05);
      anatomy = vec4f(flex, arm, horn, growth);
    } else {
      anatomy.x = flex;
    }
    // The narrow gusset below the breastplate opens on the reaching
    // side. Stop at the central cuirass, hip plates and dorsal sockets.
    let flank = jointWeight(v, ${Bone.Spine}u) * smoothstep(2.8,5.5,abs(v.p.x))
              * (1.0 - smoothstep(1.4,5.6,v.p.z)) * smoothstep(30.0,33.5,v.p.y);
    if (flank + flex > 0.0) {
      let ribs = stripStrain(vec3f(v.p.x,35.0,v.p.z), vec3f(0,5,0), ${Bone.Chest}u, ${Bone.Pelvis}u);
      let pit = stripStrain(shoulder + vec3f(0,-4,0), vec3f(3.2*sign(v.p.x),-1.5,0),
                            select(${Bone.LeftUpperArm}u,${Bone.RightUpperArm}u,right), ${Bone.Chest}u);
      humerus.w = flank*gatherHide(ribs) + flex*gatherHide(pit);
    }
    // The elbow has two banks of its own. Carry a strip past both sides
    // of the blend, so raising a claw packs the inner pleats while the
    // outer bank pulls smooth even on single-joint vertices.
    let hinge = arm * (1.0 - smoothstep(0.48,4.35,abs(v.p.y-elbow.y)));
    if (hinge > 0.0) {
      let fore = select(${Bone.LeftForearm}u,${Bone.RightForearm}u,right);
      let bend = stripStrain(vec3f(v.p.x,elbow.y,v.p.z),vec3f(0,-3.6,-1.1),fore,fore-1u);
      humerus.w = mix(humerus.w,gatherHide(bend),hinge);
      stretch = mix(stretch,bend,0.68*hinge);
    }
  } else if (v.uv.x >= 0.0) {
    let upper = jointWeight(v, ${Bone.LeftUpperArm}u) + jointWeight(v, ${Bone.RightUpperArm}u);
    let elbow = jointWeight(v, ${Bone.LeftForearm}u) + jointWeight(v, ${Bone.RightForearm}u);
    let talons = dot(v.weights, select(vec4f(0), vec4f(1), v.joints > vec4u(${Bone.Paddle}u)));
    let fist = jointWeight(v, ${Bone.LeftClaw}u) + jointWeight(v, ${Bone.RightClaw}u) + talons;
    let toes = jointWeight(v, ${Bone.LeftToes}u) + jointWeight(v, ${Bone.RightToes}u);
    let side = abs(v.p.x);
    let y = v.p.y;
    // Behind the elbow the atlas is nearly black in the relaxed pose.
    // Find the web by its anatomical boundaries, not the current light.
    let front = smoothstep(-26.0, -18.0, v.p.z) * (1.0 - smoothstep(-4.0, 2.0, v.p.z));
    let web = front * smoothstep(1.0, 8.0, side) * (1.0 - smoothstep(13.0, 19.5, side))
            * smoothstep(11.5, 17.0, y) * (1.0 - smoothstep(29.0, 38.0, y));
    let hinge = (upper + elbow) * (1.0 - smoothstep(0.7, 6.5, abs(y - 21.7)));
    let barrel = jointWeight(v, ${Bone.Pelvis}u) + jointWeight(v, ${Bone.Spine}u)
               + jointWeight(v, ${Bone.Chest}u);
    let belly = barrel * max(panel, (1.0 - smoothstep(22.0,39.0,y)) * (1.0 - smoothstep(13.0,23.0,v.p.z)));
    let right = v.p.x > 0.0;
    let wrist = select(vec3f(${p[leftWrist]},${p[leftWrist + 1]},${p[leftWrist + 2]}),
                       vec3f(${p[wrist]},${p[wrist + 1]},${p[wrist + 2]}),right);
    let joint = select(vec3f(${p[leftElbow]},${p[leftElbow + 1]},${p[leftElbow + 2]}),
                       vec3f(${p[elbow]},${p[elbow + 1]},${p[elbow + 2]}),right);
    let rise = y - wrist.y;
    let cuff = (elbow + fist) * smoothstep(-3.8,-0.3,rise) * (1.0-smoothstep(6.0,12.8,rise));
    let glove = fist + toes + elbow * (1.0 - smoothstep(10.0, 21.0, y));
    let arm = max(cuff,hinge);
    let soft = max(max(arm,web),belly);
    if (soft > 0.0) {
      let fore = select(${Bone.LeftForearm}u,${Bone.RightForearm}u,right);
      let sideSign = sign(v.p.x);
      let station = clamp(rise / (joint.y - wrist.y), 0.0, 1.0);
      let radial = (v.p.xz - mix(wrist.xz,joint.xz,station)) * vec2f(sideSign,1);
      // Two opposing banks of each joint. Trace the broad strain down
      // the radius, out under the shoulder and aft along the rib cage.
      var strain = 0.0;
      if (arm > 0.0) {
        let hand = stripStrain(vec3f(v.p.x,wrist.y,v.p.z), vec3f(0,5,1.5), fore, fore+1u);
        let crook = stripStrain(vec3f(v.p.x,joint.y,v.p.z), vec3f(0,6,1), fore-1u, fore);
        strain = mix(hand,crook,smoothstep(0.26,0.84,station));
      }
      if (web > 0.0) {
        let pit = stripStrain(vec3f(12.0*sideSign,y,v.p.z), vec3f(5.5*sideSign,-2,0),
                              fore-1u, ${Bone.Chest}u);
        strain = mix(strain,pit,web);
      }
      if (belly > 0.0) {
        let ribs = stripStrain(vec3f(v.p.xy,6), vec3f(0,0,12), ${Bone.Pelvis}u, ${Bone.Chest}u);
        strain = mix(strain,ribs,belly*(1.0-web));
      }
      let across = mix(vec3f(-0.24*sideSign,1,0.22),vec3f(-0.61*sideSign,0.46,1),1.0-arm);
      let rest = vec2f(dot(across, v.tangent.xyz), dot(across, bindB));
      let bent = t * rest.x + b * rest.y;
      let a = dot(rest, rest);
      let c = dot(bent, bent);
      strain = mix(strain, (c-a)/(c+a+0.045), 0.38);
      humerus = vec4f(strain,glove,belly,gatherHide(strain));
      stretch = mix(stretch,strain,0.68*soft);
      anatomy = vec4f(cuff,radial.x + 0.29*radial.y,arm,max(web,arm));
    } else {
      humerus.y = glove;
    }
    // Keep the charts continuous even at zero-weight vertices. The
    // wrist courses cup the extensor; the flank sweeps up to the axilla.
    let dx = side - abs(wrist.x);
    courses = vec4f(0,0,rise + 0.22*(v.p.z-wrist.z) + dx*(0.034*dx-0.24),
                    v.p.z + 0.19*y - 0.31*side + 0.014*(y-30.0)*(y-30.0));
    // Between the palm and flue charts XY are free. Positive cover
    // follows the masseter into the throat, negative the deltoid. Sample
    // both ends of a strip even on the rigid banks of the jaw and arm.
    if (y > 19.0 && y < 42.0 && v.p.z < -3.0) {
      let z = v.p.z;
      if (side < 12.0 && z < -18.0) {
        let cheek = smoothstep(-40.0,-35.0,z) * (1.0-smoothstep(-25.0,-18.0,z))
                  * (1.0-smoothstep(36.0,39.3,y)) * (1.0-smoothstep(8.8,12.0,side)) * smoothstep(19.0,26.0,y);
        // Opening takes up slack below the pivot but draws the upper
        // cheek taut. Nape includes recoil and lateral steering too.
        let pull = stripStrain(vec3f(v.p.x,y,-30),vec3f(0,-2,-6),${Bone.Jaw}u,${Bone.Nape}u);
        courses = vec4f(cheek,pull,courses.zw);
      } else if (upper > 0.0 && y > 25.0) {
        let cap = upper * smoothstep(25.0,31.0,y) * (1.0-smoothstep(36.0,42.0,y))
                * smoothstep(-21.0,-16.0,z) * (1.0-smoothstep(-10.0,-3.0,z));
        let pull = stripStrain(vec3f(v.p.x,38,z),vec3f(1.7*sign(v.p.x),-5.5,0),
                               select(${Bone.LeftUpperArm}u,${Bone.RightUpperArm}u,right),${Bone.Chest}u);
        courses = vec4f(-cap,pull,courses.zw);
      }
    } else if (v.dorsal.x > 0.20 && y > 50.0) { courses = vec4f(flueSection(v.p), 0, 0); }

    // In the posed orthonormal frame the differential is triangular.
    // Store its inverse transpose for the atlas slopes. Bound the gain
    // at a pinched fold; the sign still identifies mirrored islands.
    let invT = inverseSqrt(max(0.30, dot(t,t)));
    hand /= max(0.55, dot(cross(n,tangent), b));
    profile = vec2f(invT, clamp(-dot(tangent,b) * invT * hand, -1.2, 1.2));
  }
  // The palms have no ignition mask or upper-arm courses. Carry the two
  // banks separately through interpolation: a triangle can bridge a web
  // even when neither endpoint has mixed weights. The forearm border of
  // the chart has zero coverage and zero digit weight.
  var digit = 0.0;
  let primary = v.joints.x;
  let claw = primary == ${Bone.LeftClaw}u || primary == ${Bone.RightClaw}u || primary > ${Bone.Paddle}u;
  if (v.uv.x >= 0.0 && claw) {
    let weights = select(vec4f(0),v.weights,v.joints > vec4u(${Bone.Paddle}u));
    digit = dot(weights,vec4f(1));
    // Caldera's adjacent nails alternate banks. The two scythes have a
    // serial tip on the long ray; only Vesper also hinges the short ray.
    let ray = v.joints & vec4u(3u);
    var other = (ray & vec4u(1u)) != vec4u(0u);
    if (vesper) { other = (ray == vec4u(1u)) | (ray == vec4u(2u)); }
    if (!vesper && !caldera) { other = ray != vec4u(0u); }
    let bank = dot(weights,select(vec4f(1),vec4f(-1),other));
    let fore = select(${Bone.LeftForearm}u,${Bone.RightForearm}u,v.p.x > 0.0);
    let palm = 1.0 - smoothstep(0.08,0.50,jointWeight(v,fore));

    // Resolve the surface metric along and across the extensor. Unlike
    // tangent-space shear this has the same sign on both atlas islands.
    let run = select(vec3f(0,-1,-0.28),vec3f(0,-0.64,-0.77),caldera);
    let axis = vec2f(dot(v.tangent.xyz,run),dot(bindB,run));
    let a = t*axis.x + b*axis.y;
    let c = (b*axis.x - t*axis.y) * sign(v.p.x);
    let rest = dot(axis,axis);
    let now = dot(a,a);
    let compression = (rest-now) / (rest+now+0.056);
    let shear = 2.0*dot(a,c) / (now+dot(c,c)+0.056);
    chart = vec2f(-palm,compression);
    courses = vec4f(bank,shear,courses.zw);
  } else if (v.uv.x >= 0.0 && (v.joints.y == ${Bone.LeftClaw}u || v.joints.y == ${Bone.RightClaw}u)) {
    chart = vec2f(0);
    courses = vec4f(0,0,courses.zw);
  }
  // In bind metres the long axes sweep down the limbs and aft over the
  // back. Bend the lattice gently across successive courses, not once per
  // atlas island. A joint opening out of the rest pose exposes more web.
  let sweep = mat3x3f(vec3f(1,0,0), vec3f(0,-0.96,0.28), vec3f(0,0.28,0.96));
  let q = sweep * (v.p + vec3f(0,0,pleat));
  let curl = sin(0.29*q.yzx + 0.12*q - 0.15*q.zxy);
  let limb = ((v.joints >= vec4u(${Bone.LeftUpperArm}u)) & (v.joints <= vec4u(${Bone.RightToes}u)))
           | (v.joints > vec4u(${Bone.Paddle}u));
  let tendon = dot(v.weights, select(vec4f(0), vec4f(1), limb));
  let pull = smoothstep(1.12, 2.56, area2);
  let web = mix(tendon, 1.0, pull);
  let head = jointWeight(v, ${Bone.Head}u) + jointWeight(v, ${Bone.Jaw}u);
  return SkinSurface(g.vp * vec4f(world, 1.0), world, n, v.uv,
                     vec4f(tangent, hand), vec4f(chart, profile), anatomy, humerus, courses, v.p,
                     vec4f(q + 0.79*curl, web), vec4f(sweep * v.n, saturate(1.0-head) + digit), displacement,
                     vec3f(v.turn,stretch));
}

struct Spall {
  split: f32,
  edge: f32,
  burnish: f32,
  dust: f32,
  soot: f32,
  heat: f32,
}

// Project down into the damaged bank, not through to the far side of a
// finger. A jagged shear forks into two shorter checks; the broken edge
// follows the same coarse grain across UV cuts and fitted armour.
fn fractures(p: vec3f, pixel: f32, grain: f32, stretch: f32) -> Spall {
  var hit: Spall;
  for (var i = 0; i < ${SCUTE_LIMIT}; i++) {
    let site = pose.scars[i].site;
    if (site.w == 0.0) { break; }
    let q = (p - site.xyz) * site.w;
    let r2 = dot(q,q);
    if (r2 >= 1.0) { continue; }
    let bank = pose.scars[i].bank;
    let depth = dot(q, bank.xyz);
    let reach = 1.0 - smoothstep(0.51, 1.0, r2 + 1.9*depth*depth);
    if (reach == 0.0) { continue; }
    let load = pose.scars[i].history;
    let work = sqrt(load.x);
    let charred = select(0.0, 1.0, load.z > 0.0);
    let age = max(0.0, g.eye.w - load.y);
    let heat = load.z * exp2(min(0.0, load.w - g.eye.w));
    let axis = select(vec3f(0,1,0), vec3f(0,0,1), abs(bank.y) > 0.88);
    let along = cross(axis, bank.xyz);
    let t = normalize(along + bank.w * cross(bank.xyz, along));
    let uv = vec2f(dot(t,q), dot(cross(bank.xyz,t),q));
    let aa = min(0.22, 0.63 * pixel * site.w);
    let chips = 1.0 - smoothstep(0.021, 0.088, aa);
    let bias = vec2f(17.7,-11.1) * bank.w;
    let shear = bwNoise(uv * vec2f(4.6, 1.7) + bias) - 0.5;
    var grit = 0.0;
    if (chips > 0.0) { grit = chips * (bwNoise(uv * vec2f(13.0, 17.0) + bias) - 0.5); }
    let abrasion = clamp(0.72*grain + 0.56*grit, -0.5, 0.5);
    let x = uv.x;
    let y = uv.y + 0.26*shear - 0.14*abs(x) + 0.073*abrasion;
    let fork = abs(y - 0.60*x - 0.054 + 0.08*shear) + max(0.0, -x-0.09);
    let check = abs(y + 0.41*x + 0.18 - 0.09*shear) + max(0.0, x+0.12);
    let fault = min(abs(y), min(1.27*fork, 1.64*check) + 0.023);
    let taper = saturate(1.04 - abs(x) + 0.31*shear);
    // Open a worked seam under tension, not the whole scar chart. Its
    // rake, chipped perimeter and fork points stay on the same material.
    let gape = 1.0 + clamp(1.6*stretch,-0.46,0.58) * work;
    let width = (0.024 + 0.067*work + 0.022*charred) * taper * gape;
    let bare = width + (0.062 + 0.11*work + 0.12*abrasion) * (0.42 + 0.58*taper);
    let cut = (1.0 - smoothstep(width*0.34-aa, width+aa, fault)) * width / max(width, 0.008+aa);
    let ledge = (1.0 - smoothstep(width-aa, bare+aa, fault)) * (1.0-cut);
    let dust = 1.0 - smoothstep(0.07, 0.46, fault + 0.22*abs(x) - 0.28*abrasion);
    let weight = reach * smoothstep(0.0, 0.25, work);
    let spall = weight * ledge * saturate(0.86 + 0.92*abrasion + 0.23*shear);
    hit.split = max(hit.split, weight * cut);
    hit.edge = max(hit.edge, spall);
    // As dust clears, reveal the pressure-polished bank of an old cold
    // tear. Reopening it lays down powder again; char never takes a sheen.
    let loose = exp2(-age*0.86);
    let rub = work * (1.0-loose) * (1.0-charred) * smoothstep(-0.08-aa,0.12+aa,y);
    hit.burnish = max(hit.burnish, spall * rub);
    hit.dust = max(hit.dust, weight * dust * (0.18 + 0.29*work + 0.45*loose));
    hit.soot = max(hit.soot, weight * charred * dust);
    // Only a sliver of freshly broken mineral flashes on a hard check.
    // Deposited heat survives that flash and dies back inside the split.
    let flash = 0.39 * work * work * exp2(-age*4.3);
    hit.heat = max(hit.heat, spall*(flash + 1.42*heat) + weight*cut*heat*(1.3 + 1.7*grit));
  }
  return hit;
}

fn brokenFace(hit: Spall, grain: f32, pigment: ptr<function, vec3f>,
              rough: ptr<function, f32>, emission: ptr<function, vec3f>) {
  // Broken indigo cuticle exposes fibres. Basalt sheds ochre ash; the
  // porcelain fans lose their pearly return over a dark blue inner seam.
  let fresh = select(select(vec3f(0.61,0.51,0.35), vec3f(0.53,0.36,0.21), caldera),
                     vec3f(0.54,0.50,0.37), vesper);
  let seam = select(select(vec3f(0.004,0.021,0.024), vec3f(0.009,0.006,0.004), caldera),
                    vec3f(0.006,0.009,0.017), vesper);
  let ash = vec3f(0.29,0.26,0.21) * (1.0 + 0.49*grain);
  let face = mix(fresh * (1.0 + 0.62*grain), ash, 0.73*hit.soot);
  let powder = mix(*pigment, ash, hit.dust * 0.77);
  let scorch = mix(powder, vec3f(0.015,0.010,0.007), 0.91*hit.soot);
  let worn = hit.burnish * (1.0-hit.soot);
  *pigment = mix(mix(scorch, face, hit.edge) - 0.36*worn*face, seam, hit.split);
  // The film boils off at the edge. First a dry broken rim, then
  // capillary water returns to the cold groove before the high flakes.
  let dry = saturate(hit.heat*2.7 + hit.dust);
  let wet = (1.0 - dry) * g.climate.z;
  let matte = 0.75 + 0.09*hit.dust - wet*(0.14 + 0.24*hit.split) - 0.29*worn;
  *rough = mix(*rough, matte, saturate(hit.edge + hit.split + hit.soot + hit.dust));
  let amber = vec3f(1.0,0.19,0.035) + vec3f(0.0,0.23,0.072)*smoothstep(0.31,1.29,hit.heat);
  // A severed resonator loses its light guide, not the heat of the strike.
  let loss = select(saturate(hit.split + 0.85*hit.edge + 0.63*hit.soot), 0.46*hit.split, vesper || caldera);
  *emission = *emission * (1.0 - loss) + amber*hit.heat;
}

struct SkinMaps {
  albedo: vec3f,
  orm: vec3f,
  normal: vec3f,
  relief: f32,
  ridge: f32,
  variance: f32,
  chartWidth: vec4f,
  facet: vec3f,
  growth: vec4f, // local cuts and folds, broad weathering, growth front
  hit: Spall,
  hide: vec4f, // crown, fibres, exposed hide, baked shade
  nap: vec2f, // overlap coverage and signed tip-to-root profile
  margin: vec2f, // outward wear and inward shelter
  grain: vec3f, // direction of growth on the deformed surface
  rind: f32, // signed exposure of the cleaved volume
  front: f32, // uplifted growth lip and the return below it
  crease: f32, // signed large-scale hide profile, negative in the overlap
  flex: vec2f, // compliant coverage and signed roll at the jaw or shoulder
  nail: f32, // exposed keratin, excludes the interdigit fold
  lip: f32, // wet return on the outside of the incision; negative on the jaw
  ivory: f32,
  horn: f32,
}

// Cast the six sockets from the same paired root centres as maw.py. The
// third crown is longer, not wider. Distances below are in tooth lengths.
fn socketRadius(st: vec2f) -> f32 {
  let p = vec2f(abs(st.x), st.y);
  var row = array<vec2f,6>(vec2f(1.70,13.70),vec2f(1.35,14.40),vec2f(0.95,15.10),
                          vec2f(0.68,15.80),vec2f(0.50,16.55),vec2f(0.31,17.35));
  if (vesper) {
    row = array<vec2f,6>(vec2f(1.43,5.50),vec2f(1.32,6.00),vec2f(1.12,6.45),
                         vec2f(0.92,6.85),vec2f(0.65,7.25),vec2f(0.37,7.62));
  } else if (caldera) {
    row = array<vec2f,6>(vec2f(4.40,35.70),vec2f(3.85,36.90),vec2f(3.36,38.00),
                         vec2f(2.65,39.00),vec2f(1.78,39.95),vec2f(0.80,40.70));
  }
  var nearest = 1e6;
  for (var i = 0; i < 6; i++) {
    let delta = p - row[i];
    nearest = min(nearest, dot(delta, delta));
  }
  return sqrt(nearest) / toothHeight;
}

fn shellIvory(albedo: vec3f) -> f32 {
  return smoothstep(0.095, 0.35, albedo.r) * smoothstep(-0.025, 0.055, albedo.r - albedo.b);
}

// The dark side of a tusk is still ivory. Both lower hooks lie clear of
// the cheek above Y=38; taper the material back into the buried roots.
fn hornCover(f: SkinSurface, albedo: vec3f) -> f32 {
  if (f.uv.x < 0.0) { return 0.0; }
  if (vesper) { return f.anatomy.z * smoothstep(0.035,0.19,albedo.r); }
  if (caldera) {
    let p = f.bindPoint;
    return smoothstep(4.78,5.85,abs(p.x)) * smoothstep(38.7,40.5,-p.z)
         * smoothstep(28.9,30.4,p.y) * (1.0-smoothstep(37.8,39.0,p.y));
  }
  return 0.0;
}

// Linear dermis tile: signed height slopes RG, scute prominence B and
// independently swept collagen height A. Centre before blending: RMS
// weights keep a diagonal shoulder as textured as the top of the foot.
struct Cuticle {
  slope: vec3f,
  bed: vec2f,
}
fn cuticle(q: vec3f, dx: vec3f, dy: vec3f, w: vec3f) -> Cuticle {
  let zero = vec4f(0.50,0.50,0.497,0.64);
  // A sixth-power projection below a quarter of a tile code value
  // carries less than half that again after centring the channels.
  var side = vec4f(0);
  var top = vec4f(0);
  var back = vec4f(0);
  if (w.x > 0.00098) {
    side = w.x * (textureSampleGrad(maps,tileSampler,q.zy + vec2f(0.37,0.19),11,dx.zy,dy.zy) - zero);
  }
  if (w.y > 0.00098) {
    top = w.y * (textureSampleGrad(maps,tileSampler,q.xz + vec2f(0.16,0.68),11,dx.xz,dy.xz) - zero);
  }
  if (w.z > 0.00098) {
    back = w.z * (textureSampleGrad(maps,tileSampler,q.xy,11,dx.xy,dy.xy) - zero);
  }
  return Cuticle(vec3f(top.x + back.x, side.y + back.y, side.x + top.y), side.zw + top.zw + back.zw);
}

// The large scales ride the hide. The hard inclusions run through it,
// including the fitted shell and the walls of a fault. Slice the same
// solid at two scales: low, broad basalt chips; long fibres on Vesper;
// platelets across Nacre's fans. The chart and its bend live in bind
// metres, so neither the viewing direction nor a rotating joint can
// change the cut. Only its differential is pulled through the new pose.
fn rindSection(f: SkinSurface, du: vec3f, dv: vec3f, margin: vec2f, nail: f32, horn: f32, soft: f32,
               front: ptr<function,f32>) -> vec4f {
  let rate = select(select(vec3f(0.148,0.205,0.123), vec3f(0.115,0.166,0.127), caldera),
                    vec3f(0.212,0.107,0.181), vesper);
  let dx = du * rate;
  let dy = dv * rate;
  let area = max(dot(dx,dx),dot(dy,dy)) * ${SCUTE_SIDE * SCUTE_SIDE}.0;
  let scale = 5.5;
  let footprints = vec2f(1.0, scale*scale) * area;
  let band = 1.0 - smoothstep(vec2f(3.24),vec2f(17.64),footprints);
  var grit = vec4f(0);
  let pitch = select(select(23.5,13.6,caldera),18.8,vesper);
  // The thin fronts disappear well before the whole plate. Filter in
  // squared radians per pixel using the solid's ~0.17 RMS slope per axis.
  let spread = area * (0.029*pitch*pitch);
  let lines = 1.0 - smoothstep(0.52,5.56,spread);
  let shell = (1.0-horn) * (1.0-nail) * (1.0-0.84*soft);
  let depth = select(select(0.62,1.0,caldera),0.82,vesper) * (1.0 + 0.29*margin.x - 0.35*margin.y)
            * (1.0 - 0.66*horn) * (1.0 - 0.48*soft);
  // Put more of the slope budget in the broad plate. Variance follows
  // squared gain; a nail replaces the fine grain with its own fibres.
  let variance = vec2f(0.021,0.021*(1.0-nail)*(1.0-nail)) * (depth*depth);
  if (band.x == 0.0) {
    // At 4.2 voxels even the slowest growth front is already filtered.
    return vec4f(0,0,0,variance.x + variance.y + 0.011*shell);
  }
  let q = f.lattice.xyz * rate;
  let plate = textureSampleGrad(rindMap,rindSampler,q,dx,dy) * band.x;
  if (band.y > 0.0 && nail < 1.0) {
    let fine = textureSampleGrad(rindMap,rindSampler,q.zxy*scale + vec3f(0.23,0.51,0.07),
                                 dx.zxy*scale,dy.zxy*scale);
    grit = fine.yzxw * (band.y * (1.0-nail));
  }
  if (shell > 0.0) {
    // Accretion follows the local perimeter, not latitude. Lift only
    // the broken downstream bank; the old centre has worn smooth.
    let bank = saturate(0.42 + 1.4*plate.y - 0.92*plate.z + 1.3*grit.w + 0.37*margin.x);
    if (lines > 0.0) {
      let wave = cos(pitch * (plate.w + 0.085*grit.w) + 0.8);
      let lip = bank * saturate(1.0 - 1.8*plate.w) * (1.0 - 0.65*margin.y);
      *front = (wave + 0.37*wave*wave - 0.185) * lip * lines * shell;
    }
    // A larger lifted lamina survives after the fine growth lines
    // merge. Pair the proud end with its recessed bed only where a
    // real convex edge cuts across the grain, never along a silhouette.
    let edge = clamp(2.6*(plate.w + 0.31*grit.w + 0.055),-1.0,1.0);
    let roll = 2.6*edge*(1.0-edge*edge);
    *front += roll * margin.x * bank * shell * band.x;
  }
  let cut = 6.9*plate.xyz + 7.4*grit.xyz;
  let slope = vec2f(dot(dx,cut),dot(dy,cut)) * depth;
  // RMS falls to ~0.13 and ~0.07 at mips one and two. Transfer the
  // unresolved variance, including the edges, to the broad lobe.
  let retained = band*band / (1.0 + 0.25*footprints);
  let lost = dot(1.0 - retained, variance)
           + 0.011 * (1.0 - lines*lines) * shell;
  return vec4f(slope,(0.91*plate.w + 0.57*grit.w)*depth,lost);
}

// Straighten the hook in bind metres, not atlas UV. The broad paw fans
// out from the carpus; the two long sickles turn back inboard at the tip.
// Use the same Jacobian for filtering, slopes and the directional lobe.
fn clawGrain(d: vec3f, side: f32, dx: vec3f, dy: vec3f, axis: ptr<function,vec3f>) -> vec4f {
  let run = select(select(vec3f(0,-1,0),vec3f(0,-0.64,-0.77),caldera),
                   vec3f(-0.25*side,-1,0.25),vesper);
  let along = dot(d,run);
  var x = side*d.x;
  var z = d.z;
  var across = vec3f(side,0,0);
  var back = vec3f(0,0,1);
  if (vesper) {
    // Oblique sections of the pale cutting edge, not the centre of
    // the whole claw (which includes the dark teeth). The last four
    // metres turn inboard and back almost as fast as they descend.
    let u = (along - 7.55) * 0.125;
    let b = vec2f(-1.64,-0.60);
    let c = vec2f(-2.18,-2.73);
    let e = vec2f(-0.54,-0.44);
    let crest = vec2f(2.36,6.64) + u*(b + u*(c + u*e));
    let slope = (b + u*(2.0*c + 3.0*u*e)) * 0.125;
    x -= crest.x;
    z += crest.y;
    across -= run*slope.x;
    back += run*slope.y;
  } else if (caldera) {
    let width = 1.36 - 0.062*along;
    x = side*d.x*width;
    across = vec3f(side*width,0,0) - run*(0.062*side*d.x);
    back = vec3f(0,-0.77,0.64);
    z = dot(back,d);
  } else {
    let bow = max(0.0,along - 10.8);
    x += 0.052*bow*bow;
    z += 0.34*along - 0.052*bow*bow;
    across += run*(0.104*bow);
    back += run*(0.34 - 0.104*bow);
  }
  *axis = -side * normalize(cross(across,back));
  // Vesper's long sheaths expose bundles about 70 cm wide; single
  // fibres in the atlas merge well before these deeper flutes do.
  let rate = select(vec3f(0.81,0.145,0.73),vec3f(0.36,0.044,0.31),vesper);
  let basis = mat3x3f(across,run,back);
  let u = (dx*basis)*rate;
  let v = (dy*basis)*rate;
  let span = max(dot(u,u),dot(v,v)) * ${SCUTE_SIDE * SCUTE_SIDE}.0;
  let band = 1.0 - smoothstep(2.25,13.0,span);
  var cut = vec4f(0);
  if (band > 0.0) {
    cut = textureSampleGrad(rindMap,rindSampler,vec3f(x,along,z)*rate,u,v) * band;
  }
  let slope = vec2f(dot(u,cut.xyz),dot(v,cut.xyz));
  return vec4f(select(2.15,3.65,vesper)*slope,cut.w,0.026*(1.0-band*band));
}

// Resolve all derivatives before the mirror clip or the inserted jaw charts.
// Compare pigment to its own coarse mip: chips and folds follow the UVs even
// through a joint, and the extra relief disappears before the two LODs cross.
fn skinMaps(f: SkinSurface) -> SkinMaps {
  let fitted = f.uv.x < -4.5;
  let uv = select(f.uv, f.anatomy.xy, fitted);
  let dx = dpdx(uv);
  let dy = dpdy(uv);
  // Mouth and orbit charts have no atlas. In particular a worn tooth
  // must not inherit a height differential from wrapped negative UVs.
  let luma = vec3f(0.24, 0.64, 0.12);
  var albedo: vec3f;
  var orm: vec3f;
  var mapped: vec3f;
  var resolved = 0.0;
  var grain = 0.0;
  var ridge = 0.0;
  var base = 0.0;
  if (fitted || f.uv.x >= 0.0) {
    let size = vec2f(textureDimensions(skinColor));
    let a = dx * size;
    let b = dy * size;
    let footprint = max(dot(a,a),dot(b,b));
    resolved = 1.0 - smoothstep(5.0, 15.0, sqrt(footprint));
    let color = textureSampleGrad(skinColor, tileSampler, uv, dx, dy).rgb;
    // Past mip four the filtered atlas is already the broader sample.
    // Don't fetch a sharper, aliasing shade after the relief fades out.
    var broad = color;
    if (footprint < 256.0) { broad = textureSampleLevel(skinColor, tileSampler, uv, 4.0).rgb; }
    // The cap fan reuses a narrow strip from the parent atlas. Keep its
    // colouring but let the solid, not the collapsing UVs, carry fine wear.
    albedo = select(color, mix(color, broad, 0.52 * resolved), fitted);
    orm = textureSampleGrad(skinORM, tileSampler, uv, dx, dy).rgb;
    mapped = textureSampleGrad(skinNormal, tileSampler, uv, dx, dy).xyz * 2.0 - 1.0;
    base = dot(broad, luma);
    grain = dot(albedo - broad, luma) / (0.04 + base);
    ridge = smoothstep(0.002, 0.085, dot(mapped.xy, mapped.xy)) * (0.56 + 0.44 * resolved);
  }
  let relief = resolved * clamp(grain, -0.75, 0.75);

  let chartWidth = fwidth(vec4f(f.dorsal.xy, f.uv.y, f.dorsal.z));
  let cells = fwidth(select(f.courses.xy, f.anatomy.zw, fitted));
  let plateWidth = fwidth(f.courses.zw);
  var incision = 0.0;
  var crease = 0.0;
  var growth = vec2f(0.0);
  var layers = vec2f(0.0);
  var height = select(grain, 0.0, caldera);
  var unresolved = 0.0;
  let restX = dpdx(f.bindPoint);
  let restY = dpdy(f.bindPoint);
  let hideWidth = sqrt(max(dot(restX,restX),dot(restY,restY)));
  // Interpolate the welded one-ring turns, not a screen-space curvature
  // estimate. A ridge abrades on one side of the fold and traps water on
  // the other; both disappear when the whole profile is subpixel.
  let width = hideWidth * select(1.0,0.60,caldera);
  let margin = smoothstep(vec2f(0.088,0.040),vec2f(0.296,0.224),f.turn.xy - 0.32*f.turn.yx)
             * (1.0 - smoothstep(0.22,0.71,width));
  let crown = margin.x;
  let trough = margin.y;
  let horn = hornCover(f,albedo);
  let side = clamp(f.bindPoint.x, -1.0, 1.0);
  let rise = vec3f(select(-0.31,0.58,vesper)*side, 1.0, -0.29);
  var direction = select(mix(rise,vec3f(0,0.707,0.707),horn), vec3f(-0.39*side,1,0.23), caldera);
  var nail = 0.0;
  var webFold = 0.0;
  var lip = 0.0;
  let palm = max(0.0,-f.dorsal.x);
  if (palm > 0.0 && f.uv.x >= 0.0) {
    let digit = max(0.0,f.grainAxis.w-1.0);
    let overlap = max(0.0,digit-abs(f.courses.x));
    // A serial hinge may cross the smooth upper face of a hook. Only
    // gather a full fold where the surface actually turns inward.
    let base = select(0.21,0.41,caldera);
    webFold = smoothstep(0.10,0.84,overlap) * mix(base,1.0,trough);
    var cap = smoothstep(0.25,0.89,digit);
    if (vesper) {
      // The ivory starts on the stationary cuff before the first hinge.
      let blade = smoothstep(0.08,0.28,albedo.r) * smoothstep(1.7,3.6,${p[wrist + 1]} - f.bindPoint.y);
      cap = max(cap,palm*blade);
    }
    nail = cap * (1.0-webFold);
  }
  let du = dpdx(f.lattice.xyz);
  let dv = dpdy(f.lattice.xyz);
  var hide = vec4f(0);
  var nap = vec2f(0);
  var napAxis = vec3f(0);
  var napFine = 0.0;
  var tilt = vec2f(0);
  var ivory = 0.0;
  var soft = 0.0;
  var flex = vec2f(0);
  if (f.uv.x >= 0.0) {
    // Head and jaw weights normally exclude the dermis tile entirely.
    // Only expose it between the hard banks, while the tucked edge
    // spans pixels. The fitted lids, teeth and shoulder scutes never enter.
    if (caldera && f.bindPoint.y > 16.0 && f.bindPoint.y < 46.0 && f.courses.x != 0.0) {
      flex.x = abs(f.courses.x) * (1.0-horn) * (1.0-smoothstep(0.12,0.29,hideWidth));
    }
    // Relief and finish share the same atlas boundaries.
    ivory = shellIvory(albedo);
    let armor = max(ivory, smoothstep(0.025,0.39,f.dorsal.x));
    let skin = max(flex.x,min(1.0,f.grainAxis.w) * (1.0-armor) * (1.0-nail));
    let limb = f.lattice.w;
    let shade = 1.0 - smoothstep(0.003, select(0.056,0.035,caldera), base);
    hide = vec4f(0,0,skin,skin*shade);
    let stretch = select(f.anatomy.x, max(f.anatomy.w, f.humerus.z), caldera);
    let web = saturate(0.42*limb + 0.63*stretch);
    // Opening a pleat reveals the small overlapping scales inside it,
    // not more of the rigid crust. Keep the roots on both banks attached.
    let gather = f.humerus.w * select(1.0,stretch,caldera);
    soft = max(flex.x,skin * saturate(max(stretch,gather) + palm));
    let depth = skin * (0.82 + 0.18*limb) * (1.0-0.43*ridge) * (1.0-0.62*trough);
    let detail = 1.0 - smoothstep(0.24,0.56,width);
    if (detail * skin > 0.0) {
      // Around a metre per overlapping scale, broader across the basalt.
      let pitch = select(select(1.0/21.0,1.0/37.0,caldera),1.0/26.0,vesper);
      let axis = f.grainAxis.xyz;
      let square = axis*axis;
      let weight = square*square*square;
      let w = weight * inverseSqrt(max(1e-10,dot(weight,weight)));
      let q = f.lattice.xyz;
      let tile = cuticle(q*pitch,du*pitch,dv*pitch,w);
      // A compliant saddle between the sockets, not a coat over the
      // whole animal. Caldera's neck runs forward; the other two rise
      // from the chest. Cut back around the outside of each elbow.
      let p = f.bindPoint;
      let cuff = 33.0 + clamp(1.95*(abs(p.x)-6.5),0.0,8.5);
      var span = min(p.y-cuff,select(66.0,55.0,vesper)-p.y);
      if (caldera) { span = min(min(p.y-24.0,56.0-p.y),min(p.z+31.0,3.0-p.z)); }
      nap.x = skin * detail * smoothstep(0.0,select(4.0,6.0,caldera),span)
            * smoothstep(0.70,0.975,f.grainAxis.w) * (1.0-smoothstep(0.0,0.085,f.dorsal.x));
      if (nap.x > 0.0) {
        // The polished edge is downstream of the scale centre; its
        // sheltered root is on the other bank. Steer the rake around the
        // deltoid and aft across the top instead of following atlas U.
        // Both height and slope are already integrated over the footprint.
        let sweep = clamp(select(0.16*(p.y-44.0),0.079*(p.y-39.0)+0.031*(p.z+12.0),caldera),-0.72,0.72);
        let top = w.y*w.y;
        let lay = vec3f(side*sweep*(1.0-w.x),1.0-top,top+sweep*w.x);
        // The lip spans about three texels in the 512-wide dermis.
        // Lose the extra tilt before losing the broad scale underneath.
        napFine = 1.0 - smoothstep(1.0,3.25,hideWidth*(512.0*pitch));
        nap.y = clamp(1.82*tile.bed.x - 2.08*dot(tile.slope,lay),-1.0,1.0) * (0.5+0.5*napFine);
        // Inverse of the bind sweep, pointing back up the shaft.
        napAxis = vec3f(-lay.x,0.96*lay.y-0.28*lay.z,-0.28*lay.y-0.96*lay.z);
      }
      let bare = detail * depth;
      let overlap = 1.0 - 0.43*web + soft*(0.68 + 0.39*f.turn.z);
      hide = vec4f(tile.bed * vec2f(overlap, 0.41 + 0.72*web) * bare, hide.zw);
      // Transform a height differential, not the interpolated rest
      // normal. Opening a knee stretches its scales and lowers the slope.
      let gradient = tile.slope * (2.87 * bare * overlap);
      tilt = vec2f(dot(du,gradient),dot(dv,gradient));
      let strand = (0.036 + 0.092*web) * hide.y;
      if (caldera) { height += strand; } else { incision += strand; }
    }
    // Transfer lost slope to the broad lobe, even when the fetches drop out.
    unresolved = depth*depth * (0.011 + 0.037*smoothstep(0.075,0.39,width));
  }
  if (fitted) {
    // Resolve pits and growth fronts separately. Fold the missing slopes
    // into the microfacet distribution instead of shimmering at distance.
    let detail = 1.0 - smoothstep(0.24, 0.94, max(cells.x, cells.y));
    let lines = 1.0 - smoothstep(0.86, 3.14, chartWidth.w);
    var knot = 0.0;
    var band = 0.0;
    if (detail > 0.0) { knot = (bwNoise(f.anatomy.zw) - 0.5) * detail; }
    if (lines > 0.0) { band = cos(f.dorsal.z + 2.4*knot) * lines; }
    growth = vec2f(knot, band);
    let depth = select(vec3f(0.024,0.044,0.008), vec3f(0.055,0.135,0.021), caldera);
    height = dot(depth, vec3f(relief, knot, band));
    unresolved = 0.018 * (1.0 - lines*lines) + 0.026 * (1.0 - detail*detail);
  } else if (caldera && f.uv.x >= 0.0) {
    // Both fields are pinned to the rest hide, including the web. Vary
    // their depths, never their phase, as the folds pull apart.
    let p = f.bindPoint;
    let q = vec2f(dot(p,vec3f(0.820,0.193,0.531)), dot(p,vec3f(0.118,0.872,-0.460)));
    let st = p.yz + vec2f(0.23,0.26)*p.zy + vec2f(-0.39,0.18)*abs(p.x);
    let strain = f.humerus.x;
    let glove = f.humerus.y;
    let belly = f.humerus.z;
    let coverage = 1.0 - smoothstep(vec3f(0.15,0.066,0.032), vec3f(0.45,0.19,0.11), vec3f(hideWidth));
    var drift = 0.0;
    var check = 0.0;
    if (hideWidth < 1.35) { drift = (bwNoise(0.64*q) - 0.5) * (1.0 - smoothstep(0.47,1.35,hideWidth)); }
    if (coverage.x > 0.0) { check = (bwNoise(st * vec2f(2.45,0.93) + drift) - 0.5) * coverage.x; }
    let joint = max(f.anatomy.w,belly);
    if (joint * hide.z > 0.0) {
      // The broad upper bank rolls over a narrower shadowed return.
      // Filter the two projections independently at glancing angles.
      let pitch = vec2f(2.43,1.92);
      let band = 1.0 - smoothstep(vec2f(0.73),vec2f(2.53),plateWidth*pitch);
      let phase = pitch*f.courses.zw + vec2f(2.9,-1.6)*drift + vec2f(0.86,0.66)*check;
      let wave = cos(phase);
      let roll = (wave - 0.53*wave*wave + 0.265) * band;
      let arm = f.anatomy.z;
      crease = dot(roll,vec2f(arm,joint-arm)) * hide.z * f.humerus.w;
      // The extensor passes longitudinally through the transverse
      // courses. It stands proud on the stretched side of the carpus.
      let radial = abs(f.anatomy.y + 0.53*drift);
      let cord = 1.0 - smoothstep(0.22,1.79,radial);
      let bank = 1.0 - smoothstep(0.0,0.91,abs(radial-1.98));
      let draw = f.anatomy.x * hide.z * band.x * smoothstep(-0.24,0.24,strain);
      crease = mix(crease,0.88*cord-0.63*bank,draw*(0.31+0.69*max(cord,bank)));
    }

    if (flex.x > 0.0) {
      // Sweep behind the mouth and under the chin, or cup the heavy
      // shoulder above the elbow. The gradient also steers the specular
      // lobe; skinMaps pulls it through the posed surface differential.
      let d = p - jawHinge;
      let cheek = f.courses.x > 0.0;
      let bow = p.z + 12.0;
      let throat = d.z + 0.62*d.y + 0.014*p.x*p.x;
      let cap = p.y - 31.5 - 0.066*bow*bow + 0.31*(abs(p.x)-19.0);
      let across = select(vec3f(0.31*side,1,-0.132*bow),vec3f(0.028*p.x,0.62,1),cheek);
      direction = mix(direction,across,flex.x);
      // A broad roll and two shorter returns that converge at opposite
      // ends. Compact, flat-ended banks: no repeating rings or moving
      // phase. Compression deepens the tuck, tension draws it flat.
      let q = select(cap,throat,cheek) + 0.53*drift + 0.16*check;
      let fan = clamp(select(0.13*(bow+1.0),0.15*d.y,cheek),-1.0,1.0);
      let u = (q + vec3f(2.67+0.8*fan,-0.37,-3.81+1.1*fan)) * vec3f(0.73,0.51,0.55);
      let bell = max(vec3f(0),1.0-u*u);
      let taper = vec3f(0.61,1,0.63) + fan*vec3f(0.26,-0.15,-0.23);
      let pull = mix(f.courses.y,f.turn.z,0.24);
      flex.y = dot(bell*bell*(2.88*u-0.21),taper) * gatherHide(pull) * flex.x;
      height += 0.29*flex.y;
    }
    // Pitting across the plates; finer, long splits down the wearing
    // face of the claw. Below pixel scale only their slope variance remains.
    var pit = 0.0;
    var split = 0.0;
    let crust = 1.0 - smoothstep(0.12,0.76,soft);
    if (coverage.y * crust > 0.0) { pit = (bwNoise(5.3*q + 0.83*check) - 0.5) * coverage.y * crust; }
    if (coverage.z * crust > 0.0 && nail < 1.0) {
      let cut = vec2f(p.x + 0.19*p.y - 0.12*p.z, p.y + 0.41*p.z);
      split = (bwNoise(cut * vec2f(8.6,1.72) + drift) - 0.5) * coverage.z * (1.0-nail) * crust;
    }
    // Keep the quenched rock rough inside a flue too. A narrow fault
    // breaks through the block; the hot interior inherits that same cut.
    let field = 0.82*drift + 0.53*check + 0.26*pit;
    let fault = 1.0 - smoothstep(0.012, 0.105 + 0.30*hideWidth, abs(field));
    let splitRock = mix(0.26, fault, coverage.x) * (0.71 + 0.58*check);
    layers = vec2f(field, splitRock);
    let weather = (0.33*drift + 0.42*check)*(1.0-0.70*soft) + 0.61*pit + (0.29 + 0.57*glove)*split;
    growth.x = weather;
    if (horn > 0.0) {
      // Sections through the two jaw hooks about (Y=34,Z=-39). Remove
      // the lateral bow and changing radius before cutting axial fibres.
      // The growth checks are transverse, farther apart on the outer arc.
      let hook = vec2f(-p.z-39.0,p.y-34.0);
      let a = atan2(hook.y,hook.x);
      let radius = length(hook);
      // The two tusks are asymmetric by over a metre. Fit X and radius
      // to each polar section separately, including its tangent for GGX.
      let root = select(vec2f(7.44,3.53),vec2f(8.08,4.90),side > 0.0);
      let rise = select(vec2f(-0.81,1.25),vec2f(-1.20,1.72),side > 0.0);
      let bow = select(vec2f(-1.21,0.83),vec2f(-2.34,0.41),side > 0.0);
      let radial = vec2f(abs(p.x),radius) - (root + a*(rise + a*bow));
      let slope = rise + 2.0*a*bow;
      let tangent = vec3f(side*slope.x,hook + vec2f(hook.y,-hook.x)*(slope.y/max(radius,1.2)));
      direction = mix(direction,normalize(tangent),horn);
      let span = hideWidth * max(1.0,4.4/max(radius,1.2));
      let detail = 1.0 - smoothstep(vec3f(0.048,0.12,0.15),vec3f(0.17,0.36,0.41),vec3f(span));
      var strand = 0.0;
      if (detail.y > 0.0) {
        strand = (bwNoise(radial*vec2f(1.77,1.45) + vec2f(0.26,-0.17)*a) - 0.5) * detail.y;
      }
      if (detail.x > 0.0) {
        strand += (bwNoise(radial*vec2f(4.86,4.01) + vec2f(0.29,-0.56)*a) - 0.5) * (0.46*detail.x);
      }
      let roll = cos(a*(25.0 + 3.25*a) + 0.82*radial.x + 1.43*drift);
      growth.x = mix(weather,0.19*weather + 1.12*strand,horn);
      growth.y = horn * detail.z * (roll - 0.49*roll*roll + 0.245);
    }
    height += 0.014*relief + 0.059*growth.x + 0.017*growth.y + 0.19*crease
            - 0.041*splitRock*(1.0-belly)*(1.0-horn);
    unresolved += dot(1.0 - coverage*coverage, vec3f(0.015,0.021*crust,(0.009+0.018*glove)*(1.0-nail)*crust));
  } else if (!caldera && f.uv.x >= 0.0) {
    // A coarser fracture interrupts several lamellae at a time. Resolve
    // the thinner overlapping fronts separately from the scar underneath;
    // beyond Nyquist they broaden the lobe rather than turning into moire.
    let st = f.courses.zw;
    let pixel = max(plateWidth.x, plateWidth.y);
    let block = 1.0 - smoothstep(0.51, 1.42, pixel);
    let grainWidth = 1.0 - smoothstep(0.12, 0.38, pixel);
    let line = 1.0 - smoothstep(0.078, 0.23, pixel);
    var flake = 0.0;
    if (block > 0.0) { flake = (bwNoise(st * vec2f(0.61, 0.86)) - 0.5) * block; }
    var score = 0.0;
    if (grainWidth > 0.0) {
      score = (bwNoise(st * vec2f(2.74, 1.43) + 0.96*flake) - 0.5) * grainWidth;
    }
    var lamella = 0.0;
    var wear = flake + 0.62*score;
    if (vesper && line > 0.0) {
      let front = cos(12.8*st.y + 4.8*flake + 1.7*score);
      lamella = line * (front - 0.42*front*front + 0.21);
    } else if (line > 0.0) {
      // Mineral islands grow at unequal rates. Only the exposed edge of
      // a tablet catches light; a complete stripe across the shoulder
      // would run through several independent plates and their hinges.
      let run = vec2f(st.x + 0.42*f.lattice.z, st.y + 0.39*f.lattice.x);
      let cleave = bwNoise(run*vec2f(1.47,3.85) + vec2f(0.64*score, 1.7*flake)) - 0.5;
      let lip = 1.0 - smoothstep(0.026, 0.13 + 0.75*pixel, abs(cleave + 0.28*score));
      let remnant = smoothstep(-0.32, 0.27, 0.79*flake - score + 0.31*relief);
      lamella = line * (0.66*cleave + (0.23 - lip) * (0.34 + 0.62*remnant));
      wear += line * (0.38*cleave - 0.13*lip*remnant);
    }
    let bare = smoothstep(0.08, 0.85, f.anatomy.x) * (1.0 - ivory);
    layers = vec2f(wear, lamella * (1.0 - 0.82*hide.z)) * (1.0 - 0.80*bare);
    if (horn > 0.0) {
      // Subtract the centreline of the swept horn in planes of constant
      // (Y+Z). Fibres follow the outward bow and return instead of cutting
      // across the shaft. Worn growth checks cross them at longer intervals.
      let u = f.anatomy.w;
      let spine = vec2f(4.44,5.17) + u * (vec2f(1.89,-1.10)
                + u * (vec2f(9.66,-7.77) + u * vec2f(-10.12,8.52)));
      let radial = vec2f(abs(f.bindPoint.x), f.bindPoint.y - f.bindPoint.z - 56.0) - spine;
      var fibre = 0.0;
      if (hideWidth < 0.35) {
        fibre = (bwNoise(radial * vec2f(2.8,1.95) + vec2f(1.7,-1.4)*u) - 0.5)
              * (1.0 - smoothstep(0.095,0.35,hideWidth));
      }
      let course = cos(u*(66.0+14.0*u) + 1.8*fibre + 0.81*radial.y);
      let check = (course - 0.55*course*course + 0.275) * (1.0 - smoothstep(0.19,0.54,hideWidth));
      layers = mix(layers, vec2f(fibre, check), horn);
    }
    incision += dot(layers, mix(vec2f(0.074,0.009), vec2f(0.105,0.034), horn));
    if (!vesper && f.dorsal.x > 0.42) {
      // Only the raised lip (not the teal pleat) rolls into the socket.
      incision += 0.093 * smoothstep(0.42,0.88,f.dorsal.x) * block;
    }
    if (f.humerus.w * hide.z > 0.0 && hideWidth < 0.56) {
      // Shorter oblique courses under the arm and between the plates.
      let run = f.bindPoint.y - 0.47*abs(f.bindPoint.x) + 0.32*f.bindPoint.z;
      let wave = cos(3.68*run + 2.6*flake + 0.83*score);
      crease = (wave - 0.47*wave*wave + 0.235) * f.humerus.w * hide.z
             * (1.0 - smoothstep(0.19,0.56,hideWidth));
      incision += 0.092*crease;
    }
    unresolved += 0.011*(1.0 - grainWidth*grainWidth) + 0.006*(1.0 - line*line);

    // Long checks between Vesper's tendons; shorter, raked ones across
    // Nacre's web. Break the grooves before they turn into continuous ribs.
    let armWidth = max(cells.x, cells.y);
    let detail = 1.0 - smoothstep(0.105, 0.32, armWidth);
    unresolved += 0.016 * bare * (1.0 - detail*detail);
    if (detail * bare > 0.0) {
      let arm = f.courses.xy;
      let weave = select(vec2f(0.76*arm.x, 1.36*arm.y + 0.54*arm.x), vec2f(1.7,0.47)*arm, vesper);
      let check = bwNoise(vec2f(arm.y, -arm.x) * vec2f(0.93,0.79)) - 0.5;
      let course = bwNoise(weave + 0.52*check) - 0.5;
      let split = (1.0 - smoothstep(0.0, 0.105 + 0.42*armWidth, abs(course)))
                * smoothstep(-0.26, 0.12, check);
      growth = bare * detail * vec2f(split, smoothstep(0.04, 0.31, abs(course)));
      incision += dot(growth, vec2f(-0.046, 0.018));
    }
  } else if (f.uv.x < -0.5 && f.uv.x > -0.875) {
    let q = f.dorsal.xy / toothHeight;
    let pixel = max(chartWidth.x, chartWidth.y) / toothHeight;
    let loose = 1.0 - smoothstep(0.06, 0.58, f.dorsal.z);
    let fine = 1.0 - smoothstep(0.09, 0.44, pixel);
    let grain = (bwNoise(vec2f(2.61, 1.93) * q) - 0.5) * fine;
    let wave = cos(8.9*q.y + 1.12*abs(q.x) + 1.87*grain);
    let roll = (wave - 0.37*wave*wave + 0.185) * fine * (0.37 + 0.63*loose);
    // The two lips converge into a pleated pocket in the cheek.
    // The palate tucks under; the more mobile tongue catches light
    // along the lower bank as it unrolls.
    let lateral = f.uv.y;
    let slit = q.y - 1.61 + 0.14*grain - 0.27*lateral;
    let edge = abs(slit) + 1.9*lateral*lateral;
    let recess = 1.0 - smoothstep(0.22, 1.06 + 0.4*pixel, edge);
    let lip = 1.0 - smoothstep(0.04, 0.29 + 0.35*pixel, abs(edge - 0.94));
    growth = vec2f(recess, lip);
    layers = vec2f(roll, grain);
    height = toothHeight * (0.051*roll + 0.064*grain + 0.049*lip - 0.081*recess);
  } else if (f.uv.x < -0.5 && f.uv.x > -1.5 && max(chartWidth.x,chartWidth.y) < 1.1*toothHeight) {
    let st = f.dorsal.xy;
    let pixel = max(chartWidth.x, chartWidth.y) / toothHeight;
    // Follow the inward and aft lean of the crowns above their buried
    // bases. The offset varies across the sloping fan, not with gape.
    let rise = clamp(f.dorsal.z + 0.45, 0.0, 0.6);
    let radius = socketRadius(st + vec2f(0.047*sign(st.x),0.14) * (rise*toothHeight));
    let seat = 1.0 - smoothstep(0.20, 0.32 + 0.24*pixel, radius);
    let cuff = (1.0 - smoothstep(0.0, 0.18, abs(radius-0.35))) * (1.0 - smoothstep(0.14,0.53,pixel));
    let q = st / toothHeight;
    var flesh = 0.0;
    if (pixel < 0.51) { flesh = (bwNoise(q * vec2f(2.3,1.65)) - 0.5) * (1.0 - smoothstep(0.17,0.51,pixel)); }
    // The inner folds flatten under tension. Keep their roots fixed
    // across the fan triangles and the outer, tooth-bearing ridge firm.
    let wave = cos((q.y + 0.29*abs(q.x)) * 8.7 + 2.3*flesh);
    let pleat = (wave - 0.43*wave*wave + 0.215) * (1.0 - smoothstep(0.13,0.39,pixel))
              * smoothstep(0.33,0.64,radius) * (1.0 - smoothstep(0.67,0.93,f.uv.y))
              * (1.0 - 0.56*f.dorsal.w);
    growth = vec2f(seat * (1.0 - smoothstep(0.4,1.1,pixel)), cuff);
    layers = vec2f(pleat, flesh);
    height = toothHeight * (dot(growth, vec2f(-0.065, 0.052)) + dot(layers,vec2f(0.029,0.036)));
  } else if (f.uv.x < -1.5 && f.uv.x > -2.5) {
    // Keep the fluting on the recurved crown. The worn end and
    // unresolved teeth stay smooth.
    let pixel = max(chartWidth.x, chartWidth.y) / toothHeight;
    let detail = (1.0 - smoothstep(0.041,0.17,pixel)) * (1.0 - smoothstep(0.58,0.92,f.uv.y));
    if (detail > 0.0) {
      let t = f.uv.y;
      let hook = vec2f(sign(f.dorsal.x) * (0.13*t - 0.043) * t, (0.26*t - 0.043)*f.dorsal.z);
      let st = f.dorsal.xy / toothHeight + hook;
      let flute = bwNoise(st * 8.1) - 0.5;
      let craze = bwNoise(st * 23.6 + 1.14*t) - 0.5;
      growth.x = detail * (flute + 0.44*craze);
      height = 0.029 * toothHeight * growth.x;
    }
    // Saliva climbs the flutes. Resolve the curved wet return as relief
    // while the collar spans pixels; retain its area on a smaller crown.
    let rise = f.dorsal.z + 0.114*growth.x - 0.061*f.anatomy.x;
    let aa = max(0.008, 0.45*chartWidth.w);
    growth.y = saturate((min(rise+aa,0.26) - max(rise-aa,0.046)) / (2.0*aa));
    height += 0.057*toothHeight * (1.0 - smoothstep(0.041-aa,0.21+aa,rise))
              * (1.0 - smoothstep(0.12,0.34,aa));
  }

  var hit: Spall;
  let scarred = pose.scars[0].site.w > 0.0 && (fitted || f.uv.x >= 0.0);
  if (scarred) {
    hit = fractures(f.bindPoint, hideWidth, relief + select(layers.x, growth.x, fitted) + 0.54*hide.x, f.turn.z);
    nap.x *= 1.0 - saturate(8.0*(hit.edge + hit.split + hit.dust + hit.soot));
  }
  if (nap.x > 0.0) {
    direction = mix(direction,napAxis,0.59*nap.x);
    tilt *= 1.0 + nap.x*(0.47-0.24*f.turn.z)*napFine;
    unresolved += 0.013*nap.x*(1.0-napFine*napFine);
  }
  var section = vec4f(0);
  var front = 0.0;
  if (fitted || f.uv.x >= 0.0) {
    // The flexing gusset carries the folded dermis, not a second crust
    // of rigid scales. Keep the hard cap on the nails and fitted plates.
    section = rindSection(f,du,dv,margin,nail,horn,soft,&front);
    let bevel = (0.038*crown - 0.061*trough) * (1.0 - 0.57*ridge) + (0.017 + 0.029*crown)*front;
    if (caldera || fitted) { height += bevel * select(1.0,1.62,caldera); }
    else { incision += bevel; }
  }
  if (palm > 0.0 && f.uv.x >= 0.0) {
    let p = f.bindPoint;
    let wrist = select(vec3f(${p[leftWrist]},${p[leftWrist + 1]},${p[leftWrist + 2]}),
                       vec3f(${p[wrist]},${p[wrist + 1]},${p[wrist + 2]}),p.x > 0.0);
    let d = p - wrist;
    if (nail > 0.0) {
      // Keep coarse pits but replace fine isotropic spalling by fibres.
      var nailAxis: vec3f;
      let fibre = clawGrain(d,side,restX,restY,&nailAxis);
      direction = mix(direction,nailAxis,nail);
      section = section*(1.0 - 0.54*nail) + fibre*nail;
      if (vesper && hideWidth < 0.39) {
        // Shallow transverse checks interrupt the bundles. The high
        // bank and the bed feed the same wear and rain model as scutes.
        let s = -d.y - 0.25*(side*d.x - d.z);
        let roll = cos(s*(3.1 + 0.061*s) + 1.1*fibre.z + 1.5*layers.x);
        let band = nail * smoothstep(0.06,0.21,albedo.r) * (1.0-smoothstep(0.14,0.39,hideWidth));
        let check = band * (roll - 0.54*roll*roll + 0.27);
        front += 0.78*check;
        incision += 0.031*check;
      }
    }
    // A taut bank unrolls; on the other side diagonal compression selects
    // one of two fixed pleats. Never scroll their phase with the pose.
    let gather = gatherHide(-f.dorsal.y);
    let collar = 1.0 - smoothstep(0.12,0.39,hideWidth);
    let fine = 1.0 - smoothstep(0.064,0.21,hideWidth);
    let bed = palm * (1.0-nail);
    let pinch = webFold * (0.25 + 0.43*gather) * collar;
    var pleat = 0.0;
    if (bed * fine > 0.0) {
      let shear = clamp(1.65*f.courses.y,-1.0,1.0);
      let across = sign(p.x)*d.x;
      let run = dot(d,select(vec3f(0,-1,-0.28),vec3f(0,-0.64,-0.77),caldera));
      let phase = vec2f(7.2,9.3)*run + vec2f(2.3,-3.1)*across + 3.6*layers.x;
      let wave = cos(phase);
      let roll = dot(wave - 0.44*wave*wave + 0.22,vec2f(0.5+0.5*shear,0.5-0.5*shear));
      pleat = bed * fine * roll * (0.15 + 0.49*gather + 0.21*abs(shear));
    }
    let depth = 0.056*pleat - 0.113*pinch;
    if (caldera) { height += depth; } else { incision += depth; }
    crease = crease*(1.0-0.48*palm) + 0.53*pleat - pinch;
  }
  if (f.uv.x >= 0.0 && f.grainAxis.w < 0.99) {
    // Continue the wet edge onto the actual split in the outer hide.
    // Caldera's incision climbs behind the tusks (maw.py), which must
    // stay dry. Behind the cut a separate web bunches under the chin.
    let d = (f.bindPoint - jawHinge) / toothHeight;
    let head = 1.0 - f.grainAxis.w;
    let pixel = hideWidth / toothHeight;
    let forward = -d.z;
    let reach = select(select(18.5,41.55,caldera),8.2,vesper);
    let edge = smoothstep(-0.42,0.65,forward) * smoothstep(-0.34,0.0,(reach+f.bindPoint.z)/toothHeight);
    var cut = d.y - lipSlope*d.z;
    if (caldera) {
      cut -= saturate((abs(f.bindPoint.x)-3.62)/1.4) * clamp((-f.bindPoint.z-36.0)*1.42,0.0,10.0) / toothHeight;
    }
    // The enamel is recessed by up to a whole tooth length at the
    // snout. Continue its scalloped sockets out across the labial scales
    // so the margin still reads in profile when the palate is hidden.
    var pad = 0.0;
    let mouth = head * edge * (1.0 - horn) * (1.0 - smoothstep(0.47,1.18,pixel));
    if (mouth > 0.0 && abs(cut) < 1.12 && pixel < 0.49) {
      let station = dentalCourse(forward + select(0.0,0.33,cut < 0.0));
      let bank = 1.0 - smoothstep(2.56,3.33,abs(station-2.5));
      let wave = cos(6.283185*station + 0.83*relief);
      pad = bank * (0.46 + 0.54*wave) * (1.0 - smoothstep(0.14,0.49,pixel));
    }
    let line = abs(cut) + 0.073*relief;
    lip = mouth * (1.0 - smoothstep(0.065 + 0.12*pad,0.74 + 0.12*pixel + 0.26*pad,line));
    let web = head * smoothstep(0.7,2.1,-cut) * (1.0 - smoothstep(1.8,4.2,abs(d.x)))
            * (1.0 - smoothstep(1.2,4.4,abs(forward))) * (1.0 - smoothstep(0.18,0.59,pixel));
    var fold = 0.0;
    if (web > 0.0) {
      let run = forward + 0.24*d.y - 0.16*abs(d.x);
      let wave = cos(4.47*run + 1.8*layers.x + 0.91*relief);
      fold = web * (wave - 0.46*wave*wave + 0.23) * (0.31 + 0.91*gapeSin());
      crease += fold;
    }
    // The padded bank stands proud of the scales before tucking
    // into the incision. Its return catches light on the opposite side.
    let roll = toothHeight * (0.087*fold + lip*(0.32 + 0.095*pad - 0.40*lip));
    if (caldera) { height += roll; } else { incision += roll; }
    lip = select(lip,-lip,cut < 0.0);
  }
  unresolved += section.w;
  if (scarred) {
    let fracture = 0.099*hit.edge - 0.055*hit.burnish - 0.21*hit.split - 0.044*hit.soot;
    if (caldera || fitted) { height += fracture; } else { incision += fracture; }
  }

  let n = normalize(f.n);
  let sx = cross(dpdy(f.p), n);
  let sy = cross(n, dpdx(f.p));
  let area = dot(dpdx(f.p), sx);
  let inv = sign(area) / max(abs(area), 1e-6);
  let dh = vec2f(dpdx(height), dpdy(height));
  let cutSlope = vec2f(dpdx(incision), dpdy(incision));
  // Short mip normals represent unresolved slopes, not a polished surface.
  let span = fwidth(n);
  let lost = max(0.0, 0.98 - dot(mapped, mapped));
  let variance = min(0.075, 0.12 * lost + 0.09 * dot(span, span)) + unresolved;
  let face = cross(dpdx(f.p), dpdy(f.p));
  let facet = face * (sign(dot(face, n)) * inverseSqrt(max(1e-18, dot(face,face))));
  if (!fitted && f.uv.x < -0.5) {
    // The mouth uses geometric differentials; the cornea and lid
    // evaluate their own material frames.
    var normal = n;
    if (f.uv.x > -2.5) {
      let bump = (sx*dh.x + sy*dh.y) * inv;
      normal = normalize(n - bump * inverseSqrt(1.0 + 3.0*dot(bump,bump)));
    }
    return SkinMaps(albedo, orm, normal, relief, ridge, variance, chartWidth, facet, vec4f(growth, layers),
                    hit, hide, nap, margin, vec3f(0), 0.0, 0.0, 0.0, flex, 0.0, 0.0, ivory, horn);
  }
  // Limit the local gradient independently of the atlas. A saturated
  // fold must not erase every grain of rock crossing its shoulder.
  let grit = (sx*section.x + sy*section.y) * inv;
  let tooth = grit * inverseSqrt(1.0 + 2.8*dot(grit,grit));
  if (fitted) {
    // The loft tangent circles each ring, not the atlas cut. Pull the
    // sampled slopes back through its UV Jacobian, then add the new relief
    // in metres. A collapsed projection loses slope on that axis only.
    let metre = select(26.0, 40.0, caldera);
    let slopeUV = mapped.xy * (metre / max(0.46, mapped.z));
    let d = vec2f(dot(dx, slopeUV), dot(dy, slopeUV)) - dh;
    let bump = (sx*d.x + sy*d.y) * inv;
    let limit = select(7.5, 2.5, caldera);
    let normal = normalize(n + bump * inverseSqrt(1.0 + limit * dot(bump, bump)) - tooth);
    return SkinMaps(albedo, orm, normal, relief, ridge, variance, chartWidth, facet, vec4f(growth, layers),
                    hit, hide, nap, margin, cross(n,f.tangent.xyz), section.z, front, 0.0, flex, 0.0, 0.0, ivory, horn);
  }
  let t = normalize(f.tangent.xyz - n * dot(n, f.tangent.xyz));
  let b = cross(n, t) * sign(f.tangent.w);
  var strength = 0.014 * resolved;
  var slopeLimit = 56.0;
  var slopes = mapped.xy;
  if (caldera) {
    strength = 1.0;
    slopeLimit = 4.0 - 2.0 * max(f.anatomy.w,f.humerus.z)*hide.z;
    slopes = (f.dorsal.zw * mapped.x + vec2f(0.0, abs(f.tangent.w)*mapped.y))
           * (1.0 - 0.46*horn*(1.0-crown));
  }
  let reliefSlope = dh * strength + select(vec2f(0), tilt, caldera);
  let bump = (sx * reliefSlope.x + sy * reliefSlope.y) * inv;
  // Compose in slope space. A short filtered atlas normal must not
  // amplify all the independent metre-scale gradients on top of it.
  let scale = (1.0 + 0.48 * resolved * (1.0 - ridge)) / max(0.46, mapped.z);
  var axis = n + (t * slopes.x + b * slopes.y) * scale;
  if (!caldera) {
    // Express the metre-scale cut on the moving surface, not in atlas
    // texels. Cap its slope separately from the baked pigment relief.
    let cut = (sx*(cutSlope.x + tilt.x) + sy*(cutSlope.y + tilt.y)) * inv;
    axis -= cut * inverseSqrt(1.0 + 3.4*dot(cut,cut));
  }
  let normal = normalize(axis - bump * inverseSqrt(1.0 + slopeLimit * dot(bump, bump)) - tooth);
  // Pull the longitudinal coordinate back onto the moving tangent plane.
  // Degenerate projections tend to an isotropic return, not a UV seam.
  let along = (sx * dot(restX,direction) + sy * dot(restY,direction)) * inv;
  let run = along * inverseSqrt(0.10 + dot(along,along));
  return SkinMaps(albedo, orm, normal, relief, ridge, variance, chartWidth, facet, vec4f(growth, layers),
                  hit, hide, nap, margin, run, section.z, front, crease, flex, nail, lip, ivory, horn);
}

// The shared light model takes a scalar GGX width. Project the two slope
// variances into the plane of incidence: broad across a longitudinal check,
// narrow looking down it. The isotropic footprint remains at normal incidence.
fn fibreLobe(tex: SkinMaps, n: vec3f, v: vec3f, rough: f32, strength: f32) -> f32 {
  let longitudinal = dot(v, tex.grain);
  let transverse = dot(v, cross(n,tex.grain));
  let stretch = strength * (transverse*transverse - longitudinal*longitudinal);
  return sqrt(rough * rough * (1.0 + stretch) + tex.variance);
}

fn orbitFrame(p: vec3f) -> mat3x3f {
  let head = pose.bones[${Bone.Head}];
  let side = sign(dot(p - head[3].xyz, head[0].xyz));
  return mat3x3f(head[0].xyz, head[1].xyz, head[2].xyz) * orbitBasis(side);
}

// Integrate a slit across the pixel instead of feathering both axes by
// its narrowest radius. Clip the long interval, then use its RMS chord.
fn orbitDisc(p: vec2f, axes: vec2f, pixel: vec2f) -> f32 {
  let q = abs(p) / axes;
  let h = pixel * 0.5 / axes;
  let a = select(q, q.yx, axes.x > axes.y);
  let b = select(h, h.yx, axes.x > axes.y);
  let lo = max(-1.0, a.y - b.y);
  let hi = min(1.0, a.y + b.y);
  let span = max(0.0, hi - lo);
  let mid = 0.5 * (lo + hi);
  let chord = sqrt(saturate(1.0 - mid*mid - span*span/12.0));
  let dx = max(b.x, mid * span * 0.5 / max(chord, 0.001));
  let overlap = min(chord, a.x + dx) - max(-chord, a.x - dx);
  return saturate(overlap / (2.0 * dx)) * saturate(span / (2.0 * b.y));
}

// Follow the same contraction as the lids. The membrane leaves its nasal
// pocket on the last part of the draw, not continuously while firing.
// Impact ages come from the recorded cuts, never the previous rendered pose.
fn thirdLid(guard: f32, xy: vec2f, pixel: vec2f) -> vec2f {
  let resolved = 1.0 - smoothstep(0.32,0.84,max(pixel.x,pixel.y));
  if (resolved == 0.0) { return vec2f(0); }
  let draw = smoothstep(0.73,0.87,pose.charge) * (1.0 - smoothstep(0.88,1.0,pose.charge));
  let brace = smoothstep(0.12,0.31,guard);
  var sweep = brace * max(draw, 0.21 * smoothstep(0.31,0.70,gapeSin()));
  for (var i = 0; i < ${SCUTE_LIMIT}; i++) {
    if (pose.scars[i].site.w == 0.0) { break; }
    let load = pose.scars[i].history;
    let age = g.eye.w - load.y;
    let recoil = smoothstep(0.0,0.054,age) * (1.0 - smoothstep(0.069,0.205,age));
    sweep = max(sweep,recoil * smoothstep(0.12,0.38,load.x));
  }
  if (sweep == 0.0) { return vec2f(0); }
  let front = mix(-1.17,1.23,sweep) - xy.y*(0.12 + 0.23*xy.y);
  let halfWidth = 0.029 + 0.52*pixel.x/aspect + 0.12*pixel.y;
  // Integrate the thick leading hem separately. It pushes a bow of
  // liquid in front of the scattering sheet, even over the dark pupil.
  let behind = front - xy.x;
  let veil = smoothstep(-halfWidth,halfWidth,behind);
  let hem = smoothstep(-halfWidth,halfWidth,behind+0.041)
          - smoothstep(-halfWidth,halfWidth,behind-0.041);
  return resolved * vec2f(veil,hem);
}

// Ray clearance past the two banks, in aperture half-heights. Axial
// offsets from the pole measured at the loft crests: Caldera's brow
// projects past the pole; Nacre's overhang is at the temple instead.
// Use the same opening for a beam and for the reflected vault.
fn orbitWindow(xy: vec2f, sag: f32, guard: f32, ray: vec3f, cone: f32) -> f32 {
  let upper = select(select(vec2f(1.26,-0.39),vec2f(1.51,0.51),caldera),vec2f(1.25,-0.18),vesper);
  let lower = select(select(-0.04,-0.18,caldera),-0.29,vesper);
  // Don't extend the far bank behind the receiver: a recessed lower
  // lid cannot screen an upward ray, even at grazing incidence.
  let brow = (upper.x - 0.79*guard - xy.y)*ray.z - (sag + upper.y + 0.31*guard)*max(0.0,ray.y);
  let bag = (1.09 - 0.61*guard + xy.y)*ray.z + (sag + lower + 0.21*guard)*min(0.0,ray.y);
  let temple = select(0.32,0.07,vesper || caldera) * max(0.0,ray.x);
  let clear = min(min(brow,bag),ray.z - temple);
  return smoothstep(-0.06-cone,0.09+cone,clear);
}

// Let every opaque chart converge before the shared lighting and air
// column. Otherwise shader inlining replicates both for each chart.
struct SkinFinish {
  normal: vec3f,
  pigment: vec3f,
  rough: f32,
  metal: f32,
  emission: vec3f,
  occlusion: f32,
  film: vec2f, // unbroken surface, fraction wetted
}

struct TearLine {
  frame: mat3x3f,
  edge: vec3f,
  lower: f32,
  aa: f32,
  runs: f32,
}

fn tearLine(f: SkinSurface, tex: SkinMaps) -> TearLine {
  let xy = f.dorsal.xy;
  let aa = max(0.006, 0.46 * tex.chartWidth.z);
  let frame = orbitFrame(f.p);
  let lower = 1.0 - smoothstep(-0.45, 0.19, f.dorsal.w);
  // One broken meniscus on both sides of the chart boundary. Pin its
  // interruptions to the moving tissue, not the refracted image.
  let detail = 1.0 - smoothstep(0.079,0.29,max(tex.chartWidth.x,tex.chartWidth.y));
  var runs = 0.0;
  if (detail > 0.0) {
    runs = (bwNoise(6.8*f.anatomy.xy + vec2f(sign(f.bindPoint.x),1.7)) - 0.5) * detail;
  }
  let edge = frame[0] * (xy.x / aspect) + frame[1] * xy.y;
  return TearLine(frame,edge,lower,aa,runs);
}

fn lidFinish(f: SkinSurface, tex: SkinMaps, n: vec3f, v: vec3f, tear: TearLine) -> SkinFinish {
  let band = f.uv.y;
  let guard = f.dorsal.z;
  let rain = g.climate.z;
  let aa = tear.aa;
  let lower = tear.lower;
  let runs = tear.runs;
  // Coverage of the waterline and its recess are separate. As the
  // upper fold stretches it draws a thinner film than the lower trough.
  let lip = (0.059 + 0.088 * lower + 0.018 * rain - 0.025 * guard) * (1.0 + 1.28*runs);
  let wet = saturate((min(band + aa, 1.0 + lip) - max(band - aa, 1.0)) / (2.0 * aa));
  let seam = abs(band - (1.136 + 0.025 * lower + 0.073*runs));
  let fold = (1.0 - smoothstep(0.0, 0.087 + aa, seam)) * min(1.0, 0.087 / aa);
  let root = smoothstep(1.05, 1.32, band);
  // Small overlapping shields along the tarsus. A split pinches the
  // film, shading the trough but leaving the crest free to reflect.
  let pitch = 3.65 * aspect;
  let span = pitch * tex.chartWidth.x;
  let row = (1.0 - smoothstep(0.37,1.04,span)) * (1.0 - smoothstep(1.26,1.49,band))
          * (1.0 - smoothstep(0.62,0.99,abs(f.anatomy.x)));
  let tile = fract(pitch*f.anatomy.x + 0.45*runs + band*(1.63 - 2.24*lower)) - 0.5;
  let split = row * smoothstep(0.28,0.5,abs(tile));
  // Concave tear meniscus: from near axial at the globe to facing
  // inward at the bank. Use the centre of the visible wet interval;
  // the two steep tissue normals reverse within a single play pixel.
  let arc = (max(0.0,band-aa-1.0) + min(lip,band+aa-1.0)) / lip;
  let film = tear.frame[2] - tear.edge * (0.05 + 0.51*arc + 0.35*runs);
  let bank = mix(n, tex.facet, 0.61*guard) + tear.edge*(0.24*runs*root);
  let axis = mix(bank, film, wet) + tear.frame[0]*(0.78*row*tile);
  let normal = normalize(axis + v * max(0.0, 0.001 - dot(axis,v)));
  var cheek = vec3f(0.031,0.043,0.060);
  if (caldera) {
    let tarsus = (0.32 + 0.68*lower) * (1.0 - split) * (1.0 - fold);
    cheek = mix(vec3f(0.045,0.024,0.016),vec3f(0.157,0.088,0.047),tarsus);
  }
  if (!vesper && !caldera) { cheek = vec3f(0.085,0.106,0.119); }
  // The pale tarsal roll shows through the lower waterline. It breaks
  // into darker, dry islands towards the canthi, not an iris outline.
  let lining = mix(vec3f(0.129,0.041,0.026),vec3f(0.35,0.212,0.112),lower);
  let slick = wet * (1.0 - 0.67*split);
  let tissue = mix(cheek, lining, slick * saturate(0.41 + 0.51*lower + runs));
  let skirt = smoothstep(1.39-aa,1.54+aa,band) * (1.0 - 0.54*lower);
  let shade = (0.35 + 0.79 * root + 0.49*slick) * (1.0 - 0.76 * fold) * (1.0 + 0.68*runs);
  let rough = mix(0.65 - 0.16 * rain, 0.095, slick * saturate(0.94 + runs + 0.15*rain));
  let cover = max(0.68*fold + 0.43*skirt, 0.62*split);
  return SkinFinish(normal,tissue*shade,rough,0.0,vec3f(0),cover,vec2f(0));
}

fn orbitSurface(f: SkinSurface, tex: SkinMaps, n: vec3f, v: vec3f, tear: TearLine) -> BwScene {
  let xy = f.dorsal.xy;
  let band = f.uv.y;
  let guard = f.dorsal.z;
  let rain = g.climate.z;
  let aa = tear.aa;
  let lower = tear.lower;
  let runs = tear.runs;
  let frame = tear.frame;
  let edge = tear.edge;

  // Trace air -> aqueous humour to the iris plane, in aperture half-heights.
  // The chamber thins with the fitted dome's sag, not with the lid pinch.
  let lift = globe.z / globe.y;
  let dome = domeHeight(xy);
  let r3 = band * band * band;
  let cap = cornealCap(xy);
  let sag = lift * (0.925 * (1.0 - dome) + 0.062 * r3 * r3) - cap.z;
  // The analytic dome stays convex as the exposed patch shrinks. Retain
  // the measured hollow at the limbus, then turn the film up into the lid.
  let slope = vec2f(0.88 * xy.x / aspect, vertical * xy.y);
  let scale = vec2f(aspect, 1.0);
  let pixel = clamp(0.78 * tex.chartWidth.xy * scale, vec2f(0.006), vec2f(8.0));
  let width = max(pixel.x, pixel.y);
  let membrane = thirdLid(guard,xy,pixel);
  let bow = vec2f(1.0/aspect, 0.12 + 0.46*xy.y) * (0.56*membrane.y);
  let lens = frame * normalize(vec3f(slope * (0.925 * lift) + (cap.xy + bow)*dome, dome));
  let rim = smoothstep(0.69-aa, 1.0+aa, band);
  let pool = smoothstep(0.91-aa - 0.061*lower - 0.12*runs, 1.0+aa, band) * min(1.0, 0.10 / aa);
  let axis = mix(lens, n, rim * (0.83 - guard)) - edge * (pool * (0.24 + 0.27*lower));
  let normal = normalize(axis + v * max(0.0, 0.001 - dot(axis,v)));
  let ray = refract(-v, normal, 0.7485) * frame;
  let focus = smoothstep(0.05, 0.38, guard);
  // Partial vestibular compensation: pitch lifts the gaze relative
  // to the dipping skull. Use the posed head, never the camera or time.
  let restY = select(select(-0.06,-0.14,caldera),-0.12,vesper);
  let pitch = clamp(frame[2].y - restY,-0.53,0.53);
  let gaze = vec2f(0.047*aspect + 0.115*focus, 0.046 + 0.093*focus) +
             0.32 * pitch * vec2f(frame[0].y,frame[1].y);
  let center = xy * scale + gaze;
  // Intersect the iris plane, then refine once for the concave stroma.
  // The pupil lies behind its rim; only the film image tracks the observer.
  let depth = max(0.0, select(0.37, 0.25, vesper || caldera) - sag);
  let travel = ray.xy / max(0.32, -ray.z);
  let hit = center + travel * depth;
  let p = center + travel * (depth + 0.105 * saturate(1.0 - 1.56*dot(hit,hit)));
  let transmission = bwSunTransmission(f.p);
  let key = saturate(dot(frame[2], g.sun.xyz)) * transmission * (1.0 - guard);
  let dim = 1.0 - (1.0 - g.climate.y) * (1.0 - 0.55*rain) * (0.55 + 0.45*key);
  let dilation = 0.113*dim - 0.031*smoothstep(0.53,0.99,pose.charge);
  // Preserve a chord of dark aperture through minification. Broaden the
  // narrow axis first, bounded in eye space; once even the iris is too
  // small the integrated areas converge, without a screen-sized black dot.
  let slit = select(select(vec2f(0.50,0.245), vec2f(0.35,0.535), caldera),
                    vec2f(0.255,0.641), vesper);
  let limit = select(select(vec2f(0.57,0.315), vec2f(0.535,0.595), caldera),
                     vec2f(0.49,0.678), vesper);
  let axes = mix(slit, limit, smoothstep(0.12,0.48,width)) + dilation;
  let irisAxes = vec2f(select(select(0.89,1.07,caldera),1.25,vesper),0.89);
  let pupil = orbitDisc(p, axes, pixel);
  let collar = max(0.0, orbitDisc(p, axes + 0.075, pixel) - pupil);
  let iris = orbitDisc(p, irisAxes, pixel);
  let radial = p / irisAxes;
  let radius = length(radial);
  let arc = smoothstep(0.53, 1.0, radius);
  var stroma = mix(vec3f(0.58,0.276,0.045), vec3f(0.21,0.065,0.009), arc);
  if (caldera) { stroma = mix(vec3f(0.68,0.252,0.048),vec3f(0.27,0.056,0.009),arc); }
  if (!vesper && !caldera) { stroma = mix(vec3f(0.32,0.48,0.235), vec3f(0.042,0.138,0.122), arc); }
  // Unequal bundles and pigment pockets, not a periodic starburst.
  // Sample the unit circle without an angular cut; the wider bundles
  // outlive the fine fibres at a gameplay-sized aperture.
  let angular = width / max(0.16,radius);
  if (angular < 0.46 && radius > 0.16) {
    let spoke = radial / radius;
    let bundle = (bwNoise(2.42*spoke + 0.85*radius) - 0.5) * (1.0 - smoothstep(0.13,0.46,angular));
    var strand = 0.0;
    if (angular < 0.17) {
      strand = (bwNoise(8.7*spoke + 1.6*bundle) - 0.5) * (1.0 - smoothstep(0.04,0.17,angular));
    }
    stroma *= 1.0 + vec3f(0.78,1.0,1.12)*bundle + 0.54*strand;
  }
  // A broken amber frill at the pupil gives way to dark limbal tissue.
  // Only the pupil and iris edges need exact pixel chord integration.
  let outer = smoothstep(1.02-aa,1.24+aa,radius);
  let ring = mix(vec3f(0.004,0.006,0.007),vec3f(0.031,0.018,0.013),outer);
  let openingArea = max(0.0,iris-pupil);
  let frill = min(collar,openingArea) * (1.0 - smoothstep(0.17,0.43,width));
  let disc = ring * (1.0 - iris) + stroma * (openingArea + vec3f(0.75,0.38,-0.22)*frill);
  let contact = 1.0 - smoothstep(0.78-aa, 1.01+aa, band);
  let hood = 1.0 - 0.78 * smoothstep(-0.24,0.64,f.dorsal.w + 0.33*guard + 0.15*xy.x);
  // Scatter in the sliding membrane, underneath the specular tear film.
  let tissue = mix(saturate(disc),vec3f(0.152,0.208,0.237),0.64*membrane.x)
             * (1.0 - 0.59*membrane.y);
  let pigment = mix(vec3f(0.0015,0.002,0.0025), tissue, contact * hood * smoothstep(0.13,0.44,-ray.z));

  // Two distinct receivers: recessed, concave stroma and the convex tear
  // film. Keep the disc, sky and local images on the film even over black
  // pupil. Its normal-incidence reflectance is ~2%, not dry skin's 4%.
  let reflection = reflect(-v, normal);
  let nv = clamp(dot(normal,v), 0.001, 1.0);
  let nl = saturate(dot(normal,g.sun.xyz));
  // Integrate the actual angular spread of the dome: the long shallow
  // horizontal meridian reflects a sharper image than the short vertical.
  let curvature = vec2f(0.88/(aspect*aspect),vertical) * (0.925*lift/dome);
  let capCurve = select(vec2f(4.36,4.56),vec2f(2.66,6.76),vesper || caldera);
  let spread = pixel * (curvature + capCurve*cap.z + 0.54*membrane.y);
  let alpha = 0.008 + min(0.21, 0.22*max(spread.x,spread.y)) + 0.024*pool;
  let rough = sqrt(alpha);
  let fresnel = bwEnvReflectance(vec3f(0.0204), nv, rough);
  let body = pigment * (1.0 - fresnel);
  let sun = g.sunlight.rgb * (g.sun.w * transmission);
  let irisNormal = normalize(vec3f(-0.43*p,1.0));
  var visibility = 0.0;
  var direct = vec3f(0);
  if (nl > 0.0 && g.sun.w > 0.0) {
    visibility = bwGeometryVisibility(f.p, normal);
    let sum = v + g.sun.xyz;
    let h = sum * inverseSqrt(max(1e-6,dot(sum,sum)));
    let spec = bwSolarLobe(saturate(dot(normal,h)), nl, nv, alpha);
    let film = 0.0204 + 0.9796 * bwPow5(1.0 - saturate(dot(v,h)));
    let inward = refract(-g.sun.xyz, normal, 0.7485) * frame;
    let incidence = saturate(dot(-inward, irisNormal));
    let beam = 1.0 - smoothstep(0.44-aa, 0.91+aa, p.y - inward.y * depth + 0.94*guard);
    let window = orbitWindow(xy,sag,guard,g.sun.xyz * frame,alpha);
    direct = sun * (visibility * window) * (body * (0.31831 * incidence * beam) + film * spec);
  }
  let access = bwSkyAccess(f.p, normal, visibility);
  let vault = g.zenith.rgb * 0.39 + g.horizon.rgb * (0.18 + 0.19 * rain + 0.31 * g.climate.y)
            + bwCloudFill(transmission);
  let ground = vec3f(0.136,0.119,0.103) * (vault + sun * (0.31831 * max(0.0,g.sun.y) * access));
  let ambient = mix(ground, vault, saturate(0.5 + 0.5 * (frame * irisNormal).y));
  let cone = 0.045 + 1.8 * alpha;
  let sky = smoothstep(-cone, cone, reflection.y);
  // Reflected clouds cross the pupil independently of the iris. Clip
  // their angular image against the advancing brow, not a fixed UV glint.
  let opening = orbitWindow(xy,sag,guard,reflection * frame,cone);
  var filmAccess = access;
  var env = ground;
  if (sky * opening > 0.0) {
    env = mix(ground, bwReflectedSky(f.p, reflection, 2.0*alpha), sky);
    // A reflected roof or opponent interrupts the bright horizon strip.
    // Trace only a resolved, exposed cornea, never all of the wet hide.
    let resolved = 1.0 - smoothstep(0.21,0.44,width);
    let belt = (1.0 - smoothstep(0.19,0.52,reflection.y)) * resolved;
    var covered = 0.0;
    if (belt > 0.0) {
      let block = bwReflectionHit(f.p + normal*0.83,reflection,distance(f.p,g.eye.xyz));
      covered = block.coverage * belt;
      env = mix(env,ground,covered);
    }
    // A ray clearing the hood sees the sky even in a shaded socket.
    // The traced skyline cuts out the lower edge of that image.
    filmAccess = mix(access,1.0,sky * (resolved-covered));
  }
  let film = fresnel * opening;
  let fill = access * ambient * body + filmAccess * film * mix(env, ambient, alpha);
  let local = bwLocalLight(f.p, normal, reflection, rough, g.climate.y);
  let lamps = local.scatter * body + local.image * film * 3.0;
  let haze = bwAirColumn(f.p, transmission, true);
  let color = (fill + direct + lamps) * haze.transmission + haze.inscatter;
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let weights = luma * haze.transmission / max(1e-7, dot(color, luma));
  return bwPack(color, normal, rough, 0.0, pigment, dot(fill,weights), dot(direct,weights));
}

// Two-way optical path in one translucent aragonite layer, in microns.
// Snell's law compresses the shift at grazing angles. Tint only the body
// return; the air/water interface above it still reflects the actual sky.
fn pearlLayer(nv: f32, thickness: f32) -> vec3f {
  let path = thickness * sqrt(0.59 + 0.41*nv*nv);
  let phase = cos(vec3f(9.97, 11.42, 13.66) * path);
  return 1.0 + 0.16 * (phase - dot(phase, vec3f(0.213,0.715,0.072)));
}

// Fresh facets shed the dull rind. The same cut that tips a normal must
// uncover the pale substrate and shadow the bed on its other side. This
// changes the existing diffuse/GGX split; it supplies no incident light.
fn cleave(tex: SkinMaps, rain: f32, pigment: ptr<function,vec3f>, rough: ptr<function,f32>,
          occlusion: ptr<function,f32>) {
  if (tex.rind == 0.0 && tex.front == 0.0) { return; }
  let hollow = smoothstep(0.05,0.57,-tex.rind - 0.19*tex.front);
  let flake = smoothstep(0.08,0.62,tex.rind);
  let lip = saturate(tex.front);
  let wear = flake * (0.25 + 0.63*tex.margin.x) + lip * (0.24 + 0.19*tex.rind);
  let core = select(select(vec3f(0.31,0.27,0.19),vec3f(0.20,0.16,0.11),caldera),
                    vec3f(0.14,0.18,0.21),vesper);
  *pigment = mix(*pigment * (1.0 + 0.22*flake - 0.49*hollow + 0.15*tex.front), core, 0.27*wear);
  // Powder lodges where a cut runs into a sheltered fold, not in a
  // sealed socket. A meniscus replaces it as water fills that same bed.
  let pocket = saturate(0.09 + 0.72*tex.margin.y + 0.34*tex.hide.w
                       - 0.62*tex.relief - 0.54*tex.crease - 0.36*tex.front);
  let bed = hollow * pocket * (1.0 - smoothstep(0.54,0.81,*occlusion));
  let dust = bed * (1.0 - smoothstep(0.025,0.48,rain));
  *pigment = mix(*pigment,vec3f(0.32,0.276,0.207),0.135*dust);
  *rough += 0.11*hollow + 0.12*dust - 0.17*flake - 0.08*wear - 0.10*lip
          - rain*(0.19*hollow + 0.13*bed);
  *occlusion += (1.0 - *occlusion) * (0.32*hollow - 0.19*dust);
}

fn scuteFinish(f: SkinSurface, tex: SkinMaps, n: vec3f, v: vec3f) -> SkinFinish {
  let st = f.dorsal.xy;
  let tip = saturate(f.uv.y);
  let facing = f.dorsal.w;
  let fw = tex.chartWidth;
  let knot = tex.growth.x;
  let band = tex.growth.y;
  let wear = 0.84*tex.relief + 0.62*knot + 0.12*band;
  let pit = smoothstep(0.04, 0.47, -wear);
  let chip = smoothstep(0.05, 0.42, wear);
  let seat = select(select(0.12, 0.14, caldera), 0.012, vesper);
  let aa = 0.45 * fw.z;
  let heel = 1.0 - smoothstep(seat-aa, seat+0.28+aa, tip + 0.14*knot);
  let cover = (0.5 - 0.5 * facing) * (1.0 - smoothstep(0.48, 1.0, tip));
  let rain = g.climate.z * (0.4 + 0.6 * smoothstep(-0.25, 0.9, n.y)) * (1.0 - cover);
  var axis = tex.normal;
  var pigment = vec3f(0.0);
  var rough = 0.0;
  if (vesper) {
    // An indigo core shows through the worn lamella. The eccentric keel
    // and the cut-back barb abrade first; leave the underside unpolished.
    let run = tip - 0.33;
    let beam = 1.0 - 2.0 * run * run;
    let across = st.x / beam;
    let margin = 0.47 * (fw.x + 4.0*abs(run*across)*fw.z) / beam;
    let edge = smoothstep(0.60-margin, 0.98+margin, abs(across) + 0.31*wear);
    let keel = (1.0 - smoothstep(0.02, 0.35+margin, abs(across-0.06))) * saturate(facing);
    let abrasion = smoothstep(0.56-aa, 1.04+aa, tip + 0.21*wear);
    let polish = saturate(0.55*edge + 0.51*keel + 0.59*abrasion + 0.20*chip) * (1.0-cover);
    let core = mix(vec3f(0.016,0.024,0.046), min(tex.albedo, vec3f(0.115)), 0.57);
    pigment = mix(core, vec3f(0.16,0.206,0.232), polish);
    pigment = mix(pigment, vec3f(0.34,0.27,0.19), abrasion * (0.41 + 0.37*edge));
    rough = 0.68 - 0.17*polish + 0.092*band - 0.051*chip + 0.067*abrasion;
  } else if (caldera) {
    // Oxidised faults run through the crust. Only broken exposures of
    // glass take a sharp glint; ash clings to the upward crumbled ledges.
    let cut = smoothstep(0.58-aa, 0.99+aa, tip + 0.27*wear + 0.13*knot);
    let ash = smoothstep(0.26, 0.89, facing + 0.48*wear) * (0.36 + 0.64*cut);
    let glass = cut * (1.0 - ash) * (0.28 + 0.72*chip);
    let joint = smoothstep(0.12, 0.46, -knot - 0.17*band) * (1.0 - 0.72*cut);
    axis += (tex.facet - n) * (0.18 + 0.24*cut + 0.23*glass);
    let rock = mix(vec3f(0.033,0.028,0.026), min(tex.albedo, vec3f(0.32)), 0.67);
    pigment = mix(rock, vec3f(0.047,0.043,0.042), 0.59*glass);
    pigment *= mix(vec3f(1.0), vec3f(0.63,0.42,0.32), joint);
    pigment += vec3f(0.084,0.071,0.051) * ash * (0.41 + 0.59*chip);
    rough = 0.26 + 0.54*tex.orm.g - 0.27*glass + 0.10*ash - 0.13*chip + 0.07*joint;
  } else {
    // A blue periostracum peels back from the free roll. Ivory extends
    // along individual growth fronts, with broken, chalky ends.
    let lip = smoothstep(0.42, 0.97, st.y + 0.26*wear);
    let shell = smoothstep(0.12-aa, 0.83+aa, tip + 0.35*lip + 0.21*wear);
    let porcelain = mix(vec3f(0.44,0.404,0.34), min(tex.albedo,vec3f(0.64)), 0.45);
    let film = pearlLayer(saturate(dot(v, tex.normal)), 1.12 + 0.16*knot + 0.042*band);
    let intact = shell * (1.0 - chip) * (1.0 - pit);
    pigment = mix(vec3f(0.021,0.066,0.092), porcelain, 0.12 + 0.88*shell) * mix(vec3f(1),film,intact);
    rough = 0.55 + 0.12*shell - 0.28*intact - 0.08*lip + 0.063*band + 0.11*chip;
  }

  var occlusion = 1.0 - (1.0 - mix(0.66*cover, 0.71, heel)) * (1.0 - 0.36*pit);
  cleave(tex,rain,&pigment,&rough,&occlusion);
  let soak = select(0.028, 0.14, vesper || caldera);
  pigment *= (1.0 - 0.28*heel) * (1.0 - soak*rain) * (1.0 - 0.38*pit + 0.23*chip + 0.08*band);
  rough = clamp(rough + 0.14*heel + 0.15*pit - rain * (0.064 + 0.064*chip), 0.225, 0.91);
  var emission = vec3f(0.0);
  let damage = saturate(tex.hit.edge + tex.hit.split + tex.hit.dust);
  if (damage > 0.0) {
    brokenFace(tex.hit, tex.relief, &pigment, &rough, &emission);
  }
  let gloss = fibreLobe(tex,n,v,rough,select(0.36,0.12,caldera) * (1.0 - pit));
  let normal = normalize(axis + v * max(0.0, 0.001 - dot(axis, v)));
  let film = (1.0 - damage) * (1.0 - pit);
  return SkinFinish(normal,pigment,gloss,0.0,emission,occlusion,vec2f(film,rain));
}

// Only occlude the indirect share (including reflected sky). Preserve
// the beam and local light luminance and renormalise the transport shares.
fn recessed(surface: BwScene, occlusion: f32) -> BwScene {
  var result = surface;
  let fill = result.light.a;
  let keep = 1.0 - occlusion * fill;
  result.light = vec4f(result.light.rgb * keep, fill * (1.0 - occlusion) / keep);
  result.pigment.a = saturate(result.pigment.a / keep);
  return result;
}

fn skinMaterial(f: SkinSurface, tex: SkinMaps, n: vec3f, v: vec3f) -> SkinFinish {
  let tint = rgb(pose.tint);
  // The inserted charts have no dorsal order. Wait for the wave to reach
  // the throat; the teeth only catch real light, including the muzzle flash.
  if (f.uv.x < -0.5) {
    let tip = f.uv.y;
    let shut = 1.0 - smoothstep(0.02, 0.55, f.dorsal.w);
    if (f.uv.x < -1.5) {
      // The wet cervical band climbs farther up an older crown. The
      // polished facet is measured from its tip, not from the socket.
      let aa = 0.45 * tex.chartWidth.w;
      let grain = tex.growth.x;
      let age = f.anatomy.x;
      let rise = f.dorsal.z + 0.114*grain - 0.061*age;
      let neck = smoothstep(-0.16-aa,0.067+aa,rise);
      let crown = smoothstep(0.026-aa,0.34+aa,rise);
      let worn = smoothstep(0.88-0.23*age,0.99,tip);
      // A cool, stained socket and a honey-coloured dentine core under
      // the enamel. Older crowns show through farther down the tip.
      let dentin = mix(vec3f(0.073,0.027,0.02),vec3f(0.346,0.17,0.071),neck);
      let enamel = vec3f(0.62,0.574,0.468) - age*vec3f(0.142,0.207,0.221);
      let polished = mix(enamel,vec3f(0.42,0.238,0.105),worn*(0.45+0.52*age));
      let tooth = mix(dentin,polished,crown) * (1.0 + 0.48*grain);
      // The opposing gum eclipses a long canine before its neighbours.
      // Both banks are recessed by about 0.14 crowns. Keep the contact
      // shadow off the real beam and the reflected muzzle flash.
      let gap = f.anatomy.y * f.dorsal.w + 0.28 - rise;
      let collar = tex.growth.y;
      let crossJaw = dot(reflect(-v,tex.normal),f.humerus.xyz);
      let open = smoothstep(-0.12-aa,0.94+aa,gap - 0.54*collar*max(0.0,crossJaw));
      let cover = 1.0 - (0.51 + 0.49*neck) * (0.32 + 0.68*open);
      let lacquer = 0.34 - 0.22*neck + (0.046+0.11*age)*crown + 0.22*worn;
      let gloss = mix(lacquer,0.092,collar) + min(0.22,0.34*tex.chartWidth.z);
      return SkinFinish(tex.normal,tooth,gloss,0.0,vec3f(0),cover,vec2f(0));
    }
    let seat = tex.growth.x;
    let cuff = tex.growth.y;
    let fold = tex.growth.z;
    let flesh = tex.growth.w;
    let throat = pose.power * smoothstep(0.72, 1.0, pose.charge);
    if (f.uv.x > -0.875) {
      let tongue = smoothstep(1.96,2.66,f.dorsal.y / toothHeight);
      let wet = saturate(0.12 + 0.59*cuff + 0.29*tongue + 0.37*fold + 0.42*flesh);
      let wall = mix(vec3f(0.061,0.006,0.011),vec3f(0.186,0.031,0.04),tongue);
      let lining = wall * (1.0 - 0.91*seat) * (1.0 + 0.54*flesh + 0.23*fold + 0.28*cuff);
      // Pulsed light travels through the thin leading edges, not the
      // whole velum. Real flash and tooth reflections stay separate.
      let rim = cuff * (1.0 - 0.79*seat) * (1.0 - tip);
      let pulse = tint * throat * (0.009 + 0.097*rim) * (1.0 - seat);
      let cover = 0.96 - (0.32 + 0.29*tongue) * (1.0 - seat) * (1.0 - shut);
      return SkinFinish(tex.normal,lining,0.38 - 0.23*wet + 0.11*seat,0.0,pulse,cover,vec2f(0));
    }
    let rim = smoothstep(0.74,0.98,tip);
    let tissue = mix(vec3f(0.028,0.003,0.006),vec3f(0.205,0.039,0.044),tip);
    let bank = mix(tissue,vec3f(0.36,0.153,0.084),0.83*cuff);
    let gums = bank * (1.0 - 0.66*seat + 0.20*fold + 0.44*flesh);
    let inner = tint * throat * (0.28 * (1.0-tip) * (1.0-tip));
    let film = saturate(max(rim,cuff) - 0.39*fold + 0.78*flesh);
    let gloss = 0.35 - 0.22*film + 0.092*seat;
    // A side corner can be at the rim yet still sit beside the hinge.
    let spread = max(0.0,f.anatomy.y) * f.dorsal.w;
    // A wet socket deep on the palate needs a much wider opening for
    // the sky image to clear the other jaw than one on the labial rim.
    let crossJaw = dot(reflect(-v,tex.normal),f.humerus.xyz);
    let blocked = (2.9 - 2.4*tip) * max(0.0,crossJaw);
    let access = mix(0.39,1.0,smoothstep(0.01,1.28,spread - film*blocked));
    let cover = 1.0 - (0.39 + 0.61*tip) * (1.0 - 0.69*seat) * access;
    return SkinFinish(tex.normal,gums,gloss,0.0,inner,cover,vec2f(0));
  }
  let albedo = tex.albedo;
  let orm = tex.orm;
  let mask = max(0.0,f.dorsal.x);
  let weather = tex.growth.z;
  let layer = tex.growth.w;
  let fold = smoothstep(0.035, 0.45, -tex.relief);
  let chip = smoothstep(0.045, 0.54, tex.relief);
  let wear = saturate(tex.ridge * (0.63 + 0.37 * chip) + 0.64 * chip);
  let exposed = smoothstep(-0.45, 0.72, n.y);
  // Wax sheds rain from isolated patches; capillary water holds along
  // the torn grain. A firing vent dries its own walls.
  let crown = tex.hide.x;
  let fibre = tex.hide.y;
  let skin = tex.hide.z;
  let rim = tex.margin.x;
  let groove = tex.margin.y;
  let valley = max(groove, smoothstep(0.027,0.32,-crown-0.82*fibre));
  let catchment = smoothstep(-0.36,0.31,0.08 - weather + 0.33*fold - crown - fibre
                            + 0.41*groove - 0.23*rim - 0.56*tex.rind - 0.21*tex.front);
  let steam = select(0.0, smoothstep(0.02, 0.62, mask) * smoothstep(0.0, 3.0, pose.power), caldera);
  var rain = g.climate.z * (0.38 + 0.62 * exposed) * (0.38 + 0.62*catchment) * (1.0-steam);
  // Splash line follows the connected water, not sea level through a
  // dry street. Wetting extends farther into the valleys than over wax.
  if (f.p.y < bwFlood.high + 1.6 && bwFlood.size.x > 0u) {
    let water = bwFloodAt(f.p.xz);
    let reach = 0.48 + 0.65*valley + 0.46*water.y;
    rain = max(rain, saturate(2.0*water.z) * (1.0 - smoothstep(-0.11,reach,f.p.y-water.x)));
  }
  var soak = 0.19*rain;
  let mantle = f.dorsal.w;
  let ivory = tex.ivory;
  var pigment = albedo * (1.0 + 0.08*chip);
  var rough = orm.g;
  var metal = orm.b;
  var mapped = tex.normal;
  var emission = vec3f(0.0);
  var occlusion = 0.0;
  var anisotropy = 0.0;

  // Keep directional glints in the actual shadowed GGX and sky lobes.
  // Wet, chipped edges polish first; creased hide retains a broader lobe.
  if (vesper) {
    let horn = tex.horn;
    let bone = max(ivory, horn) * (1.0 - smoothstep(0.02, 0.23, mask));
    let flex = smoothstep(0.08, 0.85, f.anatomy.x) * (1.0 - bone);
    // Indigo cuticle over a paler, fibrous substrate. Dry crushed ends
    // scatter broadly; only unbroken enamel and wet seams take a glint.
    let shell = (1.0 - bone) * (1.0 - flex);
    let score = smoothstep(0.10, 0.66, -weather - 0.27*layer + 0.26*fold);
    let fray = smoothstep(0.24,0.88,weather + 0.39*wear + 0.16*layer + 0.37*rim) * shell;
    let enamel = smoothstep(-0.20, 0.52, weather + 0.25*mantle + 0.19*wear);
    // Water beads on intact wax but wicks along the exposed growth grain.
    // Leave unpolished portions chalky instead of clear-coating the torso.
    let film = saturate(enamel*enamel*(0.19 + 0.42*wear) + 0.84*rain - 0.52*fray - 0.24*score);
    let mineral = smoothstep(-0.17, 0.46, layer + 0.42*weather - 0.39*fold) * shell;
    pigment *= mix(vec3f(0.72, 0.86, 0.96), vec3f(1.0), bone);
    pigment *= 1.0 + shell*(0.39*weather + 0.15*layer - 0.34*score);
    pigment *= mix(vec3f(1.0), vec3f(1.2,0.98,0.79), mineral * (1.0-film));
    pigment += vec3f(0.085,0.089,0.081) * fray * (0.42 + 0.58*chip);
    // The baked cobalt map is metal-rich. Only scraped mineral flecks
    // conduct; dry cuticle reflects through a broad dielectric lobe.
    metal *= 0.12 * wear * shell * chip;
    rough = mix(0.48 + 0.34*rough, 0.34 + 0.17*rough - 0.07*wear - 0.08*rain, film);
    rough += 0.16*fray + 0.072*score - 0.09*layer;
    occlusion = 0.22 * score * shell;

    // Compress the silver baked into the muscle without flattening its
    // scales. Their overlapping ends tilt along the deformed limb, not UV
    // north (the two arms have differently oriented atlas islands).
    let along = f.humerus.xyz - n * dot(n, f.humerus.xyz);
    mapped += along * (0.72 * flex * dot(mapped, along));
    let hide = vec3f(0.72, 0.96, 1.06) / (1.0 + 4.5 * albedo.g);
    pigment *= mix(vec3f(1.0), hide, flex);
    metal *= 1.0 - flex;
    rough = mix(rough, 0.55 + 0.22 * orm.g - 0.10 * wear - 0.085 * rain, flex);

    // Lost wax exposes silver fibres at actual plate margins; indigo gives
    // way to pliant plum-coloured skin under the cuff, not on the blade.
    let lip = rim * shell * (0.31 + 0.69*enamel) * (1.0 - fold);
    pigment += vec3f(0.075,0.093,0.117) * lip;
    let joint = groove * skin * (0.35 + 0.47*flex);
    pigment = mix(pigment, vec3f(0.031,0.016,0.026)*(1.0 + 0.44*fibre), joint);
    rough -= 0.13 * lip * (1.0-fray);

    // Dark, porous new growth, then warm fibrous ivory. Follow the
    // existing longitudinal striations through the transition.
    var enamelRough = 0.54 - 0.14*rain - 0.19*weather;
    if (horn > 0.0) {
      let shaft = f.anatomy.w + 0.13 * tex.relief + 0.085*weather;
      let root = 1.0 - smoothstep(0.09, 0.66, shaft);
      // Cool abraded crest over a honey-brown return. Replace part of
      // the stationary atlas shadow with the colour of exposed dentin.
      let back = 1.0 - smoothstep(-0.54, 0.73, f.dorsal.z + 0.36*tex.relief);
      let rind = max(0.78*back, smoothstep(0.70, 0.97, shaft));
      let face = mix(vec3f(1.0,0.98,0.93), vec3f(0.44,0.31,0.20), rind);
      let keratin = mix(face, vec3f(0.20,0.125,0.085), root);
      let split = smoothstep(0.28,1.09,-layer - 0.42*weather);
      let worn = (1.0-root) * (1.0-split);
      let ivoryFace = mix(pigment,vec3f(0.35,0.308,0.222),0.46*worn) * keratin;
      pigment = mix(pigment,ivoryFace * (1.0 + 0.48*weather - 0.29*split + 0.09*rim),horn);
      enamelRough += (0.14*root + 0.07*rind + 0.12*split - 0.19*worn)*horn;
      let oil = horn * worn * (1.0 - split) * (0.37 + 0.63*rain);
      mapped = mix(mapped,n,0.46*worn*horn + 0.34*oil);
      enamelRough -= 0.14*oil;
    }
    rough = mix(rough, enamelRough, bone);
    anisotropy = mix(0.33 - 0.16*fray, 0.49, bone);
  } else if (caldera) {
    let glove = f.humerus.y;
    let belly = f.humerus.z;
    let soft = max(max(belly, f.anatomy.w),tex.flex.x);
    let grains = tex.growth.x;
    let seam = tex.crease + tex.flex.y;
    let roll = smoothstep(-0.42, 0.54, grains + 0.56*seam);
    let taut = smoothstep(0.03, 0.36, mix(f.humerus.x,f.courses.y,tex.flex.x));
    // The reciprocal area catches a web opening obliquely to its folds.
    // Recover warm dermis from the shadow baked into the closed armpit.
    let area = f.dorsal.z * abs(f.tangent.w);
    let bare = max(taut, 1.0 - smoothstep(0.34, 0.96, area));
    // Thin russet web opens between cooler, worn scale faces. As the
    // cage lengthens, the folded atlas loses influence to exposed skin.
    let plate = saturate(roll + 1.06*crown - 0.23*bare);
    let hide = mix(vec3f(0.055,0.021,0.015),vec3f(0.129,0.097,0.071),plate);
    pigment = mix(pigment, hide * (1.0 + (0.65-0.47*bare)*tex.relief), soft * (0.36 + 0.14*belly + 0.46*bare));

    // Only the raised cuts burnish. Keep the chipped knuckle a coarse
    // ochre horn, distinct from both basalt and dry, fibrous tusks.
    let tusk = tex.horn;
    let polish = smoothstep(0.19, 0.83, wear + 0.64*grains - 0.36*fold);
    let scuff = glove * smoothstep(0.013, 0.128, albedo.r + 0.031*polish);
    pigment = mix(pigment, pigment*vec3f(1.02,0.84,0.66) + vec3f(0.021,0.013,0.006), scuff);
    // Ash catches on the broken aggregate. Freshly spalled glass is
    // cooler and smoother than the oxidised rind on either side of it.
    let stone = (1.0 - soft) * (1.0 - glove) * (1.0 - tusk);
    let glass = smoothstep(0.025, 0.42, -weather + 0.26*polish - 0.31*fold);
    let ash = smoothstep(-0.08, 0.41, weather + 0.32*wear) * (1.0 - layer);
    // Recover basalt reflectance under the baked shadow. Fresh cuts are
    // slate grey, worn knuckles carry lighter ochre tuff above the pores.
    let grain = mix(vec3f(0.042,0.027,0.016),vec3f(0.018,0.024,0.029),glass);
    let tuff = rim * (0.33 + 0.67*roll) * (1.0 - fold);
    let mineral = grain + vec3f(0.078,0.073,0.063)*ash + vec3f(0.113,0.083,0.052)*tuff;
    let bank = (0.56 + 0.44*smoothstep(0.001,0.038,albedo.r)) * (1.0 - 0.58*groove);
    pigment += mineral * stone * bank * (1.0 - 0.85*mask);
    pigment += vec3f(0.058,0.035,0.018) * glove * (0.28 + 0.72*tuff);
    let ivoryTip = smoothstep(31.0,37.5,f.bindPoint.y + 0.52*grains);
    let dentin = mix(vec3f(0.086,0.048,0.020),vec3f(0.225,0.19,0.148),ivoryTip);
    pigment += dentin * tusk * (0.56 + 0.44*polish);
    // Leave room for the warm grain below rather than counting the
    // same dark striation twice on an already ochre tusk.
    pigment *= max(0.22, 1.0 + (0.58 - 0.10*tusk)*grains + 0.10*tex.growth.y - 0.45*layer*stone);
    occlusion = stone * layer * 0.34;
    let crust = 0.36 + 0.50*rough - 0.12*polish - 0.24*glass + 0.12*ash - rain*(0.08+0.10*polish);
    let leather = 0.74 - 0.12*roll - 0.14*taut - 0.11*rain;
    let horn = 0.71 + 0.09*fold - 0.19*polish - 0.075*scuff - rain*(0.05+0.07*polish);
    rough = mix(mix(crust, leather, soft), horn, glove);
    rough = mix(rough, 0.72 + 0.08*fold - 0.18*ivoryTip - 0.22*polish - 0.16*rain - 0.13*grains, tusk);
    mapped = mix(mapped,n,0.24*ivoryTip*tusk);
    anisotropy = 0.10 + (0.23 + 0.19*taut)*soft + 0.39*tusk;
    metal *= (1.0 - soft) * (1.0 - glove) * (1.0 - tusk);
    // The orbital shield and cheek slide over the dense basalt mantle.
    // Work in bind space so neither the hinge nor a knock can drag the
    // wet seam across the eye. Raised faces wear pale; the narrow returns
    // expose russet skin, not the aggregate in the adjacent shoulder.
    if (f.bindPoint.z < -26.0 && f.bindPoint.y > 26.0) {
      let p = vec3f(abs(f.bindPoint.x - 0.11),f.bindPoint.y,-f.bindPoint.z);
      let orbit = (p - vec3f(5.05,39.64,37.08)) * vec3f(0.24,0.32,0.19);
      let socket = dot(orbit,orbit);
      let brow = smoothstep(0.16,0.54,socket) * (1.0-smoothstep(0.61,1.8,socket));
      let line = p.y - 0.20*(p.z - 34.0) + 0.48*grains;
      let jaw = smoothstep(26.0,31.4,line) * (1.0-smoothstep(34.0,40.7,line));
      let side = smoothstep(1.8,4.5,p.x) * (1.0-smoothstep(7.8,11.0,p.x));
      let shield = max(0.82*brow,side*jaw) * smoothstep(26.0,32.0,p.z)
                 * (1.0 - tusk) * (1.0 - mask) * (1.0 - glove);
      let face = smoothstep(-0.09,0.24,0.74*crown + 0.44*rim + 0.42*grains - 0.29*groove);
      let rimColor = mix(vec3f(0.043,0.016,0.012),vec3f(0.182,0.132,0.079),face);
      let tear = shield * saturate(0.18 + 0.54*brow + 0.63*rain) * (1.0 - 0.69*groove);
      pigment = mix(pigment,rimColor*(1.0 + 0.32*weather + 0.18*chip),0.69*shield);
      rough = mix(rough,0.55 + 0.18*groove - 0.14*face,shield) - 0.21*tear;
      mapped = mix(mapped,n,tear*(0.38+0.24*face));
      occlusion *= 1.0-0.64*shield;
      metal *= 1.0-shield;
    }
    // The two oblique nasal hollows are actually cut into the snout.
    // Stop replenishing their baked darkness with basalt ash. Retain
    // the wet rolled bank above the buried, warm cartilaginous wall.
    if (f.bindPoint.z < -39.6 && f.bindPoint.y > 34.0) {
      let d = vec2f(abs(f.bindPoint.x - 0.13) - 1.91, f.bindPoint.y - 36.02);
      let channel = vec2f(dot(d,vec2f(0.60,0.47)),dot(d,vec2f(-1.12,1.43)));
      let reach = (1.0 - smoothstep(0.62,1.32,length(channel))) * smoothstep(39.6,40.7,-f.bindPoint.z);
      let inside = reach * (1.0 - smoothstep(0.001,0.019,albedo.r));
      let lip = reach - inside;
      pigment = mix(pigment,vec3f(0.019,0.005,0.003),inside);
      rough = mix(rough,0.31 + 0.18*fold,lip);
      occlusion = max(occlusion,0.81*inside);
      metal *= 1.0 - reach;
    }
  } else {
    // Fractured chalk ends interrupt the pearlescent return. Between the
    // fans a damp, dark membrane stays slick even before the rain arrives.
    let chalk = smoothstep(0.08,0.53,weather + 0.45*chip + 0.16*layer + 0.26*rim);
    let breach = smoothstep(0.064,0.49,-weather - 0.24*layer + 0.32*fold + 0.21*groove);
    let shell = smoothstep(0.042,0.26,albedo.r) * (0.51 + 0.49*ivory);
    let polished = shell * (1.0 - chalk) * (1.0 - breach);
    let membrane = (1.0 - shell) * smoothstep(-0.012,0.028,albedo.b - albedo.r);
    let film = pearlLayer(saturate(dot(v, mapped)), 1.12 + 0.20*weather + 0.048*layer);
    // Compress the baked bright faces before adding the pearl return.
    // Chalky breaks expose dull warm calcite; only an unbroken stack
    // colours the reflection through its translucent upper layers.
    let chalkLip = shell * rim * (1.0 - breach);
    let porcelain = vec3f(0.94,0.965,0.987) / (1.0 + 0.39*albedo.r);
    pigment *= mix(vec3f(0.66,0.96,1.12), porcelain, shell);
    pigment *= mix(vec3f(1.0), film, polished);
    pigment += vec3f(0.108,0.081,0.048) * (0.61*shell*chalk + chalkLip);
    pigment += vec3f(0.001,0.027,0.035) * membrane * (1.0 - breach);
    pigment = mix(pigment,vec3f(0.005,0.037,0.048),groove * (0.32 + 0.23*membrane));
    pigment *= 1.0 - 0.41*breach + 0.092*layer;
    // Rain runs off the intact fans; exposed ends absorb water before
    // they turn glossy. The recessed web carries a continuous wet film.
    soak *= 1.0 - 0.88*polished;
    let gloss = 0.58 + 0.14*rough - 0.24*polished + 0.092*chalk - rain*(0.07 + 0.12*polished);
    rough = mix(rough, gloss, shell);
    rough = mix(rough, 0.36 - 0.13*catchment + 0.08*breach, membrane);
    rough += 0.086*chalkLip;
    anisotropy = 0.31*membrane - 0.39*polished;
    occlusion = 0.30 * breach;
  }

  if (!caldera) {
    // Broken edges scatter; water smooths the exposed crowns first.
    let joint = smoothstep(0.09, 0.63, f.anatomy.x);
    let wet = joint * catchment * (1.0 - tex.growth.x);
    rough += 0.14*tex.growth.x - (0.078 + 0.095*rain)*tex.growth.y - 0.17*wet;
    pigment *= 1.0 - 0.16*wet;
  }

  var fissure = 0.0;
  if (mask > 0.0) {
    // Advance in the authored order, not world height. The bright front
    // passes off the last plate; the weapon owns the entire release envelope.
    let travel = pose.charge * 1.08 - 0.04 - f.dorsal.y;
    let lit = smoothstep(-0.04, 0.04, travel);
    let front = (1.0 - smoothstep(0.0, 0.11, abs(travel - 0.03)))
              * (1.0 - smoothstep(0.93, 1.0, pose.charge));
    let power = pose.power * lit * (1.0 + 0.65 * front);
    // Project the same lifted bank across the existing source. A cold
    // overhang masks heat; a cut exposes the bed only inside its chart.
    let bank = clamp(0.31*tex.rind + 0.16*tex.front,-0.18,0.22);
    if (vesper) {
      // Mask peaks are silver, not heat. Temper the centre and expose
      // embers under the overlapping blades and along their broken flanks.
      let plate = smoothstep(0.035, 0.68, mask);
      let flank = smoothstep(0.04, 0.29, mask) * (1.0 - smoothstep(0.38, 0.68, mask));
      let recess = 1.0 - smoothstep(0.032, 0.26, albedo.g);
      let lip = 1.0 - smoothstep(-0.31, 0.19, f.dorsal.z);
      let inset = max(lip * (0.52 + 0.48 * recess), groove * recess);
      pigment *= 1.0 - plate * (0.53 + 0.28 * smoothstep(0.0, 4.5, power));
      rough = mix(rough, 0.58 - 0.083*wear + 0.087*inset - 0.19*weather - 0.075*layer - 0.13*rain, plate*0.67);
      let seam = max(plate * inset, flank * (0.23 + 0.77 * recess));
      fissure = seam * (0.055 + 0.36 * fold + 0.16 * tex.ridge);
      // A cool overhanging tooth screens the hot trough. Heat is strongest
      // where the real undercut and the broken growth front intersect.
      let cleft = smoothstep(-0.13,0.45,-weather - 0.19*layer + 0.32*fold + 0.38*groove - bank);
      let ember = plate * (0.007 + 0.083*recess + 0.42*inset) + flank * (0.054 + 0.12*lip);
      let heat = power * (1.0 - 0.68*rim);
      emission = heat * (tint * ember * (0.32 + 1.17*cleft)
               + vec3f(0.0,0.13,0.014) * plate * inset * inset * cleft * (0.44 + groove));
    } else if (caldera) {
      // The mesh already contains deep, irregular cups. Allow the real
      // walls to occult a hot bed, not a uniformly lit cap. The ash stays
      // fixed while a slower convection pulse passes under its breaks.
      let bore = smoothstep(0.49, 0.96, mask);
      let core = 1.0 - smoothstep(0.43, 1.14, f.courses.y);
      let depth = smoothstep(-0.055, 0.94, f.courses.x + 0.16*core - 0.19*weather);
      let bed = bore * depth;
      let coal = 1.0 - smoothstep(0.006, 0.068, albedo.r);
      let rift = saturate(1.23*layer + 0.42*fold + 0.19*tex.ridge - bank);
      let flow = sin(2.7*g.eye.w + dot(f.bindPoint, vec3f(1.4,-2.1,0.85)) + 3.4*weather);
      let melt = smoothstep(-0.19, 0.21, weather + 0.09*flow + 0.13*core);
      let lava = bed * (0.064 + 0.56*melt + 0.72*rift) * (0.23 + 0.77*depth);
      let wall = mask * (0.006 + (0.044 + 0.16*coal)*rift*rift) * (1.0 - 0.64*bed);
      let heat = power * (lava + wall) + 0.22*lava + 0.13*wall;
      let amber = smoothstep(0.14, 0.90, lava + 0.21*rift) * smoothstep(0.08, 3.2, heat);
      emission = heat * (tint * vec3f(1.0, 0.41, 0.34) + vec3f(0.0, 0.27, 0.045) * amber);
      occlusion = max(occlusion, 0.70*bed);
      rough = mix(rough, 0.81 - 0.47*melt*depth, bore);
    } else {
      // A socket's entire roll has one baked activation height. Recover
      // that datum to shade beneath the overhanging slat. The exposed
      // lower arc transmits through the same cuts that interrupt the pearl.
      let ring = smoothstep(0.42, 0.85, mask);
      let rise = f.bindPoint.y - (27.0 + 36.0*f.dorsal.y);
      let hood = smoothstep(-0.88,1.19,rise);
      let teal = smoothstep(0.004,0.095,albedo.b - albedo.r);
      let seam = smoothstep(-0.14,0.31,-weather + 0.15*layer + 0.32*fold + 0.36*groove - 0.22*rim - bank);
      rough = mix(rough,0.38 - 0.17*seam + 0.086*hood,ring);
      occlusion = max(occlusion,0.43*ring*hood);
      fissure = ring * seam * (0.027 * teal + 0.067 * tex.ridge);
      let web = (0.02 + 0.13*teal) * (0.42 + 0.71*seam);
      let guide = ring * (0.13 + 0.47*seam) * (1.0 - 0.79*hood);
      let heat = mask * (web + guide);
      emission = power * heat * mix(tint,vec3f(1.0),0.074*guide);
    }
    // Resting heat stays in the recesses and yields to the passing wave.
    emission += tint * (fissure * (1.0 - smoothstep(0.0, 1.6, power)) * (1.0-max(0.0,bank)));
  }

  // The dark atlas includes stationary folds even where ORM reports
  // full access. Return some body colour to those patches for real
  // lights; charge the missing sky to indirect transport only.
  let shadow = tex.hide.w;
  let substrate = select(select(vec3f(0.006,0.015,0.019),vec3f(0.016,0.009,0.006),caldera),
                         vec3f(0.009,0.014,0.022),vesper);
  pigment += substrate * (shadow * (0.52 + 0.48*f.lattice.w));
  pigment *= max(0.24,1.0 + 0.74*crown + 0.46*fibre);
  if (tex.nap.x > 0.0) {
    // A rolled end takes a broad directional sheen over the dark,
    // porous return. Rain fills that return first. Keep the same light
    // and colour sources as the underlying hide, including costume dye.
    let tip = tex.nap.y;
    let cover = tex.nap.x;
    pigment *= 1.0 + cover*(0.38*tip - 0.053);
    metal *= 1.0 - cover;
    let wax = select(select(0.54,0.62,caldera),0.575,vesper);
    rough = mix(rough,wax - 0.16*tip + 0.086*fold - 0.13*rain*valley,0.59*cover);
    anisotropy = mix(anisotropy,0.56 + 0.093*tip,cover);
  }
  let shelter = (0.42+0.58*orm.r) * (1.0 - 0.14*shadow) * (1.0 - 0.23*fold) * (1.0 - 0.41*valley);
  occlusion = 1.0 - (1.0-occlusion)*shelter;

  // Recolour the raised armour, not the teeth, inner mouth or weapon.
  // Keep the baked relief and rain response in the reflection pass too.
  if (pose.hide != 0u) {
    let crest = saturate(0.17 + 0.46 * mantle + 0.31 * wear + 0.3 * exposed - 0.44 * fold);
    let depth = dot(pigment, vec3f(0.21, 0.72, 0.07));
    let glaze = (1.0 - ivory) * (1.0 - 0.65 * mask);
    var dye = mix(vec3f(0.30,0.045,0.016),vec3f(2.8,0.56,0.095),crest);
    var vein = vec3f(1.0,0.19,0.035);
    if (pose.hide == 2u) {
      dye = mix(vec3f(0.018,0.36,0.80),vec3f(1.65,2.75,3.2),crest);
      vein = vec3f(0.13,0.95,1.0);
    } else if (pose.hide == 3u) {
      let rim = 1.0 - saturate(dot(n,v));
      dye = mix(vec3f(0.15,0.06,0.30),vec3f(1.05,0.35,2.65),saturate(rim + 0.4*crest));
      vein = vec3f(1.0,0.66,0.085);
      metal = mix(metal, 0.51, glaze);
    }
    pigment = mix(pigment,dye * (depth + 0.022 * crest),glaze);
    rough -= glaze * (0.04 + 0.1 * crest);
    emission += vein * (0.065 * crest * crest * glaze + mask * (0.32 + 0.6 * wear));
  }

  pigment *= 1.0 - soak;
  // Broken enamel has a dry, broad return. Only exposed ridges and
  // pools of retained water narrow it, rather than varnishing the web.
  let pool = rain * saturate(0.35 + 0.69*valley + 0.37*wear);
  let skinLobe = 0.68 + 0.084*fold - 0.49*crown + 0.34*fibre - 0.24*pool;
  rough = mix(rough, skinLobe, skin * (0.34 + 0.36*f.lattice.w));
  cleave(tex,rain,&pigment,&rough,&occlusion);
  if (tex.nail > 0.0) {
    // The raised working face burnishes along the grain, not across a
    // whole atlas strip. Broken ends and sheltered hollows stay porous.
    let polish = smoothstep(-0.28,0.62,tex.rind + 0.37*rim + 0.23*wear - 0.39*valley);
    let core = select(select(vec3f(0.32,0.275,0.19),vec3f(0.19,0.119,0.062),caldera),
                      vec3f(0.15,0.165,0.167),vesper);
    let rub = tex.nail * polish;
    pigment = mix(pigment,core*(1.0-soak),rub*(0.18+0.21*rim));
    rough = mix(rough,0.76 - 0.40*polish - 0.09*rain,0.83*tex.nail);
    anisotropy = mix(anisotropy,0.26 + 0.31*polish,tex.nail);
  }
  let sheath = select(tex.horn,tex.nail*smoothstep(0.055,0.205,albedo.r),vesper);
  if (sheath > 0.0) {
    // The raised strands polish cool. Worn-through tips expose amber
    // keratin first in the furrows. Change the dielectric lobe, not
    // the light: neither the edge nor the cut is a source of radiance.
    let fibre = select(tex.growth.x,tex.rind,vesper);
    let check = select(tex.growth.y,tex.front,vesper);
    let proud = smoothstep(-0.24,0.35,fibre + 0.17*check + 0.28*rim - 0.33*groove);
    let split = smoothstep(0.08,0.55,-fibre - 0.28*check + 0.12*fold);
    let reach = select((f.bindPoint.y - 34.0)*0.29,(${p[wrist + 1]} - f.bindPoint.y - 10.2)*0.18,vesper);
    let core = smoothstep(0.02,0.96,reach + 0.37*split - 0.18*proud);
    let flank = mix(vec3f(0.71,0.56,0.41),vec3f(1.02,1.02,1.01),proud);
    let tone = mix(flank,vec3f(0.85,0.56,0.31),core);
    let polish = proud * (1.0-split);
    pigment *= mix(vec3f(1),tone*(1.0 - 0.36*split),sheath*select(0.46,1.0,vesper));
    rough = mix(rough,0.59 - 0.27*polish + 0.13*split - 0.15*rain,0.87*sheath);
    anisotropy = mix(anisotropy,0.38 + 0.28*polish,sheath);
    occlusion += (1.0-occlusion) * (0.26*split*sheath);
  }
  if (tex.crease != 0.0) {
    // Only the rolled lip scuffs to a paler fibre. Charge the narrowing
    // aperture to sky fill, not to the sun, wounds or local emitters.
    let closed = smoothstep(0.0,0.81,-tex.crease);
    let rub = smoothstep(0.08,0.68,tex.crease) * (1.0 - 0.54*groove);
    let fibreColor = select(select(vec3f(0.031,0.062,0.071),vec3f(0.112,0.086,0.061),caldera),
                            vec3f(0.038,0.051,0.072),vesper);
    pigment = pigment * (1.0 - 0.31*closed) + fibreColor * (rub * (1.0 - soak));
    rough += 0.145*closed - 0.17*rub;
    occlusion += (1.0-occlusion) * (0.65*closed);
  }
  if (caldera && tex.flex.x > 0.0) {
    // The exposed bank is rubbed smooth. Its sheltered return holds
    // rain but receives less sky. Keep actual lamp and breath energy
    // separate from sky occlusion; there is no light source in a fold.
    let tuck = smoothstep(0.02,0.85,-tex.flex.y);
    let roll = smoothstep(0.0,0.66,tex.flex.y);
    let film = rain * saturate((0.67 + 0.36*valley)*tex.flex.x + 0.63*tuck);
    rough += 0.08*tuck - 0.18*roll - 0.21*film;
    occlusion += (1.0-occlusion) * (0.73*tuck);
    pigment *= 1.0 - 0.28*tuck - 0.12*film;
  }
  rough = clamp(rough + 0.065*fold - rain * (0.046 + 0.052*wear), 0.205, 0.92);
  if (tex.lip != 0.0) {
    // A pale, pliable roll gives way to the wet lining, not another
    // layer of armour. Preserve the taper into the cheek on both jaws.
    let lip = abs(tex.lip);
    let wet = lip*lip;
    let bank = mix(vec3f(0.39,0.221,0.122),vec3f(0.130,0.024,0.028),wet);
    pigment = mix(pigment,bank*(1.0 + 0.43*tex.relief),0.92*lip);
    // Opposed beads on the incision: the lower lip faces the sky as
    // the jaw drops. Keep the waterline in its own moving hinge frame.
    let d = (f.bindPoint - jawHinge) / toothHeight;
    let lower = tex.lip < 0.0;
    let jaw = pose.bones[select(${Bone.Head}u,${Bone.Jaw}u,lower)];
    let inward = (jaw[1].xyz - lipSlope*jaw[2].xyz) * select(-1.0,1.0,lower);
    let aperture = smoothstep(0.03,1.27,-d.z*gapeSin());
    let bead = wet * saturate(0.82 + 0.53*tex.relief - 0.46*fold);
    mapped = mix(mapped,n,0.57*wet) + inward * (bead*(0.23 + 0.39*aperture));
    metal *= 1.0-lip;
    rough = mix(rough,0.25 + 0.11*fold - 0.16*bead,lip);
    occlusion += (1.0-occlusion) * (0.66 - 0.51*aperture)*wet;
  }
  // Burnish and heat require an edge or split; soot lies inside dust.
  // An injury on another limb does not disturb this fragment.
  let damage = saturate(tex.hit.edge + tex.hit.split + tex.hit.dust);
  if (damage > 0.0) {
    brokenFace(tex.hit, tex.relief, &pigment, &rough, &emission);
    metal *= 1.0 - saturate(tex.hit.edge + tex.hit.split + tex.hit.soot);
  }
  let intact = 1.0 - damage;
  let filtered = fibreLobe(tex,n,v,rough,anisotropy * intact * (1.0 - 0.64*pool));
  // Suppress overturned facets at grazing incidence, without painting a
  // silhouette. Only the exposed side can catch a raking backlight.
  let normal = normalize(mapped + v * max(0.0, 0.001 - dot(mapped, v)));
  // Black cuticle can be as glossy as ivory. Break the film at a seam
  // or a firing vent, not where the atlas happens to be dark.
  let coat = intact * (1.0 - mask) * saturate(0.90 + 0.34*wear - 0.56*fold);
  return SkinFinish(normal,pigment,filtered,metal,emission,occlusion,vec2f(coat,rain));
}

fn shadeSkin(f: SkinSurface, tex: SkinMaps) -> BwScene {
  let n = normalize(f.n);
  let v = normalize(g.eye.xyz - f.p);
  var mat: SkinFinish;
  if (f.uv.x >= -2.5) {
    mat = skinMaterial(f,tex,n,v);
  } else if (f.uv.x < -4.5) {
    mat = scuteFinish(f,tex,n,v);
  } else {
    let tear = tearLine(f,tex);
    if (f.uv.x >= -3.5) { return orbitSurface(f,tex,n,v,tear); }
    mat = lidFinish(f,tex,n,v,tear);
  }
  if (g.climate.y + g.climate.z > 0.0 && mat.film.x > 0.0) {
    // Resolve the broad upper image on polished scales and rain films.
    // The survey's +Y slab already integrates clouds, roof cover and the
    // lit walls above this plate. One axial sample, never another trace.
    let reach = bwProbeReach(f.p);
    var incident = mix(g.zenith.rgb,g.horizon.rgb,0.31 + 0.69*g.climate.y);
    if (reach > 0.0) {
      let probe = bwSurveyPoint(f.p, mat.normal);
      let upper = bwProbeLobes(probe,vec3f(0,1,0)).rgb;
      incident = mix(incident,upper,reach);
    }
    // Mask rays turned back into the hide by the fine slopes. Broaden
    // toward the normal as detail falls below a pixel; the main lobe
    // still resolves street reflections and the direct light sources.
    let ray = reflect(-v,mat.normal);
    let clear = saturate(1.0 + dot(ray,n));
    let elevation = mix(ray.y,mat.normal.y,saturate(mat.rough*mat.rough));
    let aperture = clear*clear * smoothstep(-0.83,0.25,elevation);
    // Mineral glaze, pearl and enamel give way to an air/water
    // interface. Pay for its return out of the underlying pigment.
    let dry = select(select(0.065,0.079,caldera),0.057,vesper);
    let f0 = mix(dry,0.021,mat.film.y);
    let fresnel = bwEnvReflectance(vec3f(f0),saturate(dot(mat.normal,v)),0.13 + 0.36*mat.rough).x;
    let share = mat.film.x * aperture * fresnel;
    mat.pigment *= 1.0 - share;
    bwCoatImage = incident * share;
  }
  let lit = bwLightSurface(f.p, mat.normal, v, mat.pigment, mat.rough, mat.metal, mat.emission, false, true);
  return recessed(lit, mat.occlusion);
}

@fragment fn skinPrime() {}

@fragment fn skinFragment(f: SkinSurface) -> BwScene {
  var surface = shadeSkin(f, skinMaps(f));
  surface.motion = vec4f(f.displacement, 1.0);
  return surface;
}

@fragment fn skinMirror(f: SkinSurface) -> @location(0) vec4f {
  let tex = skinMaps(f);
  if (f.p.y < g.tide.x) { discard; }
  return bwMirror(shadeSkin(f, tex), f.p);
}
`
  )
}

interface Palette {
  uniforms: GPUBuffer[]
  groups: GPUBindGroup[]
  frame: number
}

// All costumes and actors share a single 146 KiB volume per device.
// The city sampler only repeats in U and V; the solid must wrap in W too.
interface Rind {
  texture: GPUTexture
  view: GPUTextureView
  sampler: GPUSampler
  users: number
}

const rinds = new WeakMap<GPUDevice, Rind>()

function acquireRind(device: GPUDevice): Rind {
  let rind = rinds.get(device)
  if (!rind) {
    const levels = scuteVolume(7701)
    const texture = device.createTexture({
      label: 'Scute cleavage and signed slopes',
      dimension: '3d',
      size: [SCUTE_SIDE, SCUTE_SIDE, SCUTE_SIDE],
      mipLevelCount: levels.length,
      format: 'rgba8snorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    for (let mipLevel = 0; mipLevel < levels.length; mipLevel++) {
      const side = SCUTE_SIDE >> mipLevel
      device.queue.writeTexture(
        { texture, mipLevel },
        levels[mipLevel],
        { bytesPerRow: side * 4, rowsPerImage: side },
        [side, side, side],
      )
    }
    const sampler = device.createSampler({
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    })
    rind = { texture, view: texture.createView(), sampler, users: 0 }
    rinds.set(device, rind)
  }
  rind.users++
  return rind
}

export class Skin {
  private readonly rind: Rind
  private readonly vertices: GPUBuffer
  private readonly gradients: GPUBuffer
  private readonly indices: GPUBuffer
  private readonly palette: Palette
  private second?: Palette
  private readonly paletteBytes: number
  private readonly charge = new Float32Array(pressureOffset + 8)
  private readonly words = new Uint32Array(this.charge.buffer)
  private readonly indexCount: number
  private readonly id: string

  private constructor(
    private readonly stage: Stage,
    rig: Rig,
    private readonly layout: GPUBindGroupLayout,
    private readonly main: GPURenderPipeline,
    private readonly mirror: GPURenderPipeline,
    private readonly shadow: GPURenderPipeline,
    private readonly silhouette: GPURenderPipeline,
    private readonly textures: GPUTexture[],
  ) {
    const { device } = stage
    this.id = rig.id
    this.indexCount = rig.indexCount
    this.paletteBytes = rig.boneCount * 64
    this.vertices = device.createBuffer({
      label: 'BWT1 skin vertices',
      size: rig.vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    })
    this.indices = device.createBuffer({
      label: 'BWT1 skin indices',
      size: rig.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    })
    const slopes = weightGradients(rig)
    this.gradients = device.createBuffer({
      label: 'BWT1 weight derivatives',
      size: slopes.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    })
    // These one-time uploads can happen between frames. They don't belong
    // to the submission counters of the last displayed frame.
    device.queue.writeBuffer(this.gradients, 0, slopes)
    device.queue.writeBuffer(this.vertices, 0, rig.vertices)
    device.queue.writeBuffer(this.indices, 0, rig.indices)
    this.rind = acquireRind(device)
    this.palette = this.bind()
  }

  private bind(): Palette {
    const { device } = this.stage
    const { layout, textures } = this
    // Keep the last presentation on the GPU. Queue order protects both
    // halves even with several submissions in flight; no palette copy or
    // extra upload, and no reference to mutable simulation or film poses.
    const uniforms = [0, 1].map(() =>
      device.createBuffer({
        label: 'Skin palette and ignition',
        size: this.paletteBytes + this.charge.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
    )
    const views = textures.map((t) => t.createView())
    const groups = uniforms.map((uniform, i) =>
      device.createBindGroup({
        label: 'Skinned armour',
        layout,
        entries: [
          { binding: 0, resource: { buffer: uniform } },
          { binding: 1, resource: views[0] },
          { binding: 2, resource: views[1] },
          { binding: 3, resource: views[2] },
          { binding: 4, resource: { buffer: uniforms[1 - i] } },
          { binding: 5, resource: this.rind.view },
          { binding: 6, resource: this.rind.sampler },
        ],
      }),
    )
    return { uniforms, groups, frame: -2 }
  }

  static async create(stage: Stage, rig: Rig): Promise<Skin> {
    const { device } = stage
    const fragment = GPUShaderStage.FRAGMENT
    const skinLayout = device.createBindGroupLayout({
      label: 'Skin palette and material',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | fragment, buffer: { type: 'uniform' } },
        { binding: 1, visibility: fragment, texture: {} },
        { binding: 2, visibility: fragment, texture: {} },
        { binding: 3, visibility: fragment, texture: {} },
        { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 5, visibility: fragment, texture: { viewDimension: '3d' } },
        { binding: 6, visibility: fragment, sampler: {} },
      ],
    })
    const layout = device.createPipelineLayout({ bindGroupLayouts: [stage.layout, skinLayout] })
    const module = device.createShaderModule({
      label: 'BWT1 skin',
      code: skinShader(rig),
    })
    const buffers = [vertexLayout, gradientLayout]
    const depth: GPUDepthStencilState = {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'less',
    }
    const pipelines = Promise.all([
      device.createRenderPipelineAsync({
        label: 'Skinned armour HDR',
        layout,
        vertex: { module, entryPoint: 'skinVertex', buffers, constants: { trackSkin: 1 } },
        fragment: { module, entryPoint: 'skinFragment', targets: sceneTargets },
        primitive: { cullMode: 'back' },
        depthStencil: { ...depth, depthWriteEnabled: false, depthCompare: 'equal' },
      }),
      device.createRenderPipelineAsync({
        label: 'Skinned armour planar reflection',
        layout,
        vertex: { module, entryPoint: 'skinVertex', buffers },
        fragment: {
          module, entryPoint: 'skinMirror', constants: { bwPlanar: 1 }, targets: [{ format: 'rgba16float' }],
        },
        primitive: { frontFace: 'cw', cullMode: 'back' },
        depthStencil: depth,
      }),
      device.createRenderPipelineAsync({
        label: 'Skinned silhouette',
        layout,
        vertex: { module, entryPoint: 'skinDepth', buffers: [vertexLayout] },
        primitive: { cullMode: 'back' },
        depthStencil: { ...depth, depthBias: 2, depthBiasSlopeScale: 1.2 },
      }),
      device.createRenderPipelineAsync({
        label: 'Skinned contact depth',
        layout,
        vertex: { module, entryPoint: 'skinDepth', buffers: [vertexLayout] },
        fragment: {
          module, entryPoint: 'skinPrime',
          targets: sceneTargets.map(({ format }) => ({ format, writeMask: 0 })),
        },
        primitive: { cullMode: 'back' },
        depthStencil: depth,
      }),
    ])
    const [compiled, ...maps] = await Promise.allSettled([
      pipelines,
      texture2D(device, rig.colorUrl, true),
      texture2D(device, rig.normalUrl),
      texture2D(device, rig.ormUrl),
    ])
    try {
      if (compiled.status === 'rejected') throw compiled.reason
      const textures = maps.map((map) => {
        if (map.status === 'rejected') throw map.reason
        return map.value
      })
      return new Skin(stage, rig, skinLayout, ...compiled.value, textures)
    } catch (error) {
      for (const map of maps) if (map.status === 'fulfilled') map.value.destroy()
      throw error
    }
  }

  prepare(pose: SkinPose | null, hide = 0, second = false): GPUBindGroup | null {
    if (!pose) return null
    if (pose.id !== this.id || pose.matrices.byteLength !== this.paletteBytes) {
      throw new Error(`Skin pose ${pose.id} does not match the loaded ${this.id} skeleton`)
    }
    // Two copies of one rig share the mesh, maps and pipelines, never the
    // pose: all queue writes take effect before either draw is submitted.
    const palette = second ? (this.second ??= this.bind()) : this.palette
    const { frame } = this.stage.stats
    const slot = frame & 1
    const uniform = palette.uniforms[slot]
    const { queue } = this.stage.device
    const { matrices } = pose
    this.charge[0] = pose.charge
    this.charge[1] = pose.emissive
    // Tint occupies RGB only. The top bit excludes an absent actor's
    // stale palette; sampleGrid independently excludes cuts and seeks.
    this.words[2] = (pose.color & 0xffffff) | (palette.frame === frame - 1 ? 0x80000000 : 0)
    palette.frame = frame
    this.words[3] = hide
    // A clean pose overwrites the first inverse span, even when reusing
    // an injured palette for a replay, rival or showroom.
    if (pose.scars) this.charge.set(pose.scars, 4)
    else this.charge[7] = 0
    // Leave the inactive suffix out of ordinary uploads. The flag is
    // always rewritten, including the first frame after a release or seek.
    let count = pose.scars ? pressureOffset : 8
    if (pose.pressure) {
      this.words[2] |= pressureBit
      this.charge.set(pose.pressure, pressureOffset)
      count = this.charge.length
    }
    queue.writeBuffer(uniform, 0, matrices.buffer, matrices.byteOffset, this.paletteBytes)
    queue.writeBuffer(uniform, this.paletteBytes, this.charge, 0, count)
    this.stage.stats.uploadBytes += this.paletteBytes + count * 4
    return palette.groups[slot]
  }

  draw(pass: GPURenderPassEncoder, view: number, group: GPUBindGroup, prime = false): void {
    pass.setPipeline(prime ? this.silhouette : view === 0 ? this.main : view === 4 ? this.mirror : this.shadow)
    pass.setBindGroup(1, group)
    pass.setVertexBuffer(0, this.vertices)
    if (!prime && (view === 0 || view === 4)) pass.setVertexBuffer(1, this.gradients)
    pass.setIndexBuffer(this.indices, 'uint32')
    pass.drawIndexed(this.indexCount)
    const { stats } = this.stage
    stats.drawCalls++
    stats.instances++
    stats.triangles += this.indexCount / 3
  }

  destroy(): void {
    this.vertices.destroy()
    this.gradients.destroy()
    this.indices.destroy()
    for (const uniform of this.palette.uniforms) uniform.destroy()
    if (this.second) for (const uniform of this.second.uniforms) uniform.destroy()
    for (const texture of this.textures) texture.destroy()
    if (--this.rind.users === 0) {
      this.rind.texture.destroy()
      rinds.delete(this.stage.device)
    }
  }
}
