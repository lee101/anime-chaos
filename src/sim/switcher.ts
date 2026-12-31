import { axisAngle, quatMul, v3, yawQuat, type V3 } from '../core/math'
import { deckTop, stock } from '../core/rail-stock'
import { type Batch, contactFinish, Material, Shape } from '../core/scene'
import { drawgear } from './drawgear'

// Sable harbour switcher. All stations are measured from the rail head,
// including the removable live lenses, not from the body's centre of mass.
const { length, width, height } = stock.switcher
const metal = Material.Metal, enamel = Material.Paint, glass = Material.Glass
const iron = 0x343638, recess = 0x181d1f, nickel = 0xa6a8a1, oxide = 0x804831
const petrol = 0x254552, ivory = 0xe3ddc7, amber = 0xe49a24
const across = axisAngle(v3(0, 0, 1), Math.PI / 2)
const lengthwise = axisAngle(v3(1, 0, 0), Math.PI / 2)
const cabZ = -2.02, nose = 5.8, guard = 6.62
const lampZ = guard + 0.22, lampX = 0.81, high = 2.37, low = 1.69, tail = 1.41
const front = v3(0, high, lampZ), rear = v3(0, high, -lampZ)
export const exhaust: V3 = v3(0, height, 0.18)

export function headlamp(forward: boolean): V3 {
  return forward ? front : rear
}

// The dead glass remains on the pilot when power is lost. The lit area is
// smaller than its silvered rim; no powered records travel with a wreck.
export function workingLamps(out: Batch, forward: boolean): void {
  const z = headlamp(forward).z
  out.shape(Shape.Cylinder, 0, high, z, 0.26, 0.04, 0.26, 0xffe6be, glass, lengthwise, 10)
  for (let side = -1; side <= 1; side += 2) {
    out.shape(Shape.Cylinder, side * lampX, low, z, 0.19, 0.04, 0.19, 0xffdea6, glass, lengthwise, 6)
    out.shape(Shape.Cylinder, side * lampX, tail, -z, 0.145, 0.04, 0.145, 0xff2814, glass, lengthwise, 3.8)
  }
}

function underframe(out: Batch): void {
  // Keep the whole depth of the side girders above the rotating trucks.
  // Fuel and the two air receivers hang in the gap between the inner axles.
  out.box(0, deckTop - 0.145, 0, 2.99, 0.29, 12.2, iron, metal)
  out.box(0, 0.65, 0, 2.04, 0.64, 4.96, 0x393939, metal)
  for (const side of [-1, 1]) {
    out.box(side * 1.5, deckTop - 0.05, 0, 0.038, 0.087, 12.16, amber, enamel)
    out.box(0, 0.636, side * 1.53, 2.08, 0.66, 0.118, 0x66544a, metal)
    out.shape(Shape.Cylinder, side * 1.22, 0.779, 0, 0.43, 4.43, 0.43, 0x434749, metal, lengthwise)
    out.box(side * 1.499, 1.054, -1.25, 0.018, 0.091, 0.64, nickel, metal)
  }
}

function pilot(out: Batch, end: number, paint: number): void {
  const z = guard * end, tip = length / 2
  out.box(0, 0.72, 6.4 * end, 1.96, 1.04, 0.6, iron, metal)
  out.box(0, 0.844, 6.74 * end, 0.55, 0.395, 0.14, 0x4e4640, metal)
  out.box(0, 0.717, 6.826 * end, 0.427, 0.054, 0.102, oxide, metal)
  drawgear(out, end, tip)

  // Corner wells are open through the deck. The outer grabs land on the
  // bottom tread, the V supporting the high beam lands on the headstock.
  out.box(0, 1.94, z, 2.95, 0.054, 0.054, ivory, enamel)
  out.box(0, high, z, 1.84, 0.06, 0.06, ivory, enamel)
  out.box(0, high, z + 0.02 * end, 0.49, 0.43, 0.24, paint, enamel)
  out.shape(Shape.Cylinder, 0, high, (lampZ - 0.05) * end, 0.342, 0.08, 0.342, nickel, metal, lengthwise)
  for (const side of [-1, 1]) {
    const slash = axisAngle(v3(0, 0, 1), side * 0.61)
    for (const x of [0.435, 0.746])
      out.rotatedBox(side * x, 0.467, 6.704 * end, 0.135, 0.54, 0.018, slash, amber, enamel)
    for (let i = 0; i < 3; i++)
      out.box(side * (1.237 - 0.038 * i), 0.31 + 0.3 * i, 6.4 * end,
        0.56 - 0.076 * i, 0.065, 0.577, i ? 0x878a86 : 0x9c7558, metal)
    out.beamBetween(v3(side * 0.33, deckTop, z), v3(side * 0.9, high, z), 0.068, ivory, enamel, Shape.Box)
    const x = lampX * side
    out.box(x, 1.552, z + 0.02 * end, 0.36, 0.65, 0.24, paint, enamel)
    out.shape(Shape.Cylinder, x, low, (lampZ - 0.05) * end, 0.257, 0.08, 0.257, nickel, metal, lengthwise)
    out.shape(Shape.Cylinder, x, tail, (lampZ - 0.05) * end, 0.193, 0.08, 0.193, 0x692820, glass, lengthwise)
  }
}

function handrails(out: Batch, side: number): void {
  const x = side * 1.47
  for (const end of [-1, 1]) {
    const start = cabZ + end * 1.58, bend = 5.77 * end, stop = guard * end
    for (const z of [start, bend]) out.box(x, 1.8, z, 0.059, 1.15, 0.059, petrol, enamel)
    out.box(x, 1.13, stop, 0.062, 1.66, 0.062, ivory, enamel)
    for (const y of [1.89, high]) {
      out.box(x, y, (start + bend) / 2, 0.049, 0.049, Math.abs(bend - start), nickel, metal)
      out.beamBetween(v3(x, y, bend), v3(x, y - 0.43, stop), 0.053, ivory, enamel, Shape.Box)
    }
  }
  for (const z of [1.62, 3.7]) out.box(x, 1.8, z, 0.059, 1.15, 0.059, petrol, enamel)
}

// Folded roof sheet: keep a level landing for the fan, hatches and stack,
// with separate sun-catching returns instead of a full-width square edge.
function crown(out: Batch, z: number, run: number, y: number, rise: number,
  span: number, fold: number, color: number): void {
  out.box(0, y, z, span - 2 * fold, rise, run, color, enamel)
  for (const side of [-1, 1])
    out.shape(Shape.Wedge, side * (span - fold) / 2, y, z, run, rise, fold,
      color, enamel, yawQuat(-side * Math.PI / 2))
}

function hoods(out: Batch, paint: number): void {
  for (const end of [-1, 1]) {
    const start = cabZ + end * 1.5, stop = end * nose
    const z = (start + stop) / 2, run = Math.abs(stop - start)
    out.box(0, (3.08 + deckTop) / 2, z, 1.96, 3.08 - deckTop, run, paint, enamel)
    crown(out, z, run, 3.18, 0.2, 1.96, 0.21, paint)
    out.box(0, 2.17, stop + 0.025 * end, 1.68, 1.52, 0.065, recess, metal)
    for (let i = 0; i < 4; i++)
      out.box(0, 1.69 + 0.32 * i, stop + 0.075 * end, 1.685, 0.069, 0.074, 0x747675, metal)
  }
  for (const side of [-1, 1]) {
    // Hinged pairs on the engine bay, two electrical lockers aft. The
    // radiator shutters face across the walkway, directly below the fan.
    out.box(side * 0.986, 2.25, 1.53, 0.03, 1.43, 3.95, 0x423f38, metal)
    for (let i = 0; i < 4; i++)
      out.box(side * 1.006, 2.25, 0.06 + 0.98 * i, 0.047, 1.37, 0.951, paint, enamel)
    for (const z of [0.55, 2.51]) out.box(side * 1.034, 2.13, z, 0.05, 0.12, 0.188, iron, metal)
    out.box(side * 0.99, 2.19, 4.68, 0.064, 1.59, 1.94, recess, metal)
    const blade = yawQuat(side * 0.41)
    for (let i = 0; i < 6; i++)
      out.rotatedBox(side * 1.038, 2.19, 3.9 + 0.312 * i, 0.083, 1.6, 0.087, blade, 0x777c77, metal)
    for (const z of [-5.17, -4.15]) out.box(side * 0.985, 2.25, z, 0.056, 1.39, 0.974, petrol, enamel)
    out.box(side * 1.02, 2.16, -4.66, 0.048, 0.096, 0.25, nickel, metal)
    out.box(side * 0.983, 1.43, 1.53, 0.027, 0.133, 4.09, ivory, enamel)
    out.box(side * 0.983, 1.43, -4.66, 0.027, 0.133, 2.27, ivory, enamel)
  }

  // Three diametral stays over the dark radiator well. The covers stop
  // short of both the hot stack flange and the intake rim.
  out.shape(Shape.Cylinder, 0, 3.307, 4.68, 1.53, 0.076, 1.53, nickel, metal)
  out.shape(Shape.Cylinder, 0, 3.348, 4.68, 1.39, 0.025, 1.39, recess, metal)
  for (let i = 0; i < 3; i++)
    out.rotatedBox(0, 3.369, 4.68, 1.448, 0.026, 0.048, yawQuat(i * Math.PI / 3), 0x646967, metal)
  out.shape(Shape.Cylinder, 0, 3.384, 4.68, 0.354, 0.082, 0.354, 0x50473f, metal)
  for (const z of [-4.65, 1.52, 2.89]) out.box(0, 3.316, z, 1.33, 0.096, 1.28, 0x75817e, metal)
  out.shape(Shape.Cylinder, 0, 3.326, exhaust.z, 0.684, 0.11, 0.684, 0x644737, metal)
  out.shape(Shape.Cylinder, 0, 3.87, exhaust.z, 0.491, 1.07, 0.491, 0x605750, metal)
  out.shape(Shape.Cylinder, 0, height - 0.094, exhaust.z, 0.512, 0.151, 0.512, iron, metal)
  out.shape(Shape.Cylinder, 0, height - 0.016, exhaust.z, 0.423, 0.032, 0.423, 0x101112, Material.Rubber)
}

function cab(out: Batch, paint: number): void {
  out.box(0, 1.385, cabZ, 2.89, 0.29, 3, petrol, enamel)
  out.box(0, 2.265, cabZ, 2.86, 1.47, 3, paint, enamel)
  out.box(0, 3.028, cabZ, 2.88, 0.056, 3.02, iron, metal)
  const wing = axisAngle(v3(1, 0, 0), 0.3)
  const mirror = quatMul(yawQuat(Math.PI), wing)
  for (const side of [-1, 1]) {
    // Cast port gull on the blue roundel, flaring away from the keel.
    out.shape(Shape.Cylinder, side * 1.436, 2.275, -2.47, 1.15, 0.03, 1.15, petrol, enamel, across)
    out.shape(Shape.Wedge, side * 1.45, 2.275, -2.666, 0.031, 0.254, 0.49, ivory, enamel, wing)
    out.shape(Shape.Wedge, side * 1.45, 2.275, -2.274, 0.031, 0.254, 0.49, ivory, enamel, mirror)
    out.box(side * 1.432, 2.254, -1.122, 0.035, 1.442, 0.809, petrol, enamel)
    out.box(side * 1.466, 2.3, -1.365, 0.05, 0.06, 0.205, nickel, metal, contactFinish(side > 0 ? 1 : 2, paint))

    const rake = axisAngle(v3(0, 0, 1), side * 0.104)
    const end = cabZ + side * 1.47
    out.box(0, 3.624, end, 2.472, 1.15, 0.048, 0x466574, glass)
    out.box(0, 3.624, end, 0.073, 1.16, 0.093, iron, metal)
    for (const dz of [-1.41, 1.41])
      out.rotatedBox(side * 1.28, 3.624, cabZ + dz, 0.26, 1.175, 0.18, rake, paint, enamel)
    // Leave the centre slide open. Looking through it gives real parallax
    // on the staggered high backs and the two opposing control stands.
    for (const sign of [-1, 1]) {
      out.rotatedBox(side * 1.325, 3.624, cabZ + sign * 0.885, 0.055, 1.161, 0.903, rake, 0x547581, glass)
      out.rotatedBox(side * 1.324, 3.624, cabZ + sign * 0.435, 0.118, 1.166, 0.068, rake, iron, metal)
    }
    const seat = cabZ - side * 0.29
    out.box(side * 0.85, 3.31, seat, 0.522, 0.55, 0.155, 0x393733, Material.Rubber)
    out.box(side * 0.85, 3.677, seat, 0.348, 0.218, 0.174, 0x232729, Material.Rubber)
    out.box(side * 0.85, 3.192, cabZ + side * 0.994, 0.746, 0.31, 0.53, 0x394344, metal)
  }
  out.box(0, 4.221, cabZ, width, 0.083, 3.48, petrol, enamel)
  crown(out, cabZ, 3.48, 4.34, 0.16, width, 0.34, ivory)
  out.box(0, 4.454, cabZ, 1.52, 0.088, 1.045, 0x777772, metal)
  out.box(0, 4.504, cabZ, 1.355, 0.072, 0.884, 0xc7bfaa, enamel)
}

export function switcher(out: Batch, paint: number): void {
  underframe(out)
  for (const sign of [-1, 1]) {
    pilot(out, sign, paint)
    handrails(out, sign)
  }
  hoods(out, paint)
  cab(out, paint)
}
