import type { Road } from '../city/streets'
import { craneRoad as crane } from '../city/works'
import { angleDelta, clamp, copy, dot, length, madd, scale, set, v3 } from '../core/math'
import { GRAVITY, PLAYER_ID, RayHit, STEP, TERRAIN_ID, waterLevel, wetSample } from '../core/world'
import type { World } from '../core/world'
import { CraterField } from '../sim/crater'
import type { Relay, ResponseContext, Unit } from './squad'

// Split the surveyed centrelines at *all* junctions, including crossings in
// the interior of two long roads. Extra stops let a closure affect just one
// block, and give the driver a way back to the last open intersection.
class Stop {
  readonly links: Stop[] = []
  crane = false
  closedUntil = 0
  cost = Infinity
  via: Stop | null = null
  queued = false

  constructor(
    readonly x: number,
    readonly z: number,
    readonly width: number,
  ) {}
}

function network(roads: readonly Road[]): Stop[] {
  const nodes: Stop[] = []
  const joints: Stop[] = []
  for (const r of roads) {
    const dx = r.b.x - r.a.x,
      dz = r.b.z - r.a.z
    const span = Math.hypot(dx, dz)
    const cuts = [0, 1]
    for (const s of roads) {
      const sx = s.b.x - s.a.x,
        sz = s.b.z - s.a.z
      const det = dx * sz - dz * sx
      if (Math.abs(det) < 1e-5) continue
      const x = s.a.x - r.a.x,
        z = s.a.z - r.a.z
      const t = (x * sz - z * sx) / det,
        u = (x * dz - z * dx) / det
      if (t > 0 && t < 1 && u >= -0.0001 && u <= 1.0001) cuts.push(t)
    }
    cuts.sort((a, b) => a - b)
    let previous: Stop | undefined
    let last = 0
    for (const end of cuts) {
      if (previous && (end - last) * span < 0.1) continue
      const steps = Math.max(1, Math.ceil(((end - last) * span) / 9))
      for (let j = 1; j <= steps; j++) {
        const t = last + ((end - last) * j) / steps
        const x = r.a.x + t * dx,
          z = r.a.z + t * dz
        let stop =
          j === steps ? joints.find((n) => (n.x - x) ** 2 + (n.z - z) ** 2 < 0.01) : undefined
        if (!stop) {
          stop = new Stop(x, z, r.width)
          nodes.push(stop)
          if (j === steps) joints.push(stop)
        }
        if (previous && previous !== stop) {
          previous.links.push(stop)
          stop.links.push(previous)
        }
        previous = stop
      }
      last = end
    }
  }
  return nodes
}

export class Driver {
  readonly path: Stop[] = [] // back to front, so the next turn is a pop
  replan = 0
  blocked = 0
  grounded = true
  aimHeight = 0
  sightAt = 0
  fireAt = 0
  exit = 0 // signed Z towards the clear end of an occupied slip
  flank = false

  // The west reserve can change position between shots. Leave a full
  // service stop from road speed and the entire aiming tell before reload.
  movingUp(tick: number): boolean {
    return this.flank && this.fireAt - tick > cannon.hold + Math.ceil(tank.speed / (9 * STEP))
  }

  constructor(
    readonly unit: Unit,
    public anchor: Stop,
  ) {}
}

// Maximum deliberate ford above the running surface, not a failure depth.
const police = { height: 0.85, half: 2.4, track: 0.84, axle: 1.55, width: 1, speed: 21, ford: 0.3 }
const tank = { height: 1.4, half: 4.2, track: 1.6, axle: 3.1, width: 1.9, speed: 13, ford: 1.2 }
export const cannon = {
  pivot: v3(0, 0.95, -0.65),
  barrel: 5.8,
  speed: 168,
  range: 246,
  hold: 60,
  reload: 480,
}

function laneWidth(stop: Stop): number {
  return stop.width >= 19 ? 3.3 : 2
}

// One traffic lane, one wheel gauge. The cut's two ends also tell an
// exposed driver which way leads OUT without crossing the incoming bore.
class Ford {
  private tick = -1
  peak = 0
  north = Infinity
  south = -Infinity

  constructor(
    readonly x: number,
    readonly body: typeof police,
  ) {}

  private sound(world: World, x: number, z: number): void {
    const head = waterLevel(world, x, z)
    if (head === -Infinity) return
    // No bridge here. An overhead slab must not make a wet road dry.
    const depth = head - world.terrain.height(x, z)
    if (depth > this.peak) this.peak = depth
    if (depth <= this.body.ford) return
    this.north = Math.min(this.north, z)
    this.south = Math.max(this.south, z)
  }

  survey(world: World, fresh = false): this {
    // Drivers share one surface during the army pass. The chart reads
    // after deformation and the water solve, possibly in that same tick.
    if (!fresh && this.tick === world.tick) return this
    this.tick = world.tick
    this.peak = 0
    this.north = Infinity
    this.south = -Infinity
    const { north, south } = crane
    // Both meshes are piecewise planar. At fixed X extrema lie on rows
    // or SW–NE diagonals (x+z constant). The 3 m hydraulic edges are a
    // subset of the 1.5 m terrain edges; uniform road hops miss the peaks.
    const step = 1.5
    for (let side = -1; side <= 1; side++) {
      const x = this.x + side * this.body.track
      this.sound(world, x, north)
      this.sound(world, x, south)
      for (let z = (Math.floor(north / step) + 1) * step; z < south; z += step)
        this.sound(world, x, z)
      for (let z = (Math.floor((north + x) / step) + 1) * step - x; z < south; z += step)
        this.sound(world, x, z)
    }
    return this
  }
}

// Mark the actual connected block between the cross-hauls. No new edges.
function craneBlock(stops: Stop[]): Ford[] | undefined {
  const north = stops.find((n) => n.x === crane.x && Math.abs(n.z - crane.north) < 0.01)
  if (!north) return
  const block = [north]
  for (;;) {
    const here = block[block.length - 1]
    if (Math.abs(here.z - crane.south) < 0.01) break
    const next = here.links.find((n) => n.x === here.x && n.z > here.z && n.z < crane.south + 0.01)
    if (!next) return
    block.push(next)
  }
  for (const n of block) n.crane = true
  const east = north.x + laneWidth(north),
    west = north.x - laneWidth(north)
  return [
    new Ford(east, police),
    new Ford(west, police),
    new Ford(east, tank),
    new Ford(west, tank),
  ]
}

export class Approach {
  private readonly world: World
  private readonly stops: Stop[]
  private readonly crane: Ford[] | undefined
  private readonly queue: Stop[] = []
  private readonly cuts = new WeakMap<Driver, Stop[]>()
  private readonly contacts = [v3(), v3(), v3(), v3(), v3()]
  private readonly flow = wetSample()
  private fordGap = Infinity
  private readonly at = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private pitch = 0
  private roll = 0

  constructor(
    private readonly ctx: ResponseContext,
    roads: readonly Road[],
  ) {
    this.world = ctx.world
    this.stops = network(roads)
    const { district, scene } = this.world.options
    if (district === 'sable' && scene !== 'view') this.crane = craneBlock(this.stops)
  }

  // The water plane runs under the island. Never interpolate a deck from
  // the road endpoints: an unrooted bay drops out of bearing immediately.
  private bed(x: number, z: number, ceiling: number): number {
    const y = this.world.terrain.height(x, z)
    if (ceiling < y || (y >= 0 && ceiling <= 0.8)) return y
    return Math.max(y, this.world.structures.bearingHeight(x, z, ceiling))
  }

  private grade(
    x: number,
    z: number,
    sin: number,
    cos: number,
    body: typeof police,
    ceiling: number,
  ): number {
    const { axle, track } = body
    const a = sin * axle,
      b = cos * axle,
      c = cos * track,
      d = sin * track
    const points = this.contacts
    set(points[0], x + a - c, 0, z - b - d)
    set(points[1], x + a + c, 0, z - b + d)
    set(points[2], x - a - c, 0, z + b - d)
    set(points[3], x - a + c, 0, z + b + d)
    set(points[4], x, 0, z)
    for (const point of points) point.y = this.bed(point.x, point.z, ceiling)
    const fl = points[0].y,
      fr = points[1].y,
      rl = points[2].y,
      rr = points[3].y,
      mid = points[4].y
    const mean = (fl + fr + rl + rr) / 4
    const rise = (fl + fr - rl - rr) / 2,
      bank = (fr + rr - fl - rl) / 2
    if (
      Math.abs(rise) > axle * 0.52 ||
      Math.abs(bank) > track * 0.54 ||
      Math.abs(fl - fr - rl + rr) > 0.64 ||
      Math.abs(mid - mean) > 0.42
    )
      return -Infinity
    this.pitch = Math.atan(rise / (2 * axle))
    this.roll = Math.atan(bank / (2 * track))
    return Math.max(mid, mean)
  }

  // All five bearings matter for entry. Only a real vehicle exchanges
  // momentum: the four corners each expose a quarter of the wetted hull.
  private immersion(body: typeof police, sin: number, cos: number, u?: Unit): number {
    const { world, contacts, flow } = this
    const sea = world.hydraulics
    let deepest = 0
    for (let i = 0; i < contacts.length; i++) {
      const point = contacts[i]
      if (sea && point.y >= sea.high) continue
      const depth = waterLevel(world, point.x, point.z) - point.y
      if (depth <= 0) continue
      deepest = Math.max(deepest, depth)
      if (!u || i === 4) continue

      const v = u.velocity
      const moving = sea?.sample(point.x, point.z, flow) && (flow.vx !== 0 || flow.vz !== 0)
      const dx = (moving ? flow.vx : 0) - v.x,
        dz = (moving ? flow.vz : 0) - v.z
      const head = Math.abs(dx * sin - dz * cos),
        side = Math.abs(dx * cos + dz * sin)
      if (!head && !side) continue
      // Quadratic drag, Cd=1. Limit to equalization with the water
      // actually touching this quarter, even under a large external kick.
      const draft = Math.min(depth, 2 * body.height)
      const wetMass = 1.025 * draft * body.width * body.half
      const swept = 0.25 * 1.025 * draft * (head * body.width + side * body.half) * STEP
      const mass = Math.min(swept, (wetMass * u.mass) / (wetMass + u.mass))
      const jx = mass * dx,
        jz = mass * dz
      let share = 1
      if (sea && moving) {
        const work = jx * v.x + jz * v.z + (jx * jx + jz * jz) / (2 * u.mass)
        share = sea.exchange(point.x, point.z, jx, jz, work)
      }
      v.x += (share * jx) / u.mass
      v.z += (share * jz) / u.mass
    }
    return deepest
  }

  private depth(x: number, z: number, ceiling: number, bed?: number): number {
    const water = waterLevel(this.world, x, z)
    return water === -Infinity ? 0 : Math.max(0, water - (bed ?? this.bed(x, z, ceiling)))
  }

  private lane(body: typeof police, northbound: boolean): Ford {
    return this.crane![(body === tank ? 2 : 0) + (northbound ? 0 : 1)].survey(this.world)
  }

  // Refuse a cut at the last junction, not at the bottom of a dead-end
  // ramp. A cut entirely behind the vehicle cannot deny its way off.
  private flooded(from: Stop, to: Stop, body: typeof police, span: number): boolean {
    if (from.crane && to.crane) {
      const north = to.z < from.z
      const lane = this.lane(body, north)
      return north ? lane.north <= from.z : lane.south >= from.z
    }
    const sin = (to.x - from.x) / span,
      cos = (from.z - to.z) / span
    const steps = Math.ceil(span / 1.5)
    const lane = laneWidth(to)
    for (let j = 0; j <= steps; j++) {
      const reach = (span * j) / steps
      const x = from.x + sin * reach + cos * lane,
        z = from.z - cos * reach + sin * lane
      for (let i = -1; i <= 1; i++) {
        const offset = i * body.track
        if (this.depth(x + cos * offset, z + sin * offset, Infinity) > body.ford) return true
      }
    }
    return false
  }

  craneRoad(out: { depth: number; tanks: number; police: number }): void {
    out.depth = out.tanks = out.police = 0
    const block = this.crane
    if (!block) return
    // Water alone. Bit 1 travels north on the east half; bit 2 south.
    for (let i = 0; i < block.length; i++) {
      const lane = block[i].survey(this.world, true)
      out.depth = Math.max(out.depth, lane.peak)
      if (lane.peak <= lane.body.ford) continue
      const bit = 1 << (i & 1)
      if (lane.body === tank) out.tanks |= bit
      else out.police |= bit
    }
  }

  // Reconsider a diversion as soon as a cut opens, even if the old
  // search found no way through. Never lock a wet stop for other units.
  private crossingChanged(d: Driver, body: typeof police): boolean {
    const cuts = this.cuts.get(d)
    const active = this.world.hydraulics?.active
    if (!active && !this.crane) return !!cuts?.length
    let from = d.anchor
    const v = d.unit.velocity
    let look = body.axle + 3 + (v.x * v.x + v.z * v.z) / 15
    // See the cut before committing to the ramp. A through driver can
    // still turn east at the junction and use the parallel freight road.
    for (let i = d.path.length - 1; i >= 0 && (look > 0 || this.crane); i--) {
      const to = d.path[i]
      if ((look > 0 && active) || (from.crane && to.crane)) {
        const span = Math.hypot(to.x - from.x, to.z - from.z)
        if (this.flooded(from, to, body, span)) return true
        look -= span
      }
      from = to
    }
    if (cuts) {
      for (let i = 0; i < cuts.length; i += 2) {
        const a = cuts[i],
          b = cuts[i + 1]
        if (!active && !(a.crane && b.crane)) return true
        if (!this.flooded(a, b, body, Math.hypot(b.x - a.x, b.z - a.z))) return true
      }
    }
    return false
  }

  // Planning probes and the actual gunner both need a first hit on the
  // posed body. A low roof can hide the hips but leave the chest exposed.
  targetHeight(x: number, y: number, z: number, ignore: number, heavy: boolean): number {
    const { ray, hit, world } = this,
      goal = world.player.position
    set(ray.origin, x, y, z)
    ray.ignore = ignore
    for (let i = 0; i < (heavy ? 2 : 1); i++) {
      const height = i ? 43 : 29
      set(ray.direction, goal.x - x, goal.y + height - y, goal.z - z)
      ray.range = length(ray.direction)
      scale(ray.direction, 1 / ray.range, ray.direction)
      if (world.raycast(ray, hit) && hit.id === PLAYER_ID) return height
    }
    return 0
  }

  // Search outwards in road hops, using the final route length to break
  // ties. Test the actual side of the road, not a line from the median.
  private firingStop(d: Driver): Stop | undefined {
    const goal = this.world.player.position
    let best: Stop | undefined,
      probes = 0
    for (const n of this.queue) {
      const prev = n.via
      if (!prev || (best && n.cost >= best.cost)) continue
      const dx = n.x - prev.x,
        dz = n.z - prev.z
      const span = Math.hypot(dx, dz),
        sin = dx / span,
        cos = -dz / span
      const lane = laneWidth(n),
        x = n.x + cos * lane,
        z = n.z + sin * lane
      const r2 = (goal.x - x) ** 2 + (goal.z - z) ** 2
      if (r2 < 23 ** 2 || r2 > cannon.range ** 2) continue
      // Bound support queries and long traces in a dense collapse. If
      // screened, keep closing and survey again from the next block.
      if (++probes > 16) break
      const bed = this.grade(x, z, sin, cos, tank, Infinity)
      if (!Number.isFinite(bed) || this.immersion(tank, sin, cos) > tank.ford) continue
      if (this.targetHeight(x, bed + tank.height + cannon.pivot.y, z, d.unit.id, true)) best = n
    }
    return best
  }

  // Label-correcting shortest paths on the tiny road graph. Choose the
  // closest *reachable* firing approach, even on a newly isolated shore.
  private route(d: Driver): void {
    const { tick, player, hydraulics } = this.world
    const body = d.unit.kind === 'tank' ? tank : police
    let cuts = this.cuts.get(d)
    if (cuts) cuts.length = 0
    const p = d.unit.position,
      goal = player.position
    let start = d.anchor,
      nearest = Infinity
    for (const n of this.stops) {
      n.cost = Infinity
      const q = (p.x - n.x) ** 2 + (p.z - n.z) ** 2
      if (q < nearest && n.closedUntil <= tick) {
        nearest = q
        start = n
      }
    }
    d.path.length = 0
    d.replan = tick + 66 + (d.unit.id % 23)
    // An impulse can land a car well off the road. Don't drive through the
    // nearest city block just to recover its assigned lane.
    if (nearest > (start.width * 0.5 + 4) ** 2) return
    d.anchor = start
    const q = this.queue
    q.length = 0
    start.cost = 0
    start.via = null
    q.push(start)
    let best = start,
      score = Infinity
    for (let i = 0; i < q.length; i++) {
      const here = q[i]
      here.queued = false
      const rank = Math.hypot(goal.x - here.x, goal.z - here.z) + 0.13 * here.cost
      if (rank < score) {
        score = rank
        best = here
      }
      for (const n of here.links) {
        if (n.closedUntil > tick) continue
        const span = Math.hypot(n.x - here.x, n.z - here.z)
        const cost = here.cost + span
        if (cost >= n.cost) continue
        if ((hydraulics?.active || (here.crane && n.crane)) && this.flooded(here, n, body, span)) {
          if (!cuts) {
            cuts = []
            this.cuts.set(d, cuts)
          }
          cuts.push(here, n)
          continue
        }
        n.cost = cost
        n.via = here
        if (!n.queued) {
          n.queued = true
          q.push(n)
        }
      }
    }
    if (d.unit.kind === 'tank' && !d.movingUp(tick)) best = this.firingStop(d) ?? best
    for (let n = best; n.via; n = n.via) d.path.push(n)
  }

  // A water surface can intercept a sight line but cannot take a bumper
  // impact. Continue the mechanical sweep to the first submerged solid.
  private obstacle(): boolean {
    const { world, ray, hit } = this
    if (!world.raycast(ray, hit)) return false
    if (hit.kind !== 'water') return true
    const { x, y, z } = ray.origin
    const range = ray.range
    let travel = 0,
      found = false
    do {
      travel += hit.distance + 0.001
      ray.range = range - travel
      if (ray.range <= 0) break
      madd(hit.point, ray.direction, 0.001, ray.origin)
      // Nudge a coplanar sweep off a flat water triangle.
      if (hit.distance === 0) ray.origin.y += 0.00001
      if (!world.raycast(ray, hit)) break
      found = hit.kind !== 'water'
    } while (!found)
    set(ray.origin, x, y, z)
    ray.range = range
    if (found) hit.distance += travel
    return found
  }

  // A bumper ray tangent to a descending truck lane hits the far ramp
  // even when the lane is empty. Follow the bearing in short chords, but
  // never lift a ray faster than the suspension's climbable grade.
  private rampGap(sin: number, cos: number, run: number, height: number): number {
    const { ray, hit } = this
    const p = ray.origin
    let travel = 0
    while (travel < run) {
      const step = Math.min(4, run - travel)
      const x = p.x + step * sin,
        z = p.z - step * cos
      const base = p.y - height
      const climb = step * 0.26
      const rise = clamp(this.bed(x, z, base + 0.8 + climb) - base, -climb, climb)
      ray.range = Math.hypot(step, rise)
      const horizontal = step / ray.range
      set(ray.direction, sin * horizontal, rise / ray.range, -cos * horizontal)
      if (this.obstacle()) return travel + hit.distance * horizontal
      set(p, x, p.y + rise, z)
      travel += step
    }
    return Infinity
  }

  // A pumped floor is a valid turnout below chart datum; a new crater
  // or stranded slab is not. Check the surveyed grade at every contact.
  private turnout(n: Stop, y: number): boolean {
    const { terrain } = this.world
    if (!n.crane || !(terrain instanceof CraterField)) return Math.abs(y) < 0.5
    if (!Number.isFinite(y)) return false
    for (const p of this.contacts) {
      if (Math.abs(p.y - terrain.surveyHeight(p.x, p.z)) >= 0.5) return false
    }
    return true
  }

  // Keep the turnout clear of civilian bumpers, fallen panels and the
  // other response teams. A blocked depot tries again on a later tick.
  dispatch(site?: Relay): Driver | null {
    const { world, ray } = this,
      { tick, player } = world
    const body = site ? tank : police,
      from = site?.position ?? player.position
    let best: Stop | undefined,
      score = Infinity,
      heading = 0,
      pitch = 0,
      roll = 0,
      open = false
    for (const n of this.stops) {
      if (n.closedUntil > tick || n.links.length !== 2) continue
      const dist = Math.hypot(n.x - from.x, n.z - from.z)
      if (site && dist > 112) continue
      const range = site ? Math.hypot(n.x - player.position.x, n.z - player.position.z) : dist
      if (range < (site ? 32 : 88)) continue
      // Among the station's own turnouts, minimize the distance still
      // to drive before the cannon can bear. Prefer wide roads near base
      // when several already cover the titan.
      const rank =
        (site ? Math.max(0, range - cannon.range) + 0.2 * dist : Math.abs(dist - 122)) -
        0.8 * n.width
      if ((!site || open) && rank >= score) continue
      let occupied = false
      for (const other of this.ctx.units) {
        if (
          (other.kind === 'police' || other.kind === 'tank') &&
          (other.position.x - n.x) ** 2 + (other.position.z - n.z) ** 2 < (site ? 16 : 50) ** 2
        ) {
          occupied = true
          break
        }
      }
      if (occupied) continue
      const a = n.links[0],
        b = n.links[1]
      const dir =
        (a.x - b.x) * (player.position.x - n.x) + (a.z - b.z) * (player.position.z - n.z) > 0
          ? 1
          : -1
      const yaw = Math.atan2((a.x - b.x) * dir, (b.z - a.z) * dir)
      const sin = Math.sin(yaw),
        cos = Math.cos(yaw),
        lane = laneWidth(n)
      const x = n.x + cos * lane,
        z = n.z + sin * lane
      // Don't materialize a fresh patrol partway down a refused lane.
      if (n.crane && this.lane(body, cos > 0).peak > body.ford) continue
      const y = this.grade(x, z, sin, cos, body, Infinity)
      if (!this.turnout(n, y) || this.immersion(body, sin, cos) > body.ford) continue
      const run = body.half * 2 + 5
      const slope = n.crane ? Math.tan(this.pitch) : 0
      const bank = n.crane ? Math.tan(this.roll) : 0
      let free = true
      ray.ignore = -1
      ray.range = run
      set(ray.direction, sin, 0, -cos)
      for (let i = -1; free && i <= 1; i++) {
        set(
          ray.origin,
          x + i * body.width * cos - sin * (body.half + 1),
          y + 0.62 - slope * (body.half + 1) + i * body.width * bank,
          z + i * body.width * sin + cos * (body.half + 1),
        )
        free = n.crane ? this.rampGap(sin, cos, run, 0.62) === Infinity : !this.obstacle()
      }
      if (!free) continue
      // A cantilevered slab can clear the tracks but occupy the turret.
      if (site) {
        const height = body.height + cannon.pivot.y
        set(ray.origin, x - sin * body.half, y + height - slope * body.half, z + cos * body.half)
        if (n.crane ? this.rampGap(sin, cos, run, height) < Infinity : this.obstacle()) continue
      }
      const clear = !!site && !!this.targetHeight(x, y + body.height + cannon.pivot.y, z, -1, true)
      if (!clear && (open || rank >= score)) continue
      open = clear
      best = n
      score = rank
      heading = yaw
      pitch = this.pitch
      roll = this.roll
      set(this.at, x, y + body.height, z)
    }
    if (!best) return null
    const u = this.ctx.deploy(site ? 'tank' : 'police', this.at, heading)
    u.pitch = pitch
    u.roll = roll
    const driver = new Driver(u, best)
    driver.flank = !!this.crane && site?.key === 'west'
    return driver
  }

  private crash(u: Unit): void {
    this.world.damage.enqueue(
      {
        kind: 'kinetic',
        source: TERRAIN_ID,
        from: u.position,
        radius: 0.6,
        amount: u.maxHp * 2,
        playerLimit: 0,
        groundCoupling: 0,
        falloff: 'flat',
      },
      u.cause ?? undefined,
    )
  }

  // Reactions are equal and opposite at a hard bumper contact. Striking
  // a small loose fragment cannot absorb a tank's entire momentum.
  private strike(u: Unit, closing: number): void {
    const h = this.hit
    const impulse = (closing * u.mass) / (1 + u.mass / h.mass)
    const amount = Math.min(150, 0.42 * impulse * closing)
    this.world.damage.enqueue(
      {
        kind: 'kinetic',
        source: u.id,
        from: h.point,
        radius: 1.1,
        direction: this.ray.direction,
        amount,
        impulse,
        playerLimit: 5,
        groundCoupling: 0,
        falloff: 'flat',
      },
      u.cause ?? undefined,
    )
    this.world.damage.enqueue(
      {
        kind: 'kinetic',
        source: h.id,
        from: u.position,
        playerLimit: 0,
        radius: 0.55,
        amount: Math.min(amount, closing * closing * 0.9),
        falloff: 'flat',
        groundCoupling: 0,
      },
      u.cause ?? undefined,
    )
    this.world.effects.burst('sparks', h.point, 0.35, h.normal)
    this.world.effects.sound('crash', h.point, 0.55)
  }

  private clearance(
    u: Unit,
    body: typeof police,
    sin: number,
    cos: number,
    reverse: boolean,
    ramp: boolean,
    waterLimit: number,
  ): number {
    const ray = this.ray,
      h = this.hit,
      p = u.position,
      v = u.velocity
    const sign = reverse ? -1 : 1
    const speed = Math.hypot(v.x, v.z)
    const look = 3 + (speed * speed) / 15
    const back = body.half - 0.45
    ray.ignore = u.id
    const horizontal = Math.cos(u.pitch)
    set(ray.direction, sin * sign * horizontal, sign * Math.sin(u.pitch), -cos * sign * horizontal)
    let gap = look
    for (let i = -1; i <= 1; i++) {
      set(
        ray.origin,
        p.x + sin * sign * back + cos * i * body.width,
        p.y - body.height + 0.62 + back * u.pitch * sign + i * body.width * u.roll,
        p.z - cos * sign * back + sin * i * body.width,
      )
      ray.range = (gap + 0.45) / horizontal
      if (ramp) {
        const reach = this.rampGap(sin * sign, cos * sign, gap + 0.45, 0.62)
        if (reach === Infinity) continue
        gap = reach - 0.45
      } else {
        if (!this.obstacle()) continue
        gap = h.distance * horizontal - 0.45
      }
      if (gap <= speed * STEP) {
        const closing = dot(h.normal, h.velocity) - dot(h.normal, v)
        if (closing > 3) this.strike(u, closing)
        return 0
      }
    }
    // Sample the actual approach up to braking distance, not just the
    // endpoint (a single six-metre bay can disappear between two nodes).
    // Measure each step from the previous contact. A continuous climb
    // isn't a wall just because it gains a metre over braking distance.
    let previous = p.y - body.height + sign * body.axle * Math.tan(u.pitch)
    for (let offset = 1; offset < gap; offset += 2) {
      const reach = (body.axle + offset) * sign
      const x = p.x + sin * reach,
        z = p.z - cos * reach
      const ceiling = previous + 0.8
      const bed = this.bed(x, z, ceiling)
      if (Math.abs(bed - previous) > 0.54) return offset - 1
      if (
        this.fordGap === Infinity &&
        (this.depth(x, z, ceiling, bed) > waterLimit ||
          this.depth(x - cos * body.track, z - sin * body.track, ceiling) > waterLimit ||
          this.depth(x + cos * body.track, z + sin * body.track, ceiling) > waterLimit)
      )
        this.fordGap = offset - 1
      previous = bed
    }
    return gap
  }

  // External impulses are not constrained to the wheel axis. Sweep the
  // flank that's sliding into the obstacle, including both far corners.
  private skid(u: Unit, body: typeof police, sin: number, cos: number, slip: number): number {
    const { ray, hit } = this,
      p = u.position
    const sign = Math.sign(slip)
    ray.ignore = u.id
    set(ray.direction, sign * cos, 0, sign * sin)
    ray.range = Math.abs(slip) * STEP + 0.1
    for (let i = -1; i <= 1; i++) {
      const along = i * (body.half - 0.15),
        across = sign * (body.width - 0.1)
      set(
        ray.origin,
        p.x + along * sin + across * cos,
        p.y - body.height + 0.65 + along * u.pitch + across * u.roll,
        p.z - along * cos + across * sin,
      )
      if (!this.obstacle()) continue
      const closing = dot(hit.normal, hit.velocity) - dot(hit.normal, u.velocity)
      if (closing > 3) this.strike(u, closing)
      return 0
    }
    return slip
  }

  // Back out on the occupied lane rather than crossing the median to
  // follow a graph edge in reverse. Once clear, use normal route search
  // from the junction. Receding water releases the driver immediately.
  private escape(d: Driver, body: typeof police, depth: number, stop: boolean): Ford | undefined {
    const p = d.unit.position
    if (
      Math.abs(p.x - crane.x) > crane.width / 2 ||
      p.z <= crane.north + 4 ||
      p.z >= crane.south - 4 ||
      (stop && !d.exit && depth <= body.ford)
    )
      return
    const lane = this.lane(body, p.x > crane.x)
    if (lane.peak <= body.ford && depth <= body.ford) return
    // A driver in the advancing front can still have a clear rear axle.
    // When surrounded, hold the chosen end instead of chasing wavelets.
    if (lane.peak > body.ford && p.z <= lane.north) d.exit = -1
    else if (lane.peak > body.ford && p.z >= lane.south) d.exit = 1
    else if (!d.exit) {
      const mid = lane.peak > body.ford ? lane.north + lane.south : crane.north + crane.south
      d.exit = 2 * p.z < mid ? -1 : 1
    }
    d.path.length = 0
    d.replan = 0
    return lane
  }

  advance(d: Driver, stop: boolean): void {
    const u = d.unit,
      p = u.position,
      v = u.velocity
    const heavy = u.kind === 'tank',
      body = heavy ? tank : police
    const { tick } = this.world
    // Tank actuator travel: run back hard against the buffer, then let
    // the recuperator return the tube to battery. Use the shot clock, not
    // mode entry (the hull can start moving again before the gun settles).
    if (heavy && (u.flash > 0 || u.flap > 0)) {
      const age = tick - (d.fireAt - cannon.reload)
      const travel = clamp((age - 5) / 32, 0, 1)
      u.flap = age < 5 ? 1 - (1 - age / 5) ** 2 : 1 - travel * travel * (3 - 2 * travel)
    }
    let sin = Math.sin(u.yaw),
      cos = Math.cos(u.yaw)
    const base = p.y - body.height
    const floor = this.grade(p.x, p.z, sin, cos, body, base + 0.8)
    if (floor < base - 0.28 || v.y > 0.9 || !d.grounded) {
      d.grounded = false
      u.throttle = 0
      v.y -= GRAVITY * STEP
      const speed = length(v)
      if (speed > 0) {
        const { ray, hit } = this
        copy(p, ray.origin)
        scale(v, 1 / speed, ray.direction)
        ray.range = speed * STEP
        ray.ignore = u.id
        if (this.obstacle() && hit.kind !== 'terrain') {
          const closing = dot(hit.normal, hit.velocity) - dot(hit.normal, v)
          if (closing > 3) this.strike(u, closing)
          if (closing > 0) madd(v, hit.normal, closing, v)
        }
      }
      madd(p, v, STEP, p)
      u.pitch += (u.spin.x * cos + u.spin.z * sin) * STEP
      u.roll += (u.spin.z * cos - u.spin.x * sin) * STEP
      u.yaw -= u.spin.y * STEP
      const bed = this.bed(p.x, p.z, base + 0.8)
      if (p.y - body.height > bed || v.y > 0) return
      p.y = bed + body.height
      if (v.y < -5 || !Number.isFinite(floor)) {
        this.crash(u)
        return
      }
      d.grounded = true
      v.y = 0
      d.replan = 0
      return
    }
    if (floor > base + 0.6) {
      this.crash(u)
      return
    }
    const depth = this.immersion(body, sin, cos, u)
    const exit = this.crane && this.escape(d, body, depth, stop)
    if (!exit) {
      d.exit = 0
      if (depth > body.ford) stop = true
      if (!stop && (tick >= d.replan || this.crossingChanged(d, body))) this.route(d)
    }
    const path = d.path
    let next = path[path.length - 1],
      toX = 0,
      toZ = 0
    while (next && !stop) {
      const dx = next.x - d.anchor.x,
        dz = next.z - d.anchor.z
      const lane = laneWidth(next) / Math.hypot(dx, dz)
      toX = next.x - p.x - dz * lane
      toZ = next.z - p.z + dx * lane
      // Round corners early, but drive right up to a firing position:
      // the last few metres may be what clears the corner building.
      if (heavy && path.length === 1) {
        if (toX * toX + toZ * toZ > 1) break
      } else if ((next.x - p.x) ** 2 + (next.z - p.z) ** 2 >= 5.1 ** 2) break
      d.anchor = next
      path.pop()
      next = path[path.length - 1]
    }
    const oldForward = v.x * sin - v.z * cos
    let speed = 0,
      reverse = oldForward < -0.1
    if (exit) {
      toX = exit.x - p.x
      toZ = (d.exit < 0 ? crane.north : crane.south) - p.z
    }
    if (exit || (next && !stop)) {
      let turn = angleDelta(u.yaw, Math.atan2(toX, -toZ))
      // Reverse back out of a closed block. Do not swivel a car in place.
      reverse = Math.abs(turn) > 2.12
      if (reverse) turn = angleDelta(0, turn + Math.PI)
      const steering = heavy ? 0.92 : Math.min(1.45, Math.abs(oldForward) * 0.23)
      u.yaw += clamp(turn, -steering * STEP, steering * STEP)
      speed = reverse ? -5.5 : body.speed / (1 + 3.4 * Math.abs(turn))
      if (exit) {
        // Crawl while inundated; lose drive with freeboard. The normal
        // brake survey still rejects a deeper column in either direction.
        const freeboard = 2 * body.height - this.depth(p.x, p.z, floor, floor)
        speed = Math.min(speed, 5.5) * clamp(freeboard / (2 * body.height - body.ford), 0, 1)
      } else if (heavy && path.length === 1) {
        const braking = Math.sqrt(15 * Math.hypot(toX, toZ))
        speed = clamp(speed, -braking, braking)
      }
      // Brake before a street corner, while wheels still have lateral
      // grip. The next path point alone doesn't reveal a right angle.
      let before = d.anchor,
        reach = exit ? 0 : Math.hypot(next.x - p.x, next.z - p.z)
      for (let i = path.length - 1; i > 0 && reach < 42 && speed > 5; i--) {
        const here = path[i],
          after = path[i - 1]
        const ax = here.x - before.x,
          az = here.z - before.z
        const bx = after.x - here.x,
          bz = after.z - here.z
        const segment = Math.hypot(bx, bz)
        if (ax * bx + az * bz < 0.88 * Math.hypot(ax, az) * segment) {
          speed = Math.min(speed, Math.sqrt(25 + 13 * Math.max(0, reach - 5)))
          break
        }
        reach += segment
        before = here
      }
    }
    u.yaw -= u.spin.y * STEP
    scale(u.spin, 0.92, u.spin)
    sin = Math.sin(u.yaw)
    cos = Math.cos(u.yaw)
    this.fordGap = Infinity
    const gap =
      speed || Math.abs(oldForward) > 0.05
        ? this.clearance(
            u,
            body,
            sin,
            cos,
            Math.abs(oldForward) > 0.1 ? oldForward < 0 : reverse,
            !!exit || d.anchor.crane || !!next?.crane,
            exit ? Math.max(body.ford, depth) : body.ford,
          )
        : Infinity
    if (next && !stop && gap <= 2 && Math.abs(oldForward) < 0.5) {
      if (++d.blocked >= 84) {
        next.closedUntil = tick + 540
        d.replan = 0
        d.blocked = 0
      }
    } else d.blocked = 0
    // Water calls for the brakes, never the hard collision constraint.
    const limit = Math.sqrt(15 * Math.max(0, Math.min(gap, this.fordGap) - 1.2))
    const target = clamp(speed, -limit, limit)
    const accel = Math.abs(target) < Math.abs(oldForward) ? 9 : heavy ? 3.2 : 6.8
    let forward = oldForward + clamp(target - oldForward, -accel * STEP, accel * STEP)
    if (Math.abs(forward) * STEP >= gap) forward = 0
    const cross = v.x * cos + v.z * sin
    let slip = cross - clamp(cross, -10 * STEP, 10 * STEP)
    if (Math.abs(slip) > 0.1) slip = this.skid(u, body, sin, cos, slip)
    set(v, forward * sin + slip * cos, 0, -forward * cos + slip * sin)
    p.x += v.x * STEP
    p.z += v.z * STEP
    const level = this.grade(p.x, p.z, sin, cos, body, floor + 0.8)
    if (level < floor - 0.28) {
      d.grounded = false
      return
    }
    if (level > floor + 0.6) {
      this.crash(u)
      return
    }
    u.roll = this.roll
    u.pitch = this.pitch
    p.y = level + body.height
    u.wheels += (forward * STEP) / (heavy ? 0.43 : 0.35)
    u.throttle = clamp(length(v) / body.speed, 0, 1)
    if (
      u.cause &&
      Math.abs(slip) < 0.1 &&
      Math.abs(forward - target) < 0.1 &&
      length(u.spin) < 0.1
    ) {
      u.cause = null
    }
  }
}
