import { add, axisAngle, quat, quatMul, rotate, set, v3 } from '../core/math'
import type { Quat, V3 } from '../core/math'
import { axleOffset, gauge, wheelRadius } from '../core/rail-stock'
import { Batch, Material, Shape } from '../core/scene'

const across = axisAngle(v3(0, 0, 1), Math.PI / 2)
const X = v3(1, 0, 0)
const metal = Material.Metal
const rail = gauge / 2
const webFace = rail + 0.068
const capFace = 1.165

// Local origin is the rail head, not the centre of the released truck.
export function bogie(engine: boolean): Batch {
  const out = new Batch(57)
  const journal = engine ? 0.302 : 0.274
  const tread = 2 * wheelRadius
  const frame = engine ? 0x46494a : 0x685144
  const web = engine ? 0x463c37 : 0x51392d

  // The bowl reaches the pivot at 940 mm. Recess its ends behind the
  // guides so the lip above the springs and the upper chord cast separately.
  out.box(0, 0.692, 0, 1.86, 0.496, 0.456, 0x242121, metal)
  out.box(0, 0.452, 0, 2.29, 0.073, 0.499, 0x806953, metal)
  for (let side = -1; side <= 1; side += 2) {
    const x = side * 1.011
    out.box(x, 0.742, 0, 0.217, engine ? 0.142 : 0.105, 2.043, frame, metal)
    out.box(x, 0.14, 0, 0.253, 0.12, 0.619, frame, metal)
    // Three compressed columns. Only the outer turns stand proud of the
    // dark inner springs; leave a slit between neighbouring coils.
    const pitch = axisAngle(X, side * 0.119)
    for (let i = -1; i <= 1; i++) {
      const z = i * 0.163
      out.shape(Shape.Cylinder, x, 0.308, z, 0.142, 0.224, 0.142, 0x39332e, metal)
      for (let j = -1; j <= 1; j += 2)
        out.rotatedBox(side * 1.073, 0.308 + j * 0.042, z, 0.057, 0.043, 0.137,
          pitch, 0x6d6156, metal)
    }
    // Pedestal, spring guide and rising tension member enclose a real
    // lightening window. The wheel runs behind it, not through the casting.
    for (let end = -1; end <= 1; end += 2) {
      out.box(x, 0.539, end * axleOffset, 0.246, 0.346, 0.345, frame, metal)
      out.box(x, 0.459, end * 0.294, 0.227, 0.541, 0.094, frame, metal)
      out.rotatedBox(x, 0.343, end * 0.549, 0.236, engine ? 0.161 : 0.128, 0.758,
        axisAngle(X, -end * 0.54), frame, metal)
    }
  }

  // The tie pulls on both beams. Their ends ride in the guides and the
  // shoes are tangent to the treads, outside the path of the inner flange.
  out.box(0.17, 0.395, 0, 0.047, 0.047, 0.66, 0x795645, metal)
  for (let end = -1; end <= 1; end += 2) {
    const z = end * axleOffset
    const rake = axisAngle(X, -end * 0.145)
    out.box(0, 0.395, end * 0.315, 2.052, 0.101, 0.117, 0x453c35, metal)
    out.shape(Shape.Cylinder, 0, wheelRadius, z, journal, 2 * capFace, journal,
      engine ? 0x646668 : 0x6d5647, metal, across)
    for (let side = -1; side <= 1; side += 2) {
      out.rotatedBox(side * rail, 0.394, end * 0.377, 0.104, 0.374, 0.073, rake, 0x795f4e, metal)
      // Keep a tread vertex at six o'clock as the face turns. Only the
      // inboard lip dips below datum. A narrow polished rim surrounds the web.
      out.shape(Shape.Cylinder, side * (rail - 0.068), wheelRadius, z,
        tread + 0.036, 0.028, tread + 0.036, 0x413833, metal, across)
      out.shape(Shape.Cylinder, side * rail, wheelRadius, z,
        tread, 0.112, tread, 0xaaa79d, metal, across)
      out.shape(Shape.Cylinder, side * (webFace - 0.008), wheelRadius, z,
        0.865, 0.016, 0.865, web, metal, across)
    }
  }
  return out
}

// Face plates, witness marks and the three bosses on each bearing cap
// rotate as one wheelset. The structural wheels and journals remain in
// the truck skin when it parts from the train.
const faces = new Batch(10)
for (let side = -1; side <= 1; side += 2) {
  faces.shape(Shape.Cylinder, side * (webFace + 0.003), 0, 0,
    0.777, 0.013, 0.777, 0x42332c, metal, across)
  faces.box(side * (webFace + 0.01), -0.337, 0, 0.009, 0.086, 0.027, 0xc6b494, Material.Paint)
  for (let i = 0; i < 3; i++) {
    const a = i * 2 * Math.PI / 3
    faces.rotatedBox(side * (capFace + 0.013), 0.076 * Math.cos(a), 0.076 * Math.sin(a),
      0.037, 0.048, 0.048, axisAngle(X, a), 0x938674, metal)
  }
}

const quarter = axisAngle(X, -Math.PI / 2)
const orientation = quat(), point = v3()

export function rollingCaps(out: Batch, at: V3, rotation: Quat, angle: number): void {
  // Positive X rotation carries the bottom of the wheel back toward -Z.
  quatMul(rotation, axisAngle(X, angle, orientation), orientation)
  for (let end = 1; end >= -1; end -= 2) {
    if (end < 0) quatMul(orientation, quarter, orientation)
    rotate(rotation, set(point, 0, wheelRadius, end * axleOffset), point)
    out.appendTransformed(faces, add(point, at, point), orientation)
  }
}
