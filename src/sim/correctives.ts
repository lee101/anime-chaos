import { type Bone, Vector3 } from 'three'

// Rows are (1-x, y, z, yz, y^2, z^2). Coefficients are design pixels in
// the mirrored joint frame. Fit/validation: python -m tools.aster.calibrate.
const deltoid = [
  [-2.03291, -4.91067, -0.3869],
  [-1.67478, 3.17955, 1.29784],
  [-1.47213, -3.56233, -0.17239],
  [1.01587, 2.61837, 2.25455],
  [0.05407, -0.58989, -1.34747],
  [-0.46908, -4.38309, -0.1589],
]
const elbow = [
  [-2.17371, 0.38922, 0.59347],
  [-0.72524, 0.56829, 0.26118],
  [-0.78828, 0.05068, 0.61519],
  [-0.37762, 0.39947, 0.14785],
  [-0.40667, 0.12255, 0.16549],
  [-0.85839, 0.02317, 0.42482],
]
const direction = new Vector3()

export class SlidingJoint {
  private readonly rest: Vector3
  private readonly coefficients: number[][]
  private readonly sign: number

  constructor(private readonly bone: Bone) {
    this.rest = bone.position.clone()
    this.sign = bone.name.startsWith('left') ? 1 : -1
    this.coefficients = bone.name.endsWith('Elbow') ? elbow : deltoid
  }

  pose(driver: Bone) {
    const { bone, coefficients, sign } = this
    const { x, y, z } = direction.set(sign, 0, 0).applyQuaternion(driver.quaternion)
    const basis = [1 - x * sign, y, z, y * z, y * y, z * z]
    bone.position.copy(this.rest)
    for (let i = 0; i < basis.length; i++) {
      const d = basis[i] / 720
      const [a, b, c] = coefficients[i]
      bone.position.x += sign * a * d
      bone.position.y += b * d
      bone.position.z += c * d
    }
  }
}
