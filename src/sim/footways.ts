import type { Road } from '../city/streets'
import { hash32, rng, set, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Batch, Shape } from '../core/scene'
import { BAY, STOREY, waterLevel } from '../core/world'
import type { BodyView, BuildingSpec, World } from '../core/world'
import { CraterField } from './crater'
import { stairIndex } from './elevation'
import { drawBay } from './marlin'
import { COLUMN, EXPOSED, SLAB } from './support'

// A clear strip, not a pair of waypoints on opposite sides of a wall. The
// entire swept width is reserved, including room for a shoulder to the kerb.
export interface Footway {
  place: 'pavement' | 'plaza' | 'entrance' | 'room' | 'gallery' | 'roof'
  x: number
  z: number
  dx: number
  dz: number
  forward: number
  reverse: number
  length: number
  width: number
  floor: number
  y: number
  cover: number // bit 0: shelter at start, bit 1: shelter at end
  // Clear vertical interval between static street fittings, over the whole ribbon.
  sill: number
  lintel: number
}

type Populate = (path: Footway, party: number) => void
const PITCH = 0.4
const CELL = 40
const key = (x: number, z: number) => Math.floor(x / CELL) + 1048576 * Math.floor(z / CELL)

interface Block {
  x: number
  z: number
  halfX: number
  halfZ: number
  cos: number
  sin: number
  site?: BuildingSpec
}

// Setup only. Rasterise short lines, not the whole town or every floor of a
// tower. Bins include one half-route of apron for a single midpoint lookup.
class Survey {
  private readonly blocks = new Map<number, Block[]>()
  private readonly mask = new Uint8Array(96)
  private readonly model = new Batch()
  private readonly point = v3()
  private x = 0
  private z = 0
  private dx = 0
  private dz = 0
  private last = 0
  private pad = 0
  private sill = 0
  private lintel = 0
  private readonly high: number

  constructor(
    private readonly world: World,
    private readonly populate: Populate,
  ) {
    this.high =
      world.hydraulics?.high ??
      (world.terrain instanceof CraterField ? world.terrain.waterCeiling : Infinity)
  }

  private block(
    x: number,
    z: number,
    w: number,
    d: number,
    yaw: number,
    site?: BuildingSpec,
  ): void {
    const cos = Math.cos(yaw),
      sin = Math.sin(yaw)
    const box = { x, z, cos, sin, halfX: w / 2, halfZ: d / 2, site }
    const rx = (Math.abs(cos) * w) / 2 + (Math.abs(sin) * d) / 2 + 21
    const rz = (Math.abs(sin) * w) / 2 + (Math.abs(cos) * d) / 2 + 21
    for (let j = Math.floor((z - rz) / CELL); j <= Math.floor((z + rz) / CELL); j++) {
      for (let i = Math.floor((x - rx) / CELL); i <= Math.floor((x + rx) / CELL); i++) {
        const k = i + j * 1048576
        let list = this.blocks.get(k)
        if (!list) this.blocks.set(k, (list = []))
        list.push(box)
      }
    }
  }

  private begin(x: number, z: number, dx: number, dz: number, length: number, width: number): void {
    this.last = Math.min(this.mask.length - 1, Math.floor(length / PITCH))
    this.x = x - (dx * this.last * PITCH) / 2
    this.z = z - (dz * this.last * PITCH) / 2
    this.dx = dx
    this.dz = dz
    this.pad = width + 0.3
    this.mask.fill(0, 0, this.last + 1)
  }

  // Closed interval of the path intersecting an expanded oriented footprint.
  private exclude(x: number, z: number, w: number, d: number, cos = 1, sin = 0, wall = true): void {
    const ox = this.x - x,
      oz = this.z - z
    const u = cos * ox + sin * oz,
      v = cos * oz - sin * ox
    const du = (cos * this.dx + sin * this.dz) * PITCH
    const dv = (cos * this.dz - sin * this.dx) * PITCH
    w += this.pad
    d += this.pad
    let lo = 0,
      hi = this.last
    if (Math.abs(du) < 1e-8) {
      if (Math.abs(u) > w) return
    } else {
      lo = Math.max(lo, -u / du - w / Math.abs(du))
      hi = Math.min(hi, -u / du + w / Math.abs(du))
    }
    if (Math.abs(dv) < 1e-8) {
      if (Math.abs(v) > d) return
    } else {
      lo = Math.max(lo, -v / dv - d / Math.abs(dv))
      hi = Math.min(hi, -v / dv + d / Math.abs(dv))
    }
    if (hi < lo) return
    // A diagonal can shave a corner between two clear stations. Cut that
    // link too, rather than joining its two ends into one passable strip.
    const first = Math.ceil(lo)
    const last = Math.max(first, Math.floor(hi))
    if (wall) this.mask.fill(2, first, last + 1)
    // A kerb, trim or parked wheel in front of a wall does not erase its
    // shelter. The order in which the broad phase visits fixtures is arbitrary.
    else for (let i = first; i <= last; i++) if (!this.mask[i]) this.mask[i] = 1
  }

  // The fixture sphere can include the whole crown of a palm. Reserve only
  // the actual trunk, bench, planter etc. at pedestrian height. These are
  // borrowed bounds from the solids index; none escape this callback.
  private readonly obstacle = (body: BodyView): void => {
    const p = body.position
    const box = body.clearanceBox
    if (box) {
      // A closed caisson can separate two dry points below sea level.
      this.exclude(p.x, p.z, box.x, box.z)
      return
    }
    if (body.kind === 'car' && 'parked' in body && body.parked) {
      const car = body as BodyView & {
        parked: boolean
        hw: number
        hl: number
        axes: readonly V3[]
      }
      const across = car.axes[0]
      this.exclude(p.x, p.z, car.hw + 0.18, car.hl, across.x, across.z)
      return
    }
    if (body.kind !== 'prop' || !('members' in body)) return
    const members = body.members as readonly { lo: V3; hi: V3 }[]
    for (const { lo, hi } of members) {
      const x = (lo.x + hi.x) / 2,
        z = (lo.z + hi.z) / 2
      const y = this.world.terrain.height(x, z)
      // Low trim and overhead signs don't split a route, but bound the
      // empty interval. A cut, fill or tall pedestrian may leave it later.
      if (hi.y < y + 0.15 || lo.y > y + 1.94) {
        // Reject trim across the street, including strips of kerb which
        // can run the entire length of a clear walk a few cm to one side.
        const rx = (hi.x - lo.x) / 2,
          rz = (hi.z - lo.z) / 2
        const across = (z - this.z) * this.dx - (x - this.x) * this.dz
        if (Math.abs(across) <= this.pad - 0.29 + Math.abs(this.dx) * rz + Math.abs(this.dz) * rx) {
          if (hi.y < y + 0.15) this.sill = Math.max(this.sill, hi.y)
          else this.lintel = Math.min(this.lintel, lo.y)
        }
        continue
      }
      // A bollard or a low kerb interrupts a route just like a planter, but
      // neither offers a shoulder-width screen for someone taking cover.
      const cover = lo.y < y + 0.48 && hi.y > y + 0.8 && Math.max(hi.x - lo.x, hi.z - lo.z) > 0.65
      this.exclude(x, z, (hi.x - lo.x) / 2, (hi.z - lo.z) / 2, 1, 0, cover)
    }
  }

  private open(
    place: Footway['place'],
    party: number,
    floor = 0,
    site?: BuildingSpec,
    arcade = false,
  ): boolean {
    let start = 0,
      end = -1,
      first = 0
    for (let i = 0; i <= this.last; i++) {
      if (this.mask[i]) first = i + 1
      else if (i - first > end - start) {
        start = first
        end = i
      }
    }
    const length = (end - start) * PITCH
    if (length < (floor ? 1.2 : 3.2)) return false
    const x = this.x + this.dx * start * PITCH,
      z = this.z + this.dz * start * PITCH
    const c = site ? Math.cos(site.yaw) : 1,
      s = site ? Math.sin(site.yaw) : 0
    // The boarding gate is an opening, not a wall in the mask. Its
    // sheltered end is the one proven to continue beneath the arcade.
    const cover =
      +(arcade || this.mask[start - 1] === 2) + 2 * +(end < this.last && this.mask[end + 1] === 2)
    const dx = this.dx * c - this.dz * s,
      dz = this.dz * c + this.dx * s
    this.populate(
      {
        place,
        floor,
        cover,
        x: (site?.x ?? 0) + x * c - z * s,
        z: (site?.z ?? 0) + z * c + x * s,
        dx,
        dz,
        forward: Math.atan2(dx, -dz),
        reverse: Math.atan2(-dx, dz),
        width: this.pad - 0.3,
        length,
        y: (site?.baseY ?? 0) + floor * STOREY,
        sill: floor ? Infinity : this.sill,
        lintel: floor ? -Infinity : this.lintel,
      },
      Math.min(party, Math.max(1, Math.floor(length / 1.45))),
    )
    return true
  }

  private height(x: number, z: number): number {
    const { terrain } = this.world
    const surface = terrain.surface(x, z)
    if (surface === 'sand' || surface === 'road') return Infinity
    const y = terrain.height(x, z)
    return y < this.high && waterLevel(this.world, x, z) > y ? Infinity : y
  }

  // Walking, a flinch to either side and a full-width retreat all use the
  // same path. Check both grades and both shorelines, not just the centre.
  private ground(x: number, z: number, length: number, entrance?: BuildingSpec): void {
    const { terrain } = this.world
    const blocks = this.blocks.get(key(x, z))
    if (blocks)
      for (const b of blocks) {
        if (entrance && b.site === entrance) continue
        const wall = !!b.site && b.site.style !== 'bridge'
        this.exclude(b.x, b.z, b.halfX, b.halfZ, b.cos, b.sin, wall)
      }
    // The query sphere includes the entire strip plus two metres.
    // Reserve half a metre for its width and 1.5 m above/below the
    // centre; a fixture outside the query cannot enter this prism.
    const center = terrain.height(x, z) + 1
    this.sill = center - 1.5
    this.lintel = center + 1.5
    this.world.nearby(
      set(this.point, x, center, z),
      length / 2 + 2,
      this.obstacle,
      'solids',
    )
    const grid = terrain instanceof CraterField ? terrain.grid : null
    const { dx, dz } = this
    const edge = this.pad - 0.18
    let lastY = NaN,
      lastLeft = NaN,
      lastRight = NaN
    for (let i = 0; i <= this.last; i++) {
      if (this.mask[i]) continue
      const px = this.x + dx * i * PITCH,
        pz = this.z + dz * i * PITCH
      if (
        grid &&
        (px < grid.x + 1 ||
          pz < grid.z + 1 ||
          px > grid.x + (grid.cols - 1) * grid.step - 1 ||
          pz > grid.z + (grid.rows - 1) * grid.step - 1)
      ) {
        this.mask[i] = 1
        continue
      }
      const y = this.height(px, pz)
      const left = this.height(px - dz * edge, pz + dx * edge)
      const right = this.height(px + dz * edge, pz - dx * edge)
      if (
        y === Infinity ||
        Math.abs(left - y) > edge * 0.55 ||
        Math.abs(right - y) > edge * 0.55 ||
        (entrance && i * PITCH <= BAY / 2 && Math.abs(entrance.baseY - y) > 0.12) ||
        (i &&
          !this.mask[i - 1] &&
          (Math.abs(y - lastY) > 0.19 ||
            Math.abs(left - lastLeft) > 0.19 ||
            Math.abs(right - lastRight) > 0.19))
      )
        this.mask[i] = 1
      lastY = y
      lastLeft = left
      lastRight = right
    }
  }

  private outside(
    place: Footway['place'],
    x: number,
    z: number,
    dx: number,
    dz: number,
    length: number,
    party: number,
    side = 0,
  ): boolean {
    if (place === 'pavement') {
      const blocks = this.blocks.get(key(x, z))
      if (blocks)
        for (const b of blocks) {
          if (b.site?.style !== 'bridge' || Math.abs(dx * b.cos + dz * b.sin) < 0.98) continue
          const u = (x - b.x) * b.cos + (z - b.z) * b.sin
          const v = (z - b.z) * b.cos - (x - b.x) * b.sin
          if (Math.abs(u) < b.halfX && Math.abs(Math.abs(v) - b.halfZ) < BAY / 2)
            return this.span(b.site, u, Math.sign(v), length, party)
        }
      // At a recessed gate the hardstanding can continue a bay beyond
      // the usual kerb. Follow the invert out to the dry service walk;
      // never jump the sill, a retaining bank or a strip of open water.
      const t = this.world.terrain
      if (t instanceof CraterField && t.grid.dry && t.surface(x, z) === 'road') {
        const y = t.height(x, z)
        if (y < this.high && waterLevel(this.world, x, z) <= y) {
          const step = t.grid.step / 2
          for (let d = step; d <= BAY + step; d += step) {
            const px = x - side * dz * d,
              pz = z + side * dx * d
            const grade = t.height(px, pz)
            if (Math.abs(grade - y) > 0.27 || waterLevel(this.world, px, pz) > grade) break
            if (t.surface(px, pz) !== 'concrete') continue
            const sx = px - side * dz * step,
              sz = pz + side * dx * step
            if (Math.abs(this.height(sx, sz) - y) > 0.27) break
            x = sx
            z = sz
            break
          }
        }
      }
    }
    this.begin(x, z, dx, dz, length, place === 'pavement' ? 0.42 : 0.5)
    this.ground(x, z, length)
    return this.open(place, party)
  }

  // A ground route cannot transfer to a bearing-height route. Use the
  // existing road party on the bridge's own walk, between the kerb and
  // parapet, stopping short of both expansion joints. Narrow spans lack it.
  private span(b: BuildingSpec, u: number, side: number, length: number, party: number): boolean {
    if (b.baysZ < 3) return false
    const walk = Math.min(3, b.baysZ - 1)
    const half = (b.baysX * BAY) / 2 - 0.55
    const start = Math.max(-half, u - length / 2),
      end = Math.min(half, u + length / 2)
    if (end - start < 3.2) return false
    const z = side * ((b.baysZ * BAY - walk) / 2 - 0.05)
    this.begin((start + end) / 2, z, 1, 0, end - start, walk === 2 ? 0.19 : 0.36)
    return this.open('gallery', party, 1, b)
  }

  // Find a real kerb facing a low arcade. Work in bay coordinates until
  // the posts, closed shutters, partitions and jambs have cut the ribbon;
  // only then let this one entrance penetrate its own building reservation.
  private apron(b: BuildingSpec, party: number): boolean {
    if (
      b.floors > 6 ||
      (b.style &&
        b.style !== 'hotel' &&
        b.style !== 'condo' &&
        b.style !== 'office' &&
        b.style !== 'garage')
    )
      return false
    const c = Math.cos(b.yaw),
      s = Math.sin(b.yaw)
    for (let i = 0; i < 4; i++) {
      const along = i < 2,
        sign = i % 2 ? 1 : -1
      if ((along ? b.baysX : b.baysZ) < 3) continue
      const ix = along ? 1 : sign < 0 ? 0 : b.baysX - 1
      const iz = along ? (sign < 0 ? 0 : b.baysZ - 1) : 1
      if (along && sign > 0 && ix === stairIndex(b)) continue
      const ux = along ? 0 : sign,
        uz = along ? sign : 0
      const x = (ix + 0.5 - b.baysX / 2) * BAY + uz * 0.32
      const z = (iz + 0.5 - b.baysZ / 2) * BAY - ux * 0.32
      const px = b.x + c * x - s * z,
        pz = b.z + s * x + c * z
      const dx = c * ux - s * uz,
        dz = s * ux + c * uz
      const blocks = this.blocks.get(key(px, pz))
      if (!blocks) continue
      let reach = Infinity
      for (const r of blocks) {
        if (r.site) continue
        const across = dz * r.cos - dx * r.sin
        if (Math.abs(across) < 0.78) continue
        const v = (pz - r.z) * r.cos - (px - r.x) * r.sin
        const d = (-v - Math.sign(across) * r.halfZ) / across
        if (d < 6 || d > 20 || d >= reach) continue
        const u = (px + d * dx - r.x) * r.cos + (pz + d * dz - r.z) * r.sin
        if (Math.abs(u) <= r.halfX - 1) reach = d
      }
      if (reach === Infinity) continue
      const run = reach - 1.55
      this.begin(x + (ux * run) / 2, z + (uz * run) / 2, ux, uz, run, 0.17)
      this.model.clear()
      drawBay(this.model, b, ix, 0, iz, SLAB | COLUMN | EXPOSED, 0)
      this.clipModel(0)
      const start = (run - this.last * PITCH) / 2
      this.x = px + dx * start
      this.z = pz + dz * start
      this.dx = dx
      this.dz = dz
      this.ground(px + (dx * run) / 2, pz + (dz * run) / 2, run, b)
      // Require the same continuous run from inside the door out to
      // the pavement. Never claim an isolated gap behind a parked car.
      let first = this.last
      while (first > 0 && !this.mask[first - 1]) first--
      if (
        !this.mask[this.last] &&
        first * PITCH + start < 1.55 &&
        this.open('entrance', party, 0, undefined, true)
      )
        return true
    }
    return false
  }

  // Survey the actual load-bearing bay and the room immediately above it.
  // Include its revealed fittings now: breaking a window must not materialise
  // a partition or a bed across an occupied aisle. Reuse one small local batch.
  private deck(
    b: BuildingSpec,
    floor: number,
    gallery: boolean,
    random: () => number,
    aisle: boolean,
  ): boolean {
    const roof = floor === b.floors
    const crane = b.style === 'gantry'
    const along = b.baysX > 2 && (b.baysZ <= 2 || random() < 0.6)
    const side = random() < 0.5 ? -1 : 1
    const count = along ? b.baysX : b.baysZ
    const bay = count > 2 ? 1 + Math.floor(random() * (count - 2)) : Math.floor(random() * count)
    const ix = along ? bay : side < 0 ? 0 : b.baysX - 1
    const iz = along ? (side < 0 ? 0 : b.baysZ - 1) : bay
    const x = (ix + 0.5 - b.baysX / 2) * BAY,
      z = (iz + 0.5 - b.baysZ / 2) * BAY
    const ledge = gallery && count > 2 && !crane
    if (ledge && along && side > 0 && ix === stairIndex(b)) return false
    // The rear aisle runs behind the partitions, not through the beds
    // and glazing. Extend through adjoining full plates, never a corner.
    const rear = aisle && !ledge && !roof && !crane && count >= 3 && (along ? b.baysZ : b.baysX) > 1
    const off = side * (crane ? 0 : ledge ? 2.23 : roof ? 1.48 : rear ? -2.16 : 0.93)
    const width = ledge || crane ? 0.035 : rear ? 0.22 : 0.1
    const lo = rear && bay > 1 ? -1 : 0
    const hi = rear && bay < count - 2 ? 1 : 0
    const cx = x + (along ? 0 : off),
      cz = z + (along ? off : 0)
    const shift = ((lo + hi) * BAY) / 2
    this.begin(
      cx + (along ? shift : 0),
      cz + (along ? 0 : shift),
      +along,
      +!along,
      4.8 + (hi - lo) * BAY,
      width,
    )
    for (let j = lo; j <= hi; j++) {
      const col = ix + (along ? j : 0),
        row = iz + (along ? 0 : j)
      this.model.clear()
      drawBay(this.model, b, col, floor - 1, row, SLAB | COLUMN | EXPOSED, 0)
      if (!roof) drawBay(this.model, b, col, floor, row, SLAB | COLUMN | EXPOSED, 0)
      const u = cx + this.dx * j * BAY,
        v = cz + this.dz * j * BAY
      if (!this.clipModel(floor * STOREY, u, v, lo !== hi ? BAY / 2 : 2.4 + this.pad)) return false
    }
    return this.open(
      ledge || crane ? 'gallery' : roof ? 'roof' : 'room',
      roof && random() < 0.46 ? 2 : 1,
      floor,
      b,
    )
  }

  private clipModel(y: number, x = 0, z = 0, reach = 0): boolean {
    const out = this.model
    const d = out.data
    let supported = false
    for (let i = 0; i < out.count * out.stride; i += out.stride) {
      const rx = d[i + 4] / 2,
        ry = d[i + 5] / 2,
        rz = d[i + 6] / 2
      const a = d[i + 8],
        q = d[i + 9],
        c = d[i + 10],
        w = d[i + 11]
      const h =
        2 * Math.abs(a * q + w * c) * rx +
        Math.abs(1 - 2 * (a * a + c * c)) * ry +
        2 * Math.abs(q * c - w * a) * rz
      const top = d[i + 1] + h
      if (
        reach &&
        Math.abs(top - y) < 0.03 &&
        ry > 0.1 &&
        !a &&
        !q &&
        !c &&
        out.words[i + 7] >>> 28 === Shape.Box &&
        Math.abs(x - d[i]) + (this.dx ? reach : this.pad) <= rx &&
        Math.abs(z - d[i + 2]) + (this.dz ? reach : this.pad) <= rz
      )
        supported = true
      if (top < y + 0.12 || d[i + 1] - h > y + 1.94) continue
      const ex =
        Math.abs(1 - 2 * (q * q + c * c)) * rx +
        2 * Math.abs(a * q - w * c) * ry +
        2 * Math.abs(a * c + w * q) * rz
      const ez =
        2 * Math.abs(a * c - w * q) * rx +
        2 * Math.abs(q * c + w * a) * ry +
        Math.abs(1 - 2 * (a * a + q * q)) * rz
      const cover = top > y + 0.8 && d[i + 1] - h < y + 0.48 && Math.max(ex, ez) > 0.325
      this.exclude(d[i], d[i + 2], ex, ez, 1, 0, cover)
    }
    return supported
  }

  build(roads: readonly Road[]): void {
    const { options, structures } = this.world
    for (const b of structures.buildings)
      this.block(b.x, b.z, b.baysX * BAY, b.baysZ * BAY, b.yaw, b)
    for (const { a, b, width } of roads) {
      this.block(
        (a.x + b.x) / 2,
        (a.z + b.z) / 2,
        Math.hypot(b.x - a.x, b.z - a.z),
        width,
        Math.atan2(b.z - a.z, b.x - a.x),
      )
    }
    for (const { a, b, width } of roads) {
      const length = Math.hypot(b.x - a.x, b.z - a.z)
      if (length < 5) continue
      const dx = (b.x - a.x) / length,
        dz = (b.z - a.z) / length
      const random = rng(
        options.seed,
        hash32(Math.round(a.x * 1337 + a.z * 28561 + b.x * 71 + b.z)),
      )
      for (let side = -1; side <= 1; side += 2) {
        for (let s = 5 + random() * 13; s < length; s += 18 + random() * 18) {
          const t = side * (width / 2 + 1.23 + random() * 0.52)
          const span = Math.min(length, 22 + 15 * random())
          const mid = Math.max(span / 2, Math.min(length - span / 2, s))
          // Retain the same groups and stations on the longer road
          // network, but budget solitary walkers and pairs at the kerb.
          this.outside(
            'pavement',
            a.x + dx * mid - dz * t,
            a.z + dz * mid + dx * t,
            dx,
            dz,
            span,
            Math.min(2, 1 + Math.floor(random() ** 1.45 * 4)),
            side,
          )
        }
      }
    }
    for (const b of structures.buildings) {
      const random = rng(options.seed, hash32(b.id ^ 0x66f19d70))
      if (b.style === 'bridge') {
        if (!roads.length) {
          const length = b.baysX * BAY
          const n = Math.ceil(b.baysX / 3)
          for (let i = 0; i < n; i++)
            this.span(b, length * ((i + 0.5) / n - 0.5), i % 2 ? 1 : -1, length / n, 1)
        }
        continue
      }
      const c = Math.cos(b.yaw),
        s = Math.sin(b.yaw)
      for (let i = 0; i < 4; i++) {
        const along = i < 2,
          sign = i % 2 ? 1 : -1
        const nx = sign * (along ? -s : c),
          nz = sign * (along ? c : s)
        const depth = ((along ? b.baysZ : b.baysX) * BAY) / 2
        const plaza = i === 1 || i === 3
        const t = depth + (plaza ? 7.5 : 1.85)
        const party = 1 + Math.floor(random() * (roads.length ? 2 : 3))
        if (!i && roads.length && this.apron(b, party)) break
        if (
          this.outside(
            plaza ? 'plaza' : 'entrance',
            b.x + nx * t,
            b.z + nz * t,
            plaza ? nx : nz,
            plaza ? nz : -nx,
            plaza ? 13 : 15,
            party,
          ) &&
          roads.length &&
          random() < 0.66
        )
          break
      }
      if (b.style === 'silo') continue
      const rooms = roads.length ? Math.ceil((b.floors - 1) * 0.32) : b.floors - 1
      for (let i = 0; i <= rooms; i++) {
        const floor =
          i === rooms ? b.floors : 1 + Math.floor(((b.floors - 1) * (i + random())) / rooms)
        const gallery =
          i !== rooms &&
          !(i % 2) &&
          b.style !== 'plant' &&
          b.style !== 'hall' &&
          b.style !== 'station'
        for (let j = 0; j < 5; j++)
          if (this.deck(b, floor, j < 3 && gallery, random, !!roads.length && !j)) break
      }
    }
  }
}

export function surveyFootways(world: World, roads: readonly Road[], populate: Populate): void {
  new Survey(world, populate).build(roads)
}
