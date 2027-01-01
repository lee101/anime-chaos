// Node-side skeleton for proof renders and regression tests. Aster's joint rest
// transforms are translation-only; never apply a VRM viewer's retargeting here.
import { Bone, Skeleton, SkinnedMesh } from 'three'
import { AsterRig } from '../../src/sim/aster'

interface Joint {
  name: string
  translation: number[]
  children?: number[]
}

export function load(buffer: Buffer) {
  const { nodes, skins } = JSON.parse(buffer.toString('utf8', 20, 20 + buffer.readUInt32LE(12)))
  const joints = skins[0].joints as number[]
  const bones = joints.map((index) => {
    const bone = new Bone()
    const node = nodes[index] as Joint
    bone.name = node.name
    bone.position.fromArray(node.translation)
    return bone
  })
  joints.forEach((index, i) => {
    for (const child of (nodes[index] as Joint).children ?? []) {
      bones[i].add(bones[joints.indexOf(child)])
    }
  })
  const root = bones[joints.indexOf(skins[0].skeleton)]
  root.updateMatrixWorld(true)
  const mesh = new SkinnedMesh()
  mesh.bind(new Skeleton(bones))
  return { rig: new AsterRig(mesh), root, bones }
}
