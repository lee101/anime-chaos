import { ParticleKind } from '../core/scene'
import { AIR_SOURCES } from './air'
import { globals } from './frame'
import { lighting } from './lighting'
import { beamShader } from './beam'
import { windPath } from './wind-path'

// Keep the serial birth window long enough for smouldering vents to
// coexist with a collapse. Sort only occupied tiles, never the full ring.
export const PUFFS = 8192
export const SORT_BLOCK = 1024
export const FLECKS = 32768
export const PARTICLE_BYTES = 96 // immutable launch + local gust response
export const SPRITE_BYTES = 80
export const EXTINCTION_SIZE = 512

const common =
  globals +
  lighting +
  /* wgsl */ `
const FX_PUFFS = ${PUFFS}u;
const FX_FLECKS = ${FLECKS}u;
const FX_DUST = ${ParticleKind.Dust}u;
const FX_SOOT = ${ParticleKind.Soot}u;
const FX_FIRE = ${ParticleKind.Flame}u;
const FX_STEAM = ${ParticleKind.Steam}u;
const FX_SPRAY = ${ParticleKind.Spray}u;
const FX_TREAD = ${ParticleKind.Tread}u;
const FX_SPARK = ${ParticleKind.Spark}u;
const FX_CHIP = ${ParticleKind.Debris}u;
const FX_GLASS = ${ParticleKind.Glass}u;
const FX_RING = ${ParticleKind.ShockRing}u;
const FX_TRAIL = ${ParticleKind.SmokeTrail}u;
const FX_BREATH = ${ParticleKind.Breath}u;
const FX_PRESSURE = ${ParticleKind.Pressure}u;
// Native-res phases within an upward spray burst, not new emitters.
const FX_SHEET = 256u;
const FX_FROTH = 257u;
// The long-residence fraction of a ground release. It still participates
// in the same dust sort, hot-gas interaction, wake and extinction pass.
const FX_CURRENT = 258u;
// A slow feed on a real bearing, not the free flash or its flying fuel.
const FX_POOL = 259u;
// The two parts of a rupture share a launch but not a flame front.
const FX_CHARGE = 260u;

struct FxSprite {
  center: vec3f, width: f32,
  motion: vec3f, u: f32,
  color: vec3f, weight: f32,
  localLight: vec3f, seed: f32,
  kind: u32, angle: f32, age: f32, depth: f32,
}
// Source slot -> merged index -> intersecting hot parcel (one based).
// The high half of the draw word holds camera-only coverage compensation.
// Dust packs load/aspect and bed/upper sun visibility. Wet banks retain
// full precision for the flood test.
struct FxOrder { source: u32, sorted: u32, wake: vec2u }
fn fxSmoke(k: u32) -> bool { return k == FX_SOOT || k == FX_TRAIL; }
fn fxStoneLength(seed: f32) -> f32 { return 1.46 + fract(seed * 13.6) * 1.31; }
fn fxGlassSpan(seed: f32) -> vec2f {
  let cut = fract(seed * 13.6);
  return vec2f(0.65 + 0.57 * fract(seed * 37.31), 1.2 + 1.95 * cut * cut);
}
// Keep the full first angular moment through the heat gather. Projecting
// it onto the screen here would make a lamp behind a roll light its face.
// Bias the upper half so the packed float is always normal, even at rest.
fn fxLampAxis(v: vec3f) -> vec2f {
  return vec2f(bitcast<f32>(pack2x16float(vec2f(v.x, 2.0 + v.z))), v.y);
}
fn fxLampDir(axis: vec2f) -> vec3f {
  let side = unpack2x16float(bitcast<u32>(axis.x));
  return vec3f(side.x, axis.y, side.y - 2.0);
}
fn fxBank(k: u32) -> bool { return k == FX_DUST || k == FX_STEAM; }
fn fxSteamStretch(s: FxSprite) -> f32 {
  return 1.0 + 0.73 * length(unpack4x8snorm(u32(s.angle)).xyz);
}
// Settling grains spread on the horizontal plane. Short jets still rise;
// the long-lived fines have time to settle into a low oblate bank.
fn fxBankRatio(s: FxSprite, level: f32) -> f32 {
  if (s.kind == FX_STEAM) {
    let sea = 1.0 - smoothstep(0.0, max(2.0, s.width), abs(s.center.y - level));
    return 1.0 - sea * (0.39 + 0.28 * s.u);
  }
  let settled = smoothstep(0.36, 2.35, s.age);
  return mix(0.71 + 0.18 * s.seed, 0.30 + 0.14 * s.seed, settled);
}
// Three signed bytes fit exactly in a float. A negative word denotes
// an upright bank; its free axis lanes hold heading and circulation.
fn fxDustPose(s: FxSprite, load: u32) -> vec4f {
  let aspect = unpack2x16float(load).y;
  if (s.angle < 0.0) { return vec4f(0, 1, 0, aspect); }
  return vec4f(normalize(unpack4x8snorm(u32(s.angle)).xyz), aspect);
}
fn fxVertical(pose: vec4f) -> f32 {
  return sqrt(1.0 + (pose.w * pose.w - 1.0) * pose.y * pose.y);
}
fn fxHotWidth(s: FxSprite) -> f32 {
  let power = min(1.0, 0.5 * s.weight) * (1.0 - smoothstep(0.16, 0.94, s.u));
  return s.width * sqrt(power);
}
fn fxWakePose(bits: vec2u) -> vec4f {
  let w = vec4f(unpack2x16float(bits.x), unpack2x16float(bits.y));
  // Restore unit length before the conic and its inverse use this axis.
  return vec4f(w.xyz * inverseSqrt(max(1e-6, dot(w.xyz, w.xyz))), w.w);
}
fn fxWakeOffset(wake: vec4f, s: FxSprite) -> vec3f {
  // Keep a fifth of the added length on the feed side of a soot cap.
  // Short engine trails put nearly all their extension into the gap.
  let shift = select(0.395, 0.29, s.kind == FX_SOOT);
  return wake.xyz * (shift * s.width * (wake.w - 1.0));
}
`

export const simulationShader =
  common +
  windPath +
  /* wgsl */ `
struct FxBurst {
  pos: vec3f, radius: f32,
  velocity: vec3f, jitter: f32,
  kind: u32, count: u32, seed: u32, tint: u32,
  born: f32, size: f32, life: f32, strength: f32,
}
struct FxParticle {
  pos: vec3f, born: f32,
  velocity: vec3f, life: f32,
  tint: vec3f, width: f32,
  seed: f32, phase: f32, kind: u32, strength: f32,
}
// Only the response to the nonstationary wind needs memory. Keep it in
// the same slot (including across compaction), never in draw/sort order.
struct FxDrift {
  offset: vec3f, age: f32,
  velocity: vec3f, strain: f32, // accumulated eyewall strain
}
struct FxParcel { launch: FxParticle, drift: FxDrift }
struct FxAir {
  // Thermal (span -2): launch velocity instead of unit axis, vertical
  // flux instead of a stationary bound, intake speed instead of travel.
  center: vec3f, bound2: f32,
  axis: vec3f, span: f32,
  born: f32, life: f32, radius: f32, travel: f32,
}
struct FxRun { first: u32, count: u32, dst: u32, burst: u32 }
@group(1) @binding(0) var<storage, read> fxRuns: array<FxRun>;
@group(1) @binding(1) var<storage, read> fxBursts: array<FxBurst>;
@group(1) @binding(2) var<storage, read_write> fxPool: array<FxParcel>;
@group(1) @binding(3) var<storage, read_write> fxSprites: array<FxSprite>;
@group(1) @binding(4) var<storage, read_write> fxOrder: array<FxOrder>;
@group(1) @binding(5) var<uniform> fxAir: array<FxAir, ${AIR_SOURCES}>;

fn fxHash(n: u32) -> u32 {
  var x = n * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return (x >> 22u) ^ x;
}
fn fxRandom(n: u32) -> f32 { return f32(fxHash(n) >> 8u) * (1.0 / 16777216.0); }
fn fxBall(n: u32) -> vec3f {
  let y = 2.0 * fxRandom(n) - 1.0;
  let phi = 6.2831853 * fxRandom(n + 1u);
  let r = sqrt(max(0.0, 1.0 - y * y));
  return vec3f(cos(phi) * r, y, sin(phi) * r) * pow(fxRandom(n + 2u), 0.3333333);
}
fn fxSpawn(b: FxBurst, index: u32) -> FxParticle {
  let n = fxHash(b.seed + index);
  if (b.kind == FX_TREAD) {
    // Keep the contact and the signed travel interval exact. The
    // distribution is across the rolling strip, not a spherical burst.
    return FxParticle(b.pos, b.born, b.velocity, b.life, rgb(b.tint), b.size,
                      fxRandom(n), b.jitter, b.kind, b.strength);
  }
  let lateral = fxBall(n);
  // Correlate position and launch direction so an explosive shell expands
  // rather than throwing most of its fragments back through the centre.
  let scatter = 0.82 * lateral + 0.34 * fxBall(n + 3u);
  var p: FxParticle;
  p.pos = b.pos + lateral * b.radius;
  p.velocity = b.velocity + scatter * b.jitter;
  p.born = b.born;
  p.life = b.life;
  p.tint = rgb(b.tint);
  let measured = b.kind == FX_RING || b.kind == FX_BREATH || b.kind == FX_PRESSURE;
  p.width = b.size * select(0.68 + 0.72 * fxRandom(n + 6u), 1.0, measured);
  p.seed = fxRandom(n + 7u);
  p.phase = fxRandom(n + 8u) * 6.2831853;
  p.kind = b.kind;
  p.strength = b.strength;
  if (b.kind == FX_SOOT) {
    // The emitter already varies its throat with fuel and puff phase.
    // Do not break a continuous column by randomising it a second time.
    p.width = mix(b.size, p.width, 0.36);
    // The integer part identifies an outlet; keep the independent
    // random angle in turns so neither needs another particle lane.
    p.phase = f32(b.tint >> 24u) + p.phase * (0.9999 / 6.2831853);
  } else if (b.kind == FX_DUST && b.life > 2.7 && b.strength > 0.45 && b.size > 3.0) {
    // Only a dense, slowly settling load born on grade can overturn.
    // Keep short skins, wet residue and airborne shears in free flight.
    let bed = groundAt(b.pos.xz);
    if (b.pos.y <= bed + 2.1) {
      p.kind = FX_CURRENT;
      p.width = mix(b.size, p.width, 0.53);
      // Spread of a broadside impact is mostly horizontal. Keep the
      // location and speed of the one-particle, traced rolls intact.
      p.velocity.y = max(0.0, b.velocity.y + 0.27 * scatter.y * b.jitter);
      p.pos.y = max(b.pos.y, bed + 0.18) + 0.13 * lateral.y * b.radius;
    }
  } else if (b.kind == FX_FIRE && (b.tint >> 24u) == 255u) {
    p.kind = FX_CHARGE;
    // Keep the volume tied to fuel. A compact, fast vent ignites
    // first; the broader, richer heel consumes its air more slowly.
    p.width = mix(b.size, p.width, 0.25);
    if (index == 0u) {
      p.width *= 0.82;
    } else {
      p.velocity = 0.24 * b.velocity + scatter * b.jitter;
      p.strength *= 0.63;
    }
  } else if (b.kind == FX_FIRE && (b.tint >> 24u) != 0u) {
    // A traced pool stays rooted even when its neck accelerates past
    // the free-flight threshold. Preserve random turns below the tag.
    p.kind = FX_POOL;
    p.pos.y = b.pos.y;
    p.phase = -f32(b.tint >> 24u) - p.phase * (0.9999 / 6.2831853);
  } else if (b.kind == FX_FIRE && b.life >= 0.5 && b.strength < 2.0 &&
             dot(b.velocity, b.velocity) < 144.0) {
    let bed = groundAt(b.pos.xz);
    if (abs(b.pos.y - bed) <= 0.42) {
      p.kind = FX_POOL;
      p.pos.y = bed + 0.055;
    }
  } else if (b.kind == FX_CHIP && b.life < 0.5) {
    // The bed tracer runs above obstacles. Its heavy saltating grains
    // leave the pavement, not the middle of the cloud. Fit one hop and
    // rebound within the cleared flight instead of expiring aloft.
    let bed = groundAt(p.pos.xz);
    if (abs(b.pos.y - bed) < 1.6) {
      let hop = b.life * (0.60 + 0.17 * p.seed);
      p.pos.y = bed + 0.14 * p.width;
      p.velocity.y = 4.905 * hop - (p.pos.y - bed) / hop;
    }
  } else if (b.kind == FX_SPRAY && b.velocity.y > 1.0) {
    // Keep the wing's heading, but give its lip and entrained water
    // different lift. Overflow from a roof has no rising sheet.
    let fraction = fxRandom(n + 9u);
    if (fraction < 0.15) {
      p.kind = FX_SHEET;
      p.velocity = b.velocity + scatter * (0.76 * b.jitter);
      p.velocity.y *= 0.78 + 1.6 * fraction;
      p.pos.y = b.pos.y;
    } else if (fraction < 0.27) {
      p.kind = FX_FROTH;
      p.pos.y = b.pos.y;
    }
  }
  return p;
}

// Retain the first angular moment of the incident flashes. A fire just below
// a roll of soot should illuminate its lower folds, not tint the whole column.
// Broaden the footprint for large puffs while diluting small light sources.
struct FxIncident { energy: vec3f, direction: vec3f }
fn fxIncident(p: vec3f, width: f32) -> FxIncident {
  var energy = vec3f(0);
  var direction = vec3f(0);
  var total = 0.0;
  for (var n = 0u; n < u32(g.wind.w); n++) {
    let light = lightList[n];
    let delta = light.pos - p;
    let d2 = dot(delta, delta);
    let radius = light.radius + 0.36 * width;
    if (d2 * (1.0 - 0.6 * g.climate.y) >= radius * radius) { continue; }
    var weight = light.power * bwParcelPool(d2, light.radius, width);
    if (weight < 0.001) { continue; }
    // Test energetic paths once per parcel, never per sample in the
    // volume. A fire behind a closed bay cannot dye a whole dust bank.
    if (weight > 0.09 && d2 > 1.69) {
      let open = bwPoolPassage(p, light.pos, delta * inverseSqrt(d2), light.radius, d2);
      weight *= mix(1.0, open, smoothstep(0.09, 0.32, weight));
    }
    energy += rgb(light.color) * weight;
    direction += delta * (weight * inverseSqrt(d2 + 0.024 * width * width));
    total += weight;
  }
  return FxIncident(energy / (1.0 + 0.068 * total), direction / max(total, 0.001));
}

// At the scale of a drop or bank the discharge is a line source. Evaluate
// once per parcel, leaving its projected folds to scatter the incident light.
fn fxWetFlash(p: vec3f) -> vec3f {
  let delta = bwBoltPoint(p) - p;
  let ray = p - g.eye.xyz;
  let d2 = dot(delta, delta);
  let forward = max(0.0, dot(ray, delta)) * inverseSqrt((1.0 + dot(ray, ray)) * (144.0 + d2));
  let flux = g.bolt.w / ((1.0 + 0.00023 * d2) * (1.0 - 0.58 * forward * forward));
  return vec3f(0.39, 0.54, 0.82) * flux;
}

// Mean velocity over the entrained part of the trajectory. The column
// starts buoyant, then bends into the trades as the gas loses lift.
// Use the same flow for the wake left by an isolated vent.
fn fxSootFlow(t: f32, u: f32, seed: f32) -> vec3f {
  let wind = 0.71 + 0.34 * t / (1.8 + t);
  return g.wind.xyz * wind + vec3f(0, 5.87 + 0.46 * seed - 2.42 * u, 0);
}

// Deform the undisturbed, advected parcel, never last frame's result. Only
// gas already aloft at the impulse is carried: a blast can't double-launch
// its own fireball or pull a newborn tongue away from the burning surface.
fn fxDisplace(center: vec3f, born: f32, count: u32, response: f32) -> vec4f {
  var offset = vec3f(0);
  var draw = vec3f(0);
  for (var i = 0u; i < count; i++) {
    if (fxAir[i].span == -2.0) {
      // Rising exhaust carries a compact vortex. Mid-chord transport
      // follows the launch, then yields to the prevailing wind. Unlike
      // the pressure impulse, the intake catches newly delivered fuel.
      let a = fxAir[i];
      let t = g.eye.w - a.born;
      if (t <= 0.0 || response == 0.0) { continue; }
      let dt = min(t, g.eye.w - born);
      let mid = t - 0.5 * dt;
      let run = mid / (1.0 + 0.59 * mid);
      let head = a.center + a.axis * run + (g.wind.xyz + vec3f(0, 6, 0)) * (mid - run);
      let q = (center - head) / a.radius;
      let core = 1.0 - dot(q, q);
      if (core <= 0.0) { continue; }
      // Axisymmetric stream function r²(1-r²-h²)³/2. Air enters
      // below the waist, rises in the stem, spills and sinks at the
      // rim. Both flow and its derivative vanish on the outer shell.
      let roll = vec3f(0, core - 3.0 * dot(q, q), 0) + 3.0 * q * q.y;
      let sweep = dt * a.travel * core * core * (1.0 - smoothstep(0.34, 1.0, t / a.life));
      draw += roll * sweep;
      continue;
    }
    let delta = center - fxAir[i].center;
    let d2 = dot(delta, delta);
    if (d2 >= fxAir[i].bound2 || born >= fxAir[i].born) { continue; }
    let a = fxAir[i];
    let u = (g.eye.w - a.born) / a.life;
    let gain = a.travel * smoothstep(0.0, 0.11, a.born - born);
    if (a.span > 0.0) {
      // Short capsule from the previous solved pose to this one. Split
      // around the moving limb, then draw both flanks into its slipstream.
      let axial = dot(delta, a.axis);
      let near = delta - a.axis * clamp(axial, -a.span, a.span);
      let r2 = dot(near, near) / (a.radius * a.radius);
      if (r2 >= 1.0) { continue; }
      let side = delta - a.axis * axial;
      let normal = side * inverseSqrt(dot(side, side) + 0.024 * a.radius * a.radius);
      let turn = smoothstep(0.10, 0.86, u);
      let drag = a.axis * (0.51 + 0.24 * turn);
      let part = normal * (0.91 - 1.27 * turn);
      let envelope = smoothstep(0.0, 0.18, u) * (1.0 - smoothstep(0.24, 1.0, u));
      offset += (drag + part) * (gain * envelope * (1.0 - r2) * (1.0 - r2));
    } else {
      // Invert the visible front's expansion to obtain local arrival time.
      // Pressure travels linearly on its oblate hull, a ground shock slows.
      var range2 = d2;
      if (a.span < 0.0) {
        let polar = dot(delta, a.axis);
        range2 += polar * polar * (1.0 / (0.38 * 0.38) - 1.0);
      }
      let r = sqrt(range2) / a.radius;
      if (r >= 1.0) { continue; }
      var arrival = select(r, 1.0 - r, a.travel < 0.0);
      if (a.span == 0.0) { arrival = max(0.0, 1.0 - sqrt((1.0 - r) / 0.96)); }
      let lag = u - arrival;
      if (lag <= 0.0) { continue; }
      let wave = smoothstep(0.0, 0.15, lag) * (1.0 - smoothstep(0.17, 0.82, lag));
      let fade = (1.0 - smoothstep(0.66, 1.0, u)) * (1.0 - r * r);
      let normal = delta * inverseSqrt(d2 + 0.003 * a.radius * a.radius);
      // A toroidal roll: the leading face pushes out, the trailing
      // shoulder turns up and folds back over the spent front.
      let turn = smoothstep(0.05, 0.53, lag);
      let lift = vec3f(0, 1, 0) - normal * normal.y;
      let flow = normal * (1.0 - 1.22 * turn) + lift * (0.11 + 0.83 * turn);
      offset += flow * (gain * wave * fade);
    }
  }
  // Test only the extra chord. An intact deck can arrest the updraft
  // without affecting the underlying pressure impulse.
  if (any(draw != vec3f(0))) {
    draw *= response * inverseSqrt(1.0 + dot(draw, draw) / 36.0);
    draw *= bwThrough(center, center + draw);
    offset += draw;
  }
  // Overlapping impacts saturate smoothly instead of throwing gas through
  // a city block. The limit is in metres, independent of the frame rate.
  let limit = inverseSqrt(1.0 + dot(offset, offset) * (1.0 / 100.0));
  return vec4f(offset * limit, length(draw) * limit);
}

// The live flood mesh, not mean tide, decides where a returning drop
// disappears. A dry cell inside its extent is authoritative.
fn fxWaterLevel(xz: vec2f) -> f32 {
  if (bwFlood.size.x != 0u) {
    let cell = (xz - bwFlood.origin) / bwFlood.step;
    if (all(cell >= vec2f(0)) && all(cell <= vec2f(bwFlood.size) - 1.0)) {
      let water = bwFloodAt(xz);
      return select(-10000.0, water.x, water.z > 0.00001);
    }
  }
  return g.tide.x;
}

// Probe only the additional flight due to wind. The original release
// already owns its traced clearance. Resolve thin decks even at 80 m/s.
fn fxObstructed(at: vec3f, step: vec3f) -> bool {
  let start = (at - bwCoverOrigin()) / bwCell;
  let path = step / bwCell;
  let span = abs(path);
  let count = clamp(ceil(max(span.x, max(span.y, span.z))), 1.0, 5.0);
  for (var i = 1.0; i <= count; i += 1.0) {
    let q = start + path * (i / count);
    // The outer Z rows store practical lights and deck stamps, not cover.
    if (any(q < vec3f(0, 0, 2)) || any(q >= vec3f(256, 256, 255))) { continue; }
    let cell = vec3u(q);
    let word = cell.x + 256u * cell.z + (cell.y >> 5u) * 65536u;
    if ((bwCover[word] & (1u << (cell.y & 31u))) != 0u) { return true; }
  }
  return false;
}

fn fxGlassArea(seed: f32) -> f32 { return 0.009 + 0.014 * (1.0 - seed); }

// Integrate the *difference* from the analytic trajectory, not a second
// copy of gravity or the trades. Solve linear drag exactly on each short
// chord. A change of circulation cannot unwind metres already travelled.
fn fxAdvect(slot: u32, fresh: bool, p: FxParticle, s: FxSprite, base: vec3f, drag: f32) -> FxDrift {
  var d = fxPool[slot].drift;
  if (s.age <= d.age) { return d; }
  let live = g.cyclone.x > 0.0;
  let k = p.kind;
  let gas = fxSmoke(k) || k == FX_STEAM;
  let powder = k == FX_DUST || k == FX_CURRENT;
  let grit = k == FX_CHIP || k == FX_GLASS;
  let spray = k == FX_SPRAY || k == FX_SHEET || k == FX_TREAD;
  let froth = k == FX_FROTH;
  let jet = k == FX_BREATH;
  // Do not give a bank that the foot just reached its whole lifetime
  // in the vortex. Backdate newly uploaded bursts, including a seek, only
  // over a short interval where the measured translation is predictive.
  let dt = min(s.age - d.age, select(1.0 / 60.0, 1.2, fresh || d.age > 0.0));
  let crown = select(0.0, min(1.6, 0.11 * s.width), powder);
  let samplePoint = s.center + vec3f(0, crown, 0);
  if (d.age == 0.0) {
    // Reject a whole skipped span outside the swept skirt before
    // subdividing it. With no prior drift this is necessarily live.
    let q = samplePoint.xz - g.spout.xy - (samplePoint.y - g.spout.z) * g.shear.xy;
    let span = 4.0 * g.spout.w + dt * (length(base.xz - g.shear.zw) + abs(base.y) * length(g.shear.xy));
    if (dot(q, q) >= span * span) { return d; }
  }
  let steps = max(1.0, ceil(dt * 60.0 - 0.001));
  let h = dt / steps;
  let fine = 1.0 - p.seed;
  var rate = drag;
  var area = 0.0;
  if (gas) {
    // An atomised bank retains more slip than the dry products of a
    // flame. A bulky roll takes longer to turn than a fine exhaust wisp.
    rate = select(15.0 + 12.0 * fine, 6.4 + 9.0 * fine, k == FX_STEAM);
  } else if (powder) {
    rate = select(2.7 + 4.6 * fine, 1.3 + 2.2 * fine, k == FX_CURRENT);
  } else if (s.kind == FX_FIRE) { rate = 4.7 + 3.8 * fine; }
  else if (froth) { rate = 1.4; }
  else if (jet) { rate = 0.72 + 1.27 * fine; }
  else if (grit) {
    // 1/2 rho Cd A / m, in inverse metres. Broken concrete scales as
    // volume; on tumbling glazing the thickness sets the areal mass.
    area = select(0.00068 / p.width, fxGlassArea(p.seed), k == FX_GLASS);
    rate = 0.045;
  } else {
    // A suspended spray parcel breaks into fine drops more readily
    // than the contiguous lip. Slag has a much larger ballistic load.
    area = select(0.00049, select(0.0048, 0.0012, k == FX_SHEET), spray) / p.width;
  }
  var strain = 0.0;
  for (var n = 0.0; n < steps; n += 1.0) {
    let ago = (steps - n - 0.5) * h;
    let f = ago / s.age;
    // Quadratic through birth, current position and current tangent;
    // exact for chips and a short local interpolation for a rolling puff.
    let at = samplePoint + (p.pos - s.center) * (f * f) - base * (ago * (1.0 - f)) + d.offset;
    var air = vec3f(0);
    if (live) {
      let squall = fxWindSample(at + 0.5 * h * d.velocity, ago);
      air = squall.xyz;
      if (gas) { strain += squall.w * h; }
      if (froth) { air = vec3f(air.x, 0, air.z) * 0.074; }
      if (jet) {
        // A pressure jet has an actual traced end. Bend the mixing
        // layer sideways, never accelerate the nose through a blocker.
        air -= s.motion * dot(air, s.motion);
        air *= 0.38 * (1.0 - 0.77 * smoothstep(0.79, 2.32, s.weight));
      }
    }
    var response = rate;
    if (area > 0.0 && any(air != vec3f(0))) {
      let relative = g.wind.xyz + air - base;
      let extra = area * length(relative - d.velocity) * smoothstep(0.0, 28.0, length(air));
      response += extra;
      air = mix(select(air, vec3f(0), grit), relative, extra / response);
    }
    let gain = 1.0 - exp(-response * h);
    var shift = air * h + (d.velocity - air) * (gain / response);
    d.velocity = mix(d.velocity, air, gain);
    if (live && any(shift != vec3f(0)) && fxObstructed(at, shift)) {
      // A ceiling arrests lift, a facade arrests the horizontal draw.
      // Preserve the unobstructed component instead of crossing the wall.
      let slide = vec3f(shift.x, 0, shift.z);
      if (!fxObstructed(at, slide)) {
        shift = slide;
        d.velocity.y = 0.0;
      } else {
        shift -= slide;
        d.velocity = vec3f(0, d.velocity.y, 0);
        if (fxObstructed(at, shift)) { shift = vec3f(0); d.velocity = vec3f(0); }
      }
    }
    d.offset += shift;
  }
  if (d.age == 0.0 && all(d.offset == vec3f(0)) && all(d.velocity == vec3f(0))) { return d; }
  d.strain += strain;
  d.age = s.age;
  fxPool[slot].drift = d;
  return d;
}

// Match both ends and tangents of the wind displacement. A torn sheet
// can expose most of the arc; a tiny bead exposes only its last few ms.
fn fxWindChord(d: FxDrift, shutter: f32, age: f32) -> vec3f {
  let u = shutter / max(age, 0.00001);
  return d.offset * (u * u * (3.0 - 2.0 * u)) + d.velocity * (shutter * (1.0 - u) * (1.0 - u));
}

fn fxEvaluate(p: FxParticle, puff: bool, id: u32, slot: u32, fresh: bool) -> FxSprite {
  var s: FxSprite;
  let t = g.eye.w - p.born;
  let current = p.kind == FX_CURRENT;
  let pool = p.kind == FX_POOL;
  let rupture = p.kind == FX_CHARGE;
  let k = select(select(p.kind, FX_DUST, current), FX_FIRE, pool || rupture);
  let pressure = k == FX_PRESSURE;
  let breath = k == FX_BREATH;
  let strength = select(p.strength, abs(p.strength), pressure);
  if (t < 0.0 || t >= p.life || p.width <= 0.0 || strength <= 0.0) { return s; }
  let u = t / p.life;
  let h = p.seed;
  let ring = k == FX_RING;
  let fire = k == FX_FIRE;
  let dust = k == FX_DUST;
  var dustBed = 0.0;
  var dustPose = vec4f(0, 1, 0, 1);
  var entrained = 0.0;
  var attachment = 0.0;
  var stretch = 0.0;
  var displacement = vec3f(0);
  let soot = k == FX_SOOT;
  let trail = k == FX_TRAIL;
  let spark = k == FX_SPARK;
  let spray = k == FX_SPRAY;
  let tread = k == FX_TREAD;
  let sheet = k == FX_SHEET;
  let froth = k == FX_FROTH;
  s.kind = k;
  s.seed = h;
  s.u = u;
  s.age = t;
  s.width = p.width;
  s.weight = strength;
  let spin = select(-1.0, 1.0, h > 0.5);

  let gravity = vec3f(0, -9.81, 0);
  var drag = 0.0;
  var travel = 0.0;
  var terminal = vec3f(0);
  var tangent = p.velocity;
  var floorY = 0.0;
  let wet = k == FX_STEAM && abs(p.pos.y - g.tide.x) < 3.5;
  var powderJet = 0.0;
  // Pose undisturbed flight from the immutable launch at simulation age.
  if (pressure) {
    // Velocity is the unit polar axis, not a displacement. Reverse the
    // front itself on pull; keep the centre locked to the selected point.
    let inward = p.strength < 0.0;
    let radius = select(u, 1.0 - u, inward);
    s.center = p.pos;
    s.motion = p.velocity;
    s.width *= radius;
    s.angle = p.phase + select(1.0, -1.0, inward) * (1.6 + 1.2 * h) * u;
    s.weight *= (1.0 - smoothstep(0.70, 1.0, u)) * smoothstep(0.0, 0.09, radius);
  } else if (breath) {
    // Flight time comes from the traced path. Entrain only perpendicular
    // to launch so a short burst against cover doesn't slow or balloon.
    let speed = length(p.velocity);
    let axis = p.velocity / max(0.001, speed);
    let mixing = min(u, 2.3 * t);
    // A pressure wave runs through successive releases, while individual
    // eddies peel more slowly away from it. Keep the prolate nose within
    // the allowance made by the launch trace, even on a short flight.
    let spine = smoothstep(0.79, 2.32, strength);
    let wave = 20.0 * p.born + 7.5 * t;
    let phase = p.phase + spin * (8.3 + 4.1 * h) * t;
    let curl = vec3f(sin(phase), cos(phase * 1.37), cos(phase));
    let eddy = mix(curl, vec3f(cos(wave), sin(wave * 1.37), sin(wave)), 0.68 * spine);
    let drift = (g.wind.xyz * 0.24 + vec3f(0, 4.7, 0)) * t
        + eddy * (p.width * (0.14 + 0.17 * h));
    fxOrder[id].wake = vec2u(bitcast<u32>(speed), bitcast<u32>(spine));
    s.center = p.pos + p.velocity * t + (drift - axis * dot(drift, axis)) * mixing;
    s.width *= 1.0 + mixing * (0.78 + 0.41 * h);
    s.motion = axis;
    // Axial/transverse ratio. Start inside the lip, then overlap the
    // preceding parcel even in a profile view of a fast, narrow stream.
    s.angle = mix(0.85, 1.66 + 0.42 * h, smoothstep(0.0, 0.72 * p.width, speed * t));
    // Lateral mixing consumes the exposed filaments first. Narrow the
    // spent fuel without changing the axial clearance reserved at launch.
    let strip = smoothstep(0.08, 0.87, u) * (0.34 - 0.19 * spine);
    s.width *= 1.0 - strip;
    s.angle /= 1.0 - strip;
    s.weight *= 1.0 - smoothstep(0.64 + 0.12 * h, 1.0, u);
  } else if (ring) {
    s.center = p.pos + p.velocity * t;
    s.center.y = max(s.center.y, groundAt(s.center.xz) + 0.22);
    s.width *= 0.04 + 0.96 * (u * (2.0 - u));
    s.weight *= 1.0 - smoothstep(0.04, 1.0, u);
  } else if (puff) {
    drag = select(1.18, 1.94, fire) * select(0.8 + 0.4 * h, 0.94 + 0.12 * h, soot);
    travel = (1.0 - exp(-drag * t)) / drag;
    let growth = (1.0 - exp(-2.4 * u)) * 1.1;
    let lift = select(select(2.7, 4.2, fire), 0.15, dust || trail);
    var wind = g.wind.xyz * select(0.91, 0.48, dust) + vec3f(0, lift, 0);
    let phase = select(p.phase, 6.2831853 * fract(abs(p.phase)), soot || (pool && p.phase < 0.0));
    let curl = phase + spin * (1.25 + 0.75 * h) * (t - 0.32 * t * u);
    let drift = vec3f(cos(curl), 0.53 * sin(curl + phase), sin(curl));
    var eddy = drift * (min(p.width * 0.14, 1.3) * travel);
    var rollRate = fract(11.73 * h);
    if (fire) {
      entrained = drag * travel;
    } else if (soot) {
      wind = fxSootFlow(t, u, h);
      // A shared cross-stream roll, bounded in metres. Modulating the
      // accumulated wind displacement would jerk old smoke backwards.
      let outlet = dot(p.pos, vec3f(0.12, 0.047, -0.097));
      let wave = outlet + 0.95 * p.born + 0.43 * t;
      let crosswind = vec2f(-wind.z, wind.x) * inverseSqrt(1.0 + dot(wind.xz, wind.xz));
      let sway = crosswind * sin(wave);
      let shear = vec3f(sway.x, 0.58 * cos(wave), sway.y);
      eddy += (shear + (0.12 + 0.31 * growth) * drift) * (min(5.3, 0.65 * p.width) * growth);
      // Hot updrafts draw a narrow stem past the falling seat; cool
      // residue joins the crosswind sooner. The extra rise saturates in
      // metres and starts with zero velocity, preserving launch momentum.
      let draft = smoothstep(2.6, 13.0, p.velocity.y) * smoothstep(0.19, 0.68, strength);
      let head = smoothstep(8.0, 21.0, p.velocity.y);
      wind.y += (9.4 * draft + 3.8 * head) / (1.0 + 0.32 * t);
      // Roll out of the throat into two counter-moving sheets. Nearby
      // launches take the same turn; the fastest stream climbs through it.
      // Neighbouring mouths share the large crosswind roll, but not
      // the beat of their throats. Advance each tagged stream a golden
      // angle, keeping successive packets from the same outlet in step.
      let surge = sin(1.8 * outlet + 6.6 * p.born + 2.399963 * floor(p.phase));
      let turn = draft * travel * (1.0 - u);
      eddy += vec3f(sway.x, surge, sway.y) * (2.1 * turn);
      let compact = 1.0 - 0.20 * draft * (1.0 - smoothstep(0.06, 0.40, u));
      let spread = (0.69 + 1.34 * growth) * (1.0 + 0.10 * h * growth);
      s.width *= spread * compact;
      // Carbon condenses behind the hot face. Once conversion completes
      // conserve the projected integral as air mixes in. Rain removes
      // mass from both the camera and light paths (half-life 2.5 s).
      let mixture = 1.0 + 0.36 * draft * surge;
      let carbon = 1.0 - 0.82 * draft * (1.0 - smoothstep(0.04, 0.36, t));
      let charge = 1.22 + 0.27 * head + 0.18 * smoothstep(0.58, 1.26, strength);
      let column = min(1.0, charge / spread) / compact;
      s.weight *= mixture * carbon * column * column * exp2(-0.40 * g.climate.z * t);
      // The leading skin turns over faster than the entrained stem. Keep
      // this rate fixed at launch so dissipation never reverses the roll.
      rollRate += 0.73 * head * smoothstep(0.45, 1.1, strength);
    } else if (current) {
      // A gravity current grows by entraining air in proportion to
      // distance travelled. The head fattens quickly, then slumps
      // vertically rather than widening indefinitely in the wind.
      let speed = length(p.velocity.xz);
      let axis = select(vec2f(cos(p.phase), sin(p.phase)), p.velocity.xz / max(speed, 0.01), speed > 0.01);
      let drive = saturate((speed + 0.67 * p.velocity.y) / 9.0);
      // The skin is already away; the bed must accelerate from rest.
      // Overturn on the gravity time of this actual load, sqrt(D/g).
      // Large stocks therefore bloom behind the fast, thin lip rather
      // than flashing to full width on the breaking floor's first beat.
      let turn = t * (0.83 + 0.79 * drive) * sqrt(9.81 / p.width);
      let fill = turn * turn / (1.0 + turn * turn);
      let settle = smoothstep(0.36, 0.91, u);
      let crest = fill * (1.0 - settle);
      let ratio = 0.36 + 0.12 * h + (0.23 + 0.19 * drive) * crest;
      dustPose.w = ratio;
      s.angle = -1.0 - f32(pack4x8snorm(vec4f(axis, drive, 0)));
      s.width *= 0.74 + 1.43 * fill;
      // The roll lags the fast skin. Only the dilute residue follows
      // the crosswind; transverse motion dies away with circulation.
      let sway = vec2f(-axis.y, axis.x) * (0.062 * p.width * crest * sin(curl));
      let xz = p.pos.xz + p.velocity.xz * travel + sway
          + wind.xz * ((t - travel) * (0.19 + 0.55 * settle));
      let raise = min(0.24 * s.width, p.velocity.y * travel);
      s.center = vec3f(xz.x, p.pos.y + raise, xz.y);
      s.weight *= (1.06 + 0.34 * crest) / (1.0 + 1.38 * settle);
    } else if (dust) {
      // Roll the decelerating jet back over itself, not up at soot speed.
      let axis = p.velocity.xz / max(1.0, length(p.velocity.xz));
      let roll = curl + 0.5 * spin;
      eddy += vec3f(axis.x * cos(roll), 0.83 * sin(roll), axis.y * cos(roll))
          * (min(1.45, 0.18 * p.width) * growth);
      let settle = smoothstep(0.36, 2.35, t);
      let spread = settle * min(0.62 * p.width, 0.81 * t) * (0.64 + 0.6 * h);
      eddy += vec3f(axis.x, 0, axis.y) * spread;
      // Falling grains retain the separating deck's velocity, then
      // approach terminal speed under linear drag. Gravity displaces
      // the grains, not the carrying air used for the slip direction.
      let falling = smoothstep(0.8, 5.0, -p.velocity.y);
      wind.y -= settle * (0.63 + 0.55 * h) * (1.0 - falling);
      eddy.y -= (9.81 / drag) * (t - travel) * falling;
      s.width *= 1.0 + settle * (0.21 + 0.18 * h);
    } else if (k == FX_STEAM && abs(p.pos.y - g.tide.x) < 3.5 && p.velocity.y > 0.0) {
      // The atomised foot loses lift below the crest. Do not turn the
      // descending overflow from a deck into an ascending cloud.
      wind.y = 0.38;
      eddy.y -= p.velocity.y * travel * (0.17 + 0.48 * u);
    }
    if (!current) {
      s.center = p.pos + p.velocity * travel + wind * (t - travel) + eddy;
      if (!soot) {
        s.width *= select(select(0.65 + 1.65 * growth, 1.0 + 1.6 * growth, trail),
                          0.6 + 0.75 * growth, fire);
        if (rupture) {
          // The pressure wave can outrun the reaction. Expand from a
          // finite throat at the turbulent burn speed plus vent shear,
          // decelerating as the front entrains air. Apply before heat
          // coupling, floor contact and sorting, not just to the mask.
          let run = (42.0 + 0.77 * length(p.velocity)) * t;
          s.width = min(s.width, p.width * (0.16 + 2.0 * run / (p.width + run)));
        }
      }
    }
    tangent = mix(p.velocity, wind, drag * travel);
    if (dust && !current) {
      // Slip relative to the carrying air draws a wing out behind the
      // fast grains. Spend the strain first on opening the settled bank;
      // change principal axis only at the spherical crossing.
      let slip = (p.velocity - wind) * travel;
      let run = length(slip);
      let bank = fxBankRatio(s, g.tide.x);
      // The ejecta fan out as they entrain still air. Keep the leading
      // edge and mass but limit the length of the fast, narrow phase.
      let strain = min(2.23, 2.85 * run / s.width) * (1.0 - smoothstep(0.23, 1.43, t));
      let aspect = bank + strain;
      dustPose.w = aspect;
      // A fractured joint expels fine, pale mineral flour horizontally.
      // Charge the lip, not the settled bank or falling coarse spall.
      powderJet = smoothstep(0.17, 1.47, strain) * smoothstep(2.0, 9.0, length(p.velocity.xz))
          * (1.0 - smoothstep(0.18, 0.70, abs(p.velocity.y) / max(1.0, length(p.velocity))));
      s.weight *= 1.0 + 0.27 * powderJet;
      // Keep volume and integrated column (weight * width² * aspect)
      // fixed. Most of the new length trails the measured leading edge.
      if (strain > 0.0) {
        let radius = pow(bank / aspect, 0.33333333);
        if (aspect > 1.0) {
          dustPose = vec4f(slip / run, aspect);
          s.center -= dustPose.xyz * (0.43 * s.width * max(0.0, radius * aspect - 1.0));
        }
        s.width *= radius;
        s.weight *= radius;
      }
    }
    floorY = groundAt(s.center.xz);
    let bed = select(floorY, max(floorY, g.tide.x), wet);
    if (current) {
      // The lower chord always intersects the real bed, even when a
      // high-speed pile-up pumps the crest. A later wake may lift it.
      let radius = 0.5 * s.width * dustPose.w;
      s.center.y = bed + clamp(s.center.y - bed, 0.28 * radius, 0.62 * radius);
    } else {
      s.center.y = max(s.center.y, bed + 0.08 * s.width);
    }
    // Fast roll on release, then entrainment. Dust uses the axis instead.
    if (!dust && k != FX_STEAM) {
      s.angle = phase + spin * ((0.31 + rollRate * 0.68) * travel + (0.07 + rollRate * 0.14) * t);
    }
  } else if (froth) {
    let slide = vec3f(p.velocity.x, 0, p.velocity.z);
    travel = (1.0 - exp(-2.8 * t)) / 2.8;
    s.center = p.pos + slide * travel + vec3f(g.wind.x, 0, g.wind.z) * (0.08 * (t - travel));
    s.center.y = select(p.pos.y, g.tide.x, abs(p.pos.y - g.tide.x) < 1.0) + 0.11;
    tangent = slide * (1.0 - 2.8 * travel);
  } else if (tread) {
    // A tread element peeling off the road at angle a has forward
    // speed v(1-cos a) and lift v sin a. A smaller jet escapes the
    // outboard shoulder. The body shelters the new bank from the wind.
    let speed = length(p.velocity);
    let sine = 0.286 + 0.083*h;
    let crossflow = vec3f(-p.velocity.z, 0, p.velocity.x) * (sign(p.phase) * (0.14 + 0.05*h));
    let launch = (1.0 - sqrt(1.0 - sine*sine)) * p.velocity + crossflow +
                 vec3f(0, min(4.1, sine*speed), 0);
    // The parcel starts empty. Sweep forward from the wet contact
    // during its metering interval instead of emitting a whole trailing
    // strip at once and letting the wheel run away from it for four ticks.
    let dt = min(t, abs(p.phase));
    let head = t - dt;
    drag = 3.1 + 1.6*h;
    travel = (1.0 - exp(-drag*head)) / drag;
    terminal = gravity / drag + 0.31 * g.wind.xyz;
    tangent = mix(launch, terminal, drag * travel);
    s.center = p.pos + p.velocity * dt + launch * travel + terminal * (head - travel);
    let chord = (1.0 - exp(-drag*dt)) / drag;
    s.motion = (p.velocity - terminal) * dt - (tangent - terminal) * chord;
    let middle = travel + 0.5 * (1.0 - drag * travel) * chord;
    s.width += (0.97 + 0.21*speed) * middle;
    let length = speed * dt;
    let fill = length / (length + 0.63 * s.width);
    s.weight *= fill * (1.0 - smoothstep(0.43, 1.0, u)) * (p.width / s.width);
  } else if (spark || spray || sheet) {
    let phase = p.phase * (1.0 / 6.2831853);
    let molten = smoothstep(0.062, 0.153, p.width);
    let waterDrag = select(1.16 - 0.62 * h, 0.43 + 0.24 * phase, sheet);
    drag = select(waterDrag, (0.86 + h * 0.65) * (1.0 - 0.48 * molten), spark);
    travel = (1.0 - exp(-drag * t)) / drag;
    terminal = gravity / drag + g.wind.xyz;
    s.center = p.pos + p.velocity * travel + terminal * (t - travel);
    tangent = mix(p.velocity, terminal, drag * travel);
  } else if (k == FX_GLASS) {
    // First-order match to quadratic drag at launch. A rational travel
    // time keeps the ground crossing quadratic as well. Include a falling
    // slip scale for panes released nearly at rest in the prevailing wind.
    let slip = p.velocity - g.wind.xyz;
    drag = 0.5 * fxGlassArea(h) * sqrt(64.0 + dot(slip, slip));
    let retain = 1.0 / (1.0 + drag * t);
    travel = t * retain;
    s.center = p.pos + g.wind.xyz * t + (slip + 0.5 * gravity * t) * travel;
    tangent = g.wind.xyz + slip * (retain * retain) + gravity * (0.5 * travel * (1.0 + retain));
  } else {
    s.center = p.pos + p.velocity * t + 0.5 * gravity * t * t;
    tangent += gravity * t;
  }

  var drift: FxDrift;
  if (!ring && !pressure && (g.cyclone.x > 0.0 || fxPool[slot].drift.age > 0.0)) {
    drift = fxAdvect(slot, fresh, p, s, tangent, drag);
    if (drift.age > 0.0) {
      if (breath) {
        let allowance = 0.39 * s.width;
        drift.offset *= allowance * inverseSqrt(allowance * allowance + dot(drift.offset, drift.offset));
      }
      s.center += drift.offset;
      if (g.cyclone.x > 0.0 && s.center.y < max(g.tide.x, bwFlood.high) + 1.0) {
        let water = fxWaterLevel(s.center.xz);
        if (froth) {
          if (water <= groundAt(s.center.xz)) { return s; }
          s.center.y = water + 0.11;
        } else if (s.center.y < water) {
          if (k == FX_STEAM) { s.center.y = water + 0.08 * s.width; }
          else if ((!spray && !sheet) || tangent.y + drift.velocity.y <= 0.0) { return FxSprite(); }
        }
      }
      if (puff && !breath) {
        floorY = groundAt(s.center.xz);
        s.center.y = max(s.center.y, floorY + 0.08 * s.width);
        if (dust && dustPose.w < 1.0) {
          let lift = smoothstep(0.05, 0.61, drift.offset.y / s.width);
          let aspect = mix(dustPose.w, 0.91, lift);
          s.weight *= dustPose.w / aspect;
          dustPose.w = aspect;
        }
      }
    }
  }
  if (puff && !breath && !ring) {
    let sources = fxRuns[0].count;
    if (sources > 0u) {
      // The bed has far more inertia than the airborne fines. Keep a
      // flash on its own ballistic trajectory until entrainment starts.
      let coupling = select(select(1.0, 0.22, current), entrained, fire);
      let wake = fxDisplace(s.center, p.born, sources, coupling);
      displacement = wake.xyz * select(1.0, 0.78, dust);
      stretch = wake.w;
      if (any(displacement != vec3f(0))) {
        s.center += displacement;
        floorY = groundAt(s.center.xz);
        let movedBed = select(floorY, max(floorY, g.tide.x), wet);
        s.center.y = max(s.center.y, movedBed + 0.08 * s.width);
      }
    }
    if (pool) {
      // Model the whole fed column with the existing flame parcel.
      // Its free end feels both wind and wakes. The foot stays in the
      // pool until the tongue pinches off or a gust tears it away.
      let stem = s.center - p.pos + vec3f(0, 0.17 * s.width, 0);
      let span = max(0.001, length(stem));
      attachment = (1.0 - smoothstep(0.45, 0.86, u))
          * (1.0 - smoothstep(0.79, 1.5, span / s.width));
      let base = p.pos + stem * (0.31 * s.width / span);
      s.center = mix(s.center, base, attachment);
    }
    let hold = select(0.44 + 0.22 * h, 0.68 + 0.14 * h, dust && p.life > 2.0);
    s.weight *= (1.0 - smoothstep(hold, 1.0, u))
        * select(smoothstep(0.0, min(0.15, p.life * 0.12), t + 0.015), 1.0, fire || trail);
    // Keep full suspended load when the eye enters the foot.
    if (dust) {
      dustBed = floorY;
      if (!current) { s.angle = f32(pack4x8snorm(vec4f(dustPose.xyz, 0))); }
      fxOrder[id].wake.x = pack2x16float(vec2f(s.weight, dustPose.w));
    } else if (k == FX_STEAM || soot || trail) {
      // Irreversible mixing follows the shear experienced on the trip.
      // Losing the wind or being stopped by a roof can't reconcentrate it.
      let strain = drift.strain;
      s.weight /= 1.0 + strain * select(0.38, 0.21, k == FX_STEAM);
      if (k == FX_STEAM) {
        if (drift.age > 0.0) {
          let dragAxis = drift.velocity * inverseSqrt(1210.0 + dot(drift.velocity, drift.velocity));
          s.angle = f32(pack4x8snorm(vec4f(dragAxis, 0)));
          s.width *= inverseSqrt(fxSteamStretch(s));
        }
        fxOrder[id].wake = bitcast<vec2u>(vec2f(s.weight, floorY));
      } else {
        s.angle += 0.31 * strain;
        // The face of a shock outruns the trailing gas. Stretch the
        // existing wake along the impulse, without integrating the same
        // transient push again into persistent wind or accumulated strain.
        let gust = drift.velocity + 3.1 * displacement;
        let sweep = min(1.0, length(displacement) / s.width);
        fxOrder[id].wake = vec2u(pack2x16float(gust.xy), pack2x16float(vec2f(gust.z, strain + sweep)));
      }
    }
  } else if (tread) {
    if (s.center.y < max(groundAt(s.center.xz), p.pos.y - 0.08)) { return s; }
    s.motion -= drift.velocity * min(t, abs(p.phase));
  } else if (froth) {
    if (s.center.y <= groundAt(s.center.xz)) { return s; }
    let slide = p.velocity + drift.velocity;
    s.angle = atan2(slide.z, slide.x + 0.0001) + 0.21 * spin * t;
    s.width = min(6.5, p.width * (5.0 + 16.0 * sqrt(u)));
    s.weight *= smoothstep(0.0, 0.09, t) * (1.0 - smoothstep(0.45, 1.0, u));
  } else if (!puff && !pressure) {
    var rate = spin * (5.3 + 13.8 * h);
    if (k == FX_CHIP) {
      // At equal rotational energy per kg, angular speed falls as the
      // inverse radius of gyration. Keep the launch rate as a ceiling
      // on tiny grit; broad flakes turn more slowly than short spalls.
      let span = fxStoneLength(h);
      rate *= inverseSqrt(1.0 + 0.65 * p.width * p.width * (1.0 + span * span));
    } else if (k == FX_GLASS) {
      // Decouple spin from handedness. Long splinters tumble slowly;
      // the same air load that bends their path takes spin out of them.
      let span = fxGlassSpan(h) * p.width;
      rate = spin * (3.7 + 8.4 * fract(h * 61.73)) * inverseSqrt(1.0 + 1.6 * dot(span, span));
    }
    s.angle = p.phase + rate * select(t, travel, k == FX_GLASS);
    if (spark || spray || sheet) {
      let phase = p.phase * (1.0 / 6.2831853);
      let molten = smoothstep(0.062, 0.153, p.width);
      if (s.center.y < groundAt(s.center.xz)) { return s; }
      // Integrate backwards along the actual flight, including its depth
      // component. A fresh spark cannot have a tail behind its birth site.
      // The bead stays bright, not its entire flight path. Keep the
      // streak to a few exposures, varying independently of drag.
      var shutter = 0.0015 + 0.003 * phase;
      if (spark) {
        // The bead survives its full arc. Its luminous wake does not:
        // crossflow dilutes a thin stream of slag sooner than a fat one.
        // Combine the cooling time and the time to sweep out that wake.
        let afterglow = (0.016 + 0.032 * molten + 0.046 * phase * phase) * (1.0 - 0.44 * u);
        let slip = tangent - g.wind.xyz;
        let reach = 0.68 + 17.0 * p.width;
        shutter = afterglow * reach * inverseSqrt(reach * reach + dot(slip, slip) * afterglow * afterglow);
      }
      if (spray && drift.age > 0.0) {
        shutter += 0.006 * smoothstep(6.0, 42.0, length(drift.velocity));
      }
      if (sheet) {
        // The unsupported lip drains back into the foot, then atomises
        // before the apex, even on a short throw with a long lifetime.
        let lift = (tangent.y + drift.velocity.y) / max(1.0, p.velocity.y);
        let drain = max(smoothstep(0.16, 0.54 + 0.16 * h, u),
                        1.0 - smoothstep(0.05, 0.49 + 0.22 * phase, lift));
        let tear = max(drain, smoothstep(3.0, 14.0, length(drift.velocity)));
        shutter = t * mix(0.94, 0.045, tear);
        s.width = min(5.4, p.width * (7.8 + 4.8 * h))
            * (0.76 + 0.24 * smoothstep(0.0, 0.28, t) + 0.16 * tear);
        s.weight *= smoothstep(0.0, 0.055, t);
        // Reuse the rotation and light lanes for breakup and the arc's
        // midpoint displacement from its chord (parallel term drops out).
        s.angle = tear;
        s.localLight = -(gravity + drag * g.wind.xyz) * (0.125 * shutter * shutter);
      }
      shutter = min(t, shutter);
      let travelBefore = (1.0 - exp(-drag * (t - shutter))) / drag;
      s.motion = terminal * shutter + (p.velocity - terminal) * (travel - travelBefore);
      if (drift.age > 0.0) {
        let tail = fxWindChord(drift, shutter, t);
        s.motion += tail;
        if (sheet) { s.localLight += 0.5 * tail - fxWindChord(drift, 0.5 * shutter, t); }
      }
    } else {
      floorY = groundAt(s.center.xz);
      if (s.center.y < floorY) {
        let fall = max(p.pos.y + drift.offset.y - floorY, 0.0);
        // drag is zero for stone. For glass multiply height by (1 + drag*t)
        // to find contact, then undo that factor on the impact speed.
        let vy = p.velocity.y + drag * fall;
        let root = sqrt(vy * vy + 19.62 * fall);
        let hit = (vy + root) / 9.81;
        let elapsed = max(0.0, t - hit);
        let retain = 1.0 / (1.0 + drag * hit);
        let rebound = (root * retain * (0.16 + 0.19 * h) - 4.905 * elapsed) * elapsed;
        if (rebound < 0.0) { return s; }
        let lost = 0.58 * elapsed * retain / (1.0 + drag * t);
        s.center -= vec3f(p.velocity.x, 0, p.velocity.z) * lost;
        s.center.y = floorY + rebound;
        s.angle -= rate * lost;
      }
    }
    s.weight *= 1.0 - smoothstep(0.67 + h * 0.15, 1.0, u);
  }

  let clip = g.vp * vec4f(s.center, 1);
  // Allow a trailing end to remain on screen after its source has left.
  let pad = (max(dustPose.w, select(1.4, 3.5, soot || trail)) * s.width + 1.5 * length(s.motion)) / g.fwd.w;
  if (clip.w <= g.zenith.w || clip.w > g.horizon.w ||
      any(abs(clip.xy) > vec2f(clip.w + pad))) {
    // Zero depth omits the camera draw. Keep the mass in the sun pass:
    // an offscreen column may still shade a visible road or plume.
    return s;
  }
  s.depth = clip.w;
  let sky = vec3f(0.009) + 0.35 * g.zenith.xyz + 0.093 * g.horizon.xyz;
  let sun = g.sunlight.rgb * g.sun.w;
  if (pressure) {
    let pixels = s.width * g.screen.y / (2.0 * clip.w * g.fwd.w);
    s.weight *= smoothstep(1.0, 4.0, pixels) * exp(-length(s.center - g.eye.xyz) * g.sunlight.w);
    if (s.weight < 0.001) { return s; }
    let sheen = sky + sun * (0.23 * shadowAt(s.center, g.sun.xyz));
    s.color = p.tint * (1.0 + 0.17 * sheen);
  } else if (puff) {
    if (ring) { s.color = p.tint * (sky + 0.2 * sun); return s; }
    s.weight *= smoothstep(0.29, 1.05, clip.w / s.width);
    if (s.weight < 0.003) {
      if (dust) { fxOrder[id].wake.y = pack2x16float(vec2f(dustBed, 0)); }
      // Screen-area compensation cannot revive an unposed flame.
      if (fire || breath) { s.depth = 0.0; }
      return s;
    }
    let local = fxIncident(s.center, s.width);
    let trans = exp(-length(s.center - g.eye.xyz) * g.sunlight.w);
    // Puffs need no ballistic displacement. Reuse those lanes for the
    // incident light direction and the sun visibility across the roll.
    var probe = s.center;
    var lift = 0.0;
    if (dust) {
      // A lip can clear a slab while the jet below is still in its shadow.
      // Spend the same two probes across the actual settling thickness.
      let height = s.width * fxVertical(dustPose);
      lift = 0.30 * height * smoothstep(3.0, 5.5, height);
      probe.y = max(dustBed + 0.03, probe.y - lift);
    }
    var visibility = shadowAt(probe, g.sun.xyz);
    if (dust) {
      var upper = visibility;
      if (lift > 0.0) { upper = shadowAt(s.center + vec3f(0, lift, 0), g.sun.xyz); }
      fxOrder[id].wake.y = pack2x16float(vec2f(dustBed, upper));
    } else if (s.width > 4.0) {
      let crown = s.center + (g.sun.xyz + vec3f(0, 0.6, 0)) * (s.width * 0.17);
      visibility = mix(visibility, shadowAt(crown, g.sun.xyz), 0.45);
    }
    if (breath) {
      // Preserve the launch axis for the prolate hull. Only the cool
      // entrained fringe needs the incident field; the core emits.
      s.color = mix(vec3f(1), p.tint, 0.59) * trans;
      s.localLight = (0.10 * sky + 0.037 * sun * visibility + 0.023 * local.energy) * trans;
      return s;
    }
    let tint = p.tint * trans * (0.89 + 0.22 * h);
    if (fire) {
      // Emitting gas uses the direction lanes for slip and flash instead.
      // The brief ignition charge can go white; a long-lived pocket of
      // fresh fuel under the rising cap must not replay the whole flash.
      let heat = 1.0 - smoothstep(0.11, 0.88, u);
      let pulse = 1.0 - smoothstep(0.018, 0.086, t);
      let flash = pulse * smoothstep(2.7, 3.72, strength) * (1.0 - smoothstep(0.19, 0.30, p.life));
      // Orient along the derivative of the flight, including crosswind.
      // A fed flame stretches as it draws air. A pressurised ball stays
      // broad. Pay for the new length with width, not projected area.
      let flow = tangent + drift.velocity + 3.1 * displacement;
      var rise = normalize(vec3f(flow.x, max(0.0, flow.y) + 0.61 + 1.48 * entrained, flow.z));
      if (pool) {
        let stem = s.center - p.pos;
        let axis = normalize(vec3f(stem.x, max(0.01, stem.y), stem.z));
        rise = normalize(mix(rise, axis, attachment));
      }
      let speed = length(p.velocity);
      let base = 1.04 + 0.17 * h + 0.24 * smoothstep(5.0, 26.0, speed) * heat;
      let feed = (1.0 - smoothstep(1.87, 2.32, strength)) * smoothstep(0.34, 0.72, p.life);
      // Stretch the fed neck as it accelerates, not the detached tip.
      // Transverse contraction below conserves the broadside area.
      let strain = select(0.0, (floor(-p.phase) - 128.0) / 127.0, pool && p.phase < 0.0);
      // The foot cannot follow the thermal. Pay out the difference
      // along the neck, funded from the same projected burning area.
      let draw = attachment * min(1.45, 2.6 * stretch / s.width);
      let ratio = base + feed * (draw + (1.0 + attachment * strain)
          * (0.44 + 0.53 * h + 0.79 * heat * smoothstep(0.0, 0.32, u)));
      s.width *= sqrt(base / ratio);
      // A tangent cone crossing the eye otherwise becomes a fullscreen
      // splat even when the burning core is almost entirely behind it.
      let axial = dot(rise, g.fwd.xyz);
      let radiusZ = 0.5 * s.width * sqrt(1.0 + (ratio * ratio - 1.0) * axial * axial);
      s.weight *= smoothstep(1.0, 1.7, clip.w / radiusZ);
      fxOrder[id].wake = vec2u(pack2x16float(rise.xy), pack2x16float(vec2f(rise.z, ratio)));
      // Stripping begins as gas escapes its own diameter. Never tear
      // the rooted part out of a fed pool just because it is leaning.
      let slip = (1.0 - attachment) * smoothstep(0.0, 1.12 * s.width, speed * travel);
      // A slow supply can keep incandescent carbon in the mixing layer.
      // Once torn away it cools like free gas. The short ignition charge
      // and the sustained mantle never coexist, so share a signed lane.
      let supply = max(attachment, 1.0 - smoothstep(8.0, 17.0, speed));
      let mantle = feed * smoothstep(0.50, 0.72, p.life) * supply * (1.0 - slip);
      s.motion = vec3f(slip, flash - mantle, visibility);
      s.color = tint;
      s.localLight = local.energy * (0.012 * trans);
    } else {
      s.motion = vec3f(fxLampAxis(local.direction), visibility);
      var albedo = vec3f(0.86, 0.91, 0.96);
      if (dust) { albedo = mix(vec3f(0.67, 0.61, 0.54), vec3f(0.89, 0.86, 0.79), powderJet); }
      if (soot) {
        let dilute = smoothstep(0.14, 0.81, u);
        albedo = mix(vec3f(0.125, 0.119, 0.118), vec3f(0.234, 0.247, 0.266), dilute)
            * (0.84 + 0.32 * fract(19.2 * h));
      }
      s.color = tint * albedo;
      s.localLight = tint * local.energy * select(0.116 + 0.048 * powderJet, 0.139, soot);
      if (k == FX_STEAM && g.bolt.w > 0.0) {
        s.localLight += tint * fxWetFlash(s.center);
      }
    }
  } else if (spark) {
    let mass = smoothstep(0.067, 0.159, p.width);
    let hot = 1.0 - smoothstep(0.14 + 0.23 * mass, 1.0, u + 0.09 * h);
    let kelvin = mix(vec3f(1, 0.061, 0.003), vec3f(1, 0.79, 0.48), hot * hot);
    let facet = 1.0 - mass * (0.16 + 0.16 * cos(2.0 * s.angle));
    let trans = exp(-length(s.center - g.eye.xyz) * g.sunlight.w);
    s.color = p.tint * kelvin * ((1.4 + 6.1 * hot) * (0.76 + 0.42 * h) * facet * trans);
  } else if (spray || sheet || froth || tread) {
    let visible = shadowAt(s.center, g.sun.xyz);
    let back = max(0.0, dot(normalize(s.center - g.eye.xyz), g.sun.xyz));
    var light = sky + sun * (visible * (0.105 + 0.061 * h + 0.11 * back * back));
    if (drift.age > 0.0) {
      // Suspended droplets receive a broad return from surrounding mist
      // even when the direct sun is behind the waterfront.
      light += sky * (0.98 * g.cyclone.y * smoothstep(4.0, 33.0, length(drift.velocity)));
    }
    if (g.bolt.w > 0.0) { light += fxWetFlash(s.center); }
    if (!spray) {
      let local = fxIncident(s.center, s.width);
      light += 0.085 * local.energy;
      s.weight *= smoothstep(0.38, 1.3, clip.w / s.width);
    }
    s.color = hazeColor(p.tint * light, s.center);
  } else {
    let pixels = s.width * g.screen.y / (2.0 * clip.w * g.fwd.w);
    s.weight *= smoothstep(0.38, 1.12, pixels);
    if (s.weight < 0.002) { s.depth = 0.0; return s; }
    let a = s.angle;
    let axis = normalize(vec3f(cos(a), sin(a), cos(1.67 * a + 5.4 * h)));
    let eye = normalize(g.eye.xyz - s.center);
    let n = select(-axis, axis, dot(axis, eye) > 0.0);
    let direct = sun * shadowAt(s.center, n);
    let local = pointLight(s.center, n);
    // The vertex stage projects this same tumbling frame. Thin glazing
    // has a single reflecting plane; masonry exposes broken side faces.
    s.localLight = axis;
    if (k == FX_GLASS) {
      // Clear broad faces transmit the scene. The sky sweeps from street
      // to horizon to zenith as the same plane that we project turns.
      let reflection = reflect(-eye, n);
      let vault = mix(g.horizon.rgb, g.zenith.rgb, saturate(reflection.y));
      let reflected = mix(0.23 * sky, vault, smoothstep(-0.19, 0.36, reflection.y));
      let facing = saturate(dot(n, eye));
      let coat = bwPow5(1.0 - facing);
      let frost = fract(h * 23.21);
      // Finite angular spread: retain the hot centre but give a fast
      // glint shoulders on adjacent frames instead of a one-frame flash.
      let miss = max(0.0, 1.0 - dot(reflection, g.sun.xyz));
      let lobe = 1.0 / (1.0 + (24.0 + 21.0 * frost) * miss);
      let film = mix(p.tint, vec3f(1), 0.37 + 0.63 * coat);
      let glass = film * reflected * (0.53 + 0.42 * coat) + local * (0.25 * facing)
          + direct * ((1.42 + 1.8 * coat) * lobe * lobe);
      let haze = bwHaze(s.center);
      s.color = glass * haze.transmission + haze.inscatter;
      // Spare chord and lifetime lanes carry the fracture light and
      // face opacity. The split edges remain distinct on a clear plate.
      s.motion = (0.84 * sky + 0.22 * direct + 0.49 * local) * p.tint * haze.transmission;
      s.u = min(0.96, 0.24 + 0.18 * frost + 0.56 * coat + 0.19 * lobe
          + 0.17 * (1.0 - smoothstep(2.0, 9.0, pixels)));
    } else {
      let albedo = p.tint * (0.34 + h * 0.54);
      let fill = sky * (0.66 + 0.21 * abs(axis.y)) + local * 0.68;
      s.color = hazeColor(albedo * fill, s.center);
      // Ballistic chips don't use the shutter chord. Carry only the
      // direct light there so a chipped flank can't dim the haze.
      s.motion = albedo * direct * (0.31 * exp(-length(g.eye.xyz - s.center) * g.sunlight.w));
    }
  }
  return s;
}

@compute @workgroup_size(64)
fn fxAdvance(@builtin(global_invocation_id) invocation: vec3u) {
  // Dispatch over live particles, not births. A row of single-puff
  // outlets shares a wave; a broad rupture can occupy several waves.
  let sizes = fxRuns[0];
  if (invocation.x >= sizes.burst) { return; }
  let puff = invocation.x < sizes.first;
  let id = invocation.x + select(FX_PUFFS - sizes.first, 0u, puff);
  var lo = 1u;
  var hi = sizes.dst;
  while (lo < hi) {
    let mid = (lo + hi + 1u) >> 1u;
    if (fxRuns[mid].dst > id) { hi = mid - 1u; }
    else { lo = mid; }
  }
  let run = fxRuns[lo];
  let n = id - run.dst;
  let secondPage = FX_PUFFS + FX_FLECKS;
  let page = select(0u, secondPage, run.first >= secondPage);
  let base = select(FX_PUFFS, page, puff);
  let mask = select(FX_FLECKS, FX_PUFFS, puff) - 1u;
  let slot = base + ((run.first - page + n) & mask);
  let repack = (run.burst & 0x80000000u) != 0u;
  let fresh = !repack && run.burst != 0u;
  if (repack) {
    // Repacking reads only the opposite page. Preserve both launch
    // and response, even across a partially overwritten ring seam.
    fxPool[slot] = fxPool[secondPage - page + ((run.burst + n) & mask)];
  } else if (fresh) {
    let p = fxSpawn(fxBursts[run.burst - 1u], n);
    // Heat follows live tongues in fxScatterHeat. A red light present
    // on upload (possibly a replay seek) is not a source of fuel.
    fxPool[slot] = FxParcel(p, FxDrift());
  }
  let p = fxPool[slot].launch;
  fxSprites[id] = fxEvaluate(p, puff, id, slot, fresh);
  if (puff) {
    // Only individual releases trace paths. Never string the randomly
    // scattered members of a simultaneous blast shell together.
    let stream = select(0u, u32(p.phase) << 24u, p.kind == FX_SOOT);
    fxOrder[id].source = select(0u, stream | (slot + 1u), run.count == 1u && fxSmoke(p.kind));
  }
}

// Launch velocity describes the exhaust, not the motion of the outlet.
// Match nearby releases in birth space, then span their *advected* centres.
// Search only the recent compact prefix; never read a stale circular slot.
fn fxWake(id: u32, s: FxSprite) -> vec4f {
  let flow = unpack2x16float(fxOrder[id].wake.y);
  let gust = vec3f(unpack2x16float(fxOrder[id].wake.x), flow.x);
  let speed = length(gust);
  let torn = flow.y / (1.0 + flow.y);
  let draw = 0.91 * torn * smoothstep(0.0, 42.0, speed);
  var stem = -gust * (draw / max(0.01, speed));
  if (s.kind == FX_SOOT) {
    let wind = fxSootFlow(s.age, s.u, s.seed) + gust;
    let sweep = smoothstep(0.0, 0.64, s.age) * (1.0 - s.u) * (0.32 + 0.34 * s.seed);
    stem = -wind * ((sweep + draw) / max(0.01, length(wind)));
  }
  let source = fxOrder[id].source;
  if (source != 0u) {
    let stream = source & 0xff000000u;
    let p = fxPool[(source & 0xffffffu) - 1u].launch;
    let trail = s.kind == FX_TRAIL;
    // A sputtering vent can go half a second between releases. Short
    // exhaust puffs, unlike that vent, can be born a jet-length apart.
    let exhaust = trail || p.life < 2.0;
    // A hot cap advancing faster than its predecessors leaves a stem
    // along its own slip path. Limit the reach by distance travelled,
    // then let an actual neighbour replace this estimate where possible.
    if (!exhaust) {
      let slip = p.velocity + gust;
      let rise = smoothstep(7.0, 24.0, p.velocity.y);
      let run = min(1.15, s.age * max(0.0, p.velocity.y) / s.width);
      let plume = rise * run * (1.0 - smoothstep(0.53, 1.86, s.age));
      stem -= slip * (plume * inverseSqrt(1.0 + dot(slip, slip)));
    }
    let period = select(select(0.63, 0.12, exhaust), 1.04, stream != 0u);
    let speed = select(68.0, 175.0, exhaust);
    var best = 1e8;
    var previous = id;
    // A busy collapse can interleave many launches between two real
    // releases. Reject unrelated streams using only the compact order
    // word; a tagged vent needs just its immediately preceding packet.
    let horizon = min(select(64u, 144u, stream != 0u), id);
    for (var step = 1u; step <= horizon; step++) {
      let j = id - step;
      let other = fxOrder[j].source;
      if (other == 0u || (other & 0xff000000u) != stream) { continue; }
      let b = fxPool[(other & 0xffffffu) - 1u].launch;
      let dt = p.born - b.born;
      // Even a coincident older outlet cannot beat the current match
      // once its time penalty alone exceeds best. Keep the same slack
      // for launches backdated within a simulation tick.
      let lag = dt - 0.02;
      if (lag > period || (lag > 0.0 && 100.0 * lag * lag > best)) { break; }
      if (dt <= 0.0 || dt > period || b.kind != p.kind) { continue; }
      let delta = p.pos - b.pos;
      let d2 = dot(delta, delta);
      if (stream != 0u) {
        // Never stitch a recycled seat or a changed vent across town.
        let run = min(1.36 * (p.width + b.width), 2.2 + 36.0 * dt);
        if (d2 <= run * run) { previous = j; }
        break;
      }
      if (any(b.tint != p.tint) || abs(p.life - b.life) > select(0.34, 0.24, exhaust) * p.life) { continue; }
      let reach = min(3.9 * (p.width + b.width), 0.5 + speed * dt);
      let score = d2 + 100.0 * dt * dt;
      if (d2 <= reach * reach && score < best) {
        best = score;
        previous = j;
        if (dt < 0.021) { break; }
      }
    }
    if (previous != id) {
      let b = fxSprites[previous];
      let span = select(vec3f(0), b.center - s.center, b.kind == s.kind);
      let dist = length(span);
      // Spend the axial extent in the gap, not inside the previous
      // billow. A thin predecessor needs more overlap than a wide one.
      // Two releases can travel around opposite sides of the eyewall.
      // Once the filament separates, don't draw a chord across the eye.
      let gap = max(0.0, dist - 0.18 * b.width) / s.width;
      // A soot head already reaches half a diameter. Leave a soft
      // overlap at the join, rather than adding the entire separation
      // again and drawing a second head on top of the first one.
      let limit = mix(select(select(1.86, 2.82, exhaust), 2.10, stream != 0u), 0.91, torn);
      let extension = select(max(0.0, 1.25 * gap - 0.20), 1.54 * gap, trail);
      let bridge = span * (min(extension, limit) / max(dist, 0.001));
      let join = smoothstep(0.04, 0.32, gap) * (1.0 - smoothstep(0.64, 1.0, b.u))
          * (1.0 - smoothstep(0.81 * limit, 1.81 * limit, gap));
      stem = mix(stem, bridge, join);
    }
  }
  let stretch = length(stem);
  return vec4f(stem / max(stretch, 1e-5), 1.0 + stretch);
}

const FX_TILE = ${SORT_BLOCK}u;
var<workgroup> fxKeys: array<u32, ${SORT_BLOCK}>;
var<workgroup> fxCoverage: atomic<u32>;
var<workgroup> fxLoad: atomic<u32>;

// Keep dense rolls when a large, almost dissipated head enters the frame.
// Normalize by projected area below: this redistributes the existing budget.
fn fxPriority(s: FxSprite) -> f32 {
  return 0.32 + 0.68 * smoothstep(0.04, 1.05, s.weight);
}

// Gather the actual moving tongues, separate from the lights on the burning
// surfaces. A bit per puff gives stable newest-first ordering under saturation,
// independent of workgroup scheduling and the eye's depth ordering.
var<workgroup> fxBurning: array<atomic<u32>, ${PUFFS / 32}>;
var<workgroup> fxHeat: array<vec4f, 64>;
var<workgroup> fxHeatIndex: array<u32, 64>;
var<workgroup> fxHeatCount: u32;

fn fxGatherHeat(lane: u32, count: u32) {
  let words = (count + 31u) / 32u;
  if (lane >= words) { return; }
  var bits = atomicLoad(&fxBurning[lane]);
  if (bits == 0u && lane + 1u != words) { return; }
  var slot = 0u;
  for (var j = 0u; j < lane; j++) { slot += countOneBits(atomicLoad(&fxBurning[j])); }
  if (lane + 1u == words) { fxHeatCount = min(64u, slot + countOneBits(bits)); }
  while (bits != 0u && slot < 64u) {
    let index = count - 1u - (lane * 32u + firstTrailingBit(bits));
    let fire = fxSprites[index];
    fxHeat[slot] = vec4f(fire.center, fxHotWidth(fire));
    fxHeatIndex[slot] = index + 1u;
    bits &= bits - 1u;
    slot++;
  }
}

fn fxScatterHeat(id: u32, s: FxSprite) -> u32 {
  var flux = 0.0;
  var overlap = 0.0;
  var hot = 0u;
  var direction = vec3f(0);
  let width2 = s.width * s.width;
  // Radiation travels farther along a hot rising stem than across it.
  // Stretch the scatter lobe, not the contact volume that burns soot out.
  var rising = vec3f(0);
  if (s.kind == FX_SOOT) { rising = normalize(fxSootFlow(s.age, s.u, s.seed)); }
  for (var j = 0u; j < fxHeatCount; j++) {
    let source = fxHeat[j];
    let delta = source.xyz - s.center;
    let d2 = dot(delta, delta);
    let reach = source.w * 1.21 + 0.45 * s.width;
    let rise = max(0.0, -dot(delta, rising));
    let range2 = d2 - 0.74 * rise * rise;
    if (range2 < reach * reach) {
      let fade = 1.0 - range2 / (reach * reach);
      let area = source.w * source.w;
      let spread = d2 + 0.047 * width2;
      let inv = 1.0 / (spread + 0.38 * area);
      let w = area * fade * fade * inv;
      // Keep the dominant intersecting source. Only its actual hot chord
      // can break up soot; the others still contribute to diffuse bounce.
      let span = 0.5 * (s.width + source.w);
      let contact = (span * span - d2) * w;
      if (contact > overlap) {
        overlap = contact;
        hot = fxHeatIndex[j];
      }
      flux += w;
      direction += delta * (w * inverseSqrt(spread));
    }
  }
  if (flux > 0.0) {
    let heat = flux / (1.0 + 0.65 * flux);
    let bounce = s.color * vec3f(1.0, 0.245, 0.044) * heat * select(0.86, 3.74, s.kind == FX_SOOT);
    let share = bounce.r / (bounce.r + s.localLight.r + 0.001);
    let axis = mix(fxLampDir(s.motion.xy), direction / flux, share);
    fxSprites[id].motion = vec3f(fxLampAxis(axis), s.motion.z);
    fxSprites[id].localLight = s.localLight + bounce;
  }
  return hot;
}

@compute @workgroup_size(256)
fn fxSort(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let count = fxRuns[0].first;
  let base = group.x * FX_TILE;
  for (var n = lane; n < FX_TILE; n += 256u) {
    let i = base + n;
    var key = 0u;
    if (i < count) {
      let s = fxSprites[i];
      var depth = s.depth;
      if (fxSmoke(s.kind) && s.width > 0.0) {
        let wake = fxWake(i, s);
        fxOrder[i].wake = vec2u(pack2x16float(wake.xy), pack2x16float(wake.zw));
        if (depth > 0.0) {
          depth = max(0.0, depth + dot(fxWakeOffset(wake, s), g.fwd.xyz));
        }
      }
      // Positive float depth, low bits replaced by a stable tie breaker.
      key = 1u + ((bitcast<u32>(depth) & ~(FX_PUFFS - 1u)) | i);
    }
    fxKeys[n] = key;
  }
  workgroupBarrier();
  // Bitonic, descending: one lane per pair. A zero key is padding only.
  for (var k = 2u; k <= FX_TILE; k *= 2u) {
    for (var j = k / 2u; j > 0u; j /= 2u) {
      for (var pair = lane; pair < FX_TILE / 2u; pair += 256u) {
        let a = pair + (pair & ~(j - 1u));
        let b = a + j;
        let ka = fxKeys[a];
        let kb = fxKeys[b];
        if ((ka < kb) == ((a & k) == 0u)) { fxKeys[a] = kb; fxKeys[b] = ka; }
      }
      workgroupBarrier();
    }
  }
  for (var n = lane; n < min(FX_TILE, count - base); n += 256u) {
    fxOrder[base + n].sorted = fxKeys[n] - 1u;
  }
}

// Each unique key's global rank is its local rank plus the number of
// larger keys in every other tile. This dispatch never writes a key:
// every neighbour search sees the same immutable per-tile ordering.
@compute @workgroup_size(256)
fn fxMerge(@builtin(global_invocation_id) gid: vec3u) {
  let count = fxRuns[0].first;
  let n = gid.x;
  if (n >= count) { return; }
  let key = fxOrder[n].sorted;
  var rank = n % FX_TILE;
  for (var base = 0u; base < count; base += FX_TILE) {
    if (base / FX_TILE == n / FX_TILE) { continue; }
    var lo = base;
    var hi = min(count, base + FX_TILE);
    while (lo < hi) {
      let mid = (lo + hi) >> 1u;
      if (fxOrder[mid].sorted > key) { lo = mid + 1u; }
      else { hi = mid; }
    }
    rank += lo - base;
  }
  fxOrder[rank].source = key & (FX_PUFFS - 1u);
}

@compute @workgroup_size(256)
fn fxIlluminate(@builtin(local_invocation_index) lane: u32) {
  let count = fxRuns[0].first;
  var area = 0u;
  var weightedArea = 0u;
  for (var i = lane; i < count; i += 256u) {
    let s = fxSprites[i];
    if (s.depth <= 0.0 || s.weight <= 0.0 || s.kind == FX_RING) { continue; }
    let jet = s.kind == FX_BREATH;
    var aspect = select(1.0, s.angle, jet);
    if (fxSmoke(s.kind) || s.kind == FX_FIRE) { aspect = unpack2x16float(fxOrder[i].wake.y).y; }
    if (s.kind == FX_STEAM && s.angle != 0.0) { aspect = fxSteamStretch(s); }
    if (s.kind == FX_DUST) {
      // A low roll seen across a road costs far less than the same bank
      // seen from above. Budget wet mist conservatively as a sphere: the
      // dynamic surface is available only to the rendering stages.
      let pose = fxDustPose(s, fxOrder[i].wake.x);
      let sight = dot(pose.xyz, normalize(s.center - g.eye.xyz));
      aspect = sqrt(mix(pose.w * pose.w, 1.0, sight * sight));
    }
    let pixels = min(1000.0, s.width * g.screen.y / (4.0 * g.fwd.w * s.depth));
    // Four half-res pixels per unit: 8192 saturated contributions fit u32.
    let cost = min(5e5, 0.25 * pixels * pixels * aspect);
    area += u32(cost);
    weightedArea += u32(cost * fxPriority(s));
    if ((s.kind == FX_FIRE || (jet && s.weight >= 0.8)) && s.u < 0.94) {
      let index = count - 1u - i;
      atomicOr(&fxBurning[index >> 5u], 1u << (index & 31u));
    }
  }
  atomicAdd(&fxCoverage, area);
  atomicAdd(&fxLoad, weightedArea);
  workgroupBarrier();
  fxGatherHeat(lane, count);
  storageBarrier();
  workgroupBarrier();
  let coverage = f32(atomicLoad(&fxCoverage));
  let keep = min(1.0, 1.65 * g.screen.x * g.screen.y / max(1.0, 4.0 * coverage));
  let inverseLoad = coverage / max(1.0, f32(atomicLoad(&fxLoad)));
  for (var n = lane; n < count; n += 256u) {
    let i = select(fxOrder[n].sorted & (FX_PUFFS - 1u), fxOrder[n].source, count > FX_TILE);
    var s = fxSprites[i];
    // The storage barrier above separates every neighbour read from
    // these writes. Apply the sweep once for heat, light and camera.
    if (fxSmoke(s.kind) && s.width > 0.0) {
      let wake = fxWakePose(fxOrder[i].wake);
      s.center += fxWakeOffset(wake, s);
      if (s.depth > 0.0) { s.depth = max(0.0, dot(s.center - g.eye.xyz, g.fwd.xyz)); }
      // Stretch redistributes a given load: the integrated optical
      // depth scales with width squared times aspect, not its root.
      s.weight /= wake.w;
      fxSprites[i].center = s.center;
      fxSprites[i].depth = s.depth;
      fxSprites[i].weight = s.weight;
    }
    var hot = 0u;
    if (fxHeatCount > 0u && s.depth > 0.0 && s.weight > 0.003 && (fxSmoke(s.kind) || fxBank(s.kind))) {
      hot = fxScatterHeat(i, s);
    }
    fxOrder[n].source = hot;
    // Never modulate the light-space column with camera overdraw. Store
    // the eye's compensation separately, including a soft birth-stable
    // transition centred on the desired probability.
    var gain = 1.0;
    if (keep < 1.0 && s.kind != FX_RING) {
      let priority = mix(1.0, fxPriority(s) * inverseLoad, 1.0 - keep);
      let chance = select(keep * priority, sqrt(keep), s.kind == FX_FIRE || s.kind == FX_BREATH);
      if (chance < 1.0) {
        let rank = fract(71.91 * s.seed);
        let band = min(0.31 * chance, 1.0 - chance);
        let fade = smoothstep(-band, band, chance - rank);
        gain = fade * min(3.0, inverseSqrt(chance));
      }
    }
    fxOrder[n].sorted = i | (u32(round(gain * 21845.0)) << 16u);
  }
}
`

export const particleShader =
  common +
  /* wgsl */ `
@group(1) @binding(0) var<storage, read> fxSprites: array<FxSprite>;
@group(1) @binding(1) var<storage, read> fxOrder: array<FxOrder>;
@group(1) @binding(2) var fxZ: texture_depth_2d;
@group(1) @binding(3) var fxMist: texture_2d<f32>;
@group(1) @binding(4) var fxMoment: texture_2d<f32>;
@group(1) @binding(5) var fxExtinction: texture_2d_array<f32>;
@group(1) @binding(6) var fxPigment: texture_2d<f32>;
@group(1) @binding(7) var fxRaw: texture_2d<f32>;

fn fxDepth(pixel: vec2i) -> f32 {
  let z = textureLoad(fxZ, clamp(pixel, vec2i(0), vec2i(g.screen.xy) - vec2i(1)), 0);
  let nearZ = g.zenith.w;
  let farZ = g.horizon.w;
  return nearZ * farZ / (nearZ + (1.0 - z) * (farZ - nearZ));
}
fn fxCorner(i: u32) -> vec2f {
  return vec2f(f32(i & 1u), f32(i >> 1u)) * 2.0 - 1.0;
}
fn fxRotate(q: vec2f, a: f32) -> vec2f {
  let c = cos(a);
  let s = sin(a);
  return vec2f(c * q.x - s * q.y, s * q.x + c * q.y);
}

// A jet parcel and a pressure shell are respectively prolate and oblate
// spheroids. Bound their projected conic along/across the apparent axis,
// then transform the eye and view ray into a unit sphere. No tessellation,
// fullscreen ring passes or flat planes disappearing edge-on.
struct FxHull { clip: vec4f, eye: vec3f, ray: vec3f, basis: mat2x2f, viewRay: vec3f }
fn fxHull(s: FxSprite, q: vec2f, ratio: f32) -> FxHull {
  let axis = s.motion;
  let eye = (g.eye.xyz - s.center) * (2.0 / s.width);
  let z = -dot(eye, g.fwd.xyz);
  let xy = -vec2f(dot(eye, g.right.xyz), dot(eye, g.up.xyz));
  let nz = dot(axis, g.fwd.xyz);
  let n = vec2f(dot(axis, g.right.xyz), dot(axis, g.up.xyz));
  let projected = z * n - xy * nz;
  let span = length(projected);
  let along = select(vec2f(0, 1), projected / max(span, 1e-5), span > 1e-5);
  let basis = mat2x2f(vec2f(along.y, -along.x), along);
  let stretch = ratio * ratio - 1.0;
  let denom = z * z - (1.0 + stretch * nz * nz);
  let lens = vec2f(g.right.w, 1) * g.fwd.w;
  var slope = q * lens;
  if (denom > 0.0) {
    // Tangent slopes from the eye; avoid subtracting two nearly equal
    // squared slopes for a metre-wide ring hundreds of metres away.
    let h = xy * basis;
    let a = n * basis;
    let centre = z * h - stretch * nz * a;
    let extent2 = denom + h * h + stretch * (vec2f(0, span * span) - a * a);
    slope = basis * ((centre + q * sqrt(max(vec2f(0), extent2))) / denom);
  }
  let ray = g.fwd.xyz + slope.x * g.right.xyz + slope.y * g.up.xyz;
  let squash = axis * (1.0 / ratio - 1.0);
  return FxHull(vec4f(slope / lens, 0, 1), eye + squash * dot(eye, axis),
                ray + squash * dot(ray, axis), basis, ray);
}

struct FxChord { r2: f32, mid: f32, halfDepth: f32 }
fn fxChord(eye: vec3f, ray: vec3f, radius: f32) -> FxChord {
  let inv = 1.0 / dot(ray, ray);
  let closest = -dot(eye, ray) * inv;
  let offset = eye + ray * closest;
  let r2 = dot(offset, offset);
  return FxChord(r2, radius * closest, radius * sqrt(max(0.0, (1.0 - r2) * inv)));
}
// The same kernel drives both the light-space splat and camera integral.
// Heights grow as 1.5 n(n+1): fine contact and floor separation near grade,
// coarser penumbrae through the buoyant head. Each channel stores the
// cumulative optical depth *above* a receiver, not a blended shadow alpha.
fn fxOpacity(s: FxSprite) -> f32 {
  if (s.kind == FX_SOOT) { return 4.08 * (1.0 - 0.66 * smoothstep(0.31, 0.96, s.u)); }
  if (s.kind == FX_DUST) {
    // Fines arrive already suspended behind the short ballistic lip.
    if (s.angle < 0.0) {
      return (0.86 + 0.14 * smoothstep(0.0, 0.85, s.age)) / (1.0 + 0.94 * s.u * s.u);
    }
    // Coarse grit falls out of an outlet quickly. Its projected area per
    // kilogram is lower than that of flour retained by the trailing bank.
    let extinction = mix(0.47, 0.96, smoothstep(0.12, 1.85, s.age));
    return (1.0 - 0.44 * s.u * s.u) * extinction;
  }
  return select(0.88, 0.61, s.kind == FX_STEAM) * (1.0 - 0.34 * s.u * s.u);
}

// Project two co-moving populations through the same compact support.
// The dilute tail integrates a parabolic radial profile (h³); the denser
// head has a broad interior, with folds displacing only its mixing lip.
// At the light grid's scale use the mean lip, never a camera-facing map.
fn fxBankDensity(h: f32, folds: f32) -> f32 {
  let h2 = h * h;
  let lip = smoothstep(0.12, 0.66, h2 + 0.73 * folds);
  let head = lip * smoothstep(0.0, 0.30, h2) * clamp(0.97 + 0.62 * folds, 0.6, 1.3);
  return h * (0.27 * h2 + 0.73 * head);
}

// A compact grain distribution, projected along a chord. The cubic
// shoulder goes continuously to zero with zero slope. The odd moment
// transfers load from the entrained tail to the running lip without
// changing the area integral; unresolved folds average out in sunlight.
fn fxGritDensity(h2: f32, along: f32, folds: f32) -> f32 {
  let profile = 1.54 - 0.55 * h2 + 1.25 * along;
  return h2 * sqrt(h2) * profile * max(0.14, 1.0 + 2.53 * folds);
}
fn fxSlipMoment(aspect: f32) -> f32 {
  return saturate(1.0 - 1.0 / aspect);
}

// The opaque cascade tracks focus in finer steps than this grid. Lock
// both the deposit and lookup to whole column pitches as the eye moves.
const FX_PITCH = 2.0 / ${EXTINCTION_SIZE}.0;
fn fxLightXY(p: vec3f) -> vec2f {
  let m = g.sunVP[1];
  return (m * vec4f(p, 0)).xy + round(m[3].xy / FX_PITCH) * FX_PITCH;
}
struct FxSuspension { pose: vec4f, sediment: f32 }
fn fxSuspension(s: FxSprite, index: u32) -> FxSuspension {
  if (fxSmoke(s.kind)) { return FxSuspension(fxWakePose(fxOrder[index].wake), 0.0); }
  if (s.kind == FX_DUST) { return FxSuspension(fxDustPose(s, fxOrder[index].wake.x), 0.0); }
  // Both projections follow the same moving surface. Entrained bed fines
  // tint a shallow wash, never a deep channel, high spray or drained cell.
  var level = g.tide.x;
  var sediment = 0.0;
  if (s.kind == FX_STEAM && bwFlood.size.x != 0u) {
    let wet = bwFloodAt(s.center.xz);
    let bed = bitcast<f32>(fxOrder[index].wake.y);
    if (wet.z > 0.0 && wet.x > bed) {
      level = wet.x;
      sediment = wet.z * (1.0 - smoothstep(0.18, 2.8, level - bed))
          * (1.0 - smoothstep(0.10, 0.46, abs(s.center.y - level) / s.width));
    }
  }
  // Open the wet bank before turning its long axis into the flow.
  // Transverse shrinkage paid for this stretch during advection.
  var ratio = fxBankRatio(s, level);
  if (s.angle != 0.0) {
    ratio *= fxSteamStretch(s);
    if (ratio > 1.0) {
      return FxSuspension(vec4f(normalize(unpack4x8snorm(u32(s.angle)).xyz), ratio), sediment);
    }
  }
  return FxSuspension(vec4f(0, 1, 0, ratio), sediment);
}
struct FxCaster {
  @builtin(position) clip: vec4f,
  @location(0) q: vec2f,
  @location(1) height: f32,
  @location(2) @interpolate(flat) mass: vec3f,
  @location(3) along: f32,
}
struct FxOpticalDepth {
  @location(0) lower: vec4f,
  @location(1) upper: vec4f,
}
@vertex fn extinctionVertex(@builtin(vertex_index) v: u32, @builtin(instance_index) id: u32) -> FxCaster {
  let s = fxSprites[id];
  var o: FxCaster;
  o.clip = vec4f(0, 0, -1, 1);
  if (s.width <= 0.0 || s.kind == FX_RING || s.kind == FX_FIRE || s.kind == FX_BREATH) { return o; }
  let bank = fxBank(s.kind);
  var weight = s.weight;
  if (s.kind == FX_DUST) { weight = unpack2x16float(fxOrder[id].wake.x).x; }
  else if (bank) { weight = bitcast<f32>(fxOrder[id].wake.x); }
  if (weight < 0.003) { return o; }
  let m = g.sunVP[1];
  let scale = length(vec3f(m[0].x, m[1].x, m[2].x));
  var radius = s.width * 0.5;
  let q = fxCorner(v);
  var plane = q;
  var path = 1.0;
  var height = 0.0;
  if (fxSmoke(s.kind) || fxBank(s.kind)) {
    // The sun sees the same bank thickness or exhaust sweep as the eye.
    var wake = fxSuspension(s, id).pose;
    if (bank) {
      // Convolve narrow jets with one light texel before projection.
      // Match variances (roughly R²/8 per axis plus pitch²/12), preserving
      // integrated extinction, proportional to weight * radius² * aspect.
      let pitch = FX_PITCH / scale;
      let r2 = radius * radius;
      radius = sqrt(r2 + (2.0 / 3.0) * pitch * pitch);
      let area = r2 / (radius * radius);
      let aspect = sqrt(1.0 + area * (wake.w * wake.w - 1.0));
      weight *= area * wake.w / aspect;
      wake.w = aspect;
    }
    let projected = (m * vec4f(wake.xyz, 0)).xy / scale;
    let n2 = dot(projected, projected);
    let stretch = wake.w * wake.w - 1.0;
    let ratio = sqrt(1.0 + stretch * n2);
    plane += projected * (dot(q, projected) * stretch / (1.0 + ratio));
    path = wake.w / ratio;
    if (s.kind == FX_DUST) { o.along = dot(q, projected) * path * fxSlipMoment(wake.w); }
    height = dot(q, projected) * stretch / ratio * dot(wake.xyz, g.sun.xyz) * g.sun.y;
  }
  o.clip = vec4f(fxLightXY(s.center) + plane * (radius * scale), 0, 1);
  o.q = q;
  o.height = s.center.y + radius * (plane.y * (m[1].y / scale) + height);
  let profile = select(select(0.0, 1.0, bank), 2.0, s.kind == FX_DUST && s.angle >= 0.0);
  // The carbon core projects through a parabolic radial load (h³).
  // Negative distinguishes it from the narrower engine trail (h⁴).
  o.mass = vec3f(fxOpacity(s) * weight * path, radius * abs(g.sun.y) * path, select(profile, -1.0, s.kind == FX_SOOT));
  return o;
}
@fragment fn extinctionFragment(i: FxCaster) -> FxOpticalDepth {
  let r2 = dot(i.q, i.q);
  let chord2 = max(0.0, 1.0 - r2);
  let h = sqrt(chord2);
  var tau = i.mass.x * chord2 * chord2;
  if (i.mass.z == 2.0) { tau = i.mass.x * fxGritDensity(chord2, i.along, 0.0); }
  else if (i.mass.z > 0.0) { tau = i.mass.x * fxBankDensity(h, 0.0); }
  else if (i.mass.z < 0.0) { tau = i.mass.x * chord2 * h; }
  let span = max(1.5, i.mass.y * h);
  let lo = vec4f(i.height - span);
  let hi = vec4f(i.height + span);
  return FxOpticalDepth(tau * (1.0 - smoothstep(lo, hi, vec4f(0, 3, 9, 18))),
                        tau * (1.0 - smoothstep(lo, hi, vec4f(30, 45, 63, 84))));
}

// Approximate the sky cone by a short slanted chord centred vertically
// above the receiver. Reproject by half the local height interval; subtract
// successive cumulative depths on that ray, never on two different rays.
// Only the 9–30 m transition can straddle both RGBA layers.
fn fxOverhead(xy: vec2f, h: f32) -> f32 {
  let pole = xy + g.sunVP[1][1].xy * (1.5 * (h + 1.0));
  let fade = 1.0 - smoothstep(0.88, 0.99, max(abs(pole.x), abs(pole.y)));
  let uv = pole * vec2f(0.5, -0.5) + 0.5;
  var depth = 0.0;
  var next = 0.0;
  if (h > 2.0) {
    let upper = textureSampleLevel(fxExtinction, tileSampler, uv, 1, 0.0);
    let w = max(vec4f(0), 1.0 - abs(vec4f(4, 5, 6, 7) - h));
    depth = dot(w, upper - vec4f(upper.yzw, 0));
    next = upper.x;
  }
  if (h < 4.0) {
    let lower = textureSampleLevel(fxExtinction, tileSampler, uv, 0, 0.0);
    let w = max(vec4f(0), 1.0 - abs(vec4f(0, 1, 2, 3) - h));
    depth += dot(w, lower - vec4f(lower.yzw, next));
  }
  return fade * max(0.0, depth);
}

// x: total beam depth. y: loss of diffuse light to nearby suspension.
fn fxSunPath(p: vec3f, dust: bool) -> vec2f {
  let xy = fxLightXY(p);
  let edge = max(abs(xy.x), abs(xy.y));
  if (edge >= 0.99 || p.y >= 108.0) { return vec2f(0); }
  let uv = xy * vec2f(0.5, -0.5) + 0.5;
  let h = sqrt(0.25 + max(0.0, p.y) / 1.5) - 0.5;
  var tau = 0.0;
  var nearby = 0.0;
  var bridge = 0.0;
  if (h < 4.0) {
    let w = max(vec4f(0), 1.0 - abs(vec4f(0, 1, 2, 3) - h));
    let lower = textureSampleLevel(fxExtinction, tileSampler, uv, 0, 0.0);
    tau = dot(w, lower);
    // Subtract columns above the next storey and half-weight the one
    // beyond. Distant smoke can block the beam, not the whole sky.
    nearby = dot(w.xyz, max(vec3f(0), lower.xyz - 0.5 * (lower.yzw + lower.zww)));
    bridge = w.w * lower.w;
  }
  if (h > 3.0 || bridge > 0.002) {
    let w = max(vec4f(0), 1.0 - abs(vec4f(4, 5, 6, 7) - h));
    let upper = textureSampleLevel(fxExtinction, tileSampler, uv, 1, 0.0);
    // Bridge the 18 m boundary using the last lower and first upper
    // cumulative loads. Otherwise the diffuse shadow vanishes at 18 m.
    nearby += max(0.0, bridge - max(0.0, 1.0 - abs(h - 3.0)) * upper.x);
    tau += dot(w, upper);
    nearby += dot(w, max(vec4f(0), upper - vec4f(upper.yzw, 0)));
  }
  let fade = 1.0 - smoothstep(0.88, 0.99, edge);
  if (dust) {
    let load = (0.36 * nearby + 0.86 * fxOverhead(xy, h)) * fade * max(0.0, g.sun.y);
    return vec2f(tau * fade, 0.78 * load / (1.0 + load));
  }
  // Approximate vertical depth through the bank. Diffuse transmission
  // falls more slowly than the beam; leave the opposite half-sky open.
  let vertical = nearby * fade * max(0.0, g.sun.y);
  return vec2f(tau * fade, 0.5 * vertical / (1.0 + vertical));
}

// Keep smoke texture coordinates in the rotating parcel, not the
// view plane. Rotate its unit-sphere rays and sun together about world Y.
fn fxLocal(p: vec3f, axis: vec2f) -> vec3f {
  return vec3f(dot(p.xz, axis), p.y, dot(p.xz, vec2f(-axis.y, axis.x)));
}
// Three perpendicular sections through one roll. When a section
// turns edge-on, the other two still span the projected parcel.
fn fxRollSpace(p: vec3f) -> vec3f {
  let side = 0.60 * p.x - 0.80 * p.y;
  return vec3f(0.80 * p.x + 0.60 * p.y, 0.80 * side + 0.60 * p.z, 0.60 * side - 0.80 * p.z);
}

// Steer each swatch with two different material sections. Neither
// leg retraces the other's path at a reversal. Together they stay
// inside the populated crop [0.175, 0.825] without seams or hard stops.
fn fxPhase(p: vec2f) -> vec2f {
  return abs(2.0 * fract(p) - 1.0);
}
fn fxRollSample(phase: vec2f, carrier: vec2f, mip: f32) -> f32 {
  let uv = carrier + 0.46 * fxPhase(phase);
  let r = textureSampleLevel(maps, tileSampler, uv, 6, mip).r;
  // E[r²] in the coupled crop is 0.167 on soot, 0.212 on dust.
  // Match the full swatches, including when detail fades out.
  return 1.01 * r * r;
}

// Undo part of the axial stretch in the grain field, not in its hull.
// A long jet spans successive clots rather than one extruded streak.
// Use the same transform for the shadow slope and the eye.
fn fxGrainSpace(p: vec3f, slip: vec3f) -> vec3f {
  return p + slip * (2.9 * dot(p, slip));
}

struct FxBillow {
  @builtin(position) clip: vec4f,
  // Grains carry the third slip component (xy in flow); an overturning
  // bank uses that lane for circulation. Both carry centre-to-eye height.
  @location(0) q: vec4f,
  @location(1) @interpolate(flat) param: vec4f,
  @location(2) @interpolate(flat) sky: vec3f,
  @location(3) @interpolate(flat) sun: vec3f,
  @location(4) @interpolate(flat) localLight: vec3f,
  @location(5) @interpolate(flat) material: u32,
  // Mip, seed, age, then cap or dust crown visibility. Flame replaces
  // the final three lanes with resolved detail, gas load and fold scale.
  @location(6) @interpolate(flat) surface: vec4f,
  @location(7) xy: vec2f,
  @location(8) @interpolate(flat) directions: vec4f,
  @location(9) @interpolate(flat) air: vec3f,
  @location(10) viewRay: vec3f,
  @location(11) @interpolate(flat) flow: vec4f,
  // Combustion response, soot-local sun and path, or bank height and
  // bed. Dust zw finish the unit-sphere sun direction and path scale.
  @location(12) @interpolate(flat) reaction: vec4f,
  @location(13) @interpolate(flat) jetEye: vec3f,
  @location(14) jetRay: vec3f,
  @location(15) @interpolate(flat) hot: vec4f,
}
@vertex fn puffVertex(@builtin(vertex_index) v: u32, @builtin(instance_index) id: u32) -> FxBillow {
  let draw = fxOrder[id].sorted;
  let index = draw & 0xffffu;
  var s = fxSprites[index];
  let incidentLoad = s.weight;
  s.weight *= f32(draw >> 16u) * (1.0 / 21845.0);
  var o: FxBillow;
  o.clip = vec4f(0, 0, -1, 1);
  if (s.depth <= 0.0 || s.weight < 0.003) { return o; }
  let q = fxCorner(v);
  let d = 0.5 * s.width;
  o.material = s.kind;
  o.localLight = s.localLight;
  o.air = hazeColor(vec3f(0), s.center);
  let lod = max(0.0, log2(2048.0 * g.fwd.w * s.depth / (g.screen.y * s.width)));
  o.surface = vec4f(lod, s.seed, s.age, 0);
  if (s.kind == FX_BREATH || s.kind == FX_FIRE) {
    let pose = fxOrder[index].wake;
    var shape = s;
    var ratio = s.angle;
    var travelled = 0.0;
    var core = 0.0;
    var radial: vec3f;
    o.q = vec4f(fract(vec2f(23.73, 41.39) * s.seed), 0, 0);
    if (s.kind == FX_BREATH) {
      let speed = bitcast<f32>(pose.x);
      travelled = s.age * speed;
      core = exp(-length(s.center - g.eye.xyz) * g.sunlight.w);
      // Two material coordinates along the traced jet, in metres.
      // The hot filaments overtake the slower Kelvin roll. Wrap only
      // their origins; keep the axial slopes continuous across a tile.
      let wave = 0.163 * travelled - 23.0 * g.eye.w;
      let rate = vec2f(0.014, -0.019);
      let phase = vec2f(wave / 0.163, travelled - 212.0 * g.eye.w);
      o.hot = vec4f(fract(rate * phase), rate * (d * ratio));
      o.reaction = vec4f(bitcast<f32>(pose.y), 1.0 - smoothstep(103.0, 158.0, speed), cos(wave), sin(wave));
      let pole = select(vec3f(0, 1, 0), vec3f(1, 0, 0), abs(s.motion.y) > 0.99);
      radial = normalize(cross(pole, s.motion));
    } else {
      let rise = fxWakePose(pose);
      shape.motion = rise.xyz;
      ratio = rise.w;
      // Transport an XZ tangent through the tilt without a singularity
      // when a rising tongue crosses the vertical.
      let tangent = vec3f(cos(s.angle), 0, sin(s.angle));
      radial = tangent - (rise.xyz + vec3f(0, 1, 0)) * (dot(tangent, rise.xyz) / (1.0 + rise.y));
      // Develop a new delivery over its first few ticks, except for a
      // real ignition charge. Conserve coverage below one plume pixel.
      let pixel = 4.0 * g.fwd.w * s.depth / g.screen.y;
      shape.width = sqrt(s.width * s.width + pixel * pixel);
      let coverage = s.width / shape.width;
      let flash = max(0.0, s.motion.y);
      core = max(0.0, -s.motion.y);
      s.weight *= coverage * coverage * mix(0.18 + 0.82 * smoothstep(0.0, 0.055, s.age), 1.0, flash);
      // Larger charges carry more folds but overturn more slowly.
      // Neither temperature nor turnover depends on camera compensation.
      o.surface.y = 1.0 - smoothstep(5.35, 7.42, lod);
      o.surface.z = min(3.3, s.weight) * (1.0 - 0.74 * smoothstep(0.33, 0.91, s.u));
      o.surface.w = 1.0 + 0.38 * smoothstep(0.95, 4.8, d);
      o.q.w = 3.0 * s.age / (0.55 * sqrt(d + 0.28) + s.age);
      travelled = s.motion.x;
      o.reaction = vec4f(s.u * (1.0 - s.u), flash, smoothstep(1.30, 1.96, ratio), smoothstep(0.4, 2.55, incidentLoad));
      let side = cross(radial, rise.xyz);
      o.xy = vec2f(radial.y, side.y);
      let crossflow = vec2f(dot(g.wind.xyz, radial), dot(g.wind.xyz, side));
      let light = vec2f(dot(g.sun.xyz, radial), dot(g.sun.xyz, side));
      o.hot = vec4f(crossflow * inverseSqrt(25.0 + dot(crossflow, crossflow)), light);
      o.q.z = dot(g.sun.xyz, rise.xyz) / ratio;
      o.sun = s.color * g.sunlight.rgb * (0.076 * g.sun.w * s.motion.z);
    }
    let hull = fxHull(shape, q, ratio);
    o.clip = hull.clip;
    o.jetEye = hull.eye;
    o.jetRay = hull.ray;
    o.viewRay = hull.viewRay;
    o.flow = vec4f(shape.motion, ratio);
    o.directions = vec4f(radial, travelled);
    o.sky = s.color;
    o.param = vec4f(0.5 * shape.width, s.u, s.weight, core);
    return o;
  }
  var thickness: f32;
  let sunlight = vec2f(dot(g.sun.xyz, g.right.xyz), dot(g.sun.xyz, g.up.xyz));
  let lamp = fxLampDir(s.motion.xy);
  var lightAxis = sunlight;
  var weight = s.weight;
  if (fxSmoke(s.kind) || fxBank(s.kind)) {
    let suspension = fxSuspension(s, index);
    let wake = suspension.pose;
    if (s.kind == FX_SOOT) {
      // A bridge dilutes the column, not the circulation carried by its
      // head. A close street lens sees the same roll as the chase camera.
      o.surface.w = smoothstep(0.10, 0.58, incidentLoad * wake.w) * smoothstep(0.06, 0.38, s.age)
          * (1.0 - smoothstep(0.61, 0.94, s.u));
    }
    s.color *= mix(vec3f(1), vec3f(0.92, 0.75, 0.56), suspension.sediment);
    let hot = fxOrder[id].source;
    if (hot != 0u) {
      let source = fxSprites[hot - 1u];
      o.hot = vec4f(source.center - g.eye.xyz, 0.5 * fxHotWidth(source));
    }
    var shape = s;
    shape.motion = wake.xyz;
    // Convolve a distant wisp with one half-res sample. Dilute its
    // coverage instead of flashing between a solid pixel and nothing.
    let footprint = 4.0 * g.fwd.w * s.depth / g.screen.y;
    shape.width = sqrt(s.width * s.width + footprint * footprint);
    let coverage = s.width / shape.width;
    let ratio = 1.0 + (wake.w - 1.0) * coverage;
    // Fade before the extended wake straddles the eye plane. The sun
    // still sees its full mass even when the camera flies through it.
    let axial = dot(wake.xyz, g.fwd.xyz);
    let eccentricity = ratio * ratio - 1.0;
    let depthRadius = 0.5 * shape.width * sqrt(1.0 + eccentricity * axial * axial);
    if (s.depth <= depthRadius) { return o; }
    weight *= smoothstep(1.0, 1.76, s.depth / depthRadius);
    let hull = fxHull(shape, q, ratio);
    o.clip = hull.clip;
    o.jetEye = hull.eye;
    o.jetRay = hull.ray;
    o.viewRay = hull.viewRay;
    o.q = vec4f(hull.basis * q, 0, 0);
    thickness = 1.0 / coverage;
    weight *= coverage * coverage * (wake.w / ratio);
    // The incident ray must undergo the same inverse strain as the eye.
    let ray = g.sun.xyz + wake.xyz * ((1.0 / ratio - 1.0) * dot(g.sun.xyz, wake.xyz));
    let path = inverseSqrt(dot(ray, ray));
    let load = incidentLoad * fxOpacity(s) * coverage * coverage * wake.w / ratio;
    o.flow = vec4f(fract(s.seed * vec2f(17.13, 41.91)), 0, 0);
    if (s.kind != FX_DUST) {
      let angle = select(s.angle, 6.2831853 * s.seed + (0.21 + 0.34 * s.seed) * s.age, s.kind == FX_STEAM);
      let axis = vec2f(cos(angle), sin(angle));
      o.jetEye = fxLocal(hull.eye, axis);
      o.jetRay = fxLocal(hull.ray, axis);
      o.reaction = vec4f(fxLocal(ray * path, axis), load * path);
      if (s.kind == FX_SOOT) {
        // The lamp and the sun traverse the same strained parcel. Keep
        // the moment's length: opposing lamps cancel its direction, not
        // its energy. The last lane is load along the incident chord.
        let beam = lamp + wake.xyz * ((1.0 / ratio - 1.0) * dot(lamp, wake.xyz));
        let scale = sqrt(dot(lamp, lamp) / max(1e-6, dot(beam, beam)));
        o.directions = vec4f(fxLocal(beam * scale, axis), load * max(1.0, scale));
      }
      // The mask and both light paths inhabit the same local ellipsoid.
      // Pass the physical long axis for cross-stream breakup, even when
      // the viewer looks down the length of the wake.
      let stretch = fxLocal(wake.xyz, axis) * sqrt(max(0.0, ratio - 1.0));
      o.xy = stretch.xy;
      o.q.z = stretch.z;
      if (s.kind == FX_SOOT) {
        // Project world-up through the same inverse stretch as the sun.
        // Its dot with p is q.x * p.y + q.y * dot(p, stretch).
        let rise = -stretch.y / ratio;
        let up = vec3f(0, 1, 0) + rise * stretch;
        let scale = inverseSqrt(dot(up, up));
        o.q = vec4f(scale, rise * scale, stretch.z, load * scale);
      } else {
        o.q.w = saturate(ratio - 1.0);
      }
      // Undo the same axial strain in the eye and sun sections. The
      // transverse gradient of the turn depends on sample position.
      let slip = stretch * dot(o.reaction.xyz, stretch);
      o.flow = vec4f(o.flow.xy, fxRollSpace(o.reaction.xyz + 0.73 * slip).xy);
    } else {
      let bank = unpack2x16float(fxOrder[index].wake.y);
      o.surface.w = bank.y;
      let slip = fxSlipMoment(ratio);
      o.q.w = g.eye.y - s.center.y;
      // Rotate both the eye chord and the light chord in the material
      // frame. A slip jet can turn end-on without flipping a texture
      // projected onto the screen. Its spin dies as the grains settle.
      let yaw = 6.2831853 * fract(31.71 * s.seed);
      var axis = vec2f(cos(yaw), sin(yaw));
      // Changing slip dilates the grain field but must never unwind
      // rotation accumulated while the jet was still fast.
      var rate = (s.seed - 0.5) * 2.82;
      if (s.angle < 0.0) {
        let circulation = unpack4x8snorm(u32(-1.0 - s.angle));
        axis = normalize(circulation.xy);
        rate = 1.84 + 1.42 * circulation.z + 0.87 * s.seed;
        o.q.z = circulation.z;
        o.material = FX_CURRENT;
      }
      let turn = rate * s.age / (1.0 + 0.42 * s.age);
      o.xy = vec2f(cos(turn), sin(turn));
      o.jetEye = fxLocal(hull.eye, axis);
      o.jetRay = fxLocal(hull.ray, axis);
      let sun = fxLocal(ray * path, axis);
      lightAxis = sun.xy;
      o.reaction = vec4f(1.0 / fxVertical(vec4f(wake.xyz, ratio)), bank.x, sun.z, load * path);
      var beam = sun;
      if (s.angle >= 0.0) {
        let drift = fxLocal(wake.xyz, axis) * slip;
        o.flow.x = drift.x;
        o.flow.y = drift.y;
        o.q.z = drift.z;
        beam = fxGrainSpace(sun, drift);
      }
      let rotated = vec2f(dot(beam.xy, o.xy), beam.y * o.xy.x - beam.x * o.xy.y);
      o.flow.z = 0.86 * beam.z - 0.64 * rotated.y;
      o.flow.w = 0.81 * rotated.x + 0.36 * beam.z + 0.47 * rotated.y;
    }
  } else {
    let world = s.center + vec3f(q.x, 0, q.y) * d;
    o.clip = g.vp * vec4f(world, 1);
    o.q = vec4f(q, 0, 0);
    o.param = vec4f(d, s.u, weight, 0);
    o.sky = s.color;
    return o;
  }
  if (s.kind != FX_SOOT) {
    o.directions = vec4f(lightAxis, dot(lamp, g.right.xyz), dot(lamp, g.up.xyz));
  }
  // Mineral scattering uses the actual ray angle per fragment. Its spare
  // angle lane carries the lower probe, before either source is attenuated.
  var visibility = s.motion.z;
  var angle = visibility;
  if (s.kind == FX_DUST) { visibility = 1.0; }
  else { angle = dot(normalize(s.center - g.eye.xyz), g.sun.xyz); }
  o.param = vec4f(d * thickness, s.u, weight * fxOpacity(s), angle);
  let sky = vec3f(0.009) + 0.35 * g.zenith.xyz + 0.093 * g.horizon.xyz;
  o.sky = s.color * sky;
  o.sun = s.color * g.sunlight.rgb * (g.sun.w * visibility);
  return o;
}

// Blend the midpoint and half-length of the visible chord with the SAME
// transmittance as the radiance. A large pressure front and a tiny ember
// no longer occlude a laser over the same fixed distance.
struct FxVolume { @location(0) color: vec4f, @location(1) moment: vec4f }
fn fxVolume(rgbValue: vec3f, opacity: f32, depth: f32, halfPath: f32) -> FxVolume {
  let alpha = clamp(opacity, 0.0, 0.995);
  return FxVolume(vec4f(rgbValue * alpha, alpha), vec4f(depth * alpha, halfPath * alpha, 0, alpha));
}

// Sample in the convecting volume, not its projected tangent rectangle.
// X,Z span the nozzle and Y runs along the flow. The two crossed scalar
// fields shear at different rates, so the near and far skins can separate.
struct FxBurn { color: vec4f, solar: f32 }

// These swatches are isolated clouds on black, not tileable noise.
// Reflect through the populated middle 56% so even a long streak has
// internal structure. Cross-shear the sections to break the symmetry.
fn fxFoldUV(uv: vec2f) -> vec2f {
  return 0.22 + 0.56 * abs(2.0 * fract(uv) - 1.0);
}

fn fxFlameCell(i: FxBillow, p: vec3f, path: f32) -> FxBurn {
  let age = i.param.y;
  let turn = i.q.w;
  let scale = i.surface.w;
  // Keep the roll on the flight tangent. Fast gas wells through the
  // centre and the skirt doubles back; buoyancy still acts vertically
  // even on a horizontal release through a wall.
  let radial2 = dot(p.xz, p.xz);
  let h = dot(i.xy, p.xz) + i.flow.y * p.y;
  let slip = i.directions.w;
  // Backtrace both sections through the same overturn. As hot gas
  // wells up and spreads, the returning skirt contracts into the stem.
  let flare = 0.31 * turn;
  let r = p.xz * (1.0 - flare * p.y);
  let z = p.y * i.flow.w - turn * (0.40 - (0.72 + 0.28 * slip) * radial2) + flare * p.y * p.y;
  let v = vec3f(r.x, z, r.y) * scale;
  let lod = i.surface.x;
  let detail = i.surface.y;
  var fold = vec2f(0);
  if (detail > 0.0) {
    let rollUV = i.q.xy + vec2f(0.44 * v.x + 0.23 * v.z, 0.31 * v.y - 0.15 * v.z);
    fold.x = textureSampleLevel(maps, tileSampler, fxFoldUV(rollUV), 6, lod + 0.48).r - 0.37;
    let shearUV = i.q.yx + vec2f(0.79 * v.z - 0.34 * v.x + 0.19 * fold.x,
        0.31 * v.x + 0.46 * (v.y - 0.25 * scale * turn));
    fold.y = textureSampleLevel(maps, tileSampler, fxFoldUV(shearUV), 7, lod + 0.86).r - 0.39;
    fold *= detail;
  }
  let tip = max(0.0, p.y + 0.30);
  let across = p.xz + vec2f(0.52, -0.56) * fold.yx * (0.38 + tip)
      - i.hot.xy * (tip * (0.12 + 0.19 * tip));
  let bore = dot(across, across);
  // Cold air draws into the split between the two moving sections.
  // Pinch off the downstream tongue, not the entire feeding column.
  let shear = fold.x - fold.y;
  let cleft = across.x - 0.58 * shear;
  let split = (1.0 - smoothstep(0.0, 0.34, abs(cleft))) * (0.47 * i.reaction.z + 0.53 * slip);
  let notch = tip * (smoothstep(0.13, 0.55, shear - 0.36 * across.x)
      + split * detail * smoothstep(-0.15, 0.44, p.y + fold.y));
  let field = 0.62 - 0.78 * p.y * p.y - bore * (1.0 + tip * tip * (0.41 + i.reaction.z))
      + dot(fold, vec2f(0.64, 0.56)) - 0.24 * age * age - 0.43 * notch;
  let body = smoothstep(-0.115, 0.22, field) * (1.0 - smoothstep(0.61, 1.0, radial2 + p.y * p.y));
  if (body * i.surface.z * path < 0.0006) { return FxBurn(vec4f(0), 0); }

  // Red carries the broad fuel bed, green resolves tongues, blue is
  // sparse incandescent filament. Converge to the cropped area means.
  var vein = vec3f(0.66, 0.40, 0.12);
  if (detail > 0.0) {
    let uv = i.q.xy * vec2f(0.63, 0.83) + 0.17 * fold.yx
        + vec2f(0.51 * v.x - 0.41 * v.z, 0.14 * v.z - 0.39 * (v.y - 0.36 * scale * turn));
    vein = mix(vein, textureSampleLevel(maps, tileSampler, fxFoldUV(uv), 8, lod + 0.04).rgb, detail);
  }
  // Quench from the top and outside in. Rich gas behind the reaction
  // front and carbon left in the cold folds still intercept the far skin.
  // Advance the clock in entrained, downstream folds. Dense upstream
  // pockets lag. The bounded u(1-u) offset preserves ignition and expiry.
  let mixing = 0.31 * h + 0.14 * p.y + 0.44 * bore + 0.54 * fold.x - 0.36 * fold.y
      + 0.22 - 0.45 * vein.r + 0.24 * notch;
  let elapsed = age + i.reaction.x * clamp(mixing - 0.07 + 0.17 * slip, -0.53, 0.76);
  let heat = 1.0 - smoothstep(0.11, 0.88, elapsed);
  let edge = smoothstep(-0.07, 0.26, field + 0.18 * vein.r - 0.27 * elapsed);
  let rich = smoothstep(0.48, 0.90, field - 0.31 * fold.y + 0.13 - 0.26 * vein.r);
  let crust = smoothstep(0.24, 0.81, mixing + 0.74 * elapsed);
  let supply = 0.47 + 0.31 * vein.r + 0.39 * vein.g + 0.36 * fold.y - 0.28 * fold.x;
  let seam = smoothstep(0.35, 0.86, vein.g + 0.48 * fold.y - 0.27 * fold.x);
  // Fuel-rich shadows between hot sheets absorb the rear sheet too.
  // The last glowing filaments recede towards the thin, aerated edge.
  let carbon = max(crust, (1.0 - seam) * saturate(0.72 * rich + notch + 0.38 * elapsed));
  let burn = heat * (1.28 - 0.28 * heat) * saturate(supply * (1.0 - 0.33 * rich))
      * (1.0 - 0.93 * carbon) * (0.46 + 0.54 * edge);
  let hot = burn * burn;
  let tint = mix(i.sky, i.sky.rrr, 0.48 * burn);
  let amber = tint * vec3f(1.0, 0.062 + 0.168 * burn + 0.065 * seam, 0.001 + 0.014 * vein.b * hot);
  // In a fed sheet the filtered blue channel measures the area occupied
  // by white-hot strands. Squaring that fraction loses their radiance
  // as they go subpixel. Keep them on the moving, oxygenated seam and
  // let the same carbon, optical path and air absorb them as the bed.
  let filament = i.sky.r * (seam * vein.b) * (vein.b * vec3f(2.9, 1.74, 0.16)
      + (i.param.w * burn) * vec3f(34.0, 19.0, 7.0));
  let lamp = hot * (amber * (1.44 + 0.65 * i.reaction.w + 0.73 * seam) + filament);
  // The ignition wave lights the oxygenated seam first. Dense black
  // folds in front still absorb the rear flash, even at t=0. A second
  // flash shouldn't light an entire parcel uniformly through that soot.
  let front = smoothstep(0.28, 0.83, field + 0.31 * vein.g + 0.23 * shear);
  let transmission = (1.0 - 0.83 * carbon) * (1.0 - 0.43 * rich);
  let flash = i.reaction.y * front * transmission;
  let kernel = mix(vec3f(3.7, 1.08, 0.10), vec3f(8.1, 5.8, 2.45), seam * (0.35 + 0.65 * burn));
  let light = mix(lamp, kernel * i.sky.r, flash) + i.localLight * ((0.08 + 0.58 * burn) * transmission);
  let incidence = dot(i.hot.zw, across) + i.q.z * p.y;
  let solar = (0.025 + 0.25 * max(0.0, incidence + shear)) * (1.0 - burn);
  let optical = i.surface.z * (0.36 + 0.62 * max(carbon, burn) + 0.23 * rich + 0.33 * rich * carbon)
      * (0.19 + 0.81 * edge);
  let alpha = 1.0 - exp(-optical * body * path);
  return FxBurn(vec4f((i.air + light) * alpha, alpha), solar * alpha);
}

fn fxBurnCell(i: FxBillow, p: vec3f, path: f32, jet: bool) -> FxBurn {
  if (!jet) { return fxFlameCell(i, p, path); }
  let age = i.param.y;
  let strength = i.param.z;
  let lod = i.surface.x;
  let offset = i.q.xy;
  let slip = i.surface.z * 1.19;
  let y = p.y * i.flow.w - slip;
  let a = p.x + 0.53 * p.z;
  let b = vec2f(p.z - 0.46 * p.x, 0.43 * p.x + 0.37 * (y - slip));
  // Share the elongated fold along the spine. The crossing shear
  // swatch still travels with each parcel and tears its sides away.
  let flow = i.hot.xy + p.y * i.hot.zw;
  let curlUV = vec2f(0.5 + 0.43 * a + 0.12 * i.reaction.z, flow.x - 0.12 * p.z)
      + (0.43 - 0.34 * i.reaction.x) * (offset - 0.5);
  let uv = vec2f(0.48 * a - 0.26 * b.x, flow.y + 0.17 * b.x);
  let roll = textureSampleLevel(maps, tileSampler, curlUV, 6, lod + 0.53).r;
  let tear = textureSampleLevel(maps, tileSampler,
      b * vec2f(1.17, 0.91) + 0.23 * roll + offset.yx, 7, lod + 0.98).r;
  let fold = vec2f(roll - 0.23, tear - 0.19);
  // Split the downstream skin into curling tongues while the upstream
  // root remains joined. Detached fuel shreds sooner than the dense spine.
  let tongue = 0.94 - 0.57 * i.reaction.x;
  let tip = max(0.0, p.y + 0.29);
  let sway = 0.16 * i.reaction.zw;
  let across = p.xz + (sway + fold.yx * vec2f(0.64, -0.78)) * ((0.39 + p.y) * (0.71 + 0.73 * tongue));
  let fork = tip * tongue * (0.15 + 0.31 * tear);
  let branch = vec2f(abs(across.x) - fork, across.y);
  let bore = dot(branch, branch);
  let spine = i.reaction.x;
  let field = 0.65 - (0.83 - 0.42 * spine) * p.y * p.y
      - bore * (1.0 + tip * tip * (0.73 + age + 1.85 * tongue))
      + dot(fold, vec2f(0.74, 0.53)) + tongue * tip * (0.70 * tear - 0.17);
  let body = smoothstep(-0.12, 0.26, field) * (1.0 - smoothstep(0.58, 1.0, dot(p, p)));
  if (body < 0.002) { return FxBurn(vec4f(0), 0); }
  // Subpixel ligaments approach the area mean of the fuel swatch.
  var fuel = 0.141;
  if (lod < 7.0) {
    let vein = textureSampleLevel(maps, tileSampler,
        0.5 + uv + 0.25 * fold + 0.21 * (offset - 0.5), 8, lod - 0.37).rgb;
    fuel = mix(dot(vein, vec3f(0.33, 0.49, 0.18)), fuel, smoothstep(5.6, 7.0, lod));
  }
  // Oxygen reaches the outside first, moving inward as fuel is spent.
  let returning = i.reaction.y;
  let travelled = max(0.0, i.directions.w + p.y * i.flow.w * i.param.x);
  let entrained = mix(smoothstep(0.1, 17.0, travelled), 1.0, returning);
  let rind = 0.53 - 0.31 * entrained + 0.23 * fold.y - 0.12 * fold.x;
  let front = 1.0 - smoothstep(0.04, 0.29, abs(sqrt(bore) - rind));
  let mixed = mix(front, 0.57 + 0.43 * front, entrained);
  let spent = smoothstep(0.18, 0.97, age);
  let curl = dot(i.reaction.zw, across) + 0.62 * fold.y - 0.40 * fold.x;
  let heat = saturate(0.19 + 0.54 * fuel + 0.51 * mixed + 0.16 * field + 0.26 * curl
      - (0.48 - 0.23 * spine) * spent - 0.43 * bore - 0.19 * returning);
  // Reserve white heat for the torn mixing front. Broad fuel-rich
  // interiors stay amber instead of stacking into hard white coins.
  let veinHeat = smoothstep(0.19, 0.69, fuel + 0.61 * fold.x + 0.46 * curl);
  let seam = smoothstep(0.64, 1.02, heat + 0.09 * front) * (0.13 + 0.87 * spine)
      * (0.09 + 0.91 * veinHeat) * (0.19 + 0.81 * front);
  let skin = entrained * (1.0 - front) * (1.0 - veinHeat)
      * saturate(0.51 - field + 0.45 * spent);
  let amber = i.sky * vec3f(1.0, 0.043 + 0.39 * heat * heat, 0.006 + 0.038 * heat);
  let flame = mix(amber, vec3f(1.0, 0.87, 0.65) * i.param.w, seam);
  let intensity = (0.21 + 2.32 * heat * heat) * (0.63 + 0.87 * strength)
      * (0.53 + 0.28 * front + 0.45 * veinHeat);
  let light = flame * (intensity * (1.0 - 0.88 * skin)) + i.localLight * (1.0 - seam);
  let optical = strength * (0.14 + 0.34 * mixed + 0.29 * heat) * (1.0 - 0.44 * spent);
  let alpha = 1.0 - exp(-optical * body * path);
  return FxBurn(vec4f((i.air + light) * alpha, alpha), 0);
}

fn fxCombustion(i: FxBillow, jet: bool) -> FxVolume {
  let chord = fxChord(i.jetEye, i.jetRay, i.param.x);
  if (chord.r2 >= 1.0) { discard; }
  let wall = fxDepth(vec2i(i.clip.xy) * 2 + vec2i(1));
  let entry = max(g.zenith.w, chord.mid - chord.halfDepth);
  let exitZ = min(wall, chord.mid + chord.halfDepth);
  if (exitZ <= entry) { discard; }

  // A uniform Gauss rule can miss the fuel entirely down the centre
  // of a narrow tongue. Weight by the parabolic fuel profile 1-x²:
  // nodes ±1/√5, weights (2/3)/(1-1/5). Recover the uniform rule for
  // short clipped intervals and jets whose reaction layer is hollow.
  let h = 0.5 * (exitZ - entry);
  let mid = entry + h;
  let halfChord = h / i.param.x;
  let whole = select(saturate(h / chord.halfDepth), 0.0, jet);
  // Coalesce the quadrature nodes as the filaments become unresolved.
  // Once coincident, integrate both half-paths in one evaluation.
  let pair = select(i.surface.y, 1.0, jet);
  let node = mix(0.57735027, 0.44721360, whole) * pair;
  let path = length(i.viewRay) * halfChord * (1.0 - whole / 6.0);
  let axis = i.flow.xyz;
  let radial = i.directions.xyz;
  let basis = mat3x3f(radial, axis, cross(radial, axis));
  let centre = (i.jetEye + i.jetRay * (mid / i.param.x)) * basis;
  let stepRay = (i.jetRay * (node * halfChord)) * basis;
  let front = fxBurnCell(i, centre - stepRay, select(2.0 * path, path, pair > 0.0), jet);
  var back: FxBurn;
  if (pair > 0.0) { back = fxBurnCell(i, centre + stepRay, path, jet); }
  let through = 1.0 - front.color.a;
  var color = front.color + back.color * through;
  if (color.a == 0.0) { discard; }
  // Sample the shared sun column only for occupied, sunlit gas. Use
  // the same near-side transmittance in both the moment and the light.
  let solar = front.solar + back.solar * through;
  if (solar > 0.001 && any(i.sun > vec3f(0))) {
    let world = g.eye.xyz + i.viewRay * (mid - node * h);
    color += vec4f(i.sun * (solar * exp(-0.55 * fxSunPath(world, false).x)), 0);
  }
  let bias = node * h * (front.color.a - back.color.a * through);
  return FxVolume(color, vec4f(mid * color.a - bias, h * color.a, 0, color.a));
}

// The nearest wall has already truncated the suspension. Only the part of
// that interval sharing a hot core sees incandescent gas among its folds.
fn fxHotPath(i: FxBillow, midpoint: f32, halfPath: f32) -> vec2f {
  if (i.hot.w <= 0.0) { return vec2f(0); }
  let delta = i.hot.xyz - i.viewRay * midpoint;
  let inv = 1.0 / dot(i.viewRay, i.viewRay);
  let z = dot(delta, i.viewRay) * inv;
  let side = delta - z * i.viewRay;
  let reach = sqrt(max(0.0, i.hot.w * i.hot.w - dot(side, side)) * inv);
  let front = max(-halfPath, z - reach);
  let back = min(halfPath, z + reach);
  if (back <= front) { return vec2f(0); }
  // Integrate a parabolic hot core instead of punching a hard spherical
  // hole. Also retain the cool foreground between this pocket and the eye.
  let mid = 0.5 * (front + back);
  let h = 0.5 * (back - front);
  let offset = mid - z;
  let fuel = (reach * reach - offset * offset - h * h / 3.0) / (inv * i.hot.w * i.hot.w);
  return vec2f(h / halfPath * saturate(1.5 * fuel), smoothstep(-halfPath, halfPath, mid));
}

// Integral of 3/4 (h² + relief - z²) from the scattering point to
// the incident edge. A hollow shortens the chord; a raised fold can
// thicken it but never cast from outside the parcel. No grazing divide.
fn fxCarbonDepth(h2: f32, z: f32, relief: f32) -> f32 {
  let h = sqrt(max(0.0, h2 + min(0.0, relief)));
  let span = clamp(h - z, 0.0, 2.0 * h);
  return 0.25 * span * (span * (3.0 * h - span) + 3.0 * max(0.0, relief));
}

// The same clipped optical centroid sees the slab shadow, overhead fines
// and directed beam. A bank has no hard normal: only its sub-grid folds
// modulate the phase response, not the spherical rim of every emitter.
fn fxMineral(i: FxBillow, face: f32, height: f32, shade: f32, beam: f32, slope: f32) -> vec3f {
  let radiusY = i.param.x / i.reaction.x;
  let y = (i.q.w + i.viewRay.y * face) / radiusY;
  let gap = height - i.reaction.y;
  let foot = clamp(y - gap / radiusY, -0.6, 0.0);
  let sun = mix(i.param.w, i.surface.w, smoothstep(foot, 0.6, y));
  let lift = smoothstep(0.0, min(3.8, 0.65 + 0.83 * radiusY), gap);
  let ridge = smoothstep(-0.41, 0.46, 0.18 * y + slope);
  let sky = i.sky * (0.61 + 0.70 * ridge) * (0.53 + 0.47 * lift)
      * (1.0 - shade) * mix(vec3f(1), vec3f(0.82, 0.99, 1.13), shade);

  // Forward scattering follows the sun, not a highlight painted onto
  // each shell. Only the unscattered beam retains that narrow lobe.
  // A second encounter gives a broader, warmer return which vanishes
  // both in clear air and far under the head.
  let mu = dot(normalize(i.viewRay), g.sun.xyz);
  // Narrow the forward peak without brightening the whole sky. Its
  // spherical mean is amplitude * (1 - g) / (1 + g), here 0.0824.
  let forward = 0.30 / (1.0 - 0.70 * mu);
  let single = (0.125 - 0.053 * mu + 0.467 * forward * forward) * (0.56 + 0.79 * ridge);
  let diffuse = 0.33 * (sqrt(beam) - beam);
  return sky + i.sun * sun * (single * beam + vec3f(1, 0.87, 0.69) * diffuse);
}

@fragment fn puffFragment(i: FxBillow) -> FxVolume {
  let current = i.material == FX_CURRENT;
  let k = select(i.material, FX_DUST, current);
  if (k == FX_BREATH || k == FX_FIRE) { return fxCombustion(i, k == FX_BREATH); }
  let q = i.q.xy;
  let smoke = fxSmoke(k);
  var radius2 = dot(q, q);
  var depth = 1.0 / i.clip.w;
  var reach = 0.0;
  var chord = 0.0;
  if (smoke || fxBank(k)) {
    // A wake aimed through a wall can have a very short projection but
    // metres of visible depth. Clip its true ray interval, not its quad.
    let hit = fxChord(i.jetEye, i.jetRay, i.param.x);
    radius2 = hit.r2;
    depth = hit.mid;
    reach = hit.halfDepth;
    chord = sqrt(max(0.0, 1.0 - radius2));
  }
  if (radius2 >= select(1.0, 1.02, k == FX_RING)) { discard; }
  // Even at zero breakup the inner edge is at 0.87 - 0.105.
  if (k == FX_RING && radius2 < 0.585) { discard; }
  let clearance = fxDepth(vec2i(i.clip.xy) * 2 + vec2i(1)) - depth;
  let age = i.param.y;
  let strength = i.param.z;
  let lod = i.surface.x;
  let seed = i.surface.y;
  let t = i.surface.z;
  if (k == FX_RING) {
    if (clearance < 0.0) { discard; }
    let breakup = textureSampleLevel(maps, tileSampler, q * 0.39 + vec2f(0.5), 7, lod).r;
    let front = abs(sqrt(radius2) - 0.87 - 0.055 * breakup);
    let alpha = (1.0 - smoothstep(0.008, 0.105, front)) * (0.06 + 0.51 * breakup);
    return fxVolume(i.sky, strength * alpha, depth, 0.0);
  }
  if (clearance <= -reach || reach < 0.001) { discard; }

  // Clip BEFORE sampling. Neither a bright fold nor the field advecting
  // it should come from the room behind a wall. Integrate 1-x² between
  // the two stops and shift the sample towards its first moment.
  let entry = max(-reach, g.zenith.w - depth);
  let stop = min(reach, clearance);
  if (stop <= entry) { discard; }
  let halfPath = 0.5 * (stop - entry);
  let frontDepth = depth + entry;
  let midpoint = frontDepth + halfPath;
  let m = (entry + halfPath) / reach;
  let u = halfPath / reach;
  let mass = max(0.0, 3.0 * (1.0 - m * m) - u * u);
  let visible = 0.5 * u * mass;
  let path = reach * length(i.viewRay) / max(0.001, i.param.x * chord);
  let load = strength * visible * path;
  if (load < 0.0005) { discard; }
  let centroid = midpoint - halfPath * (2.0 * m * u / max(0.0001, mass));

  // Evaluate an eroded ellipsoid, not the outline of any of the maps.
  // A coarse displaced volume carries mass even in the black parts of the
  // swatches. Counterflowing detail roughens its boundary and hot fissures.
  let soften = age * age;
  let soot = k == FX_SOOT;
  let cap = select(0.0, i.surface.w, soot);
  let dust = k == FX_DUST;
  let stretch = vec3f(i.xy, i.q.z);
  var strain = select(i.q.w, 0.0, dust);
  if (soot) { strain = saturate(dot(stretch, stretch)); }
  let coarseMip = lod + 0.21 + 0.61 * soften - 0.21 * cap;
  let rollMip = lod - 0.22 + 0.57 * soften - 0.15 * cap;
  // A dense cap presents a nearer skin. Use its uncompensated load, not
  // the overdraw budget, so a busy frame cannot displace the folds.
  // Clip both the rolling skin and its slower core to the visible chord.
  let surface = select(0.51, 0.40 + 0.25 * cap * visible, soot);
  let skin = i.jetEye + i.jetRay * (mix(centroid, frontDepth, surface) / i.param.x);
  var origin = i.flow.xy;
  var along = 0.0;
  var cell: vec2f;
  var tuft: vec2f;
  var lobe: vec2f;
  var sunStep = i.flow.zw;
  if (!dust) {
    // The outer folds follow the rising head. Their internal eddies
    // separate in metres along the wake, not in screen-space UVs.
    let delta = stretch * dot(skin, stretch);
    let eddy = skin + 0.73 * delta;
    // Shear through an off-centre updraft: the core rises, the skirt
    // returns. At fixed xz this is a translation, so the map can never
    // fold back through itself as the cap ages. Ease the bend under
    // tension to avoid drawing a long hook along a torn wake.
    let flank = eddy.xz + 0.44 * (origin - 0.5);
    let overturn = select(0.0, (0.64 + 0.42 * seed) * t / (0.83 + t), soot);
    let bend = (1.16 - 0.81 * strain) * overturn + 0.11 * strain;
    let turn = bend * (0.39 - dot(flank, flank));
    let roll = fxRollSpace(eddy - vec3f(0, turn + (0.086 + 0.11 * strain) * t, 0));
    let beam = i.reaction.xyz + 0.73 * stretch * dot(i.reaction.xyz, stretch);
    sunStep += vec2f(1.20, -1.28) * (bend * dot(flank, beam.xz));
    lobe = roll.xy;
    cell = roll.zy;
    if (soot) {
      let core = i.jetRay * ((centroid - frontDepth) * surface / i.param.x);
      cell += 0.57 * fxRollSpace(core).zy;
    }
    tuft = roll.xz + vec2f(0.17 * turn, -0.21 * turn - 0.074 * t);
  } else {
    // Sample two crossed sections of the advancing vortex. Flow runs
    // out along the pavement, up at the nose and back over the crown.
    // Bend the cross-stream axis with the turning skin to break up the
    // front into scallops, without another noise field or texture tap.
    var grain = skin;
    if (!current) {
      let slip = vec3f(i.flow.xy, i.q.z);
      grain = fxGrainSpace(skin, slip);
      // Integrate the odd slip moment at the clipped mass centroid,
      // not the visible skin. Looking back up a jet can't add load.
      along = dot(i.jetEye + i.jetRay * (centroid / i.param.x), slip);
      origin = fract(seed * vec2f(17.13, 41.91));
    }
    let r = vec2f(dot(grain.xy, i.xy), grain.y * i.xy.x - grain.x * i.xy.y);
    let z = grain.z + 0.22 * r.x * r.y;
    lobe = vec2f(0.86 * z - 0.64 * r.y, 0.81 * r.x + 0.36 * z + 0.47 * r.y);
    // Entrained air strips the outside away from the turning core.
    // Two successive shears preserve area, even late in the roll.
    let shear = age * (2.0 - age);
    let a = r.x + shear * (0.85 * r.y * r.y - 0.18);
    let b = r.y - shear * (0.62 * a * a - 0.14);
    cell = vec2f(0.71 * z + 0.81 * a, -b + 0.30 * a);
    tuft = vec2f(0.93 * a - 0.55 * b + 0.81 * z, 0.60 * a + 1.13 * b - 0.14 * t);
  }
  // Converge to the area means of layers 6 and 7 before a swatch
  // shrinks below three plume pixels. No atlas reads on that path.
  let detail = (1.0 - smoothstep(5.8, 7.5, lod)) * smoothstep(0.006, 0.047, load);
  var coarse = 0.169;
  var fine = 0.176;
  var roll = coarse;
  var rollSample = coarse;
  var rollUV: vec2f;
  var carrier: vec2f;
  if (detail > 0.0) {
    let body = fxPhase((0.48 + 0.23 * seed) * cell + origin);
    let grainPhase = fxPhase(0.81 * tuft + vec2f(seed * 3.19 - 0.062 * t, seed * 5.37));
    let coarseUV = 0.175 + 0.46 * body + 0.19 * grainPhase;
    let stock = textureSampleLevel(maps, tileSampler, coarseUV, 6, coarseMip).r;
    coarse = mix(coarse, 1.01 * stock * stock, detail);
    let frequency = 0.51 + 0.23 * fract(seed * 7.63);
    rollUV = lobe * frequency + origin.yx;
    if (soot) { sunStep *= frequency; }
    // Only the broad rolls survive below seven pixels across. Do not
    // spend a tap on unresolved grain or let it pulse between frames.
    let grain = (1.0 - smoothstep(4.8, 6.2, lod + soften)) * smoothstep(0.04, 0.13, load);
    if (grain > 0.0) {
      let fineUV = 0.175 + 0.46 * grainPhase + 0.19 * fxPhase(rollUV);
      let grainValue = textureSampleLevel(maps, tileSampler, fineUV, 7, lod + 1.09 + soften).r;
      fine = mix(fine, 0.83 * grainValue * grainValue, grain);
    }
    // Keep the coarse carrier fixed across the short sun probe: only
    // the returning skin should contribute its slope a second time.
    carrier = 0.175 + 0.19 * body;
    rollUV += 0.09 * vec2f(coarse - 0.169, fine - 0.176);
    rollSample = fxRollSample(rollUV, carrier, rollMip);
    roll = mix(roll, rollSample, detail);
  }
  let folds = (coarse - 0.22) * 0.45 + (roll - 0.32) * 0.44 + (fine - 0.24) * 0.31;
  var undercut = 0.0;
  var hoodRelief = 0.0;
  // Concentrate the cap into moving lobes. Let only the tips of the
  // displaced folds reach the hull, not a circular veil around the head.
  var density: f32;
  if (fxBank(k)) {
    // The coupled sections no longer preferentially sample the bright
    // centre of the roll. Keep the same mean head above the running bed.
    let relief = (folds + select(0.0, 0.073 * detail, current)) * (1.0 - 0.27 * soften);
    if (current) {
      // The saltating shoe is fed only next to the measured bed. As
      // the nose rolls back, draw air under its trailing shoulder. A
      // wake lifting the entire suspension leaves no hovering shoe.
      let gap = g.eye.y - i.reaction.y + i.viewRay.y * centroid;
      let depthY = min(0.72, 0.48 * i.param.x / i.reaction.x);
      let shoe = (1.0 - smoothstep(0.0, depthY, gap))
          * smoothstep(-0.64, 0.32, skin.x + 0.43 * (roll - coarse));
      let crest = smoothstep(-0.44, 0.59, skin.y + 0.34 * skin.x);
      let shear = roll - coarse;
      let streak = fine - 0.176;
      let edge = relief * (0.87 + 1.71 * crest) + 0.41 * crest * shear + 0.63 * streak;
      let packing = clamp(0.96 + crest * (1.12 * relief + 0.52 * shear) + 0.64 * streak, 0.34, 1.49);
      let nose = 1.0 + 0.42 * skin.x - 0.21 * crest;
      density = fxBankDensity(chord, edge) * nose * packing
          + shoe * chord * chord * (0.29 + 0.41 * i.q.z) * (0.62 + 1.48 * fine);
    } else if (k == FX_DUST) {
      // Undercut the dilute shoulder instead of scaling the whole disc.
      // A little flour survives in the troughs between denser lobes.
      let fracture = 1.34 * relief + 0.45 * (roll - coarse) + 0.53 * (fine - 0.176);
      let lip = smoothstep(0.08, 0.52, 0.92 - radius2 + fracture * (1.0 + 0.53 * radius2));
      let grit = relief + 0.063 + 0.57 * along * (roll - coarse);
      // A trace of moving fines survives below the torn jet. Tie it to
      // the bed, not the hull, so airborne spall has no attached skirt.
      let gap = g.eye.y - i.reaction.y + i.viewRay.y * centroid;
      let fines = (1.0 - smoothstep(0.0, 0.39, gap)) * (0.12 + 0.36 * fine);
      density = fxGritDensity(1.0 - radius2, along, grit) * (0.12 + 0.88 * lip)
          + (1.0 - radius2) * (1.0 - lip) * fines;
    } else {
      density = fxBankDensity(chord, relief + strain * (0.58 * (fine - roll) + relief));
    }
    if (density < 0.001) { discard; }
  } else if (soot) {
    // The hot core opens into a broad hood. Its underside curls back
    // into the cooler inlet, leaving a thin continuous axial strand.
    // Expose that same recess to the light calculation below.
    let flank = dot(skin.xz, skin.xz);
    let fold = skin.y + 0.42 * (coarse - roll) + 0.24 * (fine - 0.176);
    let hood = smoothstep(-0.42, 0.38, fold + 0.22 * flank);
    let strand = strain * (1.0 - 0.85 * radius2);
    undercut = cap * (1.0 - hood) * min(1.0, 2.25 * flank) * (1.0 - 0.72 * strand);
    // Transport the parabolic column itself rather than cutting holes
    // in a round opaque centre. The two sections exchange mass across
    // the shear; the twisted lip peels away from the trailing strand.
    let shear = dot(skin.xy, vec2f(fine - roll, coarse - fine));
    let crest = folds + 0.109 + 0.10 * (roll - fine);
    let transfer = clamp(1.68 * crest - 0.76 * shear, -0.49, 0.56);
    let relief = (0.61 + 0.39 * cap) * (1.0 - 0.58 * strand);
    hoodRelief = transfer * relief + 0.065 * cap * hood;
    let fill = max(0.0, 1.0 - radius2 + hoodRelief - 0.62 * undercut);
    // Displacement can only add mass at the boundary. Dilute the
    // spreading shoulder, especially before the carbon cap condenses.
    let dilution = 0.94 + 0.085 * cap - 0.26 * radius2;
    density = chord * fill * smoothstep(0.0, 0.26, fill) * dilution * smoothstep(0.0, 0.18, 1.0 - radius2);
  } else {
    let shear = dot(skin.xy, vec2f(fine - roll, coarse - fine));
    let tear = smoothstep(0.17, 0.69, abs(roll - coarse) + 0.34 * fine);
    let contour = radius2 + shear * (0.34 + 0.29 * age + 0.43 * strain)
        + strain * (0.36 * tear + 0.11 - 0.44 * fine) - 0.045 * (1.0 - radius2);
    let envelope = 0.68 - contour + folds * (1.0 - 0.27 * soften + 0.74 * strain);
    let edge = 1.0 - smoothstep(0.33, 1.0, radius2);
    let body = smoothstep(-0.19, 0.50, envelope) * edge;
    density = body * (0.49 + 0.51 * saturate(envelope));
  }
  var optical = density * load;
  if (optical < 0.0016) { discard; }
  // A thin dust chord scatters at its centroid. Move the sample toward
  // the eye as it thickens (the exponential centroid starts at tau/6
  // half-chords), always inside the interval clipped by real surfaces.
  let bias = optical / (6.0 + optical);
  let face = mix(centroid, frontDepth, bias);
  let world = g.eye.xyz + i.viewRay * face;
  let column = fxSunPath(world, dust);
  var ahead = roll;
  let slopeDetail = detail * smoothstep(0.008, 0.061, optical) * (1.0 - smoothstep(5.0, 6.3, lod));
  if (slopeDetail > 0.0) {
    let run = 0.043 + 0.035 * smoothstep(4.2, 6.7, lod);
    let sunRoll = fxRollSample(rollUV + run * sunStep, carrier, rollMip);
    ahead += slopeDetail * (sunRoll - rollSample);
  }
  var tau = column.x;
  var shade = column.y;
  var skyDepth = 0.0;
  if (dust || soot) {
    // Replace the unresolved portion of the sun column by this lobe's
    // own chord. A fold ahead shadows the material below; a crest can
    // still see out of the column. Don't count the same load twice.
    let p = i.jetEye + i.jetRay * (face / i.param.x);
    let z = dot(p, select(vec3f(i.directions.xy, i.reaction.z), i.reaction.xyz, soot));
    let h2 = max(0.0, 1.0 - dot(p, p) + z * z);
    var ownDepth: f32;
    var resolved: f32;
    if (soot) {
      // Start both light paths at the same optical centroid. The
      // diffuse sky sees the overhead mass, not the steep slope between
      // adjacent samples of the direct sun.
      let up = i.q.x * p.y + i.q.y * dot(p, stretch);
      skyDepth = i.q.w * fxCarbonDepth(1.0 - dot(p, p) + up * up, up, 0.62 * hoodRelief + 0.5 * undercut);
      let ridge = 0.64 * hoodRelief + 1.36 * (ahead - roll) + 0.74 * undercut;
      ownDepth = i.reaction.w * fxCarbonDepth(h2, z, 0.0);
      resolved = i.reaction.w * fxCarbonDepth(h2, z, detail * clamp(ridge, -0.56, 0.72));
    } else {
      let h = max(0.001, sqrt(h2));
      var profile: f32;
      if (current) { profile = fxBankDensity(h, 0.0); }
      else { profile = fxGritDensity(h2, 0.0, 0.0); }
      ownDepth = i.reaction.w * profile * (1.0 - smoothstep(-h, h, z));
      let burial = 1.51 * (ahead - roll) + 0.54 * folds;
      resolved = ownDepth * (1.0 + clamp(burial, -0.62, 1.13) * detail);
    }
    tau = max(0.0, tau - ownDepth) + resolved;
    shade = max(shade, 0.32 * resolved / (1.0 + resolved));
  }
  let shadow = exp(-select(0.55, 1.0, fxBank(k)) * tau);
  var mineral = vec3f(0);
  if (dust) {
    var slope = 1.27 * (roll - ahead) + 0.26 * (coarse - fine);
    if (current) {
      // A suspended ridge catches the sky even when the sun grazes
      // the road. The undercut is occluded by the roll above it.
      slope = 1.24 * slope + 0.32 * skin.y + 0.19 * (coarse + fine - 0.43);
    }
    mineral = i.air + fxMineral(i, face, world.y, shade, shadow, slope);
    // A cold release outside all lamp and hot-parcel bounds needs
    // neither a second light chord nor the incandescent seam model.
    if (all(i.localLight == vec3f(0))) {
      return fxVolume(mineral, 1.0 - exp(-optical), midpoint, halfPath);
    }
  }
  // The angular moment points toward real lamps and moving fire. Brighten
  // exposed folds facing those sources; leave thick intervening ridges cool.
  let thin = max(0.0, 1.0 - density);
  let facing = select(dot(q, i.directions.zw), dot(skin, i.directions.xyz), soot);
  let inner = smoothstep(-0.5, 0.78, facing + 0.61 * roll + 0.39 * coarse - 0.25);
  let heat = fxHotPath(i, midpoint, halfPath);
  let overlap = heat.x;
  var seam = 0.79 * density + 0.52 * facing + 0.61 * fine + 0.25 * coarse - 0.42 * roll;
  var escape = 1.0;
  if (soot) {
    seam = 0.38 * density + 0.81 * facing + 0.85 * fine - 0.64 * roll - 0.29 * skin.y;
    // Fire below the lip can see into its recess. A lamp on the far
    // side instead traverses the full ridge. Embedded gas need only
    // clear the foreground between the hot chord and the eye.
    let h2 = 1.0 - dot(skin, skin) + facing * facing;
    let ridge = (0.64 * hoodRelief - 0.51 * undercut) * detail;
    let incident = i.directions.w * fxCarbonDepth(h2, facing, ridge);
    escape = 1.0 / (1.0 + 1.36 * incident * (1.0 - overlap) + 1.14 * optical * overlap * heat.y);
  } else if (dust) {
    escape = 1.0 / (1.0 + optical * (1.0 - 0.68 * inner));
  } else if (fxBank(k)) {
    escape = 1.0 - 0.59 * density * (1.0 - inner);
  }
  let pocket = overlap * smoothstep(0.12, 0.88, seam);
  let scattered = i.localLight * (escape * (0.085 + inner * (0.4 + 0.94 * thin * (1.0 - overlap)
      + 0.51 * fine)) + 0.68 * pocket / (1.0 + optical * heat.y + 0.44 * tau));
  if (dust) { return fxVolume(mineral + scattered, 1.0 - exp(-optical), midpoint, halfPath); }
  let incidence = dot(skin, i.reaction.xyz);
  let backlit = max(0.0, i.param.w);
  var fill: vec3f;
  var direct: vec3f;
  if (soot) {
    // Let the diffuse return fall off with the mass overhead instead of
    // switching both sun and sky off at the steep edge of each fold.
    let openSky = 1.0 / (1.0 + 0.84 * skyDepth);
    let slope = 0.84 * (roll - ahead) + 0.55 * (coarse - fine);
    let ridge = smoothstep(-0.47, 0.47, slope + 0.27 * skin.y - 0.40 * undercut);
    let wrap = smoothstep(-0.60, 0.78, incidence + slope);
    fill = i.sky * ((0.18 + openSky * (0.52 + 0.80 * ridge)) * (1.0 - shade));
    let forward = backlit * backlit * openSky * (0.32 + 0.68 * wrap);
    let single = (0.055 + 0.21 * wrap + 0.45 * forward) * (0.58 + 0.84 * ridge);
    let shoulder = sqrt(shadow) - shadow;
    direct = i.sun * (single * shadow + 0.25 * shoulder * openSky);
  } else {
    let relief = (roll - ahead) * (0.35 + 0.65 * smoothstep(0.0, 0.27, min(roll, ahead)))
        + 0.20 * (fine - 0.24) + 0.23 * (coarse - fine);
    let crown = smoothstep(-0.56, 0.75, skin.y + relief * 0.73);
    let wrap = smoothstep(-0.61, 0.75, incidence + relief);
    let towardSun = dot(q, i.directions.xy);
    let rim = smoothstep(0.04, 0.89, towardSun + 0.65 * relief + 0.29 * backlit);
    let silver = (0.69 * thin + 0.31 * crown) * (0.156 + 0.41 * backlit * backlit) * rim;
    if (k == FX_STEAM) {
      // Broad secondary scatter peaks one optical depth inside the head.
      // It needs both incident sun and suspension, and dies in deep shade.
      let fringe = sqrt(shadow);
      let bounce = (fringe - shadow) * 0.46;
      let ridge = smoothstep(-0.23, 0.43, relief + 0.34 * (roll - coarse));
      fill = i.sky * vec3f(0.87, 0.97, 1.09) * (0.61 + 0.56 * crown + 0.26 * ridge) * (1.0 - column.y);
      direct = i.sun * ((0.024 + 0.33 * wrap) * shadow + silver * fringe + bounce)
          * (0.63 + 0.29 * crown + 0.23 * ridge);
    } else {
      fill = i.sky * (0.54 + 0.41 * crown + 0.13 * shadow + 0.19 * roll);
      direct = i.sun * (0.018 + 0.28 * wrap + silver) * (0.16 + 0.84 * shadow);
    }
  }
  // Only young, combustible smoke can burn out. Droplets scatter the
  // flash but still attenuate light from behind.
  if (smoke) {
    // The core consumes the fraction in its own hot column, not the
    // suspended carbon carried between the front and the observer.
    let oxidised = pocket * (1.0 - smoothstep(0.22, 1.24, t));
    optical *= 1.0 - 0.79 * oxidised / (1.0 + optical * heat.y);
    // Feather only cooled smoke across the actual shoulder-to-sight
    // opening. Leave fire, shadows and smoke beyond the subject intact.
    if (g.focus.w > 0.0) {
      let boom = g.focus.xyz - g.eye.xyz;
      let limit = dot(boom, g.fwd.xyz);
      let foreground = 1.0 - smoothstep(limit - 0.3 * g.focus.w, limit + g.focus.w, midpoint);
      let ray = i.viewRay * limit;
      let x = dot(ray, g.right.xyz);
      let shoulder = dot(boom, g.right.xyz);
      let side = x - clamp(x, min(0.0, shoulder), max(0.0, shoulder));
      let height = 0.79 * dot(ray - 0.5 * boom, g.up.xyz);
      let aperture = (side * side + height * height) / (g.focus.w * g.focus.w);
      let opening = 1.0 - smoothstep(0.04, 1.42, aperture);
      optical *= 1.0 - 0.84 * foreground * opening * smoothstep(0.13, 0.64, t);
    }
  }
  return fxVolume(i.air + fill + direct + scattered, 1.0 - exp(-optical), midpoint, halfPath);
}

fn fxTransmission(pixel: vec2f, z: f32) -> f32 {
  let dims = vec2f(textureDimensions(fxMist));
  let at = clamp(pixel * 0.5 - 0.25, vec2f(0.5), dims - 0.5) / dims;
  let alpha = textureSampleLevel(fxMist, tileSampler, at, 0.0).a;
  if (alpha < 0.002) { return 1.0; }
  let path = textureSampleLevel(fxMoment, tileSampler, at, 0.0).rg / alpha;
  let extent = max(0.31, path.y);
  return 1.0 - alpha * smoothstep(-extent, extent, z - path.x);
}

struct FxFleck {
  @builtin(position) clip: vec4f,
  @location(0) q: vec2f,
  @location(1) @interpolate(flat) tint: vec4f,
  @location(2) @interpolate(flat) kind: u32,
  @location(3) @interpolate(flat) seed: f32,
  @location(4) @interpolate(flat) aspect: f32,
  @location(5) @interpolate(flat) shellEye: vec3f,
  @location(6) shellRay: vec3f,
  @location(7) @interpolate(flat) beam: vec3f,
  @location(8) @interpolate(flat) stone: vec4f,
}

// Bound the projection of the far face on the near one. Project down
// the dominant local axis, so even an edge-on chip has a tight quad.
// The actual clip planes below do not depend on the choice of axis.
fn fxBoxFace(eye: vec3f, q: vec2f) -> vec3f {
  let shift = (eye.xy - q) * (2.0 / (abs(eye.z) + 1.0));
  return vec3f(q + q * max(vec2f(0), shift * q), sign(eye.z));
}
fn fxBoxCorner(eye: vec3f, q: vec2f) -> vec3f {
  let a = abs(eye);
  if (a.x > max(a.y, a.z)) { return fxBoxFace(eye.yzx, q).zxy; }
  if (a.y > a.z) { return fxBoxFace(eye.zxy, q).yzx; }
  return fxBoxFace(eye, q);
}
fn fxStoneSpan(seed: f32) -> vec3f {
  return vec3f(1.0, fxStoneLength(seed), 0.23 + 0.26 * fract(seed * 31.13));
}
fn fxStoneExtent(cut: vec2f) -> vec3f {
  return vec3f(0.68 + 0.22 * cut.x, 0.76 + 0.21 * cut.y, 0.91);
}
@vertex fn fleckVertex(@builtin(vertex_index) v: u32, @builtin(instance_index) id: u32) -> FxFleck {
  let s = fxSprites[FX_PUFFS + id];
  var o: FxFleck;
  o.clip = vec4f(0, 0, -1, 1);
  if (s.depth <= 0.0 || s.weight <= 0.001) { return o; }
  let q = fxCorner(v);
  o.q = q;
  let pixel = 2.0 * s.depth * g.fwd.w / g.screen.y;
  if (s.kind == FX_PRESSURE) {
    let hull = fxHull(s, q, 0.38);
    o.clip = hull.clip;
    o.shellEye = hull.eye;
    o.shellRay = hull.ray;
    o.q = fxRotate(hull.basis * q, s.angle);
    o.kind = s.kind;
    o.tint = vec4f(s.color, s.weight);
    o.aspect = 0.5 * s.width;
    o.seed = pixel / o.aspect;
    return o;
  }
  let width = max(s.width, 1.08 * pixel);
  var pos = s.center;
  var coverage = s.weight;
  let spark = s.kind == FX_SPARK;
  let sheet = s.kind == FX_SHEET;
  if (s.kind == FX_FROTH) {
    let plane = fxRotate(q * vec2f(0.63, 0.37), s.angle) * width;
    pos += vec3f(plane.x, 0, plane.y);
    o.shellEye = vec3f(s.u, s.age, max(0.0, log2(512.0 * pixel / width)));
  } else if (spark || s.kind == FX_SPRAY || sheet || s.kind == FX_TREAD) {
    let ray = (s.center - g.eye.xyz) / s.depth;
    let lateral = s.motion - ray * dot(s.motion, g.fwd.xyz);
    let trail = vec2f(dot(lateral, g.right.xyz), dot(lateral, g.up.xyz));
    let span = length(trail);
    let axis = select(vec2f(0, 1), trail / max(span, 0.001), span > 0.001);
    let side = vec2f(-axis.y, axis.x);
    pos -= s.motion * (0.5 - 0.5 * q.y);
    var offset: vec2f;
    if (s.kind == FX_TREAD) {
      offset = 0.5 * width * (axis * q.y + side * q.x);
      o.aspect = 1.0 + span / width;
      o.shellEye = vec3f(s.u, s.age, pixel / width);
      // The dispersed plume grows much faster than an individual drop.
      // In units of half the projected bank, hold the streak scale in
      // metres; add about 5 ms of exposure along the measured trail.
      o.shellRay = vec3f(0.5 * width / vec2f(0.013, 0.018 + 0.072 * span), 0.0);
      coverage *= s.width / width;
    } else if (sheet) {
      // Enclose the projected parabola, including its outside bend.
      // A ruptured packet still has area when seen end-on at the apex.
      let bow = s.localLight - ray * dot(s.localLight, g.fwd.xyz);
      let bend = dot(bow, side.x * g.right.xyz + side.y * g.up.xyz) / width;
      o.q.x = q.x * (1.0 + abs(bend)) + bend;
      offset = 0.5 * width * (side * o.q.x + axis * q.y);
      o.aspect = 1.0 + span / width;
      o.shellEye = vec3f(s.angle, s.age, pixel / width);
      o.shellRay.x = 2.0 * bend;
    } else {
      // Convolve each filament with a pixel, retaining the area of the
      // subpixel bead. Water breaks into much finer droplets than slag.
      let filament = s.width * select(0.082 + 0.085 * s.seed, 0.58, spark);
      let radius = sqrt(filament * filament + 1.08 * pixel * pixel);
      offset = radius * (axis * q.y + side * q.x);
      o.aspect = 1.0 + 0.5 * span / radius;
      coverage *= filament / radius;
      if (spark) {
        o.shellEye = vec3f(cos(s.angle), sin(s.angle), smoothstep(0.067, 0.159, s.width));
      }
    }
    pos += g.right.xyz * offset.x + g.up.xyz * offset.y;
  } else {
    let tangent = vec3f(-sin(s.angle), cos(s.angle), 0);
    let across = cross(s.localLight, tangent);
    if (s.kind == FX_CHIP) {
      let basis = mat3x3f(tangent, across, s.localLight);
      let radii = 0.5 * width * fxStoneSpan(s.seed);
      let eye = ((g.eye.xyz - pos) * basis) / radii;
      if (all(abs(eye) <= vec3f(1))) { return o; }
      // Project the three actual casting slabs. All oblique cuts can
      // only shrink this box; no need to shade a full unit-box fringe.
      let extent = fxStoneExtent(fract(s.seed * vec2f(7.91, 17.43)));
      let corner = extent * fxBoxCorner(eye / extent, q);
      pos += basis * (corner * radii);
      o.shellEye = eye;
      o.shellRay = corner;
      let sun = g.sun.xyz * basis;
      o.q = sun.xy;
      o.aspect = sun.z;
      o.beam = s.motion;
      o.stone = vec4f(tangent.y, across.y, s.localLight.y, 0.5 * width);
    } else {
      let span = width * fxGlassSpan(s.seed);
      let offset = 0.5 * (q.x * span.x * tangent + q.y * span.y * across);
      let eye = normalize(g.eye.xyz - pos);
      let cosine = dot(s.localLight, eye);
      let facing = abs(cosine);
      // Broaden only the foreshortened axis by the glass gauge and a
      // pixel footprint. Pay for that extra area out of coverage.
      let gauge = 0.005 + 0.007 * s.seed;
      let blur = min(0.9, (gauge + 0.86 * pixel) / width);
      let projected = sqrt(facing * facing + (1.0 - facing * facing) * blur * blur);
      let widen = blur * blur / (projected + facing);
      pos += offset - s.localLight * (select(-widen, widen, cosine >= 0.0) * dot(eye, offset));
      coverage *= min(1.0, (facing + 0.36 * blur) / projected);
      let slope = abs(vec2f(dot(tangent, eye), dot(across, eye)));
      let scale = 0.5 * span / pixel / (1.0 + slope * (1.0 / projected - 1.0));
      o.shellEye = vec3f(scale, min(0.13 * scale.x, gauge / pixel));
      o.shellRay = vec3f(dot(tangent, g.sun.xyz), dot(across, g.sun.xyz), 0);
      o.stone = fract(s.seed * vec4f(7.91, 17.43, 53.27, 121.67));
      o.beam = s.motion;
      o.aspect = s.u;
    }
  }
  o.clip = g.vp * vec4f(pos, 1);
  o.kind = s.kind;
  o.seed = s.seed;
  o.tint = vec4f(s.color, coverage);
  return o;
}
// The outer arc is a thin refractive caustic, with a broken return wave
// behind it. Reject the hollow middle before fetching scene or smoke.
fn fxPressure(i: FxFleck) -> vec4f {
  let radius = i.aspect;
  let pixel = i.seed;
  let chord = fxChord(i.shellEye, i.shellRay, radius);
  if (chord.r2 >= 1.0 || chord.r2 < 0.36) { discard; }
  let front = chord.mid - chord.halfDepth;
  let z = select(front, chord.mid + chord.halfDepth, front < g.zenith.w);
  let gap = fxDepth(vec2i(i.clip.xy)) - z;
  if (gap <= 0.0 || z < g.zenith.w) { discard; }
  let r = sqrt(chord.r2);
  let lod = max(0.0, log2(238.0 * pixel));
  let streak = textureSampleLevel(maps, tileSampler, 0.5 + 0.46 * i.q, 7, lod).r;
  let ripple = 0.061 * (streak - 0.16);
  let width = 0.024 + min(0.077, 0.71 * pixel);
  let distance = r - (0.934 + ripple - 0.54 * width);
  let arc = exp2(-distance * distance / (width * width));
  let echo = exp2(-570.0 * (distance + 0.135) * (distance + 0.135));
  let fresnel = 1.0 - sqrt(1.0 - chord.r2);
  let edge = smoothstep(0.60, 0.79, r) * (1.0 - smoothstep(0.95, 1.0, r));
  let weight = i.tint.a * edge * smoothstep(0.0, max(0.075, 0.036 * radius), gap)
      * fxTransmission(i.clip.xy, z);
  let crest = arc * (0.031 / width) * (0.93 + 1.64 * streak);
  let veil = 0.44 * fresnel * fresnel + echo * (0.07 + 0.52 * streak);
  let light = i.tint.rgb * (veil + crest) + vec3f(0.36, 0.55, 0.59) * crest * arc;
  return vec4f(light * weight, 0.0);
}

// A jittered drop per parcel-local cell. Broaden the footprint at
// constant area, resolving to mean coverage below a pixel, not a flash.
fn fxDroplets(uv: vec2f, pixel: f32) -> f32 {
  var h = fract(floor(uv).xyx * vec3f(0.1031, 0.1030, 0.0973));
  h += dot(h, h.yzx + 33.33);
  let jitter = fract((h.xxy + h.yzz) * h.zyx);
  let d = fract(uv) - 0.5 - 0.61 * (jitter.xy - 0.5);
  let r2 = 0.005 + 0.029 * jitter.z * jitter.z;
  let area = r2 + 0.15 * pixel * pixel;
  let drop = exp2(-1.443 * dot(d, d) / area) * (r2 / area);
  return mix(drop, 0.046, smoothstep(0.34, 1.0, pixel));
}

fn fxWaterFleck(i: FxFleck, gap: f32, z: f32) -> vec4f {
  let foam = i.kind == FX_FROTH;
  let t = i.shellEye.y;
  let q = i.q;
  let origin = fract(i.seed * vec2f(13.87, 21.41));
  var opacity: f32;
  var white: f32;
  if (i.kind == FX_TREAD) {
    let uv = vec2f(q.x, q.y * i.aspect);
    let pixel = i.shellEye.z;
    let core = max(0.0, abs(uv.y) + 1.0 - i.aspect);
    let path = q.x * q.x + core * core;
    if (path >= 1.0) { discard; }
    let age = i.shellEye.x;
    let roll = vec2f(uv.x + (0.27 * i.seed - 0.12) * uv.y, uv.y + 0.8 * t);
    let plume = textureSampleLevel(maps, tileSampler, 0.37 * roll + origin, 6,
                                   max(0.0, log2(390.0 * pixel))).r;
    let ripple = textureSampleLevel(maps, tileSampler,
      roll * vec2f(0.103, 0.059) + origin.yx, 12, max(1.7, log2(120.0 * pixel))).rb - 0.5;
    let veil = saturate(0.27 + 0.62 * plume + 2.9 * ripple.y);
    let fringe = 1.0 - smoothstep(0.065, 1.0, path);
    let bank = mix(0.39, 1.0, age);
    let density = mix(0.32, 0.94, veil);
    var drops = 0.046 * density;
    let footprint = 2.0 * pixel * i.shellRay.x;
    if (footprint < 1.0) {
      // Follow the tyre jet as it breaks up. Shear the cell basis and
      // vary its pitch across the fan so beads do not line up in rows.
      let rake = roll + ripple * vec2f(0.41, 0.63) + vec2f(0.0, 0.12 * q.x * q.x);
      let chart = rake * i.shellRay.xy;
      let rain = chart + vec2f(0.29 * chart.y, -0.39 * chart.x) + 37.0 * origin;
      drops = fxDroplets(rain, footprint) * density;
    }
    opacity = fringe * (0.061 + (0.62 + 0.14 * bank) * veil * veil + 1.54 * drops);
    white = 0.69 + 0.30 * saturate(3.6 * drops);
  } else if (foam) {
    let lod = i.shellEye.z;
    let uv = q * vec2f(0.52, 0.49) + origin - vec2f(0.037, 0.26) * t;
    let fold = textureSampleLevel(maps, tileSampler, uv, 6, lod).r;
    let filaments = q * vec2f(1.15, 0.95) + origin.yx + vec2f(0.19 * fold, -0.49 * t);
    let flecks = textureSampleLevel(maps, tileSampler, filaments, 7, lod + 0.86).r;
    let bubbles = 0.64 * flecks + 0.48 * fold;
    let field = 0.78 - dot(q, q) + 0.32 * (fold - flecks);
    opacity = smoothstep(-0.05, 0.47, field) * (0.09 + 0.49 * smoothstep(0.07, 0.59, bubbles));
    white = smoothstep(0.01, 0.53, bubbles);
  } else {
    let tear = i.shellEye.x;
    let pixel = i.shellEye.z;
    let x = q.x - i.shellRay.x * (1.0 - q.y * q.y);
    if (abs(x) >= 1.0) { discard; }

    // Work in half-widths from the lip, not stretched quad UVs. Keep
    // scallops round on long throws and shear the two scales apart.
    let p = vec2f(x, (q.y - 0.57) * i.aspect);
    let lod = max(0.0, log2(512.0 * pixel));
    let uv = origin + 0.43 * p + vec2f(0.14 * p.y, -0.18 * t);
    let fold = textureSampleLevel(maps, tileSampler, uv, 6, lod).r;
    let fine = origin.yx + 0.93 * p + vec2f(0.17 * fold - 0.31 * p.y, 0.28 * t);
    let flecks = textureSampleLevel(maps, tileSampler, fine, 7, lod + 1.0).r;
    let bubbles = 0.57 * fold + 0.64 * flecks;
    let flank = abs(x + 0.32 * (fold - flecks)) - 0.12 * q.y;
    let edge = (1.0 - smoothstep(0.43, 0.87, flank)) * (1.0 - smoothstep(0.8, 1.0, abs(x)));
    let lip = p.y + 0.31 * x * x - 0.56 * (bubbles - 0.21);
    let rim = 1.0 - smoothstep(0.02, 0.28, abs(lip));
    let film = smoothstep(-0.09, 0.27, bubbles + 0.10 * q.y - 0.51 * tear);
    let lace = smoothstep(0.17, 0.61, bubbles + 0.36 * rim);
    let veil = smoothstep(-1.0, -0.46, q.y) * (1.0 - smoothstep(-0.06, 0.18, lip));
    let curtain = edge * veil * film * (1.0 - smoothstep(0.54, 0.97, tear));
    let drops = fxDroplets(5.5 * p + 37.0 * origin, 11.0 * pixel);
    let fringe = 1.0 - smoothstep(0.44, 1.0, x * x + q.y * q.y);
    let spume = drops * fringe * (0.22 + 0.67 * tear + 0.43 * bubbles);
    opacity = curtain * (0.14 + 0.33 * lace + 0.11 * rim) + spume;
    white = mix(0.94, 0.19 + 0.81 * lace, curtain);
  }
  if (opacity < 0.002) { discard; }
  let scattering = mix(vec3f(0.29, 0.51, 0.62), vec3f(1.15, 1.18, 1.17), white);
  let contact = smoothstep(0.0, select(0.43, 0.12, foam || i.kind == FX_TREAD), gap);
  let alpha = min(0.84, i.tint.a * opacity * contact * fxTransmission(i.clip.xy, z));
  return vec4f(i.tint.rgb * scattering * alpha, alpha);
}

// Clip the rotating shard against its casting planes, the principal split
// and two oblique spalls. A corner broken off the near cap can expose a
// sliver of the opposite flank. All six planes participate in depth.
fn fxStone(i: FxFleck) -> vec4f {
  let cut = fract(i.seed * vec3f(7.91, 17.43, 53.27));
  let split = vec3f(0.84, select(-1.0, 1.0, cut.x > 0.5) * (0.49 + 0.44 * cut.y), 0.32);
  let extent = vec4f(fxStoneExtent(cut.xy), 0.71 + 0.23 * cut.z);
  let origin = i.shellRay;
  let ray = origin - i.shellEye;
  let d = vec4f(ray, dot(ray, split));
  let inv = 1.0 / max(abs(d), vec4f(0.00001));
  let normal = select(vec4f(1), vec4f(-1), d >= vec4f(0));
  let centre = vec4f(origin, dot(origin, split) + 0.27 * (cut.y - 0.5)) * normal;
  let lo = (centre - extent) * inv;
  let hi = (centre + extent) * inv;
  let entry = max(max(lo.x, lo.y), max(lo.z, lo.w));
  let exit = min(min(hi.x, hi.y), min(hi.z, hi.w));
  if (entry >= exit) { discard; }
  let flank = vec3f(0.83, -0.61 * split.y, -0.54);
  let toe = vec3f(-0.23, 0.69, 0.44 + 0.39 * cut.z);
  let edge = vec2f(dot(flank, ray), dot(toe, ray));
  let face = select(vec2f(1), vec2f(-1), edge >= vec2f(0));
  let mid = vec2f(dot(flank, origin), dot(toe, origin)) * face;
  let size = vec2f(0.72, 0.88) + 0.32 * cut.zy;
  let scale = 1.0 / max(abs(edge), vec2f(1e-5));
  let back = (mid + size) * scale;
  let near = (mid - size) * scale;
  let start = max(entry, max(near.x, near.y));
  if (start >= min(exit, min(back.x, back.y))) { discard; }
  let z = (1.0 + start) / i.clip.w;
  if (fxDepth(vec2i(i.clip.xy)) <= z) { discard; }

  let span = fxStoneSpan(i.seed);
  var n = select(vec3f(0), normal.xyz, lo.xyz == vec3f(start));
  if (start == lo.w) { n = split * normal.w; }
  if (start == near.x) { n = flank * face.x; }
  if (start == near.y) { n = toe * face.y; }
  n = normalize(n / span);
  let sun = vec3f(i.q, i.aspect);
  let pixel = 2.0 * z * g.fwd.w / g.screen.y;
  let radius = i.stone.w;
  var tone = vec3f(1);
  if (radius > 2.0 * pixel && g.tide.w >= 0.0) {
    let local = (origin + ray * start) * span * radius;
    // Choose a metric chart by the actual struck plane. The grain, paste
    // and lighting rotate with the stone even as another side comes round.
    let u = normalize(cross(select(vec3f(0,0,1), vec3f(0,1,0), abs(n.z) > 0.74), n));
    let v = cross(n, u);
    let st = vec2f(dot(local, u), dot(local, v)) + 8.5 * cut.xy;
    let width = pixel * inverseSqrt(max(0.08, abs(dot(n, normalize(ray * span)))));
    let level = log2(204.8 * width);
    let core = textureSampleLevel(maps, tileSampler, st / 2.5, 3, level).rgb;
    let grit = textureSampleLevel(maps, tileSampler, st / 2.5, 12, level).rgb - 0.502;
    let contrast = core - vec3f(0.611, 0.558, 0.511);
    let detail = smoothstep(2.0, 7.0, radius / pixel);
    let cavity = smoothstep(0.055, 0.29, -contrast.g - grit.z);
    let splitFace = 1.0 - smoothstep(0.75, 0.99, abs(n.z));
    let fresh = smoothstep(0.02, 0.25, contrast.g + 0.5 * grit.z);
    let matrix = 1.0 + (0.43 + 0.44 * splitFace) * (2.46 * contrast + 1.76 * grit.z);
    let paste = vec3f(0.14, 0.18, 0.23) * fresh * splitFace;
    let moisture = g.climate.z * (0.11 + 0.23 * cavity);
    tone = mix(tone, max(vec3f(0.19), matrix + paste - 0.18 * cavity - moisture), detail);
    n = normalize(n + (u * grit.x + v * grit.y) * ((0.88 + 1.55 * splitFace) * detail));
  }
  let sky = 1.0 + 0.32 * dot(i.stone.xyz, n);
  let light = i.tint.rgb * sky + i.beam * max(0.0, dot(n, sun));
  let alpha = min(1.0, i.tint.a * fxTransmission(i.clip.xy, z));
  return vec4f(light * tone * alpha, alpha);
}

@fragment fn fleckFragment(i: FxFleck) -> @location(0) vec4f {
  if (i.kind == FX_PRESSURE) { return fxPressure(i); }
  if (i.kind == FX_CHIP) { return fxStone(i); }
  let q = i.q;
  var color = i.tint.rgb;
  var coverage = i.tint.a;
  if (i.kind == FX_GLASS) {
    // Independent crack runs and a clipped corner, in the rotating
    // plane. Measure their distance in pixels, not a fixed UV stripe.
    let slope = (i.stone - 0.5) * vec4f(1.42, 1.0, 1.36, 1.1);
    let cut = vec4f(0.90, 0.88, 0.91, 0.90) - abs(slope) * vec4f(0.31, 0.31, 0.34, 0.34)
        - vec4f(q.x, -q.x, q.y, -q.y) - slope * q.yyxx;
    let corner = select(-q, q, i.stone.zw > vec2f(0.5));
    let split = 0.85 + 0.56 * i.stone.y - dot(corner, vec2f(0.88, 0.94));
    let scale = i.shellEye.xy;
    let depth = min(min(cut.x, cut.y) * scale.x, min(cut.z, cut.w) * scale.y);
    let edge = min(depth, split * min(scale.x, scale.y));
    if (edge <= -0.5) { discard; }
    let bevel = saturate(0.85 + i.shellEye.z - edge);
    let glint = saturate(0.29 + dot(q, i.shellRay.xy));
    color += bevel * (i.beam * glint - 0.68 * color);
    coverage *= saturate(0.5 + edge) * mix(i.aspect, 0.94, bevel);
  }
  let z = 1.0 / i.clip.w;
  let gap = fxDepth(vec2i(i.clip.xy)) - z;
  if (gap <= 0.0) { discard; }
  if (i.kind == FX_SHEET || i.kind == FX_FROTH || i.kind == FX_TREAD) {
    return fxWaterFleck(i, gap, z);
  }
  var weight = coverage * fxTransmission(i.clip.xy, z);
  if (i.kind == FX_SPARK) {
    let along = 0.5 + 0.5 * q.y;
    let tip = (1.0 - q.y) * i.aspect - 1.0;
    let foreshortening = smoothstep(1.0, 3.8, i.aspect);
    // Keep the molten bead round. Only resolved streaks have room for a
    // broken, cooling tail; vary the pinch independently of launch speed.
    let neck = abs(along - 0.24 - 0.46 * fract(13.81 * i.seed));
    let split = smoothstep(4.0, 12.0, i.aspect) * smoothstep(0.24, 0.78, i.seed)
        * (1.0 - smoothstep(0.013, 0.125, neck));
    let taper = along * along * smoothstep(-1.0, 0.0, tip) * (1.0 - split);
    let core = exp2(-(24.0 - 18.0 * along + 14.0 * split) * q.x * q.x);
    let bead = vec2f(q.x, tip);
    let facet = dot(bead, i.shellEye.xy);
    let flare = exp2(-3.4 * dot(bead, bead) - 5.4 * facet * facet * i.shellEye.z);
    let edge = smoothstep(-0.1, 0.21, facet + 0.12 * tip) * i.shellEye.z;
    let heat = mix(vec3f(1.0, 0.14, 0.018), vec3f(1), smoothstep(0.38, 0.97, along));
    weight *= smoothstep(0.0, 0.19, gap) * (0.58 + 0.59 * fract(31.81 * i.seed));
    weight *= 0.34 + 0.66 * foreshortening;
    let molten = mix(vec3f(0.46, 0.38, 0.29), vec3f(1.32, 1.18, 0.88), edge);
    return vec4f(i.tint.rgb * weight * (heat * (core * taper) + molten * flare), 0.0);
  }
  if (i.kind == FX_SPRAY) {
    let head = (1.0 - q.y) * i.aspect - 1.0;
    let drop = exp2(-4.7 * (q.x * q.x + head * head));
    let spume = exp2(-7.3 * q.x * q.x - 3.1 * q.y * q.y);
    let streak = smoothstep(1.1, 4.0, i.aspect);
    weight *= ((0.68 - 0.49 * streak) * drop + 0.17 * spume) * smoothstep(0.0, 0.18, gap);
  }
  let alpha = min(1.0, weight);
  return vec4f(color * alpha, alpha);
}

@vertex fn resolveVertex(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  return vec4f(fxCorner(v), 0, 1);
}
fn fxUpsample(pixel: vec2f, z: f32) -> vec4f {
  // Half-res depth taps are at odd full-res pixel indices. Reconstruct
  // against the same samples to preserve thin silhouette occluders.
  let dims = vec2i(textureDimensions(fxMist));
  let coords = (pixel.xy - vec2f(1.5)) * 0.5;
  let sampleUV = clamp(coords, vec2f(0), vec2f(dims - vec2i(1)));
  let linear = textureSampleLevel(fxMist, tileSampler, (sampleUV + vec2f(0.5)) / vec2f(dims), 0.0);
  if (linear.a < 0.001) { return vec4f(0); }
  let at = vec2i(floor(coords));
  let frac = fract(coords);
  // At the original odd pixel the ray and depth already match exactly.
  if (all(frac == vec2f(0))) { return linear; }
  let path = textureSampleLevel(fxMoment, tileSampler, (sampleUV + 0.5) / vec2f(dims), 0.0).rg / linear.a;
  let span = max(0.18, path.y);
  let back = path.x + span;
  // Only depth differences *inside* the mist affect its visible path.
  // Keep hard silhouettes for foreground cover, not objects far behind it.
  let threshold = max(0.36 * span, 3.0 * g.fwd.w * min(z, back) / g.screen.y);
  var total = vec4f(0);
  var weight = 0.0;
  for (var n = 0u; n < 4u; n++) {
    let delta = vec2i(i32(n & 1u), i32(n >> 1u));
    let tap = clamp(at + delta, vec2i(0), dims - vec2i(1));
    let dz = abs(min(fxDepth(tap * 2 + vec2i(1)), back) - min(z, back));
    let w = mix(vec2f(1) - frac, frac, vec2f(delta));
    let k = w.x * w.y * (1.0 - smoothstep(threshold, threshold * 3.0, dz));
    total += textureLoad(fxMist, tap, 0) * k;
    weight += k;
  }
  if (weight >= 0.5) { return total / weight; }
  // At subpixel railings and flying fragments, a rejected wall tap can
  // still contain smoke in front of the receiver. Clip the reconstructed
  // chord instead of punching a binary hole through the plume.
  let partial = linear * smoothstep(-span, span, z - path.x);
  return 2.0 * total + partial * (1.0 - 2.0 * weight);
}

@fragment fn resolveFragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let z = fxDepth(vec2i(pixel.xy));
  var mist = fxUpsample(pixel.xy, z);
  if (mist.a >= 0.995 || z >= g.horizon.w || g.sun.w <= 0.0) { return mist; }

  // Remove only the receiver's measured sun and fill shares, behind
  // intervening mist. Leave lamp, emission and atmospheric energy alone.
  let ndc = (pixel.xy / g.screen.xy * 2.0 - 1.0) * vec2f(g.right.w, -1.0) * g.fwd.w;
  let p = g.eye.xyz + z * (g.fwd.xyz + ndc.x * g.right.xyz + ndc.y * g.up.xyz);
  let column = fxSunPath(p, false);
  if (column.x > 0.002) {
    let direct = textureLoad(fxPigment, vec2i(pixel.xy), 0).a;
    var loss = direct * (1.0 - exp(-column.x));
    if (column.y > 0.001) {
      let fill = textureLoad(fxRaw, vec2i(pixel.xy), 0).a;
      loss += min(fill, 1.0 - direct) * column.y;
    }
    mist.a += (1.0 - mist.a) * loss;
  }
  return mist;
}
` +
  beamShader
