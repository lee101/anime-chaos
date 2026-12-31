// BC7 mode 6 for opaque skin albedo. One invocation fits a 4x4 block; inputs
// are the original code values, *not* linear samples from the sRGB view.
const encode = /* wgsl */ `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> blocks: array<vec4u>;
@group(0) @binding(2) var<uniform> firstRow: u32;

@compute @workgroup_size(8, 8)
fn pack(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(image);
  let origin = id.xy * 4u + vec2u(0, firstRow);
  if (any(origin >= size)) { return; }
  var pixels: array<vec3f, 16>;
  var sum = vec3f(0);
  var squares = vec3f(0);
  var crossTerms = vec3f(0);
  for (var i = 0u; i < 16u; i++) {
    let xy = min(origin + vec2u(i & 3u, i >> 2u), size - 1u);
    let c = round(textureLoad(image, xy, 0).rgb * 255.0);
    pixels[i] = c;
    sum += c;
    squares += c * c;
    crossTerms += c * c.yzx;
  }

  // Seed power iteration with the most variable channel. Unlike the RGB
  // bounding-box diagonal this also tracks opposing colour gradients.
  let mean = sum / 16.0;
  let v = squares - mean * sum;
  let t = crossTerms - mean * sum.yzx;
  let covariance = mat3x3f(v.x,t.x,t.z, t.x,v.y,t.y, t.z,t.y,v.z);
  var axis = select(covariance[0], covariance[1], v.y > v.x);
  axis = select(axis, covariance[2], v.z > max(v.x, v.y));
  axis = covariance * (covariance * axis);
  axis *= inverseSqrt(max(dot(axis, axis), 1.0));
  var lo = 0.0;
  var hi = 0.0;
  for (var i = 0u; i < 16u; i++) {
    let d = dot(pixels[i] - mean, axis);
    lo = min(lo, d);
    hi = max(hi, d);
  }

  // Refine endpoints by least squares against the actual 6-bit BC7 weights.
  var weights = 0.0;
  var weights2 = 0.0;
  var weighted = vec3f(0);
  let scale = 15.0 / max(hi - lo, 0.001);
  for (var i = 0u; i < 16u; i++) {
    let k = round((dot(pixels[i] - mean, axis) - lo) * scale);
    let w = round(k * (64.0 / 15.0));
    weights += w;
    weights2 += w*w;
    weighted += pixels[i]*w;
  }
  let avg = weights / 16.0;
  let slope = (weighted - sum*avg) / max(weights2 - weights*avg, 1.0);
  // Both shared p-bits are 1 for exact opaque alpha. Break ties in
  // opposite directions so flat, even RGB values can interpolate exactly.
  let a = clamp(ceil((mean - slope*avg)*0.5) - 1.0, vec3f(0), vec3f(127));
  let b = clamp(floor((mean + slope*(64.0 - avg))*0.5), vec3f(0), vec3f(127));
  let start = a*2.0 + 1.0;
  let delta = (b-a)*2.0;
  let project = delta * (15.0 / max(dot(delta,delta), 1.0));
  var indices = vec2u(0);
  for (var i = 0u; i < 16u; i++) {
    let k = u32(clamp(dot(pixels[i] - start, project) + 0.5, 0.0, 15.0));
    indices[i >> 3u] |= k << ((i & 7u)*4u);
  }
  // Texel zero has only three bits. Orient the endpoints to remove that
  // index's high bit, then insert the second p-bit immediately before it.
  let flip = (indices.x & 8u) != 0u;
  if (flip) { indices = ~indices; }
  let pair = vec3u(select(a,b,flip)) | (vec3u(select(b,a,flip)) << vec3u(7));
  let stride = ((size.x + 63u) >> 6u) * 16u;
  blocks[id.x + id.y*stride] = vec4u(
    0x40u | (pair.r << 7u) | (pair.g << 21u),
    (pair.g >> 11u) | (pair.b << 3u) | 0xfffe0000u,
    1u | ((indices.x & 7u) << 1u) | (indices.x & 0xfffffff0u), indices.y);
}
`

type Packer = (source: GPUTexture) => GPUTexture
const packers = new WeakMap<GPUDevice, Promise<Packer>>()

export function albedoPacker(device: GPUDevice): Promise<Packer> {
  let packer = packers.get(device)
  if (!packer) {
    const module = device.createShaderModule({ label: 'BC7 skin encoder', code: encode })
    packer = device.createComputePipelineAsync({
      label: 'BC7 skin encoder', layout: 'auto', compute: { module, entryPoint: 'pack' },
    }).then((pipeline) => (source) => packAlbedo(device, pipeline, source))
    packers.set(device, packer)
  }
  return packer
}

function packAlbedo(device: GPUDevice, pipeline: GPUComputePipeline, source: GPUTexture): GPUTexture {
  const layout = pipeline.getBindGroupLayout(0)
  const { width, height, mipLevelCount, label } = source
  const texture = device.createTexture({
    label, size: [width, height], mipLevelCount, format: 'bc7-rgba-unorm-srgb',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  // Reuse a single 512-row strip across all mips (2 MiB at 4K instead of
  // 16 MiB). Each uniform binding starts on the device's required boundary.
  const strip = 512
  const alignment = device.limits.minUniformBufferOffsetAlignment
  const offsets = device.createBuffer({
    label: 'Skin strip origins', size: Math.ceil(height / strip) * alignment,
    usage: GPUBufferUsage.UNIFORM, mappedAtCreation: true,
  })
  const buffer = device.createBuffer({
    label: 'Skin blocks', size: Math.ceil(width / 64) * 256 * (Math.min(height, strip) / 4),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  try {
    const origins = new Uint32Array(offsets.getMappedRange())
    for (let row = 0; row < height; row += strip) origins[(row / strip) * (alignment / 4)] = row
    offsets.unmap()
    const encoder = device.createCommandEncoder({ label: `BC7: ${label}` })
    for (let level = 0; level < mipLevelCount; level++) {
      const w = Math.max(1, width >> level)
      const h = Math.max(1, height >> level)
      const view = source.createView({ format: 'rgba8unorm', baseMipLevel: level, mipLevelCount: 1 })
      for (let row = 0; row < h; row += strip) {
        const rows = Math.min(strip, h - row)
        const group = device.createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: view },
            { binding: 1, resource: { buffer } },
            { binding: 2, resource: { buffer: offsets, offset: (row / strip) * alignment, size: 4 } },
          ],
        })
        const pass = encoder.beginComputePass()
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, group)
        pass.dispatchWorkgroups(Math.ceil(w / 32), Math.ceil(rows / 32))
        pass.end()
        // WebGPU copies whole physical blocks even for the 2x2 and 1x1
        // tail. Round the row pitch (but not the copy width) to 256 bytes.
        encoder.copyBufferToTexture(
          { buffer, bytesPerRow: Math.ceil(w / 64) * 256 },
          { texture, mipLevel: level, origin: [0, row] },
          [Math.ceil(w / 4) * 4, Math.ceil(rows / 4) * 4],
        )
      }
    }
    device.queue.submit([encoder.finish()])
    return texture
  } catch (error) {
    texture.destroy()
    throw error
  } finally {
    offsets.destroy()
    buffer.destroy()
  }
}
