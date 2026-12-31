// geoShelter reserves rows 0, 1 and 255 for the night practicals. At
// other times the two outer rows hold a 64² depth/pigment survey of
// sun-exposed decks. Same clear, world lock and lifetime as the cover.
export const donorGrid = /* wgsl */ `
fn bwDeckWord(c: vec2u) -> u32 {
  let i = c.x + 64u * c.y;
  return (i & 255u) + select(0u, 65280u, (i & 256u) != 0u) + (i >> 9u) * 65536u;
}
`

export const donorSurvey = donorGrid + /* wgsl */ `
// A deck carries only its exposed skin. Reject an overlying roof rather
// than borrowing its colour in a room below. The structural top is the
// first free bit, up to 42.5 cm above the actual surface.
fn bwDeckTint(c: vec2u, y: f32) -> vec4f {
  let word = bwCover[bwDeckWord(c)];
  let height = f32(word >> 18u) * (1.0 / 128.0) - 2.0;
  let valid = select(0.0, 1.0 - smoothstep(0.33, 0.65, abs(y - 0.18 - height)), word != 0u);
  let rgb = vec3u(word, word >> 6u, word >> 12u) & vec3u(63u);
  return vec4f(vec3f(rgb) * (1.0 / 63.0), 1.0) * valid;
}
`
