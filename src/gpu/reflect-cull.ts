import type { DrawFrame, FloodGrid, TerrainGrid } from '../core/scene'

const SIDE = 128

// Summed area of posts which could be below the receiver. A triangle
// higher at all three corners is dry regardless of its saturation byte.
// The shader expands the query by a post before rounding to these bins.
export class ReflectionChart {
  readonly words = new Uint32Array(4 + (SIDE + 1) ** 2)
  private readonly occupied = new Uint8Array(SIDE * SIDE)
  private terrain?: TerrainGrid
  private revision = -1
  private level = 0
  private flood?: FloodGrid
  private publication = -1
  private quiet = false

  // In waterReflection only unresolved wind has a bounded image excursion.
  // Level publications have zero gradient, and without foam the remaining
  // face correction is at most 0.13 / 7 < 0.02, even at the skirt seam.
  private flat(flood: FloodGrid, level: number): boolean {
    if (Math.fround(flood.low) !== level || Math.fround(flood.high) !== level) return false
    if (this.flood === flood && this.publication === flood.revision) return this.quiet
    this.flood = flood
    this.publication = flood.revision
    const data = flood.data
    for (let i = 1; i < data.length; i += 2) {
      if (data[i] & 255) return (this.quiet = false)
    }
    return (this.quiet = true)
  }

  // Return only the changed upload prefix. Zero pitch disables rejection
  // for moving water, multiple planes and uncharted laboratory scenes.
  update({ terrain, water, flood }: DrawFrame): number {
    const out = this.words
    const sea = water[0]
    const level = Math.fround(sea?.y ?? 0)
    if (!terrain || water.length !== 1 || !sea.charted || (flood && !this.flat(flood, level))) {
      this.terrain = undefined
      if (!out[0]) return 0
      out[0] = 0
      return 1
    }
    const fresh = terrain !== this.terrain || level !== this.level
    if (!fresh && this.revision === terrain.revision) return 0
    this.terrain = terrain
    this.level = level
    this.revision = terrain.revision
    const { cols, rows, heights, dirtyRows } = terrain
    const pitch = Math.ceil(Math.max(cols, rows) / SIDE)
    const width = Math.ceil(cols / pitch)
    const height = Math.ceil(rows / pitch)
    const occupied = this.occupied
    if (fresh) occupied.fill(0)
    // A raised bed can leave a false positive, never a missed reflection.
    // Most edits are dry: don't rebuild or upload the prefix for them.
    const full = fresh || terrain.maxRow < 0
    const end = full ? rows : terrain.maxRow + 1
    let changed = fresh
    // On a survey, stop at the first wet post in each pitch-square.
    // Edits have independent row spans; visit just one row at a time.
    const step = full ? pitch : 1
    for (let z = full ? 0 : terrain.minRow; z < end; z += step) {
      const first = full ? 0 : dirtyRows[z * 2]
      const last = full ? cols : dirtyRows[z * 2 + 1]
      const column = Math.floor(first / pitch)
      let bin = Math.floor(z / pitch) * width + column
      let next = (column + 1) * pitch
      const bottom = Math.min(z + step, end) * cols
      for (let x = first; x < last; x = next, next += pitch, bin++) {
        if (occupied[bin]) continue
        const right = Math.min(next, last)
        scan: for (let row = z * cols; row < bottom; row += cols) {
          for (let i = row + x; i < row + right; i++) {
            if (heights[i] > level + 0.125) continue
            occupied[bin] = 1
            changed = true
            break scan
          }
        }
      }
    }
    if (!changed) return 0
    out[0] = pitch
    out[1] = cols - 1
    out[2] = rows - 1
    out[3] = width + 1
    out.fill(0, 4, 5 + width)
    let dst = 5 + width
    for (let z = 0; z < height; z++) {
      out[dst++] = 0
      let sum = 0
      for (let x = 0; x < width; x++) {
        sum += occupied[z * width + x]
        out[dst] = sum + out[dst - width - 1]
        dst++
      }
    }
    return dst
  }
}
