import { axisAngle, v3, yawQuat } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { TerrainGrid } from '../core/scene'
import { gateBed, gateThickness, gateTop, gateWidth, gateX, gateZ, leafZ } from './drydock'
import type { Berth } from './marina'

const iron = 0x303b40
const zinc = 0x94a3a4
const primer = 0x944830
const ochre = 0xe8a12e
const enamel = 0xf3e7ca
const vermilion = 0xc23f26
const sides = [-1, 1]

// The jamb itself is on the uncut bank. The next post INTO the opening
// is at the invert, not the next post up the quay.
function post(g: TerrainGrid, x: number, z: number): number {
  return g.heights[Math.round((x - g.x) / g.step) + g.cols * Math.round((z - g.z) / g.step)]
}

// Six separate rubbing plates on the inboard apron. Keep the knife edge clear
// of the leaf and the countersunk dogs within 30 mm of the crossing grade.
function sill(b: Berth, g: TerrainGrid): void {
  const length = gateWidth / 2
  const x = gateX + gateThickness / 2 + 0.6
  for (let i = 0; i < 3; i++) {
    for (const side of sides) {
      const span = i + side < 0 || i + side > 2 ? length - g.step : length
      const z = leafZ(i)
      const a = post(g, gateX, z)
      const y = a + ((post(g, gateX + g.step, z) - a) * (x - gateX)) / g.step
      b.place(x, z + side * span * 0.5, 0)
      b.box(0, y - 0.065, 0, 1.16, 0.15, span - 0.025, iron, Material.Metal)
      b.box(-0.455, y + 0.015, 0, 0.19, 0.025, span - 0.04, zinc, Material.Metal)
      b.box(0.05, y + 0.012, 0, 0.66, 0.018, span - 0.12, 0x635c50, Material.Metal)
      for (const end of sides) b.drum(0.48, y + 0.015, end * (span / 2 - 0.21), 0.124, 0.03, zinc)
      b.end(0, y, 0, Math.hypot(span / 2, 0.6))
    }
  }
}

// Local +Z runs back from the lip; local side*X points towards Crane Road.
// No overhang in the first three metres: the crown sweeps 2.75 m either
// way before the shoe clears its seat. Each guard stops at its own joint.
function rail(b: Berth, a: number, end: number, bent: boolean): void {
  for (let j = 0; j < 2; j++) {
    const x = j ? end : a
    b.box(x, 0.22, 0.17, 0.22, 0.09, 0.23, iron, Material.Metal)
    b.drum(x, 0.74, 0.17, 0.094, 1.04, j && bent ? primer : zinc)
    b.drum(x, 1.17, 0.17, 0.107, 0.21, ochre)
  }
  if (bent) {
    const x = a * 0.37 + end * 0.63
    b.rod(a, 1.26, 0.17, x, 1.04, -0.09, 0.092, ochre)
    b.rod(x, 1.04, -0.09, end, 1.26, 0.17, 0.092, primer)
    b.rod(a, 0.74, 0.17, x, 0.52, -0.17, 0.071, zinc)
  } else {
    b.rod(a, 1.26, 0.17, end, 1.26, 0.17, 0.092, ochre)
    b.rod(a, 0.74, 0.17, end, 0.74, 0.17, 0.071, zinc)
  }
}

// At the winch, leave a metre of clear walk behind the toe board.
function landing(b: Berth, side: number): void {
  const x = side * 1.88
  b.box(x, 0.026, 0.72, 2.2, 0.308, 1.38, 0xbdb39f, Material.Concrete)
  b.box(x, 0.25, 0.063, 2.18, 0.15, 0.052, primer, Material.Metal)
  b.box(x, 0.188, 0.71, 2.06, 0.024, 0.57, 0x7e8078, Material.Metal)
  rail(b, side * 0.94, side * 2.82, false)
  b.end(x, 0.51, 0.72, 1.54, 'concrete')
}

// Grab irons turn back onto the landing. The two pairs of dogs stand
// the stringers off the keyed masonry, clear of the edge of the apron.
function ladder(b: Berth, foot: number): void {
  for (const s of sides) {
    const x = s * 0.32
    b.rod(x, foot + 0.16, -1.43, x, 1.12, -1.43, 0.077, zinc)
    b.rod(x, 1.12, -1.43, x, 1.12, -0.91, 0.093, ochre)
    b.drum(x, 0.65, -0.91, 0.093, 0.96, ochre)
    b.rod(x, foot + 0.67, -1.43, x, foot + 0.67, -1.18, 0.073, iron)
    b.rod(x, -1.04, -1.43, x, -1.04, -0.4, 0.073, iron)
  }
  for (let i = 1; 0.18 - i * 0.3 > foot + 0.16; i++) {
    const y = 0.18 - i * 0.3
    b.rod(-0.32, y, -1.43, 0.32, y, -1.43, 0.054, y < -1.8 ? 0x5b6054 : zinc)
  }
}

// Three keyed altars on the steep last raster interval. The north
// inspection ladder survives. On the south return the outer cover has
// torn off between the sockets, leaving a lifted bar and a broken stirrup.
function cheek(b: Berth, g: TerrainGrid, z: number, side: number): void {
  const x = gateX + 3.84
  const foot = post(g, gateX + 2 * g.step, z - side * g.step)
  const high = post(g, gateX + 2 * g.step, z)
  const rise = (high - foot) / 3
  b.place(x, z, side > 0 ? 0 : Math.PI)
  for (let j = 0; j < 3; j++) {
    const y = foot + (j + 1) * rise
    const inset = j === 0 && side < 0 ? 0.28 : 0
    const v = ((j - 2.5) * g.step) / 3 + inset / 2
    b.box(
      0,
      y - rise / 2 - 0.08,
      v,
      1.63,
      rise + 0.16,
      0.53 - inset,
      j === 0 ? 0x657265 : j === 1 ? 0x988976 : 0xb9ac97,
      Material.Stone,
    )
    if (j < 2) b.box(0, y, v, 1.65, 0.108, 0.56 - inset, 0xb9b399, Material.Concrete)
  }
  b.box(0, -1.88, -1.023, 1.61, 0.29, 0.032, 0x586655, Material.Stone)
  b.box(0, 0.015, 0.48, 1.66, 0.33, 1.86, 0xd2c2a6, Material.Concrete)
  if (side < 0) {
    b.box(0, 0.015, -0.8, 1.66, 0.33, 0.7, 0xb6ab96, Material.Concrete)
    ladder(b, foot)
  } else {
    b.box(-0.61, -0.035, -0.81, 0.44, 0.43, 0.72, 0xc0af91, Material.Concrete)
    b.box(0.56, 0.006, -0.73, 0.54, 0.348, 0.57, 0xd1c1a4, Material.Concrete)
    b.box(-0.19, -0.104, -0.575, 0.44, 0.22, 0.29, 0x827361, Material.Ruin)
    b.rod(-0.43, 0.087, -0.84, 0.08, 0.22, -0.97, 0.052, primer)
    b.rod(0.08, 0.22, -0.97, 0.34, 0.084, -0.86, 0.052, primer)
    b.rod(-0.17, -0.04, -0.66, -0.12, -0.13, -1.08, 0.043, iron)
    b.rod(-0.12, -0.13, -1.08, -0.09, -0.32, -1.05, 0.043, primer)
    rail(b, -0.67, 0.67, true)
  }
  b.end(0, (foot + 1.26) / 2, 0, 3.56, 'concrete')
}

// Three-decimetre divisions on the exposed nose, not the buried jamb.
// The long dogs mark both ford limits and the normal tide.
function staff(b: Berth, x: number, foot: number): void {
  const top = gateTop - 0.08
  b.box(x, (foot + top) / 2, -1.464, 0.54, top - foot, 0.048, enamel)
  for (let n = 1; gateBed + n * 0.3 < top; n++) {
    const y = gateBed + n * 0.3
    if (y < foot + 0.07) continue
    const long = n === 1 || n === 4 || n === 10
    const width = long ? 0.53 : n % 2 ? 0.22 : 0.36
    const chip = n === 6 || n === 13 ? 0.105 : 0
    b.box(
      x - 0.265 + (width - chip) / 2,
      y,
      -1.493,
      width - chip,
      long ? 0.17 : 0.108,
      0.024,
      long || n % 2 ? vermilion : iron,
    )
    if (chip) b.box(x - 0.265 + width - chip / 2, y - 0.022, -1.493, chip, 0.064, 0.024, primer)
  }
}

const pitch = axisAngle(v3(1, 0, 0), 0.42)
const wrap = sides.map((s) => yawQuat(s * 0.42))

// A double rubber rubbing shoe on the road end of the cut. The black
// bites continue over the cap; a scraped middle rib shows old red lead.
// The furthest fitting is still west of the transition to the footway.
function crashEnd(b: Berth, g: TerrainGrid, z: number, side: number): void {
  const x = gateX + 5.33
  const foot = post(g, gateX + 3 * g.step, z - side * g.step)
  b.place(x, z, side > 0 ? 0 : Math.PI)
  b.box(0, (foot + 0.5) / 2, -1.135, 1.26, 0.74 - foot, 0.62, 0x9d907b, Material.Concrete)
  b.box(0, -0.65, -0.28, 1.26, 1.66, 1.12, 0xbaac92, Material.Concrete)
  b.box(0, 0.012, 0.84, 1.26, 0.336, 1.14, 0xd4c6ad, Material.Concrete)
  b.box(0, 0.48, -0.32, 1.26, 0.6, 1.05, 0xaba18e, Material.Concrete)
  staff(b, -side * 0.302, foot)
  b.box(0.32 * side, -1.83, -1.46, 0.48, 0.32, 0.04, 0x576756, Material.Stone)
  b.box(0.32 * side, -0.16, -1.458, 0.16, 1.53, 0.035, 0x794632)
  b.box(0.48 * side, 0.24, -1.46, 0.065, 0.72, 0.038, primer)
  b.box(side * 0.64, -0.93, -1.13, 0.085, 3.02, 0.59, iron, Material.Metal)
  for (const s of sides) {
    const v = -1.13 + s * 0.146
    b.box(side * 0.75, -0.96, v, 0.2, 2.62, 0.21, 0x262e2e, Material.Rubber)
    b.box(side * 0.85, -0.61 + s * 0.14, v, 0.024, 0.65, 0.147, 0x5f615a, Material.Rubber)
  }
  b.box(side * 0.636, 0.43, -0.32, 0.054, 0.73, 1.06, ochre, Material.Metal)
  b.box(side * 0.34, 0.794, -0.32, 0.65, 0.046, 1.06, ochre, Material.Metal)
  for (let i = -1; i <= 1; i++) {
    const v = -0.32 + i * 0.316
    b.box(side * 0.666, 0.435, v, 0.024, 0.755, 0.137, iron, Material.Paint, 0, Shape.Box, pitch)
    b.box(
      side * 0.34,
      0.821,
      v + 0.014,
      0.676,
      0.022,
      0.137,
      iron,
      Material.Paint,
      0,
      Shape.Box,
      wrap[side > 0 ? 1 : 0],
    )
  }
  b.box(side * 0.68, 0.34, -0.5, 0.015, 0.083, 0.51, primer)
  b.box(side * 0.681, 0.397, -0.59, 0.016, 0.046, 0.29, zinc)
  b.end(0, (foot + 0.82) / 2, 0, 3.38, 'concrete')
}

// Return sheave and cable drum share the cast guide shoe. The short hauling
// loop terminates in a keeper on the shoe, never on a disappearing shutter.
function guide(b: Berth, g: TerrainGrid, z: number, side: number): void {
  b.place(gateX, z, side > 0 ? 0 : Math.PI)
  const foot = post(g, gateX, z)
  const height = gateTop - foot,
    mid = (foot + gateTop) / 2
  const flange = gateThickness / 2 + 0.11
  b.box(0, mid - 0.09, 0.68, 0.69, height + 0.18, 0.92, primer, Material.Metal)
  for (const s of sides) {
    b.box(s * flange, mid, 0.39, 0.16, height, 0.72, iron, Material.Metal)
    b.box(s * flange, mid, 0.063, 0.18, height - 0.04, 0.08, zinc, Material.Metal)
  }
  const y = gateTop
  b.box(0, y - 0.06, 0.84, 1.41, 0.2, 1.26, iron, Material.Metal)
  b.box(0, y + 0.09, 0.86, 1.32, 0.12, 1.11, ochre, Material.Metal)
  for (const s of sides) {
    b.box(s * 0.53, y + 0.39, 0.83, 0.13, 0.54, 0.63, primer, Material.Metal)
    b.rod(s * 0.42, y + 0.55, 0.83, s * 0.49, y + 0.55, 0.83, 0.79, ochre)
    b.rod(s * 0.58, y + 0.55, 0.83, s * 0.67, y + 0.55, 0.83, 0.31, zinc)
  }
  b.rod(-0.46, y + 0.55, 0.83, 0.46, y + 0.55, 0.83, 0.59, iron)
  for (let k = 0; k < 4; k++) {
    const x = -0.4 + k * 0.19
    b.rod(x, y + 0.55, 0.83, x + 0.14, y + 0.55, 0.83, 0.62, 0x65716e)
  }
  b.box(-0.19, y + 0.06, 0.24, 0.4, 0.38, 0.23, iron, Material.Metal)
  b.rod(-0.35, y + 0.25, 0.2, -0.03, y + 0.25, 0.2, 0.31, ochre)
  b.rod(-0.19, y + 0.84, 0.78, -0.19, y + 0.38, 0.13, 0.065, zinc)
  b.rod(-0.19, y + 0.3, 0.058, -0.19, mid, 0.058, 0.065, zinc)
  b.box(-0.19, mid, 0.158, 0.21, 0.17, 0.25, ochre, Material.Metal)
  // Hooded work lamp on the outer bearing, clear of the moving crown.
  b.drum(-side * 0.55, y + 0.99, 1.3, 0.084, 1.7, iron)
  b.box(-side * 0.55, y + 1.84, 1.22, 0.39, 0.24, 0.3, primer, Material.Metal)
  b.box(-side * 0.55, y + 1.83, 1.06, 0.31, 0.144, 0.04, 0xffd288, Material.Glass, 3.4)
  b.end(0, (foot + y + 1.78) / 2, 0.73, 1.79)
}

export function headwall(b: Berth, g: TerrainGrid): void {
  sill(b, g)
  for (const side of sides) {
    const z = gateZ + side * gateWidth * 1.5
    guide(b, g, z, side)
    landing(b, side)
    cheek(b, g, z, side)
    crashEnd(b, g, z, side)
  }
}
