// Part of the shared shader library. Directions point from the observer into
// the sky, including for a reflected ray. No screen derivatives: water also
// evaluates the sky in divergent flow.
export const atmosphere = /* wgsl */ `
// This is a property of the pipeline, not of an individual pixel. The
// virtual eye has no outgoing air leg, wet pavement trace or close grain.
override bwPlanar: bool = false;

fn bwHash2(q: vec2f) -> f32 {
  var a = fract(q.xyx * vec3f(0.1031, 0.1030, 0.0973));
  a += dot(a, a.yzx + 33.33);
  return fract((a.x + a.y) * a.z);
}

fn bwNoise(q: vec2f) -> f32 {
  let b = floor(q);
  let f = fract(q);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(bwHash2(b), bwHash2(b + vec2f(1.0, 0.0)), u.x),
             mix(bwHash2(b + vec2f(0.0, 1.0)), bwHash2(b + 1.0), u.x), u.y);
}

// The low afternoon key crosses a dense layer of sea air. Rain, twilight
// and moonlight have their own scattering profiles.
fn bwLowSun() -> f32 {
  let clearDay = 1.0 - max(g.climate.y, max(g.climate.z, g.climate.w));
  return clearDay * (1.0 - smoothstep(0.4, 0.57, g.sun.y));
}

// The glazing shader uses this to broaden distant reflected detail. It
// does not add another optical depth to the atmosphere.
fn bwCoastalLayer(meters: f32, height: f32) -> f32 {
  let low = bwLowSun();
  let depth = smoothstep(100.0, 345.0 + 265.0 * low, meters);
  let density = 1.0 - (0.74 - 0.19 * low) * smoothstep(18.0, 118.0, height);
  return depth * density * (0.47 * low + 0.8 * g.climate.y);
}

// Sea-level molecular extinction in inverse metres. On the scale of the
// harbour the molecular column is nearly uniform; the aerosol is not.
const BW_RAYLEIGH = vec3f(0.0000058, 0.0000135, 0.0000331);

// Solid-angle densities (sr^-1). Use the full angle between the viewing
// ray and the key, not the bearing of the key projected onto the horizon.
fn bwAirPhase(mu: f32) -> vec2f {
  let rayleigh = 0.0596831 * (1.0 + mu * mu);
  let asymmetry = 0.69 + 0.08 * g.climate.z;
  let a2 = asymmetry * asymmetry;
  let chord = 1.0 + a2 - 2.0 * asymmetry * mu;
  let mie = 0.0795775 * (1.0 - a2) * inverseSqrt(chord) / chord;
  return vec2f(rayleigh, mie);
}

// Transmission of the lower column relative to a vertical sightline.
// Treat the bright coastal sky and the underside of the cloud deck as
// seen through the same layer, without drawing a band at a fixed pitch.
fn bwSkyColumn(elevation: f32, density: f32) -> f32 {
  // A horizontal or descending ray never clears the column. Keep the
  // grazing limit continuous without evaluating the slant path below it.
  if (elevation <= 0.0) { return 0.0; }
  // Only the shallow part of the column drops away above the quay.
  // A wet shelf retains most of its depth even at the highest roof.
  let cleared = (1.0 - density) * (44.0 - 34.0 * g.climate.z);
  let column = g.sunlight.w * (135.0 + 59.0 * g.climate.y - 78.0 * g.climate.z - cleared);
  return exp(-column * (1.0 / max(0.001, elevation) - 1.0));
}

fn bwSkyFrom(height: f32, elevation: f32) -> f32 {
  let h = max(0.0, height - max(-2.0, g.tide.x));
  return bwSkyColumn(elevation, exp(-h / 108.0));
}

fn bwSkyWindow(elevation: f32) -> f32 {
  return bwSkyFrom(g.eye.y, elevation);
}

// Half-chord spacing resolves the narrow forward lobe. Interpolate
// transfer in linear radiance, not encoded exposure or camera space.
fn bwWeatherSlot(mu: f32, row: f32) -> vec3f {
  let t = sqrt(saturate(0.5 - 0.5 * mu));
  let uv = (vec2f((bwSolarSide - 1.0)*t, bwSolarSide + row) + 0.5) / bwWeatherSize;
  return textureSampleLevel(bwWeatherField, tileSampler, uv, 0.0).rgb;
}

fn bwAirSky(mu: f32, window: f32) -> vec3f {
  return bwWeatherSlot(mu, bwSkySteps * saturate(window));
}

fn bwSkyProfile(mu: f32, phase: vec2f, window: f32) -> vec3f {
  let night = g.climate.y;
  let dusk = g.climate.w;
  let clear = 1.0 - max(night, max(dusk, g.climate.z));
  // The weather colours already include the vertical molecular column.
  // Modulate its angular redistribution relative to the zenith, with a
  // larger contribution in blue where the molecular cross section peaks.
  let relative = (mu * mu - g.sun.y * g.sun.y) / (1.0 + g.sun.y * g.sun.y);
  let vault = g.zenith.rgb * (1.0 + clear * vec3f(-0.38, -0.29, 0.055))
            * (1.0 + relative * vec3f(0.12, 0.24, 0.38));
  var salt = g.horizon.rgb * vec3f(0.46, 0.62, 0.84) + 0.19 * g.zenith.rgb;
  // Away from the forward lobe the long path is dominated by scattered
  // skylight. Do not add the forward, nearly white salt return twice.
  // At the side of the key, more of the red than the blue leaves the
  // long path. Use this same limit for the last shore and the open sky.
  salt = mix(salt, vault, vec3f(1.31, 0.81, 0.78) * (clear * (0.32 - 0.22 * max(mu, 0.0))));
  if (dusk > 0.0) {
    let lee = g.zenith.rgb * vec3f(0.84, 0.82, 0.72);
    salt = mix(lee, g.horizon.rgb, smoothstep(0.14, 0.96, mu));
  } else if (night > 0.0) {
    salt *= 0.69;
  }
  let marine = salt * (0.77 + 3.06 * phase.x);
  // Only the diffuse aureole belongs here. The disc itself is resolved
  // either by skyColor or by each receiver's microfacet distribution.
  let beam = 0.39 + 0.13 * dusk - 0.36 * night - 0.24 * g.climate.z;
  // Multiple scattering broadens the aureole on the longest slant
  // paths. Retain its peak higher up, not along the entire waterline.
  let halo = g.sunlight.rgb * (g.sun.w * phase.y * beam);
  if (window == 0.0) { return marine + halo * (1.0 - 0.31 * clear); }
  let lobe = 1.0 - 0.82 * window - 0.31 * clear * (1.0 - window) * (1.0 - window);
  // The short wavelengths leave the clear vault first on a grazing
  // path. Preserve the calibrated endpoint colours and scalar air depth.
  let spectral = window * (1.0 - window) * (clear + dusk);
  let visible = window + spectral * vec3f(0.091, 0.016, -0.13);
  return mix(marine, vault, visible) + halo * lobe;
}

// Sample a sloping rain curtain at the effective end of a sightline:
// the 600 m deck overhead, limited to about two mean free paths along
// the water. Falling drops move downwind. The upper wind advects both
// flanks, including the one reflected in the sea. Return the opening as
// well as the limiting airlight so the same break can light the shelf.
fn bwStormSector(origin: vec3f, dir: vec3f, clear: vec3f) -> vec4f {
  let wind = g.wind.xz;
  let range = max(0.0, 600.0 - origin.y) * inverseSqrt(0.12 + dir.y * dir.y);
  let parcel = origin + range * dir;
  let along = dot(parcel.xz - wind * g.eye.w, normalize(wind)) + 0.54 * parcel.y;
  let flank = abs(fract(along / 4600.0 + 0.5) - 0.5);
  let opening = 1.0 - smoothstep(0.076, 0.323, flank);
  let facing = saturate(dot(dir, g.sun.xyz));
  let diffuse = dot(g.horizon.rgb, vec3f(0.2126, 0.7152, 0.0722));
  let well = diffuse * (0.70 + 0.48 * facing) + g.sunlight.rgb * (0.27 * g.sun.w * facing);
  let shade = mix(clear, g.zenith.rgb, 0.61);
  let air = mix(shade, well, opening);
  return vec4f(mix(clear, air, 1.0 / (1.0 + 48.0 * dir.y * dir.y)), opening);
}

// Broad low-elevation window for indirect light. The ends of the strip
// approach the weather's mean horizon; the centre retains the marine
// phase, including the cool side opposite a setting sun. Convolving the
// aerosol phase with a broad cone reduces its first moment to about 0.43.
// No solar disc, extra cloud taps or view-dependent screen sample.
fn bwLowWindow(p: vec3f, bearing: vec2f) -> vec3f {
  let mu = dot(bearing, g.sun.xz);
  var air = bwWeatherSlot(mu, bwSkySteps + 1.0);
  if (g.climate.z > 0.0) {
    air = bwStormSector(p, vec3f(bearing.x, 0, bearing.y), air).rgb;
  }
  return mix(g.horizon.rgb, air, 0.45 + 0.55 * g.climate.w);
}

// The remote deck is a measured angular transfer, not a backdrop. Remove
// the broad field (air + solar disc) at bake, then relight with today's
// diffuse sky, key and lightning. Use the same frame in probe and mirror
// rays. A curved shell limits parallax as the line approaches the horizon.
// Alpha carries the measured relative luminance of the cloud column.
fn bwRemote(origin: vec3f, dir: vec3f, clear: vec3f, cone: f32) -> vec4f {
  var sector = vec4f(clear, 0.0);
  if (g.climate.z > 0.0) { sector = bwStormSector(origin, dir, clear); }
  let sky = sector.rgb;
  if (dir.y <= 0.002) { return vec4f(sky, 1.0); }
  // Backtrace in metres, not longitude: high sails overtake the bank,
  // and the upwind and downwind horizons no longer slide the same way.
  // Limit the displacement of the remote shell to one coherence length
  // (~1.15 km) so even a long session can't fold it through the observer.
  let reach = 0.000041 + dir.y * (0.00017 + 0.00022 * g.climate.z);
  let travel = g.wind.xyz * ((1.20 + 0.82 * dir.y) * g.eye.w);
  let drift = travel * inverseSqrt(1.0 + 0.00000076 * dot(travel, travel));
  let q = normalize(dir + (origin - drift) * reach);
  let bearing = dot(q.xz, g.sun.xz);
  let across = q.z * g.sun.x - q.x * g.sun.z;
  let az = atan2(across, bearing + 0.0000001);
  let mu = dot(q, g.sun.xyz);
  let lod = clamp(log2(max(1.0, 489.0 * cone)), 0.0, 8.0);
  // Guard the coarser mip's half-texel continuously as the cone opens.
  let edge = clamp(0.637 * cone, 0.00261, 0.167);
  // Resolve the low bank at its measured elevation. The photographic
  // skyline has already been removed before resampling; low rays belong
  // to the harbour air, not a second copy of the distant horizon.
  let day = 1.0 - g.climate.y - g.climate.w;
  let y = saturate(q.y);
  let low = 1.0 - y;
  let polar = acos(y);
  // The lower storm ceiling brings the mottled underside down behind
  // the local bank. Keep the zenith fixed; don't stretch the skyline.
  let lift = day * (0.023 + 0.31 * y) + g.climate.z * (0.079 + 0.22 * y);
  let v = (polar - lift * low * low) * 0.63662;
  let st = vec2f(0.5 + az * 0.159155, clamp(v, edge, 1.0 - edge));
  let layer = i32(round(dot(g.climate.yzw, vec3f(2,3,1))));
  let residual = textureSampleLevel(bwCloudTransfer, tileSampler, st, layer, lod).rgb;
  let transfer = 4.0 * residual * residual;
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let diffuse = dot(sky, luma);
  var column = dot(transfer, luma);
  let high = smoothstep(1.09, 2.4, column);
  var cloud: vec3f;
  if (layer == 0) {
    // At equal luminance, the red excess in the measured residual
    // distinguishes a shaded cloud base from a gap. Use it as coverage,
    // not as another warm illuminant on top of the coastal sky.
    let water = smoothstep(0.018, 0.38, transfer.r - transfer.b + 0.18 * (column - 1.0));
    // A finite footprint a little way towards the key sees either the
    // same column or open sky beyond the sunward rim. Keep the signed
    // relief on the drops, not a dark outline in the clear air. Taper the
    // angular offset at the pole and as the two footprints coincide.
    if (water > 0.0 && lod < 2.0 && dir.y > 0.08) {
      let weight = smoothstep(0.08, 0.17, dir.y) * saturate(2.0 - lod);
      let step = vec2f(-0.00165 * across, -0.0066 * (g.sun.y - y * mu)) * weight;
      let toward = vec2f(st.x + step.x, clamp(st.y + step.y, edge, 1.0 - edge));
      let over = textureSampleLevel(bwCloudTransfer, tileSampler, toward, layer, 2.0).g;
      let relief = clamp(3.6 * (residual.g - over), -0.17, 0.27 + 0.16 * max(0.0, mu));
      column *= 1.0 + water * weight * relief;
    }
    let gap = sky * (1.0 + vec3f(-0.20, 0.11, 0.045) * saturate(2.5 - 2.5 * mu));
    let crown = smoothstep(0.94, 2.12, column);
    let drops = diffuse * mix(vec3f(0.54, 0.74, 0.88), vec3f(1.09, 1.065, 1.01), crown);
    cloud = mix(gap, drops, water) * column;
  } else if (layer == 3) {
    // The storm is closed. Light wells see diffuse sky through water,
    // not the blue holes or warm key in the original capture.
    column *= 0.81 + sector.w * (0.27 + 0.51 * high);
    cloud = mix(sky, vec3f(diffuse), 0.14 + 0.61 * high) * column;
  } else {
    let key = g.sunlight.rgb / max(0.01, dot(g.sunlight.rgb, luma));
    if (layer == 1) {
      // Only west-facing edges see the last direct light. Cloud bases
      // mostly see the blue upper hemisphere and the dim reflected shore.
      let facing = smoothstep(-0.68, 0.9, bearing);
      let bottom = mix(sky, diffuse * vec3f(0.76, 0.91, 1.21), 0.34);
      let fringe = diffuse * mix(vec3f(1.0), key, 0.22 + 0.42 * facing);
      cloud = mix(bottom, fringe, high) * transfer;
    } else {
      cloud = mix(sky, diffuse * key, high * 0.38) * transfer;
    }
  }

  // Mean transmission through an exponential distribution of extra
  // slant paths. A high observer clears more of the salt; a water ray
  // starts in it. Both approach the actual long-path haze at the horizon.
  let altitude = clamp(origin.y - max(-2.0, g.tide.x), 0.0, 140.0);
  let salt = g.sunlight.w * (29.0 - 0.085 * altitude - 6.0 * g.climate.z + 14.0 * max(0.0, mu));
  let rise = dir.y - 0.002;
  let marine = rise / (rise + salt * (1.0 - dir.y));
  let cover = marine * (0.93 + 0.055 * day - 0.17 * g.climate.y);
  return vec4f(mix(sky, cloud, cover), column);
}

fn bwSkyField(dir: vec3f) -> vec3f {
  let mu = clamp(dot(dir, g.sun.xyz), -1.0, 1.0);
  let sky = bwAirSky(mu, bwSkyFrom(g.focus.y, dir.y));
  return bwRemote(g.focus.xyz, dir, sky, 0.086).rgb;
}

// Irradiance / pi returned by the broad scattering lobe of a cloud.
// The missing direct beam feeds this return, not an exposure correction.
// At low incidence the returning light is predominantly blue skylight.
fn bwCloudFill(transmitted: f32) -> vec3f {
  let projected = g.sun.w * max(0.0, g.sun.y) * 0.31831;
  let beam = g.sunlight.rgb * projected;
  let scatter = mix(0.42 * g.zenith.rgb, beam, 0.33 + 0.47 * g.sun.y);
  return scatter * ((1.0 - transmitted) * (0.24 + 0.30 * g.climate.z));
}

// Disc-free irradiance / pi. The same incident flux lights a donor in
// the structural grid and an exposed surface beyond its last cell.
fn bwDiffuseVault(transmitted: f32) -> vec3f {
  var vault = g.zenith.rgb * 0.33 + g.horizon.rgb * vec3f(0.135, 0.148, 0.226);
  if (g.climate.y > 0.0) {
    vault += g.horizon.rgb * vec3f(0.62, 0.50, 0.31) + g.sunlight.rgb * (g.sun.w * transmitted * 0.146);
  } else if (g.climate.w > 0.0) {
    vault = g.zenith.rgb * vec3f(0.76, 0.64, 0.42) + g.horizon.rgb * vec3f(0.074, 0.084, 0.30);
  } else if (g.climate.z > 0.0) {
    vault += 0.22 * g.horizon.rgb;
  } else {
    vault = g.zenith.rgb * vec3f(0.41, 0.49, 0.43) + g.horizon.rgb * vec3f(0.080, 0.124, 0.153);
  }
  return vault + bwCloudFill(transmitted);
}

// Endpoint densities and the exact mean over a straight segment. The
// trapezoidal limit avoids division and cancellation on horizontal rays.
fn bwAirMass(y0: f32, y1: f32) -> vec3f {
  let h = max(vec2f(0.0), vec2f(y0, y1)) / 108.0;
  let density = exp(-h);
  let span = abs(h.y - h.x);
  if (span < 0.01) { return vec3f(density, 0.5 * (density.x + density.y)); }
  return vec3f(density, abs(density.x - density.y) / span);
}

// Bilinear visibility in the wide sun cascade. These are samples in air,
// not surface receivers: no normal offset or receiver slope correction.
fn bwAirShadow(p: vec3f) -> f32 {
  let q = (g.sunVP[2] * vec4f(p, 1.0)).xyz;
  let edge = max(abs(q.x), abs(q.y));
  if (edge >= 1.0 || q.z <= 0.0 || q.z >= 1.0) { return 0.0; }
  let uv = q.xy * vec2f(0.5, -0.5) + 0.5;
  let lit = textureSampleCompareLevel(shadowMap, shadowCmp, uv, 2, q.z);
  return (1.0 - lit) * (1.0 - smoothstep(0.91, 1.0, edge));
}

struct BwHaze {
  transmission: vec3f,
  inscatter: vec3f,
}

fn bwAirColumn(p: vec3f, surfaceCloud: f32, surface: bool) -> BwHaze {
  let delta = p - g.eye.xyz;
  let distanceToEye = length(delta);
  let dir = delta / max(0.0001, distanceToEye);
  // In a planar view the virtual eye is below the water. Integrate only
  // the incident leg down to the mean plane; the sea shader integrates
  // the outgoing leg after Fresnel and wave distortion.
  var meters = distanceToEye;
  var start = g.eye.xyz;
  var path = delta;
  if (bwPlanar) {
    let fraction = saturate((p.y - g.tide.x) / max(0.0001, delta.y));
    meters *= fraction;
    path *= fraction;
    start = p - path;
  }
  let datum = max(-2.0, g.tide.x);
  let mass = bwAirMass(start.y - datum, p.y - datum);
  let layer = mass.z;
  let rain = g.climate.z;
  let night = g.climate.y;
  let dusk = g.climate.w;
  // A well mixed marine background and a shallow polluted layer around
  // street level. Rain redistributes the extinction through a deeper column.
  let clear = 1.0 - max(night, max(dusk, rain));
  let lowShare = 0.59 - 0.39 * rain + 0.08 * clear;
  var profile = 1.0 - lowShare + lowShare * layer;
  let mid = p - 0.5 * path;
  if (clear > 0.0) {
    // Salt particles shrink in the warm, well-mixed air over the city.
    // Mean squared radius along this leg = midpoint² + length²/12.
    // The humid outer bay keeps its full extinction; a long sightline
    // across it doesn't clear just because the receiver is downtown.
    let lee = mid.xz - 78.0 * g.wind.xz;
    let radius2 = dot(lee, lee) + dot(path.xz, path.xz) / 12.0;
    let dry = saturate(1.0 - 0.00000014 * radius2);
    // Near the tide the damp surface layer resists a quarter of the
    // urban drying. Its 36 m scale height cubes the endpoint densities:
    // factor x³-y³ to integrate the whole sloping ray, even at x == y.
    let damp = layer * (dot(mass.xy, mass.xy) + mass.x * mass.y);
    profile = profile * (0.90 + 0.10 * layer) - dry * dry * (0.60 * profile - 0.05 * damp);
  }
  let coarse = max(0.0, g.sunlight.w - BW_RAYLEIGH.y) * profile;
  let tau = meters * (BW_RAYLEIGH + coarse);

  // Two Gauss points for a street. On a crossing keep one at each
  // landfall: the observer's canyon still exists when looking out to sea.
  // Weight the ends by the local coarse fraction, not the higher roof's
  // air density. Neither shadow may black out kilometres of open water.
  let reach = min(196.0, meters);
  let stepRay = dir * (0.211325 * reach);
  let nearShade = bwAirShadow(start + stepRay);
  let farShade = bwAirShadow(p - stepRay);
  let weight = 0.5 + 0.29 * lowShare * (mass.x - mass.y);
  let blocked = mix(farShade, nearShade, weight) * (reach / max(0.0001, meters));
  // Reuse the surface's actual cloud ray as one endpoint of a Radau
  // pair. At full span, 1/4 at the surface and 3/4 two-thirds towards
  // the observer integrate a quadratic shadow profile with one new tap.
  var cloud = surfaceCloud;
  if (!surface) {
    cloud = bwSunTransmission(mid);
  } else if (meters > 112.0) {
    let offset = 0.666667 * smoothstep(112.0, 248.0, meters);
    cloud = mix(surfaceCloud, bwSunTransmission(p - offset * path), 0.75);
  }
  let sunlit = (1.0 - blocked) * cloud;
  let key = g.sunlight.rgb * (g.sun.w * sunlit);
  let mu = clamp(dot(dir, g.sun.xyz), -1.0, 1.0);
  let phase = bwAirPhase(mu);

  // Keep direct in-scatter separate from the diffuse sky illuminating
  // shaded air. Low aerosol absorbs more blue than the salt above it.
  let urban = layer * (1.0 - max(rain, night));
  let aerosol = vec3f(1.0) - urban * vec3f(0.0, 0.105, 0.26);
  let forward = phase.y * (0.21 + 0.09 * dusk - 0.18 * night - 0.08 * rain);
  let scatter = key * (BW_RAYLEIGH * phase.x + aerosol * (coarse * forward));
  let ambient = g.zenith.rgb * vec3f(0.29, 0.39, 0.36)
              + g.horizon.rgb * (0.018 + 0.10 * night + 0.064 * rain + 0.046 * dusk)
              + 0.25 * bwCloudFill(cloud);
  // The higher orders converge to the same field as the open sky.
  var sky = bwAirSky(mu, bwSkyColumn(dir.y, mass.x));
  if (rain > 0.0 && meters > 160.0) {
    let sector = bwStormSector(start, dir, sky);
    sky = mix(sky, sector.rgb, smoothstep(160.0, 420.0, meters));
  }
  // A shadowed low path loses part of the circumsolar sky as well as
  // the direct ray. Keep the diffuse floor under moon and overcast.
  let opening = 1.0 - blocked * layer * (0.12 + 0.27 * clear + 0.11 * dusk);
  // Sunlit marine air also sees the low sky along the ray. Transfer a
  // share of diffuse single scatter to that field, not extra light on
  // top of it. Leave the forward peak to the direct aerosol term.
  let facing = max(mu, 0.0);
  let horizonShare = 0.16 * clear * layer * sunlit * (1.0 - facing * facing);
  // Apply the far fade once to all finite-path weights. The remaining
  // weight belongs to sky, including at the very end of the view range.
  let finite = 1.0 - smoothstep(0.76, 1.0, meters / g.horizon.w);
  let transmission = exp(-tau) * finite;
  let single = tau * transmission * (1.0 - horizonShare);
  let air = scatter * (meters * transmission) + ambient * opening * single
          + sky * max(vec3f(0.0), 1.0 - transmission - single);
  return BwHaze(transmission, air);
}

fn bwHaze(p: vec3f) -> BwHaze {
  return bwAirColumn(p, 0.0, false);
}

fn hazeColor(color: vec3f, p: vec3f) -> vec3f {
  let haze = bwHaze(p);
  return color * haze.transmission + haze.inscatter;
}

// Return-stroke light leaking through a shallow convective cell. Find the
// closest approach in an oblate volume around the actual channel tip. The
// ray can start at the eye or on any reflecting facet. No luminous lines
// here: the channel itself is world geometry.
fn bwStormReturn(origin: vec3f, dir: vec3f, cone: f32, meters: f32, folds: f32) -> vec3f {
  let tip = g.leader.xyz - origin;
  let axis = normalize(g.wind.xz);
  let across = vec2f(-axis.y, axis.x);
  // A fading return spreads from the attachment along the wet base.
  // The weaker second stroke excites the same folds again. Use the
  // recorded flux envelope, not a free-running phase or frame history.
  let delta = dir * meters - tip;
  let side = dot(delta.xz, across);
  let travel2 = dot(delta, delta) + 0.60 * side * side;
  let reach = 3250.0 + 4100.0 * (1.0 - saturate(g.leader.w));
  let front = saturate(1.0 - travel2 / (reach * reach));
  let sheet = vec3f(0.83, 0.80, 1.13) * (0.30 * g.leader.w * folds * front * front / (1.0 + 0.00000015 * travel2));
  let metric = dir * vec3f(1.0, 5.0, 1.0);
  let t = dot(tip, metric) / dot(dir, metric);
  let d = dir * t - tip;
  let r2 = dot(d, d) + 4.0 * d.y * d.y;
  if (t <= 0.0 || r2 >= 53824.0) { return sheet; }

  // Billows intercept the light; thinner crosswind folds let slivers
  // through. Use the trade-cell condensate maps at metre scales instead
  // of their broad shadow mips. Keep the structure stable across strokes.
  let u = dot(d.xz, axis);
  let v = dot(d.xz, across);
  let parcel = g.leader.xz - g.wind.xz * g.eye.w;
  let eddy = 0.5 + 0.11 * sin(0.008 * parcel);
  let extent = cone * t;
  let lod = log2(max(1.0, extent));
  let fold = vec2f(u - 0.37 * v - 0.53 * d.y, v + 0.37 * u + 0.42 * d.y);
  let body = textureSampleLevel(maps, tileSampler, eddy + fold * vec2f(0.00196, 0.00214), 6, lod).g;
  let strand = vec2f(u, v + 0.5 * d.y + 31.0 * (body - 0.32)) * vec2f(0.0018, 0.0047);
  let wisp = textureSampleLevel(maps, tileSampler, strand + 0.47, 7, lod + 1.2).g;

  // Soften inverse-square falloff by the finite scattering radius and
  // the projected ray footprint. A broad lobe fills the surrounding mass.
  let blur = 0.25 * extent * extent;
  let crosswind = v + 0.47 * d.y + 24.0 * (body - 0.38);
  let along = u * u + 12.0 * crosswind * crosswind + 14.0 * d.y * d.y;
  let core = 890.0 * (0.24 + 0.80 * wisp) / (100.0 + r2 + blur);
  let spill = 5400.0 * wisp * (1.15 - 0.88 * body) / (390.0 + along + 5.0 * blur);
  let fill = 2460.0 * (0.05 + body * (1.02 + 0.90 * body)) / (4400.0 + r2 + blur);
  let flux = g.leader.w * (1.0 - smoothstep(13225.0, 53824.0, r2));
  return sheet + flux * (vec3f(0.85, 0.91, 1.0) * core + vec3f(0.86, 0.80, 1.08) * (spill + fill));
}

// Integrate local trade cells in front of the high deck. Camera motion
// separates the two layers, and both reflection paths see the same seam.
fn bwClouds(origin: vec3f, dir: vec3f, mu: f32, phase: vec2f, sky: vec3f,
            window: f32, cone: f32) -> vec4f {
  let scale = 1.0 / max(0.01, dir.y);
  let solar = 1.0 - smoothstep(0.00002, 0.0012, 1.0 - mu);
  let aperture = max(cone, BW_SOLAR_CONE * solar);
  let lod = max(4.0 * solar, log2(max(1.0, 255.0 * aperture * scale * scale)));
  let diffuse = 0.44 * g.zenith.rgb + g.horizon.rgb * vec3f(0.168, 0.185, 0.207);
  let shade = mix(diffuse, g.zenith.rgb * vec3f(0.97, 0.63, 0.71), g.climate.w);
  let key = g.sunlight.rgb * (g.sun.w * (1.0 - 0.80 * g.climate.y - 0.38 * g.climate.z));
  let forward = 0.53 * phase.y;
  let rain = g.climate.z > 0.0;
  let day = g.climate.y + g.climate.w == 0.0;
  // No second march toward a directional key through a closed shelf.
  let trades = bwTrades(origin, dir, scale, lod, !rain);
  let remote = bwRemote(origin, dir, sky, aperture);
  var light = remote.rgb;
  var through = 1.0;
  if (trades.depth > 0.0) {
    let layer = bwAirMass(origin.y, trades.height).z;
    let aerosol = g.sunlight.w * (0.034 + (0.25 + 0.41 * g.climate.z) * layer);
    let air = exp(-trades.meters * (BW_RAYLEIGH + aerosol));
    var depth = trades.depth;
    var excess = 0.0;
    var underside = 0.0;
    if (day && (rain || lod < 3.5)) {
      // Intersect the nearer cloud base separately. Translating a flat
      // map by its own optical depth folds it back on itself at sharp
      // edges. A vertical separation instead gives true motion parallax.
      let base = select(910.0, 330.0, rain);
      let hit = origin.xz + dir.xz * (max(0.0, base - origin.y) * scale);
      let cell = bwTradeCell(hit, dot(hit, hit));
      if (rain) {
        let wind = normalize(g.wind.xz);
        let roll = vec2f(dot(cell, wind), dot(cell, vec2f(-wind.y, wind.x)));
        let uv = (roll + vec2f(54.0, 39.0 * depth)) * vec2f(0.00037, 0.00124);
        let fall = textureSampleLevel(maps, tileSampler, uv + vec2f(0.27, 0.36), 7, lod).g;
        excess = 0.12 * (depth - 2.18) + 0.83 * (fall - 0.14);
        if (g.cyclone.x > 5.0) {
          // The lowered wall meets the tilted condensation cap. Stretch
          // the inflow downwind and leave a lighter, torn leading lip.
          let arm = (hit - g.spout.xy - (base - g.spout.z) * g.shear.xy) / g.spout.w;
          let along = dot(arm, wind);
          let radius2 = dot(arm, arm) - 0.52 * along * along;
          let collar = 1.0 - smoothstep(6.0, 39.0 + 36.0 * fall, radius2);
          let lip = collar * (1.0 - collar) * saturate(0.45 + 0.19 * dot(arm, g.sun.xz));
          excess += smoothstep(5.0, 42.0, g.cyclone.x) * (0.42 * collar - 1.76 * lip);
        }
        depth *= 1.0 + 1.14 * excess;
      } else {
        // The integrated chord already contains both humidity fields.
        // Resolve only the rising body at the wind-lagged lower face.
        let face = cell + g.wind.xz * 5.0;
        let uv = mat2x2f(0.6, -0.8, 0.8, 0.6) * face * vec2f(0.00031, 0.00039);
        let body = textureSampleLevel(maps, tileSampler, uv + vec2f(0.33, 0.39), 6, max(0.0, lod - 0.76)).g;
        let mass = smoothstep(0.23, 0.87, body + 0.76 * (g.climate.x - 0.28));
        let resolved = 0.60 * (1.0 - smoothstep(2.0, 3.5, lod));
        let chord = 1.62 + 0.37 * min(scale, 4.0);
        depth = mix(depth, min(1.9 * depth, chord * mass), resolved);
        underside = resolved * mass;
      }
    }
    through = exp(-depth);
    let halfPath = sqrt(through);
    let silver = forward * (0.05 + 0.95 * halfPath);
    var lit: vec3f;
    if (rain) {
      // Distributed illumination through the measured shelf. Let thin
      // folds transmit more light, without projecting the swirl of the
      // entire local condensate map onto the distant deck.
      let backlight = remote.a - 1.17;
      let leakage = clamp(0.95 + 0.83 * backlight - 0.87 * excess, 0.38, 2.48);
      let well = smoothstep(1.18, 2.48, leakage);
      let transmitted = mix(shade, vec3f(dot(shade, vec3f(0.2126, 0.7152, 0.0722))), 0.77 * well);
      lit = (transmitted * (0.50 + 0.27 * halfPath) + key * (0.034 + 0.68 * silver)) * leakage;
      if (g.leader.w > 0.0) {
        let folds = clamp(0.55 + 2.05 * excess + 0.90 * backlight, 0.05, 1.10);
        lit += bwStormReturn(origin, dir, cone, trades.meters, folds);
      }
    } else {
      let fill = 0.64 + 0.25 * halfPath + 0.34 * trades.sunlit - 0.24 * underside;
      let direct = key * (0.016 + 0.325 * trades.sunlit) * (1.0 - 0.45 * underside);
      let scatter = select(vec3f(1.0), vec3f(0.90, 1.04, 1.18) * (0.60 + 0.40 * halfPath), day);
      lit = shade * fill * vec3f(0.87, 0.93, 1.0) + direct * scatter + key * silver;
    }
    light += (lit - remote.rgb) * air * (1.0 - through);
  }
  if (rain) {
    // The closed shelf hides both high ice and the disc. A distant
    // discharge, unlike the local geometric channel, is in that shelf.
    if (g.leader.w <= 0.0 && g.bolt.w <= 0.0 && g.sun.w > 0.504) {
      light += bwDischarge(dir, cone, remote.a);
    }
    return vec4f(light, 0.0);
  }
  // The measured daylight deck already contains high ice. Outside its
  // forward lobe don't integrate a second, smoother veil over the fibres.
  let iceWeight = select(1.0, smoothstep(0.70, 0.95, mu), day);
  var beam = through;
  if (iceWeight > 0.0) {
    let ice = bwIceDepth(origin, dir, scale, lod);
    let veil = shade + key * (0.162 + forward);
    beam *= exp(-ice * iceWeight);
    light += (veil - remote.rgb) * (window * (through - beam));
  }
  // Only the disc and its halo consume this channel. Match the same
  // finite source integral used by surface, air, lens and specular rays.
  if (solar > 0.0) { beam = mix(beam, bwSunTransmission(origin), solar); }
  return vec4f(light, beam);
}

fn bwReflectedSky(p: vec3f, dir: vec3f, cone: f32) -> vec3f {
  let mu = clamp(dot(dir, g.sun.xyz), -1.0, 1.0);
  let phase = bwAirPhase(mu);
  let window = bwSkyFrom(p.y, dir.y);
  let sky = bwAirSky(mu, window);
  if (cone >= 0.32) { return sky; }
  let blur = smoothstep(0.095, 0.32, cone);
  if (dir.y <= 0.0) {
    if (g.climate.z > 0.0) { return mix(bwStormSector(p, dir, sky).rgb, sky, blur); }
    return sky;
  }
  let field = bwClouds(p, dir, mu, phase, sky, window, cone);
  return mix(field.rgb, sky, blur);
}

// The luminous channel is downrange of the shelf. Use angular coordinates
// about the key bearing, so it stays on that shoreline during a pan.
fn bwDischarge(dir: vec3f, pixel: f32, column: f32) -> vec3f {
  let energy = g.sun.w - 0.48;
  if (dot(dir.xz, g.sun.xz) < 0.68) { return vec3f(0.0); }
  let seed = floor(g.eye.w * 0.1);
  let x = dot(dir.xz, normalize(vec2f(-g.sun.z, g.sun.x))) + 0.21 * (bwHash2(vec2f(7.9, seed)) - 0.5);
  let h = dir.y;
  let offset = vec2f(h * 47.0, seed);
  let path = x + 0.22 * (h - 0.08) + 0.021 * (bwNoise(offset) - 0.5)
           + 0.008 * (bwNoise(offset * 4.27) - 0.5) + 0.003 * (bwNoise(offset * 14.8) - 0.5);
  let fork = path + 0.74 * (0.076 - h) + 0.008 * (bwNoise(offset * 2.46) - 0.5);
  let width = max(0.00055, pixel);
  let core = 1.0 - smoothstep(0.0, width, abs(path));
  let branch = (1.0 - smoothstep(0.0, width, abs(fork))) * smoothstep(0.019, 0.07, h)
             * (1.0 - smoothstep(0.073, 0.077, h));
  let radius = 0.062 + 0.098 * (1.0 - saturate(energy / 1.45));
  let offset2 = x * x + 2.3 * (h - 0.108) * (h - 0.108);
  let glow = (0.16 + 0.46 * smoothstep(0.94, 1.68, column)) / (1.0 + offset2 / (radius * radius));
  let channel = (core + 0.43 * branch) * (0.0042 / width) * (1.0 - smoothstep(0.085, 0.14, h));
  return vec3f(0.82, 0.76, 1.0) * (energy * smoothstep(0.0, 0.012, h) * (glow + channel));
}

fn skyColor(dir: vec3f) -> vec3f {
  let mu = clamp(dot(dir, g.sun.xyz), -1.0, 1.0);
  let distanceToSun = 2.0 * (1.0 - mu);
  let window = bwSkyWindow(dir.y);
  let phase = bwAirPhase(mu);
  let clear = bwAirSky(mu, window);
  var deck = vec4f(clear, 1.0);
  let pixel = 2.0 * g.fwd.w / g.screen.y;
  if (dir.y > 0.0) {
    deck = bwClouds(g.eye.xyz, dir, mu, phase, clear, window, pixel);
  } else if (g.climate.z > 0.0) {
    return bwStormSector(g.eye.xyz, dir, clear).rgb;
  }
  // Squared chord distance is effectively radians squared near the 0.53°
  // solar disc. Filter that edge at one pixel and keep the core in HDR.
  if (g.climate.z > 0.0) { return deck.rgb; }
  let disc = 1.0 - smoothstep(0.0000216 - 0.0047 * pixel, 0.0000216 + 0.0047 * pixel, distanceToSun);
  if (g.climate.y > 0.0) {
    let silver = 0.00025 / (distanceToSun + 0.0016) + 0.000026 / (distanceToSun + 0.000052);
    return deck.rgb + g.sunlight.rgb * (g.sun.w * deck.a * (disc * 5.4 + silver));
  }
  let wing = distanceToSun * (1.0 + 1.45 * bwLowSun());
  let halo = 0.0054 / (wing + 0.0022) + 0.000059 / (distanceToSun + 0.000045);
  return deck.rgb + g.sunlight.rgb * (g.sun.w * deck.a * (disc * 12.0 + halo));
}
`
