// Pose the skinned avatar for a like-for-like comparison with the drawing.
// No changes to mesh coordinates or bone lengths are allowed in this pass.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Quaternion, Vector3 } from 'three'
import { SlidingJoint } from '../../src/sim/correctives'
import { load } from './skeleton'

const folder = process.argv[2]
const { rig, root } = load(readFileSync(join(folder, 'aster.glb')))
const bone = (key: string) => rig.mesh.skeleton.getBoneByName(key)!
for (const side of ['left', 'right']) {
  const s = side === 'left' ? 1 : -1
  const joint = (part: string) => bone(side + part)
  const direction = (name: string, end: string, x: number, y: number, z: number) => {
    const target = new Vector3(s * x, -y, z).normalize()
    const parent = joint(name).parent!.getWorldQuaternion(new Quaternion())
    const rest = joint(end).position.clone().normalize()
    joint(name).quaternion.setFromUnitVectors(rest, target.applyQuaternion(parent.invert()))
  }
  direction('UpperArm', 'LowerArm', 26, 175, -50)
  direction('LowerArm', 'Hand', 95, 118, 92)
  const hand = joint('Hand')
  const orientation = hand.parent!.getWorldQuaternion(new Quaternion())
  const aim = new Vector3(s * 0.859, -0.51, 0.036).normalize()
  const forward = new Quaternion().setFromUnitVectors(new Vector3(s, 0, 0), aim)
  hand.quaternion
    .copy(orientation.invert())
    .multiply(forward)
    .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 1.31))
  joint('Radius').quaternion.identity().slerp(hand.quaternion, 0.74)
  joint('Pronation').quaternion.identity().slerp(hand.quaternion, 0.34)
  for (const [i, name] of ['Index', 'Middle', 'Ring', 'Little'].entries()) {
    joint(name + 'Proximal').rotation.y = s * (i - 1.3) * 0.133
  }
  direction('UpperLeg', 'LowerLeg', -13, 277, 13)
  direction('LowerLeg', 'Foot', -19, 288, -32)
  joint('Foot').quaternion.copy(joint('LowerLeg').getWorldQuaternion(new Quaternion()).invert())
  for (const [helper, driver, f] of [
    ['Deltoid', 'UpperArm', 0.45],
    ['Elbow', 'LowerArm', 0.5],
    ['Knee', 'LowerLeg', 0.5],
  ] as const) {
    joint(helper).quaternion.identity().slerp(joint(driver).quaternion, f)
    if (helper !== 'Knee') new SlidingJoint(joint(helper)).pose(joint(driver))
  }
}
root.updateMatrixWorld(true)
rig.mesh.skeleton.update()
writeFileSync(join(folder, 'reference.f32'), Buffer.from(rig.mesh.skeleton.boneMatrices!.buffer))
