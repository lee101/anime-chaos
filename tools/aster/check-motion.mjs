// Evaluate the exported clips independently with Three.js, at every original tick.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { AnimationMixer, LoopOnce, Matrix4, Texture } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'

const folder = process.argv[2]
if (!folder) throw new Error('Usage: node tools/aster/check-motion.mjs aireport/candidate')
const read = (file) => readFileSync(join(folder, file))
const floats = (file) => new Float32Array(Uint8Array.from(read(file)).buffer)
const { bones, frames, step, channels } = JSON.parse(read('motion.json'))
const controls = floats('motion.f32')
const reference = floats('skin.f32')
const stride = controls.length / frames.length
const blob = read('Aster-Performance.glb')
const doc = JSON.parse(blob.toString('utf8', 20, 20 + blob.readUInt32LE(12)))
assert.equal(doc.buffers.length, 1)
assert(!('uri' in doc.buffers[0]))
assert(doc.images.every((im) => !('uri' in im)))
const loader = new GLTFLoader()
// This checks skin and expression channels, not texture decoding.
loader.register(() => ({ name: 'skip-textures', loadTexture: async () => new Texture() }))
const { scene, animations } = await loader.parseAsync(Uint8Array.from(blob).buffer, '')
const mesh = scene.getObjectByProperty('isSkinnedMesh', true)
assert.deepEqual(
  mesh.skeleton.bones.map((b) => b.name),
  bones,
)
assert.deepEqual(
  animations.map((a) => a.name),
  frames.filter((f) => f.tick === 0).map((f) => f.name),
)
const mixer = new AnimationMixer(scene)
const rotate = new Matrix4()
const expected = new Matrix4()
let i = 0,
  worst = 0,
  expression = 0
for (const clip of animations) {
  const action = mixer.clipAction(clip)
  action.setLoop(LoopOnce, 1)
  action.clampWhenFinished = true
  action.play()
  while (frames[i]?.name === clip.name) {
    const { tick, sweep } = frames[i]
    mixer.setTime(tick * step)
    scene.updateMatrixWorld(true)
    mesh.skeleton.update()
    const matrices = mesh.skeleton.boneMatrices
    rotate.makeRotationY(sweep)
    for (let j = 0; j < bones.length; j++) {
      expected.fromArray(reference, 16 * (i * bones.length + j)).premultiply(rotate)
      for (let k = 0; k < 16; k++)
        worst = Math.max(worst, Math.abs(matrices[16 * j + k] - expected.elements[k]))
    }
    for (let j = 0; j < channels.length; j++) {
      const actual = mesh.morphTargetInfluences[mesh.morphTargetDictionary[channels[j]]]
      expression = Math.max(expression, Math.abs(actual - controls[i * stride + 1 + j]))
    }
    i++
  }
  action.stop()
}
console.log(
  `${i} ticks, ${animations.length} clips; max component error ${worst.toExponential(3)}, expressions ${expression.toExponential(3)}`,
)
assert.equal(i, frames.length)
assert(worst < 0.00002 && expression < 0.00001)
