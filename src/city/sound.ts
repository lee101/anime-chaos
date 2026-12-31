import { DEG } from '../core/math'
import type { Plan, Shore } from './plan'

// The two outer galleries stand on separate 28 m fingers. The western
// one turns off the quay at 1:4, widening the slip toward open water.
function landing(x: number, z: number): Shore {
  if (x > -217 || z < -259) return 'sea'
  if (z > -77) {
    if (z <= -8 && Math.abs(x + 290) <= 14) return 'paving'
    if (z <= -14 && Math.abs(x + 344 + (z + 77) / 4) <= 14) return 'paving'
    return 'sea'
  }
  if (x < -378 + Math.max(0, -z - 213, z + 97) || x > -217 + Math.min(0, z + 228)) return 'sea'
  if (z < -249) return 'earth'
  return x > -348 && z > -139 && z < -93 ? 'asphalt' : 'paving'
}

// The Sound opens to the west. An elliptical sea wall runs between the two
// inner ferry aprons; the opposite shore is cut by two tidal races.
function waterfront(x: number, z: number): Shore {
  if (x > 272) {
    if (z > 62 || z < -206 + 0.24 * (x - 272) || x > 378 - Math.max(0, -z - 140, z - 24))
      return 'sea'
    // Parallel abutments at the second crossing, then a flared entrance.
    if (Math.abs(z + 62) < 10 + Math.max(0, x - 351) * 0.5) return 'sea'
    return z < -184 || (x > 352 && z < -117) ? 'earth' : 'paving'
  }
  if (x < -269 || z < Math.max(-273, 0.36 * Math.abs(x) - 304) || z > 269 - 0.0017 * x * x)
    return landing(x, z)
  if (z > 0 && x < -183) return 'sea'
  if (z > -101 && z < 179) {
    const terminal = x <= -158 && z <= -73
    const pier = x <= -95 && z >= 145 + 0.15 * (x + 95)
    const t = (z - 39) / 140
    if (!terminal && !pier && x < -214 + 182 * Math.sqrt(1 - t * t)) return 'sea'
  }
  if (x > 35 && z > 62 && z < 126) return 'sea'
  if (x > 223 && z > -72 && z < -52) return 'sea'
  if (x > 251 && z > 126) return 'sea'

  // Observatory gardens, ferry marshalling lots and the gate service court.
  if ((x - 28) ** 2 + (z + 194) ** 2 < 33 * 33 || z < -241) return 'earth'
  if ((x < -166 && z > -139 && z < -80) || (x > 216 && z < -46 && z > -123)) return 'asphalt'
  return 'paving'
}

// A run only breaks at a change in heading. Straight-through traffic keeps
// its centreline through the crossings and right over both lifting decks.
function run(p: Plan, width: number, ...points: [number, number][]): void {
  for (let i = 1; i < points.length; i++) {
    const [x, z] = points[i - 1]
    p.road(x, z, points[i][0], points[i][1], width)
  }
}

export function design(p: Plan): void {
  p.shore = waterfront
  p.start(-6, 236)

  // Exchange. The two pencil towers step down outwards; a narrow trading
  // floor block between them is a separate, grounded collapse target.
  p.site('spire', 82, -2, 5, 5, 31)
  p.site('spire', 151, 0, 5, 5, 35)
  p.site('office', 57, -4, 2, 4, 16)
  p.site('office', 176, 1, 2, 4, 20)
  p.site('office', 116.5, -2, 5, 2, 17)
  p.site('office', 35, 6, 3, 5, 13, 6 * DEG)
  p.mark('pavilion', 115, 18)
  p.mark('pool', 115, -19)
  p.mark('market', -7, -21, 9 * DEG)

  // The 3:4 approach crosses the entire 64 m cut, with even the inside
  // corners of both skew landings on dry ground. The low quay road joins
  // south of the last deck bay, not in the middle of the span.
  const skew = Math.atan2(4, 3)
  p.span(130, 94, 19, 4, skew)
  p.road(87.25, 37, 193, 178, 18)
  p.road(-4, 37, 258, 37, 20)
  p.road(-4, 152, 173.5, 152, 12)
  run(p, 18, [193, 178], [115, 212], [42, 226], [-36, 224], [-106, 205], [-148, 187])
  run(p, 13, [-148, 187], [-168, 168], [-158, 153], [-107, 166], [-51, 165], [-4, 152])
  run(p, 21, [-4, 224.82], [-4, 37], [17, -39], [28, -152])

  // The view inland threads the neck between the two basins. Keep the
  // front low enough to see traffic and light on the far bank.
  p.site('condo', -41, 128, 4, 4, 5, 14 * DEG)
  p.site('office', -26, 93, 3, 4, 4, 6 * DEG)
  p.site('office', 23, 76, 3, 5, 6)
  p.site('condo', 23, 111, 3, 4, 3)
  p.mark('pavilion', -24, 55, 90 * DEG)
  p.mark('pool', -65, 134, 12 * DEG)
  p.mark('market', -89, 152)
  p.mark('pavilion', -113, 150)
  p.mark('dock', 45, 80)
  p.mark('dock', 45, 102)
  p.mark('yacht', 45, 87)
  p.mark('yacht', 48, 109)
  p.mark('tug', 86, 84, -12 * DEG)
  p.mark('ferry', 211, 95, 7 * DEG)
  p.mark('tug', 257, 76, -24 * DEG)
  p.mark('dock', 192, 115, 90 * DEG)
  p.mark('yacht', 199, 115, 90 * DEG)

  // The slip ramps wrap behind the opera quay and rejoin on the east
  // abutment. A short, thin line of shops frames the near side of the cut.
  p.site('hall', 51, 135, 5, 2, 3)
  p.site('condo', 82, 135, 3, 2, 5)
  p.site('office', 121, 135, 5, 2, 4)
  p.mark('market', 21, 136)
  p.site('office', 31, 184.5, 4, 5, 6, 5 * DEG)
  p.site('condo', 70, 180, 4, 4, 4, -9 * DEG)
  p.site('garage', 102, 178, 5, 3, 3, -7 * DEG)
  p.site('hotel', 142, 175, 4, 3, 17, -7 * DEG)
  p.mark('pool', 104, 199, -12 * DEG)
  p.mark('pavilion', 68, 207, -9 * DEG)
  p.site('office', 215, 151, 5, 5, 20, -5 * DEG)
  p.site('condo', 241, 145, 2, 4, 8)
  p.mark('pavilion', 222, 176, -24 * DEG)

  // South crescent: varied setbacks along the curve, with the entry gap
  // clear of both buildings and moored craft for the retreat to the sea.
  p.site('garage', -93, 186, 4, 3, 5, 5 * DEG)
  p.site('condo', -61, 187, 4, 3, 8, 8 * DEG)
  p.mark('market', -129, 176, 12 * DEG)
  p.site('hotel', -159, 208, 4, 3, 7, 21 * DEG)
  p.site('office', -132, 218, 3, 3, 3, 22 * DEG)
  p.site('condo', -109, 228, 4, 3, 8, 19 * DEG)
  p.site('hall', -72, 243, 5, 3, 3, 14 * DEG)
  p.site('condo', 33, 249, 4, 3, 4)
  p.site('hotel', 68, 244, 4, 3, 10, -9 * DEG)
  p.site('office', 104, 234, 4, 3, 6, -13 * DEG)
  p.mark('market', 137, 220, -23 * DEG)
  p.mark('dock', -132, 129, 90 * DEG)
  p.mark('ferry', -144, 115, -90 * DEG)
  p.mark('dock', -101, 133, 90 * DEG)
  p.mark('yacht', -108, 133, -90 * DEG)
  p.mark('yacht', -94, 129, -87 * DEG)
  p.mark('yacht', -82, 93, 21 * DEG)
  p.mark('tug', -215, 148, 40 * DEG)
  p.mark('ferry', -244, 82, -37 * DEG)
  p.mark('ferry', -107, 16, 28 * DEG)

  // Lantern Drive traces the convex side of the bay, peeling away from
  // Exchange at the fork. The hotel masks the terminal coil from entry.
  run(p, 18, [-4, 37], [-14, 4], [-52, -48], [-93, -86], [-142, -126], [-245, -126])
  run(p, 14, [-245, -126], [-245, -181], [-172, -181], [-101, -196], [-15, -194])
  p.road(-172, -181, -172, -126, 12)
  run(p, 15, [-142, -126], [-101, -140], [-5, -166])
  run(p, 12, [-101, -196], [-101, -140], [-93, -86])
  p.site('station', -211, -154, 5, 5, 4, 0, 'west')
  p.site('hall', -238, -98, 6, 5, 4)
  p.site('garage', -207, -98, 3, 5, 5)
  p.site('hotel', -181, -99, 4, 4, 16, -5 * DEG)
  p.site('office', -149, -155, 4, 4, 4, -5 * DEG)
  p.site('condo', -121, -163, 3, 4, 12, -9 * DEG)
  p.mark('pavilion', -185, -152, 90 * DEG)
  p.mark('dock', -251, -62, 90 * DEG)
  p.mark('ferry', -239, -49, 90 * DEG)
  p.mark('dock', -206, -62, 90 * DEG)
  p.mark('ferry', -194, -49, 90 * DEG)
  p.mark('tug', -165, -38, 60 * DEG)
  p.mark('yacht', -124, -38, 15 * DEG)
  p.mark('ferry', -248, 10, -55 * DEG)

  // The tide gate has its own short crossing on the outer return road;
  // the long inland way stays open if either or both bridges go down.
  run(p, 16, [-52, -48], [17, -39], [258, -36])
  p.road(204, 37, 204, -128, 16)
  p.road(258, 37, 258, -128, 12)
  p.span(258, -62, 6, 3, 90 * DEG)
  p.site('station', 230, -96, 4, 4, 5, 0, 'east')
  p.site('office', 231, -14, 4, 3, 12)
  p.site('garage', 231, 12, 5, 4, 7)
  p.mark('pump', 232, 54)
  p.mark('tug', 237, -62)
  p.mark('crane', 181, 54)

  // Three pairs of radials resolve at the octagonal observatory court.
  // Between the rays the long frontages turn to address the nearer street.
  run(
    p,
    14,
    [-15, -194],
    [-5, -222],
    [28, -236],
    [61, -222],
    [71, -194],
    [61, -166],
    [28, -152],
    [-5, -166],
    [-15, -194],
  )
  run(p, 16, [61, -166], [130, -128], [258, -128])
  run(p, 13, [71, -194], [174, -190], [230, -176], [258, -128])
  p.road(130, -128, 130, -37.59, 14)
  p.site('station', 28, -194, 5, 5, 7, 22.5 * DEG, 'repeater')
  p.mark('pavilion', -77, -132, -14 * DEG)
  // A low civic quarter between the rays separates the two hill towers.
  // Its west corner follows Lantern Drive; the east opens onto a market.
  p.site('condo', -77, -168, 5, 4, 4, -9 * DEG)
  p.site('office', -46, -174, 4, 3, 4, -11 * DEG)
  p.site('office', -72, -108, 4, 4, 17, -8 * DEG)
  p.site('condo', -44.5, -110, 3, 5, 8, -8 * DEG)
  p.site('hall', -11, -126, 5, 3, 3, -11 * DEG)
  p.site('office', -41, -77, 3, 4, 5, 8 * DEG)
  p.site('condo', -13, -68, 3, 4, 7, 7 * DEG)
  p.mark('market', -3, -94, 6 * DEG)
  p.site('office', 54, -67, 5, 4, 21, 4 * DEG)
  p.site('garage', 95, -65, 5, 4, 7)
  p.site('hotel', 54, -111, 4, 6, 15, 4 * DEG)
  p.site('office', 95, -107, 5, 5, 23, 15 * DEG)
  p.mark('pool', 72, -139, 23 * DEG)
  p.site('garage', 154, -63, 4, 4, 6)
  p.site('office', 184, -63, 3, 4, 11)
  p.site('office', 170, -101, 6, 4, 19)
  p.site('condo', 105, -171, 4, 3, 10, 6 * DEG)
  p.site('office', 143, -160, 4, 5, 16, 4 * DEG)
  p.site('condo', 177, -154, 4, 4, 9)
  p.site('hall', 213, -153, 5, 4, 6)

  // North rim: the taller residential groups are separated by the garden
  // behind the observatory, preserving the long sightline out of the bay.
  p.site('condo', -206, -205, 4, 3, 8)
  p.site('office', -166, -213, 3, 5, 15, -10 * DEG)
  p.site('garage', -124, -222, 5, 4, 7, -10 * DEG)
  p.site('condo', -82, -225, 4, 5, 19)
  p.site('hall', -40, -229, 4, 4, 3, 16 * DEG)
  p.mark('pavilion', -6, -251, -21 * DEG)
  p.mark('pavilion', 62, -251, 21 * DEG)
  p.site('hotel', 88, -220, 4, 4, 8, -13 * DEG)
  p.site('condo', 124, -233, 4, 4, 14, 5 * DEG)
  p.mark('pavilion', 124, -209)
  p.site('condo', 156, -215, 4, 4, 4, 8 * DEG)
  p.mark('pool', 152, -238, 8 * DEG)
  p.site('condo', 203, -207, 5, 4, 12, 14 * DEG)
  p.site('office', 242, -199, 4, 3, 7, 10 * DEG)
  p.mark('ferry', -164, -267, -14 * DEG)
  p.mark('tug', 220, -253, 20 * DEG)

  // Two-storey arcade below the baths, then the terraces on either side of
  // the entry. Keep the entire throat from the promenade to Exchange open.
  p.site('office', -64, 149, 4, 2, 2, -3 * DEG)
  p.site('office', -37, 183, 2, 3, 3, 8 * DEG)
  p.site('condo', 36, 209, 4, 2, 3)

  // The returns are separate bearing grids. The short one turns out of the
  // notch beside the tower; the longer one fronts the covered market.
  p.site('office', -60, -85, 2, 2, 3)
  p.site('office', -22, -104, 3, 2, 3)

  // Back streets between the coast road and the water: terminal stores,
  // observatory service wing and the two lower ends of the hotel gardens.
  p.site('hall', -238, -201, 5, 3, 2)
  p.site('garage', -47, -255, 5, 2, 3, 7 * DEG)
  p.site('condo', 94, -248, 4, 3, 3, -13 * DEG)
  p.site('office', 180, -222, 2, 3, 3, 12 * DEG)

  // A shaded walk turns back toward the promenade between the two opera
  // courts. Its north end stops short of the approach from the slip road.
  p.site('hotel', 50, 187.5, 4, 1, 2, 90 * DEG)
  // Low trading rooms in the recess between the north-rim office and
  // its parking deck. Keep separate service passages down both sides.
  p.site('office', -148, -217, 2, 3, 3, -10 * DEG)

  // Lantern Drive continues round the back of the ferry exchange. Keep
  // the bus turn on the street side of both galleries, clear of the ramps.
  run(
    p,
    14,
    [-245, -126],
    [-342, -126],
    [-360, -144],
    [-360, -214],
    [-334, -240],
    [-293, -240],
    [-270, -217],
    [-270, -181],
    [-245, -181],
  )
  p.road(-360, -181, -270, -181, 14)
  run(p, 12, [-342, -126], [-342, -104], [-326, -88], [-295, -88], [-279, -104], [-279, -126])
  p.site('office', -311, -107, 4, 2, 3)
  p.site('hall', -290, -67, 3, 2, 4)
  p.site('hall', -290, -35, 7, 2, 2, 90 * DEG)
  p.mark('dock', -271.5, -38, 90 * DEG)
  p.mark('ferry', -262.5, -38, 90 * DEG)
  const outer = Math.atan2(4, -1)
  p.site('hall', -353, -41, 6, 2, 2, outer)
  p.mark('pavilion', -346, -68, outer - 90 * DEG)
  p.mark('dock', -333, -47, outer)
  p.mark('ferry', -324, -45, outer)

  // A short tower between unequal trading wings steps down to the bus
  // island. Across the service street the hotel turns toward the headland.
  p.site('spire', -316, -153, 3, 4, 19)
  p.site('office', -334, -153, 2, 4, 5)
  p.site('office', -295, -148, 3, 2, 4)
  p.site('hotel', -328, -208, 4, 3, 11, -8 * DEG)
  p.site('garage', -287, -202, 2, 3, 4)
  p.mark('market', -306, -219, -8 * DEG)

  // Continue Exchange around the outer point. The two cross streets
  // reach opposite banks of the gate, so either deck can carry the return.
  run(
    p,
    16,
    [258, 37],
    [333, 37],
    [355, 15],
    [355, -19],
    [338, -36],
    [338, -152],
    [312, -178],
    [287, -178],
    [258, -128],
  )
  p.road(258, -128, 338, -128, 14)
  p.road(258, -36, 338, -36, 14)
  p.road(298, -36, 298, 37, 12)
  p.span(338, -62, 6, 3, 90 * DEG)

  // Leave the outer promenade low against the original pair of spires.
  // The two podiums and the shaft have independent bearing grids.
  p.site('spire', 320, -4, 4, 3, 24)
  p.site('office', 320, -21, 4, 2, 4)
  p.site('hall', 320, 15, 4, 2, 3)
  p.site('garage', 278, 9, 3, 4, 5)
  p.site('condo', 278, -17, 3, 2, 6)
  p.mark('pavilion', 302, 52)
  p.site('hotel', 291, -103, 4, 3, 10, -9 * DEG)
  p.site('office', 318, -94, 2, 4, 5)
  p.site('condo', 305, -150, 3, 3, 5, 12 * DEG)
  p.mark('market', 358, -98, 90 * DEG)
}
