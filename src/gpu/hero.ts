import { SkinnedMesh } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { HeroMotion, SkinPose } from '../core/scene'
import { ROWS, SECTORS } from '../sim/costume'
import { globals, sceneTargets, type Stage } from './frame'
import { lighting } from './lighting'

const attributes = ['position', 'normal', 'color', 'skinIndex', 'skinWeight']
const expressions = ['blink', 'aa', 'happy', 'angry', 'sad']
const formats: GPUVertexFormat[] = [...attributes, ...expressions].map((_, i) =>
  i === 3 || i === 4 ? 'float32x4' : 'float32x3',
)
const stride = 4 * formats.reduce((n, f) => n + (f === 'float32x4' ? 4 : 3), 0)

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
  pleats: array<vec4f, ${ROWS * SECTORS / 4}>,
}
@group(1) @binding(0) var<uniform> actor: Avatar;
fn radius(row: u32, sector: u32) -> f32 {
  if (row == 0u) { return 0.0; }
  let i = (row-1u)*${SECTORS}u + sector % ${SECTORS}u;
  return actor.pleats[i/4u][i%4u];
}
fn cloth(row: u32, phase: f32) -> f32 {
  let k = u32(phase);
  return mix(radius(row,k), radius(row,k+1u), fract(phase));
}
struct Surface {
  @builtin(position) clip: vec4f,
  @location(0) p: vec3f,
  @location(1) n: vec3f,
  @location(2) color: vec3f,
}
@vertex fn animate(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) color: vec3f,
  @location(3) joints: vec4f, @location(4) w: vec4f, @location(5) blink: vec3f,
  @location(6) aa: vec3f, @location(7) happy: vec3f, @location(8) angry: vec3f,
  @location(9) sad: vec3f) -> Surface {
  let j = vec4u(joints);
  let m = actor.bones[j.x]*w.x + actor.bones[j.y]*w.y + actor.bones[j.z]*w.z + actor.bones[j.w]*w.w;
  let f = actor.face;
  var bind = p + blink*f.x + aa*f.y + happy*f.z + angry*f.w + sad*actor.state.x;
  let sway = actor.state.z;
  var normal = n;
  if ((j.x == 0u || j.x >= 31u) && p.y < 1.125 && length(p.xz) > 0.12) {
    let hem = saturate((1.125-p.y)/0.38);
    let phase = (atan2(p.x,p.z)/6.2831853+1.0)*${SECTORS}.0;
    let row = hem*${ROWS}.0;
    let lo = min(u32(row),${ROWS-1}u);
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
  }
  let world = m * vec4f(bind, 1);
  return Surface(g.vp * world, world.xyz, normalize((m * vec4f(normal, 0)).xyz), color);
}
fn shade(s: Surface) -> BwScene {
  let n = normalize(s.n);
  let rim = pow(1.0 - saturate(abs(dot(n, normalize(g.eye.xyz - s.p)))), 3.0);
  var c = s.color;
  let dye = actor.state.y;
  if (dye > 0.0 && c.b > c.g * 1.12 && c.r > c.g * 1.3) {
    let pigment = select(vec3f(1,0.2,0.08),select(vec3f(0.15,0.68,1),vec3f(0.55,0.2,1),dye>2.5),dye>1.5);
    c = mix(c, pigment * max(c.r,c.b), 0.82);
  }
  let band = smoothstep(-0.08, 0.06, dot(n, g.sun.xyz));
  let glow = actor.energy.rgb * actor.energy.w * (0.03 + rim);
  return pbr(s.p, n, c * (0.64 + 0.36*band), 0.64, 0.0, c*0.34 + glow);
}
@fragment fn main(s: Surface) -> BwScene { return shade(s); }
@fragment fn mirror(s: Surface) -> @location(0) vec4f {
  if (s.p.y < g.tide.x) { discard; }
  return bwMirror(shade(s), s.p);
}
`
  )
}

function animate(mesh: SkinnedMesh, motion: HeroMotion, t: number, charge: number) {
  const { x, y, z, yaw, speed, stride, move, progress, grip, fallen } = motion
  const walk = Math.min(1, speed / 8)
  const swing = Math.sin(stride) * walk
  const breath = Math.sin(t * 2.1)
  const hit = Math.sin(Math.PI * Math.min(progress, 1))
  const sweep = move === 'tail' ? Math.PI * 2 * progress : 0
  const slam = move === 'smash' || move === 'bite' ? hit : 0
  const shout = move === 'roar' ? hit : 0
  const stomp = move === 'stomp' ? Math.sin(Math.PI * Math.min(1, progress * 1.8)) : 0
  const root = mesh.parent!
  root.position.set(x, y + (fallen ? 10 : 0), z)
  root.rotation.set(fallen ? -Math.PI / 2 : 0, Math.PI - yaw + sweep, 0, 'YXZ')
  root.scale.setScalar(34)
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
  joint('head').rotation.set(-0.025 * breath - 0.23 * shout, 0.12 * swing + 0.09 * Math.sin(t), 0.04 * breath)
  for (const side of [1, -1]) {
    const limb = side === 1 ? 'left' : 'right'
    const punch = move === limb ? hit : 0
    const raise = Math.max(punch, slam, grip ? 0.88 : charge, shout)
    const lift = side === 1 ? stomp : 0
    const knee = Math.max(0, side * Math.cos(stride)) * walk * 0.49 + lift * 0.94 + slam * 0.48
    joint(limb + 'UpperLeg').rotation.set(-side * swing * 0.39 - knee * 0.55 - lift * 0.45, 0, side * 0.065)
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
    private uniform: GPUBuffer,
    private group: GPUBindGroup,
    private data: Float32Array<ArrayBuffer>,
  ) {}

  static async create(stage: Stage) {
    const { device } = stage
    const { scene } = await new GLTFLoader().loadAsync('/hero.vrm')
    const mesh = scene.children.find((node): node is SkinnedMesh => node instanceof SkinnedMesh)
    if (!mesh || !mesh.geometry.index) throw new Error('Expected an indexed Netwrck avatar')
    const geo = mesh.geometry
    const fields = [
      ...attributes.map((name) => geo.getAttribute(name)),
      ...expressions.map((name) => geo.morphAttributes.position![mesh.morphTargetDictionary![name]]),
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
    const module = device.createShaderModule({ code: shader(count), label: 'Mio' })
    const bind = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }],
    })
    const layout = device.createPipelineLayout({ bindGroupLayouts: [stage.layout, bind] })
    const pipelines = await Promise.all(
      ['main', 'mirror', 'shadow'].map((name) =>
        device.createRenderPipelineAsync({
          label: 'Mio ' + name,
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
    const data = new Float32Array(count * 16 + 12 + ROWS * SECTORS)
    const index = new Uint32Array(mesh.geometry.index.array)
    const buffer = (size: number, usage: number) =>
      device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST })
    const vertices = buffer(packed.byteLength, GPUBufferUsage.VERTEX)
    const indices = buffer(index.byteLength, GPUBufferUsage.INDEX)
    const uniform = buffer(data.byteLength, GPUBufferUsage.UNIFORM)
    device.queue.writeBuffer(vertices, 0, packed)
    device.queue.writeBuffer(indices, 0, index)
    const group = device.createBindGroup({
      layout: bind,
      entries: [{ binding: 0, resource: { buffer: uniform } }],
    })
    return new Hero(stage, mesh, pipelines, vertices, indices, uniform, group, data)
  }

  prepare(pose: SkinPose | null, hide: number, time: number) {
    if (!pose?.hero) return null
    const charge = pose.hero.showroom ? 0 : pose.charge
    const face = animate(this.mesh, pose.hero, time, charge)
    const rgb = pose.color
    this.data.set(this.mesh.skeleton.boneMatrices!)
    const offset = this.mesh.skeleton.bones.length * 16
    const sway = 0.022 * Math.sin(2.7 * time) + (pose.hero.costume?.skirt ?? 0)
    this.data.set(
      [
        ...face,
        hide,
        sway,
        0,
        ((rgb >> 16) & 255) / 255,
        ((rgb >> 8) & 255) / 255,
        (rgb & 255) / 255,
        charge * 1.8 + 0.08,
      ],
      offset,
    )
    if (pose.hero.costume) this.data.set(pose.hero.costume.pleats, offset + 12)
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

  destroy() {
    this.vertices.destroy()
    this.indices.destroy()
    this.uniform.destroy()
  }
}
