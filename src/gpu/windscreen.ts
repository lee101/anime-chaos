import { cabMirrors, gloveBand } from '../sim/cabin'
import { atmosphere } from './atmosphere'

const { centre: cuff, turn: band, size: bandSize, snap } = gloveBand

// Joined to grade, after the HDR resolve and before exposure. Coordinates on
// the laminate are metres from the centre of the sill, not screen UVs.
export const windscreen = /* wgsl */ `
${atmosphere}

fn cabTurn(q: vec4f, p: vec3f) -> vec3f {
  return p + 2.0 * cross(q.xyz, cross(q.xyz, p) + q.w * p);
}
const paneHeight = 0.86883485; // length of (0.593, 0.635) in local YZ
const paneUp = vec2f(0.593, 0.635) / paneHeight;
fn paneBasis(p: vec3f) -> vec3f {
  return vec3f(p.x, dot(p.yz, paneUp), dot(p.yz, vec2f(paneUp.y, -paneUp.x)));
}

fn paneSpace(world: vec3f) -> vec3f {
  let q = g.cabRotation;
  return paneBasis(world + 2.0 * cross(q.xyz, cross(q.xyz, world) - q.w * world));
}

// Once per full-screen vertex. A flash lights the carrier, scuffs and drops
// even when its actual source is just outside the lens.
fn paneLight() -> vec3f {
  let p = g.eye.xyz - g.cabEye.xyz + cabTurn(g.cabRotation, vec3f(0, 0.407, -0.808));
  var light = mix(g.zenith.rgb, g.horizon.rgb, 0.66);
  let lit = paneSpace(g.sun.xyz).z;
  if (lit > 0.0 && g.sun.w > 0.0) {
    let q = (g.sunVP[0] * vec4f(p + 0.1 * g.sun.xyz, 1.0)).xyz;
    let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
    let visible = textureSampleCompareLevel(shadowMap, shadowCmp, uv, 0, q.z);
    light += g.sunlight.rgb * (0.28 * g.sun.w * lit * visible * bwSunTransmission(p));
  }
  for (var j = 0u; j < u32(g.wind.w); j++) {
    let lamp = lightList[j];
    let d = lamp.pos - p;
    let x = dot(d, d) / (lamp.radius * lamp.radius);
    if (x < 1.0) {
      light += practicalColor(lamp.color) * (lamp.power * (1.0 - x) / (1.0 + 11.0 * x));
    }
  }
  return min(light, vec3f(3.0));
}

fn paneSeed(cell: vec2f) -> vec4f {
  let i = bitcast<vec2u>(vec2i(floor(cell)));
  let h = i.x * 0x9e3779b9u + i.y * 0x85ebca6bu + u32(abs(g.cabEye.w)) * 0x243f6a89u;
  var b = vec4u(h) ^ vec4u(0x3c6ef372u, 0xa54ff53au, 0x1f83d9abu, 0x5be0cd19u);
  b = (b ^ (b >> vec4u(16u))) * 0x7feb352du;
  b = (b ^ (b >> vec4u(15u))) * 0x846ca68bu;
  return vec4f(b >> vec4u(8u)) * (1.0 / 16777216.0);
}

// Integrate a strip narrower than the projected pixel or shutter travel.
fn paneStrip(distance: f32, radius: f32, halfPixel: f32) -> f32 {
  let span = max(radius, halfPixel);
  let edge = min(radius, halfPixel);
  return (radius / span) * (1.0 - smoothstep(span - edge, span + edge, abs(distance)));
}

struct Sweep {
  rubber: f32,
  lip: f32,
  swept: f32,
  age: f32,
  score: f32,
  ridge: vec2f,
  bank: f32,
  bankAge: f32,
}

fn wiper(p: vec2f, pivot: vec2f, reach: vec2f, park: f32, arc: f32, px: f32) -> Sweep {
  var s: Sweep;
  s.age = 1.0;
  let q = p - pivot;
  let r = length(q);
  if (r > reach.y + 0.018) { return s; }
  let travel = 0.5 - 0.5 * cos(6.283185307 * g.cabDrive.z);
  let theta = park + arc * travel;
  let axis = vec2f(cos(theta), sin(theta));
  let side = vec2f(-axis.y, axis.x);
  let a = dot(q, axis);
  let b = dot(q, side);
  if (a > -0.018 && abs(b) < 0.068) {
    // Cranked spring arm, centre clip and tapered rubber. The pivot stays
    // fixed. Only the moving end spans several pixels during an exposure.
    let mid = 0.5 * (reach.x + reach.y);
    let shutter = px + r * arc * 0.010 * sqrt(travel * (1.0 - travel));
    let clip = 1.0 - smoothstep(0.027, 0.033, abs(a - mid));
    let width = 0.0095 - 0.011 * abs(a - mid) + 0.007 * clip;
    let tip = max(reach.x - a, a - reach.y);
    let blade = paneStrip(b, width, shutter) * (1.0 - smoothstep(-px, px, tip));
    let crank = b + 0.041 * saturate(min(a / 0.16, (mid - a) / 0.075));
    let arm = paneStrip(crank, 0.011 - 0.011 * a, shutter) * (1.0 - smoothstep(mid - px, mid + px, a));
    s.rubber = max(max(blade, arm), 1.0 - smoothstep(0.016, 0.02, r));
    let pin = paneStrip(a - mid, 0.0034, px) * paneStrip(b, 0.0034, shutter);
    s.lip = max(blade * paneStrip(b - width + 0.002, 0.0013, shutter),
                arm * paneStrip(crank + 0.005, 0.001, shutter)) + 2.5 * pin;
    if (g.climate.z > 0.08 && tip < 0.0) {
      // The collected section grows with swept area per unit blade length.
      // At reversal leave it on the stop and start the other face empty.
      let outwards = g.cabDrive.z < 0.5;
      let leading = select(-1.0, 1.0, outwards);
      let distance = a * arc * select(1.0 - travel, travel, outwards);
      let wave = 0.0035 + 0.0016 * sin(136.0 * a + sin(391.0 * a));
      let roll = wave * sqrt(distance);
      let lip = leading * b - (width - 0.007 * clip) - roll;
      let caught = paneStrip(lip, roll + 0.0005, shutter) * smoothstep(0.0, 0.006, -tip);
      s.ridge = side * leading * (caught * clamp(lip / max(roll, shutter), -1.0, 1.0));
      s.bank = caught;
    }
  }
  if (r < reach.x - 0.004) { return s; }
  let angle = atan2(max(0.00001, q.y), q.x) - park;
  let margin = min(min(r - reach.x, reach.y - r), r * min(angle, arc - angle));
  s.swept = smoothstep(-0.003, 0.003, margin);
  if (g.climate.z > 0.08 && margin > -0.018) {
    // Invert the linkage once for the swept sector AND the bank outside
    // it. Clamping the bearing gives the release time at either stop.
    let crossing = acos(1.0 - 2.0 * saturate(angle / arc)) * 0.15915494;
    let age = min(fract(g.cabDrive.z - crossing), fract(g.cabDrive.z + crossing));
    s.age = mix(1.0, age, s.swept);
    let runoff = r - reach.y - 0.001;
    let stop = -r * min(angle, arc - angle) - 0.007;
    let edge = max(runoff, stop);
    if (edge > -0.004) {
      // The tip feeds a narrow curved gutter. At the stops it is the
      // leading lip, not the blade centre, that drops the collected roll.
      // As the bridge thins it pinches into lobes pinned along the seam.
      let end = stop > runoff;
      let upper = angle > 0.5 * arc;
      let bead = select(angle * reach.y, r, end) * 39.0;
      let seed = paneSeed(vec2f(bead, 32.0 * pivot.x + select(0.0, 1.0, end)));
      let u = (fract(bead) - 0.34 - 0.32 * seed.x) * 3.0;
      let bulb = saturate(1.0 - u * u) * seed.y;
      let retained = saturate(1.0 - age * (0.88 + seed.w));
      let bridge = 0.0001 + 0.0015 * saturate(1.0 - 1.65 * age);
      let radius = bridge + bulb * (0.0014 + 0.0026 * retained);
      let d = edge - 0.62 * radius;
      let pool = paneStrip(d, radius, px) * smoothstep(0.0, 0.012, r - reach.x);
      if (pool > s.bank) {
        let radial = q / r;
        let tangent = vec2f(-radial.y, radial.x) * select(-1.0, 1.0, upper);
        s.ridge = select(radial, tangent, end) * (pool * d / max(radius, px));
        s.bank = pool;
        s.bankAge = age;
      }
    }
  }
  if (s.swept > 0.0) {
    let band = r * 53.0;
    let grit = paneSeed(vec2f(band, pivot.x * 19.0));
    let nick = (fract(band) - 0.18 - 0.64 * grit.x) / 53.0;
    s.score = s.swept * grit.y * paneStrip(nick, 0.00019, px);
  }
  return s;
}

// Resolved cap slope, coverage and sky-facing meniscus.
fn paneCap(d: vec2f, radius: f32, px: f32) -> vec4f {
  let r = length(d);
  let cover = saturate((radius - r + px) / (2.0 * px)) * saturate(radius / px);
  let cap = d / max(radius, px);
  let rim = cover * saturate(dot(cap, cap));
  return vec4f(cap * cover, cover, rim * saturate(0.24 - cap.y - 0.38 * cap.x));
}

// A flooded cowl can throw spray even with the blades parked. The mirrors
// and bonnet also use these small caps, never the moving blade field.
fn paneDrop(p: vec2f, px: f32, run: bool) -> vec4f {
  let pitch = select(vec2f(0.015, 0.017), vec2f(0.036, 0.113), run);
  let grid = p / pitch;
  let seed = paneSeed(grid);
  let rate = 0.84 + 0.57 * seed.y;
  let phase = fract(g.cabDrive.y * rate + seed.w);
  let fresh = smoothstep(0.0, 0.055, phase) * (1.0 - smoothstep(0.86, 1.0, phase));
  var d = (fract(grid) - (0.22 + 0.56 * seed.xy)) * pitch;
  var radius = 0.0011 + 0.0026 * seed.z * seed.z;
  if (run) {
    let fall = phase * phase;
    d.y = (fract(grid.y) - 0.78 + 0.64 * fall - 0.12 * (seed.y - 0.5)) * pitch.y;
    d.x += 0.0014 * sin(92.0 * p.y + seed.x * 13.0);
    radius = 0.0029 + 0.0042 * seed.z * (0.46 + fall);
    if (d.y > 0.0) {
      let film = 1.0 - smoothstep(0.003, 0.049 * fall + 0.004, d.y);
      radius *= mix(1.0, 0.33, smoothstep(0.0, 0.012, d.y));
      d.y *= 1.0 - 0.96 * film;
    }
    d.y *= 0.77;
  }
  return paneCap(d, radius * fresh, px);
}

// Stagger catchments on the laminate. An impact has a new contact point
// each lifetime, but the path behind a draining head stays on the glass.
// Age and birth are in drive cycles, so seeking needs no history texture.
fn stormDrop(p: vec2f, age: f32, px: f32, run: bool, pinned: f32) -> vec4f {
  let pitch = select(vec2f(0.015, 0.017), vec2f(0.046, 0.156), run);
  var grid = p / pitch;
  grid.y += fract(floor(grid.x) * 0.618034);
  let seed = paneSeed(grid);
  let rate = 0.91 + 0.64 * seed.y;
  let clock = g.cabDrive.y * rate + seed.w;
  let phase = fract(clock);
  let elapsed = 0.94 * phase / rate;
  if (age < 1.0 && elapsed >= age) { return vec4f(0); }
  let refill = select(saturate(60.0 * (age - elapsed)), 1.0, age == 1.0);
  let fresh = saturate(min(phase * 18.0, (1.0 - phase) * 7.0)) * refill;
  let site = fract(seed.xy + floor(clock) * seed.zw);
  var d = (fract(grid) - (0.23 + 0.54 * site)) * pitch;
  var radius = 0.00065 + 0.00285 * seed.z * seed.z;
  if (run) {
    // A drop hangs first, then entrains water as it goes. Measure the
    // neck back to the actual point of impact, not to a sliding ellipse.
    let fall = max(0.0, phase - 0.096);
    let travel = (0.081 + 0.066 * seed.z) * fall * fall;
    let behind = (fract(grid.y) - 0.82 - 0.1 * site.y) * pitch.y + travel;
    radius = 0.0024 + 0.0026 * seed.z + 0.021 * travel;
    if (behind < -1.5 * (radius + px) || behind > travel + radius + px ||
        abs(d.x) > radius + 0.003 + px) { return vec4f(0); }
    let bend = p.y * (59.0 + 38.0 * site.x) + 13.0 * seed.x;
    let pinch = sin(257.0 * p.y + 2.0 * bend);
    d.x += 0.0021 * sin(bend) + 0.00044 * pinch;
    let neck = smoothstep(0.0, 1.95 * radius, behind);
    // Where the thread touches a pinned drop the two sections join.
    let width = (0.41 + 0.12 * pinch + 0.37 * pinned) * (1.0 - saturate(behind * 7.5));
    // Round the advancing face and the pinned end independently. Between
    // them the section is cylindrical: only the cross-slope bends the ray.
    d.y = 0.78 * behind * (1.0 - neck) + max(0.0, behind - travel) * neck;
    radius *= mix(1.0, width, neck);
  } else {
    d.y *= 1.0 - 0.27 * phase * seed.z;
  }
  if (abs(d.x) >= radius + px) { return vec4f(0); }
  let cap = paneCap(d, radius * fresh, px);
  // Shallow filaments and small pins transmit more of the road than
  // loaded heads. Vary optical power rather than stamping a dark disc.
  return cap * (0.39 + 0.61 * saturate(radius * 240.0));
}

// Mesh traffic, trees and the distant shore don't write the structural
// bitfield. The sun maps do see their exposed skins. In light space the
// signed depth residual locates an actual surface along the solar ray,
// not a solid stretching from a roof all the way down to the pavement.
// Return a filtered silhouette only; these maps have no lamp or paint IDs.
fn mirrorShell(start: vec3f, ray: vec3f, limit: f32) -> vec2f {
  var best = vec2f(0);
  if (limit < 1.5) { return best; }
  let m = g.sunVP[0];
  let n = g.sunVP[1];
  let nearBase = (m * vec4f(start, 1)).xyz;
  let nearStep = (m * vec4f(ray, 0)).xyz;
  let midBase = (n * vec4f(start, 1)).xyz;
  let midStep = (n * vec4f(ray, 0)).xyz;
  let nearScale = 1.0 / length(vec3f(m[0].z, m[1].z, m[2].z));
  let midScale = 1.0 / length(vec3f(n[0].z, n[1].z, n[2].z));
  for (var t = 1.5; t < limit; t = 1.132 * t + 0.48) {
    let far = t > 36.0;
    let q = select(nearBase + nearStep * t, midBase + midStep * t, far);
    let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
    let depth = textureLoad(shadowMap, vec2i(uv * g.terrain.w), select(0, 1, far), 0);
    let delta = (q.z - depth) * select(nearScale, midScale, far);
    let width = 0.32 + 0.023 * t;
    let along = t + delta * dot(g.sun.xyz, ray);
    let confidence = (1.0 - smoothstep(width * 0.21, width, abs(delta))) *
                     saturate((limit - along) / width);
    if (confidence <= best.x || depth >= 1.0) { continue; }
    let source = start + ray * t + delta * g.sun.xyz;
    // A bridge or terrace is above the terrain too. Its top has already
    // been intersected as a deck, and mustn't turn into a dark silhouette.
    let foot = (source - vec3f(0,0.12,0) - bwCoverOrigin()) / bwCell;
    if (all(foot >= vec3f(0,0,2)) && all(foot < vec3f(256,256,255))) {
      let c = vec3u(foot);
      let word = bwCover[c.x + c.z * 256u + (c.y >> 5u) * 65536u];
      if ((word & (1u << (c.y & 31u))) != 0u) { continue; }
    }
    let height = source.y - receiverBed(source);
    let cover = confidence * smoothstep(0.09, 0.31, height);
    if (cover > best.x) {
      best = vec2f(cover, along);
      if (cover > 0.98) { break; }
    }
  }
  return best;
}

// Pick the matching face of the six-lobe atlas. A wall sees the opposite
// frontage, not an average of the pavement and the zenith.
fn mirrorLobe(p: vec3f, normal: vec3f) -> vec3f {
  let cell = (p + 1.3 * normal - bwProbeOrigin()) / bwProbePitch + vec3f(0,0.25,0);
  let uvw = clamp(cell, vec3f(0.5), bwProbeSize - 0.5) / bwProbeSize;
  let face = select(vec3f(0,2,4), vec3f(1,3,5), normal < vec3f(0));
  let slab = dot(abs(normal), face);
  return textureSampleLevel(bwProbes, tileSampler, vec3f(uvw.x, (uvw.y + slab) / 6.0, uvw.z), 0.0).rgb;
}

// At night the first row of each cover page holds the measured lower
// street spill. Interpolate irradiance, not the packed 10-bit channels.
fn mirrorSpill(p: vec3f) -> vec3f {
  let grid = p.xz / 3.75 - floor(g.focus.xz / 3.75) + 21.5;
  if (any(grid < vec2f(0)) || any(grid >= vec2f(43))) { return vec3f(0); }
  let weights = bwWeights(grid);
  let base = vec2u(grid);
  var sum = vec3f(0);
  for (var i = 0u; i < 4u; i++) {
    let j = base.x + (i & 1u) + 44u * (base.y + (i >> 1u));
    let word = bwCover[(j & 255u) + (j >> 8u) * 65536u];
    sum += vec3f(vec3u(word, word >> 10u, word >> 20u) & vec3u(1023u)) * weights[i];
  }
  let reach = max(abs(grid.x - 21.5), abs(grid.y - 21.5));
  return sum * ((1.0 - smoothstep(17.0, 20.0, reach)) / 512.0);
}

// Most of the rear hemisphere is outside sceneInput. Walk the *faces* of
// the live structural cells: a slab has a lit top and a shaded underside,
// and a post narrower than one stride can no longer blink in and out.
fn mirrorCity(start: vec3f, ray: vec3f, cone: f32) -> vec3f {
  let base = (start - bwCoverOrigin()) / bwCell;
  let stride = sign(ray);
  let span = bwCell / max(abs(ray), vec3f(0.00001));
  var cell = floor(base);
  var next = span * (0.5 + stride * (cell + 0.5 - base));
  var normal = -ray;
  var travel = 0.0;
  var wall = false;
  var floorHit = false;
  var prior = 0.0;
  var clearance = start.y - receiverBed(start);
  for (var i = 0; i < 56; i++) {
    // The ends of each cover page are reserved for the lighting solver.
    if (any(cell < vec3f(0,0,2)) || any(cell >= vec3f(256,256,255))) { break; }
    let c = vec3u(cell);
    let word = bwCover[c.x + c.z * 256u + (c.y >> 5u) * 65536u];
    wall = (word & (1u << (c.y & 31u))) != 0u;
    if (wall || (i & 7) == 7) {
      let hit = start + ray * travel;
      let gap = hit.y - receiverBed(hit);
      if (gap < 0.0) {
        travel = mix(prior, travel, saturate(clearance / max(0.0001, clearance - gap)));
        normal = vec3f(0,1,0);
        floorHit = true;
        wall = false;
        break;
      }
      if (wall) { break; }
      prior = travel;
      clearance = gap;
    }
    travel = min(next.x, min(next.y, next.z));
    let face = next == vec3f(travel);
    normal = -select(vec3f(0), stride, face);
    next += select(vec3f(0), span, face);
    cell -= normal;
  }
  // Complete the last terrain interval even if a shallow ray left the
  // cover map. A hard switch to a diffuse probe here makes a horizontal
  // band which slides back and forth across the road as the car turns.
  if (!wall && !floorHit && ray.y < -0.006) {
    let end = min(150.0, max(travel, prior + clearance / -ray.y));
    let p = start + ray * end;
    let gap = p.y - receiverBed(p);
    if (gap <= 0.01 && end > prior) {
      travel = mix(prior, end, saturate(clearance / max(0.0001, clearance - gap)));
      floorHit = true;
      normal = vec3f(0,1,0);
    }
  }
  let point = start + travel * ray;
  let open = !wall && !floorHit;
  let shell = mirrorShell(start, ray, select(travel, 155.0, open));
  var color: vec3f;
  let mist = 0.31 * g.zenith.rgb + 0.26 * g.horizon.rgb;
  if (open) {
    let mu = clamp(dot(ray, g.sun.xyz), -1.0, 1.0);
    let air = bwAirSky(mu, bwSkyWindow(ray.y));
    let sky = bwRemote(start, ray, air, cone).rgb;
    color = mix(mirrorLobe(point, vec3f(0,-1,0)), sky, smoothstep(-0.012, 0.004, ray.y));
  } else {
    if (travel == 0.0) { normal = vec3f(0,-1,0); }
    var incident = mirrorLobe(point, normal);
    let facing = saturate(dot(normal, g.sun.xyz));
    if (facing > 0.0 && g.sun.w > 0.0) {
      let offset = point + normal * select(0.063, 0.41, wall);
      let mid = travel > 50.0;
      let q = (g.sunVP[select(0, 1, mid)] * vec4f(offset, 1)).xyz;
      let key = textureSampleCompareLevel(shadowMap, shadowCmp, q.xy * vec2f(0.5, -0.5) + 0.5, select(0, 1, mid), q.z);
      incident += g.sunlight.rgb * (g.sun.w * key * 0.31831 * facing * bwSunTransmission(point));
    }
    if (g.climate.y > 0.0 && abs(point.y) < 3.4) {
      incident += mirrorSpill(point + 0.75 * normal);
    }
    let footprint = max(0.001, cone * travel / max(0.02, -dot(ray, normal)));
    // The level crossing under the tyres can be a structural road deck
    // instead of a terrain triangle. Do not shade it as vertical masonry.
    let deck = normal.y > 0.0 && abs(point.y - (g.eye.y - g.cabEye.y - 0.74)) < bwCell.y;
    if (wall && !deck) {
      let address = bwProbeAddress(vec3u(clamp((point - bwProbeOrigin() - normal * 0.36) / bwProbePitch,
                                                vec3f(0), bwProbeSize - 1.0)));
      let weight = f32(bwCover[address + 3u]);
      let tint = vec3f(vec3u(bwCover[address], bwCover[address + 1u], bwCover[address + 2u]));
      let pigment = (tint + vec3f(134, 126, 112)) / (weight + 512.0);
      let chart = select(vec2f(point.x + point.z, point.y), point.xz, normal.y != 0.0);
      let grain = textureSampleLevel(maps, tileSampler, chart / 5.5, 0, log2(93.0 * footprint)).g;
      color = pigment * incident * clamp(1.0 + 2.8 * (grain - 0.798), 0.46, 1.38);
      if (any(g.climate.yzw > vec3f(0))) {
        let emit = vec3f(vec3u(bwCover[address + 4u], bwCover[address + 5u], bwCover[address + 6u]));
        color += min(vec3f(1.6), emit / max(2611.2, 0.46 * weight));
      }
    } else {
      // Same surveyed asphalt, binder and fracture planes as landFinish.
      // Filter down the grazing footprint. Road paint isn't in this pass;
      // don't extend a centre line through a junction or across a breach.
      let grain = textureSampleLevel(maps, tileSampler, point.xz / 11.0, 1, log2(46.5 * footprint)).rgb;
      let binder = textureSampleLevel(maps, tileSampler, point.xz / 38.0, 5, log2(13.5 * footprint)).g;
      let wear = clamp(3.9 * (binder - 0.533), -0.32, 0.27);
      let chart = mat2x2f(0.9563, -0.2924, 0.2924, 0.9563) * (point.xz / 30.0);
      let scan = textureSampleLevel(maps, tileSampler, chart, 13, log2(17.1 * footprint)).rgb;
      let crack = smoothstep(0.086, 0.191, scan.z - scan.x);
      let flood = bwFloodAt(point.xz);
      let film = max(flood.z, max(flood.w, g.climate.z * (1.0 - smoothstep(-0.21, 0.15, wear))));
      let stock = grain * grain * max(0.23, 1.0 + 0.89 * wear + 0.72 * (scan.x - scan.z) - 0.56 * crack);
      color = stock * incident * (1.0 - 0.49 * film);
      if (film > 0.0) {
        let x = mirrorLobe(point, vec3f(sign(ray.x),0,0));
        let z = mirrorLobe(point, vec3f(0,0,sign(ray.z)));
        let reflection = mix(z, x, ray.x * ray.x / max(0.001, dot(ray.xz, ray.xz)));
        let gloss = saturate(1.0 + ray.y);
        let fresnel = 0.024 + 0.976 * gloss * gloss * gloss * gloss * gloss;
        color = mix(color, reflection, film * fresnel * 0.62);
      }
    }
    color = mix(mist, color, exp(-travel * g.sunlight.w));
  }
  if (shell.x > 0.0) {
    let p = start + ray * shell.y;
    let shade = mirrorLobe(p, vec3f(0,-1,0));
    let silhouette = mix(mist, shade * 0.49, exp(-shell.y * g.sunlight.w));
    color = mix(color, silhouette, shell.x);
  }
  return color;
}

struct MirrorStation { centre: vec3f, turn: vec4f }
const mirrorSeats = array<MirrorStation, 3>(
${cabMirrors.map(({ centre: p, turn: q }) =>
  `  MirrorStation(vec3f(${p.x}, ${p.y}, ${p.z}), vec4f(${q.x}, ${q.y}, ${q.z}, ${q.w}))`).join(',\n')}
);

// Fetch a visible patch of cabin radiance only if the recorded surface
// owns that depth. Never drag passing headlights across the dash or trim.
fn cabDonor(p: vec3f, fallback: vec3f) -> vec3f {
  let offset = cabTurn(g.cabRotation, p) - g.cabEye.xyz;
  let z = dot(offset, g.fwd.xyz);
  if (z <= g.zenith.w) { return fallback; }
  let slope = vec2f(dot(offset, g.right.xyz) / g.right.w, -dot(offset, g.up.xyz));
  let uv = 0.5 + slope * (0.5 / (z * g.fwd.w));
  let border = 0.5 - max(abs(uv.x - 0.5), abs(uv.y - 0.5));
  if (border <= 0.0) { return fallback; }
  let gap = abs(z - depthMetres(vec2i(uv * g.screen.xy)));
  let visibility = smoothstep(0.0, 0.035, border) * (1.0 - smoothstep(0.009, 0.034, gap));
  return mix(fallback, tap(uv), visibility);
}

fn silvering(local: vec3f, ray: vec3f, scene: vec3f, light: vec3f, pixel: f32) -> vec3f {
  let rear = abs(local.x) < 0.3;
  let station = mirrorSeats[select(select(1u, 2u, local.x > 0.0), 0u, rear)];
  let q = station.turn;
  let inverse = vec4f(-q.xyz, q.w);
  let depth = cabTurn(inverse, local - station.centre).z;
  // Depth rejects the strap or post. Intersect the unjittered sightline
  // with the silvering, not the frame's subpixel-shifted depth sample.
  if (abs(depth) > 0.0015) { return scene; }
  let p = local - ray * (depth / min(-0.01, cabTurn(inverse, ray).z));
  let panel = cabTurn(inverse, p - station.centre);
  let ends = vec2f(max(0.0, abs(panel.x) - 0.092), panel.y);
  let edge = select(0.057 - length(panel.xy * vec2f(0.56, 1.0)), 0.029 - length(ends), rear);
  if (edge < -pixel) { return scene; }
  var bend = panel.xy / 1.23;
  var drop = vec4f(0);
  if (rear) { bend = panel.xy / vec2f(2.5, 0.95); }
  else if (g.climate.z > 0.0) {
    drop = g.climate.z * paneDrop(panel.xy, pixel, false);
    bend -= 0.067 * drop.xy;
  }
  let normal = cabTurn(q, normalize(vec3f(bend, 1.0)));
  if (dot(ray, normal) >= 0.0) { return scene; }
  var d = reflect(normalize(ray), normal);
  var start = p;
  var tint = vec3f(0.58, 0.68, 0.72);
  var opening = 1.0;
  var trim = 0.012 * light;
  let cone = 2.0 * g.fwd.w / g.screen.y + pixel * select(2.4, 2.1, rear);
  if (rear) {
    // Raked rear light: the roof finishes at z=.96, the belt at 1.597.
    // Resolve its surround, demister and the rear head restraints before
    // tracing. All are fixed in the car, including while the eye ducks.
    let rake = 0.637 / 0.528;
    let distance = (1.597 - p.z - rake * (p.y - 0.135)) / max(0.01, d.z + rake * d.y);
    start = p + d * distance;
    let rise = start.y - 0.135;
    let gap = min(min(0.504 - rise, rise - 0.024), 0.713 - 0.218 * rise - abs(start.x));
    let blur = max(pixel, 0.6 * cone * distance);
    opening = smoothstep(-blur, blur, gap);
    let cloth = smoothstep(0.009, 0.026, -gap);
    let nap = textureSampleLevel(maps, tileSampler, start.xy * 1.7, 12, log2(870.0 * blur)).b;
    let liner = (0.031 + 0.057 * (nap - 0.502)) * (1.0 - smoothstep(0.026, 0.32, -gap) * 0.64);
    trim = light * (0.006 + liner * cloth + 0.029 * paneStrip(gap + 0.009, 0.002, blur));
    let row = p + d * ((0.951 - p.z) / max(0.01, d.z));
    let pad = vec2f(abs(row.x) - 0.408, row.y - 0.362);
    let corner = abs(pad) - vec2f(0.102, 0.053);
    let edgePad = length(max(corner, vec2f(0))) + min(0.0, max(corner.x, corner.y)) - 0.043;
    let stem = max(abs(abs(pad.x) - 0.055) - 0.009, abs(pad.y + 0.113) - 0.031);
    let shoulder = max(abs(pad.x) - 0.255, pad.y + 0.125 + 0.72 * pad.x * pad.x);
    let seat = min(min(edgePad, shoulder), stem);
    let roll = smoothstep(-0.057, 0.0, edgePad);
    let welt = paneStrip(edgePad + 0.031, 0.002, blur);
    let fabric = vec3f(0.077, 0.065, 0.054) * (0.29 + 0.62 * roll - 0.21 * welt);
    let cover = 1.0 - smoothstep(-blur, blur, seat);
    trim = mix(trim, light * fabric, cover);
    opening *= 1.0 - cover;
    let heater = (fract(rise / 0.027 + 0.5) - 0.5) * 0.027;
    let wire = paneStrip(heater, 0.00039, blur) * smoothstep(0.025, 0.049, gap);
    tint = vec3f(0.54, 0.625, 0.596) * (1.0 - wire);
    if (g.climate.z > 0.0 && opening > 0.0) {
      let rain = g.climate.z * paneDrop(vec2f(start.x, rise * 1.567), blur, false);
      d = normalize(d - 0.024 * vec3f(rain.xy, -rake * rain.y));
      drop = vec4f(0, 0, rain.z, 0.54 * rain.w) * opening;
    }
  } else {
    let side = sign(p.x);
    let flank = (abs(p.x) - 0.899) / max(0.001, -side * d.x);
    if (flank < 3.1) {
      let body = p + d * flank;
      let belt = body.y - 0.135;
      let glass = (abs(p.x) - 0.866 + 0.318 * (p.y - 0.135)) / max(0.001, -side * d.x - 0.318 * d.y);
      let pane = p + d * glass;
      if (belt > 0.0 && pane.y < 0.135 && body.z < 1.466) {
        // The horizontal return at the waist joins the two side planes.
        trim = light * (0.029 + 0.088 * paneStrip(belt, 0.004, pixel));
        opening = 0.0;
      } else if (belt > 0.0 && pane.z < 1.466 - 1.11 * (pane.y - 0.135) && pane.y < 0.663) {
        // Double reflection on the raked side window. Its B post breaks
        // the return at the same station seen through the centre mirror.
        let post = abs(pane.z - 0.106 - 0.11 * (pane.y - 0.135));
        opening = smoothstep(0.033, 0.057, post);
        start = pane;
        d = reflect(d, normalize(vec3f(side, 0.318, 0)));
        tint *= 0.32;
        trim = light * 0.008;
      } else if (belt <= 0.0 && body.z < 2.14) {
        let coat = cabDonor(vec3f(side * 0.19, 0.123, -1.53), light * 0.11);
        let seam = paneStrip(body.z - 0.106, 0.005, pixel + 0.002 * flank);
        trim = coat * (0.33 - 0.18 * seam) + light * (0.024 + 0.13 * paneStrip(belt + 0.008, 0.005, pixel));
        opening = smoothstep(2.03, 2.14, body.z);
      }
    }
  }
  var color = trim;
  if (opening > 0.0) {
    let origin = g.eye.xyz - g.cabEye.xyz + cabTurn(g.cabRotation, start);
    color = mix(trim, tint * mirrorCity(origin, cabTurn(g.cabRotation, d), cone), opening);
  }
  // Dirt collects at the rolled seal. A thumbprint by the dipping lever
  // scatters light over a few millimetres; unresolved ridges average out.
  let grit = textureSampleLevel(maps, tileSampler, panel.xy * 4.0, 7, max(0.0, log2(2600.0 * pixel))).g;
  var film = (0.04 + 0.27 * grit) * (1.0 - smoothstep(0.0, 0.008 + 0.014 * grit, edge));
  if (rear) {
    let q0 = panel.xy - vec2f(-0.013, -0.026);
    let r = length(vec2f(q0.x + 0.45 * q0.y, q0.y * 0.72));
    let ridges = 1.0 + 0.46 * cos(10900.0 * r) * (1.0 - smoothstep(0.00018, 0.00043, pixel));
    film += (1.0 - smoothstep(0.005, 0.012, r)) * ridges * (0.052 + 0.16 * grit);
  }
  color = mix(color, light * vec3f(0.176, 0.168, 0.148), film);
  color *= (0.51 + 0.49 * smoothstep(0.0, 0.006, edge)) * (1.0 - 0.22 * drop.z);
  color += light * (0.15 * drop.w + 0.088 * paneStrip(edge, 0.0008, pixel));
  return mix(scene, color, smoothstep(-pixel, pixel, edge));
}

// Filter the stippled vinyl in metres. Oily wear on the rounded brow
// picks up a wider patch of sky than the dry grain down by the glass.
fn padFinish(p: vec3f, ray: vec3f, scene: vec3f, light: vec3f, pixel: f32) -> vec3f {
  let hood = (p - vec3f(-0.402, 0.098, -0.728)) / vec3f(0.2905, 0.109, 0.2375);
  let lip = vec2f(hood.x * 1.047, (p.y - 0.093) / 0.117);
  let raised = p.y > 0.137;
  var n = vec3f(0,1,0);
  if (raised) {
    let drum = p.z >= -0.653 && abs(dot(lip, lip) - 1.0) < 0.052;
    n = normalize(select(hood * vec3f(0.375,1,0.459), vec3f(0.422 * lip.x,lip.y,0), drum));
  }
  let uv = p.xz + (p.y - 0.119) * vec2f(-0.47, 0.75);
  let grain = textureSampleLevel(maps, tileSampler, uv * 1.38, 12, max(0.0, log2(750.0 * pixel))).b;
  let dimples = clamp((grain - 0.502) * 7.0, -1.0, 1.0);
  let wipe = textureSampleLevel(maps, tileSampler, uv * vec2f(0.41, 0.81), 7, 1.6).g;
  let wear = smoothstep(-0.91, -0.55, p.z) * (0.47 + wipe);
  // The rolled brow keeps the same contact on both sides of the join.
  var contact = 1.0 - smoothstep(0.137, 0.158, p.y);
  if (!raised) {
    let seam = 1.0 - smoothstep(0.0, 0.009, abs(p.z + 0.759));
    let vent = (1.0 - smoothstep(0.018, 0.034, abs(p.z + 0.974))) *
               (1.0 - smoothstep(0.226, 0.248, abs(abs(p.x) - 0.306)));
    let duct = (1.0 - smoothstep(0.046, 0.058, abs(p.z + 0.822))) *
               (1.0 - smoothstep(0.054, 0.067, abs(abs(p.x) - 0.697)));
    let shoulder = min(length(hood.xz) - 0.97, max(abs(lip.x) - 0.97, -4.0 * (p.z + 0.653)));
    let shade = 1.0 - smoothstep(-0.012, 0.19, shoulder);
    let seal = max(smoothstep(0.73, 0.79, abs(p.x)), 1.0 - smoothstep(-1.089, -1.041, p.z));
    contact = max(max(vent, duct), max(0.62 * seam, max(shade, 0.76 * seal)));
  }
  let gloss = saturate(1.0 + dot(normalize(ray), n));
  let sheen = gloss * gloss * (0.007 + wear * 0.019) * (1.0 + 0.51 * dimples);
  return scene * (1.0 + 0.18 * dimples - 0.39 * contact) + light * ((1.0 - 0.94 * contact) * sheen);
}

// Waxed thread sits down in the welt. Let the gaps close up before
// individual stitches become smaller than the resolving grid.
fn cabThread(across: f32, along: f32, pixel: f32) -> f32 {
  let phase = abs(fract(along * 240.0) - 0.5);
  let stitch = mix(1.0 - smoothstep(0.22, 0.41, phase), 0.63, smoothstep(0.0007, 0.0017, pixel));
  return paneStrip(across, 0.00053, pixel) * stitch;
}

// Inverse of the hand pose, including roll about the contact, not
// about the column. All distances are on the actual resolved leather.
fn gloveFinish(h: vec3f, scene: vec3f, light: vec3f, pixel: f32) -> vec3f {
  let b = cabTurn(vec4f(${-band.x}, ${-band.y}, ${-band.z}, ${band.w}),
                  h - vec3f(${cuff.x}, ${cuff.y}, ${cuff.z}));
  let edge = ${bandSize.y / 2};
  if (b.y < edge + 0.0004) {
    let radii = vec2f(${bandSize.x / 2}, ${bandSize.z / 2});
    if (b.y < -edge + 0.0007 || length(b.xz / radii) < 0.94) { return scene; }
    let stud = length(b - vec3f(${snap.x}, 0, ${snap.z}));
    if (stud < 0.0055) { return scene; }
    let along = 0.7071 * (b.x - b.z);
    let hem = cabThread(abs(b.y) - edge + 0.0028, along, pixel);
    let shade = 1.0 - smoothstep(0.005, 0.008, stud);
    return scene * (0.95 - 0.55 * shade) + light * (0.022 * hem);
  }
  // Run obliquely over the back and down the fingers. Pull the welt
  // back at either side of the knuckles; close the darts at the wrist.
  let run = 0.7071 * (h.x - h.z);
  let uv = vec2f(run, h.y);
  let nap = textureSampleLevel(maps, tileSampler, uv * 1.63, 12, max(0.0, log2(900.0 * pixel))).b;
  let tooth = clamp((nap - 0.502) * 8.0, -1.0, 1.0);
  let across = h.y - min(run, 0.0) * (0.24 + 7.4 * h.y);
  let gap = min(abs(across - 0.0195), min(abs(across + 0.0015), abs(across + 0.0205)));
  let welt = run + 0.008 + 7.5 * across * across + 0.19 * gap + 0.00036 * tooth;
  let sewn = cabThread(welt + 0.0023, across, pixel);
  let cut = paneStrip(welt, 0.00085, pixel);
  let dart = (1.0 - smoothstep(0.0006, 0.0046, gap)) * smoothstep(-0.018, 0.004, welt);
  let bend = run - 0.018 + 0.42 * gap + 0.00063 * tooth - 0.12 * h.y;
  let fold = paneStrip(bend, 0.00082, pixel) + 0.55 * paneStrip(bend - 0.003 - 0.18 * gap, 0.00064, pixel);
  // Punched leather just behind each knuckle. The lip catches light;
  // the dark lining stays down inside the cut even at grazing angles.
  let centre = min(min(abs(across - 0.03), abs(across - 0.009)),
                   min(abs(across + 0.011), abs(across + 0.029)));
  let punch = length(vec2f(centre, welt + 0.009));
  let wear = smoothstep(0.028, 0.052, h.x + h.z) * smoothstep(0.009, 0.022, b.y);
  let vent = paneStrip(punch, 0.0026, pixel) * wear;
  let lip = paneStrip(punch - 0.0033, 0.0006, pixel) * wear;
  let joint = max(max(0.59 * dart, 0.46 * cut), max(0.32 * fold, 0.8 * vent));
  let sheen = wear * (0.005 + 0.009 * paneStrip(welt - 0.002, 0.0028, pixel) + 0.004 * tooth);
  let hide = scene * (0.78 + 0.24 * wear + 0.17 * tooth) + light * (sheen + 0.032 * sewn + 0.018 * lip);
  return hide * (1.0 - joint);
}

// Resolve the round section in column space. The hand and rim have
// independent charts: at lock the grain still travels through the hand.
fn gripFinish(p: vec3f, ray: vec3f, scene: vec3f, light: vec3f, pixel: f32) -> vec3f {
  let tilt = mat2x2f(0.94636, 0.3231, -0.3231, 0.94636);
  let delta = p - vec3f(-0.402, 0.054, -0.294);
  let q = vec3f(delta.x, tilt * delta.yz);
  let r = length(q.xy);
  let section = vec2f(r - 0.1796, q.z);
  let tube = length(section);
  let grip = g.cabSteer.xy;
  let dx = dot(q.xy, grip) - 0.18;
  let dy = dot(q.xy, vec2f(-grip.y, grip.x));
  if (tube > 0.0213) {
    if (abs(dy) > 0.079 || abs(dx) > 0.083) { return scene; }
    let s = g.cabSteer.z;
    let c = sqrt(1.0 - s * s);
    let h = vec3f(c * dx - s * q.z, dy, s * dx + c * q.z);
    if (h.x < -0.056 || h.x > 0.045 || h.z < -0.038 || h.z > 0.112 ||
        (h.x < -0.019 && h.z < 0.017)) { return scene; }
    return gloveFinish(h, scene, light, pixel);
  }
  if (tube < 0.0155) { return scene; }
  let n = normalize(vec3f(q.xy * (section.x / r), q.z));
  let v = normalize(vec3f(ray.x, tilt * ray.yz));
  let bounced = reflect(v, n);
  let window = smoothstep(0.02, 0.83, bounced.y - 0.58 * bounced.z);
  let rubbed = smoothstep(-0.015, 0.009, section.x);
  let contact = select(0.0, 1.0 - smoothstep(0.032, 0.063, abs(dy)), dx > -0.05);
  let phase = fract((atan2(q.y, q.x) - g.cabSteer.w) * 0.31830989);
  let arc = (phase - 0.5) * 0.565487;
  let leather = smoothstep(0.165, 0.174, abs(arc));
  let uv = vec2f(arc, section.x - 0.74 * q.z);
  let grain = textureSampleLevel(maps, tileSampler, uv * vec2f(0.24, 1.95), 12,
                                 max(0.0, log2(990.0 * pixel))).b;
  let fleck = clamp((grain - 0.502) * 8.0, -1.0, 1.0) * (1.0 - leather);
  let bound = leather * (1.0 - smoothstep(-0.015, -0.011, section.x));
  let joint = paneStrip(q.z - 0.005, 0.001, pixel) * bound;
  let sewn = cabThread(q.z - 0.008, arc, pixel) * bound;
  let grazing = saturate(1.0 + dot(n, v));
  let sheen = window * (0.005 + 0.019 * rubbed + 0.037 * grazing * grazing);
  let finish = scene * (0.94 + 0.06 * rubbed - 0.43 * joint + 0.18 * fleck);
  return (finish + light * (sheen * (1.0 + 0.33 * fleck) + 0.016 * sewn)) * (1.0 - 0.59 * contact);
}

// The jets shed dirty water down the crown. Follow the donor after
// refraction: a bead on the bonnet must not swim with the glass above it.
fn enamel(p: vec3f, scene: vec3f, light: vec3f, pixel: f32) -> vec3f {
  if (p.y < 0.068 || p.y > 0.138 || p.z < -2.06 || p.z > -1.18 || abs(p.x) > 0.89) { return scene; }
  let uv = p.xz + fract(0.618 * abs(g.cabEye.w));
  let flow = textureSampleLevel(maps, tileSampler, uv * vec2f(1.4, 0.29), 12, 1.1).b;
  let rough = clamp((flow - 0.502) * 8.0, -1.0, 1.0);
  let jet = vec2f(abs(p.x) - 0.392, p.z + 1.288);
  let stain = (1.0 - smoothstep(0.0, 0.045, abs(jet.x + 0.008 * rough))) *
              (1.0 - smoothstep(0.008, 0.23, abs(jet.y)));
  let grit = (0.04 + 0.051 * g.cabWear.x) * (0.65 + 0.35 * rough + 1.5 * stain);
  var color = mix(scene, light * vec3f(0.17, 0.146, 0.124), grit);
  if (g.climate.z > 0.0) {
    let rain = paneDrop(uv, pixel, false) * g.climate.z;
    color = color * (1.0 - 0.28 * rain.z) + light * (0.36 * rain.w);
  }
  return color;
}

// The reflected ray reaches the actual demister recesses and twin seams of
// the dash top. There's no reflected plane beyond its trailing edge.
fn dashBounce(p: vec2f, ray: vec3f, light: vec3f) -> vec3f {
  let dy = dot(ray.yz, vec2f(paneUp.x, -paneUp.y));
  let dz = dot(ray.yz, paneUp.yx);
  let z0 = p.y * paneUp.y - 1.12;
  let d = (p.y * paneUp.x - 0.024 - 0.021 * (z0 + 0.81)) / max(0.01, 0.021 * dz - dy);
  let z = z0 + d * dz;
  let x = p.x + d * ray.x;
  if (d < 0.0 || z <= -1.09 || z >= -0.53 || abs(x) >= 0.81) { return vec3f(0); }
  let panel = smoothstep(-1.09, -1.065, z) * (1.0 - smoothstep(-0.57, -0.53, z)) *
              (1.0 - smoothstep(0.76, 0.81, abs(x)));
  let seam = paneStrip(abs(z + 0.758) - 0.004, 0.0016, 0.003);
  var surface = light * (0.028 - 0.018 * seam);
  // Read the actual louvres and their illumination close to the sill.
  // The remainder of the matte pad needs no extra full-resolution fetch.
  if (z < -0.895) {
    let vent = (1.0 - smoothstep(0.225, 0.24, abs(abs(x) - 0.306))) *
               (1.0 - smoothstep(0.018, 0.025, abs(z + 0.974)));
    let pad = vec3f(x, 0.119 + 0.021 * (z + 0.81), z);
    let donor = cabDonor(pad, surface * (1.0 - 0.82 * vent));
    surface = mix(surface, donor, 1.0 - smoothstep(-0.936, -0.895, z));
  }
  return panel * surface;
}

// Bending stress starts at the struck rail. Retained lamination produces
// paired bright/dark lips and short secondary forks, not a hole in the view.
fn paneFracture(p: vec2f, px: f32, grain: f32) -> vec2f {
  let seed = paneSeed(vec2f(g.cabDrive.w, g.cabWear.w));
  let origin = vec2f(0.52 * g.cabDrive.w + 0.16 * (seed.x - 0.5),
                     select(0.73, 0.105, g.cabWear.w < 0.0) + 0.08 * (seed.y - 0.5));
  let d = p - origin;
  let r = length(d);
  let extent = (0.18 + 0.175 * g.cabWear.z) * (1.0 - 0.24 * g.cabWear.w);
  if (r > extent) { return vec2f(0); }
  let theta = atan2(d.y, d.x + 0.000001) * 1.5915494 + 5.0;
  let facet = paneSeed(vec2f(theta, 37.0));
  let line = (fract(theta) - 0.21 - 0.58 * facet.x) * r * 0.6283 +
             (0.0029 * sin(97.0 * r + 4.0 * facet.y) + 0.002 * grain) * saturate(r * 50.0);
  let fork = r - (0.029 + 0.094 * facet.z);
  let split = mix(line, line - fork * (facet.y - 0.5) * 0.57, step(0.0, fork));
  let wire = select(line, split, abs(split) < abs(line) && fork < 0.089);
  let lengthScale = extent * (0.21 + 0.79 * facet.w);
  let fade = 1.0 - smoothstep(0.6 * lengthScale, lengthScale, r);
  let lip = paneStrip(wire, 0.00073, px);
  return vec2f(lip, paneStrip(wire - 0.0013, 0.00058, px)) * fade;
}

fn paneBorder(p: vec2f) -> f32 {
  return min(min(p.y, paneHeight - p.y), 0.82 - 0.11 * (p.y / paneHeight) - abs(p.x));
}

fn windshield(v: LensVertex, z: f32, scene: vec3f, bloom: vec3f) -> vec3f {
  let ray = v.paneRay;
  let t = -v.paneEye.z / max(0.01, ray.z);
  let p = v.paneEye.xy + ray.xy * t;
  // Take derivatives before any non-uniform exit. This Jacobian includes
  // obliquity, aspect, roll and any motion of the observer inside the car.
  let dx = dpdx(p);
  let dy = dpdy(p);
  let dz = vec2f(dpdx(ray.z), dpdy(ray.z));
  let border = paneBorder(p);
  if (ray.z <= 0.01 || t <= 0.0 || z <= t || border < 0.0) {
    if (z < 1.85) {
      let local = paneBasis(v.paneEye + ray * z) + vec3f(0.0, 0.095, -1.12);
      let pixel = max(0.00031, z * g.fwd.w * 1.35 / g.screen.y);
      if ((abs(local.x) > 0.89 && abs(local.y - 0.216) < 0.078) ||
          (abs(local.x + 0.07) < 0.14 && abs(local.y - ${cabMirrors[0].centre.y}) < 0.05)) {
        return silvering(local, paneBasis(ray), scene, v.paneLight, pixel);
      }
      if (abs(local.x + 0.402) < 0.229 && abs(local.z + 0.294) < 0.126) {
        return gripFinish(local, paneBasis(ray), scene, v.paneLight, pixel);
      }
      if (abs(local.x) < 0.79 && local.z > -1.084 && local.z < -0.49 &&
          local.y > 0.109 && local.y < 0.212) {
        return padFinish(local, paneBasis(ray), scene, v.paneLight, pixel);
      }
    }
    return scene;
  }
  let det = dx.x * dy.y - dy.x * dx.y;
  let px = max(0.0004, 0.62 * sqrt(abs(det)));
  let light = v.paneLight;
  let left = wiper(p, vec2f(-0.623, 0.014), vec2f(0.17, 0.788), 0.09, 1.54, px);
  let right = wiper(p, vec2f(0.028, 0.012), vec2f(0.16, 0.742), 0.074, 1.75, px);
  let swept = max(left.swept, right.swept);
  let age = min(left.age, right.age);
  let uv = p + fract(abs(g.cabEye.w) * 0.618);
  let rough = textureSampleLevel(maps, tileSampler, uv * 1.17, 12, 0.0).b;
  let grain = clamp((rough - 0.502) * 9.0, -1.0, 1.0);
  let grit = smoothstep(0.55, 0.71, rough);
  // Flood contact at the chassis throws spray over the cowl only at speed.
  let spray = smoothstep(1.2, 9.0, abs(g.cabDrive.x)) * (1.0 - smoothstep(0.09, 0.58, p.y));
  let wet = max(g.climate.z, select(0.0, spray, g.cabEye.w < 0.0));
  var cap = vec4f(0);
  var ripple = vec2f(0);
  if (wet > 0.0) {
    let drain = g.cabDrive.y * 0.033;
    let sheet = textureSampleLevel(maps, tileSampler, uv * vec2f(0.39, 0.68) + vec2f(0, drain), 12, 0.0).rgb;
    let load = smoothstep(0.02, 0.8, age) * (1.0 + 0.019 * min(28.0, abs(g.cabDrive.x)));
    if (g.climate.z > 0.08) {
      let small = stormDrop(uv, age, px, false, 0.0);
      let run = stormDrop(uv, age, px, true, small.z);
      cap = (small * (1.0 - run.z) + run) * wet;
      // A newer stroke of the other blade removes a deposit in the
      // overlap. The water still moving with a blade has zero deposit age.
      let keep = smoothstep(vec2f(0), vec2f(0.028), vec2f(right.age, left.age) - vec2f(left.bankAge, right.bankAge));
      let ridge = left.ridge * keep.x + right.ridge * keep.y;
      let bank = wet * max(left.bank * keep.x, right.bank * keep.y);
      let nick = max(left.score, right.score) * (1.0 - age);
      let sheetLoad = load * (0.009 + 0.046 * smoothstep(0.39, 0.63, sheet.b));
      ripple = wet * ((sheet.rg - 0.502) * (sheetLoad + 0.052 * nick) - ridge * (0.019 + 0.007 * grain));
      cap.z = max(cap.z, bank);
      cap.w += bank * saturate(0.27 - ridge.y - 0.4 * ridge.x + 0.21 * grain);
    } else {
      let small = paneDrop(uv, px, false);
      let run = paneDrop(uv, px, true);
      cap = (small * (1.0 - run.z) + run) * wet;
      let water = textureSampleLevel(maps, tileSampler, uv * vec2f(0.18, 0.34) + vec2f(0, drain), 7, 1.3).g;
      let sheetLoad = load * (0.011 + 0.071 * smoothstep(0.29, 0.65, water));
      ripple = wet * ((sheet.rg - 0.502) * sheetLoad);
    }
  }
  var crack = vec2f(0);
  if (g.cabWear.z > 0.0) { crack = paneFracture(p, px, grain); }

  // A 4.8 mm parallel laminate (n=1.52) translates a ray but does not
  // change its exit angle. Water and fractures change the angle instead.
  let internalSlope = ray.xy * inverseSqrt(1.3104 * dot(ray, ray) + ray.z * ray.z);
  let slab = 0.0048 * (internalSlope - ray.xy / ray.z);
  let wedge = ripple - 0.026 * cap.xy + 0.006 * (crack.x - crack.y) * vec2f(0.8, 0.6);
  let offset = slab * (t / z) + wedge * (t * (1.0 - t / z));
  var color = scene;
  var donor = z;
  var donorUV = v.uv;
  if (dot(offset, offset) > 0.02 * px * px && paneBorder(p + offset) > px) {
    let shift = vec2f(dy.y * offset.x - dy.x * offset.y, dx.x * offset.y - dx.y * offset.x) / det;
    let lookup = v.uv + shift / g.screen.xy;
    if (all(lookup >= vec2f(0)) && all(lookup < vec2f(1))) {
      let sampleZ = depthMetres(vec2i(lookup * g.screen.xy));
      if (sampleZ * (ray.z + dot(shift, dz)) > -v.paneEye.z) {
        color = mix(scene, tap(lookup), smoothstep(0.05, 0.94, length(shift)));
        donor = sampleZ;
        donorUV = lookup;
      }
    }
  }

  if (donor < 2.85 && (g.cabWear.z == 0.0 || g.cabWear.w >= 0.0)) {
    let hit = v.paneEye + paneSpace(receiverRay(donorUV * g.screen.xy)) * donor;
    let local = paneBasis(hit) + vec3f(0.0, 0.095, -1.12);
    color = enamel(local, color, light, donor * g.fwd.w * 2.6 / g.screen.y);
  }
  let edge = 1.0 - smoothstep(0.01, 0.12, border);
  let dirt = (0.009 + 0.053 * g.cabWear.x + 0.041 * g.cabWear.y) *
             (0.4 + 1.1 * grit + edge + 0.28 * grain) * (1.0 - swept * (0.51 + 0.35 * wet));
  let ash = mix(vec3f(0.36, 0.29, 0.19), vec3f(0.033, 0.026, 0.02), 0.5 * g.cabWear.y);
  color = mix(color, light * ash, dirt);
  // Two glass/air interfaces. The reflected share replaces transmitted
  // light instead of adding a luminous rectangle to shadowed streets.
  let grazing = 1.0 - saturate(ray.z * inverseSqrt(dot(ray, ray)));
  let fresnel = 0.042 + 0.958 * grazing * grazing * grazing * grazing * grazing;
  color = mix(color, dashBounce(p, ray, light), 2.0 * fresnel / (1.0 + fresnel));
  color *= 1.0 - 0.23 * cap.z - 0.63 * crack.x;
  color += light * (0.28 * cap.w + 0.51 * crack.y);
  let spec = grit * 0.013 + max(left.score, right.score) * (0.6 + 0.43 * grain) + cap.w;
  let sun = (v.uv - v.sunImage.xy) * vec2f(g.right.w, 1.0);
  let beam = g.sunlight.rgb * (v.sunImage.z / (0.18 + 33.0 * dot(sun, sun)));
  color += spec * (beam + min(bloom / exposure, vec3f(3)) * 0.41);

  // Ceramic dots taper away from the seal. Limit them to the physical
  // edge and converge to area coverage as the pattern becomes unresolved.
  if (border < 0.049) {
    let cell = p / 0.0047;
    let grid = fract(cell + vec2f(fract(floor(cell.y) * 0.5), 0.0)) - 0.5;
    let size = 0.51 * (1.0 - smoothstep(0.012, 0.047, border));
    let footprint = px / 0.0047;
    let dotMask = 1.0 - smoothstep(size - footprint, size + footprint, length(grid));
    let dots = mix(dotMask * saturate(size / footprint), 3.14159 * size * size, smoothstep(0.19, 0.49, footprint));
    let frit = max(dots, 1.0 - smoothstep(0.012, 0.016, border));
    color = mix(color, light * 0.004, frit);
  }
  return mix(color, light * 0.006, max(left.rubber, right.rubber)) + light * (0.042 * max(left.lip, right.lip));
}
`
