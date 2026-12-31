import { TerrainGrid, type DrawFrame, type FloodGrid } from '../core/scene'

// The bed uses reversible height/pigment edits. The sea is a succession
// of absolute fronts: a newer front in a group covers all its predecessors.
export interface ShoreSample {
  bed?: Uint32Array
  sea?: Uint32Array
  dry: boolean
  low: number
  high: number
}

class Rows {
  readonly span: Uint32Array
  words = 0

  constructor(rows: number) {
    this.span = new Uint32Array(2 * rows)
  }

  include(row: number, start: number, end: number): void {
    const i = row * 2
    const right = this.span[i + 1]
    if (right) {
      const left = this.span[i]
      this.words -= 2 + 2 * (right - left)
      start = Math.min(start, left)
      end = Math.max(end, right)
    }
    this.span[i] = start
    this.span[i + 1] = end
    this.words += 2 + 2 * (end - start)
  }

  clear(): void {
    if (!this.words) return
    this.words = 0
    this.span.fill(0)
  }
}

function pigment(t: TerrainGrid, i: number): number {
  return t.material[i] | (t.wetness[i] << 8) | (t.scorch[i] << 16)
}

class Bed {
  readonly map: TerrainGrid
  readonly rows: Rows
  readonly bytes: number
  private readonly heights: Uint32Array
  private readonly source: Uint32Array
  private seen: number

  constructor(private readonly live: TerrainGrid) {
    const { x, z, cols, rows, step, heights } = live
    const map = (this.map = new TerrainGrid(x, z, cols, rows, step, live.survey))
    this.rows = new Rows(rows)
    this.heights = new Uint32Array(map.heights.buffer)
    this.source = new Uint32Array(heights.buffer)
    this.heights.set(this.source)
    map.material.set(live.material)
    map.wetness.set(live.wetness)
    map.scorch.set(live.scorch)
    map.dry = live.dry // immutable original survey
    this.seen = live.revision
    this.bytes = heights.length * 7 + this.rows.span.byteLength + map.dirtyRows.byteLength
  }

  // The graphics upload clears its spans at *every* presentation. Merge
  // those on intervening presentations even if the film skips a sample.
  observe(): void {
    const g = this.live
    if (this.seen === g.revision) return
    this.seen = g.revision
    const dirty = g.dirtyRows
    for (let r = g.minRow; r <= g.maxRow; r++) {
      if (!dirty[2 * r + 1]) continue
      const offset = r * g.cols
      this.rows.include(r, offset + dirty[2 * r], offset + dirty[2 * r + 1])
    }
  }

  capture(spare?: Uint32Array): Uint32Array | undefined {
    const { span, words } = this.rows
    if (!words) return
    const delta = spare?.length === words ? spare : new Uint32Array(words)
    const { live, map, heights, source } = this
    let j = 0
    for (let r = 0; r < span.length; r += 2) {
      const end = span[r + 1]
      if (!end) continue
      const start = span[r]
      delta[j++] = start
      delta[j++] = end
      for (let i = start; i < end; i++) {
        const level = source[i] ^ heights[i]
        const bits = pigment(live, i) ^ pigment(map, i)
        delta[j++] = level
        delta[j++] = bits
        if (level) heights[i] = source[i]
        if (bits) {
          map.material[i] = live.material[i]
          map.wetness[i] = live.wetness[i]
          map.scorch[i] = live.scorch[i]
        }
      }
    }
    this.rows.clear()
    map.revision++
    return delta
  }

  // There may have been one or more presentations since the final exposure.
  // Include their changes on both cuts, without advancing the film's key.
  pending(): void {
    const { span, words } = this.rows
    if (!words) return
    for (let i = 0; i < span.length; i += 2) {
      if (!span[i + 1]) continue
      this.map.mark(span[i])
      this.map.mark(span[i + 1] - 1)
    }
    this.map.revision++
  }

  apply(delta: Uint32Array): void {
    const t = this.map
    for (let j = 0; j < delta.length;) {
      const start = delta[j++], end = delta[j++]
      t.mark(start)
      t.mark(end - 1)
      for (let i = start; i < end; i++) {
        const level = delta[j++], bits = delta[j++]
        if (level) this.heights[i] ^= level
        if (bits) {
          t.material[i] ^= bits
          t.wetness[i] ^= bits >> 8
          t.scorch[i] ^= bits >> 16
        }
      }
    }
    t.revision++
  }
}

class Sea {
  private readonly head: Uint32Array
  private readonly tail: Uint32Array
  private readonly map: FloodGrid
  readonly rows: Rows
  readonly bytes: number
  private recorded: number
  private cursor = -1
  private readonly front: Rows
  private group = 0
  private extend = false

  constructor(private readonly live: FloodGrid) {
    this.head = live.data.slice()
    this.tail = live.data.slice()
    this.map = { ...live, data: new Uint32Array(live.data.length) }
    this.rows = new Rows(live.rows)
    this.front = new Rows(live.rows)
    this.recorded = live.revision
    this.bytes = 3 * live.data.byteLength + this.rows.span.byteLength + this.front.span.byteLength
  }

  measure(): number {
    const { data, cols, rows, revision } = this.live
    if (revision === this.recorded) return 0
    // Ripples propagate continuously through the interior. Only seek the
    // two fronts, not individual nodes or a bounding box around the bay.
    const prior = this.tail
    this.rows.clear()
    for (let r = 0; r < rows; r++) {
      let a = 2 * r * cols, b = a + 2 * cols
      // Most of the district is outside the wave front. Scan complete
      // pairs before finding the exact first and last changed words.
      while (a + 3 < b && data[a] === prior[a] && data[a + 1] === prior[a + 1] &&
        data[a + 2] === prior[a + 2] && data[a + 3] === prior[a + 3]) a += 4
      while (a < b && data[a] === prior[a]) a++
      if (a === b) continue
      while (data[b - 1] === prior[b - 1]) b--
      this.rows.include(r, a >>> 1, (b + 1) >>> 1)
    }

    // A spreading wave repaints nearly the same runs at each exposure.
    // Carry their edges forward only while the extra words cost <= 1/16
    // of this packet. A settling tide or a new distant splash starts a
    // fresh group rather than keeping the old disturbance alive forever.
    const { span, words } = this.rows
    const old = this.front.span
    this.extend = false
    if (!words) return 0
    if (this.front.words && this.front.words <= words + (words >>> 4)) {
      let extra = 0
      for (let i = 0; i < span.length; i += 2) {
        if (!old[i + 1]) continue
        extra += span[i + 1]
          ? Math.max(0, span[i] - old[i]) + Math.max(0, old[i + 1] - span[i + 1])
          : old[i + 1] - old[i] + 1
        if (extra > (words >>> 5)) return words + 1
      }
      this.extend = true
      for (let i = 0; i < span.length; i += 2)
        if (old[i + 1]) this.rows.include(i >>> 1, old[i], old[i + 1])
    }
    return this.rows.words + 1
  }

  capture(spare?: Uint32Array): Uint32Array | undefined {
    const { span, words } = this.rows
    this.recorded = this.live.revision
    if (!words) return
    const a = this.live.data, b = this.tail
    const delta = spare?.length === words + 1 ? spare : new Uint32Array(words + 1)
    if (!this.extend) this.group++
    delta[0] = this.group
    this.front.span.set(span)
    this.front.words = words
    let j = 1
    for (let r = 0; r < span.length; r += 2) {
      const end = 2 * span[r + 1]
      if (!end) continue
      const start = 2 * span[r]
      delta[j++] = start
      delta[j++] = end
      for (let i = start; i < end; i++) delta[j++] = b[i] = a[i]
    }
    this.rows.clear()
    return delta
  }

  // The head need only be complete *after* overlaying the first exposure.
  // Don't fold an obsolete front into it if its successor covers it fully.
  retire(delta?: Uint32Array, next?: Uint32Array): void {
    if (delta && delta[0] !== next?.[0]) this.apply(this.head, delta)
    // Keep a projected grid, never a reference to the take. Dry samples
    // advance the window too, even though they have no hydraulic packet.
    if (this.cursor >= 0) this.cursor--
  }

  private apply(data: Uint32Array, delta: Uint32Array): void {
    for (let j = 1; j < delta.length;) {
      const start = delta[j++], end = delta[j++]
      for (let i = start; i < end; i++) data[i] = delta[j++]
    }
  }

  project(history: readonly { shore: ShoreSample }[], at: number): FloodGrid | null {
    const s = history[at].shore
    if (s.dry) return null
    const { map } = this
    let from = this.cursor
    let changed = s.low !== map.low || s.high !== map.high
    if (from < 0 || at < from) {
      map.data.set(this.head)
      from = -1
      changed = true
    }
    // On a cut or skipped presentation, use only the last absolute front
    // per group. Dry exposures and unchanged samples carry no packet.
    let pending: Uint32Array | undefined
    for (let i = from + 1; i <= at; i++) {
      const delta = history[i].shore.sea
      if (!delta) continue
      if (pending && pending[0] !== delta[0]) this.apply(map.data, pending)
      pending = delta
    }
    if (pending) {
      this.apply(map.data, pending)
      changed = true
    }
    if (changed) map.revision++
    map.low = s.low
    map.high = s.high
    this.cursor = at
    return map
  }
}

// A film belongs to one district. Only this private replica is ever rewound;
// resuming play leaves the live solver, raycasts and dirty flags untouched.
export class ShoreFilm {
  private bed?: Bed
  private sea?: Sea
  private cursor = -1

  get bytes(): number {
    return (this.bed?.bytes ?? 0) + (this.sea?.bytes ?? 0)
  }

  observe(frame: DrawFrame): void {
    if (frame.terrain) (this.bed ??= new Bed(frame.terrain)).observe()
  }

  measure(frame: DrawFrame): number {
    const water = frame.flood ? (this.sea ??= new Sea(frame.flood)).measure() : 0
    return 4 * ((this.bed?.rows.words ?? 0) + water)
  }

  capture(frame: DrawFrame, spare?: ShoreSample): ShoreSample {
    const { flood } = frame
    return {
      bed: this.bed?.capture(spare?.bed),
      sea: flood ? this.sea!.capture(spare?.sea) : undefined,
      dry: !flood,
      low: flood?.low ?? 0,
      high: flood?.high ?? 0,
    }
  }

  retire(sample: ShoreSample, next?: ShoreSample): void {
    this.sea?.retire(sample.sea, next?.sea)
  }

  seek(history: readonly { shore: ShoreSample }[], at: number, view?: DrawFrame): void {
    const from = this.cursor < 0 ? history.length - 1 : this.cursor
    if (this.cursor < 0 || !view) this.bed?.pending()
    const end = Math.max(at, from)
    // XOR commutes, including when the same post changes several times.
    for (let i = Math.min(at, from) + 1; i <= end; i++) {
      const { bed } = history[i].shore
      if (bed) this.bed!.apply(bed)
    }
    this.cursor = view ? at : -1
    if (!view) return
    view.terrain = this.bed?.map ?? null
    view.flood = this.sea?.project(history, at) ?? null
  }
}

// The GPU owns one set of height and pigment textures for this district.
// Borrow the four planes for submission only. The rewind (and its inverse on
// restore) describes exactly which rows of those same textures need updating.
export class ShoreScreen extends TerrainGrid {
  declare cols: number
  declare heights: TerrainGrid['heights']
  declare material: TerrainGrid['material']
  declare wetness: TerrainGrid['wetness']
  declare scorch: TerrainGrid['scorch']
  private source?: TerrainGrid
  private seen = -1

  constructor(private readonly live: TerrainGrid) {
    // Only allocate the upload spans, never a third copy of the district.
    super(live.x, live.z, 0, live.rows, live.step, live.survey)
    this.cols = live.cols
  }

  private include(grid: TerrainGrid): void {
    const spans = grid.dirtyRows
    for (let r = grid.minRow; r <= grid.maxRow; r++) {
      const right = spans[r * 2 + 1]
      if (!right) continue
      this.mark(r * this.cols + spans[r * 2])
      this.mark(r * this.cols + right - 1)
    }
  }

  show(grid: TerrainGrid): this {
    const previous = this.source
    if (previous === grid && this.seen === grid.revision) return this
    if (previous !== grid) {
      // On return, restore() marked the inverse edits on the *outgoing*
      // replica. The solver's dirty rows have not been touched by the film.
      if (previous && previous !== this.live) {
        this.include(previous)
        previous.uploaded()
      }
      this.source = grid
      this.heights = grid.heights
      this.material = grid.material
      this.wetness = grid.wetness
      this.scorch = grid.scorch
      this.dry = grid.dry
    }
    this.include(grid)
    if (this.maxRow >= 0 || previous === grid) this.revision++
    this.seen = grid.revision
    return this
  }

  override uploaded(): void {
    this.source!.uploaded()
    super.uploaded()
  }
}
