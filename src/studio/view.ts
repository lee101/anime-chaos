import {
  Color,
  LoadingManager,
  MathUtils,
  Mesh,
  MeshDepthMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Points,
  PointsMaterial,
  Quaternion,
  Scene,
  SkeletonHelper,
  SkinnedMesh,
  Vector3,
  WebGLRenderer,
  type MeshStandardMaterial,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { AsterRig } from '../sim/aster'
import { channels, perform, type Take } from './clips'
import { ground, keyLight, lacquer } from './light'
import audit from './peaks.json' with { type: 'json' }

export interface Shot {
  yaw: number
  pitch?: number
  span?: number
  focus?: string
  lift?: number
}

const rad = MathUtils.degToRad
const up = new Vector3(0, 1, 0)
const right = new Vector3(1, 0, 0)
const center = new Vector3(0, 0.908, 0)
const height = 2.065
export const portrait: Shot = { yaw: -15, pitch: 4, focus: 'head', lift: 0.046, span: 0.65 }

export async function view(canvas: HTMLCanvasElement) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true })
  renderer.setClearColor(0, 0)
  const scene = new Scene()
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 16)
  camera.layers.enable(1)
  const orbit = new OrbitControls(camera, canvas)
  orbit.minPolarAngle = rad(28)
  orbit.maxPolarAngle = rad(97)
  orbit.minZoom = 0.72
  orbit.maxZoom = 6
  orbit.enablePan = false
  orbit.autoRotateSpeed = 1.4

  const response = await fetch('./aster.vrm', { credentials: 'omit', redirect: 'error' })
  if (!response.ok) throw new Error('Missing Aster VRM')
  const bytes = await response.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  const manager = new LoadingManager()
  manager.setURLModifier((url) => {
    if (!url.startsWith('blob:')) throw new Error('Expected embedded avatar textures')
    return url
  })
  const { scene: model } = await new GLTFLoader(manager).parseAsync(bytes, '')
  const mesh = model.children.find((node): node is SkinnedMesh => node instanceof SkinnedMesh)
  if (!mesh || !mesh.geometry.attributes._aster) throw new Error('Expected the Aster rig')
  const surface = mesh.material as MeshStandardMaterial
  if (!surface.map) throw new Error('Missing atlas')
  surface.map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
  const key = keyLight()
  const material = lacquer(surface.map, key)
  const wireDepth = new MeshDepthMaterial({
    colorWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 1,
  })
  mesh.material = material
  mesh.frustumCulled = false
  const rig = new AsterRig(mesh)
  const weights = mesh.morphTargetInfluences!
  const keys = mesh.morphTargetDictionary!
  scene.add(model)

  const bones = new SkeletonHelper(model)
  bones.layers.set(1)
  bones.visible = false
  bones.renderOrder = 2
  bones.setColors(new Color(0x13e4dc), new Color(0xfc5840))
  const joints = new Points(
    bones.geometry,
    new PointsMaterial({
      size: 3.5,
      sizeAttenuation: false,
      vertexColors: true,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    }),
  )
  joints.layers.set(1)
  joints.renderOrder = 3
  bones.add(joints)
  scene.add(bones)
  const floor = new Mesh(new PlaneGeometry(6, 6), ground())
  floor.layers.set(1)
  floor.rotation.x = -Math.PI / 2
  floor.position.y = -0.001
  scene.add(floor)
  const shadows = floor.material.uniforms
  for (const key of Object.keys(shadows)) shadows[key].value = new Vector3()

  let shot: Shot = { yaw: 0 }
  let library: Take | undefined
  let stream: ReturnType<typeof sequence>
  function sequence(take: Take) {
    return Array.from(perform(take))
  }
  function rehearse(take: Take) {
    if (take !== library) {
      stream = sequence(take)
      library = take
    }
    return stream[0].info.contact
  }
  function pose(index: number, expression?: string) {
    const { motion, t, info } = stream[index]
    const face = rig.pose(motion, t, info.charge)
    weights.fill(0)
    if (expression) {
      if (expression !== 'neutral') weights[keys[expression]] = 1
    } else {
      channels.forEach((key, i) => {
        weights[keys[key]] = face[i]
      })
    }
    model.rotation.y = info.sweep
    model.updateMatrixWorld(true)
    for (const [name, bone] of [
      ['left', 'leftToes'],
      ['right', 'rightToes'],
      ['center', 'hips'],
    ]) {
      model.getObjectByName(bone)!.getWorldPosition(shadows[name].value)
    }
    follow()
  }

  let dirty = true
  const target = new Vector3()
  function follow() {
    if (shot.focus) {
      model.getObjectByName(shot.focus)!.getWorldPosition(target)
    } else target.copy(center)
    target.y += shot.lift ?? 0
    // Keep both the manual orbit and the distance when the pivot moves.
    camera.position.sub(orbit.target).add(target)
    orbit.target.copy(target)
    dirty = true
  }
  function aim(next: Shot, angles?: string | null) {
    shot = next
    follow()
    camera.zoom = height / (shot.span ?? height)
    let yaw = rad(shot.yaw)
    let pitch = rad(shot.pitch ?? 7)
    const custom = angles?.split(',').map(Number)
    if (
      custom?.length === 3 &&
      custom.every(Number.isFinite) &&
      Math.abs(custom[0]) <= 180 &&
      custom[1] >= -7 &&
      custom[1] <= 62 &&
      custom[2] >= orbit.minZoom &&
      custom[2] <= orbit.maxZoom
    ) {
      yaw = rad(custom[0])
      pitch = rad(custom[1])
      camera.zoom = custom[2]
    } else if (shot === portrait) {
      const head = model.getObjectByName('head')!.getWorldQuaternion(new Quaternion())
      const gaze = new Vector3(0, 0, 1).applyQuaternion(head)
      yaw += Math.atan2(gaze.x, gaze.z)
      pitch += MathUtils.clamp(Math.asin(gaze.y), rad(-9), rad(21))
    }
    camera.position.set(0, 0, 5).applyAxisAngle(right, -pitch).applyAxisAngle(up, yaw).add(target)
    camera.updateProjectionMatrix()
    orbit.update()
  }
  function turn(horizontal: number, vertical: number) {
    const axis = right.clone().applyQuaternion(camera.quaternion)
    camera.position
      .sub(target)
      .applyAxisAngle(axis, rad(vertical))
      .applyAxisAngle(up, rad(horizontal))
      .add(target)
    orbit.update()
    dirty = true
  }

  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas
    if (!w || !h) return
    const pixelRatio = MathUtils.clamp(window.devicePixelRatio, 1.5, 2)
    joints.material.size = MathUtils.clamp(h * 0.0053, 1.8, 4)
    renderer.setPixelRatio(
      Math.min(pixelRatio, 2304 / Math.max(w, h), Math.sqrt(2_400_000 / (w * h))),
    )
    renderer.setSize(w, h, false)
    const sideControls = matchMedia('(max-height:565px) and (orientation:landscape)').matches
    const bar = !sideControls && (matchMedia('(max-width:760px)').matches || w <= 650) ? 46 : 0
    const scale = Math.max(height / Math.max(1, h - bar), 1.98 / w)
    camera.top = (scale * h) / 2
    camera.bottom = -camera.top
    camera.left = (-scale * w) / 2
    camera.right = -camera.left
    // Offset in screen pixels: a world-space offset would grow with zoom
    // and crop the portrait above the camera controls on small phones.
    camera.setViewOffset(w, h, 0, bar / 2, w, h)
    dirty = true
  }
  resize()
  new ResizeObserver(resize).observe(canvas)
  orbit.addEventListener('change', () => {
    dirty = true
  })
  window.addEventListener('pageshow', () => {
    dirty = true
  })

  function draw(seconds = 0) {
    if (orbit.autoRotate && seconds) orbit.update(seconds)
    if (!dirty) return
    canvas.classList.toggle('close', camera.zoom > 1.23)
    if (material.wireframe) {
      // Only draw the visible edges, not the back of the head through the eyes.
      camera.layers.disable(1)
      scene.overrideMaterial = wireDepth
      renderer.render(scene, camera)
      scene.overrideMaterial = null
      camera.layers.enable(1)
      renderer.autoClear = false
    } else key.cast(renderer, scene, camera, material.uniforms.lighting.value)
    renderer.render(scene, camera)
    renderer.autoClear = true
    dirty = false
  }
  function style(mode: string) {
    material.uniforms.lighting.value =
      mode === 'blue' ? 2 : mode === 'gold' ? 1 : mode === 'wire' ? 3 : 0
    material.wireframe = mode === 'wire'
    dirty = true
  }
  function save(name: string) {
    // Read from this render pass, before the browser discards its backbuffer.
    dirty = true
    draw()
    canvas.toBlob((blob) => {
      if (!blob) return
      const a = document.createElement('a')
      a.download = 'Aster-' + name + '.png'
      a.href = URL.createObjectURL(blob)
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    })
  }
  return {
    aim,
    turn,
    style,
    draw,
    rehearse,
    pose,
    save,
    angles() {
      return [
        MathUtils.radToDeg(orbit.getAzimuthalAngle()),
        90 - MathUtils.radToDeg(orbit.getPolarAngle()),
        camera.zoom,
      ]
        .map((n) => Number(n.toFixed(5)))
        .join(',')
    },
    reviewed: hash === audit.model,
    expressions: Object.keys(keys),
    rotate(on: boolean) {
      orbit.autoRotate = on
    },
    skeleton(on: boolean) {
      bones.visible = on
      dirty = true
    },
  }
}
