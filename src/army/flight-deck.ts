import {
  TAU,
  add,
  axisAngle,
  length,
  madd,
  quat,
  quatMul,
  rotate,
  saturate,
  set,
  smoothstep,
  sub,
  v3,
  yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import { STEP } from '../core/world'
import type { Unit } from './squad'

const X = v3(1, 0, 0),
  Z = v3(0, 0, 1)
const paint = Material.Paint,
  metal = Material.Metal
const ivory = 0xede9dc,
  shell = 0xc6cac5,
  zinc = 0x959e9d,
  steel = 0x59666a
const seal = 0x202a30,
  graphite = 0x384449,
  signal = 0xe63d1e,
  copper = 0x9e513a
const stem = axisAngle(X, Math.PI),
  transom = axisAngle(Z, Math.PI)
const axle = axisAngle(Z, Math.PI / 2),
  shaft = axisAngle(X, Math.PI / 2)

// All geometry is in metres. Only the little fasteners, combs and joint covers
// go in the close pass; even the distant silhouette keeps its working parts.
const hull = new Batch(240),
  fittings = new Batch(320)
const pod = new Batch(64),
  fan = new Batch(16),
  aerial = new Batch(8)
const shutter = new Batch(8),
  door = new Batch(8),
  cap = new Batch(4)

function ship(): void {
  // Long, nearly flat carrier deck projecting past a raked stem and cutaway
  // stern. Turn four wedges on edge to clip the corners in plan view.
  hull.box(0, 3.44, 0, 22, 1.12, 60, signal, paint)
  hull.box(0, 3.98, 0, 21.94, 0.14, 59.92, 0x859195, metal)
  hull.box(0, 2.52, 0, 24, 0.84, 54, shell, paint)
  hull.box(0, 1.61, 1, 24.6, 1.16, 45, seal, metal)
  hull.box(0, -1.66, 2, 23.6, 5.9, 36, zinc, metal)
  hull.box(0, -6.28, 2, 17, 4.04, 36, graphite, metal)
  hull.shape(Shape.Wedge, 0, -3.1, -22.6, 17, 10.4, 13.2, shell, paint, stem)
  hull.shape(Shape.Wedge, 0, -3.1, 24.5, 17, 10.4, 9, steel, metal, transom)
  hull.box(0, -8.41, 1.5, 9.6, 0.36, 34, steel, metal)
  hull.box(0, -8.68, 0, 2.4, 0.46, 26, seal, metal)
  hull.shape(Shape.Ellipsoid, 0, -3.48, -22.6, 4.4, 3.4, 5.1, steel, metal)
  hull.shape(Shape.Ellipsoid, 0, -3.84, -23.34, 3.6, 2.49, 4.4, 0x172d36, paint)

  for (let s = -1; s <= 1; s += 2) {
    const roll = axisAngle(Z, -s * 0.27)
    const edge = axisAngle(Z, (s * Math.PI) / 2)
    hull.box(13 * s, 3.44, 0, 4, 1.12, 50, shell, paint)
    hull.shape(Shape.Wedge, 13 * s, 3.44, -27.5, 1.12, 4, 5, signal, paint, quatMul(edge, stem))
    hull.shape(
      Shape.Wedge,
      13 * s,
      3.44,
      27.5,
      1.12,
      4,
      5,
      shell,
      paint,
      axisAngle(Z, (-s * Math.PI) / 2),
    )
    hull.box(14.67 * s, 3.42, -14.5, 0.74, 0.88, 21, signal, paint)
    hull.box(12.95 * s, 4.01, 0, 3.62, 0.13, 49.78, ivory, paint)
    hull.box(10.52 * s, 4.066, 0, 0.27, 0.04, 59.3, ivory, paint)
    hull.shape(Shape.Wedge, s * 10, -0.63, -21.2, 3, 5.46, 10.4, ivory, paint, stem)
    hull.shape(Shape.Wedge, s * 10, -0.63, 24, 3, 5.46, 8, zinc, metal, transom)
    hull.rotatedBox(12.1 * s, -1.82, 2, 1.5, 6.2, 36, roll, seal, metal)
    hull.rotatedBox(10.03 * s, -6.04, 2, 3.4, 3.28, 35.7, axisAngle(Z, -s * 0.56), steel, metal)
    hull.box(s * 12.9, 1.67, 0.8, 1.51, 0.74, 42, graphite, metal)
    hull.box(s * 13.56, 2.36, 0.8, 1.12, 0.78, 43, shell, paint)
    hull.box(5.72 * s, -8.38, 2, 0.62, 0.24, 35, zinc, metal)
    hull.shape(Shape.Cylinder, s * 11.65, -0.16, -19.4, 2.2, 0.54, 2.2, steel, metal, axle)
    hull.shape(Shape.Cylinder, s * 11.94, -0.16, -19.4, 1.58, 0.1, 1.58, seal, metal, axle)

    // The belt armour slopes out to meet the overhang. Keep the step at each
    // plate boundary so the joints also read in a glancing light.
    for (let i = 0; i < 8; i++) {
      const z = i * 4.5 - 13.75
      hull.rotatedBox(
        12.86 * s,
        -1.65,
        z,
        0.49,
        5.79,
        4.41,
        roll,
        i % 3 === 2 ? shell : ivory,
        paint,
      )
      hull.rotatedBox(12.22 * s, -4.52, z, 0.54, 0.45, 4.26, roll, zinc, metal)
      fittings.rotatedBox(12.65 * s, -3.44, z, 0.11, 0.14, 4.12, roll, steel, metal)
      fittings.rotatedBox(13.54 * s, -0.24, z - 1.37, 0.13, 0.55, 0.22, roll, steel, metal)
      fittings.box(13.78 * s, 1.65, z, 0.31, 0.58, 3.49, seal, metal)
      fittings.box(13.98 * s, 1.65, z + 0.64, 0.16, 0.32, 1.8, zinc, metal)
      fittings.box(8.09 * s, -8.36, z, 0.48, 0.18, 4.13, zinc, metal)
      fittings.box(3.2 * s, -8.62, z, 2.48, 0.12, 4.25, i % 2 ? zinc : 0x788482, metal)
    }
    const slash = quatMul(roll, axisAngle(X, -0.54))
    hull.rotatedBox(13.16 * s, -1.63, -11.4, 0.12, 6.32, 1.5, slash, signal, paint)
    hull.rotatedBox(13.16 * s, -1.63, -13.24, 0.12, 6.32, 0.43, slash, signal, paint)

    // Box spar and visible trunnions. Both fans in a bank pivot around this
    // axle at z=4; leave room for a complete change of thrust direction.
    hull.box(s * 17.55, 0.53, 4, 8.36, 3.4, 13.6, graphite, metal)
    hull.box(s * 17.85, 2.38, 4, 8.55, 1.04, 14.1, ivory, paint)
    hull.shape(Shape.Wedge, s * 17.61, 1.25, -4.18, 8.96, 3.27, 2.61, shell, paint, stem)
    hull.shape(Shape.Wedge, s * 17.61, 1.25, 12.7, 8.96, 3.27, 3.36, zinc, metal, transom)
    hull.box(s * 20.42, 2.91, 4.4, 1.33, 0.13, 18.46, signal, paint)
    hull.box(s * 17.31, 2.94, 4, 3.15, 0.2, 8.25, seal, metal)
    for (let i = 0; i < 10; i++)
      fittings.rotatedBox(
        s * 17.31,
        3.14,
        0.45 + 0.79 * i,
        2.95,
        0.16,
        0.61,
        axisAngle(X, 0.36),
        zinc,
        metal,
      )
    hull.shape(Shape.Cylinder, s * 28.04, 0, 4, 1.92, 23.38, 1.92, graphite, metal, axle)
  }
  // Both bearing covers share this local +X-facing geometry. The spindle
  // stops at the back of the cover and stays on the bank when it blows off.
  cap.shape(Shape.Cylinder, -0.07, 0, 0, 4.77, 1.17, 4.77, ivory, paint, axle)
  cap.shape(Shape.Cylinder, 0.52, 0, 0, 3.69, 0.25, 3.69, seal, metal, axle)
  cap.shape(Shape.Cylinder, 0.63, 0, 0, 2.89, 0.06, 2.89, signal, paint, axle)
  cap.shape(Shape.Cylinder, -0.66, 0, 0, 2.34, 0.1, 2.34, graphite, metal, axle)
}

function topside(): void {
  // Off-centre navigation island, blue-black bridge glazing and radar pedestal.
  hull.box(10.4, 4.78, 4, 5.08, 1.5, 12, shell, paint)
  hull.box(10.4, 5.53, 4.1, 5.52, 0.5, 11.68, ivory, paint)
  hull.box(10.4, 6.19, 3.9, 5.13, 0.92, 10.7, 0x1f3e4c, paint)
  hull.box(10.4, 6.81, 3.9, 5.85, 0.44, 11.55, ivory, paint)
  hull.box(10.4, 7.16, 4.68, 3.62, 0.54, 5.83, zinc, metal)
  hull.shape(Shape.Cylinder, 10.4, 7.78, 4, 1.44, 1.1, 1.44, steel, metal)
  hull.shape(Shape.Ellipsoid, 10.4, 7.48, 0.2, 2.19, 1.91, 2.19, shell, paint)
  aerial.box(0, 0, 0, 6.97, 0.55, 0.8, graphite, metal)
  aerial.box(0, 0.05, -0.43, 6.76, 0.35, 0.16, zinc, metal)
  aerial.shape(Shape.Cylinder, 0, 0.19, 0, 0.73, 1.13, 0.73, ivory, paint)

  for (let s = -1; s <= 1; s += 2) {
    for (let j = 0; j <= 5; j++)
      fittings.box(10.4 + 2.57 * s, 6.19, -1.23 + 2.05 * j, 0.12, 1, 0.15, shell, metal)
    for (let j = 0; j < 15; j++) {
      const z = -28 + j * 4
      fittings.box(6 * s, 4.063, z, 9.7, 0.028, 0.065, steel, metal)
      fittings.box(12.87 * s, 4.088, z * 0.85, 3.4, 0.031, 0.085, zinc, metal)
      fittings.box(14.61 * s, 4.13, z * 0.85, 0.27, 0.15, 0.49, steel, metal)
    }
    // Guard the outboard maintenance walkways alongside the lift wells
    // and landing array. Two short courses leave the spar and island
    // clear; the rails shear with their own gunwale at the deck seams.
    for (const z of [-13, 16]) {
      const x = s * 14.781
      const cant = axisAngle(Z, -s * 0.167)
      for (let j = -2; j <= 2; j++)
        fittings.rotatedBox(
          x,
          4.572,
          z + j * 2.574,
          0.108,
          1.092,
          0.138,
          cant,
          Math.abs(j) === 2 ? signal : steel,
          metal,
        )
      fittings.box(x, 4.581, z, 0.089, 0.075, 10.364, graphite, metal)
      fittings.box(x + s * 0.084, 5.074, z, 0.126, 0.104, 10.385, ivory, paint)
      for (let j = -1; j <= 1; j += 2) {
        const at = z + j * 5.148
        fittings.beamBetween(
          v3(x + s * 0.084, 5.074, at),
          v3(x - s * 0.083, 4.082, at + j * 0.817),
          0.121,
          steel,
        )
      }
    }
    // Twin SIGNAL chevrons and the aft threshold bars bracket the array.
    const arrow = yawQuat(s * 0.5)
    hull.rotatedBox(4.58 * s, 4.11, -24.87, 10.31, 0.081, 1.36, arrow, signal, paint)
    hull.rotatedBox(4.58 * s, 4.11, -27.08, 10.31, 0.081, 0.36, arrow, ivory, paint)
    for (let i = 0; i < 5; i++)
      hull.box(s * (4.86 + i * 1.12), 4.11, 26.4, 0.54, 0.08, 4.48, ivory, paint)
    hull.box(s * 12.96, 4.14, -13, 2.63, 0.14, 8.31, graphite, metal)
    for (let j = 0; j < 7; j++)
      fittings.rotatedBox(
        s * 12.96,
        4.26,
        -16.32 + j * 1.11,
        2.45,
        0.16,
        0.74,
        axisAngle(X, -0.28),
        steel,
        metal,
      )
  }
  // Split stencil 04. The bars sit just proud of the anti-skid coating.
  for (let s = -1; s <= 1; s += 2) {
    hull.box(-1.82 + s * 1.15, 4.12, 26, 0.6, 0.08, 4.94, ivory, paint)
    hull.box(-1.82, 4.12, 26 + s * 2.17, 1.44, 0.08, 0.6, ivory, paint)
  }
  hull.box(2.75, 4.12, 26, 0.6, 0.08, 4.94, ivory, paint)
  hull.box(1.4, 4.12, 26.48, 1.96, 0.08, 0.6, ivory, paint)
  hull.box(0.72, 4.12, 24.79, 0.6, 0.08, 2.61, ivory, paint)

  door.box(0, 0, 0, 4.56, 0.25, 2.19, ivory, paint)
  // The runners stay on the leaves, including when one guide tears up.
  for (let s = -1; s <= 1; s += 2)
    door.box(2.348 * s, -0.064, 0, 0.432, 0.154, 1.832, graphite, metal)
  door.box(0, 0.14, 0, 2.9, 0.08, 1.56, shell, paint)
  door.box(0, 0.2, 0, 3.89, 0.07, 0.36, signal, paint)
  shutter.box(0, 0, -1.71, 1.9, 0.29, 3.48, shell, paint)
  shutter.box(0, 0, -0.92, 3.12, 0.33, 1.8, ivory, paint)
  shutter.box(0, 0.16, -2.71, 1.93, 0.1, 0.44, signal, paint)
  shutter.shape(Shape.Cylinder, 0, 0, 0, 0.6, 3.53, 0.6, steel, metal, axle)
}

// The dead unit leaves targeting on first contact. Its surviving frames
// still belong to this fleet until their last attachment has torn through.
export const buckling = new WeakMap<readonly Unit[], { drawDeck(out: Batch): void }>()

// A severed hydraulic line locks the elevators and iris in their current
// positions. The same assemblies, about their actual centres, become bodies.
const locked = new WeakMap<Unit, number>()
function deployment(u: Unit, time: number): number {
  const age = time - u.entered * STEP
  if (u.mode === 'aim') return saturate(age / 2)
  if (u.mode === 'launch') return 1
  if (u.mode === 'dive') return 1 - saturate(age / 1.28)
  return locked.get(u) ?? 0
}
function lock(u: Unit, time: number): void {
  locked.set(u, deployment(u, time))
}

const p = v3(),
  socket = v3(),
  eye = v3(),
  rod = v3(),
  joint = quat(),
  hinge = quat(),
  identity = quat()
const tubeLip = (charge: number) => 4.26 + 4.74 * smoothstep(0.38, 0.9, charge)
const wellY = (charge: number) => (4.02 + Math.max(4.66, tubeLip(charge))) * 0.5
const irisAngle = (charge: number) => 1.23 * smoothstep(0.15, 0.87, charge)
const padY = (charge: number) =>
  (4.015 + Math.max(5.42, 5.22 + 3.45 * Math.sin(irisAngle(charge)))) * 0.5

// Heavy hits curl the gunwale over the damaged frame, including hits on
// the bearing at the other end of a spar. Keep the outer edge visible when
// the actual wound is underneath the ship or hidden by an elevator. The
// returned rail is borrowed, local to its 12 m flight-deck station.
const rail = new Batch(12)
export function yieldedRail(
  u: Unit,
  side: number,
  station: number,
  time: number,
): Batch | undefined {
  const scars = u.scars!
  if (!scars.count) return
  let load = 0,
    hot = 0,
    moment = 0
  for (let i = 0; i < scars.count; i++) {
    const site = scars.sites[i]
    const at = site.motor < 0 ? site.at : scars.motors[site.motor].pivot
    const dz = at.z - station
    if (Math.abs(dz) >= 16 || side * at.x < -4) continue
    const share = (1 - Math.abs(dz) / 16) * saturate((4 + side * at.x) / 12)
    const force = share * site.damage
    load += force
    moment += dz * force
    hot = Math.max(hot, share * saturate((site.hotUntil - time) / 1.7))
  }
  const fatigue = smoothstep(0.12, 0.83, 1 - u.hp / u.maxHp)
  const depth = smoothstep(36, 350, load * (0.55 + fatigue))
  if (!depth) return
  const twist = Math.sin(station * 0.31 + side * 1.34)
  const x = side * (12.84 - 7.18)
  const y = (station === -12 ? 4.31 : 4.09) - 2.69
  const z = Math.max(-1.8, Math.min(1.8, (moment / load) * 0.42)) - (station / 24) ** 5 * 2.5
  const run = 1.1 + 4.75 * depth
  const angle = side * depth * (0.38 + 0.15 * twist)
  rail.clear()
  rail.shape(
    Shape.Slab,
    x,
    y,
    z,
    4.31,
    0.32 * depth,
    run * 1.38,
    0x372d29,
    Material.Ruin,
    yawQuat(twist * 0.12, joint),
  )
  rail.rotatedBox(
    x,
    y + 0.08 * depth,
    z,
    3.91,
    0.16 * depth,
    run,
    axisAngle(X, twist * depth * 0.09, joint),
    seal,
    metal,
  )
  // The strip peels about its inboard edge. The end with the bent return
  // projects past the original paint; the dark rib stays in the split.
  for (let j = -1; j <= 1; j += 2) {
    const pitch = angle * (j < 0 ? 1.27 : 0.48)
    const width = (j < 0 ? 3.62 : 2.54) * depth
    const cx = x + side * (0.5 * width * Math.cos(pitch) - 1.47)
    const cy = y + 0.11 * depth + side * 0.5 * width * Math.sin(pitch)
    axisAngle(Z, pitch, joint)
    rail.rotatedBox(
      cx,
      cy,
      z + j * run * 0.24,
      width,
      0.21 * depth,
      run * 0.38,
      joint,
      j < 0 ? 0x887262 : 0x63534b,
      metal,
    )
    rail.rotatedBox(
      cx,
      cy + 0.16 * depth,
      z + j * run * 0.32,
      width,
      0.16 * depth,
      0.18,
      joint,
      zinc,
      metal,
    )
  }
  rail.rotatedBox(
    x,
    y + 0.16 * depth,
    z,
    3.8,
    0.2 * depth,
    0.29,
    yawQuat(0.13 * twist, joint),
    copper,
    paint,
    8 * hot,
  )
  rail.rotatedBox(
    x + side * 2.09,
    y - 0.61,
    z,
    0.24 * depth,
    1.31,
    run * 0.79,
    axisAngle(X, 0.14 * twist, joint),
    graphite,
    metal,
  )
  return rail
}

function well(out: Batch, charge: number, power: number): void {
  wellAssembly(out, charge, power, 0)
}

function wellAssembly(out: Batch, charge: number, power: number, tear: number): void {
  const y = wellY(charge)
  const travel = 1.12 + 2.36 * smoothstep(0, 0.38, charge)
  out.box(0, 4.13 - y, 0, 5.91, 0.22, 9.86, steel, metal)
  out.shape(Shape.Cylinder, 0, 4.24 - y, 0, 4.56, 0.08, 4.56, seal, metal)
  for (let s = -1; s <= 1; s += 2) {
    out.box(2.62 * s, 4.32 - y, 0, 0.35, 0.24, 9.38, zinc, metal)
    out.box(0, 4.3 - y, s * 4.71, 4.68, 0.13, 0.32, signal, paint)
    // A torn guide raises just one edge of the door. Its paint and rolled
    // centre stay on the same hinge at the last hydraulic extension.
    if (tear) {
      const bend = s * tear > 0 ? 0.43 : 0.12
      const lift = 2.28 * Math.sin(bend)
      out.appendTransformed(
        door,
        set(p, 0, 4.42 + lift - y, s * travel),
        axisAngle(Z, tear * bend, joint),
      )
      out.rotatedBox(
        tear * 2.28 * Math.cos(bend),
        4.39 + 2 * lift - y,
        s * travel,
        0.24,
        0.27,
        2.69,
        axisAngle(X, -s * bend, hinge),
        zinc,
        metal,
      )
    } else out.appendTransformed(door, set(p, 0, 4.42 - y, s * travel), identity)
  }
  const lip = tubeLip(charge)
  // Clip each sleeve at the well. No buried length can poke through a
  // detached door plate when it rolls to expose its underside.
  for (const band of sleeves) {
    const top = lip - band[0]
    const bottom = Math.max(4.23, lip - band[1])
    if (top <= bottom) continue
    out.shape(
      Shape.Cylinder,
      0,
      (top + bottom) * 0.5 - y,
      0,
      band[2],
      top - bottom,
      band[2],
      band[3],
      band[4],
    )
  }
  if (lip > 5.1)
    out.shape(
      Shape.Cylinder,
      0,
      lip - 0.82 - y,
      0,
      3.61,
      0.18,
      3.61,
      tear ? 0x563125 : 0xff812b,
      paint,
      undefined,
      power * (lip - 4.26),
    )
}
const sleeves = [
  [0.095, 5.485, 3.31, steel, metal],
  [0.415, 2.305, 3.52, shell, paint],
  [0.4, 0.82, 3.57, signal, paint],
  [0.025, 0.435, 3.85, graphite, metal],
  [0, 0.06, 2.97, 0x11171a, Material.Rubber],
] as const

function pad(out: Batch, charge: number, power: number, time: number): void {
  padAssembly(out, charge, power, time, false)
}

function padAssembly(
  out: Batch,
  charge: number,
  power: number,
  time: number,
  broken: boolean,
): void {
  const y = padY(charge)
  out.shape(Shape.Cylinder, 0, 4.19 - y, 0, 14.7, 0.35, 14.7, broken ? steel : ivory, paint)
  out.shape(Shape.Cylinder, 0, 4.41 - y, 0, 13.72, 0.26, 13.72, copper, metal)
  out.shape(Shape.Cylinder, 0, 4.56 - y, 0, 12.84, 0.22, 12.84, seal, metal)
  for (let i = 0; i < 3; i++) {
    const size = 11.87 - 3.36 * i,
      level = 4.68 + 0.064 * i - y
    const pulse = 0.5 + 0.5 * Math.cos(time * 6.8 + 2.1 * i)
    const flux = power * (0.32 + (1.1 + 4 * charge) * pulse)
    out.shape(
      Shape.Cylinder,
      0,
      level,
      0,
      size,
      0.043,
      size,
      broken ? 0x773622 : 0xff3216,
      paint,
      undefined,
      flux,
    )
    out.shape(Shape.Cylinder, 0, level + 0.031, 0, size - 1.06, 0.044, size - 1.06, 0x423638, metal)
  }
  out.shape(
    Shape.Ellipsoid,
    0,
    4.86 - y,
    0,
    3.35,
    1.11,
    3.35,
    broken ? 0x452d26 : 0xff8b37,
    paint,
    undefined,
    6 * charge * power,
  )
  const angle = irisAngle(charge)
  axisAngle(X, angle, hinge)
  for (let i = 0; i < 8; i++) {
    const a = (TAU * i) / 8
    set(p, -6.2 * Math.sin(a), 5.05 - y, 6.2 * Math.cos(a))
    yawQuat(a, joint)
    // Bridge the gap from the fixed copper race to each hinge. The ram heel
    // is fixed to that race; its outer eye follows the leaf even on a torn pad.
    out.rotatedBox(p.x, p.y - 0.424, p.z, 2.52, 0.473, 0.595, joint, graphite, metal)
    rotate(joint, set(socket, 1.577, -0.49, -0.48), socket)
    add(p, socket, socket)
    if (broken) {
      // Opposing pairs share an actuator. The seized set stays deployed;
      // the other two pairs have sprung open or been driven back into it.
      const pair = i & 3
      const pitch = pair === 1 ? 0.78 + 0.32 * angle : pair === 2 ? 0.15 * angle : angle
      quatMul(joint, axisAngle(Z, 0.16 * Math.sin(i * 2.4), hinge), joint)
      axisAngle(X, pitch, hinge)
    }
    out.appendTransformed(shutter, p, quatMul(joint, hinge, joint))
    rotate(joint, set(eye, 1.522, -0.048, -1.481), eye)
    add(p, eye, eye)
    sub(eye, socket, rod)
    out.beamBetween(socket, eye, 0.137, ivory, metal)
    out.beamBetween(socket, madd(socket, rod, 0.79 / length(rod), rod), 0.256, copper, metal)
  }
}

// Only the wreck transfer calls this. Loss of electrical power alone
// (including the free fall before first contact) cannot tear the hardware.
export function tornBattery(out: Batch, charge: number, pad: boolean, x: number): void {
  if (pad) padAssembly(out, charge, 0, 0, true)
  else wellAssembly(out, charge, 0, x < 0 ? -1 : 1)
}

function turbine(pod: Batch, fan: Batch, stripped: boolean): void {
  // The same nacelle is instanced four times. Hot end +Z, intake -Z.
  pod.shape(Shape.Cylinder, 0, 0, 0, 7.74, 14, 7.74, seal, metal, shaft)
  for (let s = -1; s <= 1; s += 2) {
    if (stripped) {
      // Buckled jacket: leave the compressor drum and retaining hoops in
      // place, with the ribs visible through the missing intake shroud.
      const z = s < 0 ? -5.71 : 4.18
      pod.shape(Shape.Cylinder, 0, 0, z, 8.37, s < 0 ? 1.29 : 4.4, 8.37, 0x554741, metal, shaft)
    } else {
      pod.shape(
        Shape.Cylinder,
        0,
        0,
        s * 4.18,
        8.47,
        4.4,
        8.47,
        s < 0 ? ivory : shell,
        paint,
        shaft,
      )
    }
    pod.shape(
      Shape.Cylinder,
      0,
      0,
      s * 2.06,
      8.52,
      1.16,
      8.52,
      stripped ? 0x60281c : signal,
      paint,
      shaft,
    )
    pod.shape(Shape.Cylinder, 0, 0, s * 1.43, 8.61, 0.29, 8.61, steel, metal, shaft)
    pod.shape(Shape.Cylinder, 0, 0, s * 4.93, 8.57, 0.19, 8.57, steel, metal, shaft)
    pod.shape(Shape.Cylinder, 0, 0, s * 6.48, 8.63, 0.53, 8.63, graphite, metal, shaft)
  }
  pod.shape(Shape.Cylinder, 0, 0, -6.98, 8.38, 0.83, 8.38, zinc, metal, shaft)
  pod.shape(Shape.Cylinder, 0, 0, -7.38, 7.73, 0.16, 7.73, seal, metal, shaft)
  pod.shape(Shape.Cylinder, 0, 0, 7.13, 7.37, 0.39, 7.37, graphite, metal, shaft)
  pod.shape(Shape.Cylinder, 0, 0, 7.43, 5.23, 0.17, 5.23, seal, metal, shaft)
  // The cooling petals close inward over the hot end. Each one overlaps
  // the last retaining hoop, which survives even a stripped jacket.
  const bevel = yawQuat(0.267)
  for (let i = 0; i < 12; i++) {
    const a = (i * TAU) / 12,
      c = Math.cos(a),
      s = Math.sin(a)
    const turn = axisAngle(Z, a)
    pod.rotatedBox(
      3.795 * c,
      3.795 * s,
      7.054,
      0.377,
      1.79,
      1.541,
      quatMul(turn, bevel),
      i % 2 ? steel : 0x707b7e,
      metal,
    )
    if (i % 2 === 0) {
      pod.rotatedBox(4.25 * c, 4.25 * s, -4.34, 0.19, 0.31, 3.43, turn, zinc, metal)
      pod.rotatedBox(4.07 * c, 4.07 * s, 0, 0.33, 0.46, 3.76, turn, graphite, metal)
    }
    if (stripped) {
      if (i !== 2 && i !== 7)
        pod.rotatedBox(4 * c, 4 * s, -3.83, 0.22, 0.39, 3.14, turn, i % 3 ? steel : copper, metal)
      if (i === 3 || i === 4 || i === 9) continue
    }
    fan.rotatedBox(
      2.03 * c,
      2.03 * s,
      -7.64,
      2.88,
      0.44,
      0.13,
      axisAngle(Z, a - 0.27),
      steel,
      metal,
    )
  }
  fan.shape(Shape.Cylinder, 0, 0, -7.67, 2.5, 0.26, 2.5, zinc, metal, shaft)
}

// Residual heat in the failed bank, after the powered core has gone dark.
// Both the falling airframe and its last attached stations use this pose.
function hotRim(out: Batch, u: Unit, index: number, time: number, at: V3, pose: Quat): void {
  const motors = u.scars!.motors
  const loss = motors[index].loss
  const other = motors[index ^ 1].loss
  if (loss < other || (loss === other && index % 2)) return
  const age = time - u.entered * STEP
  const k = smoothstep(0.08, 0.42, age) * (1 - smoothstep(0.55, 3.8, age))
  if (!k) return
  const flux = k * (3.6 + loss * 3.1 + 0.46 * Math.sin(15 * age + index * 2.2))
  quatMul(pose, shaft, joint)
  // Thin split immediately behind the retaining hoop; it stays readable
  // edge on, where the axial discs disappear against the dark underside.
  rotate(pose, set(p, 0, 0, 1.19), p)
  add(at, p, p)
  out.shape(Shape.Cylinder, p.x, p.y, p.z, 8.14, 0.24, 8.14, 0xff4917, paint, joint, flux)
  rotate(pose, set(p, 0, 0, 6.81), p)
  add(at, p, p)
  out.shape(Shape.Cylinder, p.x, p.y, p.z, 8.03, 0.16, 8.03, 0xff6e1e, paint, joint, flux * 0.71)
}

ship()
topside()
turbine(pod, fan, false)
export const airframe = {
  hull,
  fittings,
  pod,
  fan,
  aerial,
  cap,
  pad,
  padY,
  well,
  wellY,
  tubeLip,
  deployment,
  lock,
  hotRim,
}
export const strippedMotor = { pod: new Batch(64), fan: new Batch(16) }
turbine(strippedMotor.pod, strippedMotor.fan, true)
