// One fixed reduction, independent of display size. The iris tracks scene
// values over time, never the scatter pyramid or display-encoded pixels.
export const meter = /* wgsl */ `
struct Iris {
  exposure: f32,
  stops: f32,
  eye: vec4f,
  view: vec4f,
}
@group(1) @binding(0) var negative: texture_2d<f32>;
@group(1) @binding(1) var<storage, read_write> iris: Iris;
var<workgroup> readings: array<vec2f, 256>;

@compute @workgroup_size(16, 16)
fn adapt(@builtin(local_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  // The weather presets place diffuse grey at different levels on the
  // negative. Don't try to turn a moonlit harbour into an afternoon street.
  let weather = g.climate.yzw;
  let greyEV = -2.45 - dot(weather, vec3f(3.13, 2.35, 0.98));
  let scale = g.up.w * exp2(-greyEV);
  var sum = vec2f(0.0);
  for (var y = 0u; y < 48u; y += 16u) {
    for (var x = 0u; x < 64u; x += 16u) {
      // Stagger rows and columns to avoid locking onto repeating windows.
      // Sample individual texels, not averages contaminated by hot neighbours.
      let cell = vec2f(id.xy + vec2u(x, y));
      let offset = 0.125 + 0.75 * fract(cell.yx * vec2f(0.618034, 0.414214));
      let uv = (cell + offset) / vec2f(64.0, 48.0);
      let hdr = textureLoad(negative, vec2i(uv * g.screen.xy), 0);
      let rgb = hdr.rgb * scale;
      let luminance = dot(rgb, vec3f(0.2126, 0.7152, 0.0722));
      // Reject the peak channel too: even a saturated beam can have a
      // modest photopic luminance. Alpha is transmission through the air.
      let peak = max(rgb.r, max(rgb.g, rgb.b));
      let clear = smoothstep(0.62, 1.0, hdr.a) * (1.0 - smoothstep(4.0, 10.0, peak));
      // The sky line, foreground feet and hot edge of a building carry
      // less metering weight than the working area around the sight.
      let d = (uv - vec2f(0.5, 0.53)) * vec2f(1.14, 1.0);
      let weight = clear * (0.25 + 0.75 / (1.0 + 8.0 * dot(d, d)));
      sum += weight * vec2f(log2(clamp(luminance, 0.09, 5.0)), 1.0);
    }
  }
  readings[lane] = sum;
  for (var span = 128u; span > 0u; span >>= 1u) {
    workgroupBarrier();
    if (lane < span) { readings[lane] += readings[lane + span]; }
  }
  if (lane != 0u) { return; }

  let total = readings[0];
  let errorEV = -total.x / max(total.y, 1.0);
  let response = 0.49 - dot(weather, vec3f(0.19, 0.23, 0.10));
  let limit = vec2f(0.32, 0.50) - weather.x * vec2f(0.17, 0.12)
            - weather.y * vec2f(0.14, 0.28) - weather.z * vec2f(0.10, 0.08);
  let desired = clamp(errorEV * response, -limit.x, limit.y);
  // Freeze the pupil during a blast or storm discharge (the cloud key
  // rests at 0.48), and when smoke leaves too little of the scene to judge.
  let flash = g.screen.z > 0.025 || (g.climate.z > 0.0 && g.sun.w > 0.51);
  let trust = select(smoothstep(255.0, 910.0, total.y), 0.0, flash);
  let dt = g.eye.w - iris.eye.w;
  let travel = g.eye.xyz - iris.eye.xyz;
  let cut = iris.exposure == 0.0 || dt < 0.0 || dt > 0.5 || dot(travel, travel) > 400.0
         || dot(g.fwd.xyz, iris.view.xyz) < 0.966 || abs(g.fwd.w - iris.view.w) > 0.08;
  var ev = iris.stops;
  if (cut) {
    ev = desired * trust;
  } else if (dt > 0.0) {
    // Half-lives in simulation seconds. Close faster than opening, with a
    // slew limit for dropped frames and a small dead band for moving detail.
    let change = desired - ev;
    let halfLife = select(0.62, 0.24, change < 0.0);
    let stepEV = sign(change) * max(0.0, abs(change) - 0.012) * (1.0 - exp2(-dt / halfLife));
    ev += trust * clamp(stepEV, -0.8 * dt, 0.46 * dt);
  }
  iris = Iris(g.up.w * exp2(ev), ev, g.eye, g.fwd);
}
`
