import { Material } from '../core/scene'

// The sign remains legible after a feed opens. Integrate the masked letter
// area for spill and the indirect solve, never the whole rectangle.
export const signPower = /* wgsl */ `
fn bwFascia(mat: u32, tag: f32) -> bool {
  return mat == ${Material.Paint}u && tag <= -0.5 && tag > -1.0;
}
fn bwPlate(tag: f32) -> u32 {
  return u32(-tag * 128.0) & 31u;
}
fn bwLetterArea(i: u32) -> f32 {
  const density = array<f32, 32>(
    0.183, 0.162, 0.223, 0.184, 0.225, 0.232, 0.176, 0.185,
    0.140, 0.159, 0.228, 0.291, 0.163, 0.165, 0.168, 0.129,
    0.161, 0.131, 0.186, 0.153, 0.109, 0.174, 0.191, 0.182,
    0.249, 0.239, 0.221, 0.309, 0.204, 0.267, 0.217, 0.169);
  return density[i];
}
fn bwLetterLight(tag: f32, voltage: f32, enamel: vec3f) -> vec3f {
  if (tag <= -0.75 || voltage <= 0.0) { return vec3f(0.0); }
  let i = bwPlate(tag);
  let stock = fract(f32(i) * 0.417 + 0.15);
  let twilight = dot(g.climate.yzw, vec3f(3.2, 0.59, 1.29));
  let white = mix(vec3f(1, 0.66, 0.32), vec3f(0.65, 0.84, 1), stock);
  return (white + 1.75 * enamel) * (twilight * bwBallast(voltage, stock));
}
`

export const signSurface = /* wgsl */ `
fn bwLightbox(uv: vec2f, inks: vec3f, tag: f32, voltage: f32) -> BwFinish {
  let span = bwFace.span;
  let frame = vec3f(0.064, 0.061, 0.057);
  if (min(span.x, span.y) < 0.17) {
    return BwFinish(frame, 0.41, 0.67, vec3f(0.0), vec2f(0.0));
  }
  let i = bwPlate(tag);
  let corner = vec2f(f32(i & 1u) * 256.0, f32((i >> 1u) & 7u) * 64.0);
  let ink = vec2f(240, 48);
  let sheet = (corner + 8.0 + vec2f(uv.x, 1.0 - uv.y) * ink) / 512.0;
  let footprint = bwFace.pixel * ink;
  let major = max(1.0, max(footprint.x, footprint.y));
  let lod = log2(major);
  let close = 1.0 - smoothstep(2.7, 4.35, lod);
  let bank = i >> 4u;
  var stencil = bwLetterArea(i);
  var dirt = 0.0;
  var bevel = vec2f(0);
  if (close > 0.0) {
    // Across a blade or a receding wagon, a square mip erases both axes
    // of the type. Split just the longer footprint. Four spare texels
    // plus the mip-3 half kernel fit inside the 8 texel bleed.
    let minor = max(1.0, min(footprint.x, footprint.y));
    let split = smoothstep(1.65, 2.45, lod) * saturate(1.9 - 2.0 * minor / major);
    let axis = select(vec2f(0, 1), vec2f(1, 0), footprint.x > footprint.y);
    let step = major / 512.0;
    let offset = axis * min(4.0 / 512.0, 0.25 * step * split);
    let mip = min(3.0, log2(major * (1.0 - 0.5 * split)));
    var print = textureSampleLevel(maps, tileSampler, sheet - offset, 10, mip).rgb;
    if (split > 0.0) {
      print = 0.5 * (print + textureSampleLevel(maps, tileSampler, sheet + offset, 10, mip).rgb);
    } else if (lod < 1.65) {
      // The raised edge is 1.6 mm, not a fixed fraction of letter size.
      let right = textureSampleLevel(maps, tileSampler, sheet + vec2f(step, 0), 10, lod)[bank];
      let up = textureSampleLevel(maps, tileSampler, sheet - vec2f(0, step), 10, lod)[bank];
      let slope = min(vec2f(0.22), 0.0016 * ink / (span * major));
      bevel = (vec2f(print[bank]) - vec2f(right, up)) * slope * (1.0 - smoothstep(0.5, 1.65, lod));
    }
    stencil = mix(stencil, print[bank], close);
    dirt = close * (print.b - 0.55);
  }
  // Rolled tin over a rubber seal. Integrate the return along its own
  // normal so the short ends do not blur the long edge at a raking angle.
  let q = min(uv, 1.0 - uv) * span;
  let pixel = bwFace.pixel * span;
  let side = q.x < q.y;
  let d = min(q.x, q.y);
  let width = select(pixel.y, pixel.x, side);
  let lip = bwBand(d, 0.013, width) * close;
  let seal = bwToolJoint(d - 0.015, width, 0.006) * close;
  let across = select(vec2f(0, 1), vec2f(1, 0), side) * sign(0.5 - uv);
  bevel = bevel * (1.0 - lip) + across * (0.29 * seal.y);
  let soiled = 0.91 + dirt - 0.24 * smoothstep(0.8, 1.0, uv.y) * close;
  let carbon = bwCarbon(inks);
  let lettering = mix(inks, vec3f(0.84, 0.81, 0.71), stencil * (1.0 - 0.83 * carbon)) * soiled;
  let lamp = bwLetterLight(tag, voltage, inks) * (stencil * soiled * (1.0 - lip));
  let gloss = mix(0.47 - 0.18 * stencil + 0.46 * dirt, 0.74, carbon);
  return BwFinish(mix(lettering, frame, lip) * (1.0 - 0.72 * seal.x),
                  mix(gloss, 0.38, lip) + 0.26 * seal.x, lip * 0.64, lamp, bevel);
}
`
