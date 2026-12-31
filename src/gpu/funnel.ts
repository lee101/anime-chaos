// Both the resolved column and its rough water image follow the same
// winding condensation line. Displacements and widths are in wind radii;
// the large bends pin to the foot rather than displacing the inflow.
export const funnelProfile = /* wgsl */ `
fn funnelSection(h: f32, power: f32) -> vec4f {
  let phase = g.cyclone.w;
  let y = saturate(h / 300.0);
  let cap = y * y * y * y;
  let wave = sin(0.101 * h - 0.29 * phase - 0.41 * g.gust.x);
  let bend = vec2f(sin(0.041 * h - 0.35 * phase) + 0.46 * wave,
                   cos(0.029 * h - 0.38 * phase + 0.60 * wave));
  let sway = smoothstep(0.0, 46.0, h) * (0.158 + 0.09 * y + 0.16 * g.gust.y);
  let neck = 1.0 + 0.15 * wave + 0.12 * sin(0.065 * h - 0.42 * phase);
  let width = (0.355 + 0.36 * y + 1.9 * cap) * (0.56 + 0.44 * power);
  return vec4f(sway * bend, width * neck, wave);
}

fn funnelKey(dir: vec3f) -> vec3f {
  let forward = max(0.0, dot(dir, g.sun.xyz));
  return g.sunlight.rgb * (0.204 * g.sun.w / (1.0 - 0.72 * forward * forward));
}

// The contact comes from the finite, obstructed beam trace. Droplets on
// the near side forward-scatter its light; at the hit itself they boil
// away. A rough reflection averages that hot pocket over its footprint.
const funnelPlasma = vec3f(1.80, 0.39, 0.15);
fn funnelHeat(toHit: vec3f, dir: vec3f, blur2: f32) -> vec2f {
  let d2 = dot(toHit, toHit) + blur2;
  let forward = max(0.0, dot(dir, toHit)) * inverseSqrt(9.0 + d2);
  let falloff = max(0.0, 1.0 - 0.00074 * d2);
  let scatter = falloff * falloff / ((1.0 + 0.03 * d2) * (1.0 - 0.68 * forward * forward));
  return g.columnHeat.w * vec2f(0.86 * (1.0 - smoothstep(7.0, 174.0, d2)), scatter);
}
`

// Runs in the scene resolve, not in the opaque history or the sky material.
// Column coordinates are (x,z,height), with the tilt taken out. Ray parameters
// and optical depths stay in world metres, even looking up the axis.
export const funnel = /* wgsl */ `
${funnelProfile}
fn funnelReach(h: f32) -> f32 {
  let y = saturate(h / 300.0);
  let cap = y * y * y * y;
  let skirt = 2.20 - smoothstep(0.0, 68.0, h);
  return max(skirt, 1.20 + 0.47 * y + 3.13 * cap);
}

fn funnelTurn(p: vec2f, angle: f32) -> vec2f {
  let c = cos(angle);
  let s = sin(angle);
  return mat2x2f(c, -s, s, c) * p;
}

fn funnelLight(behind: vec3f, pixel: vec2f, z: f32) -> vec3f {
  if (g.cyclone.x <= 5.0) { return behind; }
  let offset = (pixel / g.screen.xy - 0.5) * vec2f(g.right.w, -1.0) * (2.0 * g.fwd.w);
  let line = g.fwd.xyz + offset.x * g.right.xyz + offset.y * g.up.xyz;
  let scale = length(line);
  let dir = line / scale;
  let radius = g.spout.w;
  let height = g.eye.y - g.spout.z;
  let origin = vec3f(g.eye.xz - g.spout.xy - g.shear.xy * height, height);
  let ray = vec3f(dir.xz - g.shear.xy * dir.y, dir.y);

  // First clip to the low cloud deck and the visible segment. A ray can
  // start inside the spray. The closest point on the *segment* gives a
  // conservative chord even for a nearly parallel ray or a cut by a wall.
  var lo = 0.0;
  var hi = z * scale;
  if (abs(ray.z) > 0.000001) {
    let slab = (vec2f(-5.0, 360.0) - height) / ray.z;
    lo = max(lo, min(slab.x, slab.y));
    hi = min(hi, max(slab.x, slab.y));
  } else if (height < -5.0 || height > 360.0) { return behind; }
  if (lo >= hi) { return behind; }
  let invRate = 1.0 / max(1e-10, dot(ray.xy, ray.xy));
  let mid = clamp(-dot(origin.xy, ray.xy) * invRate, lo, hi);
  let miss = origin.xy + ray.xy * mid;
  let miss2 = dot(miss, miss);
  let wide = 4.8 * radius;
  if (miss2 >= wide * wide) { return behind; }
  let halfSpan = sqrt((wide * wide - miss2) * invRate);
  let ends = height + ray.z * vec2f(max(lo, mid - halfSpan), min(hi, mid + halfSpan));
  let tip = 255.0 - 284.0 * g.cyclone.z;
  let spray = smoothstep(25.0, 58.0, g.cyclone.x);
  // Billow peaks at 2.01: even the longest threads vanish 66 m below
  // the mean tip; the tallest ejected sheets fall short of 100 m.
  if (max(ends.x, ends.y) < tip - 66.0 && (spray == 0.0 || min(ends.x, ends.y) > 100.0)) {
    return behind;
  }
  // The envelope narrows from the cascade, then widens monotonically into
  // the shelf, so its maximum on this chord is always at one of the ends.
  let width = radius * max(funnelReach(ends.x), funnelReach(ends.y));
  if (miss2 >= width * width) { return behind; }
  let wing = sqrt((width * width - miss2) * invRate);
  lo = max(lo, mid - wing);
  hi = min(hi, mid + wing);

  let phase = g.cyclone.w;
  let wet = g.cyclone.y;
  let power = smoothstep(25.0, 74.0, g.cyclone.x);
  let saturation = smoothstep(5.0, 36.0, g.cyclone.x);
  let wake = g.shear.zw * inverseSqrt(64.0 + dot(g.shear.zw, g.shear.zw));
  let sun = g.sun.xz - g.shear.xy * g.sun.y;
  let key = sun * inverseSqrt(max(0.01, dot(sun, sun)));
  let beam = funnelKey(dir);
  let hit = g.columnHeat.xyz - g.eye.xyz;
  let disruption = saturate(0.68 * g.gust.y + 0.47 * g.gust.z);
  let sky = 0.36 * g.zenith.rgb + 0.11 * g.horizon.rgb;
  let scud = mix(vec3f(1.32, 0.87, 0.54), vec3f(2.75, 2.67, 2.50), wet);

  // Integrate contiguous cells, denser near the axis than in the broad
  // apron. Invert d/R = u + u²/2 at each end. Unlike pixel jitter this
  // needs neither a history buffer nor a moving screen-door pattern.
  let bounds = sqrt(1.0 + (2.0 / radius) * vec2f(mid - lo, hi - mid)) - 1.0;
  let taps = 13.0 + 8.0 * smoothstep(0.0, 4.0 * radius, length(origin.xy));
  let stride = max(0.086, (bounds.x + bounds.y) / taps);
  // Band-limit the pressure and curl fields along the march as well as
  // across a pixel. The fine field below stretches along the inflow.
  let footprint = mid * 1024.0 * g.fwd.w / (radius * g.screen.y);
  let lod = log2(max(0.38 * footprint, 56.0 * stride));
  let threadLod = log2(max(1.26 * footprint, 44.0 * stride));
  var start = lo;
  var light = vec3f(0);
  var through = 1.0;
  var rangeSum = 0.0;
  for (var i = 0; i < 21; i++) {
    if (start >= hi || through < 0.008) { break; }
    let u = f32(i + 1) * stride - bounds.x;
    let end = min(hi, mid + radius * u * (1.0 + 0.5 * abs(u)));
    let ds = end - start;
    let meters = start + 0.5 * ds;
    start = end;
    let q = origin + meters * ray;
    let h = q.z;
    let join = h - tip;
    if (join < -66.0 && (spray == 0.0 || h > 100.0)) { continue; }
    let p = q.xy / radius;
    let outer = funnelReach(h);
    let axis2 = dot(p, p);
    if (axis2 >= outer * outer) { continue; }
    let section = funnelSection(h, power);
    let local = p - section.xy;
    let r2 = dot(local, local);
    let r = sqrt(r2);

    // Two families of rising parcels. Inner threads turn faster than the
    // entrained cloud. Fixed pitch, not angle times a radial speed field:
    // strands advect indefinitely without winding into subpixel stripes.
    let slow = funnelTurn(local, 0.44 * phase + 0.018 * h - 0.64 * r);
    let fast = funnelTurn(local, 0.85 * phase + 0.029 * h - 0.97 * r);
    let lift = 0.038 * h - 0.50 * phase;
    let cell = vec2f(0.28 * slow.x + 0.13 * slow.y, 0.24 * slow.y - 0.145 * lift);
    let roll = vec2f(0.57 * fast.y - 0.21 * fast.x, 0.38 * fast.x + 0.17 * lift);
    let head = textureSampleLevel(maps, tileSampler, cell + vec2f(0.47, 0.33), 6, lod).g;
    let curl = textureSampleLevel(maps, tileSampler, roll + vec2f(0.42, 0.61), 7, lod + 1.0).g;
    // Compress the radial coordinate, keeping azimuth continuous through
    // a whole turn. A parcel pulled in off the water leaves a long filament
    // on its original spiral rather than unrelated specks along the radius.
    let spiral = fast * inverseSqrt(0.22 + r2);
    let fold = vec2f(1.25 * spiral.x + 0.13 * lift, 0.82 * spiral.y + 0.43 * slow.x);
    let tuft = textureSampleLevel(maps, tileSampler, fold + vec2f(0.22 * curl, -0.20 * head), 6, threadLod).g;
    let billow = head + 0.81 * curl + 0.58 * tuft - 0.38;
    let band = smoothstep(0.02, 0.61, 0.36 * head + 0.87 * curl + 0.91 * tuft);

    // A lowered pressure surface condenses from the shelf downwards. Let
    // torn veils extend past the saturated shell, leaving a less dense eye.
    let reach = smoothstep(-15.0, 58.0, join + 25.0 * billow);
    let core = section.z * (0.56 + 0.44 * reach);
    let radial = r / core;
    let pressure = (r + 0.09 * fast.x - 0.12 * slow.y) / core + 0.55 * (curl - head) - 0.33 * tuft;
    let eye = 0.09 + 0.91 * smoothstep(0.13, 0.69, radial);

    // The fast wall entrains dry air through its folds. Pull condensation
    // out of the slot and into a thinner, trailing sheet on the slow side.
    // Both surfaces follow the same rotating parcel, even as they separate.
    let peel = smoothstep(0.09, 0.66, curl + 0.42 * tuft - 0.18 * head);
    let wall = pressure + 0.40 * peel - 0.18 * head + 0.035;
    let shell = (1.0 - smoothstep(0.58, 1.21, wall)) * (0.74 + 1.03 * billow) * (1.0 - 0.29 * peel);
    let lip = radial - 0.89 - 0.60 * peel - 0.26 * head + 0.13 * slow.y;
    let crest = (1.0 - smoothstep(0.01, 0.29 + 0.17 * head, abs(lip))) * peel
              * (0.21 + 0.63 * head + 0.59 * tuft);
    let veil = (1.0 - smoothstep(0.92, 2.0, pressure)) * smoothstep(0.01, 0.51, billow)
             * (0.064 * head + 0.058 * curl + 0.26 * tuft);
    let collar = smoothstep(200.0, 309.0, h + 42.0 * billow);
    let shelf = collar * (0.08 + 0.22 * head);

    // Short suction vortices orbit on the slow inflow ring. Their filaments
    // separate from the main wall, tightening and losing coherence aloft.
    var braid = 0.0;
    if (h < 203.0) {
      let arm = abs(slow.x) - 0.93 + 0.26 * smoothstep(6.0, 176.0, h)
              + 0.09 * section.w + 0.09 * (curl - head);
      let lag = slow.y + 0.13 * section.w + 0.14 * tuft;
      let strand = 1.0 - smoothstep(0.001, 0.011 + 0.018 * head + 0.033 * tuft, arm * arm + 0.46 * lag * lag);
      braid = strand * (1.0 - smoothstep(104.0, 203.0, h)) * (0.12 + 0.94 * head + 0.39 * curl + 0.88 * tuft);
    }
    let column = eye * (shell + crest + veil) * (0.59 + 1.04 * band);
    let cloud = saturation * reach * (column + braid + shelf) * (1.0 - smoothstep(295.0, 360.0, h));

    // The cascade can form before touchdown. Lofted spray contracts into
    // the updraft while the outer skirt trails the moving pressure minimum.
    var load = 0.0;
    var apron = 0.0;
    if (h < 100.0 && spray > 0.0) {
      let low = h / (0.38 + 0.62 * power);
      let tail = dot(p, wake);
      // Below a detached tip the spray can only orbit the inflow ring.
      // Once connected, its inner edge is drawn into the same rotating
      // folds as the condensed wall, rather than stopping outside it.
      let intake = reach * smoothstep(3.0, 44.0, low);
      let freeRing = 1.04 - 0.44 * smoothstep(0.0, 38.0, low);
      let ring = r - mix(freeRing, core * 1.06, intake)
               + (0.28 * head - 0.36 * curl + 0.08 * tuft + 0.12 * slow.x) * (1.0 - 0.58 * intake);
      let sheet = (1.0 - smoothstep(0.025, 0.31, abs(ring))) * (1.0 - smoothstep(3.0, 61.0, low - 19.0 * billow));
      let drift = smoothstep(0.53, 1.16, r) * (1.0 - smoothstep(1.02, 2.18, r + 0.19 * tail));
      let mist = drift * (1.0 - smoothstep(1.0, 27.0, low + 6.0 * tail - 13.0 * billow));
      // The attached sheet gathers into ropes. Fine spindrift can cross
      // the clear slots between them but settles out at a much lower level.
      let rope = max(0.04, 0.19 + 0.61 * billow - 0.053 * tail) * (0.14 + 2.10 * band);
      load = spray * (sheet * rope + 0.14 * mist * (0.39 + 0.67 * tuft + 0.81 * curl));
      apron = spray * (1.0 - smoothstep(0.0, 60.0, low));
    }
    let mass = cloud + load;
    if (mass <= 0.0) { continue; }
    var heat = vec2f(0);
    if (g.columnHeat.w > 0.0) { heat = funnelHeat(hit - meters * dir, dir, 0.0); }
    let gaps = disruption * (1.0 - smoothstep(-0.14, 0.73, billow));
    let density = mass * (1.0 - gaps) * (1.0 - heat.x);

    // Approximate the column toward the key by a Gaussian across the ray
    // times its remaining chord along it. A hard flash then lights only
    // the exposed folds, not the shaded inner wall or the far-side spray.
    let halfWidth = max(core * (1.0 + 0.16 * head - 0.28 * peel), apron);
    let along = dot(local, key) / halfWidth;
    let cross2 = max(0.0, r2 / (halfWidth * halfWidth) - along * along);
    let chord = (1.0 - along * inverseSqrt(0.43 + along * along)) * exp2(-1.52 * cross2);
    let escape = exp2(-2.04 * chord * max(saturation * reach, apron) - 0.92 * density);
    let rim = smoothstep(0.56, 1.27, wall);
    let fill = sky * (0.30 + 0.67 * escape + 0.47 * tuft + 0.27 * rim + 0.32 * head);
    // The shelf screens the key over the neck. As the spray mixes
    // through the wall, it loses the bright, exposed-droplet return.
    let direct = beam * escape * (1.0 + 1.38 * rim) * (1.0 - 0.74 * collar);
    let exposed = load / mass * (0.57 + 0.43 * escape);
    var color = (fill + direct) * mix(vec3f(1), scud, exposed) + funnelPlasma * heat.y;
    if (g.bolt.w > 0.0) {
      // Only the wall facing the channel sees the hard stroke. Keep
      // forward scatter bounded even when the arc enters the spray.
      let world = g.eye.xyz + meters * dir;
      let delta = bwBoltPoint(world) - world;
      let d2 = dot(delta, delta);
      let incoming = delta * inverseSqrt(144.0 + d2);
      let side = saturate(0.46 + 0.54 * dot(local, incoming.xz) / halfWidth);
      let forward = max(0.0, dot(dir, incoming));
      let flux = g.bolt.w * (0.12 + side * side) / ((1.0 + 0.00023 * d2) * (1.0 - 0.58 * forward * forward));
      color += vec3f(0.39, 0.54, 0.82) * flux * (0.65 + 0.53 * tuft + 0.40 * rim);
    }
    let edge = (1.0 - smoothstep(0.6241, 1.0, axis2 / (outer * outer))) * smoothstep(-5.0, -0.5, h);
    let weight = through * (1.0 - exp2(-0.163 * ds * density * edge));
    light += color * weight;
    rangeSum += meters * weight;
    through -= weight;
  }

  // Use the extinction-weighted distance, not the terrain behind the
  // spray, for the intervening storm air. The scene is already hazed.
  let cover = 1.0 - through;
  let tau = g.sunlight.w * rangeSum / max(0.0001, cover);
  let clear = exp(-tau);
  let air = sky * (tau * clear) + g.horizon.rgb * (0.62 * max(0.0, 1.0 - (1.0 + tau) * clear));
  return behind * through + light * clear + air * cover;
}
`
