import type { Plan, Shore } from './plan'

const across = Math.PI / 2
const mouth = -Math.atan(1 / 8)
const canal = -Math.atan(38 / 87)
const diagonal = Math.PI / 4

// Two recurved keys. Their straight inside faces leave deep water off the
// old beaches; only the ocean sides carry a shelf. The tug's fairway opens
// out between the round ends, not under the low road on the west.
function keys(x: number, z: number): Shore {
  if (x < 100) {
    // Square the east seat of the bridge. Farther north the oblique road
    // runs on fill, flaring out at both ends of the cut between the quays.
    if (x >= -270 && x < -245 && z >= -186 && z < -160) return 'paving'
    if (x + z < -441 && x + z > -493 && Math.abs(x - z - 60) < 17 + 0.01 * (x + z + 467) ** 2)
      return 'paving'
    if (x > -310 && z > -311 && x + z > -493) return 'sea'

    if (z > -159) {
      const r = (x + 345.5) ** 2 + (z + 159) ** 2
      if (r > 35.5 ** 2) return 'sea'
      return r > 25 ** 2 && (x < -345 || z > -144) ? 'sand' : 'paving'
    }
    if (x > 36) {
      const r = (x - 36) ** 2 + (z + 346) ** 2
      if (r > 35 ** 2) return 'sea'
      return r > 24 ** 2 && (z < -346 || x > 53) ? 'sand' : 'paving'
    }
    const r = Math.max(0, -278 - x) ** 2 + Math.max(0, -278 - z) ** 2
    if (r > 103 ** 2) return 'sea'
    if (r > 92 ** 2) return 'sand'

    // Two paths across the common: from the baths down to the landing
    // and from the apartments to the public hall on the seaward drive.
    const along = x - z + 22,
      acrossPark = x + z + 590
    if (
      along ** 2 + 3 * acrossPark ** 2 < 84 ** 2 &&
      Math.abs(along) > 3 &&
      Math.abs(acrossPark) > 3
    )
      return 'earth'
    return 'paving'
  }

  if (x > 260 && x < 313 && Math.abs(z + 56) < 14 + 0.01 * (x - 292) ** 2) return 'paving'
  if (x < 313 && z > -309 && x - z < 503) return 'sea'
  if (x < 194) {
    const r = (x - 194) ** 2 + (z + 343.5) ** 2
    if (r > 34.5 ** 2) return 'sea'
    return r > 24 ** 2 && (z < -343 || x < 177) ? 'sand' : 'paving'
  }
  if (z > -47) {
    const r = (x - 346.5) ** 2 + (z + 47) ** 2
    if (r > 33.5 ** 2) return 'sea'
    return r > 23 ** 2 && (x > 346 || z > -32) ? 'sand' : 'paving'
  }
  const r = Math.max(0, x - 240) ** 2 + Math.max(0, -238 - z) ** 2
  if (r > 140 ** 2) return 'sea'
  if (r > 127 ** 2) return 'sand'
  if (x > 237 && z < -240 && r > 110 ** 2) return 'earth'
  return 'paving'
}

// The two hard quays flare out between the bridges. Flat sections extend past
// both abutments; the last reach ends in a circular turning basin at the baths.
function shore(x: number, z: number): Shore {
  const north = -278 + Math.max(0, 80 - Math.abs(x)) * 0.1
  const west = -273 + Math.max(0, 38 - Math.abs(z + 10)) * 0.5
  const east = 271 - Math.max(0, 38 - Math.abs(z + 5)) * 0.5
  if (
    x < west ||
    x > east ||
    z < north ||
    z > 264 ||
    x + z < -441 ||
    x - z > 448 ||
    z - x > 433 ||
    x + z > 394
  )
    return keys(x, z)

  if (z > -126) {
    const neck = (Math.max(0, -83 - z) * 13) / 43
    const left = -2 + neck + Math.min(20, (Math.max(0, z + 27) * 20) / 87) - Math.max(0, z - 226)
    const right =
      76 - neck + Math.min(38, (Math.max(0, z + 30) * 38) / 87) + (Math.max(0, z - 125) * 41) / 55
    if (x > left && (x < right || z > 180)) return 'sea'
  } else if ((x - 37) ** 2 + (z + 126) ** 2 < 26 ** 2) return 'sea'

  // Pale beach wraps the two southern points and the north-facing hotel row.
  if (
    z < north + 8 ||
    x + z < -431 ||
    x - z > 441 ||
    z - x > 425 ||
    z > 254 ||
    (x > 135 && (x + z > 382 || z > 169))
  )
    return 'sand'
  if (
    (x < -221 && z > -121 && z < 20) ||
    (x > 230 && z > -57 && z < 24) ||
    (x > -16 && x < 18 && z > 116 && z < 195)
  )
    return 'asphalt'
  if (
    (x > -37 && x < 12 && z < -66 && z > -172) ||
    (z < -237 && Math.abs(x) < 34) ||
    (x < -228 && z < -170) ||
    (x > 234 && z < -176)
  )
    return 'earth'
  return 'paving'
}

function avenues(p: Plan): void {
  // Palm Boulevard, the old inland route, swings clear of the canal courts.
  p.road(-30, 238, -30, 110, 22)
  p.road(-30, 110, -38, 24, 22)
  p.road(-38, 24, -54, -56, 22)
  p.road(-54, -56, -54, -174, 22)
  p.road(-230, 110, -30, 110, 18)
  p.road(-30, 110, 234, 77, 18)
  p.road(-210, -56, 234, -56, 16)
  p.road(-210, -174, 217, -174, 16)

  // A continuous coast road runs from the Marlin forecourt around the north
  // point and back down the other shore to the beach club.
  p.road(-30, 238, -168, 238)
  p.road(-168, 238, -230, 184)
  p.road(-230, 184, -230, 24)
  p.road(-230, 24, -210, -56)
  p.road(-210, -56, -210, -174)
  p.road(-210, -174, -162, -222)
  p.road(-162, -222, -78, -236)
  p.road(-78, -236, 108, -236)
  p.road(108, -236, 170, -221)
  p.road(170, -221, 217, -174)
  p.road(217, -174, 234, -124)
  p.road(234, -124, 234, 124)
  p.road(234, 124, 203, 155)
  p.road(203, 155, 170, 155)

  p.road(-230, 184, -30, 184)
  p.road(-230, 24, -38, 24)
  p.road(-168, 238, -168, 24, 16)
  p.road(-168, 24, -150, -56, 16)
  p.road(-150, -56, -144, -174, 16)
  p.road(-102, 238, -102, 24, 12)
  p.road(-210, -115, -54, -115, 12)
  p.road(-92, -115, -92, -174, 12)
  p.road(-92, -174, -78, -236, 12)

  p.road(170, 155, 170, 24, 18)
  p.road(170, 24, 128, -56, 18)
  p.road(128, -56, 112, -124, 18)
  p.road(112, -124, 112, -174, 18)
  p.road(112, -174, 108, -236, 14)
  p.road(170, 24, 234, 24)
  p.road(112, -124, 234, -124)
  p.road(185, -56, 185, -124, 12)
}

function marlin(p: Plan): void {
  // The low annex preserves the 18 m court across the service street.
  // The main tower is across the water on the east bank.
  p.site('hotel', -78, 147, 5, 5, 8)
  p.site('garage', -126, 147, 5, 5, 6)
  p.mark('pool', -52, 148, across)
  p.mark('pavilion', -151, 143, across)
  p.site('condo', -78, 211, 5, 4, 7)
  p.site('condo', -123, 211, 4, 5, 10)
  p.mark('pool', -148, 204)
  p.mark('market', -183, 199)
  p.mark('pavilion', -123, 251)
  p.mark('market', -63, 251)

  // Low roofs frame the near side of the mouth span, never the skyline.
  p.site('office', -1, 211, 3, 4, 4)
  p.site('garage', -1, 153, 4, 6, 4)
  p.mark('pump', -2, 184)
  p.mark('market', -2, 127, mouth)
  p.site('condo', -9, 62, 3, 4, 5)
  p.mark('pool', -1, 84, mouth)
  p.mark('pavilion', -5, 38)

  // The two inner courts face opposite ways. The east one opens onto the
  // boulevard; the west one has a recessed entrance off the cross street.
  p.site('condo', -83, 75, 3, 6, 4)
  p.site('office', -79, 44, 4, 3, 6)
  p.mark('market', -57, 46, across)
  p.mark('pool', -61, 68, across)
  p.site('hotel', -133, 46, 5, 3, 8, 0.04)
  p.mark('pool', -131.5, 73, across)
  p.mark('pavilion', -128, 94)
}

function westBank(p: Plan): void {
  // The outer apartments turn their backs to the fuel pier. Break through
  // the garage or come around the long way past the pump house.
  p.site('office', -199, 135, 5, 3, 13)
  p.mark('pavilion', -185, 160, across)
  p.site('condo', -252, 148, 4, 4, 4)
  p.mark('pool', -250, 168)
  p.site('condo', -204, 84, 5, 4, 3)
  p.site('garage', -200, 48, 6, 4, 5)
  p.site('office', -253, 86, 4, 5, 7, -0.08)
  p.site('condo', -250, 46, 3, 3, 3)
  p.mark('market', -253, 62)
  p.mark('market', -182, 83, across)
  p.site('station', -185, -17, 5, 4, 4, 0.22, 'west')
  p.mark('pump', -199, 7, 0.22)
  p.mark('tank', -240, -12)
  p.mark('tank', -244, -28)
  p.mark('tank', -258, -40)
  p.mark('container', -245, 5)
  p.mark('pump', -231, -43, 0.22)
  p.site('hall', -242, -94, 6, 4, 4)
  p.mark('crane', -264, -69, across)
  p.mark('container', -240, -72)
  p.mark('container', -240, -66)
  p.mark('container', -226, -71, across)
  p.mark('tank', -246, -53)
  p.mark('tank', -232, -56)
  p.site('condo', -241, -144, 5, 6, 8)
  p.mark('pool', -263, -147, across)

  // A fan of low frontages turns the corner of the boulevard. Leave the
  // long view up the canal to the one tall hotel at the inner crossing.
  p.site('office', -80, -13, 5, 3, 9, -0.17)
  p.site('condo', -124, -16, 4, 6, 4, 0.22)
  p.mark('pool', -106, 8, 0.22)
  p.site('garage', -84, -36, 5, 3, 3)
  p.site('condo', -18, -12, 3, 6, 3, -0.1)
  p.mark('market', -19, -40)
  p.site('office', -180, -85, 6, 5, 7, 0.05)
  p.site('condo', -128, -89, 3, 5, 4)
  p.site('hotel', -84, -87, 5, 5, 23)
  p.site('office', -166, -147, 3, 5, 17, 0.05)
  p.mark('market', -190, -130)
  p.site('office', -118, -143, 4, 5, 8)
  p.site('condo', -76, -144, 3, 5, 6)
}

function baths(p: Plan): void {
  // Public pools and the open lawn on the inside of the bend. There is a
  // land route between the two shores even after both crossings go down.
  p.mark('pavilion', -24, -82)
  p.mark('pool', -26, -104, across)
  p.mark('pool', -27, -127, across)
  p.site('condo', -5, -137, 3, 6, 6, 0.08)
  p.mark('market', 31, -160)
  p.mark('pavilion', 51, -160)
  p.site('station', 36, -204, 5, 5, 4, 0, 'repeater')
  p.mark('pavilion', 1, -207)
  p.mark('market', -18, -199)
  p.site('garage', -155, -196, 4, 3, 5)
  p.site('office', -122, -205, 5, 5, 12, -0.1)
  p.site('condo', -56, -205, 5, 5, 12, 0.06)
  p.site('hall', 75, -216, 5, 3, 3)
  p.mark('pavilion', 68, -194)
  p.site('garage', 140, -201, 4, 5, 6, 0.1)
  p.site('condo', 166, -195, 3, 3, 9, 0.2)

  const westTurn = -Math.atan(1 / 6)
  const eastTurn = Math.atan(15 / 62)
  p.site('hotel', -139, -252, 5, 4, 10, westTurn)
  p.site('condo', -98, -257, 5, 3, 3, westTurn)
  p.site('office', -55, -257, 6, 3, 4)
  p.mark('pavilion', -26, -257)
  p.mark('market', -7, -257)
  p.mark('pavilion', 16, -257)
  p.site('office', 51, -258, 6, 3, 11)
  p.site('condo', 99, -258, 6, 3, 3)
  p.site('condo', 149, -252, 5, 4, 5, eastTurn)
  p.site('hotel', 205, -219, 4, 4, 17, Math.PI / 4)
  p.mark('pool', 225, -195, Math.PI / 4)
}

function eastBank(p: Plan): void {
  // Yachtsmen's club, a low beach crescent and the taller, oblique hotel
  // screening the eastern resonator across the mouth from the Marlin.
  p.site('hotel', 141, 53, 6, 5, 20, mouth)
  p.site('office', 201, 53, 6, 4, 6, mouth)
  p.site('garage', 143, 120, 4, 5, 4)
  p.site('hotel', 202, 113, 5, 5, 11, mouth)
  p.mark('pool', 151, 146)
  p.mark('pool', 191, 139)
  p.mark('pavilion', 185, 168)
  p.mark('market', 250, 116, across)
  p.site('condo', 253, 56, 3, 4, 6)
  p.mark('pool', 254, 83)
  p.mark('market', 253, 100)

  p.site('station', 205, -16, 5, 5, 4, 0, 'east')
  p.site('garage', 175, -27, 4, 4, 6)
  p.mark('pump', 204, 10)
  p.mark('tank', 248, 9)
  p.mark('tank', 249, -22)
  p.mark('container', 249, -37, across)
  p.mark('market', 180, 6)

  // The suites turn away from the main tower to follow the canal. The
  // swimming club steps out in front, with a 3.6 m service alley between.
  p.site('condo', 108, -25, 4, 4, 5, -0.28)
  p.site('hotel', 137.25, 15.25, 4, 5, 9, canal)
  p.mark('pool', 126.5, -6, canal)

  p.site('condo', 97, -88, 3, 5, 8)
  p.site('office', 144, -90, 3, 5, 7, -0.06)
  p.mark('pavilion', 167, -107)
  p.site('garage', 210, -92, 4, 6, 5)
  p.site('condo', 254, -112, 3, 5, 9)
  p.mark('pavilion', 253, -80)
  p.site('office', 249, -154, 4, 5, 10, -0.33)
  p.site('condo', 89, -142, 4, 6, 13, -0.1)
  p.site('office', 144, -149, 6, 4, 15)
  p.site('condo', 190, -148, 5, 4, 7)
  p.mark('pump', 212, -149, across)
}

// Survey the returns separately from the main addresses. Each has its own
// footings and leaves a passage beside the taller block, not a shared slab.
function wings(p: Plan): void {
  // Beach arcade, slip office and the three arms around the pool gardens.
  p.site('office', -147, 221, 3, 2, 3)
  p.site('office', 8, 65, 2, 3, 2)
  p.site('office', -61, 89, 3, 2, 2, -0.08)
  p.site('condo', -148, 78, 3, 6, 4)
  p.site('office', -118, 74, 2, 4, 3)

  // The west promenade steps down to the boathouse. Farther inland the
  // shallow parking decks sit on the service side, away from Palm Boulevard.
  p.site('condo', -207, 160, 4, 4, 4)
  p.site('hall', -254, 127, 4, 2, 2)
  p.site('condo', -77, 8, 4, 2, 3)
  p.site('garage', -109, -84, 2, 4, 3)
  p.site('garage', -190, -151, 3, 4, 4)

  // Municipal court and the lower pair looking down over the turning basin.
  p.site('office', 91, -194, 3, 3, 7)
  p.site('condo', 166, -83, 3, 4, 4)
  p.site('office', 68, -152, 2, 3, 3)

  // The lap pool is on the fourth-floor plates, not a ground fixture
  // embedded in the hotel. Guests look straight down onto the slips.
  p.site('hotel', 111.25, 17, 3, 6, 4, canal)

  // Open galleries turn across the ends of the two west-bank courts.
  // One bay deep leaves a through passage behind the shops as well as
  // the pavement in front. Keep both ends of the pool walks accessible.
  p.site('hotel', -68.5, 169, 6, 1, 2)
  p.site('hotel', -128.5, 10, 4, 1, 2)

  // The baths step down from the apartments to the water. Leave the
  // garden open to Palm Boulevard and the boat landing clear to the south.
  p.site('hotel', -11, -103, 2, 4, 3)
  p.site('office', -29, -149, 3, 2, 2)

  // On the north point the gallery runs across the slope of the beach,
  // between the diagonal hotel and its pool rather than along the road.
  p.site('hotel', 218, -206, 4, 1, 2, -Math.PI / 4)
}

function marina(p: Plan): void {
  // Double-loaded fingers on the long quay. Leave a clear ferry lane out
  // to the south; only shallow-draft pleasure craft berth above the span.
  for (const z of [134, 157, 180, 203]) {
    p.mark('dock', 28.5, z)
    p.mark('yacht', 28, z - 6, Math.PI)
    if (z !== 180) p.mark('yacht', 30, z + 6)
  }
  p.mark('dock', 46.5, 157)
  p.mark('yacht', 46, 151, Math.PI)
  p.mark('yacht', 47, 163)
  p.mark('dock', 103.5, 117, Math.PI)
  p.mark('yacht', 104, 123)
  p.mark('ferry', 72, 186, -1.42)
  p.mark('tug', 91, 142, 1.22)
  p.mark('yacht', 126, 177, 0.6)
  p.mark('ferry', 236, 208, 0.31)
  p.mark('tug', 117, 253, -0.38)

  p.mark('dock', 28.5, 74)
  p.mark('yacht', 29, 68)
  p.mark('yacht', 29, 80, Math.PI)
  p.mark('dock', 102, 65, Math.PI)
  p.mark('yacht', 102, 71)
  p.mark('yacht', 98, 59, Math.PI)
  p.mark('dock', 87, 23, Math.PI - 0.41)
  p.mark('yacht', 87, 17, -0.41)
  p.mark('yacht', 58, 40, -1.24)
  p.mark('dock', 13, -10, -0.22)
  p.mark('yacht', 12, -16, -0.22)
  p.mark('yacht', 15, -4, Math.PI - 0.22)
  p.mark('dock', 65.5, -29, Math.PI)
  p.mark('yacht', 65, -35)
  p.mark('dock', 9, -80)
  p.mark('yacht', 11, -86, Math.PI)
  p.mark('yacht', 10, -74)
  p.mark('dock', 37, -141, across)
  p.mark('yacht', 31, -140, -across)
  p.mark('yacht', 43, -140, across)
  p.mark('yacht', 54, -97, 1.22)

  // The outer run serves the west service yard, not the hotel slips.
  p.mark('dock', -276, -99, across)
  p.mark('dock', -276, -81, across)
  p.mark('ferry', -285, -92, across)
  p.mark('tug', -276, -31, -1.38)
  p.mark('yacht', -203, 249, 0.82)
  p.mark('yacht', -153, 280, -0.15)
  p.mark('tug', 105, -285, 0.07)
  p.mark('dock', 280.5, 80, 0)
  p.mark('yacht', 281, 86, Math.PI)
}

// The bridge carries the old cross-town road right to the boathouse.
// Leave seven metres of bearing on each bank before the open cut.
function gardenKey(p: Plan): void {
  p.road(-210, -174, -345, -174, 16)
  p.span(-290, -174, 9, 3)
  p.road(-345, -174, -345, -264, 16)
  p.road(-345, -264, -335, -304, 16)
  p.road(-335, -304, -305, -338, 16)
  p.road(-305, -338, -259, -354, 16)
  p.road(-259, -354, -192, -356, 16)

  // A second exit from the common meets the old coast road at right
  // angles. Both halves of the diagonal promenade survive a lost span.
  p.road(-162, -222, -230, -290)
  p.road(-345, -214, -306, -214, 12)
  p.road(-306, -214, -197, -323, 12)
  p.road(-197, -323, -192, -356, 12)

  p.site('hall', -345, -151, 4, 3, 3)
  p.site('condo', -365, -204, 3, 5, 4)
  p.site('condo', -366, -254, 3, 5, 3)
  p.site('office', -328, -194, 2, 3, 2)
  p.site('condo', -318, -244, 4, 4, 4, 0.1)
  p.site('hall', -272, -327, 6, 3, 3, -0.25)
  p.site('condo', -233, -334, 3, 3, 4, -0.1)
  p.site('office', -280, -280, 4, 2, 2, -diagonal)
  p.mark('pavilion', -321, -294, -0.32)
  p.mark('pool', -302, -306, -0.32)
  p.mark('dock', -299.5, -157)
  p.mark('yacht', -299, -151, Math.PI)
  p.mark('dock', -254, -224, diagonal)
  p.mark('yacht', -250, -229, diagonal)
}

function strand(p: Plan): void {
  // Three short hotel blocks between a beach drive and the back street
  // serving the slips. The last one splits into two shallow courts.
  p.road(-192, -356, -116, -360)
  p.road(-116, -360, -38, -360)
  p.road(-38, -360, 36, -354)
  p.road(-197, -323, -116, -322, 12)
  p.road(-116, -322, 36, -322, 12)
  p.road(-116, -360, -116, -322, 12)
  p.road(-38, -360, -38, -322, 12)
  p.road(36, -354, 36, -322, 12)
  p.site('hotel', -149, -340, 6, 3, 8, -0.05)
  p.mark('market', -180, -341, across)
  p.site('hotel', -76, -342, 5, 3, 11)
  p.mark('pool', -51, -342, across)
  p.site('hotel', -9, -339, 4, 2, 4, 0.08)
  p.site('condo', 16, -339, 2, 3, 3)
  p.mark('pavilion', 51, -337, across)
  p.mark('dock', -65, -300.5, across)
  p.mark('yacht', -71, -301, -across)
  p.mark('dock', 17, -300.5, across)
  p.mark('yacht', 23, -301, across)
}

function crescent(p: Plan): void {
  // Beyond the tank yard the road swings around one undivided resort.
  // The return follows the hard bank instead of cutting across the pool.
  p.road(234, -56, 343, -56, 16)
  p.road(343, -56, 343, -180, 16)
  p.road(343, -180, 339, -242)
  p.road(339, -242, 309, -301)
  p.road(309, -301, 260, -335)
  p.road(260, -335, 202, -343)
  p.road(202, -343, 218, -311, 12)
  p.road(218, -311, 304, -225, 12)
  p.road(304, -225, 343, -180, 12)

  p.site('hotel', 282, -278, 6, 3, 8, diagonal)
  p.site('hotel', 261, -307, 4, 3, 3, diagonal)
  p.mark('pool', 309, -254, diagonal)
  p.site('condo', 361, -217, 3, 5, 5, -0.07)
  p.site('condo', 324, -131, 2, 6, 5)
  p.site('hotel', 363, -93, 3, 5, 5)
  p.site('hall', 347, -34, 4, 2, 2)
  p.site('office', 179, -342, 3, 4, 3, -0.1)
  p.mark('dock', 302.5, -131, Math.PI)
  p.mark('yacht', 302, -125)
  p.mark('dock', 302.5, -93, Math.PI)
  p.mark('yacht', 302, -99, Math.PI)
  p.mark('dock', 258, -230, Math.PI - diagonal)
  p.mark('yacht', 262, -226, -diagonal)
}

export function design(p: Plan): void {
  // Split the gap between the condo and office with both foreknuckles clear.
  p.start(-37, 220)
  p.shore = shore
  avenues(p)
  marlin(p)
  westBank(p)
  baths(p)
  eastBank(p)
  // Road and span share the same axis, including the skew at the mouth.
  p.span(66, 98, 18, 4, mouth)
  p.span(37, -56, 15, 4)
  wings(p)
  marina(p)
  gardenKey(p)
  strand(p)
  crescent(p)
}
