// Offline sampler. Use the same motion API, skeleton order, tick and action timings as the game.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { load } from './skeleton'
import { STEP } from '../../src/core/world'
import { LINKS, PLEATS } from '../../src/sim/fabric'
import { channels, takes, perform } from '../../src/studio/clips'

const folder = process.argv[2]
const { rig, root, bones } = load(readFileSync(join(folder, 'aster.glb')))
const restY = root.position.y
const slides = bones.filter((b) => /Deltoid|Elbow/.test(b.name))
const bind = slides.map((b) => b.position.clone())
const frames: object[] = []
const matrices: Buffer[] = []
const lattice: Buffer[] = []
const still = new Float32Array(3 * LINKS * PLEATS)
const samples: number[] = []

for (const take of takes) {
  for (const { motion, t, info } of perform(take)) {
    const { charge, name, tick } = info
    const face = rig.pose(motion, t, charge)
    root.updateMatrixWorld(true)
    rig.mesh.skeleton.update()
    const angles = bones.flatMap((b) => b.quaternion.toArray())
    const scales = bones.flatMap((b) => b.scale.toArray())
    const data = [
      root.position.y - restY,
      ...face,
      ...angles,
      ...scales,
      root.position.x,
      root.position.z,
      ...slides.flatMap((b, i) => b.position.clone().sub(bind[i]).toArray()),
    ]
    if (!data.every(Number.isFinite)) throw new Error('Invalid pose: ' + name + ' ' + tick)
    samples.push(...data)
    lattice.push(Buffer.from((motion.costume?.fabric ?? still).buffer))
    matrices.push(Buffer.from(new Float32Array(rig.mesh.skeleton.boneMatrices!).buffer))
    frames.push(info)
  }
}

writeFileSync(
  join(folder, 'motion.json'),
  JSON.stringify({
    step: STEP,
    frames,
    channels,
    bones: bones.map((b) => b.name),
    slides: slides.map((b) => b.name),
  }),
)
writeFileSync(join(folder, 'motion.f32'), Buffer.from(new Float32Array(samples).buffer))
writeFileSync(join(folder, 'skin.f32'), Buffer.concat(matrices))
writeFileSync(join(folder, 'wind.f32'), Buffer.concat(lattice))
console.log(frames.length + ' motion samples at ' + 1 / STEP + 'Hz')
