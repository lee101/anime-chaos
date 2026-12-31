import { gateBed, gateTop, gateWidth, gateX, gateZ, leafZ } from '../city/drydock'
import { copy, quat, set, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { STOREY } from '../core/world'
import type { BodyView, World } from '../core/world'
import { CAPILLARY } from './basin'
import type { Basin } from './basin'
import { SECTION_JOIN } from './compound'
import type { Compound } from './compound'
import { CraterField } from './crater'
import type { Chunk } from './debris'
import type { Shutters } from './shutters'
import type { Buildings } from './structures'

const TILE = 8
const EAST = 1
const SOUTH = 2

// On a double-step chart both nodes and face centres can land on terrain
// posts. Check the actual world-coordinate arithmetic once on each axis:
// even a small origin error would give a neighbouring post some weight.
function onPosts(origin: number, count: number, step: number): boolean {
  const half = step / 2
  for (let i = 0; i < count; i++) {
    const p = origin + i * step
    if ((p - origin) / half !== 2 * i || (p + half - origin) / half !== 2 * i + 1) return false
  }
  return true
}

function grade(
  field: CraterField,
  posts: Float32Array | undefined,
  i: number,
  x: number,
  z: number,
): number {
  if (posts) {
    // Both interpolation weights are zero. Only a negative zero anchor
    // can change sign when adding the two zero-weight terms.
    const y = posts[i]
    if (!Object.is(y, -0)) return y
  }
  return field.height(x, z)
}

// Compound.section works in the original grid, transformed by origin/rotation.
// A refit can change its centre of mass without moving any of those boxes.
// Compare the actual castBay inputs, not health, render dirtiness or sleep.
class Shape {
  version = 0
  private readonly origin = v3()
  private readonly rotation = quat()
  private readonly members: number[] = []

  changed(body: Compound): boolean {
    const { origin: p, rotation: q, members } = body
    const { origin, rotation, members: old } = this
    let changed =
      !this.version ||
      origin.x !== p.x ||
      origin.y !== p.y ||
      origin.z !== p.z ||
      rotation.x !== q.x ||
      rotation.y !== q.y ||
      rotation.z !== q.z ||
      rotation.w !== q.w ||
      old.length !== 2 * members.length
    if (changed) {
      copy(p, origin)
      Object.assign(rotation, q)
      old.length = 2 * members.length
    }
    for (let i = 0; i < members.length; i++) {
      const c = members[i]
      // Immutable dimensions, infill and location follow the bay index.
      // Ownership and the wall masks also determine inter-storey rails.
      const key =
        c.owner === body.id
          ? c.index * 1024 + c.walls + (c.slab ? 16 : 0) + (c.column ? 32 : 0) + (c.glass << 6)
          : -1
      if (old[2 * i] === key && old[2 * i + 1] === c.shortening) continue
      old[2 * i] = key
      old[2 * i + 1] = c.shortening
      changed = true
    }
    return changed
  }
}

// One sorted run of solid intervals per crossing compound, including misses.
// A falling slab passing a pile never invalidates the pile's own section.
class Section {
  version = 0
  bottom = 0
  top = 0
  readonly edges: number[] = []
  cursor = 0
}

class Crossing {
  readonly sections: Section[] = []
  count = 0
  floor = 0
  head = 0

  readonly i: number
  readonly sill: Float64Array
  ground: number

  constructor(i: number, sill: Float64Array) {
    this.i = i
    this.sill = sill
    this.ground = sill[i]
  }

  get grade(): number {
    return this.ground
  }

  // Merge in elevation order before summing solid depth. In particular two
  // separate pieces can together seal a throat, or cover the same opening.
  crest(): number {
    const { sections, count, floor, head } = this
    let end = floor
    let gaps = 0
    while (end < head) {
      let low = head
      let next: Section | undefined
      for (let n = 0; n < count; n++) {
        const s = sections[n]
        if (s.cursor < s.edges.length && s.edges[s.cursor] < low) {
          low = s.edges[s.cursor]
          next = s
        }
      }
      if (!next) break
      const high = Math.min(head, next.edges[next.cursor + 1])
      next.cursor += 2
      if (high <= end) continue
      if (low - end > SECTION_JOIN) gaps += low - end
      end = high
    }
    // A continuous seal returns the exact head, with no cancellation
    // between a deep negative floor and a nearly zero water level.
    if (end <= floor) return this.grade
    return (head - end <= SECTION_JOIN ? head : end) - gaps
  }
}

// A seated leaf is a crest. A lifted one is a finite solid with a slot
// BELOW it. Merge that solid with the other obstructions before converting
// their union to a single equivalent crest for the depth-averaged solver.
class Throat extends Crossing {
  private lip = -Infinity
  private previous = -Infinity
  shoe = -Infinity
  crown = -Infinity

  constructor(
    i: number,
    b: Basin,
    readonly leaf: number,
  ) {
    super(i, b.sillX)
  }

  override get grade(): number {
    return Math.max(this.ground, this.lip)
  }

  move(b: Basin, shutters: Shutters, crown: number, peak: number, initial: boolean): void {
    const { i } = this
    const crest = shutters.crest(this.leaf)
    // Shutters quotes the opening against the higher of its two strips.
    // Recover the wetted gap once; each strip has its own donor and head.
    const gap = crest === -Infinity ? 0 : Math.min(crown, peak) - crest
    const lip = gap > 0 ? -Infinity : crest
    const shoe = gap > 0 ? gateBed + gap : -Infinity
    if (this.lip === lip && this.shoe === shoe && this.crown === crown) {
      // A different leaf moved. Don't claim a coincident rubble breach.
      this.previous = -Infinity
      return
    }
    this.previous = b.sillX[i]
    this.lip = lip
    this.shoe = shoe
    this.crown = crown
    b.sillX[i] = this.grade
    if (initial || (!b.h[i] && !b.h[i + 1])) return
    const u = i % b.cols
    const v = Math.floor(i / b.cols)
    b.include(u, v)
    b.include(u + 1, v)
  }

  // Book the newly released head only after the compound merge. Bore carries
  // these IDs with the accepted transfer; no impulse or volume is prescribed.
  release(b: Basin, shutters: Shutters): void {
    const { i } = this
    if (b.sillX[i] >= this.previous) return
    const west = b.bed[i] + b.h[i]
    const east = b.bed[i + 1] + b.h[i + 1]
    const floor = Math.max(b.bed[i], b.bed[i + 1], b.sillX[i])
    const head = Math.max(west, east)
    if (Math.abs(west - east) < 1e-10 || head - floor <= CAPILLARY) return
    // Don't claim an existing current, including a coastward return surge.
    if (head - this.previous > CAPILLARY || b.east[i]) return
    const donor = west > east ? i : i + 1
    if (b.source[donor] || b.instigator[donor]) return
    const cause = shutters.cause(this.leaf)
    if (!cause.id && !cause.instigator) return
    b.source[donor] = shutters.id(this.leaf)
    b.instigator[donor] = cause.instigator
  }
}

// Intersect a vertical stack of face segments with a loose oriented box.
// The six separating directions are each box axis and its cross product
// with the segment. Unlike an AABB, this leaves the water under a tilted
// plate and beside a grazing corner open.
class BoxCut {
  low = 0
  high = 0

  private slab(offset: number, slope: number, radius: number): boolean {
    if (Math.abs(slope) < 1e-14) return Math.abs(offset) <= radius + 1e-12
    const r = slope > 0 ? radius : -radius
    this.low = Math.max(this.low, (-r - offset) / slope)
    this.high = Math.min(this.high, (r - offset) / slope)
    return this.low < this.high
  }

  cut(
    a: Chunk,
    x: number,
    z: number,
    east: boolean,
    half: number,
    floor: number,
    head: number,
  ): boolean {
    const { position: p, axes, half: h } = a
    const dx = x - p.x + (east ? half : 0)
    const dz = z - p.z + (east ? 0 : half)
    this.low = floor - p.y
    this.high = head - p.y
    const along = east ? 'x' : 'z'
    for (let k = 0; k < 3; k++) {
      const u = axes[k]
      const radius = k === 0 ? h.x : k === 1 ? h.y : h.z
      if (!this.slab(dx * u.x + dz * u.z, u.y, radius + half * Math.abs(u[along]))) return false
      const v = axes[(k + 1) % 3],
        w = axes[(k + 2) % 3]
      const rv = k === 0 ? h.y : k === 1 ? h.z : h.x
      const rw = k === 0 ? h.z : k === 1 ? h.x : h.y
      const reach = Math.abs(w[along]) * rv + Math.abs(v[along]) * rw
      if (!this.slab((east ? dz : dx) * u.y, -(east ? u.z : u.x), reach)) return false
    }
    this.low += p.y
    this.high += p.y
    return true
  }
}

// Watch the throat and its approaches even when the water is motionless.
// A resting plate may be lifted long after the shoe left its casting.
class Dock {
  readonly throats: Throat[] = []
  readonly crown = new Float64Array(3)
  readonly peak = new Float64Array(3)
  readonly cut = new BoxCut()
  readonly left: number
  readonly right: number
  readonly front: number
  readonly back: number
  private readonly before: Float64Array

  constructor(
    private readonly b: Basin,
    readonly shutters: Shutters,
  ) {
    const half = b.step / 2
    const reach = Math.hypot(gateWidth, gateTop - gateBed)
    const u = (gateX - b.x) / b.step
    const v = (gateZ - b.z) / b.step
    this.left = Math.max(0, Math.floor(u - reach / b.step))
    this.right = Math.min(b.cols - 1, Math.ceil(u + reach / b.step))
    const span = (1.5 * gateWidth + reach) / b.step
    this.front = Math.max(0, Math.floor(v - span))
    this.back = Math.min(b.rows - 1, Math.ceil(v + span))
    for (let leaf = 0; leaf < 3; leaf++) {
      const start = leafZ(leaf) - gateWidth / 2
      for (let z = start + half; z < start + gateWidth; z += b.step) {
        const i = b.index(gateX - half, z)
        if (i >= 0 && i % b.cols !== b.cols - 1) this.throats.push(new Throat(i, b, leaf))
      }
    }
    this.before = new Float64Array(
      this.throats.length ? 2 * (this.right - this.left + 1) * (this.back - this.front + 1) : 0,
    )
  }

  private readonly surveyLeaf = (view: BodyView): void => {
    for (let leaf = 0; leaf < 3; leaf++) {
      if (view.id === this.shutters.id(leaf))
        this.crown[leaf] = view.position.y + view.clearanceBox!.y
    }
  }

  move(center: V3, initial: boolean): void {
    const { b, shutters, peak, crown, throats } = this
    peak.fill(-Infinity)
    crown.fill(-Infinity)
    shutters.nearby(set(center, gateX, gateBed, gateZ), 1.5 * gateWidth, this.surveyLeaf)
    for (const { i, leaf } of throats) {
      if (b.h[i]) peak[leaf] = Math.max(peak[leaf], b.bed[i] + b.h[i])
      if (b.h[i + 1]) peak[leaf] = Math.max(peak[leaf], b.bed[i + 1] + b.h[i + 1])
    }
    for (const t of throats) t.move(b, shutters, crown[t.leaf], peak[t.leaf], initial)
  }

  // A resurvey by itself must not activate an undisturbed chart. Compare
  // the final merged sills, not the number or wake state of nearby bodies.
  snapshot(wake: boolean): void {
    const { b, before, front, back, left, right } = this
    let k = 0
    for (let v = front; v <= back; v++) {
      for (let u = left; u <= right; u++) {
        const i = v * b.cols + u
        if (!wake) {
          before[k] = b.sillX[i]
          before[k + 1] = b.sillZ[i]
        } else if (
          (u < right && before[k] !== b.sillX[i] && (b.h[i] || b.h[i + 1])) ||
          (v < back && before[k + 1] !== b.sillZ[i] && (b.h[i] || b.h[i + b.cols]))
        )
          b.include(u, v)
        k += 2
      }
    }
  }
}

export class Sills {
  private readonly b: Basin
  private readonly field: CraterField | undefined
  private readonly aligned: boolean
  private revision = 0
  private readonly dock?: Dock
  private gateRevision = 0
  private readonly buildings: Buildings
  private readonly shapes = new WeakMap<Compound, Shape>()
  private shape: Shape | undefined
  private serial = 0
  private readonly profiles: (Crossing | undefined)[]
  private readonly pending: Crossing[] = []
  private used = 0
  private bottom = 0
  private top = 0
  private readonly origin = v3()
  private readonly lo = v3()
  private readonly hi = v3()
  private readonly center = v3()
  private readonly raised: Uint8Array
  private left = 0
  private right = 0
  private front = 0
  private back = 0

  constructor(
    b: Basin,
    private readonly world: World,
    shutters?: Shutters,
  ) {
    this.b = b
    this.aligned =
      b.step === 2 * b.ground.step && onPosts(b.x, b.cols, b.step) && onPosts(b.z, b.rows, b.step)
    if ('bedRevision' in b.terrain && 'bedChanged' in b.terrain) {
      this.field = b.terrain as CraterField
      this.revision = this.field.bedRevision
    }
    this.buildings = world.structures as Buildings
    this.raised = new Uint8Array(b.count)
    this.profiles = new Array(2 * b.count)
    if (shutters) {
      const dock = new Dock(b, shutters)
      if (dock.throats.length) {
        this.dock = dock
        this.gateRevision = shutters.revision
        for (const t of dock.throats) this.profiles[2 * t.i] = t
        dock.move(this.center, true)
      }
    }
    // The very first impulse can precede the first solve. Survey wet crossings
    // without activating the chart or disturbing a single column.
    this.crossings(0, b.cols - 1, 0, b.rows - 1)
  }

  update(): void {
    const { b, field, dock } = this
    const moved = dock && this.gateRevision !== dock.shutters.revision
    if (moved) {
      dock.move(this.center, false)
      this.gateRevision = dock.shutters.revision
    }
    if (field && this.revision !== field.bedRevision) {
      this.survey(field)
      this.revision = field.bedRevision
    }
    // The one-post halo is surveyed but Bore doesn't advance faces along
    // its outer edge. Only the active interior owns every crossing.
    const covered =
      dock &&
      b.left <= dock.left &&
      b.right >= dock.right &&
      b.front <= dock.front &&
      b.back >= dock.back
    if (dock && !covered) {
      dock.snapshot(false)
      this.crossings(dock.left, dock.right, dock.front, dock.back)
      dock.snapshot(true)
    }
    if (!b.active) return
    const left = Math.max(0, b.left - 1),
      right = Math.min(b.cols - 1, b.right + 1)
    const front = Math.max(0, b.front - 1),
      back = Math.min(b.rows - 1, b.back + 1)
    if (
      !dock ||
      covered ||
      left < dock.left ||
      right > dock.right ||
      front < dock.front ||
      back > dock.back
    )
      this.crossings(left, right, front, back)
    if (moved) for (const t of dock.throats) t.release(b, dock.shutters)
  }

  // Each tile owns the east and south midpoint of every post in it. Include
  // the far half-step in the edit query, even at a terrain patch seam.
  private survey(field: CraterField): void {
    const { b, lo, hi } = this
    const { cols, rows, step, h, bed, sillX, sillZ, ground } = b
    const half = step / 2
    const posts =
      this.aligned &&
      field instanceof CraterField &&
      field.grid === ground &&
      field.height === CraterField.prototype.height &&
      field.bedChanged === CraterField.prototype.bedChanged
        ? ground.heights
        : undefined
    for (let top = 0; top < rows; top += TILE) {
      const end = Math.min(rows, top + TILE)
      lo.z = b.z + top * step
      hi.z = b.z + end * step - half
      // Reject quiet rows in one edit query, but keep the full survey
      // footprint of a changed tile, including the interpolated outer rim.
      if (posts) {
        lo.x = b.x
        hi.x = b.x + cols * step - half
        if (!field.bedChanged(this.revision, lo, hi)) continue
      }
      for (let start = 0; start < cols; start += TILE) {
        const stop = Math.min(cols, start + TILE)
        lo.x = b.x + start * step
        hi.x = b.x + stop * step - half
        if (!field.bedChanged(this.revision, lo, hi)) continue
        for (let v = top; v < end; v++) {
          const z = b.z + v * step
          for (let u = start; u < stop; u++) {
            const i = v * cols + u
            const x = b.x + u * step
            // The last column and row use the previous triangle's anchor,
            // not the post itself. Keep their full interpolation order.
            const live = u + 1 < cols && v + 1 < rows ? posts : undefined
            const j = 2 * (v * ground.cols + u)
            const y = grade(field, live, j, x, z)
            if (bed[i] !== y) {
              // The bed moves the free surface, NOT the volume. A cut on
              // land stays empty until a wet neighbour supplies the flux.
              bed[i] = y
              if (
                h[i] ||
                (u && h[i - 1]) ||
                (u + 1 < cols && h[i + 1]) ||
                (v && h[i - cols]) ||
                (v + 1 < rows && h[i + cols])
              ) {
                b.include(u - 1, v - 1)
                b.include(u + 1, v + 1)
              }
            }
            if (u + 1 < cols) {
              const crest = grade(field, live, j + 1, x + half, z)
              const face = this.profiles[2 * i]
              if (crest !== (face ? face.ground : sillX[i])) {
                if (face) face.ground = crest
                sillX[i] = face ? face.grade : crest
                if (h[i] || h[i + 1]) {
                  b.include(u, v)
                  b.include(u + 1, v)
                }
              }
            }
            if (v + 1 < rows) {
              const crest = grade(field, live, j + ground.cols, x, z + half)
              const face = this.profiles[2 * i + 1]
              if (crest !== (face ? face.ground : sillZ[i])) {
                if (face) face.ground = crest
                sillZ[i] = crest
                if (h[i] || h[i + cols]) {
                  b.include(u, v)
                  b.include(u, v + 1)
                }
              }
            }
          }
        }
      }
    }
  }

  private crossings(left: number, right: number, front: number, back: number): void {
    const { b, buildings, raised, center, profiles, pending } = this
    const dock = this.dock
    const local =
      dock && left <= dock.right && right >= dock.left && front <= dock.back && back >= dock.front
    if (!buildings.buildings.length && !this.serial && !local) return
    const { cols, step, h, bed } = b
    let bottom = Infinity
    let top = -Infinity
    // Remove the previous structural contribution BEFORE looking for bodies:
    // the last owner of a blocked face may already have ceased to exist.
    for (let v = front; v <= back; v++) {
      for (let u = left; u <= right; u++) {
        const i = v * cols + u
        if (raised[i]) {
          // Only strip faces contained in this query; a source beyond the
          // outer halo still needs the last survey of its quiet crossings.
          if (u < right && raised[i] & EAST) {
            b.sillX[i] = profiles[2 * i]!.grade
            raised[i] &= ~EAST
          }
          if (v < back && raised[i] & SOUTH) {
            b.sillZ[i] = profiles[2 * i + 1]!.grade
            raised[i] &= ~SOUTH
          }
        }
        if (h[i] > 0) {
          bottom = Math.min(bottom, bed[i])
          top = Math.max(top, bed[i] + h[i])
        }
      }
    }
    if (top <= bottom || (!buildings.buildings.length && !local)) return
    this.left = left
    this.right = right
    this.bottom = bottom
    this.top = top
    this.front = front
    this.back = back
    set(
      center,
      b.x + ((left + right) * step) / 2,
      (bottom + top) / 2,
      b.z + ((front + back) * step) / 2,
    )
    const radius = Math.hypot((right - left) * step, top - bottom, (back - front) * step) / 2
    if (buildings.buildings.length) buildings.nearby(center, radius, this.visit)
    this.shape = undefined
    if (local) {
      this.left = Math.max(left, dock.left)
      this.right = Math.min(right, dock.right)
      this.front = Math.max(front, dock.front)
      this.back = Math.min(back, dock.back)
      for (const t of dock.throats) {
        const { i, shoe, crown } = t
        if (shoe === -Infinity || (!h[i] && !h[i + 1])) continue
        const u = i % cols,
          v = (i - u) / cols
        if (u < this.left || u >= this.right || v < this.front || v > this.back) continue
        const floor = Math.max(bed[i], bed[i + 1], t.grade)
        const head = Math.max(bed[i] + h[i], bed[i + 1] + h[i + 1])
        if (head > floor && shoe < head && crown > floor) this.interval(t, floor, head, shoe, crown)
      }
      const dx = (this.right - this.left) * step,
        dz = (this.back - this.front) * step
      set(
        center,
        b.x + this.left * step + dx / 2,
        (bottom + top) / 2,
        b.z + this.front * step + dz / 2,
      )
      this.world.nearby(center, Math.hypot(dx, top - bottom, dz) / 2, this.wreck, 'wreckage')
    }
    for (let k = 0; k < this.used; k++) {
      const face = pending[k]
      const crest = face.crest()
      if (crest > face.grade) {
        face.sill[face.i] = crest
        raised[face.i] |= face.sill === b.sillX ? EAST : SOUTH
      }
      face.count = 0
    }
    this.used = 0
  }

  private enqueue(face: Crossing, floor: number, head: number): void {
    if (face.count) return
    face.floor = floor
    face.head = head
    this.pending[this.used++] = face
  }

  private interval(face: Crossing, floor: number, head: number, low: number, high: number): void {
    this.enqueue(face, floor, head)
    const section = (face.sections[face.count++] ??= new Section())
    // A loose section can reuse a compound's slot but never its cache key.
    section.version = section.cursor = 0
    section.edges[0] = low
    section.edges[1] = high
    section.edges.length = 2
  }

  private readonly wreck = (view: BodyView): void => {
    if (view.kind !== 'debris') return
    const a = view as Chunk
    const { position: p, extent: r } = a
    if (p.y - r.y >= this.top || p.y + r.y <= this.bottom) return
    const { b } = this,
      { step, cols } = b
    const left = Math.max(this.left, Math.ceil((p.x - r.x - b.x) / step) - 1)
    const right = Math.min(this.right, Math.floor((p.x + r.x - b.x) / step))
    const front = Math.max(this.front, Math.ceil((p.z - r.z - b.z) / step) - 1)
    const back = Math.min(this.back, Math.floor((p.z + r.z - b.z) / step))
    for (let v = front; v <= back; v++) {
      const z = b.z + v * step
      for (let u = left; u <= right; u++) {
        const i = v * cols + u,
          x = b.x + u * step
        if (u < this.right && z >= p.z - r.z) this.loose(a, x, z, i, i + 1, true)
        if (v < this.back && x >= p.x - r.x) this.loose(a, x, z, i, i + cols, false)
      }
    }
  }

  private loose(a: Chunk, x: number, z: number, i: number, j: number, east: boolean): void {
    const { b } = this,
      { h, bed } = b
    if (!h[i] && !h[j]) return
    const sill = east ? b.sillX : b.sillZ
    const floor = Math.max(bed[i], bed[j], sill[i])
    const head = Math.max(bed[i] + h[i], bed[j] + h[j])
    const cut = this.dock!.cut
    if (head <= floor || !cut.cut(a, x, z, east, b.step / 2, floor, head)) return
    const key = 2 * i + (east ? 0 : 1)
    const face = (this.profiles[key] ??= new Crossing(i, sill))
    this.interval(face, floor, head, cut.low, cut.high)
  }

  // Project only the live compound bounds for broad phase. They never stand
  // in for the actual walls, piers, glass or separated pieces in the section.
  private readonly visit = (view: BodyView): void => {
    const body = view as Compound
    if (body.bottom >= this.top || body.top <= this.bottom) return
    const { b } = this
    const { step, cols } = b
    this.shape = undefined
    const left = Math.max(this.left, Math.ceil((body.left - b.x) / step) - 1)
    const right = Math.min(this.right, Math.floor((body.right - b.x) / step))
    if (left > right) return
    const front = Math.max(this.front, Math.ceil((body.front - b.z) / step) - 1)
    const back = Math.min(this.back, Math.floor((body.back - b.z) / step))
    for (let v = front; v <= back; v++) {
      const z = b.z + v * step
      for (let u = left; u <= right; u++) {
        const i = v * cols + u
        const x = b.x + u * step
        if (u < this.right && z >= body.front) this.face(body, x, z, i, i + 1, b.sillX, true)
        if (v < this.back && x >= body.left) this.face(body, x, z, i, i + cols, b.sillZ, false)
      }
    }
  }

  private face(
    body: Compound,
    x: number,
    z: number,
    i: number,
    j: number,
    sill: Float64Array,
    east: boolean,
  ): void {
    const { bed, h } = this.b
    if (!h[i] && !h[j]) return
    const floor = Math.max(bed[i], bed[j], sill[i])
    const head = Math.max(bed[i] + h[i], bed[j] + h[j])
    if (head <= floor || body.bottom >= head || body.top <= floor) return

    // Inspect membership only once per compound with a real wet crossing.
    let shape = this.shape
    if (!shape) {
      shape = this.shapes.get(body)
      if (!shape) this.shapes.set(body, (shape = new Shape()))
      if (shape.changed(body)) shape.version = ++this.serial
      this.shape = shape
    }
    const key = 2 * i + (east ? 0 : 1)
    const face = (this.profiles[key] ??= new Crossing(i, sill))
    this.enqueue(face, floor, head)
    const section = (face.sections[face.count++] ??= new Section())
    section.cursor = 0
    const bottom = Math.max(body.bottom, floor)
    const top = Math.min(body.top, head)
    if (section.version === shape.version && section.bottom === bottom && section.top >= top) return

    section.version = shape.version
    section.bottom = bottom
    // Survey the next storey on a stationary crossing. The actual surface
    // is never rounded to the end of the survey, even in a shallow film.
    section.top = body.fixed || body.asleep ? Math.min(body.top, head + STOREY) : top
    set(this.origin, x, bottom, z)
    body.section(this.origin, east, this.b.step, section.top, section.edges)
  }
}
