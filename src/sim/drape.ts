import { Quaternion, Vector3, type Bone } from 'three'
import { clamp, smoothstep } from '../core/math'
import { LINKS, PLEATS } from './fabric'

// Refit with tools/aster/weave.py after changing either cut or fold spacing.
export const WEAVE = {
  trigger: 0.26971,
  lift: 0.50798,
  flare: 0.07527,
  tension: 0.28798,
  span: 0.32989,
  resistance: 0.77815,
  smoothing: 0.51568,
  transfer: 0.43232,
  ease: 0.0006,
}

interface Knot {
  bone: Bone
  rest: Vector3
  point: Vector3
  length: number
  width: number
  span: number
  bend: number
  direction: Vector3
}

interface Thigh {
  center: Vector3
  axis: Vector3
  lower: Bone
  upper: Bone
  sign: number
}

const delta = new Vector3()
const normal = new Vector3()
const near = new Vector3()
const axis = new Vector3()
const q = new Quaternion()
const inverse = new Quaternion()
const offset = new Vector3()
const desired = new Vector3()
const origin = new Vector3()
const radiusVector = new Vector3()

function constrain(a: Vector3, b: Vector3, length: number, stiffness: number, fixed: boolean) {
  delta.subVectors(b, a)
  const d = delta.length()
  if (d < 1e-6) return
  const tension = stiffness * (1 - length / d)
  b.addScaledVector(delta, fixed ? -tension : -0.5 * tension)
  if (!fixed) a.addScaledVector(delta, 0.5 * tension)
}

function separate(point: Vector3, leg: Thigh, radial: Vector3, ease: number) {
  const { center, axis } = leg
  const u = clamp(delta.subVectors(point, center).dot(axis), 0, 0.34)
  const radius =
    0.083 +
    0.022 * smoothstep(0, 0.06, u) -
    0.014 * smoothstep(0.065, 0.295, u) +
    ease * smoothstep(0.065, 0.135, u)
  near.copy(center).addScaledVector(axis, u)
  normal.subVectors(point, near)
  if (normal.lengthSq() >= radius * radius) return
  // Choose the outside of the thigh if the knee has overtaken a free panel.
  // Ordinary distance projection alone can trap the fold behind the knee.
  delta.copy(radial).applyQuaternion(leg.upper.quaternion)
  const projection = normal.dot(delta)
  if (projection < 0.029) normal.addScaledVector(delta, 0.029 - projection)
  point.copy(near).add(normal.setLength(radius))
}

// A small position-based cloth lattice: pins at the waist, almost
// inextensible warp, softer circumferential constraints and leg collisions.
// The output is rotation-only so the exact same pose can be baked in Blender.
export class Drape {
  private columns: { knots: Knot[]; outward: Vector3; hinge: Vector3 }[]
  private legs: Thigh[]
  constructor(bone: (name: string) => Bone) {
    this.columns = Array.from({ length: PLEATS }, (_, s) => {
      const base = 'Hem' + String(s).padStart(2, '0') + '_'
      const a = (2 * Math.PI * s) / PLEATS
      const outward = new Vector3(Math.sin(a), 0, Math.cos(a))
      const hinge = new Vector3(-outward.z, 0, outward.x)
      const center = new Vector3()
      const knots = Array.from({ length: LINKS + 1 }, (_, r) => {
        const joint = bone(base + r)
        const rest = center.add(joint.position).clone()
        return {
          bone: joint,
          rest,
          point: rest.clone(),
          length: joint.position.length(),
          direction: joint.position.clone().normalize(),
          width: 0,
          span: 0,
          bend: 0,
        }
      })
      return { knots, outward, hinge }
    })
    this.columns.forEach(({ knots }, s) => {
      const adjacent = this.columns[(s + 1) % PLEATS].knots
      const across = this.columns[(s + 2) % PLEATS].knots
      for (let r = 1; r <= LINKS; r++) {
        knots[r].width = knots[r].rest.distanceTo(adjacent[r].rest)
        knots[r].span = knots[r].rest.distanceTo(across[r].rest)
        if (r > 1) knots[r].bend = knots[r].rest.distanceTo(knots[r - 2].rest)
      }
    })
    this.legs = ['left', 'right'].map((side, i) => {
      const upper = bone(side + 'UpperLeg')
      return {
        center: upper.position,
        axis: new Vector3(),
        upper,
        lower: bone(side + 'LowerLeg'),
        sign: 1 - i * 2,
      }
    })
  }

  pose(wind: Float32Array | undefined, t: number, weave = WEAVE) {
    for (const leg of this.legs)
      leg.axis.copy(leg.lower.position).applyQuaternion(leg.upper.quaternion).normalize()
    for (let s = 0; s < PLEATS; s++) {
      const { knots, outward, hinge } = this.columns[s]
      const pin = knots[0].rest
      let throwAngle = 0
      for (const leg of this.legs) {
        const coverage = clamp(0.73 + outward.x * leg.sign, 0, 1)
        const angle = Math.atan2(outward.dot(leg.axis), -leg.axis.y)
        throwAngle = Math.max(throwAngle, (angle - weave.trigger) * coverage)
      }
      const flutter =
        0.022 * Math.sin(t * 2.1 + (s * Math.PI) / 5) +
        0.016 * Math.sin(t * 1.72 - s * Math.PI * 0.3)
      for (let r = 1; r <= LINKS; r++) {
        const { rest, point } = knots[r]
        const i = ((r - 1) * PLEATS + s) * 3
        const angle = throwAngle * (weave.lift + weave.flare * r) + (flutter * r) / LINKS
        point.copy(rest).sub(pin).applyAxisAngle(hinge, angle).add(pin)
        if (wind) point.add(delta.fromArray(wind, i))
      }
    }
    for (let k = 0; k < 8; k++) {
      for (let j = 0; j < PLEATS; j++) {
        const s = k % 2 ? PLEATS - j - 1 : j
        const { knots, outward } = this.columns[s]
        const adjacent = this.columns[(s + 1) % PLEATS].knots
        const across = this.columns[(s + 2) % PLEATS].knots
        for (let r = 1; r <= LINKS; r++) {
          const { point, length, width, span } = knots[r]
          const other = adjacent[r].point
          constrain(
            point,
            other,
            width,
            point.distanceToSquared(other) > width * width ? weave.tension : 0.16,
            false,
          )
          // Resist bending across a whole pleat more weakly than stretching
          // its two folded faces. This lets the valleys open over a knee.
          constrain(point, across[r].point, span, weave.span, false)
          constrain(knots[r - 1].point, point, length, 0.93, r === 1)
          if (r > 1) constrain(knots[r - 2].point, point, knots[r].bend, weave.resistance, r === 2)
          for (const leg of this.legs) separate(point, leg, outward, weave.ease)
        }
        for (let r = 1; r < LINKS; r++) {
          delta.addVectors(knots[r - 1].point, knots[r + 1].point).multiplyScalar(0.5)
          knots[r].point.lerp(delta, weave.smoothing)
        }
      }
    }
    // Bring the hem back under tension after the contact pass. Rotate
    // each complete column about its pin so a raised knee can borrow
    // material from both sides without introducing a sharp hinge.
    for (let pass = 0; pass < 4; pass++) {
      for (const { knots, outward } of this.columns) {
        for (let j = 1; j <= LINKS; j++) {
          const { point, length } = knots[j]
          const base = knots[j - 1].point
          for (const leg of this.legs) separate(point, leg, outward, weave.ease)
          point.sub(base).setLength(length).add(base)
        }
      }
      for (let s = 0; s < PLEATS; s++) {
        const { knots } = this.columns[s]
        const left = this.columns[(s + PLEATS - 1) % PLEATS].knots[LINKS]
        const right = this.columns[(s + 1) % PLEATS].knots[LINKS]
        const last = knots[LINKS]
        const point = last.point
        const l = left.point.distanceTo(point)
        const r = right.point.distanceTo(point)
        const a = Math.max(0, l - 1.01 * left.width) / (l + 0.0001)
        const b = Math.max(0, r - 1.01 * last.width) / (r + 0.0001)
        if (a + b === 0) continue
        offset.subVectors(left.point, point).multiplyScalar(a)
        offset.addScaledVector(delta.subVectors(right.point, point), b)
        origin.copy(knots[0].point)
        radiusVector.subVectors(point, origin)
        desired.copy(radiusVector).addScaledVector(offset, weave.transfer).normalize()
        q.setFromUnitVectors(radiusVector.normalize(), desired)
        for (let j = 1; j <= LINKS; j++) knots[j].point.sub(origin).applyQuaternion(q).add(origin)
      }
    }
    for (const { knots, outward } of this.columns) {
      q.identity()
      for (let r = 1; r <= LINKS; r++) {
        const prev = knots[r - 1]
        const { point, direction, length } = knots[r]
        for (const leg of this.legs) separate(point, leg, outward, weave.ease)
        axis.subVectors(point, prev.point).normalize()
        point.copy(prev.point).addScaledVector(axis, length)
        axis.applyQuaternion(inverse.copy(q).invert())
        prev.bone.quaternion.setFromUnitVectors(direction, axis)
        q.multiply(prev.bone.quaternion)
      }
    }
  }
}
