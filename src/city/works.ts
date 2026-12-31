import { gateWidth, gateX, gateZ } from './drydock'
import { crossings, northStop, railX, southStop } from './freight-line'
import type { Landmark, Plan, Shore } from './plan'

const north = -Math.PI / 2
const west = Math.PI

// Survey stations, not extra segments: the two ramps share one through road.
export const craneRoad = { x: -132, width: 18, north: 34, south: 128, mouth: 1.5 * gateWidth }

// The back channel keeps its old banks through the second crossing, then
// bells out into a ship berth. The east hook stops short of the tanker
// quay: its service slip still opens south past the original tug.
function terminal(x: number, z: number): Shore {
  if (x < -246 || x > 380 || z > 135) return 'sea'
  if (z < -380 + Math.max(0, (-200 - x) * 0.75, (x - 234) * 0.86)) return 'sea'
  if (z < -268) {
    if (x < -184 && z > -268 + (x + 184) * 0.4) return 'sea'
    if (x > -120 && x < -102 && z < -345) return 'sea'
    if (x > 9 && x < 39 + Math.max(0, Math.min(24, -322 - z))) return 'sea'
  }
  if (z > -152) {
    if (x < 288 || (x > 348 && z > -39 && z < 7)) return 'sea'
    if (z > 135 - Math.max(0, (314 - x) * 1.1, (x - 355) * 0.8)) return 'sea'
  }

  // Ballast pockets between the hardstands. Taper the two concrete
  // inspection islands back to asphalt where the lorry streams meet.
  if (x > -49 && x < -40 && z < -320 && z > -374) return 'earth'
  if (x > 298 && x < 306 && z > -146 && z < -88) return 'earth'
  if (x > 112 && x < 282 && z > -340 && z < -268) {
    const across = Math.abs(z + 304)
    return across > 10 && across < Math.min(28, (x - 112) * 0.9, (282 - x) * 0.9)
      ? 'paving'
      : 'asphalt'
  }
  if (x > 90 && x < 256 && z > -268) return 'asphalt'
  return 'paving'
}

// Flooded graving docks cut into the west mole; two much narrower fingers
// project south around the slip between the bonded store and the sheds.
function yard(x: number, z: number, slip = true): Shore {
  if (x > 256 || z < -268 || (x > 90 && z < -268 + (x - 90) * 0.78)) return terminal(x, z)
  if (x < -268 || z > 264 || z < -268 + (-184 - x) * 0.68) return 'sea'
  if (x < -178 && z > -25 && z < 10) return 'sea'
  if (z > 56 && z < 94) {
    // Return solid quay past both jambs. Leave five metres of clear water
    // off the tug's stern even at the projecting south shoulder.
    const bank = Math.abs(z - gateZ) >= craneRoad.mouth
    if (x < (slip ? gateX - (bank ? 3 : 0) : -152)) return 'sea'
  }
  if (x < -216) {
    if (z > Math.min(147, 147 + (x + 246) * 0.5)) return 'sea'
  } else if (x < -166) {
    if (z > 226) return 'sea'
  } else if (x < -140) {
    if (z > 185) return 'sea'
  } else if (x < -99 && z > 249) return 'sea'

  // Leave a full bay of abutment at each end of both bridges. The tidal
  // cut follows the rail siding; the much wider bunker basin opens east.
  if (z < -157 && x > 9 && x < 39) return 'sea'
  if (z > 25) {
    // A reclaimed continuous quay outboard of the tanker road. Both truck
    // cross-streets feed the apron without cutting through its crane line.
    const fill = Math.max(0, Math.min(26, (z - 108) * 1.3, (220 - z) * 1.3))
    if (x > 124 + fill || (x > 66 && z < 67) || z > 264 - (x - 90) * 0.85) return 'sea'
  } else if (x > 200 + (25 - z) * 0.86) return 'sea'

  if (z < -92) {
    if (x > -13 && x < 9 && z > -223) {
      // Bound subgrade under the north cutting. Include the last raster
      // triangle on either shoulder: exposed soil strips ground coatings.
      return z >= northStop - 4 && Math.abs(x - railX(z)) < 3.9 ? 'asphalt' : 'earth'
    }
    if (x < -42 || x > 174 || z < -231) return 'paving'
  }
  if (x < -44 && x > -132 && z > -92 && z < 34) return 'paving'
  if (x > 104 && z < -9) return 'paving'
  // Reinforced stacking pads take multiple tiers; the asphalt marshalling
  // lanes outside them take single loads and trailers only.
  if (x > 107 && z > 117) {
    if (x < 137 && ((z > 160 && x > 127) || (z > 188 && z < 207))) return 'asphalt'
    return 'paving'
  }
  if (x > 53 && x < 86 && z > 137 && z < 235) {
    if (z > 207 && x > 68 && x < 74) return 'asphalt'
    return 'paving'
  }
  if (z > 210 && ((x > -40 && x < -25 && z < 251) || (x > 15 && x < 25 && z < 237))) return 'paving'
  if (x < -147 && z > 10) return 'paving'
  if (x > 7 && x < 26 && z < 24 && z > -80) return 'paving'
  if (z > 128 && x < -44) return 'paving'
  return 'asphalt'
}

function roads(p: Plan): void {
  // Freight Avenue, the exposed west crane road and the east tanker route.
  // Run the latter unbroken through both landings of the bunker bridge.
  p.road(40, 230, 40, -92, 24)
  p.road(-44, 198, -44, -92, 14)
  p.road(craneRoad.x, 152, craneRoad.x, -159, craneRoad.width)
  p.road(97, 243, 97, -148, 18)
  p.span(97, 46, 9, 4, north)

  p.road(craneRoad.x, 152, -44, 198, 16)
  p.road(-44, 198, 97, 198, 18)
  p.road(40, 230, 66, 243, 14)
  p.road(66, 243, 97, 243, 14)
  p.road(-206, craneRoad.south, 97, craneRoad.south, 16)
  p.road(-206, craneRoad.south, -206, 170, 12)
  p.road(-206, 170, -192, 182, 12)
  p.road(-192, 182, -173, 182, 12)
  p.road(craneRoad.x, craneRoad.north, 40, craneRoad.north, 16)
  p.road(craneRoad.x, -36, 40, -36, 12)

  // The station-to-station cross haul stays usable after either deck falls.
  p.road(-234, -92, 226, -92, 22)
  p.road(97, -9, 188, -9, 18)
  p.road(188, -9, 226, -40, 18)
  p.road(226, -40, 226, -92, 18)

  // The old town winds around the diverging truck approaches. Their return
  // loop crosses the cut behind the repeater, not its loading tracks.
  p.road(-44, -92, -73, -231, 18)
  p.road(40, -92, 77, -231, 18)
  p.road(-146, -231, 77, -231, 14)
  p.span(24, -231, 7, 3)
  p.road(-234, -92, -234, -142, 14)
  p.road(-234, -142, -206, -194, 14)
  p.road(-206, -194, -146, -231, 14)
  p.road(craneRoad.x, -159, -146, -231, 14)
  p.road(-234, -142, -44 - (79 * 29) / 139, -171, 14)
  p.road(77, -231, 146, -206, 14)
  p.road(146, -206, 218, -138, 14)
  p.road(218, -138, 226, -92, 14)
  p.road(97, -148, 129, -206 - (17 * 25) / 69, 12)
}

// Keep the same surveyed footprints for a loaded slot, an empty frame and
// a truck-length set-down box. Even a vacant box needs a clear approach.
export interface Freight extends Landmark {
  duty?: 'bonded' | 'frame' | 'reefer' | 'bay' | 'lift' | 'train' | 'through'
  turn?: number
}

function freight(
  p: Plan,
  x: number,
  z: number,
  yaw: number,
  duty: NonNullable<Freight['duty']>,
  turn = 0,
): void {
  p.mark(duty === 'train' || duty === 'through' ? 'rail' : 'container', x, z, yaw)
  const slot: Freight = p.landmarks[p.landmarks.length - 1]
  slot.duty = duty
  if (turn) slot.turn = turn
}

// Rotate the entire pad about its centre, including the pitch between rows.
// Keep 0.45 m between forty-foot slots and turn the trucks at the row ends.
function stacks(
  p: Plan,
  x: number,
  z: number,
  rows: number,
  length: number,
  yaw = 0,
  pitch = 3.05,
  bonded = false,
): void {
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  for (let row = 0; row < rows; row++) {
    const v = (row - (rows - 1) / 2) * pitch
    for (let i = 0; i < length; i++) {
      const u = (i - (length - 1) / 2) * 12.45
      const px = x + c * u - s * v,
        pz = z + s * u + c * v
      if (bonded) freight(p, px, pz, yaw, 'bonded')
      else p.mark('container', px, pz, yaw)
    }
  }
}

function berths(p: Plan): void {
  // Staggered roofline falls away from the near elevator towards the slip.
  p.site('plant', -52, 230, 3, 6, 7)
  p.site('hall', -74, 234, 2, 5, 3)
  p.site('hall', -98, 228, 4, 6, 4)
  p.site('hall', -124, 222, 3, 7, 3)
  // One continuous 78 m bonded store follows the diagonal crane road.
  // Its two-bay trusses face the shorter receiving shed across the street.
  const angle = Math.atan2(46, 88)
  p.site('hall', -99, 190, 13, 2, 4, angle)
  p.site('hall', -84, 154, 7, 2, 5, angle)
  p.site('plant', -176, 157, 5, 5, 7)
  p.site('hall', -191, 205, 6, 4, 4)
  p.mark('crane', -149, 165, Math.PI / 2)
  p.mark('dock', -144, 213, north)
  p.mark('tug', -154, 211, north)
  p.mark('tug', -228, 177, 1.3)
  // Outbound forties and a skeletal return lane, flanking the open throat
  // of the mole. Leave the turn inside the crane foot and off the quay cap.
  stacks(p, -32, 231, 4, 3, -north, 3.05, true)
  freight(p, -21.5, 216, north, 'frame')
  freight(p, -21.5, 228.5, north, 'reefer')
  freight(p, -21.5, 241, north, 'bay', 8)
  stacks(p, 20, 223.5, 3, 2, -north, 3.05, true)
  freight(p, 18, 244, -north, 'frame')
  freight(p, 22.5, 244, -north, 'frame')
  p.mark('crane', -30, 257, Math.PI / 2)
  p.mark('dock', -45, 268)
  p.mark('tug', -43, 278, 0.1)

  // Entry looks over the weigh house to the loading road and a long, low yard.
  p.site('silo', -24, 173, 3, 4, 11)
  p.site('plant', -24, 149, 3, 3, 13)
  p.site('hall', 10, 151, 4, 3, 3, -0.09)
  for (const z of [151, 175]) freight(p, -10.5, z, north, 'through')
  stacks(p, 8, 176, 3, 2, 0.15, 4.2)
  // The crossing splits a single freight apron. Back trailers into the
  // long transfer store; keep a clear throat between the two staging banks.
  p.site('silo', 120, 144.5, 2, 5, 7)
  p.site('hall', 61.5, 163, 2, 8, 3)
  for (const z of [142, 148, 178, 184]) freight(p, 75.3, z, west, 'reefer')
  freight(p, 75.3, 154, west, 'frame')
  freight(p, 74.8, 166, west, 'bay', -5.5)
  freight(p, 86.3, 177.5, north, 'bay')
  stacks(p, 61.5, 222.5, 4, 2, -north, 3.05, true)
  stacks(p, 79.5, 222.5, 3, 2, -north, 3.05, true)
  freight(p, 71, 216.25, north, 'bay')
  freight(p, 71, 228.75, north, 'frame')

  // The load-out gallery turns seaward at the last pair of bins. Its
  // suspended spout reaches the feeder's centre hatch between the cranes.
  for (const z of [130, 154]) p.mark('rail', 110.5, z, north)
  freight(p, 110.5, 178, north, 'train')
  p.mark('rail', 138, 156.5)
  stacks(p, 130.5, 136, 2, 2, north)
  // Stop the siding before the cross street. The quay tractor runs down
  // the inside of the crane line and sweeps round the end of the pad into
  // the open east arm of the junction, without ever crossing a rail.
  stacks(p, 120.5, 174, 4, 2, -north, 3.05, true)
  freight(p, 131.5, 166, north, 'lift')
  freight(p, 131.5, 178.5, north, 'bay')
  freight(p, 112, 198, west, 'bay', 13.5)
  p.mark('crane', 142, 137, 0.17)
  p.mark('crane', 142, 166)
  p.mark('crane', 142, 194, -0.12)
  p.mark('dock', 154, 151, north)
  p.mark('dock', 154, 169, north)
  p.mark('ferry', 162, 160, north)
  p.mark('tug', 171, 190, -1.24)
  p.mark('tug', 138, 92, north)
  p.mark('crane', 115, 222, 0.3)

  // A westward drop cuts across the main artery. The shorter fall south
  // hits the transfer rack, level with the trucks approaching the span.
  p.site('gantry', 69, 93, 4, 4, 10)
  p.mark('pump', 69, 113)
  for (const z of [82, 97, 112]) p.mark('tank', 115, z)
  p.mark('crane', 58, 49)
  p.mark('dock', 70, 46, north)
  p.mark('tug', 146, 51, 0.1)
  p.mark('ferry', 206, 43, -0.13)
}

function gravingDocks(p: Plan): void {
  p.site('hall', -240, 118, 5, 5, 6)
  p.mark('crane', -201, 103, north)
  p.mark('crane', -161, 103, north)
  stacks(p, -185, 114.5, 2, 5, 0.018)
  p.mark('dock', -210, 90)
  p.mark('ferry', -216, 74)
  p.mark('tug', -169, 82, west)
  p.mark('tug', -254, 70, 0.18)

  // Ship repair between the two cuts. Rails run right past the doors of
  // the erection shed, with the crane on the inboard end of the berth.
  for (let x = -246; x <= -174; x += 24) {
    if (x === -222 || x === -198) freight(p, x, 16, 0, 'train')
    else p.mark('rail', x, 16)
  }
  p.site('gantry', -233, 32, 7, 3, 10)
  p.site('hall', -181, 32, 6, 3, 4)
  p.mark('crane', -151, 32, west)
  stacks(p, -233.5, 48.5, 3, 4, -0.052)
  stacks(p, -177.5, 48.5, 2, 2, 0.14)
  p.mark('dock', -224, -21)
  p.mark('ferry', -218, -8, west)
  p.mark('tug', -254, -1, 0.05)

  p.site('station', -206, -54, 6, 5, 4, 0, 'west')
  p.site('hall', -248, -54, 5, 6, 6)
  p.site('plant', -163, -60, 5, 5, 9)
  p.site('gantry', -165, -5, 3, 6, 11)
  p.mark('crane', -226, -32, Math.PI / 2)
  p.mark('crane', -185, -33, Math.PI / 2)
  stacks(p, -205, -76, 1, 3)
  p.mark('tug', -279, -60, north)
}

function freightYard(p: Plan): void {
  // The paired elevator banks mask the west coil from the sea wall.
  p.site('silo', -93, 103, 7, 4, 17)
  p.site('silo', -95, 74, 7, 4, 15)
  p.site('hall', -95, 52, 7, 2, 4)
  for (const z of [57, 81, 105]) {
    p.mark('rail', -119, z, north)
    p.mark('rail', -67.5, z, north)
  }
  for (const z of [54, 69, 84, 99, 114]) p.mark('tank', -60, z)
  p.site('gantry', -21, 66, 4, 3, 11)
  for (const z of [92, 108]) {
    p.mark('tank', -27, z)
    p.mark('tank', -12, z)
  }
  p.mark('pump', -20, 49)
  p.mark('pump', 17, 108, north)
  p.mark('pump', 17, 90, north)
  p.mark('tank', 17, 74)
  p.mark('tank', 17, 58)

  // Retain the old scale reservations, including the abandoned straight
  // under the reverse curve. Only one working road crosses the apron.
  for (const z of [106, 82, 58, 11, -13, -61]) freight(p, 3, z, north, 'through')
  stacks(p, 16.5, -5, 4, 3, north - 0.15)
  stacks(p, 17, -64, 3, 2, north + 0.14)
  p.site('plant', -18, 0, 5, 7, 9)
  p.site('office', -19, -61, 5, 5, 18)
  p.site('garage', -65, -9, 3, 5, 6)
  p.mark('market', -65, 16)
  p.site('office', -102, -61, 5, 5, 21)
  p.site('condo', -67, -61, 4, 5, 12)
}

function tankFarm(p: Plan): void {
  p.site('plant', 69, -58, 4, 6, 9)
  p.site('silo', 69, -9, 4, 7, 13)
  p.site('silo', 120, -50, 3, 8, 14)
  p.site('silo', 144, -52, 4, 7, 16)
  p.site('gantry', 178, -54, 4, 7, 11)
  p.mark('pump', 175, -26)
  for (const z of [-69, -55]) {
    p.mark('tank', 199, z)
    p.mark('tank', 213, z)
  }
  p.mark('tank', 199, -41)
  p.mark('crane', 123, 12, Math.PI / 2)
  p.site('gantry', 149, 11, 4, 3, 10)
  p.mark('tank', 172, 11)
  p.mark('tank', 186, 11)
  p.site('hall', 244, -71, 3, 3, 5)
  p.mark('dock', 260, -106, north)
  p.mark('tug', 269, -106, north)

  p.site('station', 194, -120, 5, 4, 5, 0, 'east')
  p.site('plant', 143, -163, 6, 4, 10, 0.23)
  p.site('garage', 242, -126, 3, 4, 7, 0.12)
  for (const x of [118, 133, 148, 163]) {
    p.mark('tank', x, -116)
    p.mark('tank', x, -132)
  }
  p.mark('pump', 174, -138, north)
}

function railCut(p: Plan): void {
  p.site('station', -32, -197, 5, 4, 4, 0, 'repeater')
  p.site('plant', -26, -130, 4, 6, 12)
  for (let z = -118; z >= -190; z -= 24) {
    freight(p, 2, z, north, 'through')
    p.mark('rail', -7, z, north)
  }
  stacks(p, -40, -166, 3, 1, -0.1)
  p.mark('crane', -24, -164)
  p.mark('dock', 13, -183, north)
  p.mark('tug', 24, -189, north)
  p.site('hall', -13, -253, 5, 3, 5)
  p.site('plant', -54, -253, 5, 3, 8)
  p.site('hall', -112, -253, 8, 3, 4)
  p.site('hall', 68, -252, 5, 2, 4)
  p.site('office', 74, -122, 3, 5, 16, 0.23)
  p.site('hall', 81, -164, 3, 5, 6, 0.3)
  p.site('garage', 95, -198, 4, 4, 9, 0.38)
}

function exchange(p: Plan): void {
  // On the inland side of the rail fan the street walls turn with the old
  // shoreline; the highest pair bookends the inland approach from the port.
  p.site('spire', -104, -126, 5, 5, 31, -0.12)
  p.site('garage', -75, -128, 3, 4, 9)
  p.site('office', -162, -128, 5, 5, 19, -0.12)
  p.site('condo', -203, -124, 5, 4, 11, -0.12)
  p.site('office', -117, -198, 4, 6, 24, -0.19)
  p.site('hotel', -87, -195, 3, 4, 13, -0.2)
  p.site('condo', -173, -182, 6, 4, 14, -0.32)
  p.site('plant', -252, -124, 3, 5, 10)
  p.site('hall', -249, -178, 4, 7, 7)
  p.site('hotel', -210, -222, 5, 4, 15, -0.35)
  p.site('condo', -169, -246, 4, 3, 13, -0.35)
  p.mark('market', -254, -89, north)
  p.mark('dock', -272, -179, north)
  p.mark('ferry', -282, -176, north)
}

function crossHaul(p: Plan): void {
  // Out through the gap between the hotel block and the bonded sheds.
  // Loop around the heavy lift yard rather than reversing at the quay.
  p.road(-146, -231, -146, -277, 14)
  p.road(-146, -277, -209, -305, 16)
  p.road(-209, -305, -209, -342, 16)
  p.road(-209, -342, -177, -353, 16)
  p.road(-177, -353, -140, -353, 16)
  p.road(-140, -353, -113, -304, 16)
  p.road(-146, -277, -113, -304, 16)
  p.road(-113, -304, 112, -304, 16)
  p.span(24, -304, 7, 4)

  // A second way in from the old bridge landing. The diagonal runs
  // straight past the queues, serving the outer arm even with a deck out.
  p.road(77, -231, 112, -252, 14)
  p.road(112, -252, 112, -304, 16)
  p.road(112, -252, 211, -236, 18)
  p.road(211, -236, 280, -198, 18)
  p.road(280, -198, 346, -198, 18)

  // An 88 m gate fan. Two separate inspection runs peel off the express
  // lanes and rejoin beyond the scales; each takes a full convoy.
  p.road(112, -304, 282, -304, 22)
  for (const z of [-340, -268]) {
    p.road(112, -304, 152, z, 16)
    p.road(152, z, 242, z, 16)
    p.road(242, z, 282, -304, 16)
  }
  p.road(282, -304, 329, -270, 18)
  p.road(329, -270, 346, -215, 18)
  p.road(346, -215, 346, -76, 18)
  p.road(346, -76, 322, -29, 18)
  p.road(322, -29, 322, 68, 18)
  p.road(322, 68, 344, 112, 18)
}

function breakbulk(p: Plan): void {
  p.site('gantry', -181, -321, 3, 4, 7)
  p.site('hall', -153, -323, 3, 6, 4)
  p.site('hall', -173, -371, 8, 2, 4)
  p.mark('crane', -237, -320, west)
  p.mark('dock', -250, -320, north)

  // Rail-fed elevator. The transverse conveyor runs from the bin wall
  // to the lip between the cranes, above the feeder's open middle hold.
  p.site('hall', -64, -349, 4, 6, 4)
  p.site('silo', -27, -349, 4, 5, 10)
  for (const z of [-335, -359]) p.mark('rail', -44.5, z, north)
  stacks(p, -91, -341, 2, 3, north)
  p.mark('rail', -3, -352.5)
  for (const z of [-363, -335]) p.mark('crane', 1, z)
  p.mark('dock', 13, -348, -north)
  p.mark('ferry', 21, -349, north)

  // Stagger the scales and the paperwork shed so the three waiting
  // chassis back onto a wall without closing either inspection lane.
  p.site('gantry', 216, -323, 3, 2, 6)
  p.site('hall', 180, -285, 4, 2, 2)
  stacks(p, 199, -285, 3, 1, west, 4.2)
  p.site('hall', 96, -360, 7, 3, 3, 0.16)
  p.site('hall', 191, -363, 12, 3, 3)
  p.site('plant', 268, -238, 4, 4, 6, Math.atan2(38, 69))
  stacks(p, 302, -240, 2, 2, north + 0.3)

  // The loading track ends short of the bend. The road changes sides
  // around the notch, exposing the long shed on the seaward return.
  p.site('gantry', 365, -154, 2, 6, 6)
  p.site('hall', 315, -119, 3, 7, 4)
  for (const z of [-130, -106]) p.mark('rail', 302, z, north)
  p.site('gantry', 314, -82, 3, 3, 8)
  p.site('hall', 366, 49, 3, 10, 3)
  p.site('plant', 304, 84, 3, 3, 6)
  for (const z of [23, 48]) p.mark('crane', 296, z, west)
  // Across the return, one clear exchange line between the two portals
  // faces a vacant door in the shed. Stage empties on the following doors.
  freight(p, 307, 23, north, 'lift')
  freight(p, 307, 48, north, 'frame')
  freight(p, 307, 35, west, 'bay')
  freight(p, 337, 35, 0, 'bay')
  for (const z of [22, 28, 52, 58]) freight(p, 349.5, z, 0, z < 30 ? 'reefer' : 'frame')
  freight(p, 349.5, 35, 0, 'bay')
  freight(p, 349.5, 46, 0, 'bay', 7)
  p.mark('dock', 284, 35, north)
  p.mark('ferry', 276, 35, north)
}

// Between the old slots the surveyed X is monotone on each curve. Enclose
// both extremes in short reservations, including the overrun at each end.
function rightOfWay(p: Plan): void {
  for (let z = northStop - 2.5; z < southStop + 2.5; z += 6) {
    const end = Math.min(z + 6, southStop + 2.5)
    const x = railX(z),
      u = railX(end)
    p.reserve((x + u) / 2, (z + end) / 2, Math.abs(u - x) + 5.5, end - z)
  }
  for (const c of crossings)
    for (const side of [-1, 1])
      p.reserve(railX(c.z) + side * 6.8, c.z - side * (c.half + 0.8), 2.4, 2.4)
}

export function design(p: Plan): void {
  p.shore = p.options.scene === 'view' ? (x, z) => yard(x, z, false) : yard
  p.start(0, 244)
  p.site('office', -101, -4, 6, 6, 26, 0.1)
  roads(p)
  berths(p)
  gravingDocks(p)
  freightYard(p)
  tankFarm(p)
  railCut(p)
  rightOfWay(p)
  exchange(p)
  crossHaul(p)
  breakbulk(p)
}
