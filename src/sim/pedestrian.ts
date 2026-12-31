import {
  TAU,
  angleDelta,
  distanceSq,
  lerp,
  quat,
  quatMul,
  rotate,
  rotationAxes,
  set,
  smoothstep,
  v3,
  yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { Batch, DrawFrame } from '../core/scene'
import { STEP } from '../core/world'
import type { BuildingSpec } from '../core/world'
import type { Footway } from './footways'
import { braceTime, CHECK_DOWN, clearance, LOAD_OFF, sideExcess, strideTime } from './resident-contact'
import { tailoring } from './resident-tailor'

export type Activity = 'walk' | 'run' | 'hide' | 'fall' | 'down'

interface FootPlant {
  x: number
  y: number
  z: number
  yaw: number
  grade: number
}

export interface Pedestrian {
  id: number
  seed: number
  position: V3
  yaw: number
  height: number
  phase: number
  activity: Activity
  age: number
  floor: number
  readonly previous?: Activity
  readonly vx?: number
  readonly vy?: number
  readonly vz?: number
  readonly lean?: number
  readonly gustX?: number
  readonly gustZ?: number
  readonly waveX?: number
  readonly waveZ?: number
  readonly leftFoot?: FootPlant
  readonly rightFoot?: FootPlant
  readonly yawRate?: number
  readonly stride?: number
  readonly span?: number
  readonly thrust?: number
  readonly beckon?: number
  readonly signal?: number
  readonly attention?: number
  readonly tumble?: number
  readonly stair?: number
  readonly supportSide?: number
  readonly startle?: number
  readonly watch?: number
  readonly elevation?: number
  readonly squeeze?: number
  readonly catchWeight?: number
  readonly tread?: number
  readonly slip?: number
  // Existing route witnesses, read only on the visible side of the draw gate.
  readonly path?: Readonly<Footway>
  readonly site?: Readonly<BuildingSpec> | undefined
  readonly s?: number
  readonly refuge?: number
  readonly wait?: number
  readonly wading?: boolean
}

// Linen, chambray, office clothes and faded harbour workwear. Use the rough
// finish for fabric and skin: even a white shirt only catches light in the scene.
const shirts = [
  0xdee0d4, 0x859fae, 0x2f4657, 0xc68a67, 0xaeb9b1, 0x475b54, 0xf0e4c9, 0x793f43, 0x334049,
  0xc1d3da, 0x426e72, 0xc3a776, 0x786478, 0x9eaba0, 0xebe9e4, 0x415a7a,
]
const trousers = [0x26313a, 0x394858, 0x393739, 0x555b54, 0x273b4c, 0x9f9077, 0x4c6579, 0x514a45]
const complexions = [0xe9bc99, 0x87543e, 0xcf9169, 0xb87d55, 0x694637, 0xd6a17f, 0xf0c8a9, 0xa8664a]
const hair = [0x372f29, 0x48392f, 0x302924, 0x71503a, 0x322c28, 0xa5947c, 0x51342a, 0x403c3b]
const canvas = [0x79644b, 0x697976, 0x995c45, 0x536c83]
const footwear = [0x725342, 0x52606b, 0xb3aa97, 0x645e53]

// Shared scratch for synchronous Batch writes. Coordinates are fractions of
// standing height, in right/up/forward order. The two horizontal axes include
// the scale; no matrices, temporary joint arrays or per-resident batches.
const right = v3()
const facing = quat(),
  turn = quat(),
  spine = quat(),
  face = quat(),
  panel = quat(),
  finger = quat(),
  shoe = quat()
const back = v3(),
  front = v3(),
  across = v3(),
  up = v3(),
  gaze = v3()
const joint = v3(),
  bend = v3(),
  tip = v3(),
  seam = v3(),
  edge = v3(),
  centre = v3(),
  anchor = v3()

function point(p: Readonly<Pedestrian>, out: V3, x: number, y: number, f: number): V3 {
  return set(
    out,
    p.position.x + x * right.x + f * right.z,
    p.position.y + y * p.height,
    p.position.z + x * right.z - f * right.x,
  )
}

function hinge(pitch: number, out: Quat): Quat {
  out.x = Math.sin(0.5 * pitch)
  out.y = out.z = 0
  out.w = Math.cos(0.5 * pitch)
  return out
}

// The outer bearing is a pure yaw for every joint in the chain.
function faceWorld(out: Quat): void {
  const { x, y, z, w } = out
  out.x = facing.w * x + facing.y * z
  out.y = facing.w * y + facing.y * w
  out.z = facing.w * z - facing.y * x
  out.w = facing.w * w - facing.y * y
}

// Local +Y, -Z and +X in right/up/forward coordinates, before applying the
// path bearing. Mount both the clothing and its seams on these same axes.
function orient(
  out: Quat,
  bank: number,
  pitch: number,
  yaw: number,
  vertical: V3,
  forward: V3,
  lateral?: V3,
): void {
  // Tilt the rib cage about the travel axis (ZXY), but nod in the
  // turned face's own frame (ZYX). Otherwise a sideways glance cannot
  // follow a descending object even with the head pitched all the way up.
  const sb = Math.sin(-bank * 0.5),
    cb = Math.cos(bank * 0.5)
  const sp = Math.sin(-pitch * 0.5),
    cp = Math.cos(pitch * 0.5)
  const sy = Math.sin(-yaw * 0.5),
    cy = Math.cos(yaw * 0.5)
  const x = (out.x = cb * sp * cy - sb * cp * sy)
  const y = (out.y = sb * sp * cy + cb * cp * sy)
  const twist = out === face ? -sp * sy : sp * sy
  const z = (out.z = sb * cp * cy + cb * twist)
  const w = (out.w = cb * cp * cy - sb * twist)
  set(vertical, 2 * (x * y - z * w), 1 - 2 * (x * x + z * z), -2 * (y * z + x * w))
  set(forward, -2 * (x * z + y * w), 2 * (x * w - y * z), 1 - 2 * (x * x + y * y))
  if (lateral) set(lateral, 1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (y * w - x * z))
  faceWorld(out)
}

function part(
  batch: Batch,
  p: Readonly<Pedestrian>,
  shape: Shape,
  color: number,
  x: number,
  y: number,
  f: number,
  width: number,
  height: number,
  depth: number,
  rotation: Quat = facing,
  material = Material.Rubber,
): void {
  point(p, centre, x, y, f)
  const h = p.height
  batch.shape(
    shape,
    centre.x,
    centre.y,
    centre.z,
    width * h,
    height * h,
    depth * h,
    color,
    material,
    rotation,
  )
}

// A detail fixed to a turning rigid part, e.g. the tongue of a shoe.
// The anchor is already in world space. Positive depth points forward.
function offset(out: V3, origin: V3, rotation: Quat, h: number, x: number, y: number, f: number): void {
  set(out, x * h, y * h, -f * h)
  rotate(rotation, out, out)
  set(out, origin.x + out.x, origin.y + out.y, origin.z + out.z)
}

function mounted(
  batch: Batch,
  origin: V3,
  rotation: Quat,
  h: number,
  shape: Shape,
  color: number,
  x: number,
  y: number,
  f: number,
  width: number,
  height: number,
  depth: number,
  basis = rotation,
): void {
  offset(centre, origin, rotation, h, x, y, f)
  batch.shape(shape, centre.x, centre.y, centre.z,
    width * h, height * h, depth * h, color, Material.Rubber, basis)
}

// The knuckles and face each carry a cluster of details. Expand the
// parent's rotation once; a tilted lid or fingertip only turns its own mesh.
const horizontal = v3(), vertical = v3(), rear = v3()

function detailAt(
  batch: Batch, origin: V3, h: number, color: number,
  x: number, y: number, z: number,
  width: number, height: number, depth: number, basis: Quat,
): void {
  batch.shape(
    Shape.Ellipsoid,
    origin.x + h * (x * horizontal.x + y * vertical.x - z * rear.x),
    origin.y + h * (x * horizontal.y + y * vertical.y - z * rear.y),
    origin.z + h * (x * horizontal.z + y * vertical.z - z * rear.z),
    width * h, height * h, depth * h, color, Material.Rubber, basis,
  )
}

// Tip is the solved wrist. Carry the thumb round the elbow arc rather
// than picking a new "up" when the arm crosses vertical. Only a signal
// turns the palm all the way out; loaded fingers curl in towards the body.
function hand(
  batch: Batch,
  h: number,
  skin: number,
  side: number,
  dx: number,
  dy: number,
  df: number,
  palm: number,
  grip: number,
  trail: number,
  fine: boolean,
): void {
  const lift = 1 - 0.94 * palm
  dx *= lift
  dy = dy * lift + 0.16 * palm
  df *= lift
  hinge(Math.atan2(df, -dy) - trail * lift, turn)
  const cant = 0.5 * Math.atan2(dx, Math.sqrt(dy * dy + df * df))
  const twist = -0.25 * Math.PI * (1 + side * palm) - side * 0.19 * grip
  const c = Math.cos(cant), s = Math.sin(cant), u = Math.cos(twist), v = Math.sin(twist)
  panel.x = c * u
  panel.y = s * u
  panel.z = c * v
  panel.w = -s * v
  quatMul(turn, panel, panel)
  faceWorld(panel)
  const spread = 0.048 + 0.009 * palm
  rotationAxes(panel, horizontal, vertical, rear)
  detailAt(batch, tip, h, skin, 0, 0.019 + 0.013 * palm, 0,
    spread, 0.071 + 0.033 * palm, 0.029 + 0.008 * grip - 0.005 * palm, panel)

  const curl = side * (0.14 + 1.09 * grip) * (1 - palm)
  hinge(curl, turn)
  const reach = 0.021 - 0.006 * grip
  const knuckle = 0.041 + 0.015 * palm
  const y = knuckle + reach * (1 - 2 * turn.x * turn.x)
  const z = -2 * reach * turn.x * turn.w
  if (fine) {
    // Keep the first joint on the arc, then hook the tips back across
    // the palm. The little finger closes first; a signal opens the fan.
    const dip = 2.02 * curl
    hinge(dip, finger)
    const dy = 1 - 2 * finger.x * finger.x, dz = -2 * finger.x * finger.w
    quatMul(panel, finger, finger)
    for (let i = 0; i < 4; i++) {
      const short = i === 0 ? 0.01 : i === 2 ? 0 : 0.004
      const x = (i - 1.5) * (0.011 + 0.003 * palm)
      const end = 0.013 - 0.48 * short
      detailAt(batch, tip, h, skin,
        x, y + end * dy, z + end * dz, 0.01, 0.033 - short, 0.011, finger)
    }
    quatMul(panel, turn, turn)
    for (let i = 0; i < 4; i++)
      detailAt(batch, tip, h, skin,
        (i - 1.5) * (0.011 + 0.003 * palm), (knuckle + y) * 0.5, 0.5 * z,
        0.012, reach + 0.012, 0.014, turn)
  } else {
    quatMul(panel, turn, turn)
    detailAt(batch, tip, h, skin,
      0, y, z, spread * 0.94, 0.053 - 0.014 * grip, 0.019, turn)
  }
  // Oppose the thumb across the index knuckle under load.
  hinge(side * (0.4 + 0.48 * grip), turn)
  quatMul(panel, turn, turn)
  detailAt(batch, tip, h, skin,
    0.023 + 0.006 * palm - 0.009 * grip, 0.029 + 0.007 * grip,
    -side * (0.008 + 0.009 * grip), 0.019, 0.046, 0.019, turn)
}

// The wide ring sits 22% below the rounded end. Centre it over the
// hinge so the distal sleeve fills the outside of a bent elbow or knee.
function fitted(
  batch: Batch, a: V3, b: V3, width: number, color: number, inset = -0.213, end = 1.033,
): void {
  const x = b.x - a.x, y = b.y - a.y, z = b.z - a.z
  set(seam, a.x + end * x, a.y + end * y, a.z + end * z)
  set(edge, a.x + inset * x, a.y + inset * y, a.z + inset * z)
  batch.beamBetween(seam, edge, width, color, Material.Rubber, Shape.Mesh)
}

// Keep the tendon on the bone, not on the outside of the muscle.
// The calf sits behind the shin; the forearm fills out just below the elbow.
function bare(batch: Batch, width: number, skin: number): void {
  const x = tip.x - bend.x, y = tip.y - bend.y, z = tip.z - bend.z
  const bx = bend.x + 0.032 * (joint.x - bend.x + x)
  const by = bend.y + 0.032 * (joint.y - bend.y + y)
  const bz = bend.z + 0.032 * (joint.z - bend.z + z)
  set(seam, bx - 0.14 * x, by - 0.14 * y, bz - 0.14 * z)
  set(edge, bx + 0.843 * x, by + 0.843 * y, bz + 0.843 * z)
  batch.beamBetween(seam, edge, width, skin, Material.Rubber, Shape.Ellipsoid)
  set(seam, bend.x - 0.035 * x, bend.y - 0.035 * y, bend.z - 0.035 * z)
  set(edge, tip.x + 0.14 * x, tip.y + 0.14 * y, tip.z + 0.14 * z)
  batch.beamBetween(seam, edge, width * 0.748, skin, Material.Rubber, Shape.Ellipsoid)
}

// Let the patellar tendon turn with the shin. At the elbow the
// triceps runs back under the short sleeve, even in a deep fold.
function hingeCover(batch: Batch, width: number, skin: number, elbow: boolean): void {
  const x = joint.x - bend.x, y = joint.y - bend.y, z = joint.z - bend.z
  const u = tip.x - bend.x, v = tip.y - bend.y, w = tip.z - bend.z
  const a = elbow ? 0.197 : 0.115, b = elbow ? 0.022 : 0.14
  const c = elbow ? 0.123 : 0.04, d = elbow ? 0.039 : 0.18
  set(seam, bend.x + a * x - b * u, bend.y + a * y - b * v, bend.z + a * z - b * w)
  set(edge, bend.x - c * x + d * u, bend.y - c * y + d * v, bend.z - c * z + d * w)
  batch.beamBetween(seam, edge, width, skin, Material.Rubber, Shape.Ellipsoid)
}

// A turned edge slides along its own sleeve or shin as the fabric bunches.
// Both ends follow the posed limb, including the out-of-plane elbow swing.
function cuff(
  batch: Batch,
  a: V3,
  b: V3,
  end: number,
  width: number,
  color: number,
  fold: number,
): void {
  const x = b.x - a.x,
    y = b.y - a.y,
    z = b.z - a.z
  const start = end - 0.134 + 0.037 * fold
  set(seam, a.x + x * start, a.y + y * start, a.z + z * start)
  set(edge, a.x + x * end, a.y + y * end, a.z + z * end)
  batch.beamBetween(seam, edge, width * (1 + 0.045 * fold), color, Material.Rubber)
}

// Zero at heel strike and toe release, peaking with the ankle below the hip.
// Walking has two overlapping supports; running has a gap between them.
function pressure(phase: number, stance: number): number {
  if (phase >= stance) return 0
  const t = phase / stance
  return 4 * t * (1 - t)
}

const maxilla = hinge(0.236, quat())
const auricle = hinge(0.22, quat())
const nasal = hinge(0.464, quat())

// The cropped front, a swept wave and a bob. Reflect the part and its
// roll together. The tied style has no loose hair across the forehead.
const fringes = [
  { x: 0.003, y: 0.043, f: 0.007, w: 0.068, h: 0.036, d: 0.069, q: quat(-0.11, -0.08, 0.11, 0.985) },
  { x: 0.006, y: 0.045, f: 0.009, w: 0.072, h: 0.042, d: 0.074, q: quat(-0.08, -0.095, 0.235, 0.964) },
  { x: 0.008, y: 0.038, f: 0.012, w: 0.069, h: 0.038, d: 0.064, q: quat(-0.12, -0.15, 0.265, 0.945) },
]

// Attach details in the same head frame as the gaze. Distances are in
// body heights; below a few pixels the lid, iris and lip merge into shadow.
function feature(
  batch: Batch,
  p: Readonly<Pedestrian>,
  color: number,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  depth: number,
  basis = face,
): void {
  // Mount on the actual skull. The strap and lapel work above the neck
  // has already reused the limb scratch for world-space endpoints.
  detailAt(batch, anchor, p.height, color, x, y, z, width, height, depth, basis)
}

function portrait(
  frame: DrawFrame,
  batch: Batch,
  p: Readonly<Pedestrian>,
  skin: number,
  brow: number,
  scale: number,
  alarm: number,
  shield: number,
  tracking: number,
  elevation: number,
): void {
  const { eye } = frame.camera
  const dx = eye.x - anchor.x, dy = eye.y - anchor.y, dz = eye.z - anchor.z
  const facingEye =
    ((dx * right.x + dz * right.z) * gaze.x + (dx * right.z - dz * right.x) * gaze.z) / p.height +
    dy * gaze.y
  const distance2 = dx * dx + dy * dy + dz * dz
  // Use projected head size, not the distance to the shoes. At 1080p the
  // three cuts are roughly 20, 36 and 60 pixels from chin to crown.
  const lens2 = distance2 * scale / (p.height * p.height)
  const near = lens2 < 49, fine = lens2 < 14, macro = lens2 < 5
  const shade = skin - ((skin >>> 2) & 0x3f3f3f)
  const warm = skin - ((skin >>> 3) & 0x001f1f)
  const open = alarm * (1 - shield * 0.7)
  // Use the hair / hood itself for the back of the skull. The facial
  // plane leans back from the upper lip to the hairline. A second,
  // narrower volume runs from in front of the ear to the point of the
  // chin. Opening at that hinge brings the chin down and slightly back.
  quatMul(face, maxilla, panel)
  feature(batch, p, skin, 0, -0.002, 0.015, 0.081, 0.122, 0.065, panel)
  hinge(0.861 - 0.12 * open, turn)
  quatMul(face, turn, panel)
  feature(batch, p, skin, 0, -0.028 - 0.003 * open, 0.012 - 0.0025 * open,
    p.seed & 0x40000000 ? 0.063 : 0.068, 0.082, 0.053, panel)
  if (near) {
    quatMul(face, auricle, panel)
    for (let side = -1; side <= 1; side += 2) {
      feature(batch, p, warm, side * 0.041, -0.006, -0.006, 0.013, 0.034, 0.02, panel)
      if (macro) feature(batch, p, shade, side * 0.045, -0.005, -0.005,
        0.005, 0.02, 0.011, panel)
    }
  }
  if (facingEye < 0 && facingEye * facingEye > 0.18 * distance2) return
  const bridge = (p.seed & 0x20000000) ? 0.0565 : 0.0545
  quatMul(face, nasal, panel)
  if (near) {
    feature(batch, p, skin, 0, -0.006, bridge - 0.0085, 0.0125, 0.04, 0.0175, panel)
    feature(batch, p, skin, 0, -0.017, bridge, 0.012, 0.011, 0.011)
  } else {
    // Merge the tip into the bridge, never leave it hanging off the face.
    feature(batch, p, skin, 0, -0.012, bridge - 0.005, 0.013, 0.026, 0.019, panel)
  }
  if (fine)
    feature(batch, p, shade, 0, -0.021, bridge - 0.0015, 0.016, 0.003, 0.008)
  const phase = (frame.time + p.seed % 97) % 3.41
  const blink = near ? smoothstep(0.081, 0.013, Math.abs(phase - 0.09)) : 0
  const aperture = (0.0047 + 0.0015 * open) * (1 - Math.max(blink, shield * 0.75))
  const browLift = 0.0093 + open * 0.0025 - 0.003 * shield
  const spacing = (p.seed & 0x800) ? 0.017 : 0.019
  const brows = brow - ((brow >>> 2) & 0x3f3f3f)
  // The pupil follows the residual turn, never the camera. Offset its
  // depth down the curved socket too, so the far iris can't float free.
  const shift = 0.0036 * Math.max(-1, Math.min(1, tracking))
  const lift = 0.0008 * Math.max(-1, Math.min(1, elevation))
  const orbit = 0.0432 - 0.4 * (spacing - 0.017)
  for (let side = -1; side <= 1; side += 2) {
    const x = side * spacing
    turn.x = 0
    turn.y = -side * 0.2
    turn.z = -side * (0.027 + 0.081 * open - 0.086 * shield)
    turn.w = 0.978
    quatMul(face, turn, panel)
    feature(batch, p, brows, x, browLift, orbit - 0.0036,
      0.024, near ? 0.0035 : 0.006, 0.0113, panel)
    if (!near) continue
    // The lid rides the globe, not the brow. Keep the two apertures
    // level when the inner brows rise; let them close under the shield.
    turn.z = side * 0.02
    quatMul(face, turn, panel)
    feature(batch, p, shade, x, 0.001, orbit - 0.00445, 0.023, 0.0125, 0.0133, panel)
    if (fine && aperture > 0.0008) {
      feature(batch, p, 0x978b7b, x, 0, orbit + 0.0014, 0.017, aperture, 0.0026, panel)
      feature(batch, p, 0x342821, x + shift, lift, orbit + 0.0026 - side * 0.4 * shift,
        0.0061, aperture, 0.0019, panel)
    }
    feature(batch, p, brows, x, 0.45 * aperture, orbit + 0.0018,
      0.017, fine ? 0.0016 : 0.003, 0.0024, panel)
    if (macro) {
      feature(batch, p, skin, x, 0.0052 + 0.26 * aperture, orbit - 0.007,
        0.026, 0.014, 0.015, panel)
      feature(batch, p, warm, side * 0.006, -0.018, 0.048, 0.009, 0.008, 0.009)
    }
  }
  const lips = shade - ((shade >>> 2) & 0x003f3f)
  const line = -0.033 - 0.004 * open
  feature(batch, p, lips, 0, line, 0.044, 0.028, 0.004 + 0.009 * open, 0.013)
  if (fine) feature(batch, p, warm, 0, line - 0.003 - 0.004 * open, 0.044 - 0.001 * open,
    0.021, 0.006, 0.0124)
  if (near && open > 0.15)
    feature(batch, p, 0x392123, 0, line, 0.0505, 0.021, 0.008 * open, 0.003)
}

// Once the checking foot is down, a distant crouch is a single folded
// silhouette. Keep the real shoe locations and the shoulder checking
// the street, without running the near-field face, arms or knee solves.
function sheltered(
  batch: Batch,
  p: Readonly<Pedestrian>,
  shirt: number,
  pants: number,
  crown: number,
  arms: boolean,
): void {
  const h = p.height
  const weight = p.supportSide ?? 1
  const peer = smoothstep(0.52, 1.04, p.age - (p.seed % 23) * 0.026)
  const side = weight * (0.057 - 0.139 * peer)
  point(p, joint, side * 0.6, 0.16, -0.09)
  point(p, tip, side, 0.374, 0.176)
  batch.beamBetween(joint, tip, h * 0.25, shirt, Material.Rubber, Shape.Box, 0, h * 0.19)
  point(p, centre, side, 0.388 + 0.049 * peer, 0.247)
  batch.box(centre.x, centre.y, centre.z, h * 0.123, h * 0.14, h * 0.133, crown, Material.Rubber)
  for (let i = -1; i <= 1; i += 2) {
    const foot = i > 0 ? p.rightFoot : p.leftFoot
    if (foot) set(tip, foot.x, foot.y, foot.z)
    else point(p, tip, i * 0.09, 0, i * weight * 0.113)
    point(p, joint, side * 0.4 + i * 0.068, 0.223, 0.013)
    batch.beamBetween(joint, tip, h * 0.133, pants, Material.Rubber, Shape.Box)
    if (!arms) continue
    point(p, joint, side + i * 0.106, 0.343, 0.121)
    point(p, tip, side + i * 0.158, 0.399 - (i === weight ? 0.166 * peer : 0), 0.268)
    batch.beamBetween(joint, tip, h * 0.089, shirt, Material.Rubber, Shape.Box)
  }
}

// Keep the contact clock even on the four-piece figure. Only the free
// shoe goes through the return arc; the other belongs to the pavement.
function distant(
  batch: Batch,
  p: Readonly<Pedestrian>,
  shirt: number,
  pants: number,
  crown: number,
  speed: number,
  pace: number,
  lean: number,
  arms: boolean,
  coat: boolean,
  breadth: number,
): void {
  const h = p.height
  const stride = p.stride ?? 0
  const stance = 0.59 - 0.25 * stride
  const cycle = p.phase / TAU
  const step = cycle - Math.floor(cycle)
  const opposite = step < 0.5 ? step + 0.5 : step - 0.5
  const left = pressure(opposite, stance), right = pressure(step, stance)
  const swing = arms && pace ? Math.cos(p.phase + 0.53 * stride - 0.27) * pace : 0
  const reach = strideTime(h * (p.span ?? (1.48 + 1.06 * stride) / 1.75), speed, p.yawRate ?? 0)
  const lead = 0.014 + 0.024 * stride + 0.058 * (p.thrust ?? 0)
  const shift = 0.061 * lean + 0.033 * (p.beckon ?? 0)
  const hips = 0.35 * shift + (right - left) * pace * (0.037 - 0.014 * stride)
  const dip =
    0.05 * Math.abs(lean) +
    0.053 * Math.abs(p.startle ?? 0) +
    (0.036 - 0.074 * stride) * (0.83 - left - right) * pace +
    0.05 * stride
  for (let side = -1; side <= 1; side += 2) {
    const x = side * 0.054
    const foot = side > 0 ? p.rightFoot : p.leftFoot
    const u = side > 0 ? step : opposite
    point(p, joint, x + hips, 0.5 - dip, 0)
    if (foot && (u <= stance || !reach)) set(tip, foot.x, foot.y, foot.z)
    else {
      const t = Math.max(0, (u - stance) / (1 - stance))
      const lift = 4 * t * (1 - t)
      const recover = t * t * (3 - 2 * t)
      const travel = (stance * 0.5 - u + (foot ? 1 : recover)) * reach
      point(p, tip, x, 0, 0)
      tip.x += travel * (p.vx ?? 0)
      tip.z += travel * (p.vz ?? 0)
      if (foot) {
        tip.x = lerp(foot.x, tip.x, recover)
        tip.y = lerp(foot.y, tip.y, recover)
        tip.z = lerp(foot.z, tip.z, recover)
      }
      tip.y += h * lift * pace * (0.05 + 0.16 * stride) * (1.43 - t)
    }
    // A reversal may put the old tread out of reach before toe-off.
    const dx = tip.x - joint.x, dz = tip.z - joint.z
    const span2 = dx * dx + dz * dz
    if (span2 > 0.31 ** 2 * h * h) {
      const k = 0.31 * h / Math.sqrt(span2)
      tip.x = joint.x + dx * k
      tip.z = joint.z + dz * k
    }
    batch.beamBetween(joint, tip, h * 0.102, pants, Material.Rubber, Shape.Box)
    if (arms) {
      // Keep the opposing arm phase and the raised windward sleeve without
      // solving an elbow that would occupy less than a pixel.
      const sleeve = Math.max(0, side * (p.startle ?? 0), -side * lean, side * (p.beckon ?? 0))
      point(p, joint, side * breadth * 0.56 + 1.5 * shift, 0.792 - dip, lead * 1.6)
      point(p, tip, side * (0.139 + 0.074 * sleeve) + shift,
        0.45 - dip + (0.154 - side * swing * 0.084) * stride + 0.39 * sleeve,
        lead + 0.087 * stride - side * swing * 0.175 + sleeve * 0.1)
      batch.beamBetween(joint, tip, h * 0.078, shirt, Material.Rubber, Shape.Box)
    }
  }
  point(p, joint, hips, (coat ? 0.379 : 0.471) - dip, 0)
  point(p, tip, shift * 1.6 + hips * 0.52, 0.829 - dip, 1.72 * lead)
  batch.beamBetween(joint, tip, h * (breadth + 0.027), shirt, Material.Rubber, Shape.Box, 0, h * 0.17)
  point(p, centre, shift * 1.9 + hips * 0.38, 0.89 - dip, 2 * lead + 0.018)
  batch.box(centre.x, centre.y, centre.z, 0.119 * h, 0.143 * h, 0.12 * h, crown, Material.Rubber)
}

export function drawPedestrian(
  frame: DrawFrame,
  person: Readonly<Pedestrian>,
  batch = frame.dynamic,
  scale = 1,
): void {
  const p = person,
    h = p.height,
    seed = p.seed
  const d2 = distanceSq(frame.camera.eye, p.position) * scale
  const close = d2 < 55 * 55,
    articulated = d2 < 94 * 94,
    far = d2 > 164 * 164
  const run = p.activity === 'run',
    moving = run || p.activity === 'walk'
  const hide = p.activity === 'hide',
    fall = p.activity === 'fall',
    down = p.activity === 'down'
  const crew = (seed & (p.floor ? 31 : 15)) < 2
  const pack = !crew && (seed & 3) === 2
  const wet = !crew && !!frame.sky.rain
  const hood = wet && (seed & 0x100) !== 0
  const sport = !crew && !pack && !hood && (seed & 0x38) === 0x20
  const coat = !crew && !sport && (hood || (seed & 0x3000000) === 0)
  const loose = !crew && !coat && !sport && (seed & 0x40000) !== 0
  const build = ((seed >>> 19) & 7) / 7
  const breadth = (sport ? 0.157 : coat ? 0.198 : loose ? 0.188 : 0.17) + 0.046 * build
  const shirt = crew ? (seed & 1 ? 0xe88237 : seed & 0x2000 ? 0xd4db50 : 0x456278)
    : shirts[(seed >>> (sport || hood ? 21 : 5)) & 15]
  const pants = crew ? 0x293f51 : trousers[(seed >>> 9) & 7]
  const skin = complexions[(seed >>> 12) & 7]
  const crown = crew ? (seed & 1 ? 0xe9e2c8 : 0xe8b54d) : hood ? shirt : hair[(seed >>> 15) & 7]
  const above = frame.camera.eye.y - p.position.y
  const headColor = crew || (above > 0 && above * above > 0.28 * 0.28 * d2) ? crown : skin
  const vx = p.vx ?? 0,
    vz = p.vz ?? 0,
    vy = p.vy ?? 0,
    lean = p.lean ?? 0
  const speed2 = vx * vx + vz * vz
  const speed = speed2 ? Math.sqrt(speed2) : 0
  const pace = moving && p.vx !== undefined ? smoothstep(0, 0.48, speed2) : 1
  const gustX = p.gustX ?? 0,
    gustZ = p.gustZ ?? 0
  const buffet = (gustX || gustZ) && (moving || hide) ? Math.sqrt(gustX * gustX + gustZ * gustZ) : 0
  const reflex = moving || hide ? (p.startle ?? 0) : 0
  const startle = moving ? reflex : 0
  const shield = Math.abs(reflex)
  const stair = run ? (p.stair ?? 0) : hide ? (p.stair ?? 0) * (1 - smoothstep(0, 0.26, p.age)) : 0
  if (!articulated && !buffet) {
    if (moving && !(p.previous === 'hide' && p.age < 0.31)) {
      set(right, h * Math.cos(p.yaw), 0, h * Math.sin(p.yaw))
      distant(batch, p, shirt, pants, headColor, speed, pace, lean + 0.5 * (stair - startle),
        !far, coat, breadth)
      return
    }
    if (hide && p.age > 0.41 && !shield && !p.waveX && !p.waveZ) {
      set(right, h * Math.cos(p.yaw), 0, h * Math.sin(p.yaw))
      sheltered(batch, p, shirt, pants, headColor, !far)
      return
    }
  }

  const detail = d2 < 28 * 28
  const street = d2 < 16 * 16
  const fit = detail ? smoothstep(28 * 28, 16 * 16, d2) : 0
  const fine = d2 < 12 * h * h
  const cut = batch.mesh === tailoring && articulated
  const satchel = !crew && !sport && !pack && (seed & 0x80000000) !== 0
  const summer = sport || (!wet && !coat && !crew && (seed & 0x300000) === 0x100000)
  const sleeves = !sport && (crew || wet || coat || (seed & 4) !== 0)
  const bag = canvas[(seed >>> 22) & 3]
  const boot = crew ? 0x674932 : sport ? 0xddd9c7 : footwear[(seed >>> 26) & 3]
  const hem = shirt - ((shirt >>> 2) & 0x3f3f3f)
  const facingCloth = shirts[(seed >>> 28) & 15]
  const cycle = p.phase / TAU
  const step = cycle - Math.floor(cycle)
  const handed = seed & (1 << 18) ? 1 : -1
  // Arrest on the leg that was accepting the load. A crouch transfers
  // weight once, through the hips first, then frees the checking hand.
  const sideBias = p.supportSide ?? handed
  const check = hide
    ? smoothstep(0.52, 1.04, p.age - (seed % 23) * 0.026) *
      (1 - Math.abs(lean)) *
      (1 - Math.max(shield, buffet))
    : moving && p.previous === 'hide'
      ? 1 - smoothstep(0, 0.28, p.age)
      : 0
  const weight = sideBias * (1 - 1.7 * check)
  const plate = fall ? (p.catchWeight ?? 0) * (1 - smoothstep(0.24, 0.55, p.age)) : 0
  const slip = plate * (p.slip ?? 0)
  const shove = fall ? smoothstep(1, 81, speed2) : 0
  const air = fall ? smoothstep(0, 0.36 - 0.17 * shove, p.age) : 0
  const rest = down ? 1 : fall && p.previous === 'down' ? 1 - air : 0
  const planted = 1 - air - rest
  const settle = down ? (1 - smoothstep(0, 0.23, p.age)) * smoothstep(0, 9, -vy) : 0
  const descent = fall ? smoothstep(-1, 8, -vy) : 0
  const yaw = p.yaw
  const direction = p.tumble || sideBias
  yawQuat(yaw, facing)
  set(right, h * (1 - 2 * facing.y * facing.y), 0, -2 * h * facing.y * facing.w)
  const cross = buffet ? (gustX * right.x + gustZ * right.z) / h : 0
  const tail = buffet ? (gustX * right.z - gustZ * right.x) / h : 0
  const waveX = moving || hide ? (p.waveX ?? 0) : 0
  const waveZ = moving || hide ? (p.waveZ ?? 0) : 0
  const waveSide = (waveX * right.x + waveZ * right.z) / h
  const waveFront = (waveX * right.z - waveZ * right.x) / h

  // Preserve the loaded foot, crouch or prone position while support
  // disappears. Age is simulation time, including when drawing intermittently.
  const catchTime = hide && p.previous !== 'fall' ? p.age / braceTime(seed) : 1
  const arriving = articulated && hide && catchTime < 1 && !!p.span &&
    (p.previous === 'run' || p.previous === 'walk')
  const tuck = hide
    ? smoothstep(0, 1, catchTime)
    : p.previous === 'hide' && moving
      ? 1 - smoothstep(0, 0.31, p.age)
      : p.previous === 'hide' && fall
        ? 1
        : 0
  // The startle happens on the order to run. The long stride and forward
  // pitch only arrive as the runner actually gets up to speed.
  const launch = run ? smoothstep(0, 0.21 + ((seed >>> 7) & 7) * 0.024, p.age) : 0
  const stride = p.stride ?? (run ? launch : !moving && p.previous === 'run' ? 1 : 0)
  const sprint = run
    ? launch * (0.23 + 0.77 * stride)
    : !moving && p.previous === 'run'
      ? hide
        ? 0.23 + 0.77 * stride
        : 1
      : 0
  const pivoting = moving ? smoothstep(0.4, 6, Math.abs(p.yawRate ?? 0)) : 0
  const released = fall && (p.previous === 'walk' || p.previous === 'run')
  const gait = (1 - tuck) * planted * Math.max(pace, pivoting)
  const brace = Math.abs(lean) * planted
  const breathing = tuck ? Math.sin(4.3 * p.age + (seed & 31)) : 0
  const stagger = fall
    ? (1 - 0.74 * descent) * Math.sin(p.phase + (5.7 + (seed & 7) * 0.31) * p.age) + 0.45 * slip
    : 0
  const warning = Math.max(Math.abs(startle), 2.4 * launch * (1 - launch))
  const halt = moving ? (1 - Math.max(pace, pivoting)) * (1 - tuck) : 0
  const spanLength = p.span ?? (1.48 + 1.06 * stride) / 1.75
  const duration = moving || released ? strideTime(h * spanLength, speed, p.yawRate ?? 0) : 0
  const lateral = speed && moving ? (vx * right.x + vz * right.z) / (h * speed) : 0
  const along = speed && moving ? (vx * right.z - vz * right.x) / (h * speed) : 1
  // At a pivot the bearing of a vanishing velocity is a poor guide to
  // the chest or the eyes. Follow the actual yaw through that interval.
  const heading = along * (1 - pivoting)
  const sidestep = lateral * (1 - pivoting)
  const grade = moving && speed && vy ? Math.max(-0.65, Math.min(0.65, vy / speed)) : 0
  const climb = grade * gait
  const stepUp = Math.abs(climb)
  // A short walker travelling with a tall companion has a faster cadence.
  // Read their accepted travel, not the target speed of the group.
  const quick = moving ? smoothstep(0.52, 1.04, speed / h) : stride
  const path = p.path
  // Once the shielding reflex releases, lift the eyes off the paving.
  // At a screened end the open lane is BEHIND the crouching runner.
  // Look over the unloaded shoulder; a fresh warning closes the pose.
  const peer = check * tuck * planted
  const squeeze = moving ? (p.squeeze ?? 0) * (1 - shield) : 0
  const attention = moving ? (p.attention ?? 0) * (1 - shield) : 0
  const traffic = Math.max(0, -attention)
  // Keep the target in world space through a reversal. When it passes
  // directly behind, keep looking over the same shoulder rather than
  // snapping the head across at the angle wrap.
  const lookWeight = smoothstep(0, 1, Math.max(shield, Math.abs(attention))) * (1 - buffet)
  const bearing = lookWeight && p.watch !== undefined ? angleDelta(yaw, p.watch) : 0
  const limit = 1.65 + 0.35 * Math.abs(attention)
  const checkBack = lookWeight * lerp(
    Math.max(-limit, Math.min(limit, bearing)),
    Math.sign(reflex || p.beckon || bearing) * limit,
    smoothstep(2.18, 3.05, Math.abs(bearing)),
  )
  const overhead = lookWeight * (p.elevation ?? 0)
  // Swerve away from the near flank while still tracking the windscreen.
  // During a turn, load the outside leg before the upper body follows.
  const evade = traffic * Math.max(-1, Math.min(1, checkBack))
  let overShoulder = 0
  if (peer && path?.cover && p.s !== undefined && !p.wading) {
    const runOut = p.refuge ?? 0
    const start = p.s < path.length * 0.5
    const gap = (start ? p.s : path.length - p.s) - runOut
    if (gap < 0.6 && path.cover & (start ? 1 : 2)) {
      const facing = ((right.z * path.dx - right.x * path.dz) / h) * (start ? 1 : -1)
      overShoulder =
        -sideBias * peer * (1 - smoothstep(0.08, 0.6, gap)) * smoothstep(0.1, -0.85, facing)
    }
  }
  let brake = 0,
    look = 0,
    visor = 0
  if ((moving || arriving) && path && p.s !== undefined && !p.wading) {
    // The root stops at the refuge before the chest does. Keep braking
    // down the incoming lane until the checking shoe takes the load.
    const travel = arriving ? path.dx * right.z - path.dz * right.x : path.dx * vx + path.dz * vz
    const end = travel ? (travel > 0 ? path.length - p.s : p.s) : Math.min(p.s, path.length - p.s)
    const running = run || (arriving && p.previous === 'run')
    const room = end - (running ? (p.refuge ?? 0) : 0.06)
    const stop = 1 - smoothstep(0, running ? 1.12 : 0.29, room)
    brake = stop * pace * (1 - tuck)
    const site = p.site
    if (
      moving && !run &&
      site &&
      (path.place === 'roof' || path.place === 'gallery') &&
      site.style !== 'bridge' &&
      site.style !== 'gantry' &&
      room < 0.86
    ) {
      // The aisle tangent, not the direction chosen for the return trip,
      // identifies the outside edge. A glance precedes the stop; the hand
      // drops again before the feet turn. No camera-facing poses.
      const side =
        (p.position.z - site.z) * path.dx - (p.position.x - site.x) * path.dz < 0 ? -1 : 1
      const nx = -side * path.dz,
        nz = side * path.dx
      const pause = smoothstep(0, 0.31, (p.wait ?? 0) * STEP - frame.time)
      const approach = (1 - smoothstep(0.04, 0.86, room)) * (pace + (1 - pace) * pause)
      look =
        ((right.x * nx + right.z * nz) / h) *
        approach *
        (1 - pivoting) *
        (1 - brace) *
        (1 - warning) *
        (1 - tuck)
      if (look) {
        const { sun, sunPower } = frame.sky
        const glare = sunPower * (sun.x * nx + sun.z * nz)
        visor = look * smoothstep(0.18, 0.93, Math.abs(look)) * smoothstep(0.86, 2.35, glare)
      }
    }
  }
  // Acceleration loads the toes; a check plants the heel even away from
  // the end of a route. Don't signal a companion with the shielding hand.
  const thrust = moving || arriving ? (p.thrust ?? 0) * (1 - tuck) : 0
  brake = Math.max(brake, -thrust)
  const push = Math.max(0, thrust)
  const stopPalm = moving && !!p.signal
  const beckon = moving && (run || stopPalm)
    ? (p.beckon ?? 0) * (1 - Math.max(shield, Math.abs(stair), buffet, traffic)) *
      (stopPalm ? 1 - tuck : gait * (1 - Math.max(brake, pivoting)))
    : 0
  // Driven rain lifts the exposed collar. A gust from behind leaves
  // the chin up; the same walker turning into it tucks behind a shoulder.
  let rainSide = 0, rainFront = 0
  if (wet && moving && path?.place !== 'room' && path?.place !== 'gallery') {
    const wind = frame.sky.wind
    const rain = frame.sky.rain * (1 - tuck) * (1 - Math.max(lookWeight, buffet, Math.abs(beckon)))
    rainSide = rain * Math.max(-1, Math.min(1, (wind.x * right.x + wind.z * right.z) / (9 * h)))
    rainFront = rain * smoothstep(0, 9, speed * along - (wind.x * right.z - wind.z * right.x) / h)
  }
  const leadTurn = moving ? (p.yawRate ?? 0) * (1 - tuck) : 0
  const stance = 0.59 - 0.25 * stride
  const opposite = step < 0.5 ? step + 0.5 : step - 0.5
  // Ramp pressure at each edge of contact. A linear onset here would
  // impart a velocity step to the whole upper body on the strike frame.
  const leftLoad = pressure(opposite, stance)
  const rightLoad = pressure(step, stance)
  const support = gait * (rightLoad * rightLoad - leftLoad * leftLoad)
  const load = gait * (rightLoad * rightLoad + leftLoad * leftLoad)
  const swing = gait ? Math.cos(p.phase) * gait : 0
  const follow = gait ? Math.sin(p.phase) * gait : 0
  // Shoulders reverse ahead of the sleeve. The loaded hip rises as the
  // free leg leaves the paving, with a shorter lateral shift at a sprint.
  // Mid-stance advances from 0.295 to 0.17 cycles as the aerial phase
  // opens. Advance the counter-rotation too, not just the feet.
  const drive = (0.95 * swing + (0.19 - 0.68 * stride) * follow) * heading
  // The wrist lags the shoulder through a change of load. A smaller
  // backswing on the carrying side leaves room for a bag or loose coat.
  const swingBias = ((seed >>> 26) & 7) / 7
  const armSwing =
    ((0.972 - 0.085 * swingBias) * swing + (0.27 + 0.21 * swingBias - 0.63 * stride) * follow) *
    heading *
    (0.71 + 0.29 * quick + 0.095 * push) *
    (1 - 0.42 * brake - 0.4 * buffet)
  // The mass keeps travelling between contacts. Project the stride onto
  // mid-support (0.295 walking, 0.17 running) and its quarter-cycle lead.
  // While walking the hips vault the loaded leg; a run compresses it.
  const walkLoad = 0.96 * follow - 0.28 * swing
  const runLoad = 0.88 * follow + 0.48 * swing
  const shift = lerp(walkLoad, runLoad, stride)
  const crossing = lerp(0.96 * swing + 0.28 * follow, 0.88 * swing - 0.48 * follow, stride)
  const transfer = shift * (0.04 - 0.02 * sprint)
  const pelvicRise = (0.009 - 0.003 * sprint) * shift + 0.005 * lean * planted
  // The arm outside a sharp turn trails the change of bearing. Turn the
  // chest towards the exit before drawing the inside elbow into the ribs.
  const cutAcross = leadTurn * (1 - Math.abs(beckon)) * (1 - shield) / 11
  const burden = satchel ? handed * planted * (1 - tuck) : 0
  const arrest = hide ? 4 * tuck * (1 - tuck) : 0
  // A sprint loads the leading knee sharply, then throws the pelvis up
  // off the ball of the foot. Braking takes that spring out of the step.
  const spring = sprint * (1 - brake) * (1 - tuck)
  const rebound = spring * (0.5 * gait - runLoad * runLoad)
  const strideRise = lerp(0.04 * walkLoad * walkLoad - 0.029 * gait,
    (0.025 * gait - 0.033 * runLoad * runLoad) * (1 - brake), sprint)
  const gatherStep = (pivoting + 0.62 * traffic) * (1 - tuck)
  // Arrest over the original leg, cross the double-support interval,
  // then recover towards the front knee as the second shoe comes down.
  const rock = hide && catchTime < 1
    ? sideBias * (0.044 * smoothstep(0, 0.25, catchTime) -
      0.113 * smoothstep(CHECK_DOWN, LOAD_OFF, catchTime) +
      0.069 * smoothstep(0.86, 1, catchTime))
    : 0
  const sway =
    transfer + rock + 0.009 * burden + 0.094 * waveSide - 0.029 * evade - 0.018 * pivoting * lean +
    planted * (tuck * weight * 0.048 + lean * 0.031 - startle * 0.024) +
    halt * sideBias * 0.024 +
    air * slip * 0.043 +
    0.023 * look -
    cross * (0.058 - 0.027 * tuck)
  const bank =
    waveSide * (1 - 0.51 * tuck) - 0.86 * rock - 0.21 * evade +
    planted * (lean * 0.28 + tuck * weight * 0.16 - 0.13 * startle + 0.08 * stair) -
    (0.059 + 0.008 * sprint) * shift + 0.049 * drive -
    0.067 * burden +
    0.126 * look -
    cross * (0.39 - 0.12 * tuck) - 0.084 * rainSide +
    air * (0.25 * lean + sideBias * 0.19 + 0.12 * stagger - 0.34 * slip)
  const hipY =
    planted *
      lerp(
        0.521 - 0.013 * gait - 0.015 * sprint,
        0.169 + 0.006 * breathing - 0.009 * check,
        tuck,
      ) -
    buffet * (0.072 - 0.044 * tuck) +
    strideRise - 0.023 * arrest -
    gait * 0.032 * sprint - 0.038 * gatherStep -
    0.041 * brace * (1 - tuck) -
    0.044 * stepUp -
    0.043 * warning -
    0.045 * brake +
    air * (0.295 - 0.085 * descent + 0.017 * stagger) +
    rest * (0.081 + 0.036 * settle)
  const hipF =
    0.076 * waveFront - 0.094 * tuck * planted -
    0.032 * warning +
    climb * 0.049 +
    0.033 * push -
    0.061 * brake - 0.023 * traffic -
    0.05 * tail
  const tilt =
    waveFront * (1 - 0.61 * tuck) +
    planted *
      lerp(0.028 + 0.073 * build + (0.086 + 0.078 * swingBias) * sprint + 0.16 * brace,
        0.92 + 0.036 * breathing - 0.038 * check, tuck) +
    0.042 * (shift * shift - 0.5 * gait) - 0.068 * sprint * crossing * shift + 0.103 * gatherStep -
    0.18 * traffic * (1 - Math.abs(evade)) +
    0.27 * climb +
    0.15 * warning +
    0.27 * push + 0.147 * arrest -
    0.24 * brake +
    0.16 * buffet + 0.09 * rainFront -
    (0.32 - 0.2 * tuck) * tail +
    air * direction * (0.62 + 0.49 * shove + 0.59 * descent + 0.13 * stagger - 0.35 * plate) +
    rest * direction * (1.54 - 0.17 * settle)
  const swivel =
    (0.123 + 0.099 * sprint) * drive +
    0.18 * lean * planted +
    0.16 * air * stagger +
    0.23 * stair +
    0.08 * startle +
    0.031 * leadTurn + 0.16 * cutAcross +
    0.21 * beckon -
    0.26 * sideBias * check +
    0.36 * overShoulder +
    0.52 * look +
    0.28 * cross - 0.16 * rainSide +
    0.49 * squeeze + 0.41 * checkBack
  orient(spine, bank, tilt, swivel, back, front, across)
  const shoulderY = hipY + 0.288 * back.y,
    shoulderF = hipF + 0.288 * back.z,
    shoulderX = sway + 0.288 * back.x
  const chestY = hipY + 0.166 * back.y,
    chestF = hipF + 0.166 * back.z,
    chestX = sway + 0.166 * back.x
  // Eyes lead a change of course; a waiting guest looks out over the deck.
  // Check the tread on a grade, rather than pitching the head with the ribs.
  const nod =
    planted * (0.018 - 0.112 * sprint + 0.4 * tuck + 0.22 * brace) -
    0.17 * push - 0.092 * gatherStep +
    0.3 * stepUp -
    0.23 * climb -
    0.059 * swing * follow + 0.062 * sprint * crossing * shift -
    0.29 * warning +
    0.38 * warning * warning +
    0.17 * brake +
    buffet * (0.37 - 0.21 * tuck) + 0.16 * rainFront +
    (p.floor ? 0.23 : 0.045) * halt -
    0.68 * peer -
    0.36 * Math.abs(overShoulder) -
    0.19 * Math.abs(visor) -
    1.04 * overhead * (1 - 0.58 * tuck) +
    air * (0.28 - direction * 0.19 - 0.17 * stagger) -
    rest * direction * 0.17
  const glance =
    planted * (0.48 * lean + sideBias * (0.19 * warning + 0.19 * tuck)) +
    0.28 * sidestep * gait +
    sideBias * halt * (p.floor ? 0.59 : 0.3) * (1 - Math.abs(look)) -
    0.056 * drive -
    air * (0.31 * lean + 0.21 * stagger + 0.3 * slip) +
    0.12 * startle +
    0.063 * leadTurn +
    0.33 * beckon +
    0.49 * stair -
    0.71 * sideBias * check +
    1.17 * overShoulder +
    1.29 * look +
    0.64 * cross + 0.25 * rainSide +
    checkBack - 0.29 * squeeze
  // The eyes counter-steer the rib cage during a lateral escape. Otherwise
  // a large evasion can cancel the whole look toward an oncoming bonnet.
  const aim = lerp(glance, checkBack, 0.87 * traffic)
  const headTurn = Math.max(swivel - 1.24, Math.min(swivel + 1.24, aim))
  orient(
    face,
    bank * 0.53 + 0.056 * follow,
    tilt + nod,
    headTurn,
    up,
    gaze,
  )
  // Pull the chin between the raised shoulders; the eyes take the turn
  // first while the collar is still following the rib cage.
  const hunch = 0.014 * gatherStep + 0.009 * sprint * gait + 0.019 * warning +
    0.012 * push + 0.017 * arrest
  const neck = 0.347 - 0.014 * warning - hunch - 0.017 * tuck * planted * (1 - check) - 0.02 * buffet
  const chin = 0.018 + 0.012 * swingBias + 0.021 * Math.abs(look) + hunch
  const headY = hipY + neck * back.y + 0.064 * up.y + chin * gaze.y
  const headF = hipF + neck * back.z + 0.064 * up.z + chin * gaze.z
  const headX = sway + neck * back.x + 0.064 * up.x + chin * gaze.x
  const tucked = crew || sport || (!coat && !loose && (seed & 0x80) !== 0)
  const skirt = planted * (coat ? (0.046 + 0.021 * swingBias) * (1 - 0.69 * tuck)
    : loose ? 0.041 - 0.011 * load - 0.018 * tuck : sport ? -0.011 : 0)
  // The hand keeps its target even beyond the bag's detail range.
  let bagX = 0, bagY = 0, bagF = 0
  if (satchel) {
    // A long tote swings below the elbow. A messenger bag rides
    // higher and tighter. Both return towards the knee under braking.
    const tote = !!(seed & 0x80)
    const lag = (handed * (0.046 * armSwing + 0.038 * shift + 0.054 * cutAcross) - 0.058 * push + 0.076 * brake -
      0.027 * sprint + 0.044 * tail - 0.047 * waveFront - 0.058 * air * stagger) *
      (tote ? 1 : 0.62)
    const x = handed * (breadth * 0.5 + (tote ? 0.056 : 0.044) - 0.022 * Math.abs(squeeze)) +
      0.029 * (cross - waveSide - lean) + 0.038 * slip
    const y = (tote ? -0.014 : 0.052) + 0.012 * (load - gait) + 0.032 * tuck +
      0.023 * rebound + 0.041 * air
    const f = (tote ? -0.021 : 0.03) + lag
    bagX = sway + x * across.x + y * back.x + f * front.x
    bagY = hipY + x * across.y + y * back.y + f * front.y
    bagF = hipF + x * across.z + y * back.z + f * front.z
    if (close) {
      hinge(2.75 * lag, turn)
      quatMul(spine, turn, panel)
      part(batch, p, cut ? Shape.Mesh : Shape.Box, bag, bagX, bagY, bagF,
        tote ? 0.106 : 0.094, tote ? 0.239 : 0.169, tote ? 0.185 : 0.211, panel)
      const strap = handed * (tote ? 0.098 : -0.067)
      point(p, seam, shoulderX, shoulderY, shoulderF)
      point(p, anchor, bagX, bagY, bagF)
      offset(joint, seam, spine, h, strap, 0.02, 0.056)
      offset(tip, anchor, panel, h, 0, 0.05, 0.054)
      batch.beamBetween(joint, tip, h * 0.023, bag, Material.Rubber, Shape.Box, 0, h * 0.014)
      if (street) {
        const binding = bag - ((bag >>> 2) & 0x3f3f3f)
        // A second handle returns over the shoulder. Put the flap or
        // turnover on the moving outside face, clear of the hip.
        offset(edge, seam, spine, h, strap, 0.016, -0.051)
        offset(tip, anchor, panel, h, 0, 0.046, -0.053)
        batch.beamBetween(joint, edge, h * 0.023, bag, Material.Rubber, Shape.Box, 0, h * 0.014)
        batch.beamBetween(edge, tip, h * 0.023, bag, Material.Rubber, Shape.Box, 0, h * 0.014)
        mounted(batch, anchor, panel, h, Shape.Box, binding,
          handed * (tote ? 0.046 : 0.043), tote ? 0.076 : 0.024, 0,
          0.016, tote ? 0.022 : 0.067, tote ? 0.143 : 0.16)
      }
    }
  }
  if (close) {
    // A waist cut, not one long sleeve over a ball. Turn the pattern
    // upside down so the fullness is over the seat, with a return at
    // the waist. Follow the loaded hip until the whole body folds.
    const gather = 0.008 * load + 0.013 * tuck + 0.009 * brace + 0.016 * buffet
    const band = tucked && cut && detail
    const stretch = street ? 0.008 * rebound - 0.004 * drive * drive : 0
    const width = breadth + gather + (cut ? 0.033 : 0) - stretch
    const depth = (coat ? 0.17 : 0.13 + 0.026 * build) + gather + stretch
    panel.x = 0
    panel.y = (0.11 + 0.06 * sprint) * drive
    panel.z = pelvicRise / 0.108
    panel.w = 1 - 0.5 * (panel.y * panel.y + panel.z * panel.z)
    faceWorld(panel)
    if (cut) {
      const fold = 1 - (tucked ? 0.075 : 0.73) * planted * (1 - tuck)
      turn.x = lerp(panel.w, spine.w, fold)
      turn.y = lerp(panel.z, spine.z, fold)
      turn.z = -lerp(panel.y, spine.y, fold)
      turn.w = -lerp(panel.x, spine.x, fold)
      // Centre the fullness at the hips rather than hanging a flat
      // apron below them. The rising thighs fill in the front of the seat.
      const length = tucked ? 0.089 : 0.135 + 1.42 * skirt
      const rise = (tucked ? 0.035 : 0.084) - length * 0.5
      part(batch, p, Shape.Mesh, tucked ? pants : shirt,
        sway + rise * back.x, hipY + rise * back.y, hipF + rise * back.z,
        (tucked ? 0.196 : coat ? 0.239 : loose ? 0.222 : 0.205) + 0.026 * build,
        length, (tucked ? 0.149 : coat ? 0.18 : 0.151) + 0.019 * build, turn)
    } else part(batch, p, Shape.Ellipsoid, pants, sway, hipY, hipF,
      0.177 + 0.035 * build, 0.14, 0.147 + 0.018 * build, panel)
    // Sink both edges into the band. Keep the shirt's top ring at the
    // same shoulder height, even as the lower folds compress under load.
    const waist = cut ? (band ? 0.0195 : 0.018) - 0.25 * gather : -skirt
    if (band) {
      const rise = 0.029
      part(batch, p, Shape.Cylinder, pants - ((pants >>> 3) & 0x1f1f1f),
        sway + rise * back.x, hipY + rise * back.y, hipF + rise * back.z,
        Math.max(0.156 + 0.024 * build, 0.83 * width), 0.017,
        Math.max(0.114 + 0.016 * build, 0.83 * depth), spine)
    }
    part(
      batch,
      p,
      cut ? Shape.Mesh : Shape.Cylinder,
      shirt,
      chestX + waist * back.x,
      chestY + waist * back.y,
      chestF + waist * back.z,
      width,
      (cut ? 0.346 : 0.273) - gather - 2 * waist,
      depth,
      spine,
    )
    if (!cut)
      part(batch, p, Shape.Ellipsoid, shirt,
        shoulderX - 0.027 * back.x, shoulderY - 0.027 * back.y, shoulderF - 0.027 * back.z,
        breadth + 0.057, 0.143, 0.165, spine)
    if (street) {
      // Connect the nape below the ears to the base of the collar. The
      // two ends belong to different frames, especially on a shoulder check.
      point(p, seam, shoulderX, shoulderY, shoulderF)
      point(p, edge, headX - 0.021 * gaze.x, headY - 0.021 * gaze.y, headF - 0.021 * gaze.z)
      batch.beamBetween(seam, edge, h * (0.063 + 0.006 * build), skin, Material.Rubber,
        Shape.Ellipsoid, 0, h * 0.073)
    } else part(batch, p, Shape.Cylinder, skin,
      sway + neck * back.x, hipY + neck * back.y, hipF + neck * back.z,
      0.072, 0.089, 0.079, spine)
    if (crew) {
      part(
        batch,
        p,
        Shape.Cylinder,
        0xddd6ac,
        chestX,
        chestY,
        chestF,
        width * (cut ? 0.94 : 1.02),
        0.026,
        depth * (cut ? 0.94 : 1.03),
        spine,
      )
    } else if (street && !sleeves) {
      // Drop the binding forward onto the chest, below the exposed
      // collarbones. A running vest has a much deeper scoop than a tee.
      point(p, anchor, shoulderX, shoulderY, shoulderF)
      hinge(sport ? -0.93 : -0.55, turn)
      quatMul(spine, turn, panel)
      const drop = 0.034 - 0.5 * gather
      const throat = depth * 0.23
      mounted(batch, anchor, spine, h, Shape.Cylinder, hem,
        0, drop, throat, 0.096, 0.008, sport ? 0.123 : 0.104, panel)
      mounted(batch, anchor, spine, h, Shape.Ellipsoid, skin,
        0, drop + 0.005, throat + 0.003, 0.085, 0.019, sport ? 0.115 : 0.096, panel)
    } else if (detail) {
      // Raised collar on a coat, contrasting binding on a short sleeve.
      part(
        batch,
        p,
        Shape.Cylinder,
        sleeves ? hem : facingCloth,
        shoulderX + 0.038 * back.x,
        shoulderY + 0.038 * back.y,
        shoulderF + 0.038 * back.z,
        coat ? 0.158 : 0.115,
        coat ? 0.052 : 0.018,
        0.113,
        spine,
      )
    }
    if (street && (crew || sleeves) && !hood) {
      // Open lapels roll off the collar towards the sternum. On work
      // gear these are the two returns of the reflective waist tape.
      const top = crew ? 0.062 : 0.039
      const base = crew ? 0.065 : 0.008
      const drop = crew ? 0.131 : coat ? 0.093 : 0.051
      const f = depth * (crew ? 0.413 : 0.492)
      point(p, anchor, shoulderX, shoulderY, shoulderF)
      for (let side = -1; side <= 1; side += 2) {
        offset(joint, anchor, spine, h, side * top, 0.032, 0.04)
        offset(tip, anchor, spine, h, side * base, -drop, f)
        batch.beamBetween(tip, joint, h * (crew ? 0.019 : coat ? 0.042 : 0.031),
          crew ? 0xddd6ac : hem, Material.Rubber, crew ? Shape.Box : Shape.Ellipsoid, 0, h * 0.015)
      }
    }
    if (pack && !down) {
      // The straps catch the pack after the hips bottom out. Leave it
      // riding high for an instant when the wearer dives into cover.
      const ride = 0.026 * (swingBias - build) + 0.034 * arrest +
        0.032 * sprint * shift * crossing + 0.014 * rebound + 0.043 * air
      const slipSide = 0.021 * (cross - waveSide - lean) - 0.008 * drive - 0.026 * cutAcross
      const gap = 0.111 + 0.019 * push + 0.028 * air + 0.01 * spring
      point(p, anchor,
        chestX - gap * front.x + ride * back.x + slipSide * across.x,
        chestY - gap * front.y + ride * back.y + slipSide * across.y,
        chestF - gap * front.z + ride * back.z + slipSide * across.z)
      mounted(batch, anchor, spine, h, cut ? Shape.Mesh : Shape.Ellipsoid, bag,
        0, 0, 0, 0.158 + 0.038 * build, 0.219 + 0.055 * build, 0.134)
      if (street) {
        const binding = bag - ((bag >>> 2) & 0x3f3f3f)
        mounted(batch, anchor, spine, h, cut ? Shape.Mesh : Shape.Box, binding,
          0, -0.028, -0.057, 0.137, 0.109, 0.046)
        mounted(batch, anchor, spine, h, Shape.Box, bag,
          0, -0.01, -0.079, 0.109, 0.013, 0.008)
      }
      if (detail) {
        point(p, seam, shoulderX, shoulderY, shoulderF)
        for (let side = -1; side <= 1; side += 2) {
          offset(joint, seam, spine, h, side * 0.064, 0.027, 0.06)
          offset(tip, seam, spine, h, side * width * 0.49, -0.127, 0.022)
          batch.beamBetween(joint, tip, h * 0.023, bag, Material.Rubber, Shape.Box, 0, h * 0.017)
          if (!street) continue
          // Shoulder and underarm returns run all the way back to the
          // moving pack even when the owner is knocked sideways.
          offset(edge, anchor, spine, h, side * 0.051, 0.081, 0.025)
          batch.beamBetween(joint, edge, h * 0.023, bag, Material.Rubber, Shape.Box, 0, h * 0.014)
          offset(edge, anchor, spine, h, side * 0.061, -0.037, 0.013)
          batch.beamBetween(tip, edge, h * 0.018, bag, Material.Rubber, Shape.Box, 0, h * 0.012)
        }
      }
    }
  } else {
    part(
      batch,
      p,
      cut ? Shape.Mesh : far ? Shape.Box : Shape.Cylinder,
      shirt,
      chestX - skirt * back.x,
      chestY - skirt * back.y,
      chestF - skirt * back.z,
      breadth + (far ? 0.06 : cut ? 0.044 : 0.023),
      0.378 + 2 * skirt,
      0.163 + 0.5 * skirt,
      spine,
    )
  }
  if (articulated) {
    if (detail) {
      point(p, anchor, headX, headY, headF)
      rotationAxes(face, horizontal, vertical, rear)
      // Only the hard hat exposes the bare nape below a rigid brim.
      if (crew) feature(batch, p, skin, 0, 0.008, -0.012, 0.087 + 0.004 * build, 0.104, 0.11)
      portrait(frame, batch, p, skin, hair[(seed >>> 15) & 7], scale,
        Math.max(warning, 0.72 * sprint, air), shield,
        1.8 * (aim - headTurn) + 0.15 * leadTurn + 0.43 * look + 0.46 * checkBack,
        overhead + 0.38 * peer - 0.44 * stepUp)
    } else part(batch, p, Shape.Ellipsoid, skin,
      headX, headY, headF, 0.086 + 0.005 * build, 0.13, 0.112, face)
    // Wrap the occiput down behind the ears instead of stacking a dome
    // on the forehead and a cylinder on the nape. Keep that same silhouette
    // through the street and mid-distance cuts.
    const style = (seed >>> 27) & 3
    const long = !crew && !hood && (style === 2 || style === 3)
    const tied = long && style === 3
    const bob = long && !tied
    const crownRise = hood ? 0.041 : crew ? 0.037 : long ? 0.013 : 0.015
    const setBack = hood ? 0.024 : crew ? 0.01 : 0.017
    const topX = headX + crownRise * up.x,
      topY = headY + crownRise * up.y,
      topF = headF + crownRise * up.z
    part(
      batch,
      p,
      Shape.Ellipsoid,
      crown,
      topX - setBack * gaze.x,
      topY - setBack * gaze.y,
      topF - setBack * gaze.z,
      hood ? 0.138 : crew ? 0.132 : bob ? 0.096 : 0.087 + 0.004 * build,
      hood ? 0.13 : crew ? 0.09 : long ? 0.12 : 0.112,
      hood ? 0.173 : crew ? 0.15 : long ? 0.112 : 0.109,
      face,
      crew ? Material.Paint : Material.Rubber,
    )
    if (street && hood) {
      for (let side = -1; side <= 1; side += 2)
        feature(batch, p, crown, side * 0.054, -0.01, -0.004, 0.029, 0.14, 0.075)
    } else if (street && !crew) {
      // Slant the temples back from an off-centre part. Retract the locks
      // into the common scalp volume before the street cut.
      const relief = smoothstep(16 * 16, 12 * 12, d2)
      for (let side = -1; side <= 1; side += 2) {
        const parting = side * handed
        turn.x = bob ? 0.18 : -0.325
        turn.y = side * (bob ? -0.145 : -0.125)
        turn.z = side * (bob ? 0.045 + 0.04 * parting : 0.23)
        turn.w = bob ? 0.97 : 0.909
        quatMul(face, turn, panel)
        if (bob) feature(batch, p, crown, side * 0.037 * relief,
          lerp(crownRise, -0.01, relief), lerp(-setBack, -0.013, relief),
          0.025, 0.075 + 0.046 * relief, 0.075, panel)
        else feature(batch, p, crown, side * 0.035 * relief,
          lerp(crownRise, 0.022 + 0.004 * parting, relief),
          lerp(-setBack, 0.008 - 0.003 * parting, relief), 0.014, 0.047, 0.038, panel)
      }
      if (!tied) {
        const lock = fringes[style]
        turn.x = lock.q.x
        turn.y = lock.q.y * handed
        turn.z = lock.q.z * handed
        turn.w = lock.q.w
        quatMul(face, turn, panel)
        feature(batch, p, crown, lock.x * handed * relief, lerp(crownRise, lock.y, relief),
          lerp(-setBack, lock.f, relief), lock.w, lock.h, lock.d, panel)
      }
    }
    if (close && crew) {
      part(
        batch,
        p,
        Shape.Cylinder,
        crown,
        topX - 0.014 * up.x,
        topY - 0.014 * up.y,
        topF - 0.014 * up.z,
        0.144,
        0.012,
        0.173,
        face,
        Material.Paint,
      )
    } else if (close && (long || hood)) {
      // The hood closes onto the jacket. Hair hangs from the turned
      // crown instead; its free end follows the last push or crosswind.
      const drop = hood ? 0.118 : tied ? 0.157 : 0.119
      const stream = long ? (0.071 * sprint + 0.036 * push - 0.033 * brake) * gait : 0
      const drift = long ? 0.057 * (cross - lean) + 0.024 * drive : 0
      point(p, joint, topX - 0.051 * gaze.x, topY - 0.051 * gaze.y, topF - 0.051 * gaze.z)
      point(p, tip,
        headX - 0.056 * gaze.x - drop * back.x + drift,
        headY - 0.056 * gaze.y - drop * back.y + 0.42 * stream + (long ? 0.027 * rebound : 0),
        headF - 0.056 * gaze.z - drop * back.z - stream + (long ? 0.066 * tail : 0))
      batch.beamBetween(tip, joint, h * (hood ? 0.128 : tied ? 0.054 : 0.096),
        crown, Material.Rubber, cut && hood ? Shape.Mesh : Shape.Ellipsoid)
    }
  } else {
    part(batch, p, Shape.Box, headColor, headX, headY, headF, 0.123, 0.148, 0.135, face)
  }

  const invHeight2 = 1 / (h * h)
  const touch = 0.17 - 0.087 * sprint
  const release = 0.27 + 0.27 * spring + 0.11 * push
  const limb = articulated ? Shape.Cylinder : Shape.Box
  // As the stride shortens, the loaded side folds first to check the
  // fall. Use foot pressure, not supportSide which changes at the arrest.
  const catchArm = run || (arriving && p.previous === 'run')
    ? fit * brake * (1 - stride) * support : 0
  // A gust and a running turn pull the loose hem downwind. Both leaves
  // share the same cross-draft, but lag their own leg fore and aft.
  let billow = 0,
    trailWind = 0
  if (detail && coat && !down) {
    const wind = frame.sky.wind
    billow = (0.043 * (wind.x * right.x + wind.z * right.z)) / h - 0.38 * lean - 0.24 * sidestep
    trailWind = (0.035 * (wind.z * right.x - wind.x * right.z)) / h
    if (buffet) {
      const pulse = 0.86 + 0.14 * Math.sin(16 * frame.time + (seed & 63))
      billow += 1.23 * cross * pulse
      trailWind -= 1.08 * tail * pulse
    }
  }
  if (sport && detail) point(p, anchor, shoulderX, shoulderY, shoulderF)
  for (let side = -1; side <= 1; side += 2) {
    const x = side * 0.054
    const lead = side * sideBias
    // Horizontal gathering is part of the fixed step. Only the clearance
    // arc between contact events is reconstructed by the lens.
    const place = hide && catchTime < 1
      ? lead > 0 ? smoothstep(LOAD_OFF, 1, catchTime) : smoothstep(0, CHECK_DOWN, catchTime)
      : 0
    const hip = sway + x
    const rootY = hipY + side * pelvicRise
    const rootF = hipF + side * drive * (0.012 + 0.007 * sprint)
    let footF = 0,
      footY = 0.043,
      footX = x,
      roll = 0,
      pivot = 0,
      ankleYaw = 0,
      slope = climb * along
    const foot = side > 0 ? p.rightFoot : p.leftFoot
    let braceX = 0, braceY = 0, braceF = 0
    if ((gait || (foot && (moving || hide || released))) && planted) {
      // Invert the actual bearing about a fixed heel, even while braking,
      // turning or changing lanes. Recover towards the next measured lead.
      const u = side > 0 ? step : opposite
      // With a zero span the checking shoe is already being gathered
      // by the fixed step. Don't project it from a now stationary root.
      const t = !spanLength || (hide && (!arriving || lead > 0))
        ? 0 : Math.max(0, (u - stance) / (1 - stance))
      const arc = t * t * (3 - 2 * t)
      const recovery = hide ? 0 : arc
      // Only the returning shoe can bring its swing through an arrest.
      // The supporting sole is already flat and fixed to the pavement.
      const swingWeight = hide ? (t ? 1 - place : 0) : moving && t ? Math.max(gait, 0.61 * halt) : gait
      const ease = 4 * t * (1 - t)
      const lift = ease * swingWeight
      let rise = 0
      let contact = 0
      if (foot && (moving || hide || released)) {
        const dx = (foot.x - p.position.x) * invHeight2
        const dz = (foot.z - p.position.z) * invHeight2
        const lead = recovery ? (stance * 0.5 * (1 + Math.min(0, thrust) * 0.63) + 1 - u) * duration : 0
        const ahead = speed * lead / h
        const hold = planted
        if (articulated && Math.abs(foot.y - p.position.y) <= 0.3) {
          contact = hold * (1 - recovery)
          rise = (foot.y - p.position.y) / h
          slope = lerp(slope, foot.grade, contact)
        }
        footF = hold * lerp(dx * right.z - dz * right.x, ahead * along, recovery)
        footX += hold * lerp(dx * right.x + dz * right.z - x, ahead * lateral, recovery)
        if (recovery && path && p.s !== undefined) {
          // The same aisle ends that bound the fixed-step strike also
          // bound the swing. Never kick through a wall while turning.
          const forward = (path.dx * right.z - path.dz * right.x) / h
          const across = (path.dx * right.x + path.dz * right.z) / h
          // A sidestep can stop dead at the edge of the ribbon. Stop
          // projecting the hip there, not an entire half-step beyond it.
          const spill = sideExcess(path, p.position.x + lead * vx, p.position.z + lead * vz) *
            recovery * hold / h
          footX -= spill * forward
          footF += spill * across
          const at = p.s + h * (footF * forward + footX * across)
          const excess = (at < 0 ? at : Math.max(0, at - path.length)) / h
          footF -= excess * forward
          footX -= excess * across
        }
        // During a sudden turn, shove or release the root can outrun the
        // old contact before swing. Peel the ankle free at full extension.
        const reach2 = (footX - hip) ** 2 + (footF - rootF) ** 2
        if (!hide && reach2 > 0.31 ** 2) {
          const scale = 0.31 / Math.sqrt(reach2)
          footX = hip + (footX - hip) * scale
          footF = rootF + (footF - rootF) * scale
        }
        if (articulated && foot.yaw !== yaw) {
          const twist = Math.max(-1.2, Math.min(1.2, angleDelta(yaw, foot.yaw)))
          ankleYaw = twist * (1 - recovery) * hold
        }
      } else {
        const travel = (stance * 0.5 - u + recovery) * spanLength * swingWeight
        footF = travel * along
        footX += travel * lateral
      }
      if (lift) {
        // Fold the heel behind the thigh, then unfold the shin before it
        // passes the hip. Keep some flex until the heel reaches its mark.
        const fold = lift * (1 - t) * (0.27 + 0.73 * sprint)
        const extend = lift * t * t * t
        const trail = 0.09 * fold * (1 - 0.56 * t) + extend * (0.022 + 0.071 * sprint)
        footF -= trail * heading
        const sweep = (0.023 - 0.032 * t) * heading * heading
        footX += lift * (side * (sweep + 0.037 * pivoting) + lean * 0.042) - trail * sidestep
        // An arrest already packed the ordinary walking arc into the shoe.
        footY += lift * ((hide ? 0 : clearance(t, ease)) +
          (0.116 * stepUp + (p.wading ? 0.052 : 0)) * (1.46 - t) +
          0.039 * gatherStep - 0.154 * place + sprint * ease * (0.143 - 0.147 * t)) +
          0.027 * fold + extend * 0.034 * sprint
      }
      // Clear a raised lip early. Going down, carry the free ankle at the
      // old tread until the shin has swung through, then lower the heel.
      if (recovery && rise) contact = planted * (rise < 0
        ? 1 - smoothstep(0, 0.48, t) : 1 - smoothstep(0.48, 1, t))
      footY += lerp(climb * (footF * along + footX * lateral), rise, contact)
      if (articulated) {
        // Rock over the rear then front edge of the sole, not its centre.
        // Use the measured rise per metre of travel as the local tread;
        // neither a floor number nor a change of paving is a stair height.
        const rock = t
          ? lerp(-release, touch, arc) * swingWeight +
            lift * (t - 0.68) * (0.68 + 0.69 * sprint)
          : swingWeight *
            (touch * (1 - smoothstep(0, stance * 0.31, u)) - release * smoothstep(stance * 0.63, stance, u))
        pivot = t ? 0.1025 - 0.137 * smoothstep(0.48, 0.89, t) : rock > 0 ? -0.0345 : 0.1025
        roll = (slope ? Math.atan(slope) : 0) + rock
      }
    }
    footX += side * rest * (lead > 0 ? 0.055 : 0.113)
    footY += 0.154 * place * (1 - place)
    footF -= rest * direction * (lead > 0 ? 0.454 : 0.382)
    roll -= rest * direction * 1.21
    if (air) {
      // Trail the pelvis along the flight axis. One knee bends as the other
      // leg extends; the shins never both pull up into a sitting pose.
      const trail = lead > 0 ? plate : 0
      const scissor = lead * (0.36 + 0.19 * stagger)
      const angle = (-tilt + scissor - 0.1) * (1 - trail)
      const extension = lead > 0 ? 0.468 + 0.018 * stagger : 0.387 - 0.046 * stagger
      footF += air * (hipF + extension * Math.sin(angle))
      const free = hipY - 0.043 - extension * Math.cos(angle)
      footY += air * lerp(free, p.tread ?? 0, trail)
      footX += air * (side * (0.068 + 0.036 * stagger) - 0.078 * lean + 0.13 * trail * slip)
      roll += air * (angle - 0.45) * (1 - trail)
    }
    let heel = 0,
      toe = 1,
      shoeX = 0,
      shoeF = 1
    if (articulated) {
      hinge(roll, shoe)
      heel = 2 * shoe.x * shoe.w
      toe = 1 - 2 * shoe.x * shoe.x
      if (ankleYaw) {
        yawQuat(ankleYaw, turn)
        shoeX = -2 * turn.y * turn.w
        shoeF = 1 - 2 * turn.y * turn.y
        quatMul(turn, shoe, shoe)
      }
      if (pivot) {
        const tread = slope ? 1 / Math.sqrt(1 + slope * slope) : 1
        const advance = planted * (pivot * (tread - toe) - 0.043 * heel)
        footX += shoeX * advance
        footF += shoeF * advance
        footY += planted * (pivot * (tread * slope - heel) + 0.043 * (toe - 1))
      }
      faceWorld(shoe)
    }
    point(p, joint, hip, rootY, rootF)
    point(p, tip, footX, articulated ? footY : footY - 0.034, footF)
    if (articulated) {
      // Two equal links, with the knee forward. Reserve the transverse
      // component before solving in the sagittal plane.
      const dy = rootY - footY,
        df = footF - rootF,
        dx = (footX - hip) * 0.5
      const k = Math.sqrt(
        Math.max(0, (0.247 ** 2 - dx * dx) / Math.max(0.0001, dy * dy + df * df) - 0.25),
      )
      const kneeY = Math.max(0.046 - air * 0.4, (rootY + footY) * 0.5 + df * k)
      const kneeF = (rootF + footF) * 0.5 + dy * k
      const kneeX = hip + dx + side * (0.006 - 0.012 * gait * heading * heading +
        0.051 * tuck * planted + 0.031 * air) +
        k * dy * (0.19 * sidestep * gait + 0.023 * leadTurn - 0.16 * evade)
      point(p, bend, kneeX, kneeY, kneeF)
      if (check && lead > 0) {
        braceX = kneeX - side * 0.014
        braceY = kneeY + 0.046
        braceF = kneeF + 0.024
      }
      const lower = summer ? skin : pants
      const bunch = detail ? Math.min(1, k * 1.3) : 0
      const shorts = (sport ? 0.69 : 0.837) - 0.062 * bunch
      // Bury the top of each leg in the seat. The rounded cap should
      // still cover the hip when the thigh is horizontal in a sprint.
      if (close && cut) fitted(batch, joint, bend, h * (0.101 + 0.016 * build), pants,
        tucked ? -0.105 : -0.049 + 0.5 * skirt, summer && detail ? shorts - 0.046 : 1.033)
      else batch.beamBetween(joint, bend, h * 0.099, pants, Material.Rubber, limb)
      if (close && cut && !summer) fitted(batch, bend, tip, h * (0.072 + 0.011 * build), pants)
      else if (summer && detail) {
        bare(batch, h * (0.063 + 0.008 * build), skin)
        hingeCover(batch, h * (0.061 + 0.006 * build), skin, false)
      } else {
        batch.beamBetween(bend, tip, h * (summer ? 0.052 : 0.069), lower, Material.Rubber, limb)
        if (close) part(batch, p, Shape.Ellipsoid, lower, kneeX, kneeY, kneeF, 0.073, 0.084, 0.081)
      }
      if (detail) {
        if (!summer && !cut) {
          const dx = tip.x - bend.x, dy = tip.y - bend.y, dz = tip.z - bend.z
          set(edge, bend.x + 0.79 * dx, bend.y + 0.79 * dy, bend.z + 0.79 * dz)
          batch.beamBetween(bend, edge, h * 0.084, lower, Material.Rubber, Shape.Ellipsoid)
        }
        if (summer) {
          if (cut) {
            // The skin begins inside the hem. Extending trouser fabric
            // through the bent joint leaves shards of blue on the kneecap.
            const t = shorts - 0.17
            set(seam, lerp(joint.x, bend.x, t), lerp(joint.y, bend.y, t), lerp(joint.z, bend.z, t))
            set(edge, lerp(joint.x, bend.x, 1.106), lerp(joint.y, bend.y, 1.106), lerp(joint.z, bend.z, 1.106))
            batch.beamBetween(seam, edge, h * (0.074 + 0.009 * build), skin,
              Material.Rubber, Shape.Ellipsoid)
          }
          cuff(batch, joint, bend, cut ? shorts : 0.95 - 0.07 * bunch,
            h * (0.081 + 0.011 * build), pants, bunch)
          cuff(batch, bend, tip, 1, h * 0.051, 0xc3c1b2, 0)
        } else cuff(batch, bend, tip, 0.976 - 0.13 * bunch, h * (0.06 + 0.008 * build),
          pants + 0x171615, bunch)
      }
      // The counter stays up around the ankle; the toe box is much
      // shallower. Everything turns about the same measured sole pivot.
      mounted(batch, tip, shoe, h, close ? Shape.Ellipsoid : Shape.Box, boot,
        0, street ? -0.018 : -0.009, 0.034, 0.071, street ? 0.043 : 0.066, 0.149)
      if (detail)
        mounted(batch, tip, shoe, h, Shape.Box, crew ? 0x514b42 : 0xa59f8d,
          0, -0.036, 0.034, 0.065, 0.014, 0.137)
      if (street) {
        mounted(batch, tip, shoe, h, Shape.Ellipsoid, boot,
          0, 0, 0.003, 0.068, crew ? 0.088 : 0.072, 0.079)
        if (fine) {
          hinge(-0.56, turn)
          quatMul(shoe, turn, panel)
          mounted(batch, tip, shoe, h, Shape.Ellipsoid, boot - ((boot >>> 2) & 0x3f3f3f),
            0, 0.01, 0.04, 0.042, 0.015, 0.061, panel)
        }
      }
    } else {
      batch.beamBetween(joint, tip, h * 0.101, pants, Material.Rubber, limb)
      if (far) continue
    }

    if (detail && coat && !down) {
      // The two vented panels hang from the waist, lagging the hips on
      // alternate strides. In free fall they stream back over the thighs.
      const lag = side * (shift * 0.19 - armSwing * 0.22 + 0.24 * cutAcross)
      const drag =
        0.13 +
        lag +
        0.34 * sprint * gait +
        air * (0.39 + 0.28 * lead * stagger) +
        trailWind -
        0.29 * brake
      // Pitch then cant in the coat frame. Derive the centre from the
      // rotated vertical, keeping the sewn edge pinned to the waist.
      hinge(-drag, turn)
      const cant = 0.5 * billow + side * (0.047 + 0.093 * brake + 0.055 * sprint * gait)
      const sin = Math.sin(cant),
        cos = Math.cos(cant)
      turn.y = -turn.x * sin
      turn.z = turn.w * sin
      turn.x *= cos
      turn.w *= cos
      quatMul(spine, turn, panel)
      const hemX = x - 0.202 * (turn.x * turn.y - turn.z * turn.w)
      const hang = 0.071 - 0.101 * (1 - 2 * (turn.x * turn.x + turn.z * turn.z))
      const tail = -0.054 + 0.202 * (turn.x * turn.w + turn.y * turn.z)
      part(
        batch,
        p,
        cut ? Shape.Mesh : Shape.Box,
        shirt,
        sway + hemX * across.x + hang * back.x + tail * front.x,
        hipY + hemX * across.y + hang * back.y + tail * front.y,
        hipF + hemX * across.z + hang * back.z + tail * front.z,
        0.107,
        0.202,
        0.041,
        panel,
      )
    }

    const carry = side === handed && (pack || satchel)
    const arm = -side * armSwing * (carry ? 0.68 : 1)
    const guide = Math.max(0, side * stair) * (0.8 + 0.19 * load)
    const signal = Math.max(0, side * beckon)
    const recoil = Math.max(0, side * startle)
    const shade = Math.max(0, side * visor)
    const counter = brake * (0.74 - 0.26 * side * drive)
    const drawIn = Math.max(0, side * evade)
    const collar = Math.max(0, -side * rainSide) * (1 - sprint)
    const span = side * (breadth * 0.5 + 0.006)
    const shrug =
      planted *
      (0.023 * brace + 0.012 * arm * sprint + 0.018 * arrest * lead +
        warning * (0.021 + 0.009 * lead) +
        0.021 * recoil + 0.034 * drawIn +
        0.019 * shade + 0.026 * collar +
        0.012 * counter)
    // Let the loaded shoulder settle while the free one reaches ahead.
    // Draw in at a close pass, before the wrist crosses the chest.
    const loadSide = carry ? (1 - tuck) * planted * (1 - warning) : 0
    const reachIn = 0.016 * Math.max(0, -side * squeeze)
    const protract = (0.015 + 0.009 * sprint) * arm + reachIn + 0.008 * loadSide
    const lift = shrug - 0.009 * loadSide + 0.007 * side * support * (1 - brace)
    let sx = shoulderX + (span - side * reachIn) * across.x + protract * front.x
    let sy = shoulderY + span * across.y + lift
    let sf = shoulderF + span * across.z + hunch * 0.52 + protract * front.z
    if (detail) {
      // The collarbone retracts as the arm goes up. Take the shrug in the
      // rib frame so the socket stays under the yoke even in a deep fold.
      const rise = Math.max(0, lift - 0.007)
      const x = span - side * (reachIn + 0.004 + 0.4 * rise)
      const y = lift - 0.54 * rise
      const z = protract + 0.31 * hunch - 0.28 * rise
      sx = lerp(sx, shoulderX + x * across.x + y * back.x + z * front.x, fit)
      sy = lerp(sy, shoulderY + x * across.y + y * back.y + z * front.y, fit)
      sf = lerp(sf, shoulderF + x * across.z + y * back.z + z * front.z, fit)
    }
    point(p, joint, sx, sy, sf)
    let ex = sx + side * (0.017 + 0.049 * counter + 0.014 * Math.abs(arm))
    if (moving && !articulated && !tuck && !shade && !shield) {
      // At chase distance the elbow projects to a fraction of a pixel.
      const y = sy - 0.352 + 0.107 * sprint + arm * arm * (0.035 + 0.055 * sprint)
      point(
        p,
        tip,
        ex + lean * 0.064 + side * (0.15 * guide + 0.068 * counter + 0.075 * recoil + 0.23 * signal),
        y +
          brace * 0.094 +
          warning * (0.103 + lead * 0.065) +
          0.14 * (guide + recoil) +
          0.11 * counter +
          0.21 * signal,
        sf +
          arm * (0.15 + 0.085 * sprint) * (1 - guide) +
          0.018 +
          warning * 0.085 +
          0.21 * guide -
          0.22 * signal +
          0.094 * counter,
      )
      batch.beamBetween(joint, tip, h * 0.078, shirt, Material.Rubber, limb)
      continue
    }
    let ey = sy,
      ef = sf,
      wx = ex,
      wy = sy,
      wf = sf,
      guard = 0,
      cover = 0
    if (planted) {
      // Raise the windward sleeve first. In cover the other follows, but
      // one elbow stays lower, braced against the raised knee.
      guard = Math.max(
        side * lean < 0 ? brace : 0,
        warning * (lead > 0 ? 0.75 : 0.21),
        side * reflex > 0 ? shield : shield * shield * (1 - 0.83 * gait * sprint),
        buffet * (0.76 - 0.24 * side * cross),
      )
      // Keep the sleeve up as the initial flinch releases into a duck.
      // Choosing one motion or the other makes the wrist dip in between.
      guard += (1 - guard) * tuck * (lead > 0 ? 2 - tuck : tuck)
      // A full cover has a hand target already. Don't solve a running
      // arm that would immediately be discarded for both sleeves.
      if (guard < 1) {
        const catchUp = carry ? 0 : Math.max(0, side * catchArm)
        const turnIn = side * cutAcross
        const upper =
          -0.148 -
          (0.31 + 0.12 * swingBias) * sprint +
          arm * (0.31 + 0.14 * swingBias + 0.23 * sprint + 0.052 * lead) +
          0.43 * turnIn +
          0.23 * counter + 0.16 * catchUp - 0.18 * push + 0.13 * arm * push -
          0.092 * halt
        const lower =
          upper +
          0.31 + 0.21 * swingBias +
          (1.52 + 0.05 * swingBias + 0.25 * Math.abs(turnIn)) * sprint +
          (0.11 - 0.071 * sprint) * arm +
          side * (0.087 * swing - 0.217 * follow) * (1 - 0.39 * loadSide) +
          0.31 * stepUp +
          0.19 * halt * lead +
          0.52 * counter + 0.61 * catchUp + 0.2 * push + 0.94 * collar +
          0.11 * quick
        // Reserve the transverse excursion before swinging the two rigid
        // links. Crossing the sternum must not lengthen the forearm.
        const outside = Math.max(0, -turnIn)
        ex += side * (0.035 * outside + 0.016 * sprint)
        const reach = Math.sqrt(0.181 ** 2 - (ex - sx) ** 2)
        ey -= reach * Math.cos(upper)
        ef += reach * Math.sin(upper)
        const sweep = 0.052 * counter - 0.047 * catchUp - 0.014 -
          (0.049 + 0.035 * arm) * sprint - 0.038 * turnIn
        const lowerReach = Math.sqrt(0.168 ** 2 - sweep * sweep)
        wy = ey - lowerReach * Math.cos(lower)
        wf = ef + lowerReach * Math.sin(lower)
        wx = ex + side * sweep
      }
      if (guard) {
        cover = guard
        ex += side * (0.026 * guard + 0.066 * recoil + 0.029 * overhead * guard)
        ey = lerp(ey, sy - 0.046 + lead * 0.033, guard)
        ef = lerp(ef, sf + 0.157, guard)
        const arc = guard * (1 - guard)
        // The exposed arm rises first, the other closes over the crown.
        // Keep the elbows out and the two wrists offset above the brow
        // even when the runner turns or folds into an existing crouch.
        ex += side * (0.062 * shield + 0.047 * buffet)
        ey += (0.078 * shield + 0.059 * overhead) * guard + buffet * (0.041 - side * cross * 0.037)
        // The sleeve nearest the front cups the ear. Leave the other
        // forearm across the brow rather than meeting both hands overhead.
        const ear = Math.max(0, side * reflex) * (0.62 + 0.38 * build)
        const temple = 0.061 - 0.032 * shield + 0.046 * ear +
          fit * ((crew || hood ? 0.023 : 0.014) - 0.008 * shield)
        wx = lerp(wx, headX + side * temple, guard) + side * 0.18 * arc
        wy = lerp(wy, headY + 0.019 + lead * 0.024 + 0.087 * shield + 0.048 * buffet - 0.106 * ear, guard)
        // Pass in front of the shoulder on the way to the brow. Without
        // the arc, a backward arm can cross its socket during a turn.
        wf = lerp(wf, headF + 0.029 - 0.026 * lead + 0.038 * shield - 0.055 * ear, guard) +
          (0.41 + 0.28 * guard) * arc
      }
      if (carry && !shade && !signal && !guide) {
        // Catch the strap against the collarbone on the push-off; with a
        // satchel, pin its swinging body against the hip instead.
        const hold = (1 - guard) * (1 - brake) * (pack
          ? 0.54 + 0.32 * sprint + 0.1 * arm : 0.39 + 0.44 * sprint)
        ex += side * 0.057 * hold
        wx = lerp(wx, pack ? shoulderX + 0.065 * (side * across.x + front.x) : bagX + side * 0.039, hold)
        wy = lerp(wy, pack ? shoulderY - 0.068 : bagY + 0.046, hold)
        wf = lerp(wf, pack ? shoulderF + 0.086 : bagF + 0.074, hold)
        guard = Math.max(guard, hold)
      }
      if ((side * squeeze < 0 || drawIn) && !shade) {
        const fold = Math.max(-side * squeeze, drawIn) * (1 - guard)
        ex -= side * 0.042 * fold
        ef += 0.071 * fold
        wx = lerp(wx, chestX - side * 0.046, fold)
        wy = lerp(wy, chestY + 0.038, fold)
        wf = lerp(wf, chestF + 0.133, fold)
        guard = Math.max(guard, fold)
      }
      if (shade) {
        // Sweep one hand up outside the cheek. Aim at the brow in the
        // turned head frame, with a high, flared elbow as the bend pole.
        const arc = shade * (1 - shade)
        ex += side * 0.104 * shade
        ey = lerp(ey, sy + 0.028, shade)
        ef = lerp(ef, sf + 0.137, shade)
        wx = lerp(wx, headX + 0.038 * up.x + 0.088 * gaze.x, shade) + side * 0.27 * arc
        wy = lerp(wy, headY + 0.038 * up.y + 0.088 * gaze.y, shade)
        wf = lerp(wf, headF + 0.038 * up.z + 0.088 * gaze.z, shade) + 0.43 * arc
        guard = Math.max(guard, shade)
      }
      ex += (1 - guard) * (lean * 0.078 + side * stepUp * 0.062)
      wx += (1 - guard) * (lean * 0.125 + side * stepUp * 0.124)
      // The inside hand opens towards the landing, not the windward
      // sleeve. In shelter, lower one palm to the knee before peering out.
      const open = guide * (1 - guard)
      if (open) {
        ex += side * 0.078 * open
        wx = lerp(wx, sx + side * 0.142, open)
        wy = lerp(wy, sy - 0.061, open)
        wf = lerp(wf, sf + 0.285, open)
        guard = Math.max(guard, open)
      }
      if (signal) {
        // An open palm cuts across the following file at shoulder height.
        // A runner instead scoops low and forward with the next stride.
        const call = signal * (1 - guard)
        ex += side * 0.12 * call
        ey += 0.12 * call
        ef -= 0.16 * call
        if (stopPalm) {
          const sweep = Math.max(0, side * Math.sin(bearing))
          wx = lerp(wx, sx + side * (0.126 + 0.15 * sweep), call)
          wy = lerp(wy, sy + 0.132, call)
          wf = lerp(wf, sf + 0.22 * Math.cos(bearing), call)
        } else {
          wx = lerp(wx, sx + side * (0.21 + 0.051 * arm), call)
          wy = lerp(wy, sy - 0.029 + 0.09 * arm, call)
          wf = lerp(wf, sf - 0.235 + 0.105 * arm, call)
        }
        guard = Math.max(guard, call)
      }
      // On the downstroke the knuckles pass outside the loaded hip, not
      // through the shorts. Leave all targeted hand contacts in control.
      if (detail && !carry && !check && guard < 1 && wy < hipY + 0.1) {
        const pass = smoothstep(0.1, 0, wy - hipY) * smoothstep(0.16, 0.063, Math.abs(wf - hipF))
        const room = 0.128 + 0.014 * build + 0.012 * +coat
        const lift = (1 - guard) * pass * Math.max(0, room - side * (wx - sway))
        wx += side * lift
        ex += side * lift * 0.44
      }
      if (check && lead > 0 && articulated) {
        wx = lerp(wx, braceX, check)
        wy = lerp(wy, braceY, check)
        wf = lerp(wf, braceF, check)
        guard = Math.max(guard, check)
      }
    }
    if (rest) {
      ex = sx + side * 0.128
      ey = 0.048 + settle * 0.042
      ef = sf - direction * 0.122
      wx = sx + side * 0.211
      wy = 0.043 + settle * 0.019
      wf = sf - direction * (lead > 0 ? 0.267 : -0.015)
    }
    if (air) {
      // A lost tread leaves one reaching hand; a sideways blow sends the
      // nearer elbow away first. The wrist follows the elbow, not the hip.
      const catchSide = lerp(
        lead * (1 - Math.abs(lean) * shove) - side * lean * shove,
        -side * slip,
        Math.abs(slip),
      )
      const elbow = air + 0.68 * catchSide * air * (1 - air)
      const wrist = elbow * (0.56 + 0.44 * elbow)
      const flail = lead * (0.72 + 0.45 * stagger) - 0.58 * plate - side * 0.31 * slip
      const upper = -tilt + 1.39 + flail + 0.2 * descent - 0.31 * catchSide * descent
      const lower = upper + 0.81 - 0.35 * flail + 0.38 * (1 - shove) * descent
      const out = side * (0.088 + 0.03 * flail)
      const y = sy - 0.153 * Math.cos(upper)
      const f = sf + 0.153 * Math.sin(upper)
      ex = lerp(ex, sx + out, elbow)
      ey = lerp(ey, y, elbow)
      ef = lerp(ef, f, elbow)
      wx = lerp(wx, sx + out + side * 0.058, wrist)
      wy = lerp(wy, y - 0.156 * Math.cos(lower), wrist)
      wf = lerp(wf, f + 0.156 * Math.sin(lower), wrist)
    }
    const folding = articulated ? Math.max(smoothstep(0.025, 0.32, guard), 4 * air * (1 - air)) : 0
    if (folding) {
      // An interpolated elbow would collapse through the chest as the hand
      // comes up. Use it only to pick the bend plane of two rigid links.
      const dx = wx - sx,
        dy = wy - sy,
        df = wf - sf
      const reach2 = Math.max(0.0001, dx * dx + dy * dy + df * df)
      const reach = Math.min(1, 0.347 / Math.sqrt(reach2))
      // A shielding wrist sweeps right through the old elbow target.
      // Transport its bend plane round the shoulder instead of letting
      // that collinearity flip the elbow from one side to the other.
      const curl = planted * smoothstep(0, 0.32, cover) * (1 - shade)
      const poleX = lerp(ex - sx, side * (0.14 + 0.087 * shield + 0.067 * recoil), curl)
      const prop = lead > 0 ? check : 0
      const poleY = lerp(ey - sy, -df - 0.045, curl)
      const poleF = lerp(ef - sf, lerp(dy, -0.19, prop), curl)
      const projection = (poleX * dx + poleY * dy + poleF * df) / reach2
      const px = poleX - projection * dx,
        py = poleY - projection * dy,
        pf = poleF - projection * df
      const bendScale = Math.sqrt(
        (0.175 ** 2 - 0.25 * reach * reach * reach2) /
          Math.max(0.00001, px * px + py * py + pf * pf),
      )
      wx = lerp(wx, sx + reach * dx, folding)
      wy = lerp(wy, sy + reach * dy, folding)
      wf = lerp(wf, sf + reach * df, folding)
      ex = lerp(ex, (sx + wx) * 0.5 + bendScale * px, folding)
      ey = lerp(ey, (sy + wy) * 0.5 + bendScale * py, folding)
      ef = lerp(ef, (sf + wf) * 0.5 + bendScale * pf, folding)
    }
    // At a few pixels high a straight shoulder-to-brow beam disappears
    // inside the head. Preserve the outside contour of the bent sleeve.
    if (!articulated && guard) {
      const fold = guard * 0.8
      point(p, tip, lerp(wx, ex, fold), lerp(wy, ey, fold), lerp(wf, ef, fold))
    } else point(p, tip, wx, wy, wf)
    if (articulated) {
      point(p, bend, ex, ey, ef)
      const upper = sport ? skin : shirt
      if (sport && detail) {
        // One continuous upper arm. Spend the second volume on the slope
        // from the nape to the moving acromion instead of doubling the shaft.
        const x = bend.x - joint.x, y = bend.y - joint.y, z = bend.z - joint.z
        set(seam, joint.x - 0.156 * x, joint.y - 0.156 * y, joint.z - 0.156 * z)
        set(edge, bend.x + 0.103 * x, bend.y + 0.103 * y, bend.z + 0.103 * z)
        batch.beamBetween(seam, edge, h * (0.052 + 0.011 * build), skin,
          Material.Rubber, Shape.Ellipsoid)
        offset(seam, anchor, spine, h, side * 0.012, 0.044, -0.008)
        offset(edge, joint, spine, h, side * 0.023, -0.006, -0.002)
        batch.beamBetween(seam, edge, h * (0.043 + 0.006 * build), skin,
          Material.Rubber, Shape.Ellipsoid)
      } else if (close && cut) fitted(batch, joint, bend,
        h * ((sport ? 0.06 : coat || loose ? 0.078 : 0.066) + 0.012 * build), upper,
        -0.192, !sleeves && detail ? 0.834 : 1.033)
      else batch.beamBetween(joint, bend, h * (coat ? 0.082 : 0.074), upper, Material.Rubber, limb)
      if (close && cut && sleeves) fitted(batch, bend, tip, h * (0.059 + 0.011 * build), shirt)
      else if (detail && !sleeves) bare(batch, h * (0.047 + 0.009 * build), skin)
      else batch.beamBetween(
        bend,
        tip,
        h * (sleeves ? 0.064 : 0.056),
        sleeves ? shirt : skin,
        Material.Rubber,
        limb,
      )
      if (detail && !sport) {
        const reach2 = (wx - sx) ** 2 + (wy - sy) ** 2 + (wf - sf) ** 2
        const fold = 1 - smoothstep(0.014, 0.123, reach2)
        const pull = side * (0.049 * armSwing + 0.046 * stagger)
        if (sleeves) cuff(batch, bend, tip, 0.943 + pull - 0.12 * fold, h * 0.053,
          crew ? 0xe2dfce : hem, fold)
        else cuff(batch, joint, bend, 0.888 + pull * 0.5,
          h * ((loose ? 0.065 : 0.055) + 0.01 * build), hem, fold)
      }
      if (close) {
        if (detail && (!cut || !sleeves)) {
          const width = coat ? 0.084 : 0.076
          if (sport) {
            // Roll the deltoid down the upper arm and medially into the
            // shoulder. Its long axis follows the elbow during a sprint.
            offset(seam, joint, spine, h, -side * 0.018, 0.036, -0.004)
            set(edge, lerp(joint.x, bend.x, 0.55), lerp(joint.y, bend.y, 0.55),
              lerp(joint.z, bend.z, 0.55))
            batch.beamBetween(seam, edge, h * (0.064 + 0.009 * build), skin,
              Material.Rubber, Shape.Ellipsoid)
          } else if (!cut) part(batch, p, Shape.Ellipsoid, upper, sx, sy, sf, width, width, width)
          if (sleeves) part(batch, p, Shape.Ellipsoid, upper, ex, ey, ef, width, width, width)
          else hingeCover(batch, h * (0.043 + 0.006 * build), skin, true)
        }
        // The hand follows the forearm rather than hanging vertically
        // through a wave. Close the fingers on the run or under a blow.
        const palm = stopPalm ? signal : 0
        const tension = Math.max(gait * sprint, shield, buffet, 0.71 * brace, slip * slip)
        if (street) {
          const grip = Math.max(0.24 + 0.56 * tension, carry ? guard : 0) *
            (1 - Math.max(palm, shade, guide, 0.62 * air))
          const trail = side * (0.11 * follow - 0.06 * swing) * (1 - guard) + 0.11 * rest
          hand(batch, h, skin, side, wx - ex, wy - ey, wf - ef, palm, grip, trail, fine)
        } else {
          const reach = (0.4 - 0.16 * tension) * (1 - 0.87 * palm)
          const dx = tip.x - bend.x, dy = tip.y - bend.y, dz = tip.z - bend.z
          set(seam, tip.x - 0.14 * dx, tip.y - 0.14 * dy, tip.z - 0.14 * dz)
          set(edge, tip.x + reach * dx, tip.y + reach * dy + (0.089 * palm - rest * 0.019) * h,
            tip.z + reach * dz)
          batch.beamBetween(seam, edge, h * (0.051 + 0.01 * palm), skin, Material.Rubber,
            Shape.Ellipsoid, 0, h * (0.041 - 0.013 * palm))
        }
      }
    } else {
      batch.beamBetween(joint, tip, h * 0.078, shirt, Material.Rubber, limb)
    }
  }
}
