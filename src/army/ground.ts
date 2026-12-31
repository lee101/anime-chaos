import {
  add,
  axisAngle,
  distanceSq,
  length,
  madd,
  quat,
  quatMul,
  rotate,
  set,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import type { Gun } from './fleet'
import type { Unit } from './squad'

const X = v3(1, 0, 0),
  Z = v3(0, 0, 1)
const axle = axisAngle(Z, Math.PI / 2),
  bore = axisAngle(X, Math.PI / 2),
  front = yawQuat(Math.PI)
const paint = Material.Paint,
  metal = Material.Metal,
  rubber = Material.Rubber
const pearl = 0xe8e6de,
  silver = 0xbfc6c6,
  steel = 0x83898a,
  signal = 0xe8361a
const black = 0x181e22,
  tire = 0x24262a,
  tint = 0x143347,
  blue = 0x226aff,
  red = 0xff2315
const sides = [-1, 1]

function interceptor() {
  const body = new Batch(80)
  // Deep splitter under a low, sloping nose. The cockpit narrows twice,
  // leaving room for the raised front and rear wheel shoulders.
  body.box(0, -0.61, 0, 1.78, 0.17, 4.8, black, rubber)
  body.box(0, -0.32, 0, 1.68, 0.56, 4.65, pearl, paint)
  body.shape(Shape.Wedge, 0, -0.035, -1.68, 1.74, 0.27, 1.41, pearl, paint, front)
  body.box(0, 0, 0.32, 1.86, 0.22, 2.8, pearl, paint)
  body.shape(Shape.Wedge, 0, 0.335, -0.85, 1.55, 0.48, 1.27, tint, metal, front)
  body.box(0, 0.335, 0.288, 1.55, 0.48, 1.02, tint, metal)
  body.shape(Shape.Wedge, 0, 0.335, 1.27, 1.55, 0.48, 0.96, tint, metal)
  body.box(0, 0.565, 0.289, 1.47, 0.083, 1.1, silver, paint)
  body.box(0, 0.65, 0.393, 1.51, 0.107, 0.288, black, metal)
  body.box(0, -0.37, -2.333, 1.35, 0.3, 0.069, black, rubber)
  body.box(0, -0.217, 2.32, 1.8, 0.41, 0.12, black, metal)
  body.box(0, 0.07, 1.968, 1.76, 0.19, 0.71, silver, paint)
  for (const s of sides) {
    body.box(s * 0.89, -0.256, 0, 0.17, 0.61, 2.27, pearl, paint)
    body.box(s * 0.932, -0.55, 0, 0.127, 0.12, 2.29, steel, metal)
    body.rotatedBox(s * 0.978, -0.205, 0.23, 0.023, 0.158, 1.52, axisAngle(X, 0.315), signal, paint)
    body.rotatedBox(s * 0.76, 0.304, -0.838, 0.1, 0.113, 1.44, axisAngle(X, -0.359), pearl, paint)
    body.rotatedBox(s * 0.76, 0.303, 1.28, 0.145, 0.15, 1.13, axisAngle(X, 0.46), pearl, paint)
    body.rotatedBox(
      s * 0.545,
      -0.009,
      -1.66,
      0.19,
      0.048,
      1.36,
      quatMul(axisAngle(X, -0.188), yawQuat(-s * 0.245)),
      signal,
      paint,
    )
    body.box(s * 0.668, -0.205, -2.332, 0.476, 0.095, 0.094, 0xd5f4ff, paint, 4.2)
    body.box(s * 0.58, -0.12, 2.388, 0.56, 0.079, 0.024, red, paint, 2.4)
    for (const z of [-1.53, 1.53]) {
      body.box(s * 0.826, -0.005, z, 0.327, 0.16, 1.074, pearl, paint)
      body.box(s * 0.826, 0.08, z, 0.321, 0.035, 0.285, signal, paint)
      body.shape(Shape.Cylinder, s * 0.861, -0.465, z, 0.77, 0.268, 0.77, tire, rubber, axle)
      body.shape(Shape.Cylinder, s * 0.993, -0.465, z, 0.54, 0.018, 0.54, black, metal, axle)
    }
  }
  const far = body.count
  for (const s of sides) {
    body.box(s * 0.785, 0.327, 0.409, 0.049, 0.49, 0.077, black, metal)
    body.box(s * 0.91, 0.163, -0.624, 0.189, 0.105, 0.155, steel, metal)
    body.rotatedBox(s * 0.784, 0.329, -0.18, 0.053, 0.48, 0.055, axisAngle(X, 0.108), black, metal)
    body.box(s * 0.989, -0.008, 0.297, 0.024, 0.052, 0.196, black, metal)
    body.box(s * 0.607, -0.499, 2.348, 0.334, 0.112, 0.081, steel, metal)
    body.box(s * 0.607, -0.499, 2.391, 0.267, 0.078, 0.011, black, rubber)
    body.box(s * 0.75, 0.22, 2.169, 0.06, 0.22, 0.139, black, metal)
    for (let i = 0; i < 3; i++)
      body.box(s * 0.804, 0.175, 1.85 + 0.109 * i, 0.118, 0.025, 0.047, black, metal)
  }
  body.box(0, 0.318, 2.186, 1.914, 0.044, 0.227, black, metal)
  body.box(0, -0.317, 2.384, 0.438, 0.14, 0.018, silver, paint)
  return { body, far }
}

function policeGun(): Gun {
  const traverse = new Batch(2),
    barrel = new Batch(3)
  traverse.shape(Shape.Cylinder, 0, -0.05, 0, 0.337, 0.17, 0.337, steel, metal)
  traverse.box(0, -0.002, 0, 0.299, 0.151, 0.302, black, metal)
  barrel.box(0, 0, -0.17, 0.146, 0.176, 0.475, silver, paint)
  barrel.shape(Shape.Cylinder, 0, 0, -0.562, 0.075, 0.476, 0.075, black, metal, bore)
  barrel.box(0, 0.077, -0.258, 0.054, 0.059, 0.186, black, metal)
  return { pivot: v3(0, 0.64, -0.5), traverse, barrel, reach: 0.8, flare: 0.44 }
}

// Lower run, tangent between the end road wheel and the raised idler,
// then the exposed arc up to the skirt. All distances are to the shoe pin.
const roadY = -0.891,
  wheelPitch = 0.936,
  wheelRadius = 0.475,
  endWheel = 3 * wheelPitch,
  idlerZ = 3.579,
  idlerY = -0.589,
  idlerRadius = 0.395
const rise = idlerY - roadY,
  span = idlerZ - endWheel,
  ramp = Math.atan2(rise, span) + Math.asin((wheelRadius - idlerRadius) / Math.hypot(span, rise)),
  slope = Math.sin(ramp),
  run = Math.cos(ramp),
  incline = span * run + rise * slope
const tangent = endWheel + wheelRadius * ramp,
  wrap = tangent + incline,
  crown = wrap + idlerRadius * (Math.PI - ramp),
  shoePitch = (2 * (crown + idlerZ)) / 58,
  exposed = crown + idlerZ - 3.04

const armour = 0x728587,
  casting = 0x495859,
  shoulder = 0x98a6a3,
  lip = 0x364144

// The nose breaks at the towing beam. Both slopes run back from that edge;
// the narrower lower plate leaves the leading idlers open on either side.
function glacis(body: Batch): void {
  const rake = axisAngle(X, -Math.atan2(0.754, 1.928))
  body.shape(Shape.Wedge, 0, -0.057, -3.192, 2.37, 0.754, 1.928, casting, metal, front)
  body.shape(Shape.Wedge, 0, -0.727, -3.729, 2.08, 0.586, 0.854, lip, metal, axisAngle(X, Math.PI))
  body.rotatedBox(0, -0.026, -3.204, 2.258, 0.093, 2.055, rake, armour, paint)
  body.box(0, -0.431, -4.124, 2.33, 0.119, 0.148, lip, metal)
  body.box(-0.442, 0.242, -2.535, 0.755, 0.231, 0.495, casting, metal)
  body.box(-0.442, 0.283, -2.788, 0.609, 0.093, 0.045, tint, metal)
  body.rotatedBox(-0.442, 0.36, -2.57, 0.79, 0.072, 0.588, axisAngle(X, -0.095), shoulder, paint)
  for (const s of sides) {
    body.rotatedBox(s * 0.944, 0.009, -3.216, 0.139, 0.064, 1.879, rake, shoulder, metal)
    body.rotatedBox(
      s * 1.49,
      0.099,
      -3.278,
      0.803,
      0.111,
      1.752,
      axisAngle(X, -0.294),
      armour,
      paint,
    )
    body.box(s * 1.479, -0.071, -4.021, 0.527, 0.224, 0.258, casting, metal)
    body.box(s * 1.479, -0.091, -4.158, 0.341, 0.11, 0.035, 0xffe8c4, paint, 2.8)
    body.box(s * 1.479, 0.044, -4.028, 0.553, 0.061, 0.322, pearl, paint)
  }
}

function skirts(body: Batch, s: number): void {
  const cant = axisAngle(Z, s * 0.235),
    tuck = axisAngle(Z, -s * 0.282)
  body.box(s * 1.608, -0.013, 0.277, 0.204, 0.49, 6.916, lip, metal)
  body.box(s * 1.453, 0.289, 0.638, 0.741, 0.116, 6.244, armour, paint)
  // Thin lower sections hinge inward under the heavier inclined cassettes.
  // Set the first and last high to clear the belt as it rounds the idlers.
  for (let i = 0; i < 7; i++) {
    const z = -2.632 + 0.994 * i
    const panel = i === 0 ? pearl : i < 3 ? shoulder : armour
    body.rotatedBox(s * 1.759, -0.038, z, 0.141, 0.576, 0.958, cant, panel, paint)
    if (i !== 0 && i !== 6)
      body.rotatedBox(s * 1.808, -0.389, z, 0.128, 0.185, 0.918, tuck, casting, metal)
  }
  body.rotatedBox(
    s * 1.835,
    -0.02,
    -2.632,
    0.018,
    0.203,
    0.799,
    quatMul(cant, axisAngle(X, -0.444)),
    signal,
    paint,
  )
  body.box(s * 1.454, 0.354, -2.124, 0.721, 0.025, 0.462, signal, paint)
}

function crawler() {
  const body = new Batch(104),
    tracks = new Batch(76)
  body.box(0, -0.705, 0.28, 2.04, 0.641, 7.19, lip, metal)
  body.box(0, -0.112, 0.896, 3.213, 0.791, 6.314, casting, metal)
  body.box(0, 0.292, 0.175, 2.284, 0.117, 4.843, shoulder, paint)
  glacis(body)
  body.box(0, 0.318, 3.118, 2.25, 0.108, 1.508, black, metal)
  // Armoured cowl and an off-centre exhaust to leave the left bank clear
  // for the radiator. Both belong to the sprung engine deck.
  body.box(0.798, 0.394, 3.314, 0.689, 0.254, 1.173, steel, metal)
  body.box(0.798, 0.395, 3.906, 0.535, 0.193, 0.089, black, metal)
  body.shape(Shape.Cylinder, 0, 0.357, -0.65, 2.28, 0.176, 2.28, black, metal)
  for (const s of sides) {
    const x = 1.46 * s
    tracks.box(x, -0.618, 0, 0.577, 0.844, 6.93, black, rubber)
    tracks.box(x, -1.311, 0, 0.728, 0.127, 5.789, tire, rubber)
    tracks.box(x, -0.239, 0, 0.586, 0.114, 7.169, tire, rubber)
    for (const end of sides) {
      tracks.rotatedBox(
        x,
        (roadY + idlerY) * 0.5 - 0.381 * run,
        ((endWheel + idlerZ) * 0.5 + 0.381 * slope) * end,
        0.728,
        0.102,
        incline + 0.204,
        axisAngle(X, -end * ramp),
        tire,
        rubber,
      )
      tracks.shape(Shape.Cylinder, x, idlerY, idlerZ * end, 0.751, 0.66, 0.751, tire, rubber, axle)
      tracks.shape(
        Shape.Cylinder,
        s * 1.788,
        idlerY,
        idlerZ * end,
        0.603,
        0.071,
        0.603,
        steel,
        metal,
        axle,
      )
    }
    for (let i = -3; i <= 3; i++) {
      const z = i * wheelPitch
      tracks.shape(Shape.Cylinder, x, roadY, z, 0.897, 0.708, 0.897, tire, rubber, axle)
    }
    skirts(body, s)
    body.box(s * 1.229, -0.019, 4.056, 0.314, 0.124, 0.078, red, paint, 1.32)
  }
  const far = body.count,
    tracksFar = tracks.count
  const louver = axisAngle(X, 0.481)
  for (let i = 0; i < 8; i++)
    body.rotatedBox(-0.357, 0.395, 2.47 + 0.184 * i, 1.401, 0.073, 0.136, louver, steel, metal)
  for (let i = 0; i < 3; i++)
    body.rotatedBox(0.798, 0.519, 3.298 + i * 0.207, 0.573, 0.061, 0.106, louver, black, metal)
  body.box(0.798, 0.523, 2.928, 0.693, 0.044, 0.241, signal, paint)
  for (const s of sides) {
    for (let i = -3; i <= 3; i++) {
      body.box(s * 1.778, 0.222, 0.35 + i * 0.994, 0.138, 0.117, 0.416, casting, metal)
      tracks.shape(
        Shape.Cylinder,
        s * 1.817,
        roadY,
        i * wheelPitch,
        0.699,
        0.051,
        0.699,
        armour,
        metal,
        axle,
      )
      tracks.shape(
        Shape.Cylinder,
        s * 1.864,
        roadY,
        wheelPitch * i,
        0.273,
        0.061,
        0.273,
        lip,
        metal,
        axle,
      )
    }
    for (const end of sides) {
      tracks.shape(
        Shape.Cylinder,
        s * 1.821,
        idlerY,
        idlerZ * end,
        0.457,
        0.049,
        0.457,
        black,
        metal,
        axle,
      )
      tracks.shape(
        Shape.Cylinder,
        s * 1.866,
        idlerY,
        idlerZ * end,
        0.171,
        0.064,
        0.171,
        shoulder,
        metal,
        axle,
      )
    }
    // Dust separators discharge outboard of the engine, above the return.
    const cant = axisAngle(Z, s * 0.235)
    body.rotatedBox(s * 1.833, -0.02, 3.332, 0.019, 0.339, 0.719, cant, black, metal)
    for (let i = -1; i <= 1; i++)
      body.rotatedBox(
        s * (1.852 - i * 0.023),
        -0.016 + i * 0.096,
        3.332,
        0.079,
        0.037,
        0.747,
        axisAngle(Z, -s * 0.38),
        shoulder,
        metal,
      )
    body.box(s * 0.812, -0.106, 4.054, 0.404, 0.284, 0.151, black, metal)
  }
  return { body, far, tracks, tracksFar }
}

// A triangular buttress in plan supports two opposed faces. The shoulder
// runs outwards and aft from the mantlet; the gun stays land on its ridge.
function cheek(out: Batch, s: number): void {
  const sweep = yawQuat(-s * (Math.PI - Math.atan2(1.13, 0.775)))
  const span = Math.hypot(1.13, 0.775)
  const upper = quatMul(sweep, axisAngle(X, Math.atan2(0.401, 0.357)))
  out.shape(
    Shape.Wedge,
    s * 0.868,
    -0.03,
    -0.59,
    0.769,
    0.775,
    1.13,
    casting,
    metal,
    quatMul(front, axisAngle(Z, (s * Math.PI) / 2)),
  )
  out.shape(Shape.Wedge, s * 1.012, 0.1695, -0.69, span, 0.401, 0.357, shoulder, paint, sweep)
  out.shape(
    Shape.Wedge,
    s * 1.012,
    -0.221,
    -0.69,
    span,
    0.38,
    0.357,
    casting,
    metal,
    quatMul(sweep, axisAngle(Z, Math.PI)),
  )
  out.rotatedBox(s * 1.022, 0.178, -0.697, span, 0.04, 0.514, upper, pearl, paint)
  out.rotatedBox(s * 1.042, 0.196, -0.711, 0.212, 0.033, 0.509, upper, signal, paint)
}

function cannon() {
  const traverse = new Batch(46),
    detail = new Batch(28),
    barrel = new Batch(16)
  traverse.shape(Shape.Cylinder, 0, -0.481, 0, 2.122, 0.206, 2.122, casting, metal)
  traverse.box(0, -0.038, 0.804, 2.412, 0.769, 1.739, armour, paint)
  traverse.box(0, -0.044, -0.411, 1.004, 0.69, 0.758, lip, metal)
  traverse.box(0, 0.342, 0.652, 2.076, 0.087, 1.834, shoulder, paint)
  traverse.box(0, -0.085, 1.954, 2.444, 0.548, 0.789, casting, metal)
  for (const s of sides) {
    cheek(traverse, s)
    // Raked magazine covers break at the rear of the fighting compartment.
    const cant = axisAngle(Z, s * 0.419)
    traverse.rotatedBox(s * 1.289, -0.007, 0.271, 0.325, 0.734, 0.934, cant, armour, paint)
    traverse.rotatedBox(s * 1.289, -0.007, 1.17, 0.325, 0.734, 0.795, cant, shoulder, paint)
    traverse.rotatedBox(s * 1.449, 0.065, 1.17, 0.043, 0.182, 0.796, cant, signal, paint)
    traverse.rotatedBox(
      s * 1.215,
      -0.028,
      1.901,
      0.296,
      0.526,
      0.734,
      yawQuat(s * 0.28),
      casting,
      metal,
    )
    traverse.box(s * 0.604, 0.214, 1.959, 1.159, 0.107, 0.677, armour, paint)
    traverse.box(s * 0.604, -0.117, 2.364, 1.123, 0.35, 0.064, lip, metal)
    detail.box(s * 0.604, 0.062, 2.402, 1.043, 0.059, 0.101, steel, metal)
    detail.box(s * 0.604, -0.291, 2.402, 1.043, 0.059, 0.101, steel, metal)
    // Fanned smoke tubes, with dark bores recessed into the collars.
    for (let i = -1; i <= 1; i++) {
      const tube = quatMul(yawQuat(-s * (0.513 - 0.213 * i)), axisAngle(Z, -s * 0.821))
      const mouth = rotate(tube, v3(0, 0.223, 0))
      const z = 0.336 + i * 0.219
      detail.shape(Shape.Cylinder, s * 1.358, 0.221, z, 0.163, 0.458, 0.163, lip, metal, tube)
      detail.shape(
        Shape.Cylinder,
        s * 1.358 + mouth.x,
        0.221 + mouth.y,
        z + mouth.z,
        0.115,
        0.028,
        0.115,
        black,
        rubber,
        tube,
      )
    }
  }
  // Low loader's hatch and a higher glass-banded commander's cupola.
  traverse.shape(Shape.Cylinder, 0.533, 0.412, 0.833, 0.738, 0.088, 0.738, casting, metal)
  traverse.shape(Shape.Cylinder, 0.533, 0.464, 0.833, 0.644, 0.067, 0.644, shoulder, paint)
  traverse.shape(Shape.Cylinder, -0.496, 0.439, 0.86, 0.901, 0.152, 0.901, casting, metal)
  traverse.shape(Shape.Cylinder, -0.496, 0.563, 0.86, 0.745, 0.109, 0.745, tint, metal)
  traverse.shape(Shape.Cylinder, -0.496, 0.646, 0.86, 0.837, 0.08, 0.837, armour, paint)
  for (let i = 0; i < 6; i++) {
    const q = yawQuat((i * Math.PI) / 3)
    const p = rotate(q, v3(0, 0, 0.374))
    detail.rotatedBox(p.x - 0.496, 0.561, p.z + 0.86, 0.088, 0.132, 0.078, q, casting, metal)
  }
  traverse.box(-0.627, 0.463, -0.173, 0.504, 0.345, 0.548, casting, metal)
  traverse.box(-0.627, 0.515, -0.45, 0.384, 0.148, 0.043, tint, metal)
  traverse.rotatedBox(
    -0.627,
    0.646,
    -0.204,
    0.568,
    0.09,
    0.663,
    axisAngle(X, -0.073),
    armour,
    paint,
  )
  traverse.box(0.546, 0.41, -0.265, 0.437, 0.254, 0.407, lip, metal)
  traverse.box(0.546, 0.435, -0.473, 0.259, 0.103, 0.033, 0xe03e18, paint, 1.7)
  traverse.box(0.999, 0.788, 1.802, 0.038, 1.372, 0.038, black, metal)
  detail.shape(Shape.Cylinder, 0.999, 0.345, 1.802, 0.135, 0.227, 0.135, lip, rubber)
  barrel.shape(Shape.Cylinder, 0, 0, -0.936, 0.878, 0.95, 0.878, steel, metal, axle)
  barrel.shape(Shape.Cylinder, 0, 0, -1.158, 0.606, 1.11, 0.606, black, metal, bore)
  const fixed = barrel.count
  barrel.box(0, -0.038, -2.63, 0.594, 0.179, 0.183, steel, metal)
  barrel.shape(Shape.Cylinder, 0, 0, -3.428, 0.255, 4.638, 0.255, silver, metal, bore)
  barrel.shape(Shape.Cylinder, 0, 0, -2.26, 0.389, 1.687, 0.389, pearl, paint, bore)
  barrel.shape(Shape.Cylinder, 0, 0, -3.689, 0.364, 0.683, 0.364, steel, metal, bore)
  barrel.shape(Shape.Cylinder, 0, 0, -5.55, 0.384, 0.497, 0.384, steel, metal, bore)
  barrel.shape(Shape.Cylinder, 0, 0, -5.797, 0.258, 0.02, 0.258, black, rubber, bore)
  for (const z of [-1.806, -3.026, -3.772, -5.362]) {
    barrel.shape(Shape.Cylinder, 0, 0, z, 0.411, 0.081, 0.411, black, metal, bore)
  }
  return { pivot: v3(0, 0.95, -0.65), traverse, detail, barrel, fixed, reach: 5.8, flare: 1.72 }
}

const cruiser = interceptor(),
  tank = crawler(),
  rifle = policeGun(),
  mainGun = cannon()
const point = v3(),
  spin = quat(),
  tilt = quat(),
  identity = quat()
const recoiling: Gun = { ...mainGun, pivot: v3(), barrel: new Batch(16) }
const displacement = v3(),
  socket = v3(),
  hub = v3(),
  link = v3(),
  borePose = quat()
const running = new Batch(2 * (Math.ceil((2 * exposed) / shoePitch) + 11))

// The tracks follow the surveyed grade. The sprung deck kicks back and
// rocks away from the shot; the stabilized turret rides its moving ring.
// Fleet consumes this scratch gun immediately, before drawing the next unit.
function recoil(frame: DrawFrame, u: Unit, count: number): Gun {
  const sin = Math.sin(u.turret),
    cos = Math.cos(u.turret)
  const load = u.flap * (1 - Math.min(1, u.flash / 0.17))
  const kick = load * Math.cos(u.gun)
  axisAngle(set(point, cos, 0, sin), 0.036 * kick, tilt)
  set(displacement, -sin * 0.13 * kick, -load * (0.04 + 0.09 * Math.sin(u.gun)), cos * 0.13 * kick)
  add(rotate(tilt, mainGun.pivot, recoiling.pivot), displacement, recoiling.pivot)
  add(rotate(u.orientation, displacement, point), u.position, point)
  frame.dynamic.appendTransformed(tank.body, point, quatMul(u.orientation, tilt, spin), 0, count)

  // Only the tube slides inside the fixed mantlet. Keep the flash on the
  // actual lip; a gun that stands down partway through a stroke cools too.
  const stroke = 0.64 * u.flap
  const { barrel } = recoiling
  recoiling.reach = mainGun.reach - stroke
  barrel.clear()
  barrel.appendTransformed(mainGun.barrel, set(point, 0, 0, 0), identity, 0, mainGun.fixed)
  barrel.appendTransformed(mainGun.barrel, set(point, 0, 0, stroke), identity, mainGun.fixed)
  if (u.flash > 0) {
    const heat = Math.min(1, u.flash * 28)
    barrel.shape(
      Shape.Cylinder,
      0,
      0,
      stroke - 5.718,
      0.39,
      0.15,
      0.39,
      0xff591f,
      metal,
      bore,
      5 * heat,
    )
  }
  return recoiling
}

// Measure the two gun stays between the traversing cheek pins and the
// moving slide. The barrel has already run back inside the fixed mantlet.
function rams(out: Batch, u: Unit, gun: Gun): void {
  add(u.position, rotate(u.orientation, gun.pivot, point), point)
  quatMul(u.orientation, yawQuat(u.turret, spin), spin)
  out.appendTransformed(mainGun.detail, point, spin)
  quatMul(spin, axisAngle(X, u.gun, borePose), borePose)
  for (let s = -1; s <= 1; s += 2) {
    rotate(spin, set(socket, s * 0.841, 0.094, -1.108), socket)
    rotate(borePose, set(hub, s * 0.269, -0.038, -2.63 + 0.64 * u.flap), hub)
    add(point, socket, socket)
    add(point, hub, hub)
    sub(hub, socket, link)
    out.beamBetween(socket, hub, 0.081, silver, metal)
    out.beamBetween(socket, madd(socket, link, 0.739 / length(link), link), 0.157, black, metal)
  }
}

// Integrate neither an animation clock nor a second odometer: wheel angle
// already includes reversing. The two belts travel different arcs in a turn.
function shoes(s: number, distance: number): void {
  const first = distance - shoePitch * Math.floor((distance + exposed) / shoePitch)
  for (let d = first; d < exposed; d += shoePitch) {
    const t = Math.abs(d)
    const end = d < 0 ? -1 : 1
    let z = t,
      y = roadY - wheelRadius,
      angle = 0
    if (t > endWheel) {
      if (t < tangent) {
        angle = (t - endWheel) / wheelRadius
        y = roadY - wheelRadius * Math.cos(angle)
        z = endWheel + wheelRadius * Math.sin(angle)
      } else if (t < wrap) {
        angle = ramp
        y = roadY - wheelRadius * run + (t - tangent) * slope
        z = endWheel + wheelRadius * slope + (t - tangent) * run
      } else if (t < crown) {
        angle = ramp + (t - wrap) / idlerRadius
        y = idlerY - idlerRadius * Math.cos(angle)
        z = idlerZ + idlerRadius * Math.sin(angle)
      } else {
        y = idlerY + idlerRadius
        z = idlerZ - (t - crown)
      }
    }
    running.rotatedBox(
      1.46 * s,
      y,
      end * z,
      0.771,
      0.068,
      0.237,
      angle ? axisAngle(X, -end * angle, spin) : identity,
      0x606867,
      metal,
    )
  }
}

function suspension(out: Batch, u: Unit, gun: Gun): void {
  running.clear()
  for (let s = -1; s <= 1; s += 2) {
    const travel = u.wheels * 0.43 - s * 1.46 * u.yaw
    shoes(s, travel)
    axisAngle(X, -travel / idlerRadius, spin)
    for (let end = -1; end <= 1; end += 2) {
      running.rotatedBox(s * 1.853, idlerY, idlerZ * end, 0.033, 0.507, 0.077, spin, armour, metal)
      running.rotatedBox(s * 1.853, idlerY, idlerZ * end, 0.033, 0.077, 0.507, spin, armour, metal)
    }
    // Torsion arms attach to the inboard faces of the bogies, beneath
    // the hull. The deck ends ride the sprung frame during recoil.
    for (let i = -3; i <= 3; i++) {
      const z = i * wheelPitch
      set(socket, 1.024 * s, -0.427, z + 0.317)
      if (u.flap > 0) add(displacement, rotate(tilt, socket, socket), socket)
      running.beamBetween(socket, set(hub, s * 1.113, roadY, z), 0.115, casting, metal, Shape.Box)
    }
  }
  out.appendTransformed(running, u.position, u.orientation)
  rams(out, u, gun)
}

function strobe(frame: DrawFrame, u: Unit, time: number): void {
  // Two short discharges through a red lens, then two through blue. Offset
  // their clocks so a convoy casts moving patches of colour on the roadway.
  const step = Math.floor(time * 15 + u.id * 1.71) % 8
  for (let s = -1; s <= 1; s += 2) {
    const on = (step & 1) === 0 && (step < 4 ? -1 : 1) === s
    const color = s < 0 ? red : blue
    rotate(u.orientation, set(point, s * 0.39, 0.77, 0.393), point)
    add(point, u.position, point)
    frame.dynamic.rotatedBox(
      point.x,
      point.y,
      point.z,
      0.692,
      0.154,
      0.254,
      u.orientation,
      color,
      paint,
      on ? 32 : 1.2,
    )
    if (on && u.hp > 0) frame.lights.add(point.x, point.y + 0.25, point.z, 10.4, color, 4.35)
  }
}

export function drawGround(frame: DrawFrame, u: Unit, time: number, near: boolean): Gun {
  const patrol = u.kind === 'police'
  const { body, far } = patrol ? cruiser : tank
  const out = frame.dynamic
  const bodyCount = near ? body.count : far
  let gun: Gun = patrol ? rifle : mainGun
  if (!patrol && u.flap > 0) gun = recoil(frame, u, bodyCount)
  else out.appendTransformed(body, u.position, u.orientation, 0, bodyCount)
  if (patrol) strobe(frame, u, time)
  else {
    const trackCount = near ? tank.tracks.count : tank.tracksFar
    out.appendTransformed(tank.tracks, u.position, u.orientation, 0, trackCount)
  }
  if (near) {
    // Forward movement rolls toward -Z about the axle. Spin the spokes,
    // not the tires: all axisymmetric surfaces stay in the static compound.
    if (!patrol && distanceSq(u.position, frame.camera.eye) < 105 * 105) suspension(out, u, gun)
    const count = patrol ? 2 : 7
    for (let s = -1; s <= 1; s += 2) {
      const travel = patrol ? u.wheels : (u.wheels * 0.43 - s * 1.46 * u.yaw) / wheelRadius
      quatMul(u.orientation, axisAngle(X, -travel, spin), spin)
      for (let i = 0; i < count; i++) {
        if (patrol) set(point, s * 1.003, -0.465, i ? 1.53 : -1.53)
        else set(point, s * 1.847, roadY, (i - 3) * wheelPitch)
        add(u.position, rotate(u.orientation, point, point), point)
        out.rotatedBox(point.x, point.y, point.z, 0.017, 0.496, 0.069, spin, steel, metal)
        if (patrol)
          out.rotatedBox(point.x, point.y, point.z, 0.017, 0.069, 0.496, spin, steel, metal)
      }
    }
  }
  return gun
}
