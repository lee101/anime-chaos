import { clamp, copy, distance, distanceSq, scale, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import { BAY, RayHit, STOREY } from '../core/world'
import type { BodyView, BuildingSpec } from '../core/world'
import { Compound } from './compound'
import { CraterField } from './crater'
import type { EffectsWorld } from './front'
import type { Buildings } from './structures'

export type FireWorld = EffectsWorld & {
  readonly frame: Pick<DrawFrame, 'sky' | 'particles'>
  readonly structures: Pick<Buildings, 'deckPoint' | 'nearby'>
}

// The fuel belongs to the original room, not to a new entity each time a
// weakened connection lets go. The bit stays set after the fire gutters out.
class Block {
  readonly c: number
  readonly s: number
  readonly hx: number
  readonly hz: number
  readonly roof: number
  readonly spent: Uint8Array
  readonly combustible: boolean
  lit = false
  sent = false

  constructor(readonly spec: BuildingSpec, readonly firstRoom: number) {
    this.c = Math.cos(spec.yaw)
    this.s = Math.sin(spec.yaw)
    this.hx = (spec.baysX * BAY) / 2
    this.hz = (spec.baysZ * BAY) / 2
    this.roof = spec.baseY + spec.floors * STOREY
    this.spent = new Uint8Array(spec.baysX * spec.baysZ * spec.floors)
    // A flame coating still sticks to bare steel and concrete. Neither a
    // bridge nor an empty grain shell supplies rooms full of furnishings.
    this.combustible = spec.style !== 'bridge' && spec.style !== 'gantry' && spec.style !== 'silo'
  }

  // Project onto the oriented occupied volume, keeping the address just
  // inside the slab lip. Never use centre distance as the street width.
  project(p: V3, out: V3): number {
    const { spec, c, s, hx, hz } = this
    const dx = p.x - spec.x,
      dz = p.z - spec.z
    const x = clamp(dx * c + dz * s, 0.3 - hx, hx - 0.3)
    const z = clamp(dz * c - dx * s, 0.3 - hz, hz - 0.3)
    const y = clamp(p.y, spec.baseY + 0.65, this.roof - 0.12)
    set(out, spec.x + x * c - z * s, y, spec.z + x * s + z * c)
    return (
      Math.floor((x + hx) / BAY) +
      spec.baysX * (Math.floor((z + hz) / BAY) + spec.baysZ * Math.floor((y - spec.baseY) / STOREY))
    )
  }

  center(part: number, out: V3): V3 {
    const { spec, c, s } = this
    const row = Math.floor(part / spec.baysX)
    const x = ((part % spec.baysX) + 0.5) * BAY - this.hx
    const z = ((row % spec.baysZ) + 0.5) * BAY - this.hz
    const y = spec.baseY + (Math.floor(row / spec.baysZ) + 1) * STOREY
    return set(out, spec.x + x * c - z * s, y, spec.z + x * s + z * c)
  }

  // A flame curling out of a window can lap the lintel above or blow
  // along the same balcony. No diagonal hops, wrapping rows or traversing
  // the tower core. The selected room still needs a live deck at ignition.
  window(source: Seat, wind: V3, out: V3): number {
    const { spec, c, s, hx, hz, spent } = this
    const { part, local } = source
    const ix = part % spec.baysX
    const iz = Math.floor(part / spec.baysX) % spec.baysZ
    const side = ix === 0 || ix === spec.baysX - 1
    const end = iz === 0 || iz === spec.baysZ - 1
    if (!side && !end) return -1
    const alongZ = side && (!end || hx - Math.abs(local.x) < hz - Math.abs(local.z))
    const index = alongZ ? iz : ix
    const count = alongZ ? spec.baysZ : spec.baysX
    const stride = alongZ ? spec.baysX : 1
    const draft = alongZ ? wind.z * c - wind.x * s : wind.x * c + wind.z * s
    const offset = (alongZ ? local.z + hz : local.x + hx) - (index + 0.5) * BAY
    const drift = offset + 0.48 * draft
    const up = part + spec.baysX * spec.baysZ
    const left = index && !spent[part - stride] ? part - stride : -1
    const right = index + 1 < count && !spent[part + stride] ? part + stride : -1
    let next = drift < 0 ? left : right
    if (up < spent.length && !spent[up] && (next < 0 || Math.abs(drift) < BAY / 2)) next = up
    if (next < 0) next = drift < 0 ? right : left
    if (next < 0) return -1

    this.center(next, out)
    const face = (alongZ ? local.x : local.z) < 0 ? -1 : 1
    const lip = face * (BAY / 2 - 0.32)
    out.x += (alongZ ? c : -s) * lip
    out.z += (alongZ ? s : c) * lip
    out.y -= STOREY * 0.38
    return next
  }
}

export class Seat {
  block: Block | null = null
  part = -1
  readonly at = v3()
  readonly local = v3()
  readonly rest = v3()

  place(block: Block, part: number, point: V3): void {
    this.block = block
    this.part = part
    copy(point, this.at)
    block.center(part, this.rest)
    const x = point.x - block.spec.x,
      z = point.z - block.spec.z
    set(
      this.local,
      x * block.c + z * block.s,
      point.y - block.spec.baseY,
      z * block.c - x * block.s,
    )
  }

  take(other: Seat): void {
    this.block = other.block
    this.part = other.part
    copy(other.at, this.at)
    copy(other.rest, this.rest)
    copy(other.local, this.local)
  }
}

const CELL = 64
const RANGE = 36
const key = (x: number, z: number) => x + 65536 * z

// Only the original envelopes are indexed. Before conducting into a room,
// verify the actual slab still occupies it; a released floor is not a portal
// back into the building. Moving sources instead radiate from their new pose.
export class Conduction {
  private readonly cells = new Map<number, Block[]>()
  private readonly blocks = new Map<number, Block>()
  private readonly deck = v3()
  private readonly expected = v3()
  private readonly sample = v3()
  private readonly exit = v3()
  private readonly entry = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly obstruction = new RayHit()
  private readonly picked = new Seat()
  private carrier: Seat | null = null
  private owner = -1
  private resolved = false
  readonly landing = new Seat()
  delay = 0
  internal = false

  constructor(private readonly world: FireWorld) {
    let firstRoom = 1
    for (const spec of world.structures.buildings) {
      const b = new Block(spec, firstRoom)
      firstRoom += b.spent.length
      this.blocks.set(spec.id, b)
      const rx = Math.abs(b.c) * b.hx + Math.abs(b.s) * b.hz + RANGE
      const rz = Math.abs(b.s) * b.hx + Math.abs(b.c) * b.hz + RANGE
      for (let z = Math.floor((spec.z - rz) / CELL); z <= (spec.z + rz) / CELL; z++) {
        for (let x = Math.floor((spec.x - rx) / CELL); x <= (spec.x + rx) / CELL; x++) {
          const k = key(x, z)
          const list = this.cells.get(k)
          if (list) list.push(b)
          else this.cells.set(k, [b])
        }
      }
    }
  }

  private present(b: Block, part: number): boolean {
    return (
      this.world.structures.deckPoint(b.spec.id, part, this.deck) &&
      distanceSq(this.deck, b.center(part, this.expected)) < 0.01
    )
  }

  private readonly resolve = (body: BodyView): void => {
    if (this.resolved || !(body instanceof Compound)) return
    const seat = this.carrier!
    if (this.owner !== -1) {
      if (body.id !== this.owner) return
      seat.block = this.blocks.get(body.grid.spec.id)!
      body.local(seat.at, seat.local)
      seat.block.center(seat.part, seat.rest)
    } else if (body.grid.spec.id !== seat.block!.spec.id) return
    const bay = body.grid.cells[seat.part]
    if (!bay?.slab || bay.owner !== body.id) return
    body.world(seat.local, seat.at)
    this.resolved = true
  }

  // The incoming ray can already be on a moving compound. Convert the
  // contact while its owner is known, never retain a borrowed body view.
  contact(p: V3, owner: number, part: number): Seat | null {
    const seat = this.picked
    const block = this.blocks.get(owner)
    if (block && this.present(block, part)) {
      seat.place(block, part, p)
      return seat
    }
    this.resolved = false
    this.carrier = seat
    this.owner = owner
    seat.part = part
    copy(p, seat.at)
    this.world.structures.nearby(p, 1, this.resolve)
    return this.resolved ? seat : null
  }

  follow(seat: Seat): boolean {
    if (!this.world.structures.deckPoint(seat.block!.spec.id, seat.part, this.deck)) return false
    if (distanceSq(this.deck, seat.rest) < 1e-9) return true
    this.resolved = false
    this.carrier = seat
    this.owner = -1
    this.world.structures.nearby(this.deck, 1, this.resolve)
    return this.resolved
  }

  // A hot strike may already have stripped the window before delivery to
  // Fires. Catch its surviving room, not a pane behind the next street.
  closest(p: V3, radius: number): Seat | null {
    const list = this.cells.get(key(Math.floor(p.x / CELL), Math.floor(p.z / CELL)))
    if (!list) return null
    let best = radius * radius,
      found = false
    for (const block of list) {
      const part = block.project(p, this.entry)
      const d = distanceSq(this.entry, p)
      if (d > best || !this.present(block, part)) continue
      this.picked.place(block, part, this.entry)
      best = d
      found = true
    }
    return found ? this.picked : null
  }

  clear(a: V3, b: V3, ignore: number, target: number): boolean {
    const { ray, obstruction: hit } = this
    const { terrain, structures } = this.world
    const origin = copy(a, ray.origin)
    // A pool radiates from its flame, not from inside the receiving triangle.
    // A crater lip or accumulated bank between it and a car still casts a shadow.
    const bed = terrain instanceof CraterField ? terrain : null
    if (bed) origin.y = Math.max(origin.y, bed.height(a.x, a.z) + 0.38)
    ray.range = distance(origin, b)
    if (!ray.range) return true
    scale(sub(b, origin, ray.direction), 1 / ray.range, ray.direction)
    ray.ignore = ignore
    hit.distance = Infinity
    hit.id = -1
    structures.trace(ray, hit)
    if (hit.id !== -1 && hit.id !== target) return false
    bed?.trace(ray, hit)
    return hit.id === -1 || hit.id === target
  }

  private connected(block: Block, start: V3, end: V3, length: number): boolean {
    // Check intervening rooms at half-bay spacing. A cut across a floor
    // prevents a second outlet appearing on the far side of that cut.
    const n = Math.ceil(length / (BAY / 2))
    for (let i = 1; i < n; i++) {
      const t = i / n
      const p = set(
        this.sample,
        start.x + (end.x - start.x) * t,
        start.y + (end.y - start.y) * t,
        start.z + (end.z - start.z) * t,
      )
      if (!this.present(block, block.project(p, p))) return false
    }
    return true
  }

  // Select a single viable outlet or a single facing room. The travel
  // time includes both warming the contents and crossing the air gap.
  route(source: Seat, rooted: boolean, reach: number): boolean {
    const { at: p, block } = source
    const list = this.cells.get(key(Math.floor(p.x / CELL), Math.floor(p.z / CELL)))
    if (!list) return false
    const { exit, entry } = this
    const { wind, rain } = this.world.frame.sky
    let best = Infinity
    for (const other of list) {
      if (other === block || other.lit || !other.combustible || other.spec.objective) continue
      let part = other.project(p, entry)
      let outlet = -1
      if (block && rooted) {
        // Alternate closest points on the two rectangles, including
        // skew waterfront sites. The near edge can be several bays away.
        block.project(entry, exit)
        other.project(exit, entry)
        outlet = block.project(entry, exit)
        part = other.project(exit, entry)
      } else copy(p, exit)
      const gap = distance(exit, entry)
      if (gap > reach || other.spent[part]) continue
      const through = distance(p, exit)
      const vent = through > BAY * 1.2 && outlet !== source.part
      const draft = ((entry.x - exit.x) * wind.x + (entry.z - exit.z) * wind.z) / Math.max(1, gap)
      const outside = (1.75 + gap / clamp(8 + draft * 0.5, 5, 12)) * (1 + 0.25 * rain)
      const inside = vent ? 0.9 + through / 6 : through / 8
      if (inside + outside >= best || !this.present(other, part)) continue
      if (
        vent &&
        block &&
        (block.spent[outlet] ||
          !this.present(block, outlet) ||
          !this.connected(block, p, exit, through))
      )
        continue
      if (!this.clear(exit, entry, rooted && block ? block.spec.id : -1, other.spec.id)) continue
      best = inside + outside
      this.internal = vent
      this.delay = vent ? inside : best
      if (vent && block) this.landing.place(block, outlet, exit)
      else this.landing.place(other, part, entry)
    }
    return best < Infinity
  }
}
