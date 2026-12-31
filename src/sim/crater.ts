import { damageWeight, recordHit, segmentDistanceSq } from '../core/damage'
import { clamp, hash32, normalize, set, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Material } from '../core/scene'
import type { TerrainGrid, WaterPlane } from '../core/scene'
import { PLAYER_ID, RayHit, STEP, TERRAIN_ID } from '../core/world'
import type { DamageEvent, Hydraulics, Ray, RaySource, Surface, Terrain } from '../core/world'
import { RHO } from './basin'

export const PATCH = 8
const UP = v3(0, 1, 0)

// Index by the live material byte, not the original skin under the fill.
const FINISH = new Array<Surface>(Material.Stone + 1).fill('concrete')
FINISH[Material.Road] = 'road'
FINISH[Material.Ruin] = 'rubble'
FINISH[Material.Earth] = 'earth'
FINISH[Material.Sand] = 'sand'
// Compacted aggregate can hold a steeper face. Once a face gives way it
// runs to the lower, dynamic friction angle before it can lock up again.
const PACKED = Math.tan((35 * Math.PI) / 180)
const LOOSE = Math.tan((31 * Math.PI) / 180)
const RUNNING = Math.tan((25 * Math.PI) / 180)
// Loose bulk density 1.5 t/m³; tamping closes a fifth of the bulk volume.
// A secondary hit reports peak damage, not that much work per square metre.
// Calibrate its maximum displaced volume to one 4 × 4 m bearing patch.
const VOID = 0.2
const BEARING_AREA = 16
// The directly loaded bearing crushes on contact. Outside it the compacted
// base heaves ahead of the shear front, then drops into the excavated bed.
const BEARING_DIAGONAL = Math.sqrt(2 * BEARING_AREA)
const FRONT_STEP = 38 * STEP
const HEAVE = 6
const FALL = 10
const RESPONSE = HEAVE + FALL
const COURSE = 0.19

// Every front runs on the same fixed tick clock. Cache the smoothstep
// increments and remainder ratios, not a start height for every post.
const ATTACK = new Float64Array(RESPONSE)
const RISE = new Float64Array(RESPONSE)
const DROP = new Float64Array(RESPONSE)
for (let left = 1; left < RESPONSE; left++) {
  ATTACK[left] = smoothstep(FALL, RESPONSE, left + 1) - smoothstep(FALL, RESPONSE, left)
  RISE[left] = smoothstep(0, RESPONSE, left) / smoothstep(0, RESPONSE, left + 1)
  DROP[left] = smoothstep(0, FALL, left) / smoothstep(0, FALL, left + 1)
}

function covers(p: WaterPlane, x: number, z: number): boolean {
  return Math.abs(x - p.x) <= p.width / 2 && Math.abs(z - p.z) <= p.depth / 2
}

// Same SW–NE diagonal as Landscape and groundAt. Keep the summation
// order relative to each triangle's own corner, including on the seam.
function triangle(
  h: Float32Array | Uint8Array,
  n: number,
  i: number,
  s: number,
  t: number,
): number {
  const nw = h[i],
    ne = h[i + 1],
    sw = h[i + n],
    se = h[i + n + 1]
  // Most contacts are on level streets or seabed. Read the live corners
  // before branching on the diagonal; even a sub-mm deposit breaks the tie.
  if (nw === ne && nw === sw && nw === se) return nw + 0
  return s + t <= 1
    ? nw + s * (ne - nw) + t * (sw - nw)
    : se + (1 - s) * (sw - se) + (1 - t) * (ne - se)
}

// Permanent cut/fill and mobile aggregate are different layers. Never recover
// tonnes by differencing rounded GPU heights, or reverse a cut on extraction.
export class CraterField implements Terrain, RaySource {
  protected readonly skin: Uint8Array
  // Permanent exposed course under any mobile fines, distinct from the
  // original material carried by loose plates and fragments.
  private readonly course: Uint8Array
  protected readonly relief: Float32Array
  private readonly changed: Uint32Array
  private readonly edited: Float64Array
  private readonly rowEdits: Float64Array
  private edits = 0
  private refreshed = 0
  private dirty = 0
  private surfaceChanged = false
  protected readonly across: number
  private readonly datum: Float32Array
  private readonly chart: WaterPlane | undefined
  readonly waterCeiling: number = -Infinity
  hydraulics?: Hydraulics
  private readonly path = { origin: v3(), direction: v3(), range: 0 }
  private readonly crossingHit = new RayHit()
  private readonly flood: number[] = []
  // Conservative even between a debris deposit and the next settle. A cut
  // need not find the next tallest post: a loose bound just visits more cells.
  private highest = -Infinity
  private readonly tonnes: Float64Array
  private readonly packed: Float64Array
  private readonly tonnesPerMeter: number
  // Number of posts with aggregate per patch, including sleeping piles.
  private readonly occupied: Uint8Array
  // Reuse just the largest local footprint, not three district-sized maps.
  // Contacts grow from the front, the disjoint lip from the back.
  private posts!: Uint32Array
  private weights!: Float32Array
  private distances!: Float64Array
  // Secondary loads split their finite bearing work three ways.
  private swept = 0
  private compacted = 0
  // One outstanding displacement per moving post, regardless of how many
  // impacts overlap it. Only the active prefix is visited on a quiet tick.
  private readonly front: Uint32Array
  private readonly remaining: Uint8Array
  private readonly target: Float32Array
  private moving = 0
  private readonly pending: Uint32Array
  private readonly queued: Uint8Array
  private readonly outlets = new Uint32Array(8)
  private readonly heads = new Float64Array(8)
  private head = 0
  private count = 0
  private readonly point = v3()
  private readonly normal = v3()

  // Borrowed by the impact presenter until the next cut.
  protected readonly strike = v3()
  protected readonly spray = v3()
  // Direction of the stiff, unseated carriageway taking the lateral load.
  protected readonly shoulder = v3()
  // Fresh, dry asphalt only. The strongest torn bearing locates the sound
  // even when the centre of the blow was on the other side of the kerb.
  protected readonly tear = v3()
  protected roadArea = 0
  protected roadWork = 0
  protected splash = 0
  protected volume = 0
  protected fracture = 0
  protected plates = 0
  protected cracked = false
  protected paving = Material.Concrete

  constructor(
    readonly grid: TerrainGrid,
    protected readonly planes: WaterPlane[],
    protected readonly seed: number,
    storm = false,
  ) {
    const { cols, rows, step, heights, material, wetness, dry } = grid
    const n = cols * rows
    this.across = Math.ceil(cols / PATCH)
    this.rowEdits = new Float64Array(Math.ceil(rows / PATCH))
    this.edited = new Float64Array(this.across * this.rowEdits.length)
    this.changed = new Uint32Array(this.edited.length)
    this.tonnesPerMeter = step * step * 1.5
    this.tonnes = new Float64Array(n)
    this.packed = new Float64Array(n)
    this.relief = new Float32Array(n)
    this.pending = new Uint32Array(n)
    this.queued = new Uint8Array(n)
    this.occupied = new Uint8Array(this.edited.length)
    this.front = new Uint32Array(n)
    this.remaining = new Uint8Array(n)
    this.target = new Float32Array(n)
    this.chart = planes.find((p) => p.charted)
    for (const p of planes) this.waterCeiling = Math.max(this.waterCeiling, p.y)
    let highest = -Infinity
    for (let i = 0; i < n; i++) {
      const x = grid.x + (i % cols) * step,
        z = grid.z + Math.floor(i / cols) * step
      let damp = storm ? 185 : 0
      for (const p of planes) {
        if (p.charted) {
          // The district owns both the seabed and its rainfall. Reserve full
          // saturation for inundated posts, shared with the water shader.
          if (covers(p, x, z))
            wetness[i] = heights[i] < p.y && !dry?.[i] ? 255 : Math.min(254, wetness[i])
          continue
        }
        const edge = Math.max(Math.abs(x - p.x) - p.width / 2, Math.abs(z - p.z) - p.depth / 2)
        if (edge <= 0) {
          heights[i] = p.y - 7
          material[i] = Material.Sand
          damp = 255
        } else if (edge < 2 * step) damp = Math.max(damp, 120 * (1 - edge / (2 * step)))
      }
      if (!this.chart) wetness[i] = Math.max(wetness[i], damp)
      highest = Math.max(highest, heights[i])
    }
    this.highest = highest
    this.datum = heights.slice()
    this.skin = material.slice()
    this.course = material.slice()
    grid.revision++
  }

  private planeAt(x: number, z: number): WaterPlane | undefined {
    if (this.planes.length === 1) {
      const sea = this.planes[0]
      return covers(sea, x, z) ? sea : undefined
    }
    let top: WaterPlane | undefined
    for (const p of this.planes) if ((!top || p.y > top.y) && covers(p, x, z)) top = p
    return top
  }

  // Include the off-grid dry datum and all off-grid harbour beds. Deposits
  // raise highest immediately; cuts need not lower this conservative bound.
  get groundCeiling(): number {
    return Math.max(this.highest, 0, this.waterCeiling - 7)
  }

  water(x: number, z: number): number {
    const p = this.planeAt(x, z)
    return p && this.sample(x, z, p) < p.y ? p.y : -Infinity
  }

  height(x: number, z: number): number {
    // The common contact query needs neither a water mask nor a clamp.
    const g = this.grid,
      n = g.cols
    const u = (x - g.x) / g.step,
      v = (z - g.z) / g.step
    if (!(u > 0 && v > 0 && u < n - 1 && v < g.rows - 1))
      return this.sample(x, z, undefined, u, v)
    // Keep the fractions independent of the integer address. The diagonal
    // can then be selected without converting both indices back to doubles.
    const i = (u | 0) + n * (v | 0),
      s = u - Math.floor(u),
      t = v - Math.floor(v)
    // Fold the SE triangle onto the NW one. Its anchor moves NW → SE
    // and the NE/SW posts exchange roles, keeping the same sum order
    // as triangle() with just three live height reads and no level test.
    // The two offsets are either both zero or both full strides.
    const flip = +(s + t > 1),
      swap = (n - 1) & -flip,
      h = g.heights,
      corner = h[i + ((n + 1) & -flip)]
    return (
      corner +
      Math.abs(s - flip) * (h[i + 1 + swap] - corner) +
      Math.abs(t - flip) * (h[i + n - swap] - corner)
    )
  }

  // Original carriageway grade, independent of later cuts and loose fill.
  // Use the same pump boundary as the undisturbed water chart.
  surveyHeight(x: number, z: number): number {
    const { dry, cols, rows, step, x: x0, z: z0 } = this.grid
    if (!dry) return 0
    const u = (x - x0) / step,
      v = (z - z0) / step
    if (u < 0 || v < 0 || u > cols - 1 || v > rows - 1) return 0
    const a = Math.min(u | 0, cols - 2),
      b = Math.min(v | 0, rows - 2),
      i = a + b * cols,
      s = u - a,
      t = v - b
    return triangle(dry, cols, i, s, t) >= 0.5 ? triangle(this.datum, cols, i, s, t) : 0
  }

  private sample(
    x: number,
    z: number,
    water: WaterPlane | undefined,
    u = (x - this.grid.x) / this.grid.step,
    v = (z - this.grid.z) / this.grid.step,
  ): number {
    const g = this.grid,
      n = g.cols
    if (u < 0 || v < 0 || u > n - 1 || v > g.rows - 1) {
      const p = water ?? this.planeAt(x, z)
      return p ? p.y - 7 : 0
    }
    // Include the last row and column in the final complete cell.
    const a = Math.min(u | 0, n - 2),
      b = Math.min(v | 0, g.rows - 2)
    const i = a + n * b,
      s = u - a,
      t = v - b
    if (water?.charted) {
      const wet = g.wetness
      if (wet[i + 1] !== 255 && wet[i + n] !== 255) {
        // Inland, reject the whole cell without selecting a triangle.
        // At a shoreline only its own third corner can admit water.
        if (wet[i] !== 255 && wet[i + n + 1] !== 255) return Infinity
        if (wet[s + t <= 1 ? i : i + n + 1] !== 255) return Infinity
      }
      // A wet neighbour can share a triangle with a pumped vertex. It
      // supplies no datum on the dry side of that survey boundary.
      if (g.dry && triangle(g.dry, n, i, s, t) >= 0.5) return Infinity
    }
    return triangle(g.heights, n, i, s, t)
  }

  // Pick the most influential vertex, including points ON the shared diagonal.
  protected vertex(x: number, z: number): number {
    const g = this.grid,
      n = g.cols
    const u = (x - g.x) / g.step,
      v = (z - g.z) / g.step
    if (u < 0 || v < 0 || u > n - 1 || v > g.rows - 1) return -1
    const a = Math.floor(u),
      b = Math.floor(v),
      i = a + b * n,
      s = u - a,
      t = v - b
    if (1 - s - t >= Math.max(s, t)) return i
    if (s + t - 1 > Math.max(1 - s, 1 - t)) return i + n + 1
    return i + (s > t ? 1 : n)
  }

  surface(x: number, z: number): Surface {
    const i = this.vertex(x, z)
    if (i < 0) return this.water(x, z) === -Infinity ? 'concrete' : 'sand'
    return FINISH[this.grid.material[i]] ?? 'concrete'
  }

  transferRubble(x: number, z: number, tonnes: number): number {
    const i = this.vertex(x, z)
    if (i < 0 || !Number.isFinite(tonnes)) return 0
    const actual = Math.max(-this.tonnes[i], tonnes)
    if (!actual) return 0
    if (actual > 0) this.add(i, actual)
    else this.remove(i, -actual)
    // Fine grit scours and discolours the paving even if a subsequent
    // pressure wave strips the loose layer. Leave exposed stone unpainted.
    const fill = this.fill(i)
    if (actual > 0 && fill < 0.12 && this.relief[i] > -COURSE && this.skin[i] !== Material.Sand) {
      const dose = Math.round((115 * fill) / (0.007 + fill))
      const g = this.grid,
        n = g.cols,
        col = i % n
      g.scorch[i] = Math.max(g.scorch[i], dose)
      const halo = dose >> 1
      if (col) this.stain(i - 1, halo)
      if (col + 1 < n) this.stain(i + 1, halo)
      if (i >= n) this.stain(i - n, halo)
      if (i + n < g.heights.length) this.stain(i + n, halo)
    }
    this.publish(i, fill)
    return actual
  }

  // A physics consumer can run between a deposit and the next GPU wave.
  // Stamp edits when they become solid, not when the grid gets uploaded.
  get bedRevision(): number {
    return this.edits
  }

  bedChanged(since: number, lo: V3, hi: V3): boolean {
    if (since === this.edits) return false
    const g = this.grid,
      span = PATCH * g.step
    // A local impact wakes support checks across the district. Skip untouched
    // patch rows before computing the column span or visiting individual patches.
    let z0 = Math.max(0, Math.floor((lo.z - g.z) / span))
    const z1 = Math.min(this.rowEdits.length - 1, Math.floor((hi.z - g.z) / span))
    while (z0 <= z1 && this.rowEdits[z0] <= since) z0++
    if (z0 > z1) return false
    const x0 = Math.max(0, Math.floor((lo.x - g.x) / span))
    const x1 = Math.min(this.across - 1, Math.floor((hi.x - g.x) / span))
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) if (this.edited[x + z * this.across] > since) return true
    return false
  }

  protected fill(i: number): number {
    return (this.tonnes[i] - VOID * this.packed[i]) / this.tonnesPerMeter
  }

  private massAtDepth(i: number, depth: number): number {
    const loose = this.tonnes[i] - this.packed[i]
    const demand = depth * this.tonnesPerMeter
    if (demand <= loose) return demand
    return Math.min(this.tonnes[i], loose + (demand - loose) / (1 - VOID))
  }

  private stain(i: number, dose: number): void {
    const g = this.grid
    if (g.scorch[i] >= dose || g.material[i] === Material.Ruin || this.skin[i] === Material.Sand)
      return
    if (this.relief[i]) this.remesh?.(i % g.cols, Math.floor(i / g.cols))
    g.scorch[i] = dose
    g.mark(i)
  }

  private changeMass(i: number, delta: number): void {
    const old = this.tonnes[i]
    const next = (this.tonnes[i] = old + delta)
    if ((old === 0) !== (next === 0)) {
      const n = this.grid.cols
      const key = Math.floor((i % n) / PATCH) + Math.floor(i / (n * PATCH)) * this.across
      this.occupied[key] += next ? 1 : -1
    }
  }

  private hasFill(x0: number, x1: number, z0: number, z1: number): boolean {
    const left = Math.floor(x0 / PATCH),
      right = Math.floor(x1 / PATCH)
    for (let z = Math.floor(z0 / PATCH); z <= Math.floor(z1 / PATCH); z++) {
      const row = z * this.across
      for (let x = left; x <= right; x++) if (this.occupied[row + x]) return true
    }
    return false
  }

  private add(i: number, mass: number): void {
    this.changeMass(i, mass)
    // Clean aggregate blankets the charred surface, not the other way round.
    const soot = this.grid.scorch
    if (soot[i]) soot[i] = Math.round(soot[i] / (1 + mass / (0.075 * this.tonnesPerMeter)))
  }

  // Strip the loose top first. Sliding aggregate retains its packing; material
  // torn out by a strike lands loose, even if it came from a compacted lens.
  private remove(i: number, mass: number): number {
    const packed = this.packed[i]
    this.changeMass(i, -mass)
    this.packed[i] = Math.min(packed, this.tonnes[i])
    return packed - this.packed[i]
  }

  private wake(i: number): void {
    if (this.tonnes[i] > 0 && !this.queued[i]) {
      this.queued[i] = 1
      const tail = this.head + this.count++
      const size = this.pending.length
      this.pending[tail < size ? tail : tail - size] = i
    }
  }

  // The bed is triangular: SW and NE share an edge; NW and SE do not.
  // Only newly opened throats can fill a dry basin. A seal leaves trapped
  // water in place, but a post raised through the surface stops transmitting.
  private inundate(i: number, sea: WaterPlane): void {
    const g = this.grid,
      n = g.cols,
      wet = g.wetness
    // Datum connectivity is not a water supply for a pumped excavation.
    // Only transported volume can wet it, through the separate flood grid.
    if (g.dry?.[i]) return
    const col = i % n
    if (
      this.datum[i] >= sea.y &&
      !(col && (wet[i - 1] === 255 || wet[i + n - 1] === 255)) &&
      !(col + 1 < n && (wet[i + 1] === 255 || wet[i - n + 1] === 255)) &&
      wet[i - n] !== 255 &&
      wet[i + n] !== 255
    )
      return
    this.floodBasin(i, sea)
  }

  private floodBasin(i: number, sea: WaterPlane): void {
    const g = this.grid,
      n = g.cols,
      wet = g.wetness,
      stack = this.flood
    wet[i] = 255
    stack.push(i)
    while (stack.length) {
      const j = stack.pop()!,
        x = j % n
      const south = j + n < wet.length ? j + n : j
      for (let row = j >= n ? j - n : j; row <= south; row += n) {
        const end = x + 1 < n && row <= j ? row + 1 : row
        for (let k = x && row >= j ? row - 1 : row; k <= end; k++) {
          if (wet[k] === 255 || g.heights[k] >= sea.y || g.dry?.[k]) continue
          if (!covers(sea, g.x + (k % n) * g.step, g.z + Math.floor(k / n) * g.step)) continue
          wet[k] = 255
          g.mark(k)
          stack.push(k)
        }
      }
    }
  }

  // Presentation tracks individual posts across fixed steps, independently
  // of the immediate, patch-sized stamps used by sleeping physical bodies.
  protected remesh?(x: number, z: number, scoured?: boolean): void

  private publish(i: number, fill = this.tonnes[i] ? this.fill(i) : 0): void {
    this.grid.mark(i)
    this.surfaceChanged = true
    this.writePost(i, fill, false, Math.floor(i / this.grid.cols))
  }

  // Collision and water state are synchronous. Raster sweeps can record
  // the texture span once per row instead of marking every interior post.
  private writePost(i: number, fill: number, shock: boolean, z: number): void {
    const g = this.grid,
      n = g.cols
    const old = g.heights[i],
      prior = g.material[i]
    const offset = this.relief[i],
      skin = this.skin[i]
    g.heights[i] = this.datum[i] + offset + fill
    // Compression can lower still-connected pavement. Its coating goes
    // with the slab only when the shear front releases it, not when the
    // foundation yields. A later deposit or a recut cannot repaint it.
    const paved = skin === Material.Road || skin === Material.Concrete
    const left = this.remaining[i]
    const splitting = left > 0 && this.target[i] <= -COURSE
    if (!paved || !splitting || left <= FALL + 1) {
      if (offset <= -COURSE) this.course[i] = Material.Earth
      else if (paved && (offset > 0.14 || splitting)) this.course[i] = Material.Stone
    }
    g.material[i] = fill > 0.025 ? Material.Ruin : this.course[i]
    // Abraded binder and ground-in dust outlast the pressure that crushed
    // a shoulder. Do not blacken the soil under a full breakthrough or
    // repeatedly accumulate a footprint as the front passes.
    if (paved && !splitting && offset < -0.025 && offset > -COURSE && g.material[i] === skin) {
      const scuff = Math.min(88, Math.round((-offset - 0.02) * 780))
      g.scorch[i] = Math.max(g.scorch[i], scuff)
    }
    // Scorch alone needs the texture upload, not new bearings or dressing.
    const height = g.heights[i]
    if (old === height && prior === g.material[i]) return
    if (height > this.highest) this.highest = height
    // A post contributes to triangles on both sides of a patch seam.
    // Include adjacent dressing anchors too: they sample off-centre heights.
    const x = i - z * n
    const sea = this.chart
    if (sea && old < sea.y !== height < sea.y && covers(sea, g.x + x * g.step, g.z + z * g.step)) {
      if (old < sea.y) {
        if (g.wetness[i] === 255) g.wetness[i] = 254
      } else this.inundate(i, sea)
    }
    const row = (z / PATCH) | 0
    const key = ((x / PATCH) | 0) + row * this.across
    const side = x % PATCH
    const end = z % PATCH
    const dx = side === 0 && x ? -1 : side === PATCH - 1 && x + 1 < n ? 1 : 0
    const dz = end === 0 && z ? -1 : end === PATCH - 1 && z + 1 < g.rows ? 1 : 0
    this.rowEdits[row] = ++this.edits
    let occupied = this.touch(key)
    if (dx) occupied |= this.touch(key + dx)
    if (dz) {
      this.rowEdits[row + dz] = this.edits
      const adjacent = key + dz * this.across
      occupied |= this.touch(adjacent)
      if (dx) occupied |= this.touch(adjacent + dx)
    }
    // A direct punch clears the original course before loose clods can
    // lodge on its banks. This affects decoration only: pressure, shear,
    // ejecta, bed support and water have all taken effect on this tick.
    const scoured =
      shock && paved && prior === skin && offset <= -COURSE && !fill && g.wetness[i] !== 255
    this.remesh?.(x, z, scoured)
    if (!occupied || height === old) return
    // Raising a post can only destabilise it. Lowering one can also
    // undermine a diagonal neighbour, including across a patch seam.
    if (height > old) this.wake(i)
    else this.undercut(i, x, z, height)
  }

  private undercut(i: number, x: number, z: number, height: number): void {
    const g = this.grid,
      n = g.cols
    const limit = height + LOOSE * g.step
    const endRow = z + 1 < g.rows ? i + n : i
    for (let row = z ? i - n : i; row <= endRow; row += n) {
      const last = x + 1 < n ? row + 1 : row
      for (let j = x ? row - 1 : row; j <= last; j++) if (g.heights[j] > limit) this.wake(j)
    }
  }

  private touch(key: number): number {
    if (this.edited[key] <= this.refreshed) this.changed[this.dirty++] = key
    this.edited[key] = this.edits
    return this.occupied[key]
  }

  // All failing faces share one source. Sort their excess heads, then find
  // the drop D that supplies sum(max(0, head - D)) to the receiving posts.
  // A narrow gully therefore takes more than a shoulder without introducing
  // a preferred compass direction or moving any of the permanent substrate.
  private slump(i: number): void {
    const { heights: h, cols: n, step } = this.grid
    const packed = this.tonnes[i] - this.packed[i] < 0.04 * this.tonnesPerMeter
    const limit = (packed ? PACKED : LOOSE) * step
    const run = (packed ? LOOSE : RUNNING) * step
    const x = i % n
    const end = i + n < h.length ? i + n : i
    const heads = this.heads,
      outlets = this.outlets
    let count = 0
    for (let row = i >= n ? i - n : i; row <= end; row += n) {
      const last = x + 1 < n ? row + 1 : row
      for (let j = x ? row - 1 : row; j <= last; j++) {
        const rise = h[i] - h[j]
        if (rise <= limit) continue
        const distance = row === i || j === row ? 1 : Math.SQRT2
        if (rise <= limit * distance) continue
        const head = rise - run * distance
        let slot = count++
        while (slot && heads[slot - 1] < head) {
          heads[slot] = heads[slot - 1]
          outlets[slot] = outlets[slot - 1]
          slot--
        }
        heads[slot] = head
        outlets[slot] = j
      }
    }
    if (!count) return
    let drop = 0,
      flowing = 0
    while (flowing < count && heads[flowing] > drop) {
      drop += (heads[flowing] - drop) / (flowing + 2)
      flowing++
    }
    const moved = this.massAtDepth(i, drop)
    const dense = this.remove(i, moved)
    this.publish(i)
    let remaining = moved
    for (let k = 0; k < flowing; k++) {
      const j = outlets[k]
      const mass = k + 1 === flowing ? remaining : moved * ((heads[k] - drop) / drop)
      remaining -= mass
      this.add(j, mass)
      this.packed[j] = Math.min(this.tonnes[j], this.packed[j] + dense * (mass / moved))
      this.publish(j)
    }
  }

  // A compacted prefix of the last contact list survives until the next
  // deform(). These were actually torn pavement, not random points in a disc.
  protected platePost(index: number): number {
    return this.posts[index]
  }

  protected shearIn(i: number): number {
    return this.remaining[i] - (FALL + 1)
  }

  // Lenses of soft fill below several neighbouring panels fail together.
  // Sample in an oblique frame so the banks don't follow the grid rows.
  private subgrade(i: number): number {
    const row = Math.floor(i / this.grid.cols),
      col = i - row * this.grid.cols
    const u = 0.21 * col - 0.096 * row,
      v = 0.096 * col + 0.21 * row
    const x = Math.floor(u),
      z = Math.floor(v)
    const s = smoothstep(0, 1, u - x),
      t = smoothstep(0, 1, v - z)
    const stride = 0x19ec7,
      key = x + z * stride
    const a = hash32(key ^ this.seed) & 1023,
      b = hash32((key + 1) ^ this.seed) & 1023,
      c = hash32((key + stride) ^ this.seed) & 1023,
      d = hash32((key + stride + 1) ^ this.seed) & 1023
    return ((a + s * (b - a)) * (1 - t) + (c + s * (d - c)) * t) / 511.5 - 1
  }

  private displace(
    i: number,
    destination: number,
    distance: number,
    core: number,
    failure: number,
    soft: number,
  ): void {
    const pending = this.remaining[i]
    const direct = distance <= BEARING_DIAGONAL
    if (direct && !failure) {
      this.relief[i] = destination
      if (!pending) return
      // A direct contact overtook a travelling front. Keep its entry
      // in the active prefix until the next advance, never twice.
      this.target[i] = destination
      this.remaining[i] = 1
      return
    }
    // A broad bearing releases across its full footprint on the impact
    // tick. Taper that first stroke away from the sole, leaving the rest
    // of the *same* cut for the travelling front. Never heave a loaded post.
    if (distance <= core && destination < this.relief[i]) {
      const tail = direct ? 0 : 0.46 * smoothstep(BEARING_DIAGONAL, core, distance)
      // The first stroke crushes the courses. Let the failed subgrade
      // follow on the downstroke, rather than opening the entire pit at once.
      const stroke = (1 - tail) * (1 - 0.6 * failure)
      this.relief[i] += (destination - this.relief[i]) * stroke
    }
    // Dense ribbons transmit shear sooner than the compliant fill between
    // them. The same lens controls the rise, the break and plate release.
    const travel = distance - BEARING_DIAGONAL
    const run = failure ? travel * (1 + 0.56 * failure * soft) : travel
    const ticks = direct ? FALL + 1 : RESPONSE + Math.floor(run / FRONT_STEP)
    if (!pending) this.front[this.moving++] = i
    if (!pending || ticks < pending) this.remaining[i] = Math.min(255, ticks)
    this.target[i] = destination
  }

  private advanceFront(): void {
    const { grid, front, remaining, relief, target } = this
    const n = grid.cols
    let active = 0
    // Contact rows run forwards, lips backwards. Overlapping fronts can
    // revisit either in any order; close only the current run at a time.
    let row = -1,
      start = -n,
      lo = -1,
      hi = -1
    for (let k = 0; k < this.moving; k++) {
      const i = front[k]
      const left = --remaining[i]
      if (left) {
        if (active !== k) front[active] = i
        active++
      }
      if (left >= RESPONSE) continue
      const now = relief[i],
        end = target[i]
      if (!left) relief[i] = end
      else if (left >= FALL && end < now) {
        if (now < 0) {
          // Already compacted beneath the load. Only the shear tick can
          // change the exposed surface before the second stroke begins.
          if (left !== FALL + 1) continue
        } else {
          // Integrate a smooth attack to the crest. A shallow skim folds
          // less than a full cut; adjacent slabs turn on different edges.
          const stroke = Math.max(0, -end)
          const jack = 0.74 + (hash32(this.seed ^ i) & 255) * 0.0024
          relief[i] += ATTACK[left] * Math.min(2.05, (0.84 + 0.16 * stroke) * jack, stroke * 1.12)
        }
      } else {
        // Ratio of successive smoothstep remainders. No cached start
        // height: a second blow can change the end without resetting age.
        const weight = end > now ? RISE[left] : DROP[left]
        relief[i] = end + (now - end) * weight
      }
      if (i < start || i >= start + n) {
        if (lo !== hi) grid.mark(lo)
        if (hi >= 0) grid.mark(hi)
        row = Math.floor(i / n)
        start = row * n
        lo = hi = i
      } else if (i < lo) lo = i
      else if (i > hi) hi = i
      this.writePost(i, this.tonnes[i] ? this.fill(i) : 0, false, row)
    }
    if (hi >= 0) {
      if (lo !== hi) grid.mark(lo)
      grid.mark(hi)
      this.surfaceChanged = true
    }
    this.moving = active
  }

  // Bound the wave, not the total runout. New toes stay queued for the next
  // step; stable terrain does no work, independent of the size of the city.
  settle(refresh?: (key: number) => void): void {
    if (this.moving) this.advanceFront()
    const work = Math.min(this.count, 1024)
    for (let k = 0; k < work; k++) {
      const i = this.pending[this.head]
      if (++this.head === this.pending.length) this.head = 0
      this.count--
      this.queued[i] = 0
      if (this.tonnes[i]) this.slump(i)
    }
    if (!this.surfaceChanged) return
    this.grid.revision++
    if (refresh) for (let k = 0; k < this.dirty; k++) refresh.call(this, this.changed[k])
    this.refreshed = this.edits
    this.dirty = 0
    this.surfaceChanged = false
  }

  // A falling deck has little work left for excavation. Concentrate the
  // lateral squeeze at one exposed road joint ahead of the bearing, rather
  // than spending it on a millimetre-high ring beneath the rubble.
  private leadingJoint(rim: number, hit: DamageEvent): number {
    const { cols, step, x, z, material } = this.grid
    const vx = hit.direction?.x ?? 0,
      vz = hit.direction?.z ?? 0
    const speed = Math.sqrt(vx * vx + vz * vz)
    let best = -Infinity,
      joint = -1
    for (let r = rim; r < this.posts.length; r++) {
      const i = this.posts[r]
      if (material[i] !== Material.Road || this.remaining[i] || this.relief[i] < 0) continue
      const dx = x + (i % cols) * step - hit.from.x,
        dz = z + Math.floor(i / cols) * step - hit.from.z
      const run = Math.sqrt(dx * dx + dz * dz)
      const lead = (dx * vx + dz * vz) / Math.max(step, run * speed)
      const score = lead + 0.09 * run + (hash32(i ^ this.seed) & 255) * 0.0014
      if (score > best) {
        best = score
        joint = r
      }
    }
    return joint
  }

  // A shot may enter and leave a moving crest without ever touching the
  // still plane. Cast just its centreline; the post sweep below catches
  // glancing pressure and off-centre contact with the bank.
  private intercept(flow: Hydraulics, hit: DamageEvent): void {
    const a = hit.from,
      b = hit.to ?? a
    if (Math.min(a.y, b.y) > flow.high + Math.max(hit.radius, hit.endRadius)) return
    if (a !== b) {
      const path = this.path,
        contact = this.crossingHit
      const dx = b.x - a.x,
        dy = b.y - a.y,
        dz = b.z - a.z
      const length = Math.sqrt(dx * dx + dy * dy + dz * dz)
      if (length) {
        set(path.origin, a.x, a.y, a.z)
        set(path.direction, dx / length, dy / length, dz / length)
        path.range = contact.distance = length
        contact.id = -1
        flow.trace(path, contact)
        if (contact.id !== -1) {
          const t = contact.distance / length
          set(this.spray, a.x + t * dx, a.y + t * dy, a.z + t * dz)
          this.splash = 1
          return
        }
      }
    }
    // The load may already be immersed, with no crossing this step.
    const p = Math.abs(a.y - this.waterCeiling) <= Math.abs(b.y - this.waterCeiling) ? a : b
    const level = flow.level(p.x, p.z)
    if (level === -Infinity) return
    set(this.spray, p.x, level, p.z)
    this.splash =
      p.y < level && p.y >= this.height(p.x, p.z) - 0.05
        ? 1 / (1 + (level - p.y) / (1 + Math.max(hit.radius, hit.endRadius)))
        : damageWeight(hit, this.spray)
  }

  // Small rounds can fall between posts, or beyond the deformable grid.
  // A submerged foot still displaces the water column above its sole.
  private waterContact(hit: DamageEvent, flow: Hydraulics | undefined, low: number, radius: number) {
    const a = hit.from,
      b = hit.to ?? a
    for (const p of this.planes) {
      if (flow && p === this.chart) {
        this.intercept(flow, hit)
        continue
      }
      if (low > p.y + radius + 1e-6) continue
      const t = b.y === a.y ? 0 : clamp((p.y - a.y) / (b.y - a.y), 0, 1)
      const x = a.x + t * (b.x - a.x),
        z = a.z + t * (b.z - a.z)
      if (!covers(p, x, z)) continue
      const bed = this.sample(x, z, p)
      if (bed >= p.y) continue
      const y = a.y + t * (b.y - a.y)
      const w =
        y < p.y && y >= bed - 0.05
          ? 1 / (1 + (p.y - y) / (1 + Math.max(hit.radius, hit.endRadius)))
          : damageWeight(hit, set(this.point, x, p.y, z))
      if (w > this.splash) {
        this.splash = w
        set(this.spray, x, p.y, z)
      }
    }
  }

  private reserve(slots: number): void {
    // Share one backing store. The float64 projection starts on an
    // eight-byte boundary even when the footprint has an odd post count.
    const size = Math.min(this.grid.heights.length, Math.max(slots, 2 * (this.posts?.length ?? 0)))
    const storage = new ArrayBuffer(16 * size)
    this.posts = new Uint32Array(storage, 0, size)
    this.weights = new Float32Array(storage, 4 * size, size)
    this.distances = new Float64Array(storage, 8 * size, size)
  }

  private wetPost(
    hit: DamageEvent,
    flow: Hydraulics | undefined,
    spray: boolean,
    i: number,
    x: number,
    y: number,
    z: number,
  ): boolean {
    const sea = flow
      ? flow.level(x, z)
      : this.chart
        ? this.grid.wetness[i] === 255
          ? this.chart.y
          : -Infinity
        : this.water(x, z)
    if (sea <= y) return false
    if (spray && this.splash < 1) {
      const w = damageWeight(hit, set(this.point, x, sea, z))
      if (w > this.splash) {
        this.splash = w
        set(this.spray, x, sea, z)
      }
    }
    return true
  }

  // A free-air fuel burst loads the column under its seat, once, not
  // once per wet post. The focused (quadratic) rupture pays for its own
  // sectors in Tide; directed strikes and electrical loads have their own
  // contacts too. Use the exact intercept, never a distant wet fringe.
  private loadWater(hit: DamageEvent, sea: Hydraulics): void {
    const { x, y, z } = this.spray
    const depth = y - this.height(x, z)
    const gap = hit.from.y - y
    if (depth <= 0 || gap < -depth || this.splash < 0.2) return
    // J is specified per 5 m². Integrate a tapered disc of pressure
    // against its water mass; only the downward part couples.
    // At immersion no air gap remains. Impound prices the outward surge
    // against the live current and rejects disconnected columns.
    const radius = Math.min(8, 0.32 * hit.radius)
    const area = Math.PI * radius * radius
    const coupling = 1 - 0.68 * smoothstep(-0.6, 0.5, gap)
    const j = (hit.impulse * this.splash * area * coupling) / 10
    const speed = Math.min(8, j / (RHO * area * Math.max(0.25, depth)))
    sea.plunge(x, z, radius, speed, 0.5 * j * speed, hit.source, hit.instigator)
  }

  // Project the swept volume to a strip of grid rows, then test the actual
  // height in 3D. A long oblique laser must not cut the whole rectangle below.
  deform(hit: DamageEvent): void {
    this.volume = this.fracture = this.splash = this.plates = 0
    this.roadArea = this.roadWork = 0
    set(this.shoulder, 0, 0, 0)
    this.cracked = false
    if (hit.amount <= 0 && !hit.impulse) return
    const a = hit.from,
      b = hit.to ?? a
    const flow = this.hydraulics?.active ? this.hydraulics : undefined
    const tide = flow ? Math.max(this.waterCeiling, flow.high) : this.waterCeiling
    const radius = Math.max(hit.radius, hit.endRadius)
    const low = Math.min(a.y, b.y)
    if (low <= tide + radius + 1e-6) this.waterContact(hit, flow, low, radius)
    if (
      this.splash &&
      this.hydraulics &&
      hit.kind === 'blast' &&
      !hit.to &&
      !hit.direction &&
      hit.radius > 0 &&
      hit.falloff === 'linear' &&
      hit.impulse > 0 &&
      hit.amount > 0 &&
      hit.groundCoupling !== 0
    )
      this.loadWater(hit, this.hydraulics)
    // An impulse can clip the bank without its centre touching water.
    // Search the same swept footprint, but do no work on the solid bed.
    const pressureOnly = hit.kind === 'roar' || hit.amount <= 0
    if (pressureOnly && (!this.planes.length || this.splash === 1)) return
    const beam = hit.kind === 'beam',
      blast = hit.kind === 'blast',
      heat = beam || hit.kind === 'thermal' || blast
    const kinetic = hit.kind === 'kinetic',
      foot = kinetic && hit.source === PLAYER_ID
    const share = Math.max(0, hit.groundCoupling ?? 1)
    // Falling members and fragments have already spent most of their work.
    // A parent ID alone cannot distinguish them from a direct explosive hit.
    const bearing = kinetic && !foot && share > 0 && share < 1
    const coupling = kinetic && !bearing && hit.amount < 22 ? 0 : share
    const g = this.grid,
      step = g.step,
      n = g.cols
    const pad = step * 0.55
    // A lip alone cannot displace anything. Keep the exact water intercept
    // above even when the bearing is outside the grid or misses every post.
    const spray = this.splash < 1 && low <= tide + radius + 1e-6
    let soil = !pressureOnly && low <= this.highest + radius + pad + 1e-6
    if (!soil && !spray) return
    // Pressure has neither a post-sized bearing nor a lateral squeeze.
    const reach = soil ? pad + radius + Math.max(step * 1.3, 0.2 * radius) : radius + 1e-6
    const dx = b.x - a.x,
      dy = b.y - a.y,
      dz = b.z - a.z
    const span2 = dx * dx + dy * dy + dz * dz
    // Clip the airborne portion of an oblique sweep before reserving
    // any rows. Keep the full lip and project onto the original segment:
    // neither the taper nor the point of closest approach changes.
    const high = (spray ? Math.max(tide, this.highest) : this.highest) + reach + 1e-6
    const start = a.y > high ? (high - a.y) / dy : 0
    const end = b.y > high ? (high - a.y) / dy : 1
    const xa = a.x + start * dx,
      xb = a.x + end * dx
    const za = start ? a.z + start * dz : a.z,
      zb = end === 1 ? b.z : a.z + end * dz
    const left = Math.max(0, Math.ceil((Math.min(xa, xb) - reach - g.x) / step))
    const right = Math.min(n - 1, Math.floor((Math.max(xa, xb) + reach - g.x) / step))
    const z0 = Math.max(0, Math.ceil((Math.min(za, zb) - reach - g.z) / step))
    const z1 = Math.min(g.rows - 1, Math.floor((Math.max(za, zb) + reach - g.z) / step))
    if (left > right || z0 > z1) return
    if (soil && !coupling && !heat) {
      soil = this.hasFill(left, right, z0, z1)
      if (!soil && !spray) return
    }
    // Each row spans at most two reaches along Z projected onto X, plus
    // its own two end caps. A diagonal beam need not reserve its rectangle.
    const width = right - left + 1
    const span = dz ? Math.ceil((2 * reach * (1 + Math.abs(dx / dz))) / step) + 1 : width
    const slots = Math.min(span, width) * (z1 - z0 + 1)
    if (soil && (!this.posts || slots > this.posts.length)) this.reserve(slots)
    const depth =
      hit.kind === 'thermal' ? 0 : Math.min(7, hit.amount * (beam ? 0.04 : foot ? 0.022 : 0.016))
    // A broad, strongly coupled load can punch through the compacted
    // layer into weaker fill. A walking sole only compresses the surface.
    const failure = foot
      ? smoothstep(BEARING_DIAGONAL, 2.7 * BEARING_DIAGONAL, Math.min(hit.radius, hit.endRadius)) *
        smoothstep(0.85, 2.55, depth * coupling)
      : 0
    // A tapered sweep can have a different closest point at each radius;
    // a screened blast must query transmission at both original radii.
    const uniform = !hit.exposure && (!hit.to || hit.radius === hit.endRadius)
    const inner = hit.radius + pad,
      outer = hit.radius + (reach - radius)
    const inner2 = inner * inner,
      outer2 = outer * outer
    const flat = hit.falloff === 'flat',
      quadratic = hit.falloff === 'quadratic'
    const posts = this.posts,
      weights = this.weights,
      distances = this.distances,
      heights = g.heights
    let contacts = 0,
      rim = soil ? this.posts.length : 0,
      area = 0
    for (let row = z0; row <= z1; row++) {
      const z = g.z + row * step,
        rz = z - a.z,
        rowDot = dz * rz
      let x0 = left,
        x1 = right
      if (dx && dz) {
        const xa = a.x + dx * clamp((z - reach - a.z) / dz, 0, 1)
        const xb = a.x + dx * clamp((z + reach - a.z) / dz, 0, 1)
        x0 = Math.max(left, Math.ceil((Math.min(xa, xb) - reach - g.x) / step))
        x1 = Math.min(right, Math.floor((Math.max(xa, xb) + reach - g.x) / step))
      }
      if (!soil) {
        for (let col = x0; col <= x1; col++) {
          const i = row * n + col
          if (heights[i] >= tide || (!flow && this.chart && g.wetness[i] !== 255)) continue
          this.wetPost(hit, flow, true, i, g.x + col * step, heights[i], z)
          if (this.splash === 1) return
        }
        continue
      }
      for (let col = x0; col <= x1; col++) {
        const i = row * n + col,
          x = g.x + col * step,
          y = heights[i]
        let d2 = 0,
          w = 0
        if (uniform) {
          // Same closed projection as segmentDistanceSq, with a shared
          // axis and row ordinate. The dry sweep needs no point vectors.
          let u = x - a.x,
            v = y - a.y,
            h = rz
          if (span2) {
            const dot = dx * u + dy * v + rowDot
            const t = dot <= 0 ? 0 : dot >= span2 ? 1 : dot / span2
            u -= t * dx
            v -= t * dy
            h -= t * dz
          }
          d2 = u * u + v * v + h * h
          if (d2 > outer2) {
            // Deep water can take the blow above an untouched bed. On a
            // level sweep the water and bed use the same axial projection.
            if (y < tide && spray && this.splash < 1 && (dy || u * u + h * h <= radius * radius))
              this.wetPost(hit, flow, true, i, x, y, z)
            continue
          }
          if (d2 <= inner2) {
            w = flat || !d2 ? 1 : 1 - Math.sqrt(d2) / inner
            if (quadratic) w *= w
          }
        }
        // After resolving the splash only the dry lip needs a sounding;
        // load() checks the actual contact against the then-current bed.
        const sound = y < tide && spray && this.splash < 1
        const wet = sound && this.wetPost(hit, flow, true, i, x, y, z)
        if (!uniform) w = damageWeight(hit, set(this.point, x, y, z), pad)
        // The lightly loaded fringe takes the lateral squeeze instead of
        // leaving an intact, flat strip between the shear and the heave.
        if (!w || (w < 0.13 * failure && !this.tonnes[i])) {
          if (!depth) continue
          const submerged = wet || (!sound && y < tide && this.wetPost(hit, flow, false, i, x, y, z))
          if (!submerged) {
            if (
              w ||
              (uniform
                ? flat || Math.sqrt(d2) < outer
                : damageWeight(hit, this.point, reach - radius))
            ) {
              posts[--rim] = i
              distances[rim] = d2
            }
            continue
          }
          if (!w) continue
        }
        if (!coupling && !this.tonnes[i] && !heat) continue
        posts[contacts] = i
        distances[contacts] = d2
        // Contacts have positive weight. Carry the moving-water sample
        // in its sign, without reserving another map for the footprint.
        weights[contacts++] = wet && flow ? -w : w
        if (bearing) area += smoothstep(0, 0.82, w) * step * step
      }
    }
    if (!contacts) return

    // Integrate the actual loaded footprint before yielding any of it. A wider
    // or longer patch spreads the same work; a graze cannot amplify its peak.
    const scale = bearing ? BEARING_AREA / Math.max(BEARING_AREA, area) : 0
    // With an incomplete splash every contact below tide was sounded.
    // A single intervening bed edit can open a newly connected basin.
    const sounded = flow && spray && this.splash < 1 ? this.edits : -1
    this.load(hit, contacts, rim, depth, coupling, scale, failure, uniform, flow, tide, reach, sounded)
  }

  private compress(
    i: number,
    old: number,
    grain: number,
    radius: number,
    work: number,
    rims: number,
  ): number {
    const density = this.tonnesPerMeter
    // Count mass per area: a denser, thinner mat must not suddenly
    // expose the bed to fresh hits.
    const spread = 1 + this.tonnes[i] / (density * (0.32 + 0.055 * radius))
    const bed = work / (spread * spread)
    const fines = (work - bed) * density
    const loose = this.tonnes[i] - this.packed[i]
    this.swept = rims ? Math.min(loose, 1.4 * fines) : 0
    this.compacted = Math.min(loose - this.swept, (fines - 0.25 * this.swept) / VOID)
    const rut = Math.max(0, -old)
    const strength = this.skin[i] === Material.Concrete ? 1.25 : 1
    return bed / (strength + 0.28 * grain + 5 * rut * rut)
  }

  private load(
    hit: DamageEvent,
    contacts: number,
    rim: number,
    depth: number,
    coupling: number,
    scale: number,
    failure: number,
    uniform: boolean,
    flow: Hydraulics | undefined,
    tide: number,
    reach: number,
    sounded: number,
  ): void {
    const a = hit.from,
      b = hit.to ?? a
    const g = this.grid,
      step = g.step,
      n = g.cols
    const foot = hit.kind === 'kinetic' && hit.source === PLAYER_ID
    const blast = hit.kind === 'blast',
      heat = blast || hit.kind === 'thermal' || hit.kind === 'beam'
    const radius = Math.max(hit.radius, hit.endRadius)
    const rims = this.posts.length - rim
    const shock = (foot || blast) && depth * coupling >= 0.45
    const print = foot && !shock && hit.falloff === 'linear'
    const direct = !scale && coupling > 0
    // Broad impacts can directly load several bearings at once. Don't lift
    // an intact island under each foot while the bed between them vanishes.
    const core = Math.max(BEARING_DIAGONAL, Math.min(hit.radius, hit.endRadius) * 0.6)
    let best = 0,
      strongest = 0,
      peakRoad = 0,
      shifted = 0,
      closest = Infinity
    // Scorched and displaced posts arrive in raster order. Record the
    // endpoints of their union, even on rows with no immediate stroke.
    let first = -1,
      last = -1,
      row = -1,
      rowEnd = -1
    const posts = this.posts,
      weights = this.weights,
      relief = this.relief,
      remaining = this.remaining,
      tonnes = this.tonnes
    const { scorch, heights, material } = g
    const area = step * step
    for (let k = 0; k < contacts; k++) {
      const i = posts[k],
        w = Math.abs(weights[k]),
        old = remaining[i] ? this.target[i] : relief[i]
      if (old <= -8.5 && (!heat || scorch[i] === 255) && !tonnes[i]) continue
      const grain = (hash32(i ^ this.seed) & 255) / 255
      // The hot pressure front scours a mottled patch even outside the cut.
      // This is peak exposure, not another additive fuel dose: the actual
      // spill, when present, is delivered separately by the fire receiver.
      const quenched =
        heat && (flow || blast) && heights[i] < tide && this.submergedPost(i, flow, sounded, weights[k])
      let burn = 0
      if (heat && !quenched) {
        // A film can boil off before the hot gas chars the course. The
        // fixed wetness map includes rain; only the moving sea leaves film.
        let dose = w * hit.amount
        if (blast) {
          let damp = g.wetness[i] / 255
          if (flow) {
            const { x, z } = this.postPoint(i)
            damp = Math.max(damp, flow.film(x, z))
          }
          dose = Math.max(0, dose - 18 * damp)
        }
        const char = scorch[i] + dose * 3
        if (char >= 255) burn = 255
        else {
          const exposure = blast ? dose * (5 + 2 * grain) : 0
          burn = Math.min(255, Math.ceil(Math.max(exposure, char)))
        }
      }
      const t = w < 0.82 ? w / 0.82 : 1
      const influence = t * t * (3 - 2 * t)
      const push = depth * influence
      let cut = 0,
        swept = 0,
        compacted = 0,
        soft = 0
      if (direct) {
        let stroke = push * (0.83 + grain * 0.34)
        if (failure) {
          soft = this.subgrade(i)
          stroke += failure * (this.collapse(depth, influence, w, soft, grain) - stroke)
        } else if (foot && w < 0.82) stroke *= this.edgeStress(i, hit, w, radius)
        else if (blast && !hit.to) {
          // A near-contact charge couples through a finite bearing.
          // Farther out, grazing pressure skims a hard skin rather than
          // doing the same normal work as it would in loose soil.
          const hard = material[i] === Material.Concrete || material[i] === Material.Stone
          const resistance = hard ? 0.46 : material[i] === Material.Road ? 0.32 : 0.12
          const x = g.x + (i % n) * step - a.x
          const z = g.z + Math.floor(i / n) * step - a.z
          const side = x * x + z * z
          const normal = heights[i] - a.y
          stroke *= 1 - (resistance * side) / (side + normal * normal + BEARING_AREA / Math.PI)
        }
        cut = stroke * coupling
        if (tonnes[i]) {
          if (rims) swept = this.massAtDepth(i, stroke * (foot ? 2.4 : 1))
          cut -= this.fill(i)
        }
        if (print && old < 0) {
          // Only increased pressure digs deeper on a second step.
          if (!this.tonnes[i] && old > -COURSE && cut > 0.02 && g.scorch[i] < 92)
            this.abrade(i, cut, grain)
          cut += old
        }
      } else if (scale) {
        cut = this.compress(i, old, grain, radius, push * coupling * scale, rims)
        swept = this.swept
        compacted = this.compacted
      } else if (rims && this.tonnes[i]) {
        // A pressure wave can skim only loose aggregate.
        const loose = this.tonnes[i] - this.packed[i]
        swept = Math.min(loose, Math.min(push, 0.035 * influence) * this.tonnesPerMeter)
      }
      cut = Math.min(old + 8.5, cut)
      if (cut < 0.0005) cut = 0
      if (!cut && !swept && !compacted && burn <= scorch[i]) continue
      if (burn) {
        // An already torn plate may be heated without a change in height.
        // Only its pigment changes; don't wake sleeping physical bearings.
        if (scorch[i] <= 92 && burn !== scorch[i] && relief[i])
          this.remesh?.(i % n, Math.floor(i / n))
        scorch[i] = burn
      }
      if (swept) {
        this.remove(i, swept)
        shifted += swept
      }
      if (compacted) this.packed[i] = Math.min(this.tonnes[i], this.packed[i] + compacted)
      if (cut) {
        const y = heights[i]
        const end = Math.fround(old - cut)
        const distance = uniform
          ? this.distances[k]
          : shock || w >= best
            ? segmentDistanceSq(a, b, this.postPoint(i))
            : 0
        const range = shock ? Math.sqrt(distance) : 0
        this.displace(i, end, range, core, failure, soft)
        this.volume += (old - end) * step * step
        const crack = old > -0.025 && end <= -0.025
        const shear = old > -COURSE && end <= -COURSE
        if (
          (crack || shear) &&
          (y >= tide ||
            (heat && (flow || blast) ? !quenched : !this.submergedPost(i, flow, sounded, weights[k])))
        ) {
          if (crack) this.cracked = true
          if (shear) {
            this.fracture += area
            if (material[i] === Material.Road || material[i] === Material.Concrete) {
              posts[this.plates++] = i
              if (material[i] === Material.Road) {
                this.roadArea += area
                this.roadWork += Math.min(1, old - end) * step * step
                if (cut > peakRoad) {
                  peakRoad = cut
                  this.postPoint(i, this.tear)
                }
              }
              if (failure && range > core && this.relief[i] >= 0) {
                // Intact asphalt carries the fold farther than jointed
                // paving. Pick the load path before changing any lip posts.
                const strength = (g.material[i] === Material.Road ? 2 : 1) - 0.44 * soft - 0.3 * w
                if (strength > strongest) {
                  strongest = strength
                  const p = this.postPoint(i)
                  set(this.shoulder, p.x - a.x, 0, p.z - a.z)
                }
              }
            }
          }
        }
        if (w > best || (w === best && distance < closest)) {
          best = w
          closest = distance
          this.paving = g.material[i]
          this.postPoint(i, this.strike)
        }
      }
      // A scheduled cut by itself has not changed the sampled surface.
      const changed = swept || compacted || (cut && (remaining[i] <= 1 || relief[i] !== old))
      if (!changed && !burn) continue
      if (i >= rowEnd) {
        if (last !== first) g.mark(last)
        g.mark(i)
        first = i
        row = Math.floor(i / n)
        rowEnd = (row + 1) * n
      }
      last = i
      if (changed) this.writePost(i, tonnes[i] ? this.fill(i) : 0, shock, row)
    }
    if (last >= 0) {
      if (last !== first) g.mark(last)
      this.surfaceChanged = true
    }
    // Without a receiving rim the loose layer was left in place. In
    // particular a map-spanning pressure front cannot pile it on one post.
    if (rims && (shifted || this.volume))
      this.heave(hit, rim, shifted, scale > 0, strongest, failure, shock, core, uniform, coupling, reach)
  }

  private postPoint(i: number, out = this.point): V3 {
    const g = this.grid
    return set(out, g.x + (i % g.cols) * g.step, g.heights[i], g.z + Math.floor(i / g.cols) * g.step)
  }

  private submergedPost(
    i: number,
    flow: Hydraulics | undefined,
    sounded: number,
    weight: number,
  ): boolean {
    if (sounded === this.edits) return weight < 0
    const { x, y, z } = this.postPoint(i)
    return (flow ? flow.level(x, z) : this.water(x, z)) > y
  }

  // The heel bears squarely, but the unloaded edge follows seams
  // in the same subgrade as a broad failure. A push-off transfers
  // stress from the trailing to the leading side of the print.
  private edgeStress(i: number, hit: DamageEvent, w: number, radius: number): number {
    const dir = hit.direction
    let drag = 0
    if (dir && (dir.x || dir.z)) {
      const { cols, step, x, z } = this.grid
      const dx = x + (i % cols) * step - hit.from.x,
        dz = z + Math.floor(i / cols) * step - hit.from.z
      drag = clamp((dx * dir.x + dz * dir.z) / Math.max(step, radius), -1, 1)
    }
    return 1 + (0.82 - w) * (0.45 * this.subgrade(i) + 0.68 * drag)
  }

  private abrade(i: number, pressure: number, grain: number): void {
    const g = this.grid
    const material = g.material[i]
    if (material !== Material.Road && material !== Material.Concrete) return
    const dose = Math.min(92, g.scorch[i] + Math.round(pressure * (110 + 160 * grain)))
    this.stain(i, dose)
    this.surfaceChanged = true
  }

  private collapse(depth: number, influence: number, w: number, soft: number, grain: number): number {
    // Concentrate the stroke under the bearing instead of excavating
    // a wider disc. Tamp out grain-scale relief only under peak load.
    const stress = w * (1 + 0.38 * soft + 0.18 * (grain - 0.5))
    const shear = smoothstep(0.16, 0.47, stress)
    const tamp = smoothstep(0.46, 0.92, w)
    const seam = (0.32 * soft + 0.13 * (grain - 0.5)) * (1 - tamp)
    return depth * (0.07 * influence + (2.45 + seam) * shear + 0.5 * tamp)
  }

  private heave(
    hit: DamageEvent,
    rim: number,
    shifted: number,
    bearing: boolean,
    strongest: number,
    failure: number,
    shock: boolean,
    core: number,
    uniform: boolean,
    coupling: number,
    reach: number,
  ): void {
    const a = hit.from,
      b = hit.to ?? a
    const step = this.grid.step
    const radius = Math.max(hit.radius, hit.endRadius)
    const rims = this.posts.length - rim
    const budget = (0.24 * this.volume) / (step * step)
    const joint = bearing && budget > 0.055 && hit.impulse > 55 ? this.leadingJoint(rim, hit) : -1
    const crease = joint < 0 ? 0 : Math.min(0.21, budget * 0.86)
    let lift = Math.min(1.25, (budget - crease) / rims)
    if (strongest) lift = this.fold(rim, a, radius, reach, failure, budget)
    const mass = shifted / rims
    for (let r = rim; r < this.posts.length; r++) {
      const i = this.posts[r]
      const old = this.remaining[i] ? this.target[i] : this.relief[i]
      if (lift && old >= 0) {
        const cap = strongest ? this.weights[r] : 0.55 + (hash32(this.seed ^ i) & 255) / 470
        const rise = strongest
          ? lift * cap
          : Math.min(cap - old, lift * cap + (r === joint ? crease : 0))
        if (rise > 0) {
          let distance = 0
          // Skipping fines can have raised this lip since the initial sweep.
          if (shock && uniform && !mass) distance = Math.sqrt(this.distances[r])
          else if (shock) distance = Math.sqrt(segmentDistanceSq(a, b, this.postPoint(i)))
          this.displace(i, old + rise, distance, core, 0, 0)
          // A kink strips the original flat coating; its paint now rides
          // on the pitched fragment, not on a second copy below it.
          if (r === joint) this.course[i] = Material.Stone
        }
      }
      if (mass) this.scatter(i, hit, mass, coupling, radius)
      if (mass || (!this.remaining[i] && this.relief[i] !== old)) this.publish(i)
    }
  }

  private scatter(i: number, hit: DamageEvent, mass: number, coupling: number, radius: number): void {
    // Debit only the actual accepted mass: an off-map throw stays at the lip.
    let thrown = 0
    const spray = hash32(hash32(this.seed ^ i) ^ hit.id)
    if (coupling && (spray & 3) === 0) {
      const { x, z } = this.postPoint(i)
      const dx = x - hit.from.x,
        dz = z - hit.from.z
      const distance = Math.hypot(dx, dz)
      if (distance > 0) {
        const skip =
          (this.grid.step + ((spray >>> 8) & 255) * Math.min(0.03, radius * 0.006)) / distance
        thrown = this.transferRubble(x + dx * skip, z + dz * skip, 0.7 * mass)
      }
    }
    this.add(i, mass - thrown)
  }

  // Redistribute the same displaced volume into a folded shoulder.
  // Reuse the free back of the weight buffer for each post's capacity.
  private fold(rim: number, a: V3, radius: number, reach: number, failure: number, budget: number) {
    const g = this.grid,
      step = g.step,
      n = g.cols
    const axis = normalize(this.shoulder, this.shoulder)
    let capacity = 0
    for (let r = rim; r < this.posts.length; r++) {
      const i = this.posts[r]
      const old = this.remaining[i] ? this.target[i] : this.relief[i]
      if (old < 0) {
        this.weights[r] = 0
        continue
      }
      const dx = g.x + (i % n) * step - a.x,
        dz = g.z + Math.floor(i / n) * step - a.z
      const range = Math.sqrt(dx * dx + dz * dz)
      const side = (axis.x * dx + axis.z * dz) / Math.max(step, range)
      // The stiff lane carries the primary fold. Soft pockets also vent
      // radially in short ridges through the verges on the unloaded side.
      const edge = 1 - smoothstep(radius - step, reach, range)
      const fold = smoothstep(-0.32, 0.96, side)
      const grain = (hash32(this.seed ^ i) & 255) / 255
      const soft = this.subgrade(i)
      const verge = this.skin[i] === Material.Road ? 0 : 0.48
      const ridge = 2.1 * fold + verge + 1.8 * smoothstep(0.07, 0.76, soft)
      const cap = (0.37 + 0.57 * grain) * (1 + failure * (ridge * edge - 0.54))
      this.weights[r] = Math.max(0, cap - old)
      capacity += this.weights[r]
    }
    return capacity ? Math.min(1, budget / capacity) : 0
  }

  trace(ray: Ray, nearest: RayHit): void {
    if (ray.ignore === TERRAIN_ID) return
    const o = ray.origin,
      d = ray.direction,
      g = this.grid
    for (const p of this.planes) {
      if (p === this.chart && this.hydraulics?.active) {
        this.hydraulics.trace(ray, nearest)
        continue
      }
      const t = d.y ? (p.y - o.y) / d.y : p.y === o.y ? 0 : Infinity
      if (t < 0 || t > ray.range || t > nearest.distance) continue
      const x = o.x + d.x * t,
        z = o.z + d.z * t
      if (covers(p, x, z) && this.sample(x, z, p) < p.y)
        recordHit(ray, nearest, t, TERRAIN_ID, 'water', g.heights.length, UP)
    }
    // Each triangle lies below the highest post. Skip the airborne part
    // of a cast, keeping more than the solver's contact epsilon at entry.
    let entry = 0
    if (o.y > this.highest + 1e-6) {
      if (d.y >= 0) return
      entry = (this.highest + 1e-6 - o.y) / d.y
      if (entry > ray.range || entry > nearest.distance) return
    }
    const u = (o.x - g.x) / g.step,
      v = (o.z - g.z) / g.step
    const dx = d.x / g.step,
      dz = d.z / g.step,
      nx = g.cols - 1,
      nz = g.rows - 1
    if ((!dx && (u < 0 || u > nx)) || (!dz && (v < 0 || v > nz))) return
    let t = Math.max(
      entry,
      dx ? ((dx > 0 ? 0 : nx) - u) / dx : 0,
      dz ? ((dz > 0 ? 0 : nz) - v) / dz : 0,
    )
    const end = Math.min(
      ray.range,
      nearest.distance,
      dx ? ((dx > 0 ? nx : 0) - u) / dx : Infinity,
      dz ? ((dz > 0 ? nz : 0) - v) / dz : Infinity,
    )
    if (t > end) return
    let x = clamp(Math.floor(u + dx * t), 0, nx - 1),
      z = clamp(Math.floor(v + dz * t), 0, nz - 1)
    // A cell can have a peak on its diagonal even with both endpoints above
    // ground. Split there, then solve the two linear height differences exactly.
    const h = g.heights,
      n = g.cols
    while (x >= 0 && x < nx && z >= 0 && z < nz) {
      const tx = dx ? (x + (dx > 0 ? 1 : 0) - u) / dx : Infinity
      const tz = dz ? (z + (dz > 0 ? 1 : 0) - v) / dz : Infinity
      const exit = Math.min(tx, tz, end),
        i = x + z * n
      const split = dx + dz ? (x + z + 1 - u - v) / (dx + dz) : Infinity
      let stop = split > t && split < exit ? split : exit
      for (;;) {
        const s = u - x + t * dx,
          r = v - z + t * dz
        const far = s + r + (dx + dz ? (dx + dz) * (stop - t) * 0.5 : 0) > 1
        const y = far ? h[i + n + 1] : h[i]
        const gx = far ? y - h[i + n] : h[i + 1] - y
        const gz = far ? y - h[i + 1] : h[i + n] - y
        const gap = o.y + t * d.y - y - gx * (far ? s - 1 : s) - gz * (far ? r - 1 : r)
        const closing = dx * gx + dz * gz - d.y
        const at = gap <= 1e-8 ? t : closing > 0 ? t + gap / closing : Infinity
        if (at <= stop) {
          const normal = normalize(set(this.normal, -gx, g.step, -gz), this.normal)
          recordHit(ray, nearest, at, TERRAIN_ID, 'terrain', i, normal)
          return
        }
        t = stop
        if (stop === exit) break
        stop = exit
      }
      if (exit >= end) break
      if (tx <= tz) x += dx > 0 ? 1 : -1
      if (tz <= tx) z += dz > 0 ? 1 : -1
    }
  }
}
