import { rotate, scale, set, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { BAY, GRAVITY, RayHit, STEP, STOREY } from '../core/world'
import type { Effects, RaySource, Terrain, World } from '../core/world'
import type { Compound } from './compound'
import { parkingDeck } from './elevation'
import { DECK } from './support'
import type { Bay } from './support'

const CLEAR = STOREY - DECK
const HALF = BAY / 2
const AIR = 0.0012 // t/m³
const BULK = 141 // adiabatic bulk modulus at ambient pressure, kPa
const CD = 0.65
const X = [-1, 1, 0, 0]
const Z = [0, 0, -1, 1]
const right = v3(1, 0, 0)
const forward = v3(0, 0, 1)

// A packet carries m³, signed m/s relative to the lip, kg of suspended
// powder and the volume-weighted pressure difference (magnitude in kPa).
// The outlet is an identity, not a borrowed world coordinate.
export interface JetSink {
  discharge(
    outlet: object,
    at: V3,
    direction: V3,
    volume: number,
    speed: number,
    kg: number,
    pressure?: number,
  ): void
}

class Port {
  readonly at = v3()
  readonly direction = v3()
  area = 0
  volume = 0
  momentum = 0
  powder = 0
  pressureVolume = 0

  clear(): void {
    this.volume = this.momentum = this.powder = this.pressureVolume = 0
  }
}

// The Bay is permanent across ownership changes. A cracked but still rigid
// room only stores fracture products; it doesn't enter the moving list.
class Room {
  readonly ports: Port[] = []
  readonly gaps = [CLEAR, CLEAR, CLEAR, CLEAR]
  ceiling?: Compound
  floor: Compound | undefined
  stroke = 0
  work = 0
  powder = 0
  volume = 0
  displaced = 0
  pass = 0
  gap = 0
  slopeX = 0
  slopeZ = 0

  constructor(readonly bay: Bay) {}
}

function enclosed(body: Compound): boolean {
  const style = body.grid.spec.style
  return style !== 'bridge' && style !== 'gantry' && style !== 'plant' && !parkingDeck(body.grid.spec)
}

export class Bellows {
  private readonly rooms = new WeakMap<Bay, Room>()
  private readonly moving: Room[] = []
  private readonly course: Room[] = []
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly hit = new RayHit()
  private readonly center = v3()
  private readonly x = v3()
  private readonly z = v3()
  private readonly reaction = v3()
  private pass = 0

  private room(c: Bay): Room {
    let room = this.rooms.get(c)
    if (!room) this.rooms.set(c, (room = new Room(c)))
    return room
  }

  // Reserve a small share of already dissipated plastic work (kJ), never
  // another impulse against the falling mass. Most remains in the fracture.
  fracture(body: Compound, c: Bay, lost: number): void {
    if (!c.slab || (c.below && !c.below.slab) || lost <= 0 || !enclosed(body)) return
    const room = this.room(c)
    room.work += 0.08 * lost
    room.powder += 0.012 * lost
  }

  // The shoe's irreversible stroke pays for powder and flow. It is NOT a
  // second volume source in addition to the motion of the ceiling.
  crush(body: Compound, c: Bay, force: number): void {
    const room = this.rooms.get(c)
    const bow = c.bow
    const work = bow && !c.parted ? bow.work : force * (c.shortening - (room?.stroke ?? 0))
    if (bow) bow.work = 0
    if (!room?.ceiling || c.shortening <= room.stroke) return
    this.fracture(body, c, work)
    room.stroke = c.shortening
  }

  // Only a split can introduce relative motion across a storey. Inspect
  // both sides of each transferred plate, even when the floor splits last.
  separate(child: Compound, parent: Compound, terrain: Terrain): void {
    if (!enclosed(child)) return
    for (const c of child.members) {
      if (!c.slab) continue
      const lower = c.below
      if (!lower || (lower.slab && lower.owner !== child.id)) {
        // A second cut can transfer a live chamber, but never recreate
        // one that already slipped clear of its original bearing.
        if (lower ? lower.owner === parent.id : parent.fixed) {
          const r = this.room(c)
          r.ceiling = child
          r.floor = lower ? parent : undefined
          if (!lower) {
            const p = child.world(set(this.center, c.x, c.y - DECK, c.z), this.center)
            r.gaps.fill(Math.max(0, Math.min(CLEAR, p.y - terrain.height(p.x, p.z))))
          }
          this.moving.push(r)
        } else {
          const r = this.rooms.get(c)
          if (r?.ceiling) r.ceiling = child
        }
      }
      const upper = c.above
      if (upper?.slab && upper.owner !== child.id) {
        if (upper.owner === parent.id) {
          const r = this.room(upper)
          r.ceiling = parent
          r.floor = child
          this.moving.push(r)
        } else {
          const r = this.rooms.get(upper)
          if (r?.ceiling) r.floor = child
        }
      }
    }
  }

  // Integrate four tributary patches in the original bearing's frame. A
  // sliding edge loses overlap, not height: differentiating total volume
  // instead would pump air on pure shear. Clip each gap separately so the
  // lifting half of a tipped slab cannot cancel the crushing half.
  private measure(r: Room, world: World): boolean {
    const { bay: c, floor } = r
    const body = r.ceiling!
    if (!c.slab || (c.below && !c.below.slab)) return false
    const roof = body.courses?.[c.floor] ?? body
    const p = roof.world(set(this.center, c.x, c.y - DECK, c.z), this.center)
    const a = rotate(roof.rotation, right, this.x)
    const b = rotate(roof.rotation, forward, this.z)
    if (floor) {
      const seat = floor.courses?.[c.floor - 1] ?? floor
      seat.local(p, p)
      rotate(seat.inverse, a, a)
      rotate(seat.inverse, b, b)
      p.x -= c.x
      p.z -= c.z
      p.y -= c.y - STOREY
    } else {
      // A ground storey closes on the pavement, not a fictitious plate
      // travelling with the building. An excavated footing opens the gap.
      p.y -= world.terrain.height(p.x, p.z)
      p.x = p.z = 0
    }
    const cosine = a.x * b.z - a.z * b.x
    if (cosine <= 0) return false
    r.gap = p.y
    r.slopeX = a.y
    r.slopeZ = b.y
    let overlap = 0
    let volume = 0
    for (let i = 0; i < 4; i++) {
      const x = i & 1 ? HALF / 2 : -HALF / 2
      const z = i & 2 ? HALF / 2 : -HALF / 2
      const dx = Math.abs(p.x + a.x * x + b.x * z)
      const dz = Math.abs(p.z + a.z * x + b.z * z)
      const area = floor
        ? cosine *
          Math.max(0, Math.min(HALF, 1.5 * HALF - dx)) *
          Math.max(0, Math.min(HALF, 1.5 * HALF - dz))
        : cosine * HALF * HALF
      const gap = Math.max(0, Math.min(CLEAR, p.y + a.y * x + b.y * z))
      const change = r.gaps[i] - gap
      if (Math.abs(change) > 1e-8) r.displaced += change * area
      r.gaps[i] = gap
      overlap += area
      volume += area * gap
    }
    r.volume = volume
    return overlap > 0 && volume > 0
  }

  private clear(structures: RaySource): boolean {
    const { hit } = this
    hit.id = -1
    hit.distance = Infinity
    structures.trace(this.ray, hit)
    return hit.id === -1
  }

  // Trace from inside the skin. A jagged return into a missing bay must
  // also clear the remaining width of the building, not just its own edge.
  private openings(r: Room, structures: RaySource): number {
    const { bay: c, ports } = r
    const body = r.ceiling!
    const { halfX, halfZ } = body.grid
    const pose = body.courses?.[c.floor] ?? body
    let mask = c.broken | c.lostGlass
    for (const n of c.sides) {
      if (!n.slab || n.owner !== body.id || (n.below && !n.below.slab))
        mask |= n.ix < c.ix ? 1 : n.ix > c.ix ? 2 : n.iz < c.iz ? 4 : 8
    }
    let total = 0
    for (let side = 0; side < 4; side++) {
      const bit = 1 << side
      if (!(mask & bit)) continue
      const x = X[side],
        z = Z[side]
      const gap = Math.min(CLEAR, r.gap + HALF * (r.slopeX * x + r.slopeZ * z))
      const frame = c.walls & bit
      const bottom = Math.max(CLEAR - gap, frame ? (c.skin?.lower ?? 0.8) : 0)
      const top = frame ? (c.skin?.upper ?? STOREY - 0.72) : CLEAR
      if (top <= bottom) continue
      const { ray } = this
      const y = c.y - STOREY + (bottom + top) / 2
      pose.world(set(ray.origin, c.x + x, y, c.z + z), ray.origin)
      rotate(pose.rotation, set(ray.direction, x, 0, z), ray.direction)
      const run = (side < 2 ? halfX - x * c.x : halfZ - z * c.z) - 1 + 0.58
      ray.range = run
      let area = frame ? Math.min(5.6, (top - bottom) * 3.7) : BAY * (top - bottom)
      if (!this.clear(structures)) {
        // A surviving post can stop the middle without sealing a room.
        // Sweep to either shoulder of the obstructed section. Count only
        // clear thirds and keep the jet on one verified escape chord.
        const arm = (frame ? 3.7 : BAY) / 3
        const slope = arm / Math.max(HALF - 1, this.hit.distance)
        const cos = 1 / Math.sqrt(1 + slope * slope)
        const sin = slope * cos
        ray.range = run / cos
        const d = ray.direction
        rotate(pose.rotation, set(d, x * cos - z * sin, 0, z * cos + x * sin), d)
        const left = this.clear(structures)
        if (left) set(this.x, d.x, d.y, d.z)
        rotate(pose.rotation, set(d, x * cos + z * sin, 0, z * cos - x * sin), d)
        const right = this.clear(structures)
        if (!left && !right) continue
        if (left) set(d, this.x.x, this.x.y, this.x.z)
        area *= (left && right ? 2 : 1) * (cos / 3)
      }
      const port = (ports[side] ??= new Port())
      const travel = ((HALF + 0.12 - 1) * ray.range) / run
      const { origin: o, direction: d } = ray
      set(port.at, o.x + d.x * travel, o.y + d.y * travel, o.z + d.z * travel)
      set(port.direction, d.x, d.y, d.z)
      port.area = area
      total += port.area
    }
    return total
  }

  // A free shear layer can draw fines out of the next open storey.
  // Use the air already entrained by the travelling head, not another
  // volume source. Both the window and the run around the slab must clear.
  private aspirate(
    r: Room,
    c: Bay | undefined,
    side: number,
    source: Port,
    draw: number,
    structures: RaySource,
  ): number {
    const bit = 1 << side
    if (!c?.slab || !((c.broken | c.lostGlass) & bit)) return 0
    const donor = this.rooms.get(c)
    if (!donor?.powder) return 0
    const body = c.owner === r.ceiling!.id ? r.ceiling : r.floor
    if (!body || c.owner !== body.id) return 0
    const pose = body.courses?.[c.floor] ?? body
    const frame = c.walls & bit
    const bottom = frame ? (c.skin?.lower ?? 0.8) : 0
    const top = frame ? (c.skin?.upper ?? STOREY - 0.72) : CLEAR
    if (top <= bottom) return 0
    const x = X[side],
      z = Z[side]
    const y = c.y - STOREY + (bottom + top) / 2
    const { ray } = this
    const { origin: o, direction: d } = ray
    pose.world(set(o, c.x + x, y, c.z + z), o)
    rotate(pose.rotation, set(d, x, 0, z), d)
    ray.range = HALF - 1 + 0.12
    if (!this.clear(structures)) return 0
    set(o, o.x + d.x * ray.range, o.y + d.y * ray.range, o.z + d.z * ray.range)
    set(d, source.at.x - o.x, source.at.y - o.y, source.at.z - o.z)
    const distance = Math.sqrt(d.x * d.x + d.y * d.y + d.z * d.z)
    if (!distance || distance > STOREY + HALF / 2) return 0
    scale(d, 1 / distance, d)
    ray.range = distance
    if (!this.clear(structures)) return 0
    const area = frame ? Math.min(5.6, (top - bottom) * 3.7) : BAY * (top - bottom)
    const concentration = Math.min(0.085, donor.powder / (donor.volume || BAY * BAY * CLEAR))
    const kg = Math.min(donor.powder, concentration * draw * area)
    donor.powder -= kg
    return kg
  }

  // Walk a straight run of adjacent open faces. Keep the source on a real
  // aperture, not at a centroid which may land behind a standing mullion.
  private lip(
    r: Room,
    side: number,
    effects: Effects & Partial<JetSink>,
    structures: RaySource,
  ): void {
    const grid = r.ceiling!.grid
    const stride = side < 2 ? grid.spec.baysX : 1
    const end = side < 2 ? grid.spec.baysZ : grid.spec.baysX
    let index = side < 2 ? r.bay.iz : r.bay.ix
    while (index > 0) {
      const prev = grid.cells[r.bay.index - stride]
      const next = this.rooms.get(prev)
      if (next?.pass !== this.pass || !next.ports[side]?.area || !r.bay.sides.includes(prev)) break
      r = next
      index--
    }
    const head = r.ports[side]
    const first = r
    const start = index
    let area = 0
    let moment = 0
    while (true) {
      const p = r.ports[side]
      area += p.area
      moment += p.area * (index - start)
      p.area = 0
      if (p !== head) {
        head.volume += p.volume
        head.momentum += p.momentum
        head.powder += p.powder
        head.pressureVolume += p.pressureVolume
        p.clear()
      }
      if (++index >= end) break
      const bay = grid.cells[r.bay.index + stride]
      const next = this.rooms.get(bay)
      if (next?.pass !== this.pass || !next.ports[side]?.area || !r.bay.sides.includes(bay)) break
      r = next
    }
    // One sheet per throat depth, accumulating even millimetric squeezes.
    if (head.volume < Math.min(2, area * 0.12)) return
    const offset = Math.round(moment / area)
    const source = offset ? this.rooms.get(grid.cells[first.bay.index + stride * offset])! : first
    const port = source.ports[side]
    let speed = head.momentum / head.volume
    if (speed >= 7 && (source.bay.faces & (1 << side))) {
      // Top-hat jet entrainment velocity ~0.07u. Share a packet's
      // duration across the whole lip, then mix by momentum, not speed.
      const draw = (0.07 * head.volume) / (CD * area)
      const kg =
        this.aspirate(source, source.bay.above, side, port, draw, structures) +
        this.aspirate(source, source.bay.below, side, port, draw, structures)
      const mass = 1000 * AIR * head.volume + head.powder
      speed *= mass / (mass + kg)
      head.powder += kg
    }
    effects.discharge?.(
      head,
      port.at,
      port.direction,
      head.volume,
      speed,
      head.powder,
      head.pressureVolume / head.volume,
    )
    head.clear()
  }

  private discharge(world: World, structures: RaySource): void {
    const { course } = this
    let volume = 0,
      displaced = 0,
      work = 0,
      powder = 0
    for (const r of course) {
      volume += r.volume
      displaced += r.displaced
      work += r.work
      powder += r.powder
    }
    if (Math.abs(displaced) < 1e-8 || !work) {
      for (const r of course) r.displaced = 0
      return
    }
    let area = 0
    for (const r of course) area += this.openings(r, structures)
    if (!area) return
    const demand = Math.abs(displaced)
    const concentration = Math.min(0.085, powder / demand) // kg/m³
    const density = AIR + concentration / 1000
    // Solve the orifice law against the pressure LEFT after discharge:
    // D = Cd A dt u + (rho V / 2K) u². The pre-relief head would turn
    // even a slowly settling, wide-open storey into a high-speed jet.
    const throat = CD * area * STEP
    const compliance = (density * volume) / (2 * BULK)
    const root = Math.sqrt(throat * throat + 4 * compliance * demand)
    let speed = Math.min(48, (2 * demand) / (throat + root))
    const energy = 0.5 * density * throat * speed ** 3
    if (energy >= work) {
      speed = Math.cbrt((2 * work) / (density * throat))
      work = 0
    } else work -= energy
    const flow = throat * speed
    const sign = Math.sign(displaced)
    displaced -= sign * flow
    const pressure = (BULK * Math.abs(displaced)) / volume
    powder -= flow * concentration
    for (const r of course) {
      const fraction = r.volume / volume
      r.displaced = displaced * fraction
      r.powder = Math.max(0, powder) * fraction
      r.work = Math.max(0, work) * fraction
      const body = r.ceiling!
      for (let i = 0; i < r.ports.length; i++) {
        const p = r.ports[i]
        if (!p?.area) continue
        const share = (flow * p.area) / area
        // A supported, sticking plate can return a small reaction through
        // static friction. Do not reset its sleep counter for that force.
        const impulse = density * share * speed
        if (
          !body.fixed &&
          !body.asleep &&
          (!body.still || impulse > 0.42 * body.mass * GRAVITY * STEP)
        )
          body.impulse(p.at, scale(p.direction, -sign * impulse, this.reaction))
        // Reversal clears the throat. Inhaled grit goes into the room,
        // never back into an outgoing head or the fracture inventory.
        if (p.momentum * sign < 0) p.clear()
        p.volume += share
        p.momentum += sign * share * speed
        p.powder += share * concentration
        p.pressureVolume += share * pressure
      }
    }
    for (const r of course) {
      for (let side = 0; side < r.ports.length; side++) {
        if (r.ports[side]?.area) this.lip(r, side, world.effects, structures)
      }
    }
  }

  step(world: World, structures: RaySource): void {
    const { moving, course } = this
    if (!moving.length) return
    const pass = ++this.pass
    let count = 0
    for (const r of moving) {
      const resting =
        r.volume &&
        !r.displaced &&
        r.bay.slab &&
        (!r.bay.below || r.bay.below.slab) &&
        (r.ceiling!.fixed || r.ceiling!.asleep) &&
        (!r.floor || r.floor.fixed || r.floor.asleep)
      if (!resting && !this.measure(r, world)) {
        this.rooms.delete(r.bay)
        continue
      }
      moving[count++] = r
    }
    moving.length = count
    for (const start of moving) {
      if (start.pass === pass || !start.displaced) continue
      course.length = 0
      course.push(start)
      start.pass = pass
      for (let i = 0; i < course.length; i++) {
        for (const bay of course[i].bay.sides) {
          const r = this.rooms.get(bay)
          if (!r || r.pass === pass || r.ceiling !== start.ceiling || r.floor !== start.floor)
            continue
          course.push(r)
          r.pass = pass
        }
      }
      this.discharge(world, structures)
    }
    course.length = 0
  }
}
