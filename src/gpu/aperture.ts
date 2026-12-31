export const aperture = /* wgsl */ `
// xy in view metres, z in fractions of the boom. Sweep the projected
// ellipse up the obstructing column, not up the screen: a roof stays
// attached unless a point directly beneath it would block the subject.
fn bwBlocksWindow(at: vec3f, down: vec3f, center: vec2f, radii: vec2f) -> bool {
  let offset = (at.xy - center * at.z) / radii;
  let c = dot(offset, offset) - at.z * at.z;
  if (c <= 0.0) { return true; }

  // Test the minimum of a*t*t + 2*b*t + c along the vertical segment.
  // Only an interior minimum needs testing besides the two endpoints.
  let stepUV = (down.xy - center * down.z) / radii;
  let a = dot(stepUV, stepUV) - down.z * down.z;
  let b = dot(offset, stepUV) - at.z * down.z;
  return a + 2.0 * b + c <= 0.0 || (b < 0.0 && -b < a && b * b >= a * c);
}

fn foregroundCut(p: vec3f, pixel: vec2f) -> bool {
  let radius = g.focus.w;
  if (radius <= 0.0) { return false; }
  let boom = g.focus.xyz - g.eye.xyz;
  let limit = dot(boom, g.fwd.xyz);
  let depth = dot(p - g.eye.xyz, g.fwd.xyz);
  if (depth >= limit || depth <= 0.0) { return false; }

  // Use the same ray for every layer. Neither the fragment nor the
  // downward sweep may cross the shoulder plane used for picking.
  let ndc = (pixel + g.sampleGrid.xy) * 2.0 / g.screen.xy - 1.0;
  let ray = ndc * vec2f(g.right.w, -1.0) * g.fwd.w;
  let at = vec3f(ray * depth, depth / limit);
  let drop = min(max(p.y, 0.0), (limit - depth) / max(-g.fwd.y, 0.0001));
  let down = -vec3f(g.right.y, g.up.y, g.fwd.y / limit) * drop;

  // The orbit pivots at skull height; a centred witness already frames
  // the torso. Keep the broad part of the opening on the animal.
  let focus = vec2f(dot(boom, g.right.xyz), dot(boom, g.up.xyz));
  let torso = focus - vec2f(0.0, min(0.66 * radius, 1.25 * abs(focus.x)));
  if (bwBlocksWindow(at, down, torso, radius * vec2f(0.72, 1.0))) { return true; }

  // At the shallow orbit stop the reticle can climb independently of
  // the camera. Reserve that narrow lane, not a second body-width cut.
  let lift = 0.5 * limit * g.fwd.w * (1.0 - smoothstep(0.18, 0.22, -g.fwd.y));
  return bwBlocksWindow(at, down, vec2f(0.0, lift), vec2f(0.25 * radius, lift + 0.30 * radius));
}
`
