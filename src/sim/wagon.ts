import { axisAngle, quatMul, v3, yawQuat, type Quat } from '../core/math'
import { deckTop, stock, type Consignment } from '../core/rail-stock'
import { Batch, contactFinish, Material, Shape } from '../core/scene'
import { drawgear } from './drawgear'

const sides = [-1, 1]
const metal = Material.Metal, enamel = Material.Paint
const iron = 0x343739, scale = 0x524942, oxide = 0x814a34, zinc = 0xa2a39a
const ivory = 0xe5dfc9, yellow = 0xe4ac36, red = 0xc23623
const X = v3(1, 0, 0), Z = v3(0, 0, 1)
const alongTrack = axisAngle(X, Math.PI / 2)

function tint(a: number, b: number, t: number): number {
  const r = (a >> 16) * (1 - t) + (b >> 16) * t
  const g = ((a >> 8) & 255) * (1 - t) + ((b >> 8) & 255) * t
  const blue = (a & 255) * (1 - t) + (b & 255) * t
  return (r << 16) | (g << 8) | Math.round(blue)
}

// Through draw sill. Its deep web tapers out before either truck can sweep
// under it. The bolster bottoms, not the wheel treads, meet the pivots.
export function wagon(out: Batch, role: 'tank' | 'flat', paint: number): void {
  const { width, length, pivot } = stock[role]
  const tip = length / 2, span = length - 1.16, edge = width / 2
  const web = tint(scale, paint, role === 'flat' ? 0.42 : 0.17)
  out.box(0, deckTop - 0.04, 0, width, 0.08, span, web, metal)
  out.box(0, 1.063, 0, 0.48, 0.214, span, iron, metal)
  out.box(0, 0.77, 0, 0.45, 0.39, 3.8, scale, metal)

  // Air reservoir on one side of the sill, valve chest and brake pipe opposite.
  out.shape(Shape.Cylinder, 0.74, 0.875, -0.96, 0.43, 1.72, 0.43, iron, metal, alongTrack)
  out.box(-0.69, 0.96, 0.75, 0.59, 0.42, 0.84, scale, metal)
  out.box(-0.424, 1.088, 0, 0.056, 0.056, span, oxide, metal)
  // Pairs of retroreflectors set into opposite edges of the deck plate.
  for (const z of [-5.67, -1.89, 1.89, 5.67])
    out.box(0, deckTop - 0.04, z, width + 0.014, 0.064, 0.29, yellow, enamel)
  for (const s of sides) {
    out.box(0.74, 0.91, -0.96 + s * 0.57, 0.451, 0.52, 0.079, web, metal)
    out.shape(Shape.Wedge, 0, 0.77, s * 2.3, 0.45, 0.39, 0.8, scale, metal,
      axisAngle(s > 0 ? Z : X, Math.PI))
    out.box(0, 1.055, s * pivot, width - 0.38, 0.23, 0.44, iron, metal)
    out.box(s * (edge - 0.09), 1.069, 0, 0.11, 0.21, span, web, metal)
    out.box(s * (edge - 0.1), 0.967, 0, 0.18, 0.046, span, scale, metal)

    // Headstock, stirrup at the shunter's corner and the drawgear.
    const end = s * (tip - 0.6), step = s * (edge - 0.39)
    out.box(0, 1.041, end, width - 0.05, 0.26, 0.17, iron, metal)
    for (const d of sides) out.box(step + d * 0.23, 0.76, end, 0.057, 0.5, 0.085, scale, metal)
    out.box(step, 0.525, end, 0.52, 0.065, 0.16, zinc, metal)
    drawgear(out, s, tip)
  }
}

// Both sides carry the original unlit port transfer. On the drum the
// back of the plate follows a chord, rather than hovering at a tangent.
function carrier(
  out: Batch, side: number, x: number, y: number, z: number, width: number,
  ground: number, serial: number, cant?: Quat,
): void {
  const plate = serial === 2 || serial === 3 ? 27 : 24
  const face = yawQuat(-side * Math.PI / 2)
  if (cant) quatMul(cant, face, face)
  out.rotatedBox(side * x, y, z, width, width / 5, 0.034, face, ground, enamel, -0.75 - plate / 128)
}

// On enamel the open (-0.5, 0) interval is unlit freight stock. bwFreight
// reads the sheet address even on a released, rotated or scorched load.
const jacket = -1 / 16, headA = -2 / 16, headB = -3 / 16, valley = -4 / 16

function container(paint: number, serial: number): Consignment {
  const skin = new Batch(105), size = v3(2.44, 2.59, 12.18)
  const door = serial & 2 ? 1 : -1
  const faded = tint(paint, ivory, 0.052 + 0.021 * serial)
  const foot = tint(paint, scale, 0.47), rust = tint(paint, oxide, 0.56)
  const replacement = tint(paint, iron, 0.09)
  skin.box(0, 0, 0, 2.32, 2.484, 11.93, tint(paint, iron, 0.11), enamel, valley)
  // One press spans both walls; every other crown also stands proud of the
  // roof sheet. End each flute inside the rails, not below the corner feet.
  for (let i = -21; i <= 21; i++) {
    const top = i & 1 ? 1.185 : 1.281
    // An insert replaces a whole pressed sheet, not isolated ribs.
    const color = Math.abs(i - door * 11) <= 2 ? replacement : faded
    skin.box(0, (top - 1.18) / 2, i * 0.274, 2.412, top + 1.18, 0.146, color, enamel, -(96 + i) / 256)
  }
  for (let i = -4; i <= 4; i++)
    skin.box(i * 0.244, 0, -door * 5.994, 0.131, 2.356, 0.089, faded, enamel)

  for (const s of sides) {
    skin.box(s * 1.156, -1.205, 0, 0.116, 0.158, 12.03, foot, metal)
    skin.box(s * 1.156, 1.218, 0, 0.12, 0.134, 12.03, paint, metal)
    for (const d of sides) {
      skin.box(s * 1.145, 0, d * 5.987, 0.142, 2.43, 0.177, paint, metal)
      skin.box(s * 1.13, -1.223, d * 5.99, 0.18, 0.144, 0.2, scale, metal)
      skin.box(s * 1.13, 1.219, d * 5.99, 0.18, 0.136, 0.2, rust, metal)
      skin.box(s * 1.13, 1.286, d * 5.99, 0.067, 0.018, 0.127, 0x211d19, metal)
      skin.box(0, d * 1.207, s * 6.013, 2.27, 0.157, 0.124, d > 0 ? paint : foot, metal)
    }

    carrier(skin, s, 1.202, 0.354, -door * 1.8, 4.58, tint(paint, iron, 0.28), serial)
    skin.box(s * 1.204, 0.923, door * 5.196, 0.028, 0.108, 0.802, ivory, enamel)
    skin.box(s * 1.204, 0.742, door * 5.38, 0.028, 0.079, 0.423, zinc, enamel)

    // Recessed rear leaves. The cam bars engage both end rails, and the
    // four latches turn in towards the middle of their respective leaves.
    skin.box(s * 0.557, 0, door * 5.988, 1.086, 2.306, 0.066, s === door ? faded : paint, metal)
    for (const d of sides) {
      const x = s * (0.55 + d * 0.315)
      skin.box(x, 0, door * 6.044, 0.057, 2.404, 0.063, zinc, metal)
      skin.box(x, -0.494, door * 6.037, 0.117, 0.187, 0.074, iron, metal)
      skin.box(x - s * d * 0.119, -0.488, door * 6.068, 0.277, 0.057, 0.042,
        ivory, metal, contactFinish(s > 0 ? 1 : 2, serial * 7 + d))
      skin.box(s * 1.046, d * 0.83, door * 6.046, 0.178, 0.096, 0.07, rust, metal)
    }
  }
  skin.box(0, 0, door * 5.994, 0.044, 2.284, 0.109, iron, metal)
  skin.box(door * 0.55, 0.714, door * 6.025, 0.47, 0.166, 0.039, ivory, enamel)
  skin.box(-door * 0.49, -0.823, door * 6.028, 0.335, 0.29, 0.038, iron, metal)
  skin.box(door * 0.615, -0.812, door * 6.028, 0.185, 0.204, 0.039, yellow, enamel)
  return { skin, size, centre: v3(0, deckTop + size.y / 2, 0), mass: 17 + (serial * 5) % 11, fuel: 0 }
}

function tanker(paint: number, serial: number): Consignment {
  const skin = new Batch(116), size = v3(2.8, 2.8, 12.44)
  const shell = tint(paint, zinc, 0.056 + 0.021 * serial)
  const grime = tint(paint, 0x201f1e, 0.48), weld = tint(paint, scale, 0.52)
  const guard = serial < 3 ? 0xba8e38 : scale
  const warning = axisAngle(Z, Math.PI / 4)
  const barrel = 11.2, head = (size.z - barrel) / 2
  skin.shape(Shape.Cylinder, 0, 0, 0, size.x, barrel, size.y, shell, enamel, alongTrack, jacket)
  for (const s of sides) {
    skin.shape(Shape.Ellipsoid, 0, 0, s * barrel / 2, size.x, head * 2, size.y,
      tint(shell, scale, 0.09), enamel, alongTrack, s > 0 ? headA : headB)
    // A raised bead casts its own shadow even at grazing incidence.
    // Bed the strap on a wider rubbing strip and retain the oxidised
    // runout at each girth weld, just clear of the underside datum.
    for (const z of [1.32, stock.tank.pivot, barrel / 2]) {
      const saddle = z === stock.tank.pivot
      skin.shape(Shape.Cylinder, 0, 0.009, s * (z - 0.029), 2.824, saddle ? 0.27 : 0.129,
        2.818, grime, metal, alongTrack)
      skin.shape(Shape.Cylinder, 0, 0.022, s * z, 2.848, saddle ? 0.143 : 0.048,
        2.844, saddle ? iron : weld, metal, alongTrack)
    }
    // The low rail is open below the barrel. Full treads only at the
    // landings and head guards, with short stays between the cradles.
    skin.box(0, -1.271, s * stock.tank.pivot, 2.674, 0.258, 0.46, iron, metal)
    skin.box(s * 1.463, -1.117, 0, 0.063, 0.063, 12.43, scale, metal)
    skin.box(s * 1.285, -1.126, 0, 0.439, 0.088, 0.829, scale, metal)
    skin.box(0, -1.123, s * 6.234, 2.98, 0.105, 0.363, iron, metal)
    skin.box(0, -0.102, s * 6.249, 2.538, 0.075, 0.082, weld, metal)
    skin.box(0, -0.601, s * 6.249, 0.084, 1.061, 0.076, iron, metal)
    skin.rotatedBox(0, -0.709, s * 6.297, 0.32, 0.32, 0.048, warning, ivory, metal)
    skin.rotatedBox(0, -0.709, s * 6.323, 0.274, 0.274, 0.022, warning, red, enamel)
    skin.box(0, -0.709, s * 6.337, 0.251, 0.054, 0.016, ivory, enamel)
    for (const d of sides) {
      // Seat the strap on the angled cheek, not an upright sunk in the drum.
      skin.rotatedBox(s * 1.027, -1.027, d * stock.tank.pivot, 0.704, 0.164, 0.344,
        axisAngle(Z, s * Math.PI / 4), weld, metal)
      skin.box(s * 1.249, -0.601, d * 6.249, 0.077, 1.061, 0.076, iron, metal)
      skin.beamBetween(v3(s * 1.463, -1.117, d * 2.41), v3(s * 1.04, -0.81, d * 2.41),
        0.065, iron, metal, Shape.Box)
    }

    // Leave the landing open between the stringers. The outer rails are
    // also the ladder uprights; each rung lands on both of them.
    skin.box(s * 0.988, 1.205, 0, 0.984, 0.081, 2.51, scale, metal)
    for (const d of sides) {
      skin.box(s * 1.467, 0.47, d * 0.249, 0.055, 3.159, 0.056, guard, metal)
      skin.box(s * 1.467, 1.624, d * 1.225, 0.054, 0.848, 0.054, iron, metal)
      skin.box(s * 1.467, 1.617, d * 0.737, 0.046, 0.046, 0.987, iron, metal)
      skin.box(s * 1.467, 2.049, d * 0.737, 0.061, 0.062, 1.003, guard, metal)
    }
    for (let i = 0; i < 8; i++)
      skin.box(s * 1.468, -0.846 + i * 0.289, 0, 0.061, 0.045, 0.503, zinc, metal)
    skin.box(0, 1.617, s * 1.225, 2.947, 0.045, 0.047, iron, metal)
    skin.box(0, 2.049, s * 1.225, 2.965, 0.062, 0.061, guard, metal)

    // Face the markings along the actual chords of the sixteen-sided
    // shell. A tangent at the midline leaves the ends of a plate hanging.
    const cant = axisAngle(Z, -s * Math.PI / 16)
    carrier(skin, s, 1.352, -0.269, -3.28, 2.09, grime, serial, cant)
    const diamond = quatMul(cant, axisAngle(X, Math.PI / 4))
    skin.rotatedBox(s * 1.353, -0.269, 5.079, 0.048, 0.422, 0.422, diamond, ivory, metal)
    skin.rotatedBox(s * 1.381, -0.275, 5.079, 0.024, 0.356, 0.356, diamond, red, enamel)
    skin.rotatedBox(s * 1.396, -0.278, 5.079, 0.015, 0.077, 0.309, cant, ivory, enamel)
    for (const z of [-5.23, -1.98, 1.98, 4.05])
      skin.rotatedBox(s * 1.352, -0.269, z, 0.028, 0.433, 0.098, cant, yellow, enamel)
  }

  // Bolted manway, hinged lid, and a smaller relief hood set off centre.
  skin.shape(Shape.Cylinder, 0, 1.486, -0.337, 0.77, 0.28, 0.77, iron, metal)
  skin.shape(Shape.Cylinder, 0, 1.624, -0.337, 0.85, 0.084, 0.85, scale, metal)
  skin.shape(Shape.Cylinder, 0, 1.681, -0.337, 0.613, 0.059, 0.613, shell, enamel)
  for (let i = 0; i < 8; i++) {
    const a = (i + 0.5) * Math.PI / 4
    skin.rotatedBox(0.36 * Math.sin(a), 1.69, -0.337 + 0.36 * Math.cos(a),
      0.071, 0.062, 0.071, yawQuat(-a), zinc, metal)
  }
  skin.box(0, 1.666, -0.679, 0.185, 0.119, 0.157, oxide, metal)
  for (const s of sides) skin.box(s * 0.137, 1.724, -0.337, 0.044, 0.069, 0.054, iron, metal)
  skin.box(0, 1.751, -0.337, 0.318, 0.039, 0.054, zinc, metal)
  skin.shape(Shape.Cylinder, 0.113, 1.526, 0.536, 0.374, 0.356, 0.374, weld, metal)
  skin.shape(Shape.Cylinder, 0.113, 1.732, 0.536, 0.486, 0.087, 0.486, iron, metal)
  return { skin, size, centre: v3(0, deckTop + size.y / 2, 0), mass: 55, fuel: 46 }
}

export function consignment(role: 'tank' | 'flat', paint: number, serial: number): Consignment {
  return role === 'flat' ? container(paint, serial) : tanker(paint, serial)
}
