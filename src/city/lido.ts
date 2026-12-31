import { v3 } from '../core/math'
import type { V3 } from '../core/math'
import { TerrainGrid } from '../core/scene'
import type { Batch, WaterPlane } from '../core/scene'
import type { BuildingSpec, SceneOptions } from '../core/world'
import type { Fixture } from './dressing'
import { buildHarbor } from './harbor'
import { buildSkyline } from './skyline'
import { Gardens, layStreets, QUAY } from './streets'
import type { Road } from './streets'

export interface CityLayout {
  spawn: V3
  grid: TerrainGrid
  water: WaterPlane[]
  buildings: BuildingSpec[]
  scenery: Batch[]
  fixtures: Fixture[]
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number }
  roads: Road[]
}

export function createLido(options: SceneOptions, allocateId: () => number): CityLayout {
  // Reserve a skirt around the playable rectangle for fractures and debris. The
  // surrounding streets join the last samples at x = -126 and z = ±144.
  const roads: Road[] = []
  const grid = new TerrainGrid(-126, -144, 173, 193, 1.5, roads)
  const sea = { y: -2, color: 0x12516a, waves: 0.16 }
  const water: WaterPlane[] = []
  if (options.scene === 'view') {
    // No opposite bank in the lab. Tile out past the far frustum corners,
    // sharing whole edges so even the long strips meet without T-junctions.
    // A binary fraction keeps the last land samples dry even in float32.
    const extent = 16384
    const clearance = 1 / 128
    const xs = [-extent, grid.x - clearance, QUAY, extent]
    const zs = [-extent, grid.z - clearance, -grid.z + clearance, extent]
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        if (row === 1 && col === 1) continue
        water.push({
          ...sea,
          x: (xs[col] + xs[col + 1]) / 2,
          z: (zs[row] + zs[row + 1]) / 2,
          width: xs[col + 1] - xs[col],
          depth: zs[row + 1] - zs[row],
        })
      }
    }
  } else {
    // Channels separate the test blocks from the non-interactive city.
    water.push(
      { ...sea, x: QUAY + 3500, z: 0, width: 7000, depth: 14000 },
      { ...sea, x: -144.005, z: 0, width: 35.99, depth: 288 },
      { ...sea, x: -36, z: -162.005, width: 252, depth: 35.99 },
      { ...sea, x: -36, z: 162.005, width: 252, depth: 35.99 },
    )
  }
  const buildings: BuildingSpec[] = []
  const hotel = (x: number, z: number, baysX: number, baysZ: number, floors: number, yaw = 0) => {
    buildings.push({ id: allocateId(), x, z, baseY: 0, yaw, baysX, baysZ, floors })
  }
  // The service street between these two is the runout for a westward fall.
  hotel(17, -62, 5, 5, 20)
  hotel(-31, -62, 5, 5, 6)
  hotel(-78, -65, 5, 5, 11)
  hotel(-78, -2, 5, 4, 26)
  hotel(-34, 11, 4, 5, 10, -0.055)
  hotel(-71, 70, 3, 6, 8)
  hotel(-33, 73, 4, 5, 5)
  // Keep the central sightline open above the baths and waterfront annexes.
  hotel(24, 4, 3, 5, 4)
  hotel(25, 79, 3, 4, 3)
  hotel(72, 0, 3, 5, 3)
  hotel(72, 71, 3, 5, 5)

  const gardens = new Gardens(options.seed)
  const streets = layStreets(grid, roads, gardens)
  const harbor = buildHarbor(roads, gardens, options.seed)
  const outskirts = buildSkyline(grid, gardens, options.seed)
  return {
    spawn: v3(0, 0, 80),
    grid,
    water,
    buildings,
    scenery: [streets, harbor, gardens.plants, gardens.crowns, ...outskirts],
    fixtures: gardens.fixtures,
    bounds: { minX: -93, maxX: 109, minZ: -114, maxZ: 109 },
    roads,
  }
}
