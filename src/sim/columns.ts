import { dot, rotate, rotationAxes, set, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { BAY, GRAVITY, PLAYER_ID, STEP, STOREY } from '../core/world'
import type { BodyView, World } from '../core/world'
import { Compound } from './compound'
import type { Chunk } from './debris'
import type { Pilot } from './pilot'
import { DECK } from './support'

export const SKIN = 0.012

// Two-metre columns, with 32 vertical occupancy bits inside each local sweep
// envelope. Separate bursts must not turn one query into a district-wide scan.
const WIDTH = 48
const SIDE = 2 * WIDTH
// A high flier must not stretch a street-level layer past a whole storey.
const HEIGHT = 64
const SLOTS = 8 * 8 * 4
const FLOORS = Math.ceil(HEIGHT / STOREY) + 1
const X = v3(1, 0, 0)
const Y = v3(0, 1, 0)
const Z = v3(0, 0, 1)

// 'full' also covers any part of the sweep outside the indexed volume.
type Coverage = 'empty' | 'architecture' | 'full'

interface Bounds {
  readonly lo: V3
  readonly hi: V3
}

// Optional narrow bounds borrowed from the current ray sources. A plain
// BodyView, including a different implementation, still gets its sphere.
interface FixtureView extends BodyView {
  readonly visible?: Bounds
  readonly members?: readonly Bounds[]
}

interface VehicleView extends BodyView {
  extent?(axis: V3): number
}

// Keep street level and the busy centre of the district off bin seams.
function slot(p: V3): number {
  const x = Math.floor(p.x / SIDE + 0.5),
    y = Math.floor((p.y + 16) / HEIGHT),
    z = Math.floor(p.z / SIDE + 0.5)
  return (x & 7) + ((z & 7) << 3) + ((y & 3) << 6)
}

// Endpoints are inclusive. Clamp before shifting, including at the very top
// of the aperture where the scaled coordinate is exactly 32.
function layers(lo: number, hi: number, base: number, scale: number): number {
  const a = Math.max(0, Math.min(31, (lo - base) * scale))
  const b = Math.max(0, Math.min(31, (hi - base) * scale))
  return (-1 << a) & (0xffffffff >>> (31 - (b | 0)))
}

// One bit per pair of adjacent columns, relative to the bin (not the
// changing sweep envelope). Both endpoints must already be inside the bin.
function pairs(x0: number, x1: number, left: number): number {
  return (-1 << ((x0 - left) >> 1)) & (0xffffffff >>> (31 - ((x1 - left) >> 1)))
}

// Falling sections offer no bearing. Instead of painting their enclosing
// OBB into every column, give each material frame a bit in three independent
// projections. Copy only its live material, never retain a borrowed body.
type Frame = Pick<Compound, 'origin' | 'rotation' | 'min' | 'max'>
const PLATE = 16
const POST = 32
const FOLDED = 64
const WHOLE = 128
// One word per projection keeps small fractures cheap. Bound the cost of
// a query to four banks before spilling to the fitted-body stamps.
const MAX_FLIGHTS = 128
const Z_PLANE = WIDTH
const Y_PLANE = WIDTH * 2

class FlightWindow {
  readonly a = v3()
  readonly b = v3()
  readonly c = v3()
  private ox = 0
  private oy = 0
  private oz = 0
  private nx = 0
  private ny = 0
  private nz = 0
  private start = 0
  private post = 0
  private left = 0
  private right = 0
  private front = 0
  private back = 0

  project(frame: Frame): void {
    rotationAxes(frame.rotation, this.a, this.b, this.c)
  }

  capture(box: Compound, frame: Frame, rooms: Uint8Array, start: number, stop: boolean): number {
    const { min, max, origin } = frame
    const nx = Math.round((max.x - min.x) / BAY),
      ny = Math.round((max.y - min.y) / STOREY),
      nz = Math.round((max.z - min.z) / BAY)
    if (start + nx * ny * nz > rooms.length) return -1
    this.start = start
    this.nx = nx
    this.ny = ny
    this.nz = nz
    this.ox = dot(this.a, origin) + min.x
    this.oy = dot(this.b, origin) + min.y
    this.oz = dot(this.c, origin) + min.z
    const { cells, halfX, halfZ, stride, spec } = box.grid
    const first =
      Math.round((min.x + halfX) / BAY) +
      Math.round((min.z + halfZ) / BAY) * spec.baysX +
      Math.round(min.y / STOREY) * stride
    let post = spec.style === 'plant' ? 1.25 : 0
    let left = Infinity, right = -Infinity, front = Infinity, back = -Infinity
    for (let y = 0; y < ny; y++) {
      for (let z = 0, row = first + y * stride; z < nz; z++, row += spec.baysX) {
        for (let i = row; i < row + nx; i++) {
          const m = cells[i]
          let bits = 0
          if (m.owner === box.id) {
            if (m.slab) bits = PLATE | m.walls
            if (m.column) {
              post = Math.max(post, m.width * 0.5)
              if (!m.bow) bits |= POST
              else if (stop) bits |= WHOLE
              else {
                bits |= FOLDED
                // Both halves in foldBox lie inside the untrimmed shafts.
                // Bound the centreline about half the bow, then add the
                // square section's circumradius. A tilted hinge axis can
                // have a horizontal projection shorter than one.
                const h = STOREY - (m.slab ? DECK : 0)
                const arm = 0.5 * Math.sqrt(m.shortening * (2 * h - m.shortening))
                const x = arm * m.bow.x, y = (h - m.shortening) * 0.5, z = arm * m.bow.z
                const span = Math.max(0.5, 0.25 * h / Math.sqrt(x * x + y * y + z * z))
                const r = m.width * Math.SQRT1_2
                const rx = Math.abs(x) * span + r, rz = Math.abs(z) * span + r
                left = Math.min(left, x * 0.5 - rx)
                right = Math.max(right, x * 0.5 + rx)
                front = Math.min(front, z * 0.5 - rz)
                back = Math.max(back, z * 0.5 + rz)
              }
            }
          }
          rooms[start++] = bits
        }
      }
    }
    this.post = post
    this.left = BAY * 0.5 + left
    this.right = BAY * 0.5 + right
    this.front = BAY * 0.5 + front
    this.back = BAY * 0.5 + back
    return start
  }

  intersects(rooms: Uint8Array, o: V3, d: V3, range: number): boolean {
    // Project the whole segment, including the trailing skin and vehicle
    // extension. Round outwards before choosing either end of the stack.
    // Split each signed displacement into its negative and positive
    // parts without a branch. Add to the origin only after splitting:
    // centre ± half-range would round differently at slab boundaries.
    const y = dot(this.b, o) - this.oy,
      dy = dot(this.b, d) * range
    const lo = y + (dy - Math.abs(dy)) * 0.5 - SKIN,
      hi = y + (dy + Math.abs(dy)) * 0.5 + SKIN
    if (hi < 0 || lo > this.ny * STOREY) return false
    const x = dot(this.a, o) - this.ox,
      dx = dot(this.a, d) * range
    const left = x + (dx - Math.abs(dx)) * 0.5 - SKIN,
      right = x + (dx + Math.abs(dx)) * 0.5 + SKIN
    if (right < 0 || left > this.nx * BAY) return false
    const z = dot(this.c, o) - this.oz,
      dz = dot(this.c, d) * range
    const front = z + (dz - Math.abs(dz)) * 0.5 - SKIN,
      back = z + (dz + Math.abs(dz)) * 0.5 + SKIN
    if (back < 0 || front > this.nz * BAY) return false
    // Once clipped every index is non-negative and bounded by the
    // window's material slice, so truncation is floor, including at zero.
    const x0 = Math.max(0, left / BAY) | 0,
      x1 = Math.min(this.nx - 1, right / BAY) | 0,
      z0 = Math.max(0, front / BAY) | 0,
      z1 = Math.min(this.nz - 1, back / BAY) | 0,
      y0 = Math.max(0, lo / STOREY) | 0,
      y1 = Math.min(this.ny - 1, hi / STOREY) | 0
    const stride = this.nx * this.nz
    // Most one-tick chords fit in one room, even on a turning floor.
    // Use the same closed intervals and live material as a seam crossing.
    if (x0 === x1 && z0 === z1 && y0 === y1) {
      const room = rooms[this.start + y0 * stride + z0 * this.nx + x0]
      return this.occupied(room, x0, z0, y0, left, right, front, back, hi)
    }
    for (let f = y0; f <= y1; f++) {
      for (let j = z0; j <= z1; j++) {
        const row = this.start + f * stride + j * this.nx
        for (let i = x0; i <= x1; i++) {
          if (this.occupied(rooms[row + i], i, j, f, left, right, front, back, hi)) return true
        }
      }
    }
    return false
  }

  private occupied(
    room: number,
    i: number,
    j: number,
    f: number,
    left: number,
    right: number,
    front: number,
    back: number,
    hi: number,
  ): boolean {
    if (!room) return false
    const solid = WHOLE | (hi >= (f + 1) * STOREY - DECK ? PLATE : 0)
    if (room & solid) return true
    const u = i * BAY,
      v = j * BAY
    if (
      room & FOLDED &&
      left <= u + this.right && right >= u + this.left &&
      front <= v + this.back && back >= v + this.front
    )
      return true
    if (
      room & POST &&
      left <= u + BAY / 2 + this.post &&
      right >= u + BAY / 2 - this.post &&
      front <= v + BAY / 2 + this.post &&
      back >= v + BAY / 2 - this.post
    )
      return true
    // As in standing(), include the stair cheeks and recessed rails.
    if (!(room & 15)) return false
    return !!(
      (room & 1 && left <= u + 1.6) ||
      (room & 2 && right >= u + BAY - 1.6) ||
      (room & 4 && front <= v + 1.6) ||
      (room & 8 && back >= v + BAY - 1.6)
    )
  }
}

function union(words: Int32Array, first: number, last: number): number {
  let bits = words[first]
  for (let i = first + 1; i <= last; i++) bits |= words[i]
  return bits
}

class Aperture {
  private readonly rows = new Int32Array(WIDTH)
  private readonly planes: Int32Array[] = []
  private limit = MAX_FLIGHTS
  private readonly windows: FlightWindow[] = []
  private readonly material = new Uint8Array(4096)
  private flights = 0
  private used = 0
  private readonly structures = new Int32Array(WIDTH * WIDTH)
  private readonly actors = new Int32Array(WIDTH * WIDTH)
  private readonly decks = new Int32Array(WIDTH * WIDTH)
  private readonly rooms = new Int32Array(FLOORS)
  private readonly plates = new Int32Array(FLOORS)
  private volumes?: Pilot['volumes']
  private readonly query = v3()
  private readonly axes = [v3(), v3(), v3()]
  private readonly half = new Float64Array(3)
  private readonly spread = v3()
  private x0 = Infinity
  private x1 = -Infinity
  private z0 = Infinity
  private z1 = -Infinity
  private low = Infinity
  private high = -Infinity
  private scale = 0
  private count = 0

  private left = 0
  private front = 0
  private base = 0
  active = false

  begin(p: V3): void {
    this.active = true
    this.count = 0
    this.rows.fill(0)
    this.flights = this.used = 0
    this.limit = MAX_FLIGHTS
    this.left = (Math.floor(p.x / SIDE + 0.5) - 0.5) * WIDTH
    this.front = (Math.floor(p.z / SIDE + 0.5) - 0.5) * WIDTH
    this.base = Math.floor((p.y + 16) / HEIGHT) * HEIGHT - 16
    this.x0 = this.z0 = this.low = Infinity
    this.x1 = this.z1 = this.high = -Infinity
  }

  include(a: Chunk): void {
    this.count++
    // position is the pose about to become previous. The circumsphere bounds
    // through() after any spin; include the trailing skin and vehicle probe.
    const p = a.position,
      v = a.velocity
    const r = a.radius + SKIN + 0.03
    // Split horizontal travel as in FlightWindow. Keep gravity's separate
    // subtraction on Y so the vertical layer boundaries do not move.
    const dx = v.x * STEP,
      y = p.y + v.y * STEP - 0.5 * GRAVITY * STEP * STEP,
      dz = v.z * STEP
    const x0 = Math.max(this.left, Math.floor((p.x + (dx - Math.abs(dx)) * 0.5 - r) * 0.5)),
      x1 = Math.min(this.left + WIDTH - 1, Math.floor((p.x + (dx + Math.abs(dx)) * 0.5 + r) * 0.5)),
      z0 = Math.max(this.front, Math.floor((p.z + (dz - Math.abs(dz)) * 0.5 - r) * 0.5)),
      z1 = Math.min(this.front + WIDTH - 1, Math.floor((p.z + (dz + Math.abs(dz)) * 0.5 + r) * 0.5))
    this.x0 = Math.min(this.x0, x0)
    this.x1 = Math.max(this.x1, x1)
    this.z0 = Math.min(this.z0, z0)
    this.z1 = Math.max(this.z1, z1)
    // An aliased sweep can be entirely outside this slot. Never fold its
    // coordinates into the bitset; uncovered queries use the exact path.
    if (x0 <= x1) {
      const mask = pairs(x0, x1, this.left)
      for (let j = z0; j <= z1; j++) this.rows[j - this.front] |= mask
    }
    this.low = Math.min(this.low, Math.min(p.y, y) - r)
    this.high = Math.max(this.high, Math.max(p.y, y) + r)
  }

  // A hand launch uses intervening terrain or water on an architecture
  // query to clip the moving-hull sweep. Preserve the whole-room and
  // first-word spill coverage wherever its leading face could start.
  flightStop(a: Chunk): void {
    const p = a.position, r = a.radius + SKIN
    if (
      p.x + r >= this.x0 * 2 && p.x - r < (this.x1 + 1) * 2 &&
      p.z + r >= this.z0 * 2 && p.z - r < (this.z1 + 1) * 2 &&
      p.y + r >= this.low && p.y - r <= this.high
    )
      this.limit = 32
  }

  scan(world: World): void {
    // Isolated fragments can use the exact ray and bearing queries directly
    // rather than collecting and rasterising every nearby solid for this bin.
    if (this.count < 4) {
      this.active = false
      return
    }
    this.low = Math.max(this.low, this.base)
    this.high = Math.min(this.high, this.base + HEIGHT)
    this.scale = 32 / (this.high - this.low)
    const dx = this.x1 - this.x0 + 1,
      dz = this.z1 - this.z0 + 1,
      dy = (this.high - this.low) * 0.5
    const end = (dz - 1) * WIDTH + dx
    this.structures.fill(0, 0, end)
    this.actors.fill(0, 0, end)
    this.decks.fill(0, 0, end)
    set(this.query, 2 * this.x0 + dx, this.low + dy, 2 * this.z0 + dz)
    const scene: World & { readonly pilot?: Pick<Pilot, 'volumes'> | null } = world
    this.volumes = scene.pilot?.volumes
    world.nearby(this.query, Math.sqrt(dx * dx + dy * dy + dz * dz) + SKIN, this.mark, 'solids')
    this.volumes = undefined
  }

  private requested(x0: number, x1: number, z0: number, z1: number): boolean {
    const mask = pairs(x0, x1, this.left)
    for (let z = z0; z <= z1; z++) if (this.rows[z - this.front] & mask) return true
    return false
  }

  private readonly mark = (body: BodyView): void => {
    if (body.kind === 'debris') return
    if (body instanceof Compound) {
      if (
        body.top + SKIN < this.low ||
        body.bottom - SKIN > this.high ||
        body.right + SKIN < this.x0 * 2 ||
        body.left - SKIN >= (this.x1 + 1) * 2 ||
        body.back + SKIN < this.z0 * 2 ||
        body.front - SKIN >= (this.z1 + 1) * 2
      )
        return
      const x0 = Math.max(this.x0, Math.floor((body.left - SKIN) * 0.5)),
        x1 = Math.min(this.x1, Math.floor((body.right + SKIN) * 0.5)),
        z0 = Math.max(this.z0, Math.floor((body.front - SKIN) * 0.5)),
        z1 = Math.min(this.z1, Math.floor((body.back + SKIN) * 0.5))
      if (!this.requested(x0, x1, z0, z1)) return
      if (body.grid.spec.style !== 'bridge') {
        if (body.fixed) return this.standing(body)
        if (!body.asleep && this.submit(body, x0, x1, z0, z1)) return
      }
      return this.oriented(body, x0, x1, z0, z1)
    }
    // The pelvis sphere encloses the entire reach of the tail and limbs;
    // only the posed spheres participate in Pilot.trace.
    if (body.kind === 'player' && body.id === PLAYER_ID && this.volumes) {
      for (let i = 0; i < this.volumes.length; i++) {
        const v = this.volumes[i]
        this.sphere(v.center, v.radius + SKIN, false)
      }
      return
    }
    if (body.kind === 'prop') {
      const prop: FixtureView = body
      if (prop.visible && prop.members) {
        const { lo, hi } = prop.visible
        if (
          hi.y + SKIN < this.low ||
          lo.y - SKIN > this.high ||
          hi.x + SKIN < this.x0 * 2 ||
          lo.x - SKIN >= (this.x1 + 1) * 2 ||
          hi.z + SKIN < this.z0 * 2 ||
          lo.z - SKIN >= (this.z1 + 1) * 2
        )
          return
        // A mast or a canopy must not fill the whole street below it.
        if (hi.y - lo.y > 2 && (hi.x - lo.x > 2 || hi.z - lo.z > 2)) {
          // Visible bounds enclose every sight member, including foliage.
          // Skip the entire walk in gaps between requested columns.
          const x0 = Math.max(this.x0, Math.floor((lo.x - SKIN) * 0.5)),
            x1 = Math.min(this.x1, Math.floor((hi.x + SKIN) * 0.5)),
            z0 = Math.max(this.z0, Math.floor((lo.z - SKIN) * 0.5)),
            z1 = Math.min(this.z1, Math.floor((hi.z + SKIN) * 0.5))
          if (!this.requested(x0, x1, z0, z1)) return
          for (let i = 0; i < prop.members.length; i++) {
            const m = prop.members[i]
            this.bounds(m.lo.x, m.hi.x, m.lo.z, m.hi.z, m.lo.y, m.hi.y)
          }
        } else this.bounds(lo.x, hi.x, lo.z, hi.z, lo.y, hi.y)
        return
      }
    }
    const p = body.position
    if (body.kind === 'train' && body.clearanceBox) {
      // Cover the oriented stock and its backstroke. Its long radius is
      // not a dome of steel over both streets, nor a load-bearing deck.
      const h = body.clearanceBox, v = body.velocity
      this.bounds(
        p.x - h.x - Math.max(0, v.x * STEP), p.x + h.x - Math.min(0, v.x * STEP),
        p.z - h.z - Math.max(0, v.z * STEP), p.z + h.z - Math.min(0, v.z * STEP),
        p.y - h.y - Math.max(0, v.y * STEP), p.y + h.y - Math.min(0, v.y * STEP),
      )
      return
    }
    if (body.kind === 'car') {
      const car: VehicleView = body
      if (car.extent) {
        const y = car.extent(Y)
        if (p.y + y + SKIN < this.low || p.y - y - SKIN > this.high) return
        const x = car.extent(X),
          z = car.extent(Z)
        this.bounds(p.x - x, p.x + x, p.z - z, p.z + z, p.y - y, p.y + y)
        return
      }
    }
    this.sphere(p, body.radius + SKIN, body.kind === 'structure')
  }

  private bounds(
    left: number,
    right: number,
    front: number,
    back: number,
    lo: number,
    hi: number,
  ): void {
    if (lo - SKIN > this.high || hi + SKIN < this.low) return
    this.stamp(
      this.actors,
      left - SKIN,
      right + SKIN,
      front - SKIN,
      back + SKIN,
      layers(lo - SKIN, hi + SKIN, this.low, this.scale),
      0,
    )
  }

  private stamp(
    occupied: Int32Array,
    left: number,
    right: number,
    front: number,
    back: number,
    mask: number,
    deck: number,
  ): void {
    const x0 = Math.max(this.x0, Math.floor(left * 0.5)),
      x1 = Math.min(this.x1, Math.floor(right * 0.5)),
      z0 = Math.max(this.z0, Math.floor(front * 0.5)),
      z1 = Math.min(this.z1, Math.floor(back * 0.5))
    if (x0 > x1 || z0 > z1) return
    this.stampCells(occupied, x0, x1, z0, z1, mask, deck)
  }

  private stampCells(
    occupied: Int32Array,
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    mask: number,
    deck: number,
  ): void {
    const decks = this.decks
    for (let z = z0; z <= z1; z++) {
      const row = (z - this.z0) * WIDTH - this.x0
      const end = row + x1
      if (deck) {
        for (let k = row + x0; k <= end; k++) {
          occupied[k] |= mask
          decks[k] |= deck
        }
      } else for (let k = row + x0; k <= end; k++) occupied[k] |= mask
    }
  }

  // Rooted grids have yaw only. Project each bay once, not once per storey.
  // Keep wall-bearing rooms conservative, but distinguish bare posts, thin
  // decks and floors that now belong to an entirely different compound.
  private standing(box: Compound): void {
    const { cells, spec, stride } = box.grid
    // fit() bounds only the remaining members. Non-bridge local Y bounds
    // are storey boundaries, even if the highest survivor is a bare post.
    const first = Math.max(
      Math.round(box.min.y / STOREY),
      Math.floor((this.low - spec.baseY - SKIN) / STOREY),
    )
    const last = Math.min(
      Math.round(box.max.y / STOREY) - 1,
      Math.floor((this.high - spec.baseY + SKIN) / STOREY),
    )
    if (first > last) return
    const rooms = this.rooms,
      plates = this.plates
    let all = 0,
      solid = 0
    for (let f = first; f <= last; f++) {
      const top = spec.baseY + (f + 1) * STOREY
      rooms[f - first] = layers(top - STOREY - SKIN, top + SKIN, this.low, this.scale)
      plates[f - first] =
        top - DECK - SKIN > this.high
          ? 0
          : layers(top - DECK - SKIN, top + SKIN, this.low, this.scale)
      solid |= rooms[f - first]
      all |= plates[f - first]
    }
    const a = rotate(box.rotation, X, this.axes[0]),
      b = rotate(box.rotation, Z, this.axes[2])
    const spread = Math.max(Math.abs(a.x) + Math.abs(b.x), Math.abs(a.z) + Math.abs(b.z))
    const half = spread * BAY * 0.5 + SKIN
    // Compound.cast's deepest return is the stair cheek (2.23 - 0.765).
    // The outer 1.6 m includes it, the glazing track, rails and infill.
    const offset = BAY * 0.5 - 0.8
    const wallX = Math.abs(a.x) * 0.8 + Math.abs(b.x) * BAY * 0.5 + SKIN
    const wallZ = Math.abs(a.z) * 0.8 + Math.abs(b.z) * BAY * 0.5 + SKIN
    const full = box.members.length === cells.length && box.decks === cells.length
    // Intact axis-aligned blocks often span many storeys, but only the
    // perimeter and posts need the bits between their common floor plates.
    const aligned = full && Math.abs(a.x * a.z) < 1e-7
    if (aligned && all) {
      this.stamp(
        this.structures,
        box.left - SKIN,
        box.right + SKIN,
        box.front - SKIN,
        box.back + SKIN,
        all,
        all,
      )
      if (solid === all) return
    }
    // Project the aperture expanded by a bay's world half-width onto
    // the two local axes. Round outwards and retain the exact world
    // tests below, including for almost-cardinal yaw at a column seam.
    const dx = this.x1 - this.x0 + 1 + half,
      dz = this.z1 - this.z0 + 1 + half
    const ox = this.query.x - box.origin.x,
      oz = this.query.z - box.origin.z
    const cx = a.x * ox + a.z * oz + box.grid.halfX,
      cz = b.x * ox + b.z * oz + box.grid.halfZ
    const rx = Math.abs(a.x) * dx + Math.abs(a.z) * dz,
      rz = Math.abs(b.x) * dx + Math.abs(b.z) * dz
    const ix0 = Math.max(0, Math.floor((cx - rx) / BAY - 0.5)),
      ix1 = Math.min(spec.baysX - 1, Math.ceil((cx + rx) / BAY - 0.5)),
      iz0 = Math.max(0, Math.floor((cz - rz) / BAY - 0.5)),
      iz1 = Math.min(spec.baysZ - 1, Math.ceil((cz + rz) / BAY - 0.5))
    const start = first * stride,
      levels = last - first + 1
    for (let iz = iz0; iz <= iz1; iz++) {
      const row = iz * spec.baysX
      const rowX = b.x * cells[row].z,
        rowZ = b.z * cells[row].z
      for (let i = row + ix0; i <= row + ix1; i++) {
        const base = cells[i]
        const x = box.origin.x + a.x * base.x + rowX,
          z = box.origin.z + a.z * base.x + rowZ
        const x0 = Math.max(this.x0, Math.floor((x - half) * 0.5)),
          x1 = Math.min(this.x1, Math.floor((x + half) * 0.5)),
          z0 = Math.max(this.z0, Math.floor((z - half) * 0.5)),
          z1 = Math.min(this.z1, Math.floor((z + half) * 0.5))
        if (x0 > x1 || z0 > z1 || !this.requested(x0, x1, z0, z1)) continue
        let walls = 0,
          faces = 0,
          deck = 0,
          posts = 0
        if (full) {
          faces = base.faces
          walls = posts = solid
          deck = all
        } else {
          for (let j = 0, k = start + i; j < levels; j++, k += stride) {
            const c = cells[k]
            if (c.owner !== box.id) continue
            if (c.column) posts |= rooms[j]
            if (!c.slab) continue
            deck |= plates[j]
            const sides = c.walls
            if (sides) {
              faces |= sides
              walls |= rooms[j]
            }
          }
        }
        if (deck && !aligned) this.stampCells(this.structures, x0, x1, z0, z1, deck, deck)
        if (posts & ~deck) {
          // The ground-floor post is widest; plant flues can exceed it.
          const r = spread * (spec.style === 'plant' ? 1.25 : base.width * 0.5) + SKIN
          this.stamp(this.structures, x - r, x + r, z - r, z + r, posts, 0)
        }
        if (!(walls & ~deck)) continue
        for (let side = 0; faces; side++, faces >>>= 1) {
          if (!(faces & 1)) continue
          const axis = side < 2 ? a : b
          const sign = side & 1 ? offset : -offset
          const wx = x + axis.x * sign,
            wz = z + axis.z * sign
          const hx = side < 2 ? wallX : wallZ,
            hz = side < 2 ? wallZ : wallX
          this.stamp(this.structures, wx - hx, wx + hx, wz - hz, wz + hz, walls, 0)
        }
      }
    }
  }

  private sphere(c: V3, r: number, bearing: boolean): void {
    if (c.y - r > this.high || c.y + r < this.low) return
    const x0 = Math.max(this.x0, Math.floor((c.x - r) * 0.5)),
      x1 = Math.min(this.x1, Math.floor((c.x + r) * 0.5)),
      z0 = Math.max(this.z0, Math.floor((c.z - r) * 0.5)),
      z1 = Math.min(this.z1, Math.floor((c.z + r) * 0.5))
    if (x0 > x1 || z0 > z1) return
    const span = pairs(x0, x1, this.left)
    const possible = layers(c.y - r, c.y + r, this.low, this.scale)
    const occupied = bearing ? this.structures : this.actors
    const covered = bearing ? this.decks : occupied
    for (let z = z0; z <= z1; z++) {
      if (!(span & this.rows[z - this.front])) continue
      const dz = Math.max(0, Math.abs(2 * z + 1 - c.z) - 1)
      const rr = r * r - dz * dz
      const row = (z - this.z0) * WIDTH - this.x0
      for (let x = x0; x <= x1; x++) {
        if (!(possible & ~covered[row + x])) continue
        const dx = Math.max(0, Math.abs(2 * x + 1 - c.x) - 1)
        const d = rr - dx * dx
        if (d < 0) continue
        const h = Math.sqrt(d)
        if (c.y - h > this.high || c.y + h < this.low) continue
        const mask = layers(c.y - h, c.y + h, this.low, this.scale)
        occupied[row + x] |= mask
        if (bearing) this.decks[row + x] |= mask
      }
    }
  }

  private submit(box: Compound, x0: number, x1: number, z0: number, z1: number): boolean {
    // Each flexed course has its own frame. Missing levels can follow a
    // split. On overflow the original fitted OBB still covers every course,
    // including any already submitted here.
    const courses = box.courses
    const count = courses ? courses.length : 1
    for (let i = 0; i < count; i++) {
      const frame = courses ? courses[i] : box
      if (!frame || frame.min.x === Infinity) continue
      if (this.flights === this.limit) return false
      const w = (this.windows[this.flights] ??= new FlightWindow())
      w.project(frame)
      let bottom = box.bottom - SKIN,
        top = box.top + SKIN
      if (courses) {
        const { a, b, c } = w,
          { min, max, origin } = frame
        const u = (max.x - min.x) * 0.5,
          v = (max.y - min.y) * 0.5,
          s = (max.z - min.z) * 0.5
        const x = min.x + u,
          y = min.y + v,
          z = min.z + s
        const cy = origin.y + a.y * x + b.y * y + c.y * z
        const dy = Math.abs(a.y) * u + Math.abs(b.y) * v + Math.abs(c.y) * s + SKIN
        bottom = cy - dy
        top = cy + dy
        if (bottom > this.high || top < this.low) continue
        const cx = origin.x + a.x * x + b.x * y + c.x * z,
          cz = origin.z + a.z * x + b.z * y + c.z * z
        const dx = Math.abs(a.x) * u + Math.abs(b.x) * v + Math.abs(c.x) * s + SKIN,
          dz = Math.abs(a.z) * u + Math.abs(b.z) * v + Math.abs(c.z) * s + SKIN
        x0 = Math.max(this.x0, Math.floor((cx - dx) * 0.5))
        x1 = Math.min(this.x1, Math.floor((cx + dx) * 0.5))
        z0 = Math.max(this.z0, Math.floor((cz - dz) * 0.5))
        z1 = Math.min(this.z1, Math.floor((cz + dz) * 0.5))
        if (x0 > x1 || z0 > z1 || !this.requested(x0, x1, z0, z1)) continue
      }
      const used = w.capture(box, frame, this.material, this.used, this.limit === 32)
      if (used < 0) return false
      this.used = used
      // Each bank holds 32 independent X/Z/Y projections. Clear on
      // first use, not every bank ever needed by a previous collapse.
      const planes = (this.planes[this.flights >>> 5] ??= new Int32Array(Y_PLANE + 32))
      if (!(this.flights & 31)) planes.fill(0)
      const bit = 1 << this.flights++
      for (let x = x0; x <= x1; x++) planes[x - this.x0] |= bit
      for (let z = z0; z <= z1; z++) planes[Z_PLANE + z - this.z0] |= bit
      let levels = layers(bottom, top, this.low, this.scale)
      while (levels) {
        planes[Y_PLANE + 31 - Math.clz32(levels & -levels)] |= bit
        levels &= levels - 1
      }
    }
    return true
  }

  private oriented(box: Compound, x0: number, x1: number, z0: number, z1: number): void {
    const axes = this.axes,
      h = this.half
    rotationAxes(box.rotation, axes[0], axes[1], axes[2])
    h[0] = (box.max.x - box.min.x) * 0.5
    h[1] = (box.max.y - box.min.y) * 0.5
    h[2] = (box.max.z - box.min.z) * 0.5
    // A broken L or staircase can have more empty bays than material.
    // Project surviving members instead of filling that entire rotated box.
    // Bridges have out-of-storey footings and barriers: keep their full OBB.
    const n = box.members.length
    if (
      // A flexed stack has a different material frame per storey.
      // The fitted OBB includes the offset floors; the sparse walk does not.
      !box.courses &&
      box.grid.spec.style !== 'bridge' &&
      (8 * h[0] * h[1] * h[2] >= 2 * n * BAY * BAY * STOREY || (n === 1 && !box.members[0].walls))
    ) {
      this.remnants(box)
      return
    }
    // Widen each local slab by the projected half-column, then intersect
    // its vertical line. A falling wall leaves air on both sides of it.
    for (let i = 0; i < 3; i++) {
      const n = axes[i]
      h[i] += Math.abs(n.x) + Math.abs(n.z) + SKIN
      if (n.y !== 0) {
        n.x /= n.y
        n.z /= n.y
        h[i] /= Math.abs(n.y)
      }
    }
    const cx = (box.left + box.right) * 0.5,
      cy = (box.bottom + box.top) * 0.5,
      cz = (box.front + box.back) * 0.5
    const bottom = Math.max(this.low, box.bottom - SKIN),
      top = Math.min(this.high, box.top + SKIN)
    const bearing = box.fixed || box.asleep
    // A deck mark also sets the structure bit. A falling body cannot
    // cover a deck, and an actor cannot cover either structure mask.
    const possible = layers(bottom, top, this.low, this.scale)
    const covered = bearing ? this.decks : this.structures
    const a = axes[0],
      b = axes[1],
      c = axes[2]
    const ha = h[0],
      hb = h[1],
      hc = h[2]
    const span = pairs(x0, x1, this.left)
    for (let z = z0; z <= z1; z++) {
      const bits = span & this.rows[z - this.front]
      if (!bits) continue
      const from = Math.max(x0, this.left + 2 * (31 - Math.clz32(bits & -bits))),
        to = Math.min(x1, this.left + 2 * (31 - Math.clz32(bits)) + 1)
      const dz = 2 * z + 1 - cz
      const az = a.z * dz,
        bz = b.z * dz,
        czOffset = c.z * dz
      let k = (z - this.z0) * WIDTH + from - this.x0
      for (let x = from; x <= to; x++, k++) {
        if (!(possible & ~covered[k])) continue
        const dx = 2 * x + 1 - cx
        let lo = bottom,
          hi = top
        // Keep each face test closed. Reject against the aperture and
        // the preceding faces as soon as the common interval is empty.
        const da = a.x * dx + az
        if (a.y === 0) {
          if (Math.abs(da) > ha) continue
        } else {
          lo = Math.max(lo, cy - da - ha)
          hi = Math.min(hi, cy - da + ha)
          if (lo > hi) continue
        }
        const db = b.x * dx + bz
        if (b.y === 0) {
          if (Math.abs(db) > hb) continue
        } else {
          lo = Math.max(lo, cy - db - hb)
          hi = Math.min(hi, cy - db + hb)
          if (lo > hi) continue
        }
        const dc = c.x * dx + czOffset
        if (c.y === 0) {
          if (Math.abs(dc) > hc) continue
        } else {
          lo = Math.max(lo, cy - dc - hc)
          hi = Math.min(hi, cy - dc + hc)
          if (lo > hi) continue
        }
        const mask = layers(lo, hi, this.low, this.scale)
        this.structures[k] |= mask
        if (bearing) this.decks[k] |= mask
      }
    }
  }

  private remnants(box: Compound): void {
    const a = this.axes[0],
      b = this.axes[1],
      c = this.axes[2]
    // All plates, walls and posts share a basis. A whole bay bounds
    // both its thin plate and any post, including a plant flue.
    const spread = set(
      this.spread,
      Math.abs(a.x) + Math.abs(c.x),
      Math.abs(a.y) + Math.abs(c.y),
      Math.abs(a.z) + Math.abs(c.z),
    )
    const dy = spread.y * (BAY * 0.5) + SKIN
    const down = Math.max(0, b.y * STOREY),
      up = Math.min(0, b.y * STOREY)
    const origin = box.origin
    for (let i = 0; i < box.members.length; i++) {
      const m = box.members[i]
      const y = origin.y + a.y * m.x + b.y * m.y + c.y * m.z
      if (y - down - dy > this.high || y - up + dy < this.low) continue
      const x = origin.x + a.x * m.x + b.x * m.y + c.x * m.z,
        z = origin.z + a.z * m.x + b.z * m.y + c.z * m.z
      // A wall needs the whole bay. Otherwise don't fill the space under
      // the plate between the leg and the edge of the bay.
      if (m.slab) this.prism(x, y, z, BAY * 0.5, m.walls ? STOREY : DECK, box.asleep)
      if (m.column && !m.walls) {
        // Bent shafts leave the original straight-post prism but not
        // their bay. Keep the narrow path for ordinary upright posts.
        const r = m.bow ? BAY * 0.5 : box.grid.spec.style === 'plant' ? 1.25 : m.width * 0.5
        this.prism(x, y, z, r, STOREY, false)
      }
    }
  }

  // World AABB of a local square prism, measured down from its top centre.
  private prism(x: number, y: number, z: number, r: number, height: number, deck: boolean): void {
    const b = this.axes[1],
      spread = this.spread
    const dy = spread.y * r + SKIN
    const lo = y - Math.max(0, b.y * height) - dy,
      hi = y - Math.min(0, b.y * height) + dy
    if (hi < this.low || lo > this.high) return
    const dx = spread.x * r + SKIN,
      dz = spread.z * r + SKIN
    const mask = layers(lo, hi, this.low, this.scale)
    this.stamp(
      this.structures,
      x - Math.max(0, b.x * height) - dx,
      x - Math.min(0, b.x * height) + dx,
      z - Math.max(0, b.z * height) - dz,
      z - Math.min(0, b.z * height) + dz,
      mask,
      deck ? mask : 0,
    )
  }

  deck(p: V3, ceiling: number): number {
    const x = Math.floor(p.x * 0.5),
      z = Math.floor(p.z * 0.5)
    if (
      x < this.x0 ||
      x > this.x1 ||
      z < this.z0 ||
      z > this.z1 ||
      p.y < this.low ||
      p.y > this.high ||
      ceiling < this.low ||
      ceiling > this.high
    )
      return Infinity
    if (!(this.rows[z - this.front] & (1 << ((x - this.left) >> 1)))) return Infinity
    // Ignore storeys above the sweep. A missing bit below the aperture
    // proves nothing: return its lower boundary rather than -Infinity.
    const mask = this.decks[(z - this.z0) * WIDTH + x - this.x0]
    if (!mask) return this.low
    // Fixed floors admit a small tolerance above the ceiling. Keep the
    // padded layer when the ceiling is just below a layer boundary.
    const last = Math.min(31, (ceiling + SKIN - this.low) * this.scale)
    const below = mask & (0xffffffff >>> (31 - (last | 0)))
    return this.low + (32 - Math.clz32(below)) / this.scale
  }

  classify(o: V3, d: V3, range: number): Coverage {
    const ox = Math.floor(o.x * 0.5),
      oz = Math.floor(o.z * 0.5)
    const x = Math.floor((o.x + d.x * range) * 0.5),
      y = o.y + d.y * range,
      z = Math.floor((o.z + d.z * range) * 0.5)
    const x0 = Math.min(ox, x),
      x1 = Math.max(ox, x),
      z0 = Math.min(oz, z),
      z1 = Math.max(oz, z)
    const lo = Math.min(o.y, y),
      hi = Math.max(o.y, y)
    if (
      !(x0 >= this.x0 && x1 <= this.x1 && z0 >= this.z0 && z1 <= this.z1) ||
      !(lo >= this.low && hi <= this.high)
    )
      return 'full'
    const start = (z0 - this.z0) * WIDTH + x0 - this.x0
    // Both endpoints are inside. Keep layer indices for the flight lookup
    // rather than recovering them from the mask with two bit scans.
    const first = Math.min(31, (lo - this.low) * this.scale) | 0,
      last = Math.min(31, (hi - this.low) * this.scale) | 0
    const mask = (-1 << first) & (0xffffffff >>> (31 - last))
    const column = x0 === x1 && z0 === z1
    if (column) {
      if (!(this.rows[z0 - this.front] & (1 << ((x0 - this.left) >> 1)))) return 'full'
      if (this.actors[start] & mask) return 'full'
      if (this.structures[start] & mask) return 'architecture'
    } else {
      // Later columns can contain an actor closer than a structural face,
      // or be outside the marked rows. Never narrow such a ray.
      const width = x1 - x0
      const span = pairs(x0, x1, this.left)
      let structures = 0
      for (let j = z0, row = start; j <= z1; j++, row += WIDTH) {
        if (span & ~this.rows[j - this.front]) return 'full'
        for (let k = row; k <= row + width; k++) {
          if (this.actors[k] & mask) return 'full'
          structures |= this.structures[k]
        }
      }
      if (structures & mask) return 'architecture'
    }
    const ix = x0 - this.x0,
      iz = Z_PLANE + z0 - this.z0
    for (let base = 0; base < this.flights; base += 32) {
      const planes = this.planes[base >>> 5]
      let flights = column
        ? planes[ix] & planes[iz]
        : union(planes, ix, x1 - this.x0) & union(planes, iz, Z_PLANE + z1 - this.z0)
      if (!flights) continue
      flights &=
        first === last ? planes[Y_PLANE + first] : union(planes, Y_PLANE + first, Y_PLANE + last)
      while (flights) {
        const w = this.windows[base + 31 - Math.clz32(flights & -flights)]
        if (w.intersects(this.material, o, d, range)) return 'architecture'
        flights &= flights - 1
      }
    }
    return 'empty'
  }
}

export class SolidColumns {
  private readonly bins = new Array<Aperture | undefined>(SLOTS)
  private readonly active: Aperture[] = []
  private used = 0

  build(world: World, order: readonly Chunk[]): void {
    for (let i = 0; i < this.used; i++) this.active[i].active = false
    let count = 0, firstLaunch = order.length
    for (let i = 0; i < order.length; i++) {
      const a = order[i]
      if (a.sleeping) continue
      if (a.launch && i < firstLaunch) firstLaunch = i
      const bin = (this.bins[slot(a.position)] ??= new Aperture())
      if (!bin.active) {
        bin.begin(a.position)
        this.active[count++] = bin
      }
      bin.include(a)
    }
    this.used = count
    // The swept origin can cross into a neighbouring aperture. Don't
    // widen unrelated collapses on the other side of the district.
    for (let i = firstLaunch; i < order.length; i++) {
      const a = order[i]
      if (a.launch && !a.sleeping)
        for (let j = 0; j < count; j++) this.active[j].flightStop(a)
    }
    for (let i = 0; i < count; i++) this.active[i].scan(world)
  }

  // Any miss of the *covered volume* (including slot aliases, fast travel or
  // a contact correction across a seam) must run the ordinary exact query.
  deck(p: V3, ceiling = Infinity): number {
    const bin = this.bins[slot(p)]
    return bin?.active ? bin.deck(p, ceiling) : Infinity
  }

  classify(o: V3, d: V3, range: number): Coverage {
    const bin = this.bins[slot(o)]
    return bin?.active ? bin.classify(o, d, range) : 'full'
  }

  crosses(o: V3, d: V3, range: number): boolean {
    return this.classify(o, d, range) !== 'empty'
  }
}
