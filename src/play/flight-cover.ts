import { SprayMesh } from '../city/canopy'
import { clamp, quat, rayAabb, rotate, scale, set, v3, type V3 } from '../core/math'
import { INSTANCE_WORDS, Material, Shape } from '../core/scene'
import type { FilmPage } from './film-plate'
import type { Footage } from './footage'

// The standing tree can be gone by playback. Its crown may now be split
// between the planting, a rolling log in dynamic and a parked rubble page.
// Survey only while choosing a shot. No new samples or retained film views.
export class FlightCover {
  private readonly boxes: number[] = []
  private readonly runs: { from: number, until: number, first: number, limit: number, top: number }[] = []
  private readonly origin = v3()
  private readonly ray = v3()
  private readonly lo = v3()
  private readonly hi = v3()
  private readonly inverse = quat()
  top = 0

  // A lot is not solid at the pickup or strike: its near edge may
  // already be torn out. Inspect just that exposure's local structure.
  static structure(history: Footage['history'], tick: number, site: V3): FlightCover {
    return new FlightCover(history, tick, tick, site, 18, true)
  }

  constructor(history: Footage['history'], start: number, end: number, center: V3, radius: number, solid = false) {
    // Footage holds the most recent exposure, including across a clipped
    // opening. A retained page often lasts the entire shot; project it once.
    const begin = history.findLastIndex(s => s.tick <= start)
    const last = history.findLastIndex(s => s.tick <= end)
    let pages = 0
    for (let k = begin; k <= last; k++) pages = Math.max(pages, history[k].pages.length)
    for (let j = 0; j < pages; j++) {
      let rows: Int32Array | undefined
      for (let k = begin; k <= last;) {
        const sample = history[k], page = sample.pages[j]
        k++
        while (k <= last && history[k].pages[j] === page) k++
        if (!page?.visible || !page.count || page.mesh && !(page.mesh instanceof SprayMesh)) continue
        const b = page.bounds
        if (b && (b.center.x - center.x) ** 2 + (b.center.z - center.z) ** 2 > (radius + b.radius) ** 2) continue
        // One shed limb can revise thousands of standing sprays. Keep
        // their intervals open rather than duplicating the whole street.
        if (k <= last && page.mesh) rows ??= new Int32Array(page.count)
        const first = this.boxes.length
        const until = history[k]?.tick ?? Infinity
        const top = this.project(page, center, radius, sample.tick, until, solid, rows)
        const limit = this.boxes.length
        if (limit === first) continue
        // Moving pages are disjoint in time. A standing row, on the
        // other hand, can outlive the page where it was first seen.
        this.runs.push({ from: sample.tick, until: rows ? Infinity : until, first, limit, top })
        this.top = Math.max(this.top, top)
      }
    }
  }

  private project(page: FilmPage, center: V3, radius: number, from: number, until: number, solid: boolean, rows?: Int32Array): number {
    const { words, data: d } = page
    let top = 0
    const limit = page.count * INSTANCE_WORDS
    for (let i = 0; i < limit; i += INSTANCE_WORDS) {
      const tag = words[i + 7] >>> 24
      if (solid) {
        // Box tags have shape zero. Don't occlude a contact behind glass
        // or with a custom mesh's unoccupied bounding volume.
        if (tag !== Material.Concrete && tag !== Material.Roof && tag !== Material.Metal &&
            tag !== Material.Stone && tag !== Material.Facade) continue
      } else if (tag !== (Shape.Mesh << 4 | Material.Leaf) && tag !== (Shape.Cylinder << 4 | Material.Wood) &&
          !(page.forks !== undefined && tag === Material.Wood)) continue
      const a = d[i + 4], b = d[i + 5], c = d[i + 6]
      if (!a || !b || !c) continue // shed from this exposure
      const x = d[i], y = d[i + 1], z = d[i + 2]
      if ((x - center.x) ** 2 + (z - center.z) ** 2 > (radius + (a + b + c) * 0.5) ** 2) continue
      // Sparse page projections are borrowed. Keep just the local envelope
      // and its attitude, not a reference into a later exposure's scratch.
      const q = d[i + 8], r = d[i + 9], s = d[i + 10], w = d[i + 11]
      const boxes = this.boxes
      if (rows) {
        const row = i / INSTANCE_WORDS, j = rows[row] - 1
        if (j >= 0 && boxes[j + 4] === from && boxes[j] === x && boxes[j + 1] === y && boxes[j + 2] === z &&
            boxes[j + 6] === a && boxes[j + 7] === b && boxes[j + 8] === c &&
            boxes[j + 9] === q && boxes[j + 10] === r && boxes[j + 11] === s && boxes[j + 12] === w) {
          boxes[j + 4] = until
          continue
        }
        rows[row] = boxes.length + 1
      }
      const span = 0.5 * Math.sqrt(a * a + b * b + c * c)
      top = Math.max(top, y + span)
      boxes.push(x, y, z, from, until, span, a, b, c, q, r, s, w)
    }
    return top
  }

  // A world-axis box around a turned palm can close both ends of an
  // otherwise open lane. Test the actual oriented span on sphere hits.
  blocks(a: V3, b: V3, at: number, through = at, pad = 0.7, reach = 1): boolean {
    const padding = Math.sqrt(3) * pad
    const floor = Math.min(a.y, b.y) - padding
    if (floor >= this.top) return false
    const x = b.x - a.x, y = b.y - a.y, z = b.z - a.z
    const inv = 1 / (x * x + y * y + z * z || 1)
    const { boxes: d, origin, ray, lo, hi, inverse } = this
    for (const run of this.runs) {
      if (floor >= run.top || at >= run.until || through < run.from) continue
      for (let i = run.first; i < run.limit; i += 13) {
        if (at >= d[i + 4] || through < d[i + 3]) continue
        const dx = a.x - d[i], dy = a.y - d[i + 1], dz = a.z - d[i + 2]
        const u = clamp(-(dx * x + dy * y + dz * z) * inv, 0, reach)
        if ((dx + x * u) ** 2 + (dy + y * u) ** 2 + (dz + z * u) ** 2 > (d[i + 5] + padding) ** 2) continue
        set(inverse, d[i + 9], d[i + 10], d[i + 11])
        inverse.w = -d[i + 12]
        rotate(inverse, set(origin, dx, dy, dz), origin)
        rotate(inverse, set(ray, x, y, z), ray)
        set(hi, d[i + 6] * 0.5 + pad, d[i + 7] * 0.5 + pad, d[i + 8] * 0.5 + pad)
        if (rayAabb(origin, ray, scale(hi, -1, lo), hi, reach) !== Infinity) return true
      }
    }
    return false
  }
}
