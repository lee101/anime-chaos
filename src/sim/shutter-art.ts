import { gateBed, gateThickness, gateTop, gateWidth } from '../city/drydock'
import { set, v3, yawQuat } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'

const metal = Material.Metal
const iron = 0x303b40,
  tar = 0x19252a,
  zinc = 0xb3c0bf,
  oxide = 0x944830
const enamel = 0xf5ecd3
const half = gateWidth / 2,
  top = (gateTop - gateBed) / 2,
  face = gateThickness / 2
const span = gateWidth - 0.08
const sides = [-1, 1]
const a = v3(),
  b = v3(),
  slant = yawQuat(0)
const leaves: Batch[] = []

// Shared local stock, including after release. Only the owner's transform moves.
export function shutterArt(index: number, worn: boolean): Batch {
  const key = 2 * index + Number(worn)
  return (leaves[key] ??= fabricate(index, worn))
}

function fabricate(index: number, worn: boolean): Batch {
  const out = new Batch(86)
  // Centre leaf just back from overhaul. South still has the old lead
  // boot topping. A pulled shoe shouldn't repaint the whole leaf.
  const fresh = index === 1
  const sheet = fresh ? 0x19717a : index === 0 ? 0x41646a : 0x687573
  const wet = fresh ? 0x265057 : index === 0 ? 0x32484b : 0x4d514c
  const boot = index === 2 ? 0x774330 : 0x303f44
  const safety = fresh ? 0xffc448 : 0xf0a32c
  const rail = worn ? 0xbd672e : safety
  const lift = half - 1.02
  const hand = index === 0 ? -1 : 1

  // The welded courses run right through the frames. Only rubber touches
  // the next leaf. The polished strips are the contact faces of the guides.
  out.box(0, 1.18, 0, 0.14, 1.88, span - 0.38, sheet, metal)
  out.box(0, -0.44, 0, 0.15, 1.46, span - 0.38, wet, metal)
  out.box(0, -1.74, 0, 0.16, 1.18, span - 0.38, boot, metal)
  out.box(0, -top + 0.24, 0, 0.43, 0.32, span, worn ? oxide : iron, metal)
  out.box(0, -top + 0.05, 0, 0.33, 0.1, span, tar, Material.Rubber)
  for (const s of sides) {
    out.box(0, 0, s * (half - 0.025), 0.23, 2 * top, 0.05, tar, Material.Rubber)
    out.box(0, -0.1, s * (half - 0.15), 0.44, 4.44, 0.22, iron, metal)
    for (const side of sides)
      out.box(side * 0.236, -0.1, s * (half - 0.15), 0.044, 4.22, 0.086, zinc, metal)
  }

  // Three deep webs deliver the thrust to the actual pairs of studs.
  // Scoured steel shows at the feet where the painted shoes pull up.
  for (let j = -1; j <= 1; j++) {
    out.box(0, -1.03, j * 2.4, 0.34, 2.58, 0.18, iron, metal)
    out.box(0, -top + 0.31, j * 2.4, gateThickness, 0.38, 0.55, worn ? zinc : safety, metal)
  }
  for (let i = 0; i < 2; i++) {
    const y = i ? -1.16 : 0.26
    out.box(0, y, 0, 0.4, i ? 0.12 : 0.094, span - 0.26, tar, metal)
    for (const side of sides)
      out.box(side * 0.222, y, 0, 0.062, i ? 0.24 : 0.18, span - 0.4, i ? iron : 0x819393, metal)
  }

  // Hoist pockets. The centre rail stands wide of the end returns;
  // looking down, there's daylight between each pair of cheeks above
  // the pin. Its keeper turns down over the road-side bearing.
  out.box(0, top - 0.56, 0, 0.48, 0.12, span, tar, metal)
  out.box(0, top - 0.26, 0, 0.448, 0.48, 2 * lift - 0.72, rail, metal)
  for (const s of sides) {
    const z = s * lift,
      pin = top - 0.26
    out.box(0, top - 0.25, s * (half - 0.37), 0.29, 0.5, 0.66, fresh ? safety : zinc, metal)
    for (const side of sides) out.box(side * 0.15, pin, z, 0.092, 0.52, 0.72, iron, metal)
    out.beamBetween(set(a, -0.222, pin, z), set(b, 0.222, pin, z), 0.396, oxide)
    out.beamBetween(set(a, -face, pin, z), set(b, face, pin, z), 0.222, zinc)
    out.box(0.242, pin - 0.042, z, 0.04, 0.354, 0.064, safety, metal)
    out.beamBetween(
      set(a, 0.242, pin - 0.21, z),
      set(b, 0.186, pin - 0.19, z + s * 0.29),
      0.032,
      zinc,
    )

    // Wrap the same warning slash over both edges of the lifting rail.
    yawQuat(s * 0.4, slant)
    for (let i = 0; i < 2; i++) {
      const centre = s * (0.52 + 0.61 * i)
      out.rotatedBox(0, top - 0.014, centre, 0.48, 0.028, 0.236, slant, tar, metal)
      for (const side of sides) {
        const x = side * 0.227,
          z0 = centre + s * side * 0.095
        out.beamBetween(
          set(a, x, top - 0.058, z0),
          set(b, x, top - 0.46, z0 + s * 0.19),
          0.024,
          tar,
          metal,
          Shape.Box,
          0,
          0.25,
        )
      }
    }
  }

  // A sling load runs from the two eyes down to the centre foot. The
  // projecting edge irons leave a dark reveal against the recessed skin.
  for (const s of sides) {
    set(a, 0, 0.39, s * 0.16)
    set(b, 0, top - 0.58, s * lift)
    out.beamBetween(a, b, 0.374, tar, metal, Shape.Box, 0, 0.54)
    for (const side of sides) {
      a.x = b.x = side * 0.205
      out.beamBetween(a, b, 0.052, rail, metal, Shape.Box, 0, 0.36)
    }
  }
  out.box(0, 1.6, 0, 0.236, 0.96, 1.06, iron, metal)
  for (const side of sides) {
    for (let i = 0; i <= index; i++)
      out.box(side * 0.126, 1.59, (i - index / 2) * 0.274, 0.028, 0.648, 0.166, enamel, metal)

    // Paired drain tracks under one cheek. Opposite it, a raked cut
    // across the flange: primer, bright lip and the dark split beneath.
    // Register the two faces even when the loose plate turns over.
    const drip = fresh ? 0.46 : index === 0 ? 1.04 : 1.51
    out.box(side * 0.075, 2.08 - drip / 2, hand * 2.15, 0.02, drip, 0.15, 0x744535, metal)
    out.box(side * 0.079, 2.08 - drip * 0.3, hand * 2.24, 0.024, drip * 0.6, 0.064, oxide, metal)
    const z = 0.88 + index * 0.13
    const y = 0.39 + ((z - 0.16) * (top - 0.97)) / (lift - 0.16)
    for (let i = 0; i < 3; i++) {
      const x = side * (0.234 + i * 0.01)
      const offset = i * (worn ? 0.039 : 0.018)
      set(a, x, y - 0.19, -hand * (z + 0.104 + offset))
      set(b, x, y + 0.19, -hand * (z - 0.18 + offset))
      out.beamBetween(
        a,
        b,
        0.018,
        i === 0 ? oxide : i === 1 ? zinc : tar,
        metal,
        Shape.Box,
        0,
        (worn ? 0.31 : 0.098) / (i + 1),
      )
    }
  }

  // Salt crust below the harbour rubbing iron, and seven welded steps
  // between a stringer and the opposite guide for the caulking crew.
  out.box(-0.081, 0.049, 0, 0.02, 0.24, span - 0.42, 0x283e3a, metal)
  out.box(-0.093, 0.131, -0.37, 0.018, 0.048, 4.66, 0x94a08e, metal)
  out.box(0.142, 1.22, -hand * 2.23, 0.16, 1.78, 0.076, iron, metal)
  for (let i = 0; i < 7; i++)
    out.box(0.197, 0.45 + i * 0.26, -hand * 2.5, 0.074, 0.048, 0.56, i === 6 ? safety : zinc, metal)
  return out
}
