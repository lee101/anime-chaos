import type { FloodGrid, TerrainGrid, WaterPlane } from '../core/scene'
import { GRAVITY, STEP } from '../core/world'
import type { Terrain } from '../core/world'

export const RHO = 1.025 // seawater t/m³
// kJ/m² to entrain eight litres of air per square metre at 16 cm mean
// burial, allowing three percent of dissipated work to do buoyancy work.
export const AIR_WORK = (RHO * GRAVITY * 0.16 * 0.008) / 0.03
export const FLOW_STEP = 2 * STEP
// Immobile surface retention in the pores of newly inundated ground. It
// still counts toward volume and can rejoin a later, deeper sheet.
export const CAPILLARY = 0.002

// Beds, faces and carried volume live in double precision. Only the published
// field is rounded. A face belongs to its west or north node, never to both.
export class Basin {
  readonly grid: FloodGrid
  readonly surface: Float32Array<ArrayBuffer>
  readonly cols: number
  readonly rows: number
  readonly x: number
  readonly z: number
  readonly step: number
  readonly area: number
  readonly tide: number
  readonly count: number
  readonly bed: Float64Array
  readonly rest: Float64Array
  readonly h: Float64Array
  readonly east: Float64Array
  readonly south: Float64Array
  readonly sillX: Float64Array
  readonly sillZ: Float64Array
  readonly source: Int32Array
  readonly instigator: Int32Array
  // Bore stages source IDs here, then compacts the consumed prefix into
  // wetting, withdrawal and rising-crest sites for this solve's Swash.
  readonly swash: Int32Array
  swashCount = 0
  readonly foam: Float32Array
  private readonly airFlux: Float64Array
  readonly damp: Float32Array
  readonly rise: Float32Array
  readonly vx: Float32Array
  readonly vz: Float32Array
  readonly initialVolume: number
  left: number
  right = -1
  front: number
  back = -1

  constructor(
    readonly ground: TerrainGrid,
    readonly sea: WaterPlane,
    readonly terrain: Terrain,
  ) {
    const { x, z } = ground
    const stride = ground.step === 1.5 && ground.cols % 2 && ground.rows % 2 ? 2 : 1
    const cols = 1 + (ground.cols - 1) / stride
    const rows = 1 + (ground.rows - 1) / stride
    const n = (this.count = cols * rows)
    const step = (this.step = stride * ground.step)
    this.x = x
    this.z = z
    this.left = this.cols = cols
    this.front = this.rows = rows
    this.area = step * step
    this.tide = sea.y
    const data = new Uint32Array(n * 2)
    this.grid = { x, z, cols, rows, step, data, revision: 0, low: sea.y, high: sea.y }
    this.surface = new Float32Array(data.buffer)
    this.bed = new Float64Array(n)
    this.rest = new Float64Array(n)
    this.h = new Float64Array(n)
    this.east = new Float64Array(n)
    this.south = new Float64Array(n)
    this.sillX = new Float64Array(n)
    this.sillZ = new Float64Array(n)
    this.source = new Int32Array(n)
    this.instigator = new Int32Array(n)
    this.swash = new Int32Array(n)
    this.foam = new Float32Array(n)
    this.airFlux = new Float64Array(cols)
    this.damp = new Float32Array(n)
    this.rise = new Float32Array(n)
    this.vx = new Float32Array(n)
    this.vz = new Float32Array(n)

    // Only the initial survey can fill a cell to the chart datum. Lowering
    // a berm later must draw the first litre from a neighbouring column.
    let sum = 0
    for (let v = 0; v < rows; v++) {
      const pz = z + v * step
      for (let u = 0; u < cols; u++) {
        const i = v * cols + u
        const px = x + u * step
        const post = stride * (v * ground.cols + u)
        const bottom = ground.heights[post]
        this.bed[i] = bottom
        const depth =
          bottom < sea.y && !ground.dry?.[post] ? Math.max(0, terrain.water(px, pz) - bottom) : 0
        this.h[i] = this.rest[i] = depth
        sum += depth
        this.sillX[i] = u + 1 < cols ? terrain.height(px + step / 2, pz) : Infinity
        this.sillZ[i] = v + 1 < rows ? terrain.height(px, pz + step / 2) : Infinity
      }
    }
    this.initialVolume = sum * this.area
  }

  get active(): boolean {
    return this.right >= this.left
  }

  index(x: number, z: number): number {
    const u = (x - this.x) / this.step
    const v = (z - this.z) / this.step
    if (u < 0 || v < 0 || u > this.cols - 1 || v > this.rows - 1) return -1
    return Math.round(u) + Math.round(v) * this.cols
  }

  include(u: number, v: number): void {
    u = Math.max(0, Math.min(this.cols - 1, u))
    v = Math.max(0, Math.min(this.rows - 1, v))
    if (u < this.left) this.left = u
    if (u > this.right) this.right = u
    if (v < this.front) this.front = v
    if (v > this.back) this.back = v
  }

  cover(x: number, z: number, radius: number): void {
    const u = (x - this.x) / this.step
    const v = (z - this.z) / this.step
    const r = radius / this.step
    if (u + r < 0 || v + r < 0 || u - r > this.cols - 1 || v - r > this.rows - 1) return
    this.include(Math.floor(u - r) - 1, Math.floor(v - r) - 1)
    this.include(Math.ceil(u + r) + 1, Math.ceil(v + r) + 1)
  }

  // Air is a surface inventory, not a concentration throughout the full
  // depth. Move it at q / H and disperse the freshly churned patches faster
  // than the thin tail. Neither term may take bubbles through a closed sill.
  private airAcross(i: number, j: number, sill: number, q: number): number {
    const a = this.h[i]
    const b = this.h[j]
    if (a <= CAPILLARY || b <= CAPILLARY) return 0
    const crest = Math.max(this.bed[i], this.bed[j], sill)
    if (Math.min(this.bed[i] + a, this.bed[j] + b) <= crest + CAPILLARY) return 0
    const x = this.foam[i]
    const y = this.foam[j]
    const drift = (2 * q * (q > 0 ? x : y)) / Math.max(0.2, a + b)
    const diffusivity = 0.12 + 3.8 * Math.max(x, y) // m²/s
    const flux = (FLOW_STEP / this.step) * (drift + (diffusivity / this.step) * (x - y))
    // Four simultaneous outgoing faces cannot overdraw their donor.
    return Math.max(-0.25 * y, Math.min(0.25 * x, flux))
  }

  // A spilling crest outruns the fluid carrying the old bubbles. Only the
  // receiving post can use a face's drag loss, and only while the water
  // runs down a sufficiently steep open surface into a rising column.
  private spilling(i: number, j: number, y: number, sill: number, q: number): number {
    if (q <= 0 || y <= Math.max(this.bed[j], sill) + CAPILLARY) return 0
    const slope = (this.bed[j] + this.h[j] - y) / this.step
    if (slope <= 0.045) return 0
    const depth = Math.max(0.1, 0.5 * (this.h[i] + this.h[j]))
    return ((q * q) / depth) * Math.min(1, (slope - 0.045) / 0.15)
  }

  // Transport each face once, after the pressure solve and before publication.
  // Incoming flux waits one post or one row, so both donors are read at
  // the same time level. The final row leaves the scratch strip empty.
  transportFoam(spillRate: number): void {
    const { left, right, front, back, cols, foam, airFlux, rise, rest, h, bed } = this
    const exposure = FLOW_STEP * spillRate
    // Scan each row's quiet margins once, before modifying either donor.
    // A clean post can still receive bubbles from the row above or below;
    // carry both spans forward so even the last pending flux gets consumed.
    let lo = cols, hi = -1, from = cols, to = -1
    for (let v = front - 1; v <= back; v++) {
      let nextLo = left, nextHi = right
      const row = (v + 1) * cols
      if (v < back) {
        while (nextLo <= nextHi && !foam[row + nextLo] && rise[row + nextLo] <= 0.12) nextLo++
        while (nextHi > nextLo && !foam[row + nextHi] && rise[row + nextHi] <= 0.12) nextHi--
      }
      if (v === back || nextLo > nextHi) {
        nextLo = cols
        nextHi = -1
      }
      const first = Math.max(left, Math.min(from, lo - 1, nextLo))
      const last = Math.min(right, Math.max(to, hi + 1, nextHi))
      from = lo
      to = hi
      lo = nextLo
      hi = nextHi
      if (v < front) continue
      let west = 0
      for (let u = first, i = v * cols + first; u <= last; u++, i++) {
        const air = foam[i]
        const east =
          u < right && (air || foam[i + 1])
            ? this.airAcross(i, i + 1, this.sillX[i], this.east[i])
            : 0
        const south =
          v < back && (air || foam[i + cols])
            ? this.airAcross(i, i + cols, this.sillZ[i], this.south[i])
            : 0
        const north = airFlux[u]
        // Dry-ground arrivals and overtopping jets are priced by Swash.
        // A trough filling behind the crest must not expose a second lip.
        let spill = 0
        if (rise[i] > 0.12 && rest[i] && h[i] > 0.08) {
          const y = bed[i] + h[i]
          if (y > this.tide) {
            if (u > left) spill += this.spilling(i, i - 1, y, this.sillX[i - 1], this.east[i - 1])
            if (u < right) spill += this.spilling(i, i + 1, y, this.sillX[i], -this.east[i])
            if (v > front)
              spill += this.spilling(i, i - cols, y, this.sillZ[i - cols], this.south[i - cols])
            if (v < back) spill += this.spilling(i, i + cols, y, this.sillZ[i], -this.south[i])
            spill *= exposure * Math.min(1, (rise[i] - 0.12) / 0.36)
          }
        }
        if (!west && !north && !east && !south && !spill) continue
        const carried = Math.min(1, air + (west - east) + (north - south))
        foam[i] = carried + (1 - carried) * (spill / (1 + spill))
        airFlux[u] = south
        west = east
      }
    }
  }

  // Once the squall has passed, retire only a sub-millimetre wake.
  // Check every face (opposed flows can cancel at a post) and keep
  // the actual water in place, never refill a cut or drain a pocket.
  settle(): boolean {
    const { cols, left, right, front, back, h, rest, east, south } = this
    for (let v = front; v <= back; v++) {
      for (let i = v * cols + left, end = v * cols + right; i <= end; i++) {
        if (
          Math.abs(h[i] - rest[i]) > 0.0005 ||
          Math.abs(this.rise[i]) > 0.001 ||
          Math.abs(east[i]) + Math.abs(south[i]) > 0.001 * Math.max(0.1, h[i]) ||
          this.foam[i] > 0 ||
          this.damp[i] > 0
        )
          return false
      }
    }
    for (let v = front; v <= back; v++) {
      for (let i = v * cols + left, end = v * cols + right; i <= end; i++) {
        east[i] = south[i] = this.vx[i] = this.vz[i] = this.rise[i] = 0
        this.source[i] = this.instigator[i] = 0
      }
    }
    return true
  }

  // Reset the work rectangle, never the contents. In particular a closed
  // depression can hold static water even when it contributes no discharge.
  clear(): void {
    this.swashCount = 0
    this.left = this.cols
    this.front = this.rows
    this.right = this.back = -1
  }
}
