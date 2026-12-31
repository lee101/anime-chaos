import { smoothstep } from '../core/math'
import { Material, TerrainGrid } from '../core/scene'
import { BAY, STOREY } from '../core/world'
import type { BuildingSpec, SceneOptions } from '../core/world'
import type { CityLayout } from './lido'
import { coastSkirt, districtLimit, Plan } from './plan'
import { design as reach } from './reach'
import { craneRoad, design as works } from './works'
import { gateBed, gateX, gateZ } from './drydock'
import { design as sound } from './sound'
import { avenues } from './avenues'
import { blocks } from './blocks'
import { port } from './port'
import { headlands } from './headlands'
import { Gardens } from './streets'

const districts = { lido: reach, sable: works, crown: sound }
const seabed = Math.fround(-8.8)
const surfaces = {
  paving: Material.Concrete,
  asphalt: Material.Road,
  sand: Material.Sand,
  earth: Material.Earth,
  sea: Material.Sand,
}

export function planDistrict(options: SceneOptions, allocateId: () => number): Plan {
  const p = new Plan(options, allocateId)
  districts[options.district](p)
  return p
}

// Parabolic transitions at each end of a constant grade. Distance is
// measured outwards from the table; the two curves needn't be symmetric.
function incline(distance: number, run: number, inner = 6, outer = 6): number {
  if (distance <= 0) return 1
  if (distance >= run) return 0
  const rate = 1 / (run - (inner + outer) / 2)
  if (distance < inner) return 1 - (rate * distance * distance) / (2 * inner)
  if (run - distance < outer) return (rate * (run - distance) ** 2) / (2 * outer)
  return (run - distance - outer / 2) * rate
}

function slipway(grid: TerrainGrid): void {
  const { cols, heights, step } = grid
  const dry = (grid.dry = new Uint8Array(heights.length))
  const { x, width, north, south, mouth } = craneRoad
  const west = x - width / 2 - 3 // level footway on the slip side
  const east = x + width / 2
  const start = Math.ceil((north - grid.z) / step)
  const stop = Math.floor((south - 8 - grid.z) / step)
  const left = Math.ceil((gateX - 1.5 - grid.x) / step)
  const right = Math.floor((east + 6 - grid.x) / step)
  for (let j = start; j <= stop; j++) {
    const z = grid.z + j * step
    // Spread the crest over 18 m for the tanker's 10 m wheelbase. The
    // sharper 9 m sag takes the axles onto the floor at 18.8% max grade.
    const run = Math.min(j - start, stop - j) * step
    const road = gateBed * incline(39 - run, 39, 9, 18)
    for (let i = left; i <= right; i++) {
      const px = grid.x + i * step
      const k = j * cols + i
      if (px < west) {
        // Both ends of the steel die into full-height rows on the actual
        // grid diagonal. Only the six interior face centres see the invert.
        if (Math.abs(z - gateZ) >= mouth) continue
        const wing = Math.min(1, (west - px) / 3)
        heights[k] = road + (gateBed - road) * wing
        if (px < gateX) continue // submerged sill, still sea
      } else if (px > east) {
        // Feather the crown into the north turn, back to datum before
        // the first rail sleeper. Elsewhere the siding bears on uncut fill.
        if (z >= 43.5 || px >= east + 6 || !road) continue
        heights[k] = road * (1 - (px - east) / 6) * Math.min(1, (43.5 - z) / 3)
      } else heights[k] = road
      dry[k] = 1
    }
  }
}

// The short west bank carries Palm Boulevard itself on a low table. Blend
// all three feeder streets back to datum before the next driveways. Across
// the water there's room to descend directly to the yacht club junction.
function mouthApproaches(grid: TerrainGrid, deck: BuildingSpec): void {
  const c = Math.cos(deck.yaw),
    s = Math.sin(deck.yaw)
  const length = (deck.baysX * BAY) / 2
  const half = (deck.baysZ * BAY) / 2
  const crest = deck.baseY + STOREY - 0.02
  const table = 1.45
  const { cols, step, heights } = grid
  const left = Math.floor((-61 - grid.x) / step),
    right = Math.ceil((deck.x + length + 45 - grid.x) / step)
  const north = Math.floor((deck.z - 31 - grid.z) / step),
    south = Math.ceil((141 - grid.z) / step)
  for (let j = north; j <= south; j++) {
    const z = grid.z + j * step
    for (let i = left; i <= right; i++) {
      const k = j * cols + i
      if (heights[k] < 0) continue
      const x = grid.x + i * step
      const corner = Math.hypot(Math.max(0, -41 - x), Math.max(0, Math.abs(z - 110) - 10))
      const junction = table * (1 - smoothstep(0, 18.5, corner)) * (1 - smoothstep(-18, -15, x))
      const along = (x - deck.x) * c + (z - deck.z) * s
      const across = Math.abs((z - deck.z) * c - (x - deck.x) * s)
      const d = Math.abs(along) - length
      const west = along < 0
      const run = west ? 32.5 : 42
      let y = junction
      if (d <= run && d > -5 && across < half + 0.9) {
        // One full raster cell behind the expansion joint is still dry
        // bearing. Relieve it under the first plate, never fill the canal.
        const seat = smoothstep(-5, -1.7, d)
        const wing = 1 - smoothstep(half, half + 0.9, across)
        const toe = west ? table : 0
        y = Math.max(y, seat * wing * (toe + (crest - toe) * incline(d, run)))
      }
      heights[k] = y
    }
  }
}

// Beyond the tide line, even ignoring the continuing linear fall, the
// quadratic term alone reaches the stored seabed within this distance.
const toe = Math.sqrt((-seabed - 1.8) / 0.085)
function sandFan(grid: TerrainGrid, row: number, col: number): void {
  const { cols, rows, heights, wetness, step } = grid
  const x = grid.x + col * step,
    z = grid.z + row * step
  const width = 6.5 + 2.8 * Math.sin(0.091 * x + 0.14 * z) + 1.4 * Math.cos(0.217 * x - 0.155 * z)
  const reach = (width + toe) / step
  const limit = Math.floor(reach)
  const north = Math.max(-limit, -row),
    south = Math.min(limit, rows - 1 - row)
  for (let j = north; j <= south; j++) {
    const half = Math.floor(Math.sqrt(reach * reach - j * j))
    const west = Math.max(-half, -col),
      east = Math.min(half, cols - 1 - col)
    for (let i = west, h = (row + j) * cols + col + west; i <= east; i++, h++) {
      if (wetness[h] !== 255) continue
      // The first 1.8 m of fall lead to the tide line, then the bed
      // steepens. Use the same wet vertices for drawing and buoyancy.
      const d = step * Math.sqrt(i * i + j * j)
      const drop = (1.8 * d) / width + 0.085 * Math.max(0, d - width) ** 2
      if (-drop > heights[h]) heights[h] = -drop
    }
  }
}

// Extend only the sandy lip into the water. A series of overlapping fans
// gives a continuous foreshore even on the grid's diagonal. Leave the dry
// survey, the quay walls and the deep, navigable channel between piers alone.
function foreshore(grid: TerrainGrid): void {
  const { cols, rows, material, wetness } = grid
  for (let row = 1; row < rows - 1; row++) {
    for (let col = 1, k = row * cols + 1; col < cols - 1; col++, k++) {
      if (material[k] !== Material.Sand || wetness[k] === 255) continue
      if (
        wetness[k - cols] !== 255 &&
        wetness[k + cols] !== 255 &&
        wetness[k - 1] !== 255 &&
        wetness[k + 1] !== 255
      )
        continue
      sandFan(grid, row, col)
    }
  }
}

export function createDistrict(options: SceneOptions, allocateId: () => number): CityLayout {
  const p = planDistrict(options, allocateId)
  const edge = districtLimit + coastSkirt
  const vertices = (2 * edge) / 1.5 + 1
  const grid = new TerrainGrid(-edge, -edge, vertices, vertices, 1.5, p.roads)
  const rain = options.light === 'storm'
  const viewer = options.scene === 'view'
  // At low tide the water column is seven metres deep. Keep submerged road
  // approaches unpainted: the load-bearing span, not the raster, is the road.
  for (let row = 0, i = 0; row < grid.rows; row++) {
    const z = grid.z + row * grid.step
    for (let col = 0; col < grid.cols; col++, i++) {
      const x = grid.x + col * grid.step
      const shore = p.shore(x, z)
      if (shore === 'sea') {
        grid.heights[i] = seabed
        grid.wetness[i] = 255
      } else if (rain) grid.wetness[i] = 180
      grid.material[i] = shore !== 'sea' && p.onRoad(x, z) ? Material.Road : surfaces[shore]
    }
  }
  for (const site of p.buildings) {
    if (site.style === 'bridge' && site.baseY + STOREY > 0) mouthApproaches(grid, site)
  }
  foreshore(grid)
  if (!viewer && options.district === 'sable') slipway(grid)
  const water = [
    {
      x: 0,
      z: 0,
      y: -1.8,
      width: 14000,
      depth: 14000,
      charted: true,
      color: options.district === 'sable' ? 0x194256 : 0x12516a,
      waves: rain ? 0.36 : 0.16,
    },
  ]
  const gardens = new Gardens(options.seed, true)
  const scenery = viewer
    ? []
    : [
        ...avenues(p, grid, gardens),
        ...blocks(p, grid, gardens),
        ...port(p, grid, gardens),
        gardens.plants,
        gardens.crowns,
        ...headlands(p),
      ]
  return {
    spawn: p.spawn,
    grid,
    water,
    buildings: p.buildings,
    scenery,
    fixtures: gardens.fixtures,
    bounds: {
      minX: -districtLimit,
      maxX: districtLimit,
      minZ: -districtLimit,
      maxZ: districtLimit,
    },
    roads: p.roads,
  }
}
