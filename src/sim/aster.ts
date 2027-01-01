import { Quaternion, Vector3, type Bone, type SkinnedMesh } from 'three'
import type { Beams, HeroMotion, SkinPose } from '../core/scene'
import { clamp, lerp, smoothstep } from '../core/math'
import { Drape } from './drape'
import { SlidingJoint } from './correctives'
import { beat, GAIT } from './choreography'

const arms = ['left', 'right'] as const
const fingers = ['Index', 'Middle', 'Ring', 'Little']
type ActionBeat = ReturnType<typeof beat>

function kneel(motion: HeroMotion) {
  return motion.fallen ? smoothstep(0.06, 1.16, motion.fallAge ?? 2) : 0
}

// Travel around the shoulder socket rather than cutting a straight chord
// through it. Bend and direction then ease independently through the arc.
function arc(from: Vector3, to: Vector3, fraction: number) {
  if (fraction <= 0) return from
  if (fraction >= 1) return from.copy(to)
  const a = from.length()
  const b = to.length()
  const angle = Math.acos(clamp(from.dot(to) / (a * b), -1, 1))
  if (angle < 0.01) return from.lerp(to, fraction)
  return from
    .multiplyScalar(Math.sin((1 - fraction) * angle) / a)
    .addScaledVector(to, Math.sin(fraction * angle) / b)
    .setLength(lerp(a, b, fraction))
}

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
  const radius = Math.sqrt(Math.max(0, a * a - along * along))
  if (!leg && radius > 0.001) {
    // The set of valid elbows is a circle. Slide on that circle towards
    // the outside of the rib cage, without moving the wrist or changing
    // either link length.
    const sign = upper.name.startsWith('left') ? 1 : -1
    const out = new Vector3(sign, 0, 0).addScaledVector(axis, -sign * axis.x)
    const span = radius * out.length()
    const minimum = 0.054 - 0.024 * smoothstep(0.1, 0.24, along * axis.z)
    const distance = sign * (along * axis.x + radius * pole.x)
    if (span > 0.001 && distance < minimum) {
      out.normalize()
      const current = Math.acos(clamp(pole.dot(out), -1, 1))
      const limit = Math.acos(clamp((minimum - sign * along * axis.x) / span, -1, 0.98))
      if (current > limit) {
        pole.addScaledVector(out, -pole.dot(out)).setLength(Math.sin(limit))
        pole.addScaledVector(out, Math.cos(limit))
      }
    }
  }
  const elbow = pole.multiplyScalar(radius).addScaledVector(axis, along)
  upper.quaternion.setFromUnitVectors(lower.position.clone().normalize(), elbow.clone().normalize())
  const forearm = axis
    .multiplyScalar(d)
    .sub(elbow)
    .normalize()
    .applyQuaternion(upper.quaternion.clone().invert())
  lower.quaternion.setFromUnitVectors(end.position.clone().normalize(), forearm)
  if (!leg) {
    // Turn the upper arm into the bend, not the whole hand. Cancel the
    // axial twist below the elbow so that both IK endpoints stay put.
    const roll = new Quaternion().setFromAxisAngle(
      lower.position.clone().normalize(),
      -Math.sign(lower.position.x) * 0.42 * forearm.y,
    )
    upper.quaternion.multiply(roll)
    lower.quaternion.premultiply(roll.invert())
  }
}
export const ASTER_HEIGHT_SCALE = 34

// All animation is sampled from the captured simulation tick and its time. No
// variable-rate integration, including when frames are replayed out of order.
export class AsterRig {
  private joints = new Map<string, Bone>()
  private restHeight: number
  private drape: Drape
  private slides = new Map<string, SlidingJoint>()
  constructor(readonly mesh: SkinnedMesh) {
    for (const b of mesh.skeleton.bones) this.joints.set(b.name, b)
    this.restHeight = this.bone('hips').position.y
    for (const side of arms) {
      for (const name of ['Deltoid', 'Elbow'])
        this.slides.set(side + name, new SlidingJoint(this.bone(side + name)))
    }
    this.drape = new Drape((name) => this.bone(name))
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
    const { move, stride, travel, signature } = motion
    const down = kneel(motion)
    const { brace, drive, kick, follow, wind } = a
    const hips = this.bone('hips')
    const punch = move === 'left' ? 1 : move === 'right' || move === 'bite' ? -1 : 0
    const combat = Math.max(power, brace, signature === 'caldera' ? 0.65 : 0)
    const stagger = signature
      ? signature === 'caldera'
        ? -0.122
        : 0.092
      : punch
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
    const away =
      0.019 * liftSide +
      0.066 * kick -
      slip +
      (signature ? (signature === 'caldera' ? 0.028 : -0.045) : 0)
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
    const drop = Math.sin(Math.PI * down)
    if (down) hips.position.lerp(new Vector3(-0.052 * drop, 0.4987, 0.061), down)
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
      // Slide the trailing toe back before loading the knee. Keeping the
      // ankle directly underneath lets the calf cut into the hamstring.
      const tuck = down + 0.071 * s * drop
      const roll = lerp(
        walk * flight * (0.19 + 0.26 * run) * Math.sin(Math.PI * (1.5 * swing + 0.13)) +
          raised * 0.16,
        1.38,
        tuck,
      )
      const yaw = s * (0.078 + 0.14 * combat) + 0.13 * lateral * walk
      const sin = Math.sin(roll)
      const cos = Math.cos(roll)
      // Support function of the heel tip and the four stations of the
      // bevel under the toes. The last three take load when kneeling.
      const height =
        Math.max(
          157 * cos - 32 * sin,
          157 * cos + 115 * sin,
          155.31 * cos + 116.2 * sin,
          153.299 * cos + 117.464 * sin,
          150.921 * cos + 118.856 * sin,
        ) / 720
      const lift = lerp(flight * (0.068 + 0.112 * run) * walk, 0.308, raised) * (1 - down)
      const lateralGap = spread - 0.016 * walk + 0.135 * Math.abs(lateral) * walk
      const target = new Vector3(
        lerp(s * lateralGap + lateral * path + 0.041 * raised, s * 0.083, down),
        height + lift,
        lerp(-0.024 + ahead * path * (1 - raised) + s * stagger + 0.132 * raised, -0.28, tuck),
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
      const pole = new Vector3(
        lerp(s * (0.14 + 0.26 * combat) + 0.13 * lateral, s * 0.045, down),
        0,
        1,
      ).applyQuaternion(inverse)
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
    const { move, signature } = motion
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
      const trail = run * smoothstep(0.06, 0.98, -pump)
      const target = new Vector3(
        s * (0.17 + 0.016 * breath + 0.033 * walk - 0.03 * run + 0.03 * trail),
        -0.454 +
          0.036 * walk +
          0.09 * run +
          Math.max(0, pump) * (0.036 + 0.1 * run) -
          0.079 * trail,
        // The leading hand can reach farther forward than the trailing hand
        // can swing back. Keep the wrist near the hip at maximum retraction.
        0.044 + 0.024 * walk + 0.126 * run + (0.167 + 0.042 * run) * pump + 0.022 * trail,
      )
      const pole = new Vector3(
        (0.31 + 0.44 * brace + 0.42 * grip + 0.29 * charge + 0.052 * trail) * s,
        -0.48 - 0.13 * run,
        -1,
      )
      if (punch) {
        const guard =
          s === punch
            ? new Vector3(s * 0.119, -0.091, 0.243)
            : new Vector3(-s * 0.036, -0.018 + s * 0.034, 0.269)
        arc(target, guard, brace)
        if (s === punch) {
          const high = move === 'bite' ? 0.12 : 0
          const aim = local(s * 0.047, 1.378 + high, 0.76)
          arc(target, aim.setLength(0.569), a.before < 1 ? smoothstep(0.4, 1, a.before) : strike)
        }
        pole.y -= brace * 0.57
      }
      if (move === 'smash') {
        const rise = smoothstep(0, 0.53, a.before)
        const overhead = local(s * 0.207, 1.946 + 0.047 * s, 0.215)
        const sweep = smoothstep(0.47, 1, a.before)
        arc(overhead, local(s * 0.097, 0.63 + 0.037 * s, 0.63), sweep)
        arc(target, overhead, Math.min(rise, brace))
        target.x += s * 0.075 * Math.sin(Math.PI * sweep)
        pole.x += s * 0.35 * wind
      }
      if (move === 'stomp') {
        target.lerp(
          local(s * (0.43 + s * 0.093), 1.11 - s * 0.17, 0.26 - s * 0.18),
          Math.max(kick, brace),
        )
        target.lerp(local(s * 0.371, 0.93 + s * 0.06, 0.16 + s * 0.09), drive)
      }
      if (move === 'tail') {
        arc(
          target,
          s === 1 ? new Vector3(0.52, 0.036, 0.12) : new Vector3(0.016, -0.036, 0.288),
          Math.max(whirling, brace),
        )
      }
      if (move === 'roar') {
        arc(target, local(s * 0.458, 1.41 + s * 0.297, 0.129), roar)
        pole.x += s * 0.25 * roar
      }
      if (grip) arc(target, local(s * 0.22, 1.28 + 0.04 * s, 0.43), grip)
      if (center && charge) {
        // Aim at the actual simulation origin, not the screen-space reticle.
        const aim = local(
          s * 0.152 + clamp(center.x * 0.52, -0.1, 0.1),
          clamp(center.y - 0.045, 0.96, 1.72),
          Math.max(0.35, center.z - 0.12),
        ).clampLength(0.37, 0.518)
        aim.x = s * Math.max(0.081, s * aim.x)
        arc(target, aim, smoothstep(0.03, 0.94, charge))
        pole.y -= charge * 0.65
      }
      let close = Math.max(punch ? brace : 0, smash, kick * 0.72, 0.56 * grip, 0.31 * run)
      let spread = Math.max(roar, charge, whirling)
      let wrist = 0.12 - 1.18 * charge - 0.36 * strike - 0.57 * grip
      let angle = -s * (0.062 + 0.105 * roar - 0.1 * strike)
      if (motion.fallen) {
        const down = kneel(motion)
        const settle = smoothstep(0.83, 1.87, motion.fallAge ?? 3)
        const braceFall =
          s === 1
            ? new Vector3(0.126, -0.34 - 0.047 * settle, 0.305)
            : new Vector3(-0.14, -0.36 + 0.083 * settle, 0.282 + 0.059 * settle)
        arc(target, braceFall, down)
        close = lerp(close, 0.21 + 0.12 * s, down)
        wrist += 0.29 * s * down
      }
      if (signature) {
        if (signature === 'vesper') {
          if (s === -1) {
            target.set(-0.271, -0.076 + 0.026 * breath, 0.319)
            pole.set(-0.48, -1, -0.33)
            wrist = -2.18
            angle = -0.27
            spread = 0.52
          } else {
            target.set(0.018, -0.277 + 0.003 * breath, 0.066)
            pole.set(1, -0.29, -0.74)
            close = 0.04
            wrist = 0.94
            angle = 0.31
          }
        } else if (signature === 'caldera') {
          target.set(s * 0.053, s === 1 ? 0.028 + 0.012 * breath : -0.118, 0.268 + s * 0.034)
          pole.set(s * 0.85, -1.12, -0.55)
          wrist = -0.74
          close = 0.94
        } else {
          target.set(
            s * 0.256,
            s === 1 ? -0.21 + 0.018 * breath : 0.019 + 0.023 * breath,
            s === 1 ? 0.129 : 0.303,
          )
          pole.set(s * 0.49, -1, -0.32)
          spread = 0.96
          angle = s === 1 ? -0.39 : -0.51
          wrist = s === 1 ? 0.19 : -0.82
        }
      }
      solve(upper, lower, hand, target, pole, 0.012 - 0.01 * strike)
      // Let the clavicle travel with the reach. Take the same rotation out
      // of the upper arm: the wrist follows the socket without double turning.
      const direction = new Vector3(s, 0, 0).applyQuaternion(upper.quaternion)
      const lift = 0.089 * direction.y + 0.121 * smoothstep(-0.12, 0.93, direction.y)
      const follow = new Quaternion().setFromAxisAngle(
        new Vector3(0, 1, 0),
        -s * direction.z * 0.168,
      )
      follow.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), s * lift))
      shoulder.quaternion.multiply(follow)
      upper.quaternion.premultiply(follow.invert())
      this.bone(side + 'Pronation').rotation.x = 0.44 * wrist
      this.bone(side + 'Radius').rotation.x = 0.85 * wrist
      hand.rotation.set(wrist, 0.05 * s, angle)
      this.hand(side, s, close, spread)
    }
  }

  palm(side: (typeof arms)[number]) {
    return new Vector3(side === 'left' ? 0.062 : -0.062, 0, 0).applyMatrix4(
      this.bone(side + 'Hand').matrixWorld,
    )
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
      beams.add(this.palm(side), center, 0.33 + 0.38 * charge, color, 1.55 * strength)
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
      // Curl the smaller fingers first. Let the index lead a cast and relax
      // the last two joints when open instead of forming a flat fan.
      const fold = smoothstep(0, 0.997 - i * 0.055, closed)
      const relaxed = [0.097, 0.17, 0.24, 0.29][i]
      const curl = relaxed * (1 - open * 0.76)
      const spread = sign * [-0.132, -0.027, 0.046, 0.145][i] * (0.38 + 0.67 * open) * (1 - fold)
      const lift = open * [-0.19, -0.065, 0.025, 0.093][i]
      const knuckle = lerp(0.95 * curl + lift, [1.49, 1.5, 1.43, 1.33][i], fold)
      const middle = lerp(1.32 * curl + 0.048 * open, [1.45, 1.5, 1.44, 1.37][i], fold)
      const tip = lerp(0.72 * curl + 0.104 * open, [0.88, 0.96, 0.89, 0.84][i], fold)
      this.bone(name + 'Proximal').rotation.set(
        i === 3 ? -0.086 * fold : 0,
        spread,
        -sign * knuckle,
      )
      this.bone(name + 'Intermediate').rotation.z = -sign * middle
      this.bone(name + 'Distal').rotation.z = -sign * tip
    }
    // Oppose the thumb only after the fingertips have rolled in. Passing
    // across the palm at the same rate pushes it through the index finger.
    const oppose = smoothstep(0.54, 1, closed)
    this.bone(side + 'ThumbMetacarpal').rotation.set(
      0.056 * tension,
      sign * (-0.226 * tension - 0.24 * open),
      -sign * 0.692 * tension,
    )
    this.bone(side + 'ThumbProximal').rotation.set(
      0,
      sign * (0.19 * tension + 0.124 * oppose),
      -sign * 0.105 * tension,
    )
    this.bone(side + 'ThumbDistal').rotation.set(
      0,
      sign * (0.27 * tension + 0.566 * oppose),
      -sign * 0.062 * tension,
    )
  }

  private correctives(side: string, load?: number[]) {
    const shoulder = this.bone(side + 'UpperArm')
    const elbow = this.bone(side + 'LowerArm')
    const knee = this.bone(side + 'LowerLeg')
    this.slides.get(side + 'Deltoid')!.pose(shoulder)
    this.slides.get(side + 'Elbow')!.pose(elbow)
    this.bone(side + 'Deltoid')
      .quaternion.identity()
      .slerp(shoulder.quaternion, 0.45)
    const hinge = this.bone(side + 'Elbow')
    hinge.quaternion.identity().slerp(elbow.quaternion, 0.5)
    // Follow the inside of the bend as the upper and lower arm converge.
    // Restoring depth there avoids a thin, tube-like crook at high flexion.
    const flex = 1 - elbow.quaternion.w ** 2
    const sign = side === 'left' ? 1 : -1
    const fold = new Vector3(sign, 0, 0).applyQuaternion(elbow.quaternion)
    fold.x -= sign
    hinge.position.addScaledVector(fold, (5.1 / 720) * flex)
    hinge.scale.set(1 - 0.144 * flex, 1 + 0.255 * flex, 1 + 0.364 * flex)
    this.bone(side + 'Knee')
      .quaternion.identity()
      .slerp(knee.quaternion, 0.5)

    // Longitudinal shortening compensates for lateral expansion: the product
    // of the three scales is one. The humanoid chain stays at bind length.
    const bicep = 1 + 0.044 * (load?.[0] ?? 0) + 0.054 * flex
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
    const down = new Vector3(0, -1, 0).applyQuaternion(anchor.clone().invert())
    // Once the head bows past the shoulder, the bound locks ride over the
    // collar rather than hanging straight through the raised upper arms.
    const gravity = clamp(-Math.atan2(down.z, -down.y), -0.68, 0.42)
    const bank = clamp(Math.atan2(down.x, -down.y), -0.35, 0.35)
    for (const side of arms) {
      const s = side === 'left' ? 1 : -1
      const offsets = s === 1 ? cloth?.accentsL : cloth?.accentsR
      const breeze = Math.sin(2.8 * t + 0.55 * s)
      this.bone(side + 'Fringe0').rotation.set(
        Math.min(0.015, (offsets?.[0] ?? 0) + 0.104 * gravity - 0.009 - 0.012 * breeze),
        0,
        (offsets?.[1] ?? 0) + 0.017 * breeze,
      )
      this.bone(side + 'Earring0').rotation.set(
        clamp(gravity + (offsets?.[2] ?? 0) + 0.046 * breeze, -0.91, 0.74),
        0,
        clamp(bank + (offsets?.[3] ?? 0) + 0.035 * breeze, -0.39, 0.39),
      )
    }
    const root = this.bone('Pony0')
    const elbow = contacts[2].start
    // Distribute an approaching elbow over the full length of the ponytail,
    // rather than flipping just the last link as the arm passes its tip.
    const yieldToArm =
      smoothstep(-0.028, -0.161, elbow.z) *
      smoothstep(0.109, 0.22, elbow.x) *
      smoothstep(1.04, 1.19, elbow.y) *
      (1 - smoothstep(1.55, 1.75, elbow.y))
    origin.add(root.position.clone().applyQuaternion(anchor))
    root.rotation.set(
      (cloth?.ponytail[0] ?? 0) +
        0.016 * Math.sin(t * 1.8) +
        0.033 +
        0.142 * yieldToArm +
        0.096 * gravity,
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
        const suspend = [0.32, 0.31, 0.21, 0.16][i]
        link.rotation.set(
          pitch + suspend * gravity + 0.025 * Math.sin(t * 1.8 - j * 0.4 + phase),
          0,
          roll + suspend * bank + 0.029 * Math.sin(t * 1.32 - j * 0.66 + phase),
        )
        segment.copy(rest).applyQuaternion(link.quaternion).applyQuaternion(parent)
        target.copy(pivot).add(segment)
        const radius = i < 2 ? 0.056 : 0.061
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

  pose(motion: HeroMotion, t: number, charge: number) {
    const { stride, move, grip, speed, fallen, costume: cloth, signature } = motion
    const action = beat(move, motion.progress)
    const { wind, drive, brace, kick, follow, whirling } = action
    const down = kneel(motion)
    const bow = fallen ? smoothstep(0.81, 2.2, motion.fallAge ?? 3) : 0
    const run = smoothstep(7, 21, speed) * (1 - down)
    const walk = smoothstep(0, 7, speed) * (1 - down)
    const breath = Math.sin(t * 2.08)
    const cycle = Math.sin(stride) * walk
    const step = Math.cos(stride) * walk
    const fist = move === 'left' ? 1 : move === 'right' || move === 'bite' ? -1 : 0
    const slam = move === 'smash' ? drive : 0
    const roar = move === 'roar' ? brace : 0
    const power = Math.max(charge, 0.83 * (cloth?.grasp ?? Number(grip)))
    const hips = this.bone('hips')
    const stance = signature ? { vesper: -0.14, caldera: 0.29, nacre: -0.25 }[signature] : 0
    const twist =
      fist * (0.41 * wind - 0.62 * drive) - 0.34 * whirling + 0.22 * kick - 0.18 * power + stance
    const drop = Math.sin(Math.PI * down)
    const roll =
      0.038 * step +
      0.094 * kick -
      0.059 * fist * drive +
      0.105 * drop +
      (signature ? 0.091 + 0.013 * breath : 0)
    hips.rotation.set(0, 0.074 * cycle + 0.28 * twist, roll, 'YXZ')
    this.feet(motion, action, run, walk, power)
    const lean =
      0.12 * down +
      0.44 * bow +
      0.048 * walk +
      0.112 * run +
      0.422 * slam -
      0.145 * roar +
      0.126 * follow -
      0.083 * kick +
      0.083 * wind * fist * fist
    this.bone('spine').rotation.set(
      0.68 * lean,
      -0.106 * cycle + 0.42 * twist + 0.087 * bow,
      -0.73 * roll - 0.071 * bow,
    )
    this.bone('chest').rotation.set(
      0.32 * lean - 0.023 * breath - 0.04 * power + 0.074 * drop,
      -0.061 * cycle + 0.26 * twist + 0.073 * bow,
      0.036 * fist * drive + 0.071 * drop,
    )
    this.bone('upperChest').rotation.set(
      0.025 * power,
      -0.033 * cycle + 0.15 * twist,
      0.039 * whirling,
    )
    this.bone('neck').rotation.set(
      -0.31 * lean + 0.37 * bow,
      -0.32 * twist,
      -0.17 * roll + 0.13 * bow,
    )
    this.bone('head').rotation.set(
      0.035 - 0.025 * breath - 0.204 * roar - 0.16 * lean + 0.07 * slam + (signature ? 0.067 : 0),
      0.08 * cycle -
        0.57 * twist +
        0.085 * Math.sin(t * 0.93) * (1 - brace) +
        (signature ? { vesper: -0.32, caldera: 0.27, nacre: -0.41 }[signature] : 0),
      0.024 * breath + (signature ? 0.054 : 0),
    )
    const swing = cloth ? cloth.armSwing * (1 - down) : walk
    const effort = cloth ? cloth.armDrive * (1 - down) : run
    this.arms(motion, action, Math.sin(stride) * swing, effort, swing, charge, breath)
    for (const side of arms) {
      const locks = side === 'left' ? cloth?.left : cloth?.right
      const sign = side === 'left' ? 1 : -1
      const guard = sign === fist ? drive : 0
      const turn = Math.max(0, sign * (this.bone('head').rotation.y + this.bone('neck').rotation.y))
      for (let i = 0; i < 2; i++) {
        this.bone(side + 'Curl' + i).rotation.set(
          -0.14 * (locks?.[i * 2] ?? 0) -
            0.022 * breath -
            (i ? 0.23 : 0.49) * turn -
            0.075 * guard -
            0.133 * bow -
            (signature === 'caldera' ? 0.059 : 0),
          0,
          0.26 * (locks?.[i * 2 + 1] ?? 0) - sign * guard * (i ? 0.075 : 0.136),
        )
      }
      const response = side === 'left' ? cloth?.supportL : cloth?.supportR
      this.bone(side === 'left' ? 'BustL0' : 'BustR0').rotation.set(
        response?.[0] ?? 0,
        response?.[1] ?? 0,
        response?.[2] ?? 0,
      )
      this.bone(side === 'left' ? 'BustL1' : 'BustR1').rotation.x = response?.[3] ?? 0
      this.correctives(side, side === 'left' ? cloth?.flexL : cloth?.flexR)
    }
    this.drape.pose(cloth?.fabric, t)
    this.hair(cloth, t)
    const blinkClock = (t + 0.11 * Math.sin(1.03 * t)) % 3.7
    const blink = Math.max(
      bow,
      smoothstep(3.36, 3.427, blinkClock) * (1 - smoothstep(3.478, 3.602, blinkClock)),
    )
    const alert = (1 - blink) * (fallen ? 0 : 1)
    // Fixate between short glances. Eyes lead a turn and find the target
    // before the hands arrive, instead of drifting through the full strike.
    const settle = 1 - Math.max(charge, roar, drive)
    const look = Math.tanh(11 * Math.sin(t * 1.35 + 0.48 * Math.sin(t * 2.27)))
    const glance =
      ((0.135 * look - 0.073 * cycle) * settle - 0.27 * twist - 0.16 * fist * wind) * alert
    const level =
      (0.07 * Math.sin(t * 1.6) * settle +
        0.28 * roar -
        0.22 * slam +
        (signature === 'nacre' ? 0.13 : 0)) *
      alert
    return [
      blink,
      Math.max(roar, charge * 0.74, follow * 0.53),
      motion.showroom ? (signature === 'caldera' ? 0.07 : 0.38) * alert : 0,
      Math.max(brace, charge, signature === 'caldera' ? 0.49 : 0) * alert,
      down * (1 - blink),
      Math.max(0, glance),
      Math.max(0, -glance),
      Math.max(0, level),
      Math.max(0, -level),
    ]
  }
}
