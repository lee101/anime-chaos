import { BufferGeometry, SkinnedMesh, type MeshStandardMaterial } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { avatar, isAster } from '../core/heroine'
import type { DrawFrame, HeroMotion, SkinPose } from '../core/scene'
import { AsterRig, ASTER_HEIGHT_SCALE } from '../sim/aster'
import { beat } from '../sim/choreography'
import { ROWS, SECTORS } from '../sim/costume'
import { asterMaterial } from './aster-material'
import { crest, seals } from './crest'
import { globals, sceneTargets, type Stage } from './frame'
import { lighting } from './lighting'
import { texture2D } from './textures'

const attributes = ['position', 'normal', 'color', 'skinIndex', 'skinWeight']
const expressions = [
  'blink',
  'aa',
  'happy',
  'angry',
  'sad',
  ...(isAster ? ['lookLeft', 'lookRight', 'lookUp', 'lookDown'] : []),
]
const formats: GPUVertexFormat[] = [
  'float32x3',
  'float32x3',
  'float32x3',
  'float32x4',
  'float32x4',
  'float32',
]
if (isAster) formats.push('float32x2', 'float32x4')
const stride = 4 * formats.reduce((n, f) => n + (f === 'float32' ? 1 : Number(f.slice(-1))), 0)

function shader(count: number) {
  return (
    globals +
    lighting +
    /* wgsl */ `
struct Avatar {
  bones: array<mat4x4f, ${count}>,
  face: vec4f,
  state: vec4f,
  energy: vec4f,
  ${isAster ? 'gaze: vec4f,' : `pleats: array<vec4f, ${(ROWS * SECTORS) / 4}>,`}
}
struct Expression {
  blink: vec4f, aa: vec4f, happy: vec4f, angry: vec4f, sad: vec4f,
  ${isAster ? 'left: vec4f, right: vec4f, up: vec4f, down: vec4f,' : ''}
}
@group(1) @binding(0) var<uniform> actor: Avatar;
@group(1) @binding(3) var<storage, read> features: array<Expression>;
${
  isAster
    ? `
@group(1) @binding(1) var pigments: texture_2d<f32>;
@group(1) @binding(2) var pigmentFilter: sampler;
`
    : `
fn radius(row: u32, sector: u32) -> f32 {
  if (row == 0u) { return 0.0; }
  let i = (row-1u)*${SECTORS}u + sector % ${SECTORS}u;
  return actor.pleats[i/4u][i%4u];
}
fn cloth(row: u32, phase: f32) -> f32 {
  let k = u32(phase);
  return mix(radius(row,k), radius(row,k+1u), fract(phase));
}
`
}
struct Surface {
  @builtin(position) clip: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) color: vec3f,
  @location(3) uv: vec2f,
  @location(4) finish: vec4f,
}
@vertex fn animate(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) color: vec3f,
  @location(3) joints: vec4f, @location(4) w: vec4f, @location(5) row: f32
  ${isAster ? ', @location(6) uv: vec2f, @location(7) finish: vec4f' : ''}) -> Surface {
  let j = vec4u(joints);
  let m = actor.bones[j.x]*w.x + actor.bones[j.y]*w.y + actor.bones[j.z]*w.z + actor.bones[j.w]*w.w;
  let f = actor.face;
  var bind = p;
  if (row >= 0.0) {
    let e = features[u32(row)];
    bind += e.blink.xyz*f.x + e.aa.xyz*f.y + e.happy.xyz*f.z + e.angry.xyz*f.w + e.sad.xyz*actor.state.x;
    ${isAster ? 'bind += e.left.xyz*actor.gaze.x + e.right.xyz*actor.gaze.y + e.up.xyz*actor.gaze.z + e.down.xyz*actor.gaze.w;' : ''}
  }
  let sway = actor.state.z;
  var normal = n;
  ${isAster ? '' : 'let uv = vec2f(0.0); let finish = vec4f(0.0,0.64,0.0,0.0);'}
  ${
    isAster
      ? ''
      : `if ((j.x == 0u || j.x >= 31u) && p.y < 1.125 && length(p.xz) > 0.12) {
    let hem = saturate((1.125-p.y)/0.38);
    let phase = (atan2(p.x,p.z)/6.2831853+1.0)*${SECTORS}.0;
    let row = hem*${ROWS}.0;
    let lo = min(u32(row),${ROWS - 1}u);
    let a = cloth(lo,phase);
    let b = cloth(lo+1u,phase);
    let displacement = mix(a,b,row-f32(lo));
    let twist = hem * sway;
    let rotation = mat2x2f(cos(twist),sin(twist),-sin(twist),cos(twist));
    let rotated = rotation * p.xz;
    let radial = rotated + normalize(rotated)*displacement;
    let rise = 0.53*displacement + 1.65*displacement*displacement;
    bind = vec3f(radial.x, bind.y+rise, radial.y);
    let rn = rotation * n.xz;
    normal = vec3f(rn.x, n.y + (b-a)*7.0, rn.y);
  }`
  }
  let world = m * vec4f(bind, 1);
  ${
    isAster
      ? `
  // Cofactors give the inverse-transpose direction without a matrix
  // inverse. Arm and leg volume correctives use non-uniform scales.
  let a=m[0].xyz;
  let b=m[1].xyz;
  let d=m[2].xyz;
  let shading = mat3x3f(cross(b,d),cross(d,a),cross(a,b))*normal;
  `
      : 'let shading = (m * vec4f(normal, 0)).xyz;'
  }
  return Surface(g.vp * world, world.xyz, normalize(shading), color, uv, finish);
}
fn shade(s: Surface) -> BwScene {
  let n = normalize(s.n);
  let rim = pow(1.0 - saturate(abs(dot(n, normalize(g.eye.xyz - s.p)))), 3.0);
  var c = s.color;
  ${isAster ? 'c *= textureSample(pigments, pigmentFilter, s.uv).rgb;' : ''}
  let dye = actor.state.y;
  if (dye > 0.0 && ${isAster ? 'round(s.finish.x) == 6.0 && c.r > 4.0*c.g' : 'c.b > c.g * 1.12 && c.r > c.g * 1.3'}) {
    let pigment = select(vec3f(1,0.2,0.08),select(vec3f(0.15,0.68,1),vec3f(0.55,0.2,1),dye>2.5),dye>1.5);
    c = mix(c, pigment * max(c.r,c.b), 0.82);
  }
  let band = smoothstep(-0.08, 0.06, dot(n, g.sun.xyz));
  let glow = actor.energy.rgb * actor.energy.w * (0.03 + rim);
  ${
    isAster
      ? asterMaterial
      : 'return pbr(s.p, n, c * (0.64 + 0.36*band), 0.64, 0.0, c*0.34 + glow);'
  }
}
@fragment fn main(s: Surface) -> BwScene { return shade(s); }
@fragment fn mirror(s: Surface) -> @location(0) vec4f {
  if (s.p.y < g.tide.x) { discard; }
  return bwMirror(shade(s), s.p);
}
`
  )
}

function animate(mesh: SkinnedMesh, motion: HeroMotion, t: number, charge: number, rig?: AsterRig) {
  const { x, y, z, yaw, speed, stride, move, progress, grip, fallen } = motion
  const walk = Math.min(1, speed / 8)
  const swing = Math.sin(stride) * walk
  const breath = Math.sin(t * 2.1)
  const hit = Math.sin(Math.PI * Math.min(progress, 1))
  const sweep = rig ? beat(move, progress).sweep : move === 'tail' ? Math.PI * 2 * progress : 0
  const slam = move === 'smash' || move === 'bite' ? hit : 0
  const shout = move === 'roar' ? hit : 0
  const stomp = move === 'stomp' ? Math.sin(Math.PI * Math.min(1, progress * 1.8)) : 0
  const root = mesh.parent!
  root.position.set(x, y + (fallen && !rig ? 10 : 0), z)
  root.rotation.set(fallen && !rig ? -Math.PI / 2 : 0, Math.PI - yaw + sweep, 0, 'YXZ')
  root.scale.setScalar(rig ? ASTER_HEIGHT_SCALE : 34)
  if (rig) {
    const face = rig.pose(motion, t, charge)
    root.updateMatrixWorld(true)
    mesh.skeleton.update()
    return face
  }
  const joint = (name: string) => mesh.skeleton.getBoneByName(name)!
  const hips = joint('hips')
  const cloth = motion.costume
  joint('Journal0').rotation.set(cloth?.journal ?? 0, 0, (cloth?.skirt ?? 0) * 0.5)
  joint('Ribbon0').rotation.set(cloth?.ribbon ?? -0.03 * breath, 0, (cloth?.skirt ?? 0) * 0.3)
  for (const name of ['TailL', 'TailR']) {
    const angles = name === 'TailL' ? cloth?.left : cloth?.right
    for (let i = 0; i < 3; i++) {
      const breeze = 0.018 * Math.sin(t * 1.8 - i * 0.48 + (name === 'TailL' ? 0 : 0.6))
      joint(name + i).rotation.set(angles?.[2 * i] ?? 0, 0, (angles?.[2 * i + 1] ?? 0) + breeze)
    }
  }
  hips.position.y = 1.055 - 0.036 * swing * swing + 0.006 * breath - 0.09 * slam
  hips.rotation.set(0, swing * 0.11, 0.038 * swing)
  joint('spine').rotation.set(0.08 * walk + 0.36 * slam - 0.12 * shout, -0.21 * swing, 0)
  joint('head').rotation.set(
    -0.025 * breath - 0.23 * shout,
    0.12 * swing + 0.09 * Math.sin(t),
    0.04 * breath,
  )
  for (const side of [1, -1]) {
    const limb = side === 1 ? 'left' : 'right'
    const punch = move === limb ? hit : 0
    const raise = Math.max(punch, slam, grip ? 0.88 : charge, shout)
    const lift = side === 1 ? stomp : 0
    const knee = Math.max(0, side * Math.cos(stride)) * walk * 0.49 + lift * 0.94 + slam * 0.48
    joint(limb + 'UpperLeg').rotation.set(
      -side * swing * 0.39 - knee * 0.55 - lift * 0.45,
      0,
      side * 0.065,
    )
    joint(limb + 'LowerLeg').rotation.x = knee
    joint(limb + 'Foot').rotation.x = side * swing * 0.25 - knee * 0.45
    joint(limb + 'UpperArm').rotation.set(
      side * swing * 0.4 - 1.55 * raise,
      -side * 0.12 * raise,
      -side * (1.32 - 0.045 * breath - 0.85 * shout),
      'XYZ',
    )
    joint(limb + 'LowerArm').rotation.y = -side * (0.22 + 0.25 * walk + 0.35 * charge) * (1 - punch)
  }
  root.updateMatrixWorld(true)
  mesh.skeleton.update()
  return [
    Math.max(0, 1 - Math.abs((t % 3.7) - 3.45) * 11),
    Math.max(shout, charge * 0.78),
    motion.showroom ? 0.68 : 0,
    Math.max(hit, charge),
    Number(fallen),
  ]
}

export class Hero {
  private constructor(
    private stage: Stage,
    private mesh: SkinnedMesh,
    private pipelines: GPURenderPipeline[],
    private vertices: GPUBuffer,
    private indices: GPUBuffer,
    private features: GPUBuffer,
    private uniform: GPUBuffer,
    private group: GPUBindGroup,
    private data: Float32Array<ArrayBuffer>,
    private atlas?: GPUTexture,
    private rig?: AsterRig,
  ) {}

  static async create(stage: Stage) {
    const { device } = stage
    const { scene } = await new GLTFLoader().loadAsync(avatar.file)
    const mesh = scene.children.find((node): node is SkinnedMesh => node instanceof SkinnedMesh)
    if (!mesh || !mesh.geometry.index) throw new Error('Expected an indexed avatar')
    const geo = mesh.geometry
    // Keep facial deltas sparse, including on the GPU. Hair, cloth and body
    // vertices do not need to fetch nine all-zero expression attributes.
    const shapes = expressions.map(
      (name) => geo.morphAttributes.position![mesh.morphTargetDictionary![name]],
    )
    const rows = new Float32Array(geo.attributes.position.count).fill(-1)
    const deltas: number[] = []
    for (let i = 0; i < rows.length; i++) {
      if (!shapes.some((shape) => shape.getX(i) || shape.getY(i) || shape.getZ(i))) continue
      rows[i] = deltas.length / (4 * shapes.length)
      for (const shape of shapes) deltas.push(shape.getX(i), shape.getY(i), shape.getZ(i), 0)
    }
    const fields = [
      ...attributes.map((name) => geo.getAttribute(name)),
      { itemSize: 1, count: rows.length, getComponent: (i: number) => rows[i] },
      ...(isAster ? [geo.getAttribute('uv'), geo.getAttribute('_aster')] : []),
    ]
    const packed = new Float32Array((geo.attributes.position.count * stride) / 4)
    let offset = 0
    const layoutAttributes = fields.map((field, shaderLocation) => {
      const start = offset
      for (let i = 0; i < field.count; i++) {
        for (let k = 0; k < field.itemSize; k++)
          packed[(i * stride) / 4 + start + k] = field.getComponent(i, k)
      }
      offset += field.itemSize
      return { shaderLocation, offset: start * 4, format: formats[shaderLocation] }
    })
    const count = mesh.skeleton.bones.length
    const module = device.createShaderModule({ code: shader(count), label: avatar.name })
    const textureBindings: GPUBindGroupLayoutEntry[] = isAster
      ? [
          { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
          { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        ]
      : []
    const bind = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        ...textureBindings,
      ],
    })
    const layout = device.createPipelineLayout({ bindGroupLayouts: [stage.layout, bind] })
    const pipelines = await Promise.all(
      ['main', 'mirror', 'shadow'].map((name) =>
        device.createRenderPipelineAsync({
          label: avatar.name + ' ' + name,
          layout,
          vertex: {
            module,
            entryPoint: 'animate',
            buffers: [{ arrayStride: stride, attributes: layoutAttributes }],
          },
          fragment:
            name === 'shadow'
              ? undefined
              : {
                  module,
                  entryPoint: name,
                  constants: name === 'mirror' ? { bwPlanar: 1 } : {},
                  targets: name === 'main' ? sceneTargets : [{ format: 'rgba16float' }],
                },
          depthStencil: {
            format: 'depth32float',
            depthWriteEnabled: true,
            depthCompare: 'less',
            depthBias: name === 'shadow' ? 2 : 0,
            depthBiasSlopeScale: name === 'shadow' ? 1.2 : 0,
          },
        }),
      ),
    )
    const data = new Float32Array(count * 16 + 12 + (isAster ? 4 : ROWS * SECTORS))
    const index = new Uint32Array(mesh.geometry.index.array)
    const buffer = (size: number, usage: number) =>
      device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST })
    const vertices = buffer(packed.byteLength, GPUBufferUsage.VERTEX)
    const indices = buffer(index.byteLength, GPUBufferUsage.INDEX)
    const features = buffer(deltas.length * 4, GPUBufferUsage.STORAGE)
    const uniform = buffer(data.byteLength, GPUBufferUsage.UNIFORM)
    device.queue.writeBuffer(vertices, 0, packed)
    device.queue.writeBuffer(indices, 0, index)
    device.queue.writeBuffer(features, 0, new Float32Array(deltas))
    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 3, resource: { buffer: features } },
    ]
    let atlas: GPUTexture | undefined
    if (isAster) {
      const material = mesh.material as MeshStandardMaterial
      const bitmap = material.map?.image as ImageBitmap
      if (!bitmap) throw new Error('Missing Aster material atlas')
      atlas = await texture2D(device, avatar.name, true, bitmap)
      const sampler = device.createSampler({
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
        maxAnisotropy: 4,
        lodMaxClamp: 4,
      })
      entries.push({ binding: 1, resource: atlas.createView() }, { binding: 2, resource: sampler })
      ;(material.roughnessMap?.image as ImageBitmap | undefined)?.close()
    }
    const group = device.createBindGroup({
      layout: bind,
      entries,
    })
    mesh.geometry = new BufferGeometry()
    mesh.material = []
    return new Hero(
      stage,
      mesh,
      pipelines,
      vertices,
      indices,
      features,
      uniform,
      group,
      data,
      atlas,
      isAster ? new AsterRig(mesh) : undefined,
    )
  }

  prepare(pose: SkinPose | null, hide: number, time: number) {
    if (!pose?.hero) return null
    const charge = pose.hero.showroom ? 0 : pose.charge
    const face = animate(this.mesh, pose.hero, time, charge, this.rig)
    const rgb = pose.color
    this.data.set(this.mesh.skeleton.boneMatrices!)
    const offset = this.mesh.skeleton.bones.length * 16
    const sway = 0.022 * Math.sin(2.7 * time) + (pose.hero.costume?.skirt ?? 0)
    this.data.set(
      [
        face[0],
        face[1],
        face[2],
        face[3],
        face[4],
        hide,
        sway,
        pose.hero.showroom ? 1 : 0,
        ((rgb >> 16) & 255) / 255,
        ((rgb >> 8) & 255) / 255,
        (rgb & 255) / 255,
        charge * 1.8 + 0.08,
      ],
      offset,
    )
    if (isAster) this.data.set(face.slice(5), offset + 12)
    else if (pose.hero.costume) this.data.set(pose.hero.costume.pleats, offset + 12)
    else this.data.fill(0, offset + 12)
    this.stage.device.queue.writeBuffer(this.uniform, 0, this.data)
    this.stage.stats.uploadBytes += this.data.byteLength
    return this.group
  }

  draw(pass: GPURenderPassEncoder, view: number, group: GPUBindGroup) {
    pass.setPipeline(this.pipelines[view === 0 ? 0 : view === 4 ? 1 : 2])
    pass.setBindGroup(1, group)
    pass.setVertexBuffer(0, this.vertices)
    pass.setIndexBuffer(this.indices, 'uint32')
    const count = this.indices.size / 4
    pass.drawIndexed(count)
    this.stage.stats.drawCalls++
    this.stage.stats.instances++
    this.stage.stats.triangles += count / 3
  }

  illuminate(frame: DrawFrame) {
    const { skin, camera, lights, time } = frame
    if (!this.rig || !skin?.hero) return
    const { signature, focus } = skin.hero
    if (signature) {
      const centers = seals(
        signature,
        this.rig.palm('left'),
        this.rig.palm('right'),
        time,
        camera.yaw,
      )
      for (const p of centers) {
        const energy = signature === 'caldera' ? 3.6 : 5.4
        lights.add(p.x, p.y, p.z, 23, skin.color, energy * (1 + 0.08 * Math.sin(3 * time)))
      }
    } else if (focus && skin.charge > 0.05) {
      for (const side of ['left', 'right'] as const) {
        const p = this.rig.palm(side)
        lights.add(p.x, p.y, p.z, 11, skin.color, 2.25 * skin.charge)
      }
    }
  }

  cast(frame: DrawFrame) {
    if (this.rig && frame.skin?.hero?.signature) {
      crest(frame, this.rig.palm('left'), this.rig.palm('right'))
    }
    if (frame.skin?.hero?.focus) this.rig?.cast(frame.beams, frame.skin, frame.time)
  }

  destroy() {
    this.atlas?.destroy()
    this.vertices.destroy()
    this.indices.destroy()
    this.features.destroy()
    this.uniform.destroy()
  }
}
