import { add, axisAngle, quat, quatMul, rotate, saturate, set, v3, yawQuat } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import type { Gun } from './fleet'
import type { Unit } from './squad'

const X = v3(1, 0, 0),
  Z = v3(0, 0, 1)
const aft = axisAngle(X, Math.PI / 2),
  nose = axisAngle(X, -Math.PI / 2),
  petal = quatMul(yawQuat(0.117), aft)
const reverse = yawQuat(Math.PI),
  transverse = axisAngle(Z, Math.PI / 2)
const paint = Material.Paint,
  metal = Material.Metal,
  rubber = Material.Rubber
const white = 0xe8e6de,
  alloy = 0xbfc6ca,
  steel = 0x788288,
  signal = 0xe9361b
const glass = 0x14334a,
  carbon = 0x171e24,
  graphite = 0x41494f,
  keel = 0x344351,
  slate = 0x576a7a
const sides = [-1, 1]

// Turn the triangular face of a wedge into the planform. Unlike a flat decal
// the resulting foil has a full-depth root, a leading edge and a lit belly.
function foil(
  b: Batch,
  s: number,
  root: number,
  tip: number,
  y: number,
  start: number,
  sweep: number,
  end: number,
  depth: number,
): void {
  const x = s * (root + tip) * 0.5
  const q = quatMul(reverse, axisAngle(Z, (s * Math.PI) / 2))
  // Split the section, not the silhouette. A roll reveals the pale upper
  // skin or the blue-grey pressure face, with one continuous metal lip.
  const chord = end - start - sweep
  for (const face of sides) {
    const centre = y + face * depth * 0.25
    const color = face > 0 ? white : slate
    b.shape(
      Shape.Wedge,
      x,
      centre,
      start + sweep * 0.5,
      depth / 2,
      tip - root,
      sweep,
      color,
      paint,
      q,
    )
    b.box(x, centre, end - chord / 2, tip - root, depth / 2, chord, color, paint)
  }
  const edge = yawQuat(s * Math.atan2(sweep, tip - root))
  b.rotatedBox(
    x,
    y,
    start + sweep * 0.5,
    Math.hypot(tip - root, sweep),
    depth * 1.11,
    0.208,
    edge,
    white,
    metal,
  )
}

// The two all-moving tailplanes turn about the carry-through spar.
const sparY = -0.077,
  sparZ = 5.936
const stabilators = sides.map((s) => {
  const b = new Batch(5)
  foil(b, s, 0.762, 3.55, 0, 4.045 - sparZ, 2.52, 7.509 - sparZ, 0.151)
  return b
})

// The hinge is in the canted fin's own frame, not parallel to the fuselage.
const finX = 1.026 + 1.362 * Math.sin(0.393),
  finY = 0.246 + 1.362 * Math.cos(0.393),
  finZ = 6.91
const port = axisAngle(Z, 0.393),
  starboard = axisAngle(Z, -0.393)
const rudder = new Batch(3)
rudder.box(0, 0, 0.336, 0.134, 2.658, 0.697, 0x526271, paint)
rudder.box(0, 1.178, 0.334, 0.151, 0.31, 0.703, signal, paint)
rudder.box(0, 0, 0, 0.192, 2.645, 0.092, graphite, metal)

// The glazing stock is opaque. Use it for the raked windscreen, quarter
// lights and shaded lining, leaving a clear sightline between the bows to
// the actual recessed crew. No view-dependent cutouts or glass draw pass.
function canopy(b: Batch, stepped: boolean): void {
  const sill = stepped ? 0.876 : 0.639
  const crown = stepped ? 0.612 : 0.398
  const front = stepped ? v3(0, 0.052, -4.87) : v3(0, 0.361, -5.49)
  const brow = stepped ? v3(0, 1.045, -3.85) : v3(0, 1.176, -4.37)
  const split = stepped ? v3(0, 1.076, -3.083) : v3(0, 1.353, -3.253)
  const rise = stepped ? v3(0, 1.565, -2.547) : split
  const back = stepped ? v3(0, 1.543, -1.249) : v3(0, 1.374, -1.932)
  const heel = stepped ? v3(0, 0.32, -1.222) : v3(0, 0.668, -1.564)
  const rake = (heel.y - front.y) / (heel.z - front.z)
  const mid = stepped ? -3.135 : -3.524
  const frame = stepped ? graphite : 0x64312a
  const sheet = (a: typeof front, c: typeof front, w: number, x: number) => {
    const dy = c.y - a.y,
      dz = c.z - a.z
    b.rotatedBox(
      x,
      0.5 * (a.y + c.y),
      0.5 * (a.z + c.z),
      w,
      0.041,
      Math.hypot(dy, dz),
      axisAngle(X, -Math.atan2(dy, dz)),
      glass,
      metal,
    )
  }
  // The pressure sill bridges the nose and the dorsal fairing. The
  // gunship has a second, shorter screen above its forward roof.
  const span = heel.z - front.z
  const pitch = axisAngle(X, -Math.atan(rake))
  const centre = (front.y + heel.y) / 2
  b.rotatedBox(
    0,
    centre - 0.085,
    front.z + span / 2,
    2 * sill,
    0.185,
    span,
    pitch,
    stepped ? alloy : signal,
    paint,
  )
  b.rotatedBox(
    0,
    centre + 0.055,
    front.z + span / 2,
    2 * sill - 0.05,
    0.112,
    span,
    pitch,
    glass,
    metal,
  )
  sheet(front, brow, crown * 2, 0)
  if (stepped) sheet(split, rise, crown * 2, 0)
  sheet(back, heel, crown * 2, 0)
  for (const p of [brow, split, back])
    b.box(0, p.y, p.z, 2 * crown + 0.094, 0.094, 0.116, frame, metal)
  if (stepped) b.box(0, rise.y, rise.z, 2 * crown + 0.09, 0.09, 0.118, steel, metal)
  const dy = brow.y - front.y,
    dz = brow.z - front.z
  const windshield = axisAngle(X, -Math.atan2(dy, dz))
  for (const s of sides) {
    const x = s * sill,
      r = s * crown
    // Triangular quarter lights taper into the upper corners of the
    // windscreen. The side returns make the recessed cockpit tub.
    b.shape(
      Shape.Wedge,
      0.5 * (r + x),
      front.y + 0.5 * dy,
      front.z + 0.5 * dz,
      0.041,
      sill - crown,
      Math.hypot(dy, dz),
      glass,
      metal,
      quatMul(windshield, axisAngle(Z, (-s * Math.PI) / 2)),
    )
    b.rotatedBox(
      s * (sill - 0.075),
      centre + 0.131,
      front.z + span / 2,
      0.056,
      0.214,
      span - 0.21,
      pitch,
      glass,
      metal,
    )
    // Keep all canopy members on the cockpit, not in the cylindrical
    // motor partition used by the detached interceptor.
    const bow = (z: number, p: typeof front) => {
      const y = front.y + (z - front.z) * rake
      b.beamBetween(v3(x, y, z), v3(r, p.y, p.z), 0.112, frame, metal, Shape.Box)
    }
    bow(front.z, brow)
    bow(mid, split)
    bow(heel.z, back)
    b.beamBetween(v3(x, front.y, front.z), v3(x, heel.y, heel.z), 0.125, carbon, metal, Shape.Box)
    const roof = (a: typeof front, c: typeof front) => {
      b.beamBetween(v3(r, a.y, a.z), v3(r, c.y, c.z), 0.074, steel, metal, Shape.Box)
      sheet(a, c, crown * 0.61, r * 0.694)
    }
    roof(brow, split)
    roof(rise, back)
    if (stepped) {
      bow(mid, rise)
      b.beamBetween(v3(r, split.y, split.z), v3(r, rise.y, rise.z), 0.099, alloy, metal, Shape.Box)
    }
  }
}

function crew(b: Batch, z: number, y: number): void {
  // Seat rails lean aft. The instrument hood and combiner are forward of
  // the pilot, low enough to sight over even from the forward bucket.
  b.rotatedBox(0, y - 0.242, z + 0.164, 0.53, 0.83, 0.186, axisAngle(X, 0.224), carbon, rubber)
  b.box(0, y + 0.029, z + 0.223, 0.39, 0.289, 0.231, 0x334350, metal)
  b.shape(Shape.Ellipsoid, 0, y - 0.307, z, 0.589, 0.527, 0.421, 0x394d51, rubber)
  b.shape(Shape.Ellipsoid, 0, y, z - 0.037, 0.337, 0.383, 0.37, 0x9caeac, paint)
  b.shape(Shape.Ellipsoid, 0, y - 0.009, z - 0.15, 0.341, 0.202, 0.229, glass, metal)
  b.shape(Shape.Wedge, 0, y - 0.363, z - 0.516, 0.717, 0.392, 0.386, graphite, metal, reverse)
  b.rotatedBox(0, y - 0.113, z - 0.419, 0.263, 0.224, 0.029, axisAngle(X, 0.33), glass, metal)
  b.box(0, y - 0.259, z - 0.312, 0.285, 0.12, 0.034, 0x306d6a, metal, 0.28)
}

// Each sway brace pivots at the pylon shoe, not at the store centre.
// The port station is empty; both stations keep their open hardware on
// the separated wings. The flight copy poses the starboard pair instead.
const jaws = new Batch(4)
for (const s of sides) {
  jaws.box(0, -0.086, s * 0.54, 0.085, 0.194, 0.156, steel, metal)
  jaws.box(0, -0.156, s * 0.54, 0.113, 0.076, 0.168, signal, paint)
}
// Even the inner tips stay on the wing side of the 1.8 m salvage seam.
const open = 0.934,
  shoe = 0.069

function strikeFighter() {
  const body = new Batch(224)
  // Ogival radome, pressure tub and raised dorsal spine.
  body.shape(Shape.Cone, 0, -0.086, -5.575, 2.13, 4.85, 1.47, white, paint, nose)
  body.shape(
    Shape.Cone,
    0,
    -0.161,
    -5.575,
    1.92,
    4.852,
    1.451,
    signal,
    paint,
    axisAngle(X, -Math.PI / 2 + 0.031),
  )
  body.shape(Shape.Ellipsoid, 0, -0.094, -0.135, 2.397, 1.569, 12.726, slate, paint)
  canopy(body, false)
  body.shape(Shape.Ellipsoid, 0, 0.565, 1.394, 1.218, 1.006, 6.592, alloy, paint)
  body.shape(Shape.Wedge, 0, 0.916, -1.041, 0.834, 0.814, 1.734, alloy, paint)
  body.box(0, -0.594, 0.294, 1.1, 0.425, 7.774, keel, paint)
  for (const s of sides) {
    foil(body, s, 0.94, 5.422, 0.111, -3.12, 5.07, 2.989, 0.195)
    const leading = yawQuat(s * 0.847)
    body.rotatedBox(s * 2.63, 0.11, -1.16, 5.08, 0.212, 0.494, leading, signal, paint)
    body.box(s * 5.175, 0.111, 2.449, 0.493, 0.209, 1.066, signal, paint)
    body.box(s * 5.414, 0.115, 2.45, 0.135, 0.224, 1.407, steel, metal)
    // Rectangular intake lips open into a pair of round engine tunnels.
    const x = 1.337 * s
    body.box(1.152 * s, -0.242, 0.178, 1.144, 1.013, 4.013, keel, paint)
    body.box(x, -0.314, -1.851, 0.753, 0.814, 0.071, 0x0e151c, rubber)
    body.box(1.715 * s, -0.286, -2.258, 0.096, 0.886, 0.961, alloy, paint)
    body.box(x, -0.713, -2.295, 0.836, 0.104, 0.984, steel, metal)
    body.rotatedBox(x, 0.008, -2.35, 0.856, 0.172, 1.093, axisAngle(X, 0.196), graphite, metal)
    body.box(x, 0.173, -2.631, 0.934, 0.154, 0.561, signal, paint)
    body.shape(Shape.Cylinder, s * 0.812, -0.154, 3.518, 1.436, 6.71, 1.436, keel, paint, aft)
    body.shape(Shape.Cylinder, s * 0.812, -0.154, 6.896, 1.449, 0.45, 1.449, graphite, metal, aft)
    body.shape(Shape.Cylinder, s * 0.812, -0.154, 7.226, 1.104, 0.232, 1.104, 0x100f13, rubber, aft)
    body.shape(Shape.Cylinder, s * 0.812, -0.154, 7.367, 0.481, 0.15, 0.481, graphite, metal, aft)
    // The whole vertical tail, including the insignia, is canted outwards.
    const lean = s < 0 ? port : starboard
    const tx = s * finX,
      ty = finY
    body.shape(
      Shape.Wedge,
      tx,
      ty,
      4.566,
      0.176,
      2.724,
      2.854,
      white,
      paint,
      quatMul(lean, reverse),
    )
    body.rotatedBox(tx, ty, 6.448, 0.176, 2.724, 0.929, lean, white, paint)
    body.rotatedBox(tx, ty, 6.297, 0.198, 2.73, 0.463, lean, signal, paint)
    body.rotatedBox(tx + s * 0.46, ty + 1.11, 6.32, 0.204, 0.306, 1.165, lean, signal, paint)
    body.rotatedBox(2 * s, -0.218, 0, 0.16, 0.57, 1.736, axisAngle(X, -0.091), steel, metal)
    body.box(2 * s, -0.457, 0, 0.35, 0.123, 2.014, graphite, metal)
  }
  const far = body.count
  crew(body, -4.067, 0.991)
  crew(body, -2.57, 1.108)
  for (const s of sides) {
    body.box(0.143 * s, 1.026, 0.665, 0.092, 0.082, 2.493, steel, metal)
    // Boundary-layer splitter and diamond section turning vanes, set
    // back from the lip so the intake has depth even seen from below.
    body.rotatedBox(
      1.089 * s,
      -0.312,
      -2.333,
      0.069,
      0.763,
      1.185,
      yawQuat(-s * 0.065),
      graphite,
      metal,
    )
    for (let i = 0; i < 3; i++)
      body.rotatedBox(
        s * 1.381,
        -0.512 + i * 0.184,
        -2.015,
        0.584,
        0.054,
        0.239,
        axisAngle(X, 0.398),
        0x485257,
        metal,
      )
    body.beamBetween(
      v3(0.647 * s, 0.436, -4.822),
      v3(0.69 * s, 0.627, -2.002),
      0.064,
      alloy,
      metal,
      Shape.Box,
    )
    body.box(2 * s, -0.519, 0, 0.237, 0.031, 1.823, carbon, rubber)
    body.box(1.966 * s, 0.217, 0.533, 0.054, 0.026, 4.32, steel, metal)
    body.box(2.91 * s, 0.217, 2.389, 1.886, 0.026, 0.061, steel, metal)
    // Recognition bars wrap both faces and stop short of the flap hinge.
    body.box(3.68 * s, 0.111, 1.742, 0.304, 0.234, 1.832, signal, paint)
    body.box(4.031 * s, 0.111, 1.926, 0.121, 0.234, 1.464, signal, paint)
    // The rail feet and hinge knuckles tear away with this wing, not the motor.
    for (const end of sides) {
      body.box(2 * s, -0.38, 0.54 * end, 0.445, 0.221, 0.246, alloy, metal)
      body.box(s * (3.221 + end * 1.073), 0.057, 2.857, 0.183, 0.213, 0.341, graphite, metal)
    }
    body.box(1.344 * s, 0.267, -1.48, 0.486, 0.05, 1.169, carbon, metal)
    for (let i = 0; i < 5; i++)
      body.rotatedBox(
        1.344 * s,
        0.303,
        -1.939 + 0.228 * i,
        0.466,
        0.056,
        0.161,
        axisAngle(X, -0.39),
        steel,
        metal,
      )
    // Overlapping, flattened nozzle petals. Their axial bearings and retaining
    // hoops are part of the cylindrical motor skin in the salvage split.
    for (let i = 0; i < 10; i++) {
      const angle = (i * Math.PI) / 5
      body.shape(
        Shape.Cylinder,
        s * 0.812 + 0.629 * Math.cos(angle),
        -0.154 + 0.629 * Math.sin(angle),
        7.297,
        0.145,
        i & 1 ? 0.796 : 0.734,
        0.473,
        i & 1 ? steel : 0x605951,
        metal,
        quatMul(axisAngle(Z, angle), petal),
      )
    }
    for (const z of [6.038, 6.437, 6.927])
      body.shape(Shape.Cylinder, s * 0.812, -0.154, z, 1.468, 0.084, 1.468, steel, metal, aft)
  }
  body.box(0, -0.828, -1.841, 0.614, 0.111, 2.864, graphite, metal)
  for (const s of sides)
    body.appendTransformed(jaws, v3(-2 + s * shoe, -0.419, 0), axisAngle(Z, s * open))
  // Salvage uses the complete airframe. In flight only the fixed prefix
  // stays here; the controls and the occupied station get their own poses.
  const fixed = body.count
  for (const s of sides) {
    body.appendTransformed(jaws, v3(2 + s * shoe, -0.419, 0), axisAngle(Z, s * open))
    body.appendTransformed(rudder, v3(s * finX, finY, finZ), s < 0 ? port : starboard)
    body.appendTransformed(stabilators[s < 0 ? 0 : 1], v3(0, sparY, sparZ), quat())
  }
  return { body, far, fixed }
}

function stores() {
  // Same centre, seeker, bands and nozzle stations as the free round. Clock
  // the fins diagonally so the upper pair clears the rail between the lugs.
  const b = new Batch(16)
  b.shape(Shape.Cylinder, 2, -0.8, 0.32, 0.56, 3.36, 0.56, 0xece9df, paint, aft)
  b.shape(Shape.Cylinder, 2, -0.8, -1.2, 0.575, 0.31, 0.575, 0xed4024, paint, aft)
  b.shape(Shape.Cone, 2, -0.8, -1.78, 0.56, 0.84, 0.56, 0xece9df, paint, nose)
  b.shape(Shape.Ellipsoid, 2, -0.8, -2.05, 0.17, 0.17, 0.3, 0x25313c, Material.Glass)
  for (let i = 0; i < 8; i++) {
    const a = Math.PI * (0.25 + 0.5 * (i % 4))
    const x = Math.sin(a),
      y = Math.cos(a),
      q = quatMul(axisAngle(Z, -a), nose)
    if (i < 4)
      b.shape(Shape.Wedge, 2 + x * 0.48, -0.8 + y * 0.48, 1.46, 0.065, 0.96, 0.55, white, paint, q)
    else
      b.shape(
        Shape.Wedge,
        2 + x * 0.36,
        -0.8 + y * 0.36,
        -0.73,
        0.049,
        0.43,
        0.32,
        signal,
        paint,
        q,
      )
  }
  b.shape(Shape.Cylinder, 2, -0.8, 2.09, 0.52, 0.22, 0.52, graphite, metal, aft)
  b.shape(Shape.Cylinder, 2, -0.8, 2.21, 0.44, 0.06, 0.44, carbon, metal, aft)
  b.shape(Shape.Cylinder, 2, -0.8, -0.48, 0.57, 0.07, 0.57, graphite, metal, aft)
  b.shape(Shape.Cylinder, 2, -0.8, 1.04, 0.58, 0.15, 0.58, signal, paint, aft)
  return b
}

// The compressor face is set back from the octagonal separator. All
// three blade pairs share a shaft with the geared rotor, including coast.
const compressor = new Batch(4)
for (let i = 0; i < 3; i++)
  compressor.rotatedBox(
    0,
    0,
    0,
    0.811,
    0.071,
    0.057,
    quatMul(axisAngle(Z, (i * Math.PI) / 3), axisAngle(X, 0.48)),
    steel,
    metal,
  )
compressor.shape(Shape.Cone, 0, 0, -0.109, 0.306, 0.269, 0.306, graphite, metal, nose)
const shaftX = 1.366,
  shaftY = 0.921

function gunship() {
  const body = new Batch(176)
  // The keel runs under two staggered seats. The transmission closes the
  // back of the pilot's station without burying the compressor faces.
  body.shape(Shape.Ellipsoid, 0, -0.433, -0.242, 3.193, 2.232, 6.434, keel, paint)
  body.shape(Shape.Ellipsoid, 0, -0.317, -2.519, 2.383, 1.057, 3.795, slate, paint)
  body.box(0, -0.184, -3.171, 1.821, 0.544, 3.437, white, paint)
  canopy(body, true)
  // Armoured brow shields the fixed light; leave the rotating gun below
  // it free all the way to the elevation stop.
  body.shape(Shape.Ellipsoid, 0, -0.245, -4.638, 1.718, 0.588, 1.004, graphite, metal)
  body.box(0, -0.151, -5.056, 0.511, 0.317, 0.136, carbon, rubber)
  body.box(0, 0.692, 0.134, 1.787, 1.718, 2.833, alloy, paint)
  body.shape(Shape.Wedge, 0, 0.706, 1.917, 1.427, 1.537, 1.506, white, paint)
  body.shape(Shape.Cylinder, 0, 1.611, 0, 1.414, 0.28, 1.414, steel, metal)
  body.shape(Shape.Cylinder, 0, 1.981, 0, 0.365, 0.784, 0.365, graphite, metal)
  // A tapering boom terminates in a swept fin carrying the tail gearbox.
  body.beamBetween(v3(0, -0.062, 1.436), v3(0, 0.999, 8.58), 2.034, white, paint, Shape.Cone)
  body.beamBetween(v3(0, 0.154, 2.7), v3(0, 0.896, 8.196), 0.492, alloy, paint)
  body.beamBetween(v3(0, 0.284, 3.738), v3(0, 0.38, 4.404), 1.397, signal, paint)
  body.box(0, 0.709, 6.261, 3.582, 0.111, 0.628, alloy, paint)
  for (const s of sides) {
    // Twin turboshafts, stub wings and underslung armament pods.
    const engine = s * shaftX
    body.shape(Shape.Cylinder, engine, shaftY, 0.564, 1.181, 3.18, 1.181, white, paint, aft)
    body.shape(Shape.Cylinder, engine, shaftY, -1.048, 1.104, 0.074, 1.104, carbon, rubber, aft)
    body.shape(Shape.Cylinder, engine, shaftY, 1.442, 1.199, 0.482, 1.199, signal, paint, aft)
    const pipe = quatMul(yawQuat(-s * 0.54), aft)
    body.shape(Shape.Cylinder, s * 1.516, shaftY, 2.321, 0.917, 0.935, 0.917, graphite, metal, pipe)
    body.shape(Shape.Cylinder, s * 1.759, shaftY, 2.727, 0.821, 0.092, 0.821, carbon, rubber, pipe)
    // A swept leading edge carries the sway load into the cheek plates.
    body.shape(
      Shape.Wedge,
      s * 2.178,
      -0.154,
      -1.014,
      0.214,
      1.957,
      0.749,
      white,
      paint,
      quatMul(reverse, axisAngle(Z, (s * Math.PI) / 2)),
    )
    body.box(s * 2.178, -0.154, -0.221, 1.957, 0.211, 0.849, alloy, paint)
    body.box(s * 3.078, -0.145, -0.292, 0.189, 0.269, 1.016, signal, paint)
    body.box(s * 2.753, -0.409, -0.425, 0.126, 0.65, 0.816, graphite, metal)
    body.shape(Shape.Cylinder, s * 2.753, -0.888, -0.513, 0.727, 2.134, 0.727, steel, metal, aft)
    body.shape(Shape.Cylinder, s * 2.753, -0.888, -1.569, 0.651, 0.062, 0.651, carbon, rubber, aft)
    body.shape(Shape.Cylinder, s * 2.753, -0.888, -1.201, 0.739, 0.221, 0.739, signal, paint, aft)
    // Armour cheek with a diagonal recognition stripe under the canopy.
    const cheek = yawQuat(-s * 0.195)
    body.rotatedBox(s * 1.174, -0.293, -2.623, 0.302, 0.941, 2.989, cheek, white, paint)
    body.rotatedBox(
      s * 1.331,
      -0.293,
      -2.656,
      0.043,
      0.327,
      1.325,
      quatMul(cheek, axisAngle(X, -0.645)),
      signal,
      paint,
    )
    body.rotatedBox(s * 1.156, -0.774, -2.589, 0.385, 0.178, 2.914, cheek, graphite, metal)
    const x = s * 1.346
    body.beamBetween(v3(x, -2.014, -2.827), v3(x, -2.014, 1.673), 0.173, graphite)
    body.beamBetween(v3(x, -2.014, -2.827), v3(x, -1.676, -3.439), 0.173, steel)
    for (const z of [-1.907, 0.868]) {
      body.beamBetween(v3(x, -2.014, z), v3(0.735 * s, -0.902, z), 0.179, steel)
    }
  }
  const far = body.count
  crew(body, -3.535, 0.756)
  crew(body, -1.963, 1.241)
  body.beamBetween(v3(0, 0.057, -4.896), v3(0, 1.054, -3.864), 0.072, graphite, metal, Shape.Box)
  for (const s of sides) {
    const engine = s * shaftX
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4
      body.rotatedBox(
        engine + 0.496 * Math.cos(a),
        shaftY + 0.496 * Math.sin(a),
        -1.238,
        0.141,
        0.428,
        0.503,
        axisAngle(Z, a),
        i < 5 ? alloy : steel,
        metal,
      )
    }
    // Flattened infrared suppressor: two offset covers and cooling slats
    // over the open outboard elbow. Their ends stop short of the boom.
    const bend = yawQuat(-s * 0.54)
    for (const end of sides) {
      body.rotatedBox(
        s * 1.777,
        shaftY + end * 0.394,
        2.757,
        1.088,
        0.124,
        0.89,
        bend,
        end > 0 ? steel : graphite,
        metal,
      )
      body.rotatedBox(
        s * (1.777 + end * 0.432),
        shaftY,
        2.757 - end * 0.259,
        0.097,
        0.723,
        0.871,
        bend,
        steel,
        metal,
      )
      body.rotatedBox(
        s * 1.89,
        shaftY + end * 0.119,
        2.945,
        0.932,
        0.064,
        0.366,
        quatMul(bend, axisAngle(X, -0.31)),
        0x584e47,
        metal,
      )
    }
    for (let i = 0; i < 4; i++)
      body.rotatedBox(
        s * 1.938,
        shaftY,
        0.126 + 0.196 * i,
        0.097,
        0.422,
        0.137,
        yawQuat(-s * 0.42),
        graphite,
        metal,
      )
    // Six peripheral launch tubes and one centre bore in the faceplate.
    body.shape(Shape.Cylinder, s * 2.753, -0.888, -1.611, 0.636, 0.065, 0.636, steel, metal, aft)
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3
      body.shape(
        Shape.Cylinder,
        s * 2.753 + 0.198 * Math.cos(a),
        -0.888 + 0.198 * Math.sin(a),
        -1.645,
        0.159,
        0.016,
        0.159,
        carbon,
        rubber,
        aft,
      )
    }
    body.shape(Shape.Cylinder, s * 2.753, -0.888, -1.646, 0.151, 0.019, 0.151, carbon, rubber, aft)
    // Stand-off rails return into the sill. The lower step triangulates
    // against the forward skid strut, below the gunner's access hatch.
    const a = v3(s * 1.175, 0.229, -3.884),
      c = v3(s * 1.539, 0.231, -2.011)
    body.beamBetween(v3(s * 0.936, 0.094, -3.884), a, 0.068, steel)
    body.beamBetween(a, c, 0.068, graphite)
    body.beamBetween(c, v3(s * 1.363, 0.094, -2.011), 0.068, steel)
    body.beamBetween(v3(s * 1.061, -0.79, -3.528), v3(s * 1.409, -1.221, -3.349), 0.089, steel)
    body.beamBetween(v3(s * 1.409, -1.221, -3.349), v3(s * 0.91, -1.221, -1.907), 0.095, graphite)
    body.shape(Shape.Cylinder, s * 0.533, -0.232, -4.999, 0.237, 0.17, 0.237, steel, metal, aft)
    body.shape(Shape.Cylinder, s * 0.533, -0.232, -5.085, 0.172, 0.043, 0.172, glass, metal, aft)
    body.box(s * 1.699, 0.716, 6.261, 0.196, 0.12, 0.632, signal, paint)
  }
  body.shape(Shape.Cylinder, 0, 1.787, 0, 0.841, 0.143, 0.841, graphite, metal)
  return { body, far }
}

function chinGun(): Gun {
  // A yawing fork picks up the elevation axle at the ballistic pivot. The
  // offset sight belongs to the drum, so it follows elevation as well as yaw.
  const traverse = new Batch(5),
    barrel = new Batch(9)
  traverse.shape(Shape.Cylinder, 0, 0.213, 0, 0.923, 0.228, 0.923, graphite, metal)
  for (const s of sides) {
    traverse.box(0.426 * s, 0.017, 0, 0.15, 0.463, 0.412, alloy, paint)
    traverse.shape(Shape.Cylinder, 0.496 * s, 0, 0, 0.345, 0.111, 0.345, steel, metal, transverse)
  }
  barrel.shape(Shape.Cylinder, 0, 0, 0, 0.728, 0.795, 0.728, graphite, metal, transverse)
  barrel.box(0.252, -0.08, -0.305, 0.199, 0.255, 0.281, steel, metal)
  barrel.shape(
    Shape.Cylinder,
    0.252,
    -0.08,
    -0.451,
    0.156,
    0.053,
    0.156,
    0xff5a26,
    paint,
    aft,
    1.58,
  )
  barrel.shape(Shape.Cylinder, 0, 0, -0.42, 0.336, 0.431, 0.336, carbon, metal, aft)
  for (let i = -1; i <= 1; i++) {
    barrel.shape(
      Shape.Cylinder,
      i * 0.084,
      i ? -0.038 : 0.089,
      -0.839,
      0.098,
      0.522,
      0.098,
      steel,
      metal,
      aft,
    )
  }
  barrel.shape(Shape.Cylinder, 0, 0, -0.991, 0.333, 0.097, 0.333, carbon, metal, aft)
  return { pivot: v3(0, -1, -3.6), traverse, barrel, reach: 1.1, flare: 0.702 }
}

function mainRotor() {
  const hub = new Batch(10),
    blade = new Batch(8)
  hub.shape(Shape.Cylinder, 0, 0.083, 0, 0.754, 0.331, 0.754, graphite, metal)
  hub.shape(Shape.Ellipsoid, 0, 0.22, 0, 0.815, 0.239, 0.815, alloy, paint)
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2
    hub.rotatedBox(
      0.514 * Math.cos(a),
      0,
      0.514 * Math.sin(a),
      0.9,
      0.17,
      0.221,
      yawQuat(a),
      steel,
      metal,
    )
  }
  blade.box(4.082, 0, 0, 6.435, 0.079, 0.343, graphite, metal)
  blade.box(6.708, 0, 0, 0.206, 0.087, 0.35, white, paint)
  blade.box(7.163, 0, 0, 0.277, 0.09, 0.356, signal, paint)
  const far = blade.count
  blade.shape(Shape.Cylinder, 0.91, 0, 0, 0.23, 0.473, 0.23, alloy, metal, transverse)
  blade.box(0.988, 0, 0.16, 0.111, 0.128, 0.381, steel, metal)
  return { hub, blade, far }
}

function tailRotor() {
  const b = new Batch(7)
  b.shape(Shape.Cylinder, 0, 0, 0, 0.22, 0.23, 0.22, graphite, metal, transverse)
  for (const a of [0, Math.PI / 2]) {
    const q = axisAngle(X, a)
    b.rotatedBox(0, 0, 0, 0.093, 1.91, 0.166, q, carbon, metal)
    for (const s of sides) {
      b.rotatedBox(
        0,
        s * 0.874 * Math.cos(a),
        s * 0.874 * Math.sin(a),
        0.097,
        0.129,
        0.178,
        q,
        white,
        paint,
      )
    }
  }
  return b
}

export const fighter = strikeFighter()
const missile = stores(),
  heli = gunship(),
  chainGun = chinGun()
// The fixed-step airframe track owns the hinges. A dead jet keeps the last
// hydraulic setting even when a tumbling hull wraps through ±π.
export const jetSurfaces = new WeakMap<
  Unit,
  { differential: number; elevator: number; rudder: number; wing: number }
>()

export function bladePitch(u: Unit, angle: number, powered = u.hp > 0): number {
  const cyclic = powered ? 0.19 * (u.pitch * Math.cos(angle) - u.roll * Math.sin(angle)) : 0
  return 0.03 + 0.246 * u.flap + cyclic
}

const rotor = mainRotor(),
  antiTorque = tailRotor(),
  tail = new Batch(3),
  flap = new Batch(2)
tail.rotatedBox(0, 1.156, 7.942, 0.26, 2.849, 0.82, axisAngle(X, 0.457), white, paint)
tail.rotatedBox(0, 1.145, 7.89, 0.277, 2.842, 0.263, axisAngle(X, 0.457), signal, paint)
tail.shape(Shape.Cylinder, 0.167, 1, 7.98, 0.371, 0.642, 0.371, steel, metal, transverse)
flap.box(0, 0, 0.391, 3.109, 0.143, 0.783, alloy, paint)
flap.box(0, 0, 0.759, 3.129, 0.156, 0.067, graphite, metal)
// Rebase the real blade and recognition bands on the detached body's centre.
export const bladeSkin = new Batch(rotor.far)
bladeSkin.appendTransformed(rotor.blade, v3(-4.082, 0, 0), quat(), 0, rotor.far)
const point = v3(),
  mount = v3(),
  joint = v3(),
  spin = quat(),
  hinge = quat()

function local(u: Unit, x: number, y: number, z: number) {
  rotate(u.orientation, set(point, x, y, z), point)
  return add(u.position, point, point)
}

function drawJet(frame: DrawFrame, u: Unit, time: number, near: boolean): void {
  const out = frame.dynamic
  const loaded = u.mode === 'dive' || u.mode === 'pass'
  if (loaded) out.appendTransformed(missile, u.position, u.orientation, 0, near ? missile.count : 8)
  const power = saturate(u.throttle),
    tick = time * 5.6 + u.id
  const controls = jetSurfaces.get(u)
  for (let s = -1; s <= 1; s += 2) {
    const differential = s * (controls?.differential ?? 0)
    const pitch = (controls?.elevator ?? 0) + 0.56 * differential
    quatMul(u.orientation, axisAngle(X, pitch, spin), spin)
    out.appendTransformed(stabilators[s < 0 ? 0 : 1], local(u, 0, sparY, sparZ), spin)
    if (s !== controls?.wing) {
      const deflection = u.flap * 0.47 + differential
      quatMul(u.orientation, axisAngle(X, deflection, spin), spin)
      out.appendTransformed(flap, local(u, s * 3.221, 0.106, 2.964), spin)
    }
    const turn = (controls?.rudder ?? 0) - s * 0.16 * u.flap
    quatMul(s < 0 ? port : starboard, yawQuat(turn, spin), spin)
    out.appendTransformed(
      rudder,
      local(u, s * finX, finY, finZ),
      quatMul(u.orientation, spin, spin),
    )
    if (near) {
      // The ejectors run out as the jaws snap clear. Their pistons
      // retract under the shoes, leaving the hooks latched open.
      const kick = u.hp > 0 && !loaded ? saturate(u.flash / 0.14) : 0
      const spread = loaded ? 0.567 : open + 0.39 * kick
      quatMul(u.orientation, axisAngle(Z, s * spread, spin), spin)
      out.appendTransformed(jaws, local(u, 2 + s * shoe, -0.419, 0), spin)
      if (kick > 0) {
        const lift = 0.232 * kick
        const ram = local(u, 2, -0.508 - 0.5 * lift, s * 0.54)
        out.shape(
          Shape.Cylinder,
          ram.x,
          ram.y,
          ram.z,
          0.132,
          lift + 0.073,
          0.132,
          alloy,
          metal,
          u.orientation,
        )
      }
    }
    if (u.hp <= 0) continue

    const beat = Math.sin(tick + s * 0.358)
    const tip = local(u, s * 5.438, 0.136, 1.804)
    out.shape(
      Shape.Ellipsoid,
      tip.x,
      tip.y,
      tip.z,
      0.216,
      0.178,
      0.245,
      s < 0 ? 0xff3014 : 0x2affa2,
      paint,
      u.orientation,
      5.2 + 18 * saturate(9 * beat - 8),
    )

    // Looking up the pipes reveals two hot throats inside cold petals.
    // Keep them behind the centrebodies, never an opaque flame outside.
    const heat = (0.25 + 0.75 * power) * (0.94 + 0.06 * Math.sin(time * 57 + s * 2.25))
    quatMul(u.orientation, aft, spin)
    const core = local(u, s * 0.812, -0.154, 7.351)
    out.shape(
      Shape.Cylinder,
      core.x,
      core.y,
      core.z,
      1.014,
      0.041,
      1.014,
      0xff762c,
      paint,
      spin,
      6.8 * heat,
    )
  }
  if (u.hp <= 0) return
  const p = local(u, 0, -0.154, 7.54)
  frame.lights.add(p.x, p.y, p.z, 2.7, 0xff6a19, 0.53 + power * 1.17)
  if (u.flash > 0) {
    const at = local(u, 2, -0.872, 0.935)
    frame.lights.add(at.x, at.y, at.z, 8, 0xff9d42, 8 * saturate(u.flash / 0.14))
  }
}

function drawRotors(frame: DrawFrame, u: Unit, time: number, near: boolean): void {
  const out = frame.dynamic
  add(u.position, rotate(u.orientation, set(mount, 0, 2.35, 0), mount), mount)
  quatMul(u.orientation, yawQuat(u.rotor, spin), spin)
  out.appendTransformed(rotor.hub, mount, spin)
  // The swept fin and opposite pair of blades are loose on disable. Leave
  // the yokes and two surviving blades on the mast during the ballistic fall.
  const powered = u.hp > 0
  const stroke = -0.24 + 0.095 * u.flap
  if (near) {
    const plate = local(u, 0, 2.35 + stroke, 0)
    out.shape(
      Shape.Cylinder,
      plate.x,
      plate.y,
      plate.z,
      0.991,
      0.131,
      0.991,
      steel,
      metal,
      u.orientation,
    )
    quatMul(u.orientation, axisAngle(Z, -3 * u.rotor, spin), spin)
    out.appendTransformed(compressor, local(u, -shaftX, shaftY, -1.151), spin)
    out.appendTransformed(compressor, local(u, shaftX, shaftY, -1.151), spin)
  }
  const bladeCount = near ? rotor.blade.count : rotor.far
  for (let i = 0; i < 4; i += powered ? 1 : 2) {
    const a = u.rotor + i * Math.PI * 0.5
    quatMul(u.orientation, yawQuat(a, spin), spin)
    if (near) {
      const pitch = bladePitch(u, a)
      rotate(spin, set(joint, 0.372, stroke, 0.164), joint)
      add(mount, joint, joint)
      quatMul(spin, axisAngle(X, pitch, hinge), spin)
      rotate(spin, set(point, 0.988, 0, 0.297), point)
      out.beamBetween(joint, add(mount, point, point), 0.072, steel, metal)
    }
    out.appendTransformed(rotor.blade, mount, spin, 0, bladeCount)
  }
  if (!powered) return
  out.appendTransformed(tail, u.position, u.orientation)
  quatMul(u.orientation, axisAngle(X, -4 * u.rotor, spin), spin)
  out.appendTransformed(antiTorque, local(u, 0.4, 1, 7.98), spin)
  const p = local(u, 0, 2.457, 8.564)
  out.shape(
    Shape.Ellipsoid,
    p.x,
    p.y,
    p.z,
    0.257,
    0.215,
    0.257,
    0xff3117,
    paint,
    u.orientation,
    (time + 0.27 * u.id) % 1.1 < 0.157 ? 26 : 1.4,
  )
  const lens = local(u, 0, -0.156, -5.138)
  out.rotatedBox(
    lens.x,
    lens.y,
    lens.z,
    0.332,
    0.204,
    0.065,
    u.orientation,
    0xfff0d1,
    paint,
    3 + 10 * frame.sky.night,
  )
}

export function drawAircraft(frame: DrawFrame, u: Unit, time: number, near: boolean): Gun | null {
  const jet = u.kind === 'jet'
  const { body, far } = jet ? fighter : heli
  const fixed = jet ? fighter.fixed : body.count
  frame.dynamic.appendTransformed(body, u.position, u.orientation, 0, near ? fixed : far)
  if (jet) {
    drawJet(frame, u, time, near)
    return null
  }
  drawRotors(frame, u, time, near)
  return chainGun
}
