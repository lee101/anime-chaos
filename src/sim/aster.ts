import { Quaternion, Vector3, type Bone, type SkinnedMesh } from 'three'
import type { Beams, HeroMotion, SkinPose } from '../core/scene'
import { clamp, lerp, smoothstep } from '../core/math'
import { SECTORS, ROWS } from './costume'
import { beat, GAIT } from './choreography'

const arms = ['left', 'right'] as const
const fingers = ['Index', 'Middle', 'Ring', 'Little']
type ActionBeat = ReturnType<typeof beat>

// Target and pole are in the parent's frame. Never scale the humanoid links:
// muscle volume and clothing have independent, local corrective bones.
function solve(
  upper: Bone,
  lower: Bone,
  end: Bone,
  target: Vector3,
  pole: Vector3,
  reserve: number,
) {
  const a = lower.position.length()
  const b = end.position.length()
  const leg = end.name.endsWith('Foot')
  const reach = a + b - reserve
  const soft = leg ? 0 : 0.067
  const span = clamp(target.length(), leg ? Math.abs(a - b) + 0.018 : 0.22, 2)
  const d =
    span > reach - soft
      ? soft
        ? reach - soft * Math.exp((reach - soft - span) / soft)
        : reach
      : span
  const along = (a * a + d * d - b * b) / (2 * d)
  const axis = target.normalize()
  pole.addScaledVector(axis, -pole.dot(axis)).normalize()
  const elbow = pole
    .multiplyScalar(Math.sqrt(Math.max(0, a * a - along * along)))
    .addScaledVector(axis, along)
  upper.quaternion.setFromUnitVectors(lower.position.clone().normalize(), elbow.clone().normalize())
  const forearm = axis
    .multiplyScalar(d)
    .sub(elbow)
    .normalize()
    .applyQuaternion(upper.quaternion.clone().invert())
  lower.quaternion.setFromUnitVectors(end.position.clone().normalize(), forearm)
}
export const ASTER_HEIGHT_SCALE = 34
const panels = Array.from({ length: 16 }, (_, i) => {
  const phase = (SECTORS * i) / 16
  const angle = (Math.PI * i) / 8
  return {
    name: 'Hem' + String(i).padStart(2, '0') + '_',
    radial: new Vector3(Math.sin(angle), 0, Math.cos(angle)),
    axis: new Vector3(-Math.cos(angle), 0, Math.sin(angle)),
    phase,
  }
})

// All animation is sampled from the captured simulation tick and its time. No
// variable-rate integration, including when frames are replayed out of order.
export class AsterRig {
  private joints = new Map<string, Bone>()
  private restHeight: number
  constructor(readonly mesh: SkinnedMesh) {
    for (const b of mesh.skeleton.bones) this.joints.set(b.name, b)
    this.restHeight = this.bone('hips').position.y
  }

  private bone(name: string) {
    const joint = this.joints.get(name)
    if (!joint) throw new Error('Missing Aster bone: ' + name)
    return joint
  }

  private focus(motion: HeroMotion) {
    const { focus, yaw } = motion
    if (!focus) return
    const dx = focus.x - motion.x
    const dz = focus.z - motion.z
    const c = Math.cos(yaw)
    const s = Math.sin(yaw)
    return new Vector3(-(dx * c + dz * s), focus.y - motion.y, dx * s - dz * c).divideScalar(
      ASTER_HEIGHT_SCALE,
    )
  }

  private feet(motion: HeroMotion, a: ActionBeat, run: number, walk: number, power: number) {
    const { move, stride, travel } = motion
    const { brace, drive, kick, follow, wind } = a
    const hips = this.bone('hips')
    const punch = move === 'left' ? 1 : move === 'right' || move === 'bite' ? -1 : 0
    const combat = Math.max(power, brace)
    const stagger = punch
      ? punch * 0.13 * brace
      : move === 'stomp'
        ? drive * 0.145
        : -0.117 * combat
    const spread = 0.103 + 0.052 * combat + 0.05 * (move === 'roar' || move === 'smash' ? brace : 0)
    const crouch =
      move === 'smash'
        ? 0.126 * drive
        : move === 'bite'
          ? 0.083 * wind
          : move === 'stomp'
            ? 0.074 * follow
            : 0
    const slip = punch * 0.038 * (drive - wind)
    const phase = stride / (2 * Math.PI)
    const lateral = travel?.lateral ?? 0
    const ahead = travel?.forward ?? 1
    const stance = lerp(0.575, 0.506, run)
    const length = (2 * Math.PI) / (GAIT * ASTER_HEIGHT_SCALE)
    const liftSide = Math.cos(stride) * walk
    const away = 0.019 * liftSide + 0.066 * kick - slip
    hips.position.set(
      -away,
      this.restHeight -
        0.008 -
        0.044 * combat -
        crouch -
        0.016 * walk +
        0.018 * run * Math.cos(2 * stride),
      -0.016 * walk - 0.04 * crouch + 0.021 * drive,
    )
    const steps = arms.map((side) => {
      const s = side === 'left' ? 1 : -1
      const thigh = this.bone(side + 'UpperLeg')
      const shin = this.bone(side + 'LowerLeg')
      const ankle = this.bone(side + 'Foot')
      // Constant ground-space foot speed on the stance interval. Cubic return
      // has the same velocity at both ends, even when the stride wraps.
      const time = (((phase + (s === 1 ? 0.75 : 0.25)) % 1) + 1) % 1
      const swing = clamp((time - stance) / (1 - stance), 0, 1)
      const flight = Math.sin(Math.PI * swing) ** 2 * (move === 'stomp' ? 1 - brace : 1)
      const path = (0.5 * stance - time + smoothstep(0, 1, swing)) * walk * length
      const raised = s === 1 ? kick : 0
      const roll =
        walk * flight * (0.19 + 0.26 * run) * Math.sin(Math.PI * (1.5 * swing + 0.13)) +
        raised * 0.16
      const yaw = s * (0.078 + 0.14 * combat) + 0.13 * lateral * walk
      const height = (157 * Math.cos(roll) + (roll > 0 ? 115 : -32) * Math.sin(roll)) / 720
      const lift = lerp(flight * (0.068 + 0.112 * run) * walk, 0.308, raised)
      const lateralGap = spread - 0.016 * walk + 0.135 * Math.abs(lateral) * walk
      const target = new Vector3(
        s * lateralGap + lateral * path + 0.041 * raised,
        height + lift,
        -0.024 + ahead * path * (1 - raised) + s * stagger + 0.132 * raised,
      )
      const offset = thigh.position.clone().applyQuaternion(hips.quaternion)
      const dx = target.x - hips.position.x - offset.x
      const dz = target.z - hips.position.z - offset.z
      const max = shin.position.length() + ankle.position.length() - 0.002
      hips.position.y = Math.min(
        hips.position.y,
        target.y - offset.y + Math.sqrt(Math.max(0, max * max - dx * dx - dz * dz)),
      )
      return { s, side, thigh, shin, ankle, target, roll, yaw, lift }
    })
    // A stomp can interrupt either stride; transfer the load to the opposite
    // foot instead of starting a second airborne leg while it is returning.
    const shift = Math.min(steps[0].lift, steps[1].lift)
    hips.position.y -= shift
    for (const { s, side, thigh, shin, ankle, target, roll, yaw } of steps) {
      target.y -= shift
      const inverse = hips.quaternion.clone().invert()
      target.sub(hips.position).applyQuaternion(inverse).sub(thigh.position)
      const pole = new Vector3(s * (0.14 + 0.26 * combat) + 0.13 * lateral, 0, 1).applyQuaternion(
        inverse,
      )
      solve(thigh, shin, ankle, target, pole, 0.001)
      const foot = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw)
      foot.multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), roll))
      ankle.quaternion
        .copy(hips.quaternion)
        .multiply(thigh.quaternion)
        .multiply(shin.quaternion)
        .invert()
        .multiply(foot)
      this.bone(side + 'Toes').rotation.x = 0
    }
  }

  private arms(
    motion: HeroMotion,
    a: ActionBeat,
    cycle: number,
    run: number,
    walk: number,
    charge: number,
    breath: number,
  ) {
    const { move } = motion
    const grip = motion.costume?.grasp ?? Number(motion.grip)
    const { drive, brace, kick, wind, whirling } = a
    const center = this.focus(motion)
    const hips = this.bone('hips')
    const punch = move === 'left' ? 1 : move === 'right' || move === 'bite' ? -1 : 0
    const smash = move === 'smash' ? brace : 0
    const roar = move === 'roar' ? brace : 0
    for (const side of arms) {
      const s = side === 'left' ? 1 : -1
      const strike = punch === s ? drive : 0
      const shoulder = this.bone(side + 'Shoulder')
      const upper = this.bone(side + 'UpperArm')
      const lower = this.bone(side + 'LowerArm')
      const hand = this.bone(side + 'Hand')
      const extend = Math.max(strike, charge, smash)
      shoulder.rotation.set(
        0,
        -s * (0.21 * extend - 0.1 * wind - 0.087 * roar),
        s * (0.06 * roar + 0.093 * strike + 0.11 * wind * smash),
      )
      const local = (x: number, y: number, z: number) => {
        const p = new Vector3(x, y, z)
        for (const b of [
          hips,
          this.bone('spine'),
          this.bone('chest'),
          this.bone('upperChest'),
          shoulder,
        ]) {
          p.sub(b.position).applyQuaternion(b.quaternion.clone().invert())
        }
        return p.sub(upper.position)
      }
      const pump = -s * cycle
      const target = new Vector3(
        s * (0.17 + 0.016 * breath + 0.033 * walk - 0.03 * run),
        -0.454 + 0.036 * walk + 0.09 * run + Math.max(0, pump) * (0.036 + 0.1 * run),
        0.044 + 0.024 * walk + 0.063 * run + (0.167 + 0.105 * run) * pump,
      )
      const pole = new Vector3(0.29 * s, -0.48, -1)
      if (punch) {
        target.lerp(local(s * (s === punch ? 0.256 : 0.168), 1.384 + 0.047 * s, 0.229), brace)
        if (strike) {
          const high = move === 'bite' ? 0.12 : 0
          target.lerp(local(s * 0.047, 1.378 + high, 0.76), strike)
        }
        pole.y -= brace * 0.57
      }
      if (move === 'smash') {
        target.lerp(local(s * 0.18, 1.946 + 0.062 * s, 0.153), wind)
        target.lerp(local(s * 0.101, 0.63 + 0.043 * s, 0.63), drive)
        target.x += s * 0.112 * Math.sin(Math.PI * drive)
      }
      if (move === 'stomp') {
        target.lerp(
          local(s * (0.43 + s * 0.093), 1.11 - s * 0.17, 0.26 - s * 0.18),
          Math.max(kick, brace),
        )
        target.lerp(local(s * 0.371, 0.93 + s * 0.06, 0.16 + s * 0.09), drive)
      }
      if (move === 'tail') {
        target.lerp(
          s === 1 ? new Vector3(0.52, 0.036, 0.12) : local(-0.15, 1.42, 0.286),
          Math.max(whirling, brace),
        )
      }
      if (move === 'roar') {
        target.lerp(local(s * 0.458, 1.41 + s * 0.297, 0.129), roar)
        pole.x += s * 0.25 * roar
      }
      if (grip) target.lerp(local(s * 0.22, 1.28 + 0.04 * s, 0.43), grip)
      if (center && charge) {
        // Aim at the actual simulation origin, not the screen-space reticle.
        target.lerp(
          local(
            s * 0.152 + clamp(center.x * 0.52, -0.1, 0.1),
            clamp(center.y - 0.045, 0.96, 1.72),
            Math.max(0.35, center.z - 0.12),
          ),
          smoothstep(0.04, 0.88, charge),
        )
        pole.y -= charge * 0.65
      }
      solve(upper, lower, hand, target, pole, 0.012 - 0.01 * strike)
      hand.rotation.set(
        s * (0.27 + 0.34 * charge + 0.53 * strike),
        0.05 * s,
        -s * (0.062 + 0.105 * roar - 0.1 * strike),
      )
      this.hand(
        side,
        s,
        Math.max(punch ? brace : 0, smash, kick * 0.72, grip, 0.31 * run),
        Math.max(roar, charge, whirling),
      )
    }
  }

  // The focus can be well outside a human arm span, especially for Magma.
  // Two live palm filaments and a rotating seal connect to the true ray origin.
  cast(beams: Beams, pose: SkinPose, time: number) {
    const motion = pose.hero
    const center = motion?.focus
    if (!motion || !center || !pose.charge) return
    const { charge, color } = pose
    const c = Math.cos(motion.yaw)
    const s = Math.sin(motion.yaw)
    const radius = 1.2 + 2.25 * charge
    const strength = smoothstep(0.06, 0.68, charge)
    for (const side of arms) {
      const hand = this.bone(side + 'Hand')
      const from = new Vector3(side === 'left' ? 0.062 : -0.062, 0, 0).applyMatrix4(
        hand.matrixWorld,
      )
      beams.add(from, center, 0.33 + 0.38 * charge, color, 1.55 * strength)
    }
    const previous = new Vector3()
    const p = new Vector3()
    for (let i = 0; i <= 24; i++) {
      const a = time * 1.25 + (i * Math.PI) / 12
      const r = i % 4 === 0 ? radius * 1.19 : radius
      const x = r * Math.cos(a)
      p.set(center.x + c * x, center.y + r * Math.sin(a), center.z + s * x)
      if (i) beams.add(previous, p, 0.17 + 0.12 * charge, color, 1.3 * strength)
      previous.copy(p)
    }
  }

  private hand(side: string, sign: number, closed: number, open: number) {
    const tension = 0.15 + closed * 0.85
    for (let i = 0; i < fingers.length; i++) {
      const name = side + fingers[i]
      const curl = tension * (1 + 0.1 * i)
      const spread = sign * (i - 1.35) * (0.04 + 0.085 * open - 0.035 * closed)
      this.bone(name + 'Proximal').rotation.set(0, spread, -sign * curl * 0.98)
      this.bone(name + 'Intermediate').rotation.z = -sign * curl * 1.17
      this.bone(name + 'Distal').rotation.z = -sign * curl * 0.65
    }
    this.bone(side + 'ThumbMetacarpal').rotation.set(
      0.27 * tension,
      sign * 0.2 * tension,
      -sign * 0.4 * tension,
    )
    this.bone(side + 'ThumbProximal').rotation.y = sign * 0.48 * tension
    this.bone(side + 'ThumbDistal').rotation.y = sign * 0.6 * tension
  }

  private correctives(side: string, load?: number[]) {
    const shoulder = this.bone(side + 'UpperArm')
    const elbow = this.bone(side + 'LowerArm')
    const knee = this.bone(side + 'LowerLeg')
    this.bone(side + 'Deltoid')
      .quaternion.identity()
      .slerp(shoulder.quaternion, 0.45)
    this.bone(side + 'Elbow')
      .quaternion.identity()
      .slerp(elbow.quaternion, 0.5)
    this.bone(side + 'Knee')
      .quaternion.identity()
      .slerp(knee.quaternion, 0.5)

    // Longitudinal shortening compensates for lateral expansion: the product
    // of the three scales is one. The humanoid chain stays at bind length.
    const bicep = 1 + 0.044 * (load?.[0] ?? 0) + 0.054 * (1 - elbow.quaternion.w ** 2)
    const quad = 1 + 0.037 * (load?.[1] ?? 0)
    const calf = 1 + 0.052 * (load?.[2] ?? 0)
    this.bone(side + 'Bicep').scale.set(1 / (bicep * bicep), bicep, bicep)
    this.bone(side + 'Quad').scale.set(quad, 1 / (quad * quad), quad)
    this.bone(side + 'Calf').scale.set(calf, 1 / (calf * calf), calf)
  }

  // Project the simulated hair tips out of the current arm and back capsules.
  // Use avatar space, before the scene root acquires its giant scale and yaw.
  private hair(cloth: HeroMotion['costume'], t: number) {
    const point = (name: string, orientation?: Quaternion) => {
      const p = new Vector3()
      let b = this.bone(name)
      while (b?.isBone) {
        p.applyQuaternion(b.quaternion).add(b.position)
        orientation?.premultiply(b.quaternion)
        b = b.parent as Bone
      }
      return p
    }
    const capsule = (a: string, b: string, radius: number) => {
      const start = point(a)
      const delta = point(b).sub(start)
      return { start, delta, radius, inv: 1 / delta.lengthSq() }
    }
    const contacts = [capsule('spine', 'neck', 0.116)]
    for (const side of arms) {
      contacts.push(capsule(side + 'UpperArm', side + 'LowerArm', 0.043))
      contacts.push(capsule(side + 'LowerArm', side + 'Hand', 0.037))
    }
    const anchor = new Quaternion()
    const origin = point('head', anchor)
    const root = this.bone('Pony0')
    origin.add(root.position.clone().applyQuaternion(anchor))
    root.rotation.set(
      (cloth?.ponytail[0] ?? 0) + 0.016 * Math.sin(t * 1.8),
      0,
      (cloth?.ponytail[1] ?? 0) + 0.024 * Math.sin(t * 1.32),
    )
    anchor.multiply(root.quaternion)
    const segment = new Vector3()
    const target = new Vector3()
    const closest = new Vector3()
    const correction = new Quaternion()
    const track = (name: string, input: number[] | undefined, offset: number, phase: number) => {
      const parent = anchor.clone()
      const pivot = origin.clone().add(
        this.bone(name + offset)
          .position.clone()
          .applyQuaternion(parent),
      )
      for (let i = 0; i < 4; i++) {
        const link = this.bone(name + (i + offset))
        const rest = this.bone(name + (i + offset + 1)).position
        const j = i + 1
        const pitch = input?.[2 * j] ?? 0
        const roll = input?.[2 * j + 1] ?? 0
        link.rotation.set(
          pitch + 0.02 * Math.sin(t * 1.8 - j * 0.4 + phase),
          0,
          roll + 0.026 * Math.sin(t * 1.32 - j * 0.66 + phase),
        )
        segment.copy(rest).applyQuaternion(link.quaternion).applyQuaternion(parent)
        target.copy(pivot).add(segment)
        const radius = i < 2 ? 0.056 : 0.068
        let changed = false
        for (const { start, delta, inv, radius: r } of contacts) {
          const h = clamp(closest.subVectors(target, start).dot(delta) * inv, 0, 1)
          closest.copy(start).addScaledVector(delta, h)
          if (target.distanceToSquared(closest) < (r + radius) ** 2) {
            target
              .sub(closest)
              .setLength(r + radius)
              .add(closest)
            changed = true
          }
        }
        if (changed) {
          const inverse = parent.clone().invert()
          segment.applyQuaternion(inverse).normalize()
          target.sub(pivot).applyQuaternion(inverse).normalize()
          correction.setFromUnitVectors(segment, target)
          link.quaternion.premultiply(correction)
        }
        parent.multiply(link.quaternion)
        pivot.add(segment.copy(rest).applyQuaternion(parent))
      }
    }
    track('Pony', cloth?.ponytail, 1, 0)
    track('Veil', cloth?.veil, 0, 0.59)
    track('Fan', cloth?.fan, 0, -0.48)
  }

  // The same hinge transforms drive the exported motion and the in-game skin.
  // Resample the simulation's cloth rings, then enforce a clearance cone in the
  // pelvis frame so that a raised thigh cannot overtake a trailing panel.
  private skirt(cloth: HeroMotion['costume'], t: number) {
    const left = this.bone('leftUpperLeg').rotation
    const right = this.bone('rightUpperLeg').rotation
    const sway = (cloth?.skirt ?? 0) + 0.022 * Math.sin(2.7 * t)
    const displacement = cloth?.pleats
    for (const { name, phase, radial, axis } of panels) {
      const { x, z } = radial
      const push = Math.max(
        0,
        (-left.x * z + left.z * x) * clamp(0.72 + x, 0, 1),
        (-right.x * z + right.z * x) * clamp(0.72 - x, 0, 1),
      )
      const contact = Math.max(0, push - 0.2)
      const sector = Math.floor(phase)
      let previous = 0
      for (let row = 0; row < ROWS; row++) {
        const i = row * SECTORS
        const extension = displacement
          ? lerp(
              displacement[i + sector],
              displacement[i + ((sector + 1) % SECTORS)],
              phase - sector,
            )
          : 0
        const target = clamp(extension * 3.7 + contact * (0.5 + row * 0.14), -0.09, 0.85)
        const joint = this.bone(name + row)
        joint.quaternion.setFromAxisAngle(axis, target - previous)
        joint.rotateY(-sway * 0.24)
        previous = target
      }
    }
  }

  pose(motion: HeroMotion, t: number, charge: number) {
    const { stride, move, grip, speed, fallen, costume: cloth } = motion
    const action = beat(move, motion.progress)
    const { wind, drive, brace, kick, follow, whirling } = action
    const run = smoothstep(7, 21, speed)
    const walk = smoothstep(0, 7, speed)
    const breath = Math.sin(t * 2.08)
    const cycle = Math.sin(stride) * walk
    const step = Math.cos(stride) * walk
    const fist = move === 'left' ? 1 : move === 'right' || move === 'bite' ? -1 : 0
    const slam = move === 'smash' ? drive : 0
    const roar = move === 'roar' ? brace : 0
    const power = Math.max(charge, 0.83 * (cloth?.grasp ?? Number(grip)))
    const hips = this.bone('hips')
    const twist = fist * (0.41 * wind - 0.62 * drive) - 0.34 * whirling + 0.22 * kick - 0.18 * power
    const roll = 0.038 * step + 0.094 * kick - 0.059 * fist * drive
    hips.rotation.set(0, 0.074 * cycle + 0.28 * twist, roll, 'YXZ')
    this.feet(motion, action, run, walk, power)
    const lean =
      0.048 * walk +
      0.112 * run +
      0.422 * slam -
      0.145 * roar +
      0.126 * follow -
      0.083 * kick +
      0.083 * wind * fist * fist
    this.bone('spine').rotation.set(0.68 * lean, -0.106 * cycle + 0.42 * twist, -0.73 * roll)
    this.bone('chest').rotation.set(
      0.32 * lean - 0.023 * breath - 0.04 * power,
      -0.061 * cycle + 0.26 * twist,
      0.036 * fist * drive,
    )
    this.bone('upperChest').rotation.set(
      0.025 * power,
      -0.033 * cycle + 0.15 * twist,
      0.039 * whirling,
    )
    this.bone('neck').rotation.set(-0.31 * lean, -0.32 * twist, -0.17 * roll)
    this.bone('head').rotation.set(
      0.035 - 0.025 * breath - 0.204 * roar - 0.16 * lean + 0.07 * slam,
      0.08 * cycle - 0.57 * twist + 0.085 * Math.sin(t * 0.93) * (1 - brace),
      0.024 * breath,
    )
    this.arms(motion, action, cycle, run, walk, charge, breath)
    for (const side of arms) {
      const locks = side === 'left' ? cloth?.left : cloth?.right
      for (let i = 0; i < 2; i++) {
        this.bone(side + 'Curl' + i).rotation.set(
          -0.12 * (locks?.[i * 2] ?? 0) - 0.022 * breath,
          0,
          0.26 * (locks?.[i * 2 + 1] ?? 0),
        )
      }
      const response = side === 'left' ? cloth?.supportL : cloth?.supportR
      this.bone(side === 'left' ? 'BustL0' : 'BustR0').rotation.set(
        response?.[0] ?? 0,
        response?.[1] ?? 0,
        response?.[2] ?? 0,
      )
      this.correctives(side, side === 'left' ? cloth?.flexL : cloth?.flexR)
    }
    this.skirt(cloth, t)
    this.hair(cloth, t)
    const blink = smoothstep(0.105, 0.012, Math.abs((t % 3.7) - 3.45))
    const alert = (1 - blink) * (fallen ? 0 : 1)
    const glance = (0.17 * Math.tanh(3 * Math.sin(t * 1.35)) - 0.24 * twist - 0.08 * cycle) * alert
    const level = (0.08 * Math.sin(t * 1.6) + 0.28 * roar - 0.22 * slam) * alert
    return [
      blink,
      Math.max(roar, charge * 0.74, follow * 0.53),
      motion.showroom ? 0.33 * alert : 0,
      Math.max(brace, charge) * alert,
      Number(fallen) * (1 - blink),
      Math.max(0, glance),
      Math.max(0, -glance),
      Math.max(0, level),
      Math.max(0, -level),
    ]
  }
}
