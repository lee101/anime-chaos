import { v3, set } from '../core/math'
import type { V3 } from '../core/math'
import { BAY, STOREY } from '../core/world'
import type { Architecture, BuildingSpec, SceneOptions } from '../core/world'
import type { Road } from './streets'

// The coast and chart share a movement square. Keep the terrain skirt an
// integral number of hydraulic faces so old crossings retain their phase.
export const districtLimit = 390
export const coastSkirt = 39
export type Shore = 'paving' | 'asphalt' | 'sand' | 'earth' | 'sea'
const extents = {
  tank: [10, 10],
  pump: [12, 8],
  container: [12, 2.5],
  rail: [24, 5],
  crane: [10, 12],
  pavilion: [14, 10],
  pool: [14, 10],
  market: [14, 10],
  ferry: [38, 11],
  dock: [18, 3],
  yacht: [13, 4],
  tug: [19, 7],
} as const
export interface Landmark {
  x: number
  z: number
  yaw: number
  type: keyof typeof extents
}

interface Footprint {
  x: number
  z: number
  halfWidth: number
  halfDepth: number
  cos: number
  sin: number
}

// Index the whole rotated footprint, including room for an ordinary setback.
// Padding acts on both local axes, so a corner can move by sqrt(2) times it.
const cellSize = 32
const cellCount = Math.ceil((2 * (districtLimit + coastSkirt)) / cellSize)
const setback = 8
function cell(x: number): number {
  return Math.max(0, Math.min(cellCount - 1, Math.floor((x + districtLimit + coastSkirt) / cellSize)))
}

class Footprints {
  private readonly cells: Footprint[][] = new Array(cellCount * cellCount)
  private readonly all: Footprint[] = []

  add(x: number, z: number, width: number, depth: number, yaw: number): void {
    const cos = Math.cos(yaw),
      sin = Math.sin(yaw)
    const halfWidth = width * 0.5,
      halfDepth = depth * 0.5
    const item = { x, z, halfWidth, halfDepth, cos, sin }
    this.all.push(item)
    const rx = Math.abs(cos) * halfWidth + Math.abs(sin) * halfDepth + 1.5 * setback
    const rz = Math.abs(sin) * halfWidth + Math.abs(cos) * halfDepth + 1.5 * setback
    const left = cell(x - rx),
      right = cell(x + rx)
    const top = cell(z - rz),
      bottom = cell(z + rz)
    for (let j = top; j <= bottom; j++)
      for (let i = left; i <= right; i++) (this.cells[j * cellCount + i] ??= []).push(item)
  }

  contains(x: number, z: number, padding: number): boolean {
    const items = padding > setback ? this.all : this.cells[cell(z) * cellCount + cell(x)]
    if (!items) return false
    for (let j = 0; j < items.length; j++) {
      const a = items[j],
        dx = x - a.x,
        dz = z - a.z
      if (
        Math.abs(dx * a.cos + dz * a.sin) <= a.halfWidth + padding &&
        Math.abs(dz * a.cos - dx * a.sin) <= a.halfDepth + padding
      )
        return true
    }
    return false
  }
}

// A single authored plan drives the mutable road surface, street dressing,
// structural ownership, traffic routes, military objectives and the chart.
export class Plan {
  readonly spawn: V3 = v3()
  readonly buildings: BuildingSpec[] = []
  readonly roads: Road[] = []
  readonly landmarks: Landmark[] = []
  shore!: (x: number, z: number) => Shore
  private readonly lots = new Footprints()
  private readonly pieces = new Footprints()
  private reservations?: Footprints
  private readonly lanes = new Footprints()
  constructor(
    readonly options: SceneOptions,
    private readonly allocateId: () => number,
  ) {}
  start(x: number, z: number): void {
    set(this.spawn, x, 0, z)
  }
  site(
    style: Architecture,
    x: number,
    z: number,
    baysX: number,
    baysZ: number,
    floors: number,
    yaw = 0,
    objective?: 'west' | 'east' | 'repeater',
    baseY = 0,
  ): BuildingSpec {
    const lot = {
      id: this.allocateId(),
      style,
      district: this.options.district,
      x,
      z,
      baysX,
      baysZ,
      floors,
      yaw,
      baseY,
      ...(objective ? { objective } : {}),
    }
    this.buildings.push(lot)
    this.lots.add(x, z, BAY * baysX, BAY * baysZ, yaw)
    return lot
  }
  span(x: number, z: number, lengthBays: number, widthBays: number, yaw = 0): BuildingSpec {
    // Lido's seaward channel admits motor yachts under the girders. Road
    // endpoints stay at datum: they describe routing, not a second deck.
    const grade = this.options.district === 'lido' && z > 0 ? 4.4 : 0
    return this.site('bridge', x, z, lengthBays, widthBays, 1, yaw, undefined, grade - STOREY)
  }
  road(x1: number, z1: number, x2: number, z2: number, width = 14): void {
    this.roads.push({ a: v3(x1, 0, z1), b: v3(x2, 0, z2), width })
    const x = x2 - x1,
      z = z2 - z1
    this.lanes.add((x1 + x2) * 0.5, (z1 + z2) * 0.5, Math.hypot(x, z), width, Math.atan2(z, x))
  }
  mark(type: Landmark['type'], x: number, z: number, yaw = 0): void {
    this.landmarks.push({ type, x, z, yaw })
    const [width, depth] = extents[type]
    this.pieces.add(x, z, width, depth, yaw)
  }
  // A swept clearance or a moving fixture owns ground without adding a
  // static landmark, lot ID or route to the road network.
  reserve(x: number, z: number, width: number, depth: number): void {
    this.reservations ??= new Footprints()
    this.reservations.add(x, z, width, depth, 0)
  }
  reserved(x: number, z: number, padding: number): boolean {
    return this.reservations?.contains(x, z, padding) ?? false
  }
  onRoad(x: number, z: number, padding = 0): boolean {
    return this.lanes.contains(x, z, padding)
  }
  inSite(x: number, z: number, padding = 0): boolean {
    return this.lots.contains(x, z, padding)
  }
  clear(x: number, z: number, padding = 0): boolean {
    return (
      Math.abs(x) + padding < districtLimit - 4 &&
      Math.abs(z) + padding < districtLimit - 4 &&
      this.shore(x, z) !== 'sea' &&
      !this.onRoad(x, z, padding) &&
      !this.inSite(x, z, padding) &&
      !this.pieces.contains(x, z, padding) &&
      !this.reserved(x, z, padding)
    )
  }
}
