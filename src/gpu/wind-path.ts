// Same finite core, inflow layer and eyewall as sampleSpout. Look back in
// simulation seconds: a drop crossed the moving column, not its current axis.
// Call only with a live column; outside the four-radius skirt there is no gust.
export const windPath = /* wgsl */ `
fn fxWindSample(p: vec3f, ago: f32) -> vec4f {
  let h = p.y - g.spout.z;
  if (h < -1.0 || h >= 360.0) { return vec4f(0); }
  let q = (p.xz - g.spout.xy - h * g.shear.xy + ago * g.shear.zw) / g.spout.w;
  let r2 = dot(q, q);
  if (r2 >= 16.0) { return vec4f(0); }
  let edge = saturate((r2 - 4.0) / 12.0);
  let skirt = 1.0 - edge * edge * (3.0 - 2.0 * edge);
  let inv = 1.0 / (1.0 + r2);
  let spin = 2.0 * g.cyclone.x * (1.0 - smoothstep(240.0, 360.0, h)) * inv;
  let swirl = spin * skirt;
  let inflow = 0.12 + 0.41 * (1.0 - smoothstep(1.0, 36.0, h));
  let up = (0.19 + 0.5 * r2) * (1.0 - smoothstep(1.1, 5.0, r2)) * smoothstep(0.0, 5.0, h);
  // |r dOmega/dr| in inverse seconds, including the skirt gradient.
  // Solid rotation in the eye carries a puff but doesn't pull it apart.
  let strain = r2 * (2.0 * swirl * inv + spin * edge * (1.0 - edge)) / g.spout.w;
  return vec4f(vec3f(-q.y - inflow * q.x, up, q.x - inflow * q.y) * swirl, strain);
}
fn fxSquall(p: vec3f, ago: f32) -> vec3f {
  return fxWindSample(p, ago).xyz;
}
`
