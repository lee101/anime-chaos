// Offline inner loop of weave.py. Restore the *recorded* wind and thigh
// directions, then run the game's constraint pass with each trial weave.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Drape, WEAVE } from '../../src/sim/drape'
import { LINKS, PLEATS } from '../../src/sim/fabric'
import { load } from './skeleton'

const path = (file: string) => join(process.argv[2], file)
const read = (file: string) => readFileSync(path(file))
const floats = (file: string) => {
  const b = read(file)
  return new Float32Array(b.buffer, b.byteOffset, b.length / 4)
}
const { frames, step, channels } = JSON.parse(read('motion.json').toString())
const { ids, trials }: { ids: number[]; trials: (typeof WEAVE)[] } = JSON.parse(
  read('trials.json').toString(),
)
const { rig, root, bones } = load(read('aster.glb'))
const drape = new Drape((key) => rig.mesh.skeleton.getBoneByName(key)!)
const columns = bones.map((b, i) => (b.name.startsWith('Hem') ? i : -1)).filter((i) => i >= 0)
const wind = floats('wind.f32')
const motions = floats('motion.f32')
const stride = motions.length / frames.length
const size = 3 * LINKS * PLEATS
const result = new Float32Array(trials.length * ids.length * columns.length * 16)
let cursor = 0
for (const weave of trials) {
  for (const index of ids) {
    const start = index * stride + 1 + channels.length
    for (let i = 0; i < bones.length; i++)
      if (bones[i].name.endsWith('UpperLeg')) {
        bones[i].quaternion.fromArray(motions, start + 4 * i)
      }
    drape.pose(wind.subarray(index * size, index * size + size), frames[index].tick * step, weave)
    root.updateMatrixWorld(true)
    rig.mesh.skeleton.update()
    const matrices = rig.mesh.skeleton.boneMatrices!
    for (const j of columns) {
      result.set(matrices.subarray(j * 16, j * 16 + 16), cursor)
      cursor += 16
    }
  }
}
writeFileSync(path('weave.f32'), Buffer.from(result.buffer))
console.log(JSON.stringify(WEAVE))
