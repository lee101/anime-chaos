import type { ResponseContext } from '../army/squad'
import { railX } from '../city/freight-line'
import type { Road } from '../city/streets'
import { damageWeight, rayBox, segmentDistanceSq, segmentT } from '../core/damage'
import {
  angleDelta,
  clamp,
  copy,
  distanceSq,
  hash32,
  rng,
  set,
  smoothstep,
  TAU,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { stock, type CrossingState, type Railway, type WagonView } from '../core/rail-stock'
import type { OperatorState } from '../core/reportage'
import type { DrawFrame } from '../core/scene'
import { sampleSpout, type Spout } from '../core/squall'
import { BAY, GRAVITY, PLAYER_ID, RayHit, STEP, STOREY, TERRAIN_ID, wetSample } from '../core/world'
import type {
  BodyView,
  BuildingSpec,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  Hydraulics,
  Terrain,
  World,
} from '../core/world'
import { RHO } from './basin'
import { Compound } from './compound'
import { CraterField } from './crater'
import type { Chunk } from './debris'
import { surveyFootways } from './footways'
import type { Footway } from './footways'
import { stairIndex } from './elevation'
import { drawPedestrian } from './pedestrian'
import type { Activity, Pedestrian } from './pedestrian'
import type { Pilot } from './pilot'
import { braceTime, CHECK_DOWN, clearance, LOAD_OFF, sideExcess, strideTime, TURN_STEP } from './resident-contact'
import { PART_LIMIT, ResidentExposure, SIGHT, type ResidentTake } from './resident-film'
import type { Buildings } from './structures'
import type { Traffic } from './traffic'

const CELL = 16
const ZONES = 64
const REST = 18
const LOOK = 8
const TOE = 0.04
const CROUCH = 0.91
const CLEARANCE = 1.65
const MARGIN = CLEARANCE + TOE
const FORECAST = 0.84
const SWEEP = 6
const MASS = 0.075
const WADE = 0.06
const STOP_BAR = 9.7
const SHOULDERS = 0.6
// Two running roots (including the lateral step) closing for one survey.
const REACH = SHOULDERS + 2 * 5.25 * LOOK * STEP
const FOREGROUND = 24
// Keep the same rise allowed over a retreat probe on shorter steps too.
// Otherwise a slow sidestep can scale a nearly vertical cut in the shoulder.
const RISE = 0.27
const GRADE = RISE / 0.4
// Quadratic drag per metre of immersed leg / torso, Cd ≈ 1.
const DRAG = 0.5 * RHO * 0.32
// Standing Cd A ≈ 0.65 m². Measure load as a fraction of body weight;
// beyond the braced support polygon, drop the centre of pressure.
const WIND_LOAD = (0.5 * 0.001225 * 0.65) / (MASS * GRAVITY * 1.75 ** 2)

// Wrap rather than clip to district bounds. Aliases can only raise the
// ceiling and send an extra query through the full collision index.
const TILES = 32
function tile(i: number, j: number): number {
  return (i & (TILES - 1)) + (j & (TILES - 1)) * TILES
}

// A narrow vertical ray only needs a full trace if something overlaps
// its horizontal address. One bit per metre, wrapped like the wreckage
// tiles. A set bit means "ask the real index", not a collision.
// Cover both sides of the harbour before wrapping. A lamppost on one
// promenade should not force three narrow traces on the opposite shore.
const WIDTH = 1024
const WORDS = WIDTH / 32
const HEADROOM = 2.5

function spanBits(i: number, x0: number, x1: number): number {
  // Shifts keep the low five bits, including on negative street addresses.
  return (i === x0 >> 5 ? -1 << x0 : -1) & (i === x1 >> 5 ? -1 >>> ~x1 : -1)
}

function mark(
  map: Uint32Array,
  left: number,
  right: number,
  front: number,
  back: number,
): void {
  stamp(map, Math.floor(left - TOE), Math.floor(right + TOE), Math.floor(front - TOE), Math.floor(back + TOE))
}

function stamp(map: Uint32Array, x0: number, x1: number, z0: number, z1: number): void {
  const first = x0 >> 5,
    last = x1 >> 5
  // Most shards fit one word. The shifts include both boundary metres
  // even on negative streets; keep the row wrap separate from the mask.
  if (first === last) {
    const base = (first & (WORDS - 1)) * WIDTH
    const mask = (-1 << x0) & (-1 >>> ~x1)
    for (let z = z0; z <= z1; z++) map[base + (z & (WIDTH - 1))] |= mask
    return
  }
  for (let i = first; i <= last; i++) {
    const base = (i & (WORDS - 1)) * WIDTH
    const mask = spanBits(i, x0, x1)
    for (let z = z0; z <= z1; z++) map[base + (z & (WIDTH - 1))] |= mask
  }
}

// Only a strip reaching the line needs to look for wagons. Store a survey
// index, not the live signal, on the immutable route shared with film.
interface Walk extends Footway {
  rail?: number // -1 for a trackside walk away from a crossing
  apron?: boolean
}

function crossing(path: Walk, railway: Railway): void {
  if (path.floor) return
  const x = path.x + path.dx * path.length / 2
  const z = path.z + path.dz * path.length / 2
  if (Math.abs(path.dx) > 0.96) {
    for (let i = 0; i < railway.crossings.length; i++) {
      const c = railway.crossings[i]
      if (Math.abs(z - c.z) <= c.half + 4 && Math.abs(x - c.x) < path.length / 2 + STOP_BAR + 2) {
        path.rail = i
        return
      }
    }
  }
  if (Math.abs(x - railX(z)) < path.length / 2 + 22) path.rail = -1
}

// The port's hardstanding and truck lanes are both asphalt. The ordinary
// pavement survey deliberately rejects asphalt. Reserve only the shoulder
// of an actual through road, outboard of the counterweight's full throw.
function apronWalks(world: World, roads: readonly Road[], populate: (path: Walk, n: number) => void): void {
  const at = v3()
  for (const c of world.railway!.crossings) {
    if (!roads.some(({ a, b, width }) => a.z === c.z && b.z === c.z && width === c.half * 2 &&
        Math.min(a.x, b.x) < c.x - 15 && Math.max(a.x, b.x) > c.x + 15)) continue
    for (let side = -1; side <= 1; side += 2) {
      const z = c.z + side * (c.half + 2.65)
      if (world.terrain.surface(c.x, z) !== 'road') continue
      const x = c.x - 15 * side
      const y = world.terrain.height(x, z)
      // Don't carry a service walk through another junction or off a quay.
      let clear = true
      for (let i = 0; i <= 60 && clear; i++) {
        const u = x + side * i * 0.5
        for (let j = -1; j <= 1; j++) {
          const v = z + j * 0.65
          const grade = world.terrain.height(u, v)
          if (Math.abs(grade - y) > RISE || world.terrain.surface(u, v) === 'sand' ||
              world.terrain.water(u, v) > grade) clear = false
        }
        set(at, u, y, z)
        for (const { a, b, width } of roads)
          if (a.z !== b.z && segmentDistanceSq(a, b, at) < (width / 2 + 0.7) ** 2) {
            clear = false
            break
          }
      }
      if (clear) populate({
        x, y, z, dx: side, dz: 0, width: 0.4, length: 30, floor: 0, cover: 0,
        forward: side * Math.PI / 2, reverse: -side * Math.PI / 2, place: 'pavement',
        sill: Infinity, lintel: -Infinity, apron: true,
      }, 2)
    }
  }
}

type Walker = Pick<OperatorState, 'position' | 'velocity' | 'eyeHeight'>

interface StreetWorld extends World {
  readonly dispatch?: { readonly operator: Walker }
  movingObstacles?(visit: (body: BodyView) => void): void
  readonly rival?: { readonly player: World['player']; trace: Pilot['trace'] } | null
}

// Fixed steps are small compared with the gap. Allow someone already
// caught inside it (a shove, for instance) to peel away, never close in.
function crowds(from: Readonly<V3> | null, x: number, y: number, z: number, p: Readonly<V3>): boolean {
  if (Math.abs(y - p.y) > 0.95) return false
  const d2 = (x - p.x) ** 2 + (z - p.z) ** 2
  return d2 < SHOULDERS ** 2 && (!from || d2 < (from.x - p.x) ** 2 + (from.z - p.z) ** 2)
}

const enum Column {
  Clear,
  Architecture,
  All,
  Mobile,
}

class Clearance {
  // Lost fixtures can leave extra bits but never open a shortcut. No
  // borrowed geometry survives the survey; hulls travel with the movers.
  private readonly street = new Uint32Array(WIDTH * WORDS)
  private readonly high = new Uint32Array(WIDTH * WORDS)
  // Separate anchored masonry from hulls and fragments. An aisle may
  // need a building trace without visiting every mobile index in town.
  private readonly walls = new Uint32Array(WIDTH * WORDS)
  private readonly footprints: Int32Array
  private written = 0
  private previous = 0
  private changed = false
  readonly columns = new Uint32Array(WIDTH * WORDS)
  private readonly movers = new Uint32Array(WIDTH * WORDS)
  private readonly first = new Uint16Array(WORDS).fill(WIDTH)
  private readonly end = new Uint16Array(WORDS)
  carCeiling = -Infinity

  constructor(
    world: StreetWorld,
    private readonly pilot: Pilot | null,
  ) {
    this.footprints = new Int32Array(4 * world.structures.buildings.length)
    world.nearby(
      world.player.position,
      Infinity,
      (b) => {
        if (b.kind !== 'prop' || !('members' in b) || ('travel' in b && b.travel)) return
        const members = b.members as readonly { lo: V3; hi: V3 }[]
        for (const { lo, hi } of members)
          mark(lo.y > HEADROOM ? this.high : this.street, lo.x, hi.x, lo.z, hi.z)
      },
      'wayside',
    )
  }

  // At most one fixed root per site. Compare the exact raster bounds,
  // not building health or IDs: a missing root, a new order or a change
  // of footprint all invalidate the union. Never retain a borrowed body.
  wall(body: Compound): void {
    const at = this.written
    this.written += 4
    const x0 = Math.floor(body.left - TOE), x1 = Math.floor(body.right + TOE)
    const z0 = Math.floor(body.front - TOE), z1 = Math.floor(body.back + TOE)
    const a = this.footprints
    if (a[at] === x0 && a[at + 1] === x1 && a[at + 2] === z0 && a[at + 3] === z1) return
    a[at] = x0
    a[at + 1] = x1
    a[at + 2] = z0
    a[at + 3] = z1
    this.changed = true
  }

  finishWalls(): void {
    if (this.changed || this.written !== this.previous) {
      this.walls.fill(0)
      const a = this.footprints
      for (let i = 0; i < this.written; i += 4)
        stamp(this.walls, a[i], a[i + 1], a[i + 2], a[i + 3])
      this.previous = this.written
      this.changed = false
    }
    this.written = 0
  }

  // Unlike the shard/car layer, these hulls occupy sparse stretches of
  // each 32 m strip. Clear only the previous survey's written row spans.
  resetMovers(): void {
    for (let i = 0; i < WORDS; i++) {
      if (!this.end[i]) continue
      const base = i * WIDTH
      this.movers.fill(0, base + this.first[i], base + this.end[i])
      this.first[i] = WIDTH
      this.end[i] = 0
    }
  }

  private hull(x: number, z: number, dx: number, dz: number): void {
    const x0 = Math.floor(x - dx - TOE), x1 = Math.floor(x + dx + TOE)
    const z0 = Math.floor(z - dz - TOE), z1 = Math.floor(z + dz + TOE)
    // A span straddling the address seam writes both ends of the strip.
    const start = z0 & (WIDTH - 1)
    const stop = start + (z1 - z0) + 1
    const first = stop > WIDTH ? 0 : start, end = Math.min(stop, WIDTH)
    for (let i = x0 >> 5; i <= x1 >> 5; i++) {
      const k = i & (WORDS - 1)
      if (first < this.first[k]) this.first[k] = first
      if (end > this.end[k]) this.end[k] = end
    }
    stamp(this.movers, x0, x1, z0, z1)
  }

  readonly moving = (b: BodyView): void => {
    const kind = b.kind
    if (kind === 'player') {
      // Either titan's enclosing sphere includes whole streets. Use the
      // posed spheres from the same tick, including the tip of each tail.
      const volumes = b.id === PLAYER_ID ? this.pilot?.volumes : this.pilot?.rig.opponent?.surface
      if (volumes) {
        for (let i = 0; i < volumes.length; i++) {
          const { center: p, radius: r } = volumes[i]
          mark(this.columns, p.x - r, p.x + r, p.z - r, p.z + r)
        }
        return
      }
    }
    const p = b.position
    if (kind === 'train' && b.clearanceBox) {
      const e = b.clearanceBox
      this.hull(p.x, p.z, e.x, e.z)
      return
    }
    if (kind === 'car')
      this.carCeiling = Math.max(this.carCeiling, p.y + b.radius + CLEARANCE)
    if (kind === 'car' && 'axes' in b) {
      // A bus's enclosing sphere covers both pavements. Project the
      // actual outer box, including pitch and roll after a collision.
      const { axes, hw, hl, height } = b as BodyView & {
        axes: readonly V3[]
        hw: number
        hl: number
        height: number
      }
      const x = axes[0],
        y = axes[1],
        z = axes[2]
      const dx = Math.abs(x.x) * hw + Math.abs(y.x) * height * 0.5 + Math.abs(z.x) * hl
      const dz = Math.abs(x.z) * hw + Math.abs(y.z) * height * 0.5 + Math.abs(z.z) * hl
      mark(this.columns, p.x - dx, p.x + dx, p.z - dz, p.z + dz)
      return
    }
    // The neighbourhood checks members with a one-metre apron, but
    // checks every other mover up to CLEARANCE from its sphere.
    const r = b.radius + (CLEARANCE - 1)
    this.hull(p.x, p.z, r, r)
  }

  query(x: number, z: number, bottom: number, top: number, path: Footway, fixed = true): Column {
    const col = Math.floor(x)
    const i = ((col >> 5) & (WORDS - 1)) * WIDTH + (Math.floor(z) & (WIDTH - 1))
    const bit = 1 << col
    if ((this.columns[i] | this.movers[i]) & bit) return Column.Mobile
    if (!fixed) return Column.Clear
    if (bottom <= path.sill || top >= path.lintel) {
      if ((this.street[i] | (top > HEADROOM ? this.high[i] : 0)) & bit) return Column.All
    }
    return this.walls[i] & bit ? Column.Architecture : Column.Clear
  }

  nearby(p: V3, height: number, wreckage: boolean): boolean {
    // Detached pieces share the tight hull mask. Test the full apron
    // there, rather than flagging everyone under the same 16 m ceiling.
    const apron = wreckage ? CLEARANCE : 1
    const x0 = Math.floor(p.x - apron),
      x1 = Math.floor(p.x + apron)
    const z0 = Math.floor(p.z - apron),
      z1 = Math.floor(p.z + apron)
    const tall = p.y + height + 0.4 > HEADROOM
    const first = x0 >> 5,
      last = x1 >> 5
    for (let i = first; i <= last; i++) {
      const base = (i & (WORDS - 1)) * WIDTH
      const mask = spanBits(i, x0, x1)
      for (let z = z0; z <= z1; z++) {
        const k = base + (z & (WIDTH - 1))
        const fixed = this.street[k] | (tall ? this.high[k] : 0)
        if ((fixed | this.movers[k] | (wreckage ? this.columns[k] : 0)) & mask) return true
      }
    }
    return false
  }
}

function decay(value: number, rate: number, cutoff: number): number {
  return Math.abs(value) < cutoff ? 0 : value * rate
}

type Plant = NonNullable<Pedestrian['leftFoot']>

// Record the ankle's unrolled contact, not the toe. The drawing pass rocks
// the shoe around its two edges without advancing this fixed-step history.
function land(
  r: Resident,
  terrain: Terrain,
  side: number,
  x: number,
  z: number,
  yaw: number,
): void {
  const foot = side > 0 ? r.rightFoot : r.leftFoot
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  const offset = side * r.height * 0.054
  // A lead computed while still at pace can reach beyond a short aisle.
  // The surveyed ribbon reserves another 30 cm for a shoulder, not a stride.
  const path = r.path
  const dx = x + offset * c - path.x, dz = z + offset * s - path.z
  const along = clamp(dx * path.dx + dz * path.dz, 0, path.length)
  const across = clamp(dz * path.dx - dx * path.dz, -path.width - 0.1, path.width + 0.1)
  foot.x = path.x + along * path.dx - across * path.dz
  foot.z = path.z + along * path.dz + across * path.dx
  foot.yaw = yaw
  foot.y = r.position.y
  foot.grade = 0
  if (r.floor) return
  // Sample once on contact. A kerb or apron changes the two soles at
  // different times; the root's instantaneous vertical speed cannot tell us.
  const y = terrain.height(foot.x, foot.z)
  const tread =
    r.path.place === 'pavement' && terrain.surface(foot.x, foot.z) === 'concrete' ? y + 0.074 : y
  if (Math.abs(tread - r.position.y) > RISE) return
  foot.y = tread
  if (r.vy) {
    const run = r.vx * s - r.vz * c
    if (Math.abs(run) > 0.35) foot.grade = clamp(r.vy / run, -GRADE, GRADE)
  }
}

// Recover the unloaded ankle before a sudden arrest destroys its velocity.
// Its last contact can be an entire stride behind the current shoe.
function catchShoe(r: Resident, side: number): void {
  if (!r.span) return
  const phase = r.phase / TAU + (side < 0 ? 0.5 : 0)
  const u = phase - Math.floor(phase)
  const stance = 0.59 - 0.25 * r.stride
  if (u <= stance) return
  const foot = side > 0 ? r.rightFoot : r.leftFoot
  const t = (u - stance) / (1 - stance)
  const swing = t * t * (3 - 2 * t)
  const speed = Math.sqrt(r.vx * r.vx + r.vz * r.vz)
  const advance = stance * 0.5 * (1 + Math.min(0, r.thrust) * 0.63) + 1 - u
  const lead = advance * strideTime(r.height * r.span, speed, r.yawRate)
  const offset = side * r.height * 0.054
  const x = r.position.x + lead * r.vx, z = r.position.z + lead * r.vz
  const spill = sideExcess(r.path, x, z)
  foot.x += (x + spill * r.path.dz + offset * Math.cos(r.yaw) - foot.x) * swing
  foot.z += (z - spill * r.path.dx + offset * Math.sin(r.yaw) - foot.z) * swing
  foot.yaw += angleDelta(foot.yaw, r.yaw) * swing
  const arc = 4 * t * (1 - t)
  foot.y += (r.position.y - foot.y) * swing + arc * r.height * clearance(t, arc)
}

// Advance one shoe towards a staggered stance without moving the other
// contact. Integrate the remaining fraction so interrupted/sparse ticks
// still finish at the same ankle, on the actual tread under that shoe.
function gather(r: Resident, terrain: Terrain, before: number): void {
  const duration = braceTime(r.seed)
  if (before >= duration) return
  const t = r.age / duration, prev = before / duration
  const p = r.position
  for (let lead = -1; lead <= 1; lead += 2) {
    const start = lead > 0 ? LOAD_OFF : 0, end = lead > 0 ? 1 : CHECK_DOWN
    if (prev >= end || t <= start) continue
    const side = lead * r.supportSide
    const foot = side > 0 ? r.rightFoot : r.leftFoot
    const reach = lead > 0 ? 0.086 : -0.148
    const c = Math.cos(r.yaw), s = Math.sin(r.yaw)
    const x = p.x + r.height * (reach * s + 0.038 * side * c)
    const z = p.z + r.height * (-reach * c + 0.038 * side * s)
    if (t >= end) {
      land(r, terrain, side, x, z, r.yaw)
      continue
    }
    const old = smoothstep(start, end, prev)
    const fraction = (smoothstep(start, end, t) - old) / (1 - old)
    foot.x += (x + side * r.height * 0.054 * c - foot.x) * fraction
    foot.z += (z + side * r.height * 0.054 * s - foot.z) * fraction
    foot.y += (p.y - foot.y) * fraction
    foot.yaw += angleDelta(foot.yaw, r.yaw) * fraction
    foot.grade *= 1 - fraction
  }
}

// A resident belongs to one spatial list, not to a car, a moving slab or a
// physics ID. The immutable footway expires on loss of support or knockback.
class Resident implements Pedestrian {
  readonly identity: Readonly<Pick<Resident, 'id' | 'seed' | 'path' | 'site' | 'height' | 'refuge'>>
  part = -1
  localX: number
  localZ: number
  catchWeight: number
  tread: number
  slip: number
  stair: number
  landingSide: number
  supportSide: number
  readonly leftFoot: Plant
  readonly rightFoot: Plant
  stride = NaN
  span = 1.48 / 1.75
  plantBy = 0
  thrust = NaN
  tumble = 0
  beckon: number
  signal = 0 // signed by the side of the raised hand
  turnAt = 0 // signed by the direction the warning interrupts
  clearing = false
  boltAt = 0 // signed by the escape direction after a head-on front
  focusUntil = 0 // negative for an approaching vehicle
  attention = NaN
  squeeze = NaN
  passing: Resident | null = null
  guard: Resident | null = null // self means more than one reachable neighbour
  fileUntil = 0 // signed by the side reserved for this direction of travel
  yieldUntil = 0 // signed side of a witnessed crossing with the photographer
  blockedAt = 0
  drawn = -1
  checkedUntil = -Infinity
  recoil: number
  startle: number
  heard: number
  warningSide: number
  watch: number
  elevation: number
  shield = 0
  threatTick = -1
  threatId = 0
  threatTime = Infinity
  threatX: number
  threatY: number
  threatZ: number
  sourceX: number
  sourceZ: number
  next: Resident | null
  stepped = -1
  pavingRevision = -1
  openY = NaN
  cell = -1
  cellRevision = -1
  cellGrade = NaN
  cellMaterial = -1
  cellTread = NaN
  grade = NaN
  rubble = 0
  inspect = false
  activity: Activity = 'walk'
  previous: Activity = 'walk'
  age = NaN
  floor: number
  readonly height: number
  yaw = NaN
  phase = NaN
  s = NaN
  side = NaN
  speed = NaN
  readonly pace: number
  readonly refuge: number
  wait: number
  alarm: number
  turn = 0
  yawRate = NaN
  avoid = 0
  sidestep: number
  sidling = 0
  lean = NaN
  loadX: number
  loadZ: number
  gustX: number
  gustZ: number
  waveX = NaN
  waveZ = NaN
  rateX = NaN
  rateZ = NaN
  peak = NaN
  wading = false
  responding = false
  vx = NaN
  vy = NaN
  vz = NaN
  exposure: number
  vanished = false

  constructor(
    readonly id: number,
    readonly seed: number,
    readonly position: V3,
    readonly path: Walk,
    public site: BuildingSpec | undefined,
    public zone: Zone,
    public companion: Resident | null,
    s: number,
    public lane: number,
    public sign: number,
    pace: number,
    member: number,
    random: () => number,
  ) {
    // As with bay loads, reserve double slots for the continuously written
    // quantities. The first fractional stride or warning must not migrate
    // every walker in the district to a new object layout.
    this.stride = this.thrust = this.yawRate = this.lean = this.vy = this.squeeze = 0
    this.localX = this.localZ = this.slip = this.tread = this.catchWeight = 0
    this.stair = this.landingSide = this.beckon = this.recoil = this.startle = 0
    this.heard = this.warningSide = this.sourceX = this.sourceZ = 0
    this.watch = this.elevation = this.attention = 0
    this.threatX = this.threatY = this.threatZ = 0
    this.wait = this.alarm = this.exposure = 0
    this.loadX = this.loadZ = this.gustX = this.gustZ = 0
    this.waveX = this.waveZ = this.rateX = this.rateZ = this.peak = 0
    this.next = zone.head
    this.supportSide = seed & (1 << 18) ? 1 : -1
    this.s = s
    this.side = this.sidestep = lane
    this.yaw = sign > 0 ? path.forward : path.reverse
    this.floor = path.floor
    this.height = 1.58 + 0.33 * random()
    this.phase = random() * TAU
    this.age = random() * 3
    this.pace = pace * (0.94 + 0.12 * random())
    this.speed = sign * pace
    this.vx = this.speed * path.dx
    this.vz = this.speed * path.dz
    this.refuge = Math.min(
      path.length * 0.23,
      0.18 + random() * 0.65 + 0.72 * Math.floor(member / 2),
    )
    this.identity = { id, seed, path, site, height: this.height, refuge: this.refuge }
    const { x, y, z } = position
    this.leftFoot = { x, y, z, yaw: this.yaw, grade: NaN }
    this.rightFoot = { x, y, z, yaw: this.yaw, grade: NaN }
  }
}

// A parked piece must wake before changing pose, then stay quiet for
// several steps to park again. Cache only its two raster rectangles and
// exact crown across consecutive visits, never a borrowed body.
class Imprint {
  id = 0
  tick = -1
  x0 = 0
  x1 = 0
  z0 = 0
  z1 = 0
  left = 0
  right = 0
  front = 0
  back = 0
  crown = NaN

  store(shard: Chunk): void {
    const { position: p, extent: e } = shard
    const rx = e?.x ?? shard.radius, rz = e?.z ?? shard.radius
    const ex = rx + MARGIN, ez = rz + MARGIN
    this.id = shard.id
    this.x0 = Math.floor(p.x - rx - TOE)
    this.x1 = Math.floor(p.x + rx + TOE)
    this.z0 = Math.floor(p.z - rz - TOE)
    this.z1 = Math.floor(p.z + rz + TOE)
    this.left = Math.floor((p.x - ex) / CELL)
    this.right = Math.floor((p.x + ex) / CELL)
    this.front = Math.floor((p.z - ez) / CELL)
    this.back = Math.floor((p.z + ez) / CELL)
    this.crown = p.y + (e?.y ?? shard.radius) + TOE
  }
}

class Zone {
  head: Resident | null = null
  low = Infinity
  high = -Infinity
  responding = false
  wake = 0
  constructor(
    readonly x: number,
    readonly z: number,
    readonly alias: Zone | undefined,
  ) {}
}

// Group nearby onsets over a few ticks, not a continuous loop attached to
// the nearest person. Keep the actual leading contact, not a moving centroid.
class Onsets {
  private readonly at = v3()
  private strength = 0
  private rate = 1
  private count = 0
  private due = 0
  private next = 0

  constructor(private readonly cue: 'cloth' | 'soles') {}

  add(world: World, r: Resident, gain: number): void {
    if (world.tick < this.next) return
    const d2 = distanceSq(world.effects.listener, r.position)
    const range = 19 + 69 * gain
    if (d2 >= range * range) return
    const strength = gain * (1 - (0.68 * d2) / (range * range))
    if (!this.count) this.due = world.tick + 3
    if (this.count && distanceSq(this.at, r.position) > 13 ** 2) {
      if (strength <= this.strength) return
      this.count = 0
    }
    this.count++
    if (strength <= this.strength) return
    copy(r.position, this.at)
    this.strength = strength
    this.rate = 0.91 + ((r.seed + Math.floor(r.phase)) % 21) / 100
  }

  flush(world: World): void {
    if (!this.count || world.tick < this.due) return
    const gain = this.strength * (1 + Math.min(0.32, 0.08 * (this.count - 1)))
    world.effects.sound(this.cue, this.at, gain, this.rate)
    this.next = world.tick + Math.ceil((this.cue === 'cloth' ? 97 : 81) / this.rate)
    this.strength = this.count = 0
  }
}

export class Residents implements DamageReceiver {
  private readonly people: Resident[] = []
  private readonly exposure = new ResidentExposure((take) => this.collect(take))
  private presentation = 0
  private readonly zones = new Array<Zone | undefined>(ZONES * ZONES)
  private readonly occupied: Zone[] = []
  private readonly pilot: Pilot | null
  private readonly clearance?: Clearance
  private readonly flights: Pick<ResponseContext, 'units' | 'rockets'> | null
  private readonly point = v3()
  private readonly impulse = v3()
  private readonly hit = new RayHit()
  private readonly bearing = { bearingId: 0 }
  private readonly sight = { origin: v3(), direction: v3(), range: 0 }
  private readonly screen = new RayHit()
  private readonly decks: World['structures'] & Partial<Pick<Buildings, 'nearby'>>
  private readonly probe = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly wet = wetSample()
  private surge: Hydraulics | undefined
  private readonly column = {
    origin: v3(),
    direction: v3(0, 1, 0),
    range: 0,
    ignore: TERRAIN_ID,
    ignoreDebris: false,
  }
  private readonly wreckage = new Float64Array(TILES * TILES)
  private readonly parked = new Float64Array(TILES * TILES)
  // Direct-mapped witnesses for bodies that have not woken. A collision
  // here costs a narrow probe, never permission to stand on another ID.
  private readonly settled = new Int32Array(TILES * TILES)
  private readonly imprints = new Array<Imprint | undefined>(TILES * TILES * 2)
  private readonly intact = new Int32Array(TILES * TILES)
  private readonly waterCeiling: number
  private groundCeiling = Infinity
  private dryAbove = Infinity
  private bedRevision = -1
  // Last probe's bare grade (without the kerb) and water above the sole.
  private grade = 0
  private stepDepth = 0
  private shoveHeight = 0
  private shoveGrade = 0
  private readonly activations = {
    run: 0,
    hide: 0,
    traffic: 0,
    support: 0,
    shock: 0,
    contact: 0,
    impact: 0,
    evac: 0,
    inundated: 0,
    retreat: 0,
    swept: 0,
    cleared: 0,
  }
  private watching: Resident | null = null
  private readonly oncoming = v3()
  private carId = -1
  private miss = Infinity
  private voice = 0
  private nextDust = 0
  private readonly cloth = new Onsets('cloth')
  private readonly soles = new Onsets('soles')
  private readonly wind = v3()
  private lastGust = -Infinity

  constructor(
    private readonly world: StreetWorld,
    roads: readonly Road[],
    private readonly traffic: Traffic | null,
  ) {
    this.pilot = (world as World & { readonly pilot?: Pilot | null }).pilot ?? null
    this.flights =
      (world as World & { readonly response?: ResponseContext | null }).response ?? null
    this.decks = world.structures
    if (traffic && world.movingObstacles) this.clearance = new Clearance(world, this.pilot)
    this.waterCeiling = world.terrain instanceof CraterField ? world.terrain.waterCeiling : Infinity
    const water = world.hydraulics
    const revision = world.terrain instanceof CraterField ? world.terrain.bedRevision : -1
    const random = rng(world.options.seed, 0x43524f57)
    let site: BuildingSpec | undefined
    const populate = (path: Walk, party: number) => {
      if (world.railway) crossing(path, world.railway)
      const sign = path.apron || random() >= 0.5 ? 1 : -1
      const pace = 1.02 + 0.56 * random()
      const spacing = 0.77 + random() * 0.38
      const approach = path.apron ? path.length / 2 - STOP_BAR : path.length
      const start = 0.4 + random() * (approach - 0.8 - (party - 1) * spacing)
      let companion: Resident | null = null
      for (let i = 0; i < party; i++) {
        const s = start + i * spacing
        const lane = path.width * (i % 2 ? 1 : -1) * (0.45 + random() * 0.52)
        const x = path.x + path.dx * s - path.dz * lane
        const z = path.z + path.dz * s + path.dx * lane
        const y = path.floor ? path.y : this.paving(path, x, z)
        if (path.floor) {
          const top = this.decks.bearingHeight(x, z, y + 0.08, this.bearing)
          if (Math.abs(top - y) > 0.08) continue
          if (site?.id !== this.bearing.bearingId) {
            site = undefined
            for (const b of this.decks.buildings)
              if (b.id === this.bearing.bearingId) {
                site = b
                break
              }
          }
        }
        if (
          y < (water?.high ?? this.waterCeiling) &&
          (water ? water.level(x, z) : world.terrain.water(x, z)) > y
        )
          continue
        const position = v3(x, y, z)
        if (this.pilot && distanceSq(position, world.player.position) < 11 ** 2) continue
        if (path.apron) {
          set(this.column.origin, x, y + TOE, z)
          this.column.range = 1.94
          if (world.raycast(this.column, this.hit)) continue
        }
        const zone = this.zone(x, z)
        let neighbor = zone.head
        while (neighbor && distanceSq(position, neighbor.position) > 0.73 ** 2)
          neighbor = neighbor.next
        if (neighbor) continue
        const id = this.people.length + 1
        const seed = hash32(world.options.seed ^ Math.imul(id, 0x9e3779b9))
        const resident: Resident = new Resident(
          id,
          seed,
          position,
          path,
          path.floor ? site : undefined,
          zone,
          companion,
          s,
          lane,
          sign,
          pace,
          i,
          random,
        )
        resident.grade = path.floor ? y : this.grade
        if (!path.floor) resident.pavingRevision = revision
        if (companion && !companion.companion) companion.companion = resident
        companion = resident
        const cycle = resident.phase / TAU
        for (let side = -1; side <= 1; side += 2) {
          const u = side > 0 ? cycle : cycle < 0.5 ? cycle + 0.5 : cycle - 0.5
          const d = sign * (0.295 - u) * resident.span * resident.height
          land(resident, world.terrain, side, x + d * path.dx, z + d * path.dz, resident.yaw)
        }
        zone.head = resident
        zone.low = Math.min(zone.low, y)
        zone.high = Math.max(zone.high, y + resident.height)
        this.people.push(resident)
      }
    }
    surveyFootways(world, roads, populate)
    if (world.railway) apronWalks(world, roads, populate)
  }

  // Damage and flight sweeps mostly visit empty addresses. Use a direct
  // bucket for a kilometre of streets, with exact coordinates on overflow.
  // Keep the independent occupied order for stepping and presentation.
  private zoneAt(i: number, j: number): Zone | undefined {
    let zone = this.zones[(i & (ZONES - 1)) + (j & (ZONES - 1)) * ZONES]
    while (zone && (zone.x !== i || zone.z !== j)) zone = zone.alias
    return zone
  }

  private zone(x: number, z: number): Zone {
    const i = Math.floor(x / CELL),
      j = Math.floor(z / CELL)
    const found = this.zoneAt(i, j)
    if (found) return found
    const key = (i & (ZONES - 1)) + (j & (ZONES - 1)) * ZONES
    const zone = new Zone(i, j, this.zones[key])
    this.zones[key] = zone
    this.occupied.push(zone)
    return zone
  }

  // A sole query, not a weapon ray. Only standing or braced people
  // reserve floor space. Null origins are for surveying a starting mark.
  blocksFootstep(from: Readonly<V3> | null, x: number, y: number, z: number): boolean {
    const right = Math.floor((x + SHOULDERS) / CELL)
    const end = Math.floor((z + SHOULDERS) / CELL)
    for (let j = Math.floor((z - SHOULDERS) / CELL); j <= end; j++) {
      for (let i = Math.floor((x - SHOULDERS) / CELL); i <= right; i++) {
        const zone = this.zoneAt(i, j)
        if (!zone) continue
        for (let q = zone.head; q; q = q.next) {
          if (q.position !== from && q.activity !== 'down' && q.activity !== 'fall' &&
              crowds(from, x, y, z, q.position)) return true
        }
      }
    }
    return false
  }

  private paving(path: Walk, x: number, z: number, moving = false, grade = NaN): number {
    const t = this.world.terrain
    const pavement = path.place === 'pavement'
    const surface = moving || pavement ? t.surface(x, z) : undefined
    if (moving && ((surface === 'road' && !path.apron) || surface === 'sand')) return -Infinity
    const y = (this.grade = Number.isNaN(grade) ? t.height(x, z) : grade + 0)
    // The thin marking mesh is displaced by exactly the same grade as the road.
    return pavement && surface === 'concrete' ? y + 0.074 : y
  }

  // A level cell has one exact grade even where the paving changes.
  // Keep sampling the nearest post at those seams. On uniform stretches
  // a new cell or a distant cut only needs to revalidate the four corners.
  private tread(r: Resident, x: number, z: number): number {
    const t = this.world.terrain
    if (t instanceof CraterField) {
      const g = t.grid
      const i = Math.floor((x - g.x) / g.step), j = Math.floor((z - g.z) / g.step)
      if (i >= 0 && i < g.cols - 1 && j >= 0 && j < g.rows - 1) {
        const n = i + j * g.cols
        if (n !== r.cell || r.cellRevision !== this.bedRevision) {
          r.cell = n
          r.cellRevision = this.bedRevision
          const h = g.heights, m = g.material, b = n + g.cols
          const grade = h[n]
          if (grade === h[n + 1] && grade === h[b] && grade === h[b + 1]) {
            const material = m[n] === m[n + 1] && m[n] === m[b] && m[n] === m[b + 1] ? m[n] : -1
            if (material < 0) r.cellTread = NaN
            else if (material !== r.cellMaterial || grade !== r.cellGrade)
              r.cellTread = this.paving(r.path, x, z, true, grade)
            r.cellMaterial = material
            r.cellGrade = grade
          } else r.cellTread = r.cellGrade = NaN
        }
        if (!Number.isNaN(r.cellTread)) {
          this.grade = r.cellGrade
          return r.cellTread
        }
        return this.paving(r.path, x, z, true, r.cellGrade)
      }
    }
    return this.paving(r.path, x, z, true)
  }

  // Remember a bearing, not a turn relative to the shoulders. A runner can
  // pivot through half a circle before the shielding reflex has worn off.
  private attend(r: Resident, dx: number, dy: number, dz: number): number {
    const d2 = dx * dx + dz * dz
    r.watch = d2 > 0.04 ? Math.atan2(dx, -dz) : Math.atan2(Math.sin(r.yaw), Math.cos(r.yaw))
    r.elevation = dy ? dy / Math.sqrt(d2 + dy * dy) : 0
    const cross = dx * Math.cos(r.yaw) + dz * Math.sin(r.yaw)
    return Math.abs(cross) < 0.25 ? r.supportSide : Math.sign(cross)
  }

  // Sight is tested at eye level, not between route centres. Even two
  // people on one surveyed ribbon can now have a bus or a wall between them.
  private visible(r: Resident, x: number, y: number, z: number, id = -1): boolean {
    const ray = this.sight, p = r.position
    set(ray.origin, p.x, p.y + (r.activity === 'hide' ? 0.68 : 0.86 * r.height), p.z)
    x -= p.x
    y -= ray.origin.y
    z -= p.z
    const d = Math.sqrt(x * x + y * y + z * z)
    if (d <= TOE) return true
    set(ray.direction, x / d, y / d, z / d)
    ray.range = d
    return !this.world.raycast(ray, this.screen) || this.screen.id === id
  }

  private glance(r: Resident, target: Readonly<V3>, rise: number, duration: number): void {
    const p = r.position
    this.attend(r, target.x - p.x, target.y + rise - p.y - 0.86 * r.height, target.z - p.z)
    r.focusUntil = Math.sign(duration) * (this.world.tick + Math.abs(duration))
  }

  // One short, witnessed stop signal. Only the following member of this
  // file can take it, and only if their own escape step is still clear when
  // they respond. No chain reaction or change of surveyed route.
  private turnBack(r: Resident, hold = false): void {
    const { companion: q, sign } = r, tick = this.world.tick
    if (!q || r.floor || r.wading || q.vanished || q.wading || q.sign !== sign ||
        q.turnAt || q.wait >= tick || q.heard || q.avoid >= tick ||
        (q.activity !== 'walk' && q.activity !== 'run') ||
        tick <= Math.max(r.shield, r.checkedUntil, q.shield, q.checkedUntil)) return
    const gap = sign * (r.s - q.s)
    if (gap < (hold ? 0.52 : 0.76) || gap > 4.6 || gap < 0.37 * Math.abs(q.speed)) return
    const a = r.position, b = q.position
    if (!this.visible(r, b.x, b.y + 0.8 * q.height, b.z)) return
    const arm = Math.sign(sign * (q.side - r.side)) || r.supportSide
    r.signal = arm * (tick + 32)
    this.glance(r, b, 0.8 * q.height, 35)
    this.glance(q, a, 0.82 * r.height, 23)
    if (!hold) q.turnAt = sign * (tick + 10 + (q.seed & 3))
  }

  // A runner can call a companion out of a brief, exposed crouch. Never
  // abandon a screen or stand up into the next wave to keep the pair together.
  private exposed(r: Resident, tick: number): boolean {
    return r.activity === 'hide' && r.previous !== 'fall' && r.age > 0.44 &&
      !r.wading && tick > Math.max(r.shield, r.checkedUntil, r.avoid) &&
      r.peak < 0.04 && Math.abs(r.loadX) + Math.abs(r.loadZ) < 0.14 &&
      !(r.s < r.refuge + 0.65 && r.path.cover & 1) &&
      !(r.path.length - r.s < r.refuge + 0.65 && r.path.cover & 2)
  }

  private breakCover(r: Resident, tick: number, leader: Resident | null): void {
    if (!this.exposed(r, tick)) return
    const sign = leader ? leader.sign : Math.sign(r.boltAt)
    if (leader) {
      const gap = (leader.s - r.s) * sign
      if (gap < 1 || gap > 7 || leader.vanished || leader.wading ||
          (leader.activity !== 'run' && leader.activity !== 'hide')) return
    }
    // The leader's lane need not be clear on our side. Test the first
    // stride here, after support and standing headroom have been checked.
    const step = sign * 0.32
    if (this.plant(r, r.s + step, r.side, step, 0.32, true) === -Infinity) return
    r.sign = sign
    r.wait = 0
    r.alarm = Math.max(r.alarm, tick + 2 / STEP)
    r.zone.wake = Math.max(r.zone.wake, r.alarm)
    this.change(r, 'run')
    if (leader) this.glance(r, leader.position, leader.activity === 'hide' ? 0.68 : 0.8 * leader.height, 19)
  }

  // Brace through the leading edge, then try one escape on the far side
  // of the pulse. A second hit, blocked first step or lost footing wins.
  private afterFront(r: Resident, dx: number, dz: number): void {
    if (r.floor || r.wading || r.boltAt) return
    const along = dx * r.path.dx + dz * r.path.dz
    if (Math.abs(along) < 1.5 || (along > 0 ? r.s : r.path.length - r.s) < r.refuge + 1.8) return
    r.boltAt = -Math.sign(along) * (this.world.tick + 46 + ((r.seed >>> 9) & 31))
  }

  // A witnessed break in a walking group, not a second pressure field.
  // A companion or the next file on the same open pavement may follow;
  // an echo never starts another wave, or overrides a direct alarm.
  private warn(r: Resident, activity: Activity): void {
    const p = r.position
    const x1 = Math.floor((p.x + 5) / CELL),
      z1 = Math.floor((p.z + 5) / CELL)
    for (let z = Math.floor((p.z - 5) / CELL); z <= z1; z++) {
      for (let x = Math.floor((p.x - 5) / CELL); x <= x1; x++) {
        const zone = this.zoneAt(x, z)
        if (!zone) continue
        for (let q = zone.head; q; q = q.next) {
          if (q === r || q.floor || q.activity !== 'walk' || q.wading || q.heard) continue
          const a = q.position
          if (Math.abs(a.y - p.y) > 0.72) continue
          const d2 = distanceSq(p, a)
          if (d2 > 25 || d2 < 0.01) continue
          const d = Math.sqrt(d2)
          const dx = p.x - a.x,
            dz = p.z - a.z
          if (!this.visible(q, p.x, p.y + 0.77 * r.height, p.z)) continue
          q.focusUntil = 0
          const known = q.companion === r || r.companion === q
          q.warningSide = this.attend(q, dx, p.y - a.y, dz) * (1 - 0.13 * d)
          q.heard = this.world.tick + (known ? 7 : 13) + (q.seed % 9) + Math.floor(d * 2)
          const file = q.path === r.path ||
            (q.path.place === 'pavement' && r.path.place === 'pavement' &&
              Math.abs(q.path.dx * r.path.dx + q.path.dz * r.path.dz) > 0.92)
          if (activity !== 'hide' && file && d < (known ? 4.5 : 3.5)) {
            // Follow a runner's lead, but break away from a witnessed impact.
            const behind = activity === 'run' ? r.sign * 9 : 0
            q.sourceX = p.x - behind * r.path.dx
            q.sourceZ = p.z - behind * r.path.dz
          } else q.heard = -q.heard
          zone.wake = Math.max(zone.wake, Math.abs(q.heard) + 30)
        }
      }
    }
  }

  private change(r: Resident, activity: Activity, warn = true): void {
    if (r.activity === activity) return
    r.clearing = false
    if (warn && r.activity === 'walk' && !r.floor && !r.wading && !r.heard) this.warn(r, activity)
    r.heard = r.turnAt = r.signal = r.plantBy = r.boltAt = 0
    r.yieldUntil = r.blockedAt = 0
    if ((r.activity === 'walk' || r.activity === 'run') && activity !== 'run') {
      // At double support the outgoing foot still carries the load.
      const transfer = 0.09 * (1 - r.stride)
      r.supportSide = Math.floor(r.phase / Math.PI - transfer) & 1 ? -1 : 1
      if (activity === 'hide') catchShoe(r, -r.supportSide)
    } else if (r.activity === 'hide' && (activity === 'walk' || activity === 'run')) {
      // Rise onto the forward ankle. The trailing foot swings away first.
      r.phase = (Math.ceil(r.phase / TAU) + (r.supportSide > 0 ? 0 : 0.5)) * TAU
    }
    r.previous = r.activity
    r.activity = activity
    r.age = 0
    if (activity === 'run' || activity === 'hide') this.activations[activity]++
    // Keep the impact vector in the resting pose, not as live momentum.
    if (activity === 'down' || activity === 'hide') r.speed = r.yawRate = 0
    if (activity === 'hide') r.vx = r.vy = r.vz = 0
  }

  private flee(r: Resident, x: number, z: number, seconds: number): void {
    if (r.activity === 'fall' || r.activity === 'down') return
    const { path, position } = r
    const tick = this.world.tick
    if (r.activity === 'walk' || (r.alarm < tick && r.wait < tick)) {
      // Direct danger takes precedence. For a broadside crossing, prefer
      // nearby cover; failing that choose the longer clear run.
      const projection = (position.x - x) * path.dx + (position.z - z) * path.dz
      const shelter = path.cover === 2 ? 1 : path.cover === 1 ? -1 : 0
      const bias = path.cover === 3 ? r.s - path.length / 2 : path.length / 2 - r.s
      r.sign = projection + shelter * 4 + clamp(bias * 0.35, -3, 3) + r.speed > 0 ? 1 : -1
      this.change(r, 'run')
    }
    r.alarm = Math.max(r.alarm, tick + seconds / STEP)
    r.zone.wake = Math.max(r.zone.wake, r.alarm)
  }

  // The first edge of a strike checks the next step. Repeated contacts
  // during one sweep must not keep restarting that hesitation; an imminent
  // collision, a broken floor or moving water always gets priority.
  private flinch(r: Resident, x: number, z: number, strength: number, rise = 0): void {
    const tick = this.world.tick
    if (r.wading || r.activity === 'down' || r.activity === 'fall' || tick <= r.shield) return
    if (tick < r.checkedUntil + 45 && strength < Math.abs(r.recoil) + 0.3) return
    r.focusUntil = 0
    r.recoil = this.attend(r, x - r.position.x, rise, z - r.position.z) * strength
    r.checkedUntil = tick + 4 + ((r.seed >>> 7) & 7) + Math.round(4 * strength)
  }

  private duck(r: Resident): void {
    if (r.activity !== 'hide') {
      const speed = Math.abs(r.speed)
      this.cloth.add(this.world, r, 0.41 + 0.045 * speed)
      if (speed > 2) this.soles.add(this.world, r, 0.32 + 0.08 * speed)
      this.change(r, 'hide')
    }
    r.wait = this.world.tick + 85 + (r.seed % 149)
    if (!r.responding) r.zone.wake = Math.max(r.zone.wake, r.wait)
  }

  private pressure(r: Resident): void {
    if (r.activity === 'down' || r.activity === 'fall') return
    const { draft, tick } = this.world
    const d = this.wind
    const force = draft?.sample(r.position, d) ?? 0
    if (force < 0.055) return
    const path = r.path
    const along = d.x * path.dx + d.z * path.dz
    const across = d.z * path.dx - d.x * path.dz
    const against = -(d.x * r.vx + d.z * r.vz)
    const exposed = force * (1 + against * 0.12 + Math.abs(across) * 0.35)
    const sheltered =
      (r.s < r.refuge + 0.8 && path.cover & 1) ||
      (path.length - r.s < r.refuge + 0.8 && path.cover & 2)
    // The light leading edge allows escape. Fold into the wind instead
    // when caught head-on, already sheltered, or overtaken by the core.
    if (r.activity === 'hide' || sheltered || exposed > 0.32 || force > 0.53) {
      if (r.activity !== 'hide') this.duck(r)
      r.wait = Math.max(r.wait, tick + 55)
      r.zone.wake = Math.max(r.zone.wake, r.wait)
    } else {
      this.flee(r, r.position.x - d.x * 14, r.position.z - d.z * 14, 2.5)
      if (Math.abs(along) > 0.55) r.sign = Math.sign(along)
      if (Math.abs(across) > 0.4) {
        r.sidestep = Math.sign(across) * path.width
        r.avoid = tick + 22
      }
    }
    // A front pushes the upper body downwind before the legs can oppose
    // it. Excite only the rising edge: a lingering dust sample isn't a
    // fresh blow every time this cell gets surveyed.
    if (force > r.peak) {
      const impulse = (force - r.peak) * (5.8 + 0.18 * (r.seed & 7))
      r.rateX += d.x * impulse
      r.rateZ += d.z * impulse
      r.peak = force
      if (force > 0.24)
        this.flinch(r, r.position.x - d.x, r.position.z - d.z, Math.min(1, 1.5 * force))
    }
  }

  // Translate the sample, not the street: test the actual upwind wall at
  // the person's position even when looking ahead along the storm track.
  private airflow(s: Readonly<Spout>, x: number, y: number, z: number, ahead: number): number {
    const v = this.wind
    const at = set(this.point, x - s.vx * ahead, y, z - s.vz * ahead)
    if (!sampleSpout(s, at, v)) return 0
    const speed2 = v.x * v.x + v.z * v.z
    if (speed2 < 5 ** 2) return 0
    const speed = Math.sqrt(speed2)
    const ray = this.sight
    set(ray.origin, x, y, z)
    set(ray.direction, -v.x / speed, 0, -v.z / speed)
    ray.range = 11
    if (!this.world.raycast(ray, this.screen, 'architecture') || this.screen.kind === 'water')
      return speed
    const lee = 0.14 + 0.86 * smoothstep(1, ray.range, this.screen.distance)
    v.x *= lee
    v.z *= lee
    return speed * lee
  }

  private squall(r: Resident, s: Readonly<Spout>): void {
    const { position: p, path } = r
    const { tick, terrain } = this.world
    const h = 0.56 * r.height
    // Both probes sample the same sheared slice. Reject only outside
    // its entire swept footprint, including the longest forecast lead.
    const rise = p.y + h - s.y, radius = 4 * s.radius
    if (Math.abs(p.x - s.x - s.shearX * rise) > radius + Math.abs(s.vx) * 3.8 ||
        Math.abs(p.z - s.z - s.shearZ * rise) > radius + Math.abs(s.vz) * 3.8) {
      r.loadX = r.loadZ = 0
      return
    }
    const now = this.airflow(s, p.x, p.y + h, p.z, 0)
    let load = 0
    if (now) {
      const x = this.wind.x - r.vx,
        z = this.wind.z - r.vz
      const speed2 = x * x + z * z
      load = WIND_LOAD * r.height * r.height * speed2
      const scale = speed2 ? Math.min(1, load / 0.46) / Math.sqrt(speed2) : 0
      r.loadX = x * scale
      r.loadZ = z * scale
    } else r.loadX = r.loadZ = 0

    // Don't compete with a car, an incoming slab, or an evacuation
    // already in progress. A runner can still lose standing balance.
    if (load > 0.3 + (r.seed & 7) * 0.009) {
      if (r.activity !== 'hide') this.duck(r)
    }
    if (r.activity !== 'walk') {
      if (now >= 9 && r.activity === 'hide') {
        r.wait = Math.max(r.wait, tick + 54)
        r.zone.wake = Math.max(r.zone.wake, r.wait)
      }
      return
    }
    if (r.avoid >= tick || r.shield >= tick) return
    const closing = (p.x - s.x) * s.vx + (p.z - s.z) * s.vz
    const lead = 2.8 + (r.seed % 11) * 0.1
    const soon = closing > 0 ? this.airflow(s, p.x, p.y + h, p.z, lead) : 0
    const danger = Math.max(now, soon)
    if (danger < 10 + (r.seed % 5)) return

    // Compare reachable ends and staying put. A surveyed screen is a
    // reason to try a longer run, never proof that the screen is still up.
    // Actual steps still have to pass every bearing, water and traffic test.
    let best = danger
    let direction = 0
    for (let sign = -1; sign <= 1; sign += 2) {
      const d = (sign > 0 ? path.length - r.s : r.s) - r.refuge
      if (d < 0.35) continue
      const x = p.x + sign * path.dx * d,
        z = p.z + sign * path.dz * d
      const y = r.floor ? path.y : terrain.height(x, z)
      const wind = this.airflow(s, x, y + h, z, soon > now ? lead : 0)
      const cost = wind + d * (path.cover & (sign > 0 ? 2 : 1) ? 0.08 : 0.23)
      if (cost < best) {
        best = cost
        direction = sign
      }
    }
    if (!direction) {
      this.duck(r)
      if (soon > now) {
        r.wait = Math.max(r.wait, tick + lead / STEP)
        r.zone.wake = Math.max(r.zone.wake, r.wait)
      }
      return
    }
    r.sign = direction
    this.change(r, 'run')
    r.alarm = tick + (lead + 1) / STEP
    r.zone.wake = Math.max(r.zone.wake, r.alarm)
  }

  private fall(r: Resident, vx: number, vy: number, vz: number): void {
    const airborne = r.activity === 'fall'
    r.pavingRevision = -1
    r.openY = NaN
    r.rubble = 0
    r.sidling = 0
    r.vx = clamp((airborne ? r.vx : 0) + vx, -16, 16)
    r.vy = airborne ? Math.min(14, r.vy + vy) : vy
    r.vz = clamp((airborne ? r.vz : 0) + vz, -16, 16)
    const c = Math.cos(r.yaw),
      s = Math.sin(r.yaw)
    const cross = vx * c + vz * s
    // Choose the roll at release. A wall arrest or turning past broadside
    // must not flip the torso 180 degrees in the middle of the fall.
    if (!airborne) {
      const along = vx * s - vz * c
      r.tumble = Math.abs(along) > 0.1 ? Math.sign(along) : r.supportSide
    }
    r.lean = clamp(r.lean - cross * 0.13, -1, 1)
    r.yawRate = clamp(r.yawRate * 0.52 + r.tumble * cross * 0.36, -4.5, 4.5)
    if (!airborne && r.activity !== 'down') this.cloth.add(this.world, r, 0.56)
    r.speed = 0
    this.change(r, 'fall')
    if (!r.responding) r.zone.wake = Math.max(r.zone.wake, this.world.tick + 2)
  }

  applyDamage(event: DamageEvent, _damage?: DamageSink): void {
    const { from, kind, amount, impulse } = event
    const to = event.to ?? from
    const force = Math.abs(impulse)
    if (!amount && !force && kind !== 'roar') return
    // Small secondary contacts are strictly local. A pressure front, burning
    // bay or pass of the beam also warns people outside the actual wound.
    const warning =
      kind === 'thermal'
        ? 12
        : kind === 'beam'
          ? 15
          : kind === 'blast'
            ? 24
            : kind === 'roar'
              ? 28
              : event.source === PLAYER_ID
                ? 22
                : amount + force > 32
                  ? 9
                  : 0
    const reach = Math.max(event.radius, event.endRadius) + warning + 1
    const x0 = Math.floor((Math.min(from.x, to.x) - reach) / CELL)
    const x1 = Math.floor((Math.max(from.x, to.x) + reach) / CELL)
    const z0 = Math.floor((Math.min(from.z, to.z) - reach) / CELL)
    const z1 = Math.floor((Math.max(from.z, to.z) + reach) / CELL)
    const lo = Math.min(from.y, to.y) - reach - 1,
      hi = Math.max(from.y, to.y) + reach
    for (let j = z0; j <= z1; j++) {
      for (let i = x0; i <= x1; i++) {
        const zone = this.zoneAt(i, j)
        if (!zone || zone.low > hi || zone.high < lo) continue
        for (let r = zone.head; r; r = r.next) {
          const p = r.position
          if (r.vanished || p.y < lo || p.y > hi || (r.activity === 'down' && !force)) continue
          const h = r.activity === 'down' ? 0.18 : r.activity === 'hide' ? 0.47 : r.height * 0.48
          const point = set(this.point, p.x, p.y + h, p.z)
          const d2 = segmentDistanceSq(from, to, point)
          if (d2 > reach * reach) continue
          const w = damageWeight(event, point, Math.min(h + 0.1, 0.8), this.impulse)
          const kick = force * w,
            dose = amount * w
          if ((warning || w) && kick <= 1.9) {
            const t = segmentT(from, to, point)
            const x = from.x + (to.x - from.x) * t,
              z = from.z + (to.z - from.z) * t
            // An abrupt wave coming straight down the route leaves no
            // time to pivot across its leading edge. Brace on the spot.
            if (
              !w &&
              r.activity === 'walk' &&
              (kind === 'roar' || kind === 'blast') &&
              (x - p.x) * r.vx + (z - p.z) * r.vz > 0
            ) {
              this.duck(r)
              this.afterFront(r, x - p.x, z - p.z)
            } else this.flee(r, x, z, 4 + (r.seed & 3))
            if (kind !== 'thermal') {
              const strength = w ? 1 : 1 - (0.69 * Math.sqrt(d2)) / reach
              this.flinch(r, x, z, strength, from.y + (to.y - from.y) * t - p.y - 0.86 * r.height)
            }
          }
          if (!w) continue
          const v = this.impulse
          if (kick > 1.9 && (r.activity !== 'down' || kick > 10)) {
            const scale = Math.min(13, 1.75 * Math.sqrt(kick)) / kick
            // The impulse vector already carries the sign, including suction.
            // Only a new horizontal blow can break contact with the ground.
            const lift = r.activity === 'fall' || v.y < -kick * 0.5 ? 0 : Math.min(4, kick * 0.24)
            if (r.activity !== 'fall') this.activations.shock++
            this.fall(r, v.x * scale, v.y * scale + lift, v.z * scale)
          } else if (r.activity !== 'down' && r.activity !== 'fall') {
            r.exposure += dose
            if (r.exposure > 5 || (kind === 'beam' && dose > 0.4)) {
              this.change(r, 'down')
              this.activations.contact++
            } else if (dose > 1) this.duck(r)
          }
        }
      }
    }
  }

  // Scatter one short flight into just the occupied strips it could reach.
  // The enclosing sphere is a warning margin, never a contact. A large
  // rolling assembly also has a visible fall zone beyond the leading edge;
  // a loose post or a lone deck can't alert an entire block.
  private forecast(
    { position, velocity, radius, id }: BodyView,
    gravity = GRAVITY,
    fringe = 0,
  ): void {
    this.sweep(position, velocity, radius, id, gravity, fringe, FORECAST)
  }

  // Sweep the worker's vertical segment against the three posed slabs of a
  // sliding load. The radius of a twelve-metre tank is not its rolling width.
  // Use relative metres per second so the ray parameter is arrival time.
  private loadTime(
    load: Chunk, r: Resident, x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
  ): number {
    const ray = this.probe
    const half = this.point, low = this.impulse
    ray.range = FORECAST
    for (let i = 0; i < 3; i++) {
      const a = load.axes[i]
      const k = i === 0 ? 'x' : i === 1 ? 'y' : 'z'
      ray.origin[k] = x * a.x + y * a.y + z * a.z
      ray.direction[k] = -(vx * a.x + vy * a.y + vz * a.z)
      half[k] = load.half[k] + Math.abs(a.y) * r.height * 0.5 + 0.34
      low[k] = -half[k]
    }
    const t = rayBox(ray, low, half)
    if (t !== Infinity) return t
    set(half, half.x + 1, half.y + 1, half.z + 1)
    set(low, -half.x, -half.y, -half.z)
    return rayBox(ray, low, half) === Infinity ? -1 : Infinity
  }

  private sweep(
    q: Readonly<V3>,
    v: Readonly<V3>,
    radius: number,
    id: number,
    gravity: number,
    fringe: number,
    horizon: number,
    load?: Chunk,
  ): void {
    const direct = radius + (load ? 1.34 : 0.95)
    const reach = direct + fringe
    const pad = reach + 5 * horizon // include the runner's own travel
    const left = Math.floor((q.x + Math.min(0, v.x * horizon) - pad) / CELL)
    const right = Math.floor((q.x + Math.max(0, v.x * horizon) + pad) / CELL)
    const front = Math.floor((q.z + Math.min(0, v.z * horizon) - pad) / CELL)
    const back = Math.floor((q.z + Math.max(0, v.z * horizon) + pad) / CELL)
    const vy = v.y - 0.5 * gravity * horizon
    const bottom = q.y + Math.min(0, vy * horizon) - reach
    const top = q.y + Math.max(0, v.y * horizon) + reach
    const tick = this.world.tick
    for (let j = front; j <= back; j++) {
      for (let i = left; i <= right; i++) {
        const zone = this.zoneAt(i, j)
        if (!zone || zone.low > top || zone.high < bottom) continue
        for (let r = zone.head; r; r = r.next) {
          const p = r.position
          if (
            p.y > top ||
            p.y + r.height < bottom ||
            r.activity === 'fall' ||
            r.activity === 'down' ||
            r.wading ||
            (r.activity === 'hide' && r.shield > tick + 20)
          )
            continue
          const x = p.x - q.x,
            y = p.y + r.height * 0.5 - q.y,
            z = p.z - q.z
          const vx = v.x - r.vx,
            vz = v.z - r.vz
          const closing = x * vx + y * vy + z * vz
          if (closing <= 0 && !fringe) continue
          // Closest point on the chord, then restore its ballistic rise.
          // A downward pass must actually reach this floor, not just its XZ.
          const speed2 = vx * vx + vy * vy + vz * vz
          const t = closing > 0 ? Math.min(horizon, closing / speed2) : 0
          const dy = Math.max(0, Math.abs(y - (v.y - 0.5 * gravity * t) * t) - r.height * 0.5)
          const miss = (x - vx * t) ** 2 + dy * dy + (z - vz * t) ** 2
          if (miss > reach * reach) continue
          const time = load ? this.loadTime(load, r, x, y, z, vx, vy, vz) :
            miss > direct * direct || !t
              ? FORECAST + miss / (reach * reach)
              : Math.max(0, t - Math.sqrt((direct * direct - miss) / speed2))
          if (time < 0 || (r.shield > tick + 20 && time > 0.32)) continue
          if (r.threatTick === tick && time >= r.threatTime) continue
          // Do not trace through a spatial index while it is visiting us,
          // or retain a borrowed body after the callback.
          r.threatTick = tick
          r.threatTime = time
          r.threatId = id
          r.threatX = q.x
          r.threatY = q.y
          r.threatZ = q.z
          if (load) zone.wake = Math.max(zone.wake, tick + SWEEP)
        }
      }
    }
  }

  // A freight car's enclosing sphere reaches well beyond the waiting line.
  // Look at the nearest part of the visible flank or approaching end, not
  // the centre of the consist. One sight probe on the ordinary traffic beat.
  private watchLine(r: Resident, rail: Railway): void {
    const { tick } = this.world
    const { position: p, path } = r
    let nearest: WagonView | undefined
    let best = Infinity
    let side = 0
    for (let i = 0; i < rail.cars.length; i++) {
      const car = rail.cars[i]
      if (!car.alive) continue
      const q = car.position
      const dx = p.x - q.x, dz = p.z - q.z
      if (Math.abs(dx) > 28 || Math.abs(dz) > 41 || Math.abs(p.y - q.y) > 4) continue
      const a = car.axes[2]
      const s = a.x * dx + a.z * dz
      const half = stock[car.role].length / 2
      const end = Math.abs(s) - half
      if (end > 0 && (s * car.speed <= 0 || end > 3 + Math.abs(car.speed) * 2.5)) continue
      const offset = end > 0
        ? dx + railX(q.z) - railX(p.z)
        : car.axes[0].x * dx + car.axes[0].z * dz
      const d = Math.abs(offset) - stock[car.role].width / 2
      if (d > 11 + (r.seed & 3)) continue
      const cost = d * d + Math.max(0, end) ** 2
      if (cost >= best) continue
      const u = clamp(s, 0.6 - half, half - 0.6)
      set(this.oncoming, q.x + a.x * u, q.y + a.y * u, q.z + a.z * u)
      best = cost
      nearest = car
      side = offset
    }
    const at = this.oncoming
    const gap = nearest ? Math.abs(side) - stock[nearest.role].width / 2 : Infinity
    if (gap > 2 && (r.signal || r.heard || tick < Math.abs(r.focusUntil) ||
        (Math.floor(tick / LOOK) + r.id) % (6 + ((r.seed >>> 7) & 7)))) return
    if (!nearest) {
      const c = rail.crossings[path.rail!]
      if (!c?.active || r.activity !== 'walk' || Math.abs(p.x - c.x) > 16) return
      // The warning may precede the train by many seconds. Look up only
      // if the mast is still there; the circuit can outlive the fittings.
      const sign = Math.sign(p.x - c.x)
      const x = c.x + sign * 6.8, z = c.z - sign * (c.half + 0.8)
      set(at, x, this.world.terrain.height(x, z) + 2.5, z)
      if (!this.visible(r, at.x, at.y, at.z) && this.screen.kind === 'prop' &&
          distanceSq(this.screen.point, at) < 0.25 ** 2)
        this.glance(r, at, 0, 24)
      return
    }
    if (!this.visible(r, at.x, at.y, at.z, nearest.id)) return
    if (!r.heard && !r.signal && tick > r.checkedUntil) this.glance(r, at, 0, -21 - (r.seed % 17))
    if (gap > 2 || Math.abs(nearest.speed) < 0.6) return

    // A close pass can check a step but cannot knock someone over. For
    // converging paths run towards the open side, never along a moving
    // wagon's length when a sideways escape exists on this ribbon.
    if (gap > 0.9 && side * r.vx >= 0) {
      if (tick > r.checkedUntil + 58)
        this.flinch(r, at.x, at.z, 0.53, at.y - p.y - r.height * 0.86)
      return
    }
    if (r.clearing) return
    this.flee(r, at.x, at.z, 1.7)
    if (Math.abs(path.dx) > 0.5) {
      if (Math.abs(side) > 0.55) r.sign = Math.sign(side * path.dx)
    } else {
      r.sidestep = (side * path.dz > 0 ? -1 : 1) * path.width
      r.avoid = tick + 25
    }
  }

  // Resolve the box before pedestrian following or endpoint braking. A
  // running alarm turns back on the approach. Inside, favour an ongoing
  // stride through the middle, but take the near exit if still short of it.
  private crossingRun(r: Resident, c: CrossingState, scan: boolean): number {
    const { path, position: p } = r
    const tick = this.world.tick
    const x = p.x - c.x
    const d = Math.abs(x)
    const closed = c.active || c.occupied || c.arm > 0
    if (closed && d < STOP_BAR) {
      // At first light each file notices on its own traffic scan. A
      // descending arm or occupied track leaves no margin for delay.
      if (!scan && !c.arm && !c.occupied && r.activity === 'walk') return Infinity
      r.turnAt = r.wait = 0
      if (!r.clearing) {
        const offset = x + railX(c.z) - railX(p.z)
        const far = Math.sign(path.dx * (offset + r.vx * 0.8)) || r.sign
        const end = path.x + (far > 0 ? path.dx * path.length : 0)
        r.sign = (end - c.x) * path.dx * far > 2.6 ? far : -far
        this.change(r, 'run', false)
        r.clearing = true
      }
      return Infinity
    }
    if (r.clearing) {
      r.clearing = false
      if (r.alarm < tick) this.change(r, 'walk')
    }
    if (!closed || x * r.sign * path.dx >= 0) return Infinity
    let room = (d - STOP_BAR - 0.24 - 0.09 * (r.seed & 7)) / Math.abs(path.dx)
    if (r.activity === 'run' && room < 1.75) {
      this.turnBack(r)
      r.sign *= -1
      return Infinity
    }
    const q = r.companion
    if (q && !q.vanished && q.sign === r.sign && q.wait >= tick && q.activity === 'walk') {
      const ahead = (q.s - r.s) * r.sign
      if (ahead > 0) room = Math.min(room, ahead - 0.82)
    }
    if (room <= 0.4 && !r.signal && tick > r.wait) this.turnBack(r, true)
    if (room <= 0.01) {
      r.wait = tick + 6 + ((r.seed >>> 3) & 15)
      r.speed = r.yawRate = 0
    }
    return Math.max(0, room)
  }

  // Stagger the actual posed hulls over the same sweep as flying rubble.
  // These are powered arcs, not ballistic flights. Limit tangent prediction
  // to half a second or twelve metres, whichever comes first. A limb isn't
  // masonry, so no architectural occluder is exempt from its line of sight.
  private approach(parts: Pilot['volumes'], offset: number): void {
    for (let i = offset; i < parts.length; i += SWEEP) {
      const { center, velocity: v, radius } = parts[i]
      const speed2 = v.x * v.x + v.y * v.y + v.z * v.z
      if (speed2 < 25) continue
      const horizon = speed2 > 24 ** 2 ? 12 / Math.sqrt(speed2) : 0.5
      this.sweep(center, v, radius, -1, 0, 0, horizon)
    }
  }

  private react(r: Resident): void {
    const { position: p, path } = r
    const tick = this.world.tick
    if (!this.visible(r, r.threatX, r.threatY, r.threatZ, r.threatId) &&
        !(r.threatId === -1 && this.screen.kind === 'player')) return
    const x = r.threatX - p.x,
      y = r.threatY - this.sight.origin.y,
      z = r.threatZ - p.z
    if (r.threatTime === Infinity) {
      // A witnessed pass outside the shoulders is not a strike. Check
      // one step without raising an alarm or feeding motion to the root.
      if (tick > r.checkedUntil + 45) this.flinch(r, r.threatX, r.threatZ, 0.78, y)
      return
    }
    r.focusUntil = 0
    const first = tick > r.shield
    const sign = this.attend(r, x, y, z)
    if (first) r.warningSide = sign
    r.shield = tick + 38
    r.heard = 0
    const sheltered =
      (r.s <= r.refuge + 0.36 && path.cover & 1) ||
      (path.length - r.s <= r.refuge + 0.36 && path.cover & 2)
    if (r.threatTime <= 0.32 || sheltered || (r.activity === 'hide' && (!first || r.age < 0.48))) {
      if (r.activity !== 'hide') {
        this.duck(r)
        if (!sheltered) this.afterFront(r, x, z)
      }
      r.wait = Math.max(r.wait, tick + 60)
      r.zone.wake = Math.max(r.zone.wake, r.wait)
      return
    }
    // A crouch in the open isn't cover. A new visible approach with
    // enough lead time can flush someone out of an earlier stop.
    if (r.activity === 'hide') r.alarm = r.wait = 0
    this.flee(r, r.threatX, r.threatZ, 3.2)
    if (!first) return
    // A new, head-on threat can reverse an earlier alarm. The ordinary
    // braking, bearing and column probes still have to accept every step.
    const along = x * path.dx + z * path.dz
    const across = z * path.dx - x * path.dz
    if (r.sign * along > 2 && Math.abs(along) > Math.abs(across)) r.sign *= -1
    if (r.avoid < tick && Math.abs(across) > 0.3) {
      r.sidestep = clamp(r.side - Math.sign(across) * 0.38, -path.width, path.width)
      r.avoid = tick + 29
    }
  }

  private parkedShard(shard: Chunk, clearance: Clearance): void {
    const { id } = shard
    const a = (this.imprints[id & (this.imprints.length - 1)] ??= new Imprint())
    if (a.id !== id || a.tick !== this.world.tick - 1) a.store(shard)
    a.tick = this.world.tick
    stamp(clearance.columns, a.x0, a.x1, a.z0, a.z1)
    this.raise(a.left, a.right, a.front, a.back, a.crown, true)
  }

  // Wreckage has finished moving for this tick. Bound all detached bodies,
  // including sleeping pieces, once for every neighbourhood and foot probe.
  // Expand by the entire inspection radius plus a margin at closed edges.
  private readonly enclose = (body: BodyView): void => {
    if (body.kind === 'debris') {
      const shard = body as Chunk
      const { id, sleeping } = shard
      if (sleeping) {
        this.settled[id & (this.settled.length - 1)] = id
        if (this.clearance) return this.parkedShard(shard, this.clearance)
      } else if ((this.world.tick + id) % SWEEP === 0) {
        const v = shard.velocity
        const speed2 = v.x * v.x + v.y * v.y + v.z * v.z
        if (shard.mass >= 1 && shard.material === 'steel' && speed2 > 1.5 ** 2)
          this.sweep(shard.position, v, shard.radius, id, shard.grounded ? 0 : shard.gravity, 0, FORECAST, shard)
        else if (speed2 > 2.5 ** 2 || v.y < -1) this.forecast(shard, shard.grounded ? 0 : shard.gravity)
      }
      // A single chip warrants a neighbourhood check, not headroom
      // rays for an entire block. Use its current posed envelope.
      const { position: p, extent: e } = shard
      const rx = e?.x ?? shard.radius, rz = e?.z ?? shard.radius
      if (this.clearance) mark(this.clearance.columns, p.x - rx, p.x + rx, p.z - rz, p.z + rz)
      this.ceiling(p, rx, e?.y ?? shard.radius, rz, sleeping)
      return
    }
    if (body.kind === 'structure' && 'fixed' in body && body.fixed) {
      // One live witness for all surveyed aisles in a complete rooted
      // building. Even a single lost plate puts it back on narrow probes.
      if (body instanceof Compound) {
        if (!body.topology && body.decks === body.grid.cells.length)
          this.intact[body.id & (this.intact.length - 1)] = body.id
        this.clearance?.wall(body)
      } else this.clearance?.moving(body)
      return
    }
    const { position: p, radius } = body
    if (body instanceof Compound) {
      if (!body.asleep && (this.world.tick + body.id) % SWEEP === 0) {
        const v = body.velocity, w = body.spin
        const speed2 = v.x * v.x + v.y * v.y + v.z * v.z
        const roll2 = (w.x * w.x + w.z * w.z) * radius ** 2
        if (speed2 + 0.25 * roll2 > 2 ** 2) {
          const fringe =
            v.y < -1 || roll2 > 4 ** 2
              ? Math.min(48, 1.3 * radius, 2.5 * Math.sqrt(body.decks))
              : 0
          this.forecast(body, body.hinged || body.knee ? 0 : GRAVITY, fringe)
        }
      }
      if (this.clearance) mark(this.clearance.columns, body.left, body.right, body.front, body.back)
    } else if (this.clearance)
      mark(this.clearance.columns, p.x - radius, p.x + radius, p.z - radius, p.z + radius)
    this.ceiling(p, radius, radius, radius, false)
  }

  private ceiling(p: Readonly<V3>, rx: number, ry: number, rz: number, parked: boolean): void {
    const ex = rx + MARGIN,
      ez = rz + MARGIN
    const left = Math.floor((p.x - ex) / CELL),
      right = Math.floor((p.x + ex) / CELL)
    const front = Math.floor((p.z - ez) / CELL),
      back = Math.floor((p.z + ez) / CELL)
    this.raise(left, right, front, back, p.y + ry + TOE, parked)
  }

  private raise(
    left: number, right: number, front: number, back: number, crown: number, parked: boolean,
  ): void {
    const top = crown + CLEARANCE
    if (left === right && front === back) {
      const k = tile(left, front)
      if (top > this.wreckage[k]) this.wreckage[k] = top
      if (parked && crown > this.parked[k]) this.parked[k] = crown
      return
    }
    for (let j = front; j <= back; j++) {
      for (let i = left; i <= right; i++) {
        const k = tile(i, j)
        if (top > this.wreckage[k]) this.wreckage[k] = top
        if (parked && crown > this.parked[k]) this.parked[k] = crown
      }
    }
  }

  private readonly obstacle = (body: BodyView): void => {
    const r = this.watching!
    if (body.kind === 'player' || (body.kind === 'structure' && 'fixed' in body && body.fixed))
      return
    if (r.inspect || distanceSq(this.point, body.position) > (body.radius + CLEARANCE) ** 2) return
    // Don't pay for continuous checks under every palm crown.
    if (body.kind === 'prop' && 'members' in body) {
      const p = r.position
      const members = body.members as readonly { lo: V3; hi: V3 }[]
      for (const { lo, hi } of members) {
        if (
          lo.y <= p.y + r.height + 0.4 &&
          hi.y >= p.y - 0.4 &&
          lo.x <= p.x + 1 &&
          hi.x >= p.x - 1 &&
          lo.z <= p.z + 1 &&
          hi.z >= p.z - 1
        ) {
          r.inspect = true
          break
        }
      }
    } else r.inspect = true
  }

  private readonly vehicle = (body: BodyView): void => {
    const r = this.watching!
    const p = r.position,
      q = body.position,
      v = body.velocity
    if (!r.inspect && distanceSq(this.point, q) <= (body.radius + CLEARANCE) ** 2) r.inspect = true
    if (v.x * v.x + v.z * v.z < 4 || Math.abs(p.y - q.y) > 3) return
    const x = p.x - q.x,
      z = p.z - q.z
    const vx = v.x - r.vx,
      vz = v.z - r.vz
    const speed2 = vx * vx + vz * vz
    const closing = x * vx + z * vz
    if (closing <= 0 || closing > 1.1 * speed2) return
    const across = x * vz - z * vx
    if (across * across > 5.5 ** 2 * speed2) return
    // One sight line after the traffic index releases its borrowed view.
    // Prefer the closest pass, not whichever body the index visits last.
    const miss = across * across / speed2
    if (miss >= this.miss) return
    this.miss = miss
    this.carId = body.id
    copy(q, this.oncoming)
  }

  // Only surveyed foot positions reach this test. The column ignores
  // terrain; the live tread and waterline are checked separately.
  private obstructed(
    r: Resident,
    x: number,
    y: number,
    z: number,
    mode = this.clearance?.query(x, z, y + TOE, y + r.height, r.path) ?? Column.All,
  ): boolean {
    if (mode === Column.Clear) return false
    const ray = this.column
    set(ray.origin, x, y + TOE, z)
    ray.range = r.height - TOE
    ray.ignoreDebris = y + TOE > this.wreckage[tile(Math.floor(x / CELL), Math.floor(z / CELL))]
    return this.world.raycast(ray, this.hit, mode === Column.Architecture ? 'architecture' : undefined)
  }

  // Only a complete surveyed plate above the entire wreckage envelope.
  // Never cache a borrowed body, a bearing from last tick or a fall landing.
  private fixedDeck(r: Resident, x: number, z: number): boolean {
    const site = r.site
    return (
      !!site &&
      r.activity !== 'fall' &&
      r.floor === r.path.floor &&
      this.intact[site.id & (this.intact.length - 1)] === site.id &&
      r.path.y > this.wreckage[tile(Math.floor(x / CELL), Math.floor(z / CELL))]
    )
  }

  private footing(
    r: Resident,
    x: number,
    z: number,
    y: number,
    run: number,
    grade = r.grade,
  ): number {
    const { terrain, structures } = this.world
    const next = r.floor
      ? this.fixedDeck(r, x, z)
        ? r.path.y
        : structures.bearingHeight(x, z, y + 0.3)
      : this.tread(r, x, z)
    if (Math.abs(next - y) > RISE) return -Infinity
    if (r.floor && Math.abs(next - r.path.y) > RISE) return -Infinity
    if (!r.floor && run && Math.abs(this.grade - grade) > GRADE * run) return -Infinity
    // A bore can climb above the old tide. Conversely a dry cut below it
    // is still passable. Apply the same depth limit to a shove, braking
    // step or flinch as to a deliberate retreat.
    const flow = this.surge
    this.stepDepth = 0
    if (next < (flow?.high ?? this.waterCeiling)) {
      const level = flow ? flow.level(x, z) : terrain.water(x, z)
      if (level > next) {
        if (!r.wading || level - next > this.wet.level - r.position.y + 0.12) return -Infinity
        this.stepDepth = level - next
      }
    }
    return next
  }

  // Test the planted foot and its clearance on their own grades. Keep
  // the planted grade, not the forward probe, for next tick's slope.
  private plant(
    r: Resident,
    s: number,
    side: number,
    step: number,
    travel: number,
    inspect: boolean,
  ): number {
    const { path } = r
    const x = path.x + path.dx * s - path.dz * side
    const z = path.z + path.dz * s + path.dx * side
    const next = this.footing(r, x, z, r.position.y, travel)
    if (next === -Infinity) return -Infinity
    if (inspect) {
      if (this.obstructed(r, x, next, z)) return -Infinity
      // The shoulder follows the accepted diagonal, not the road tangent.
      // A pure sidestep still needs room; don't inspect beyond the strip.
      const cross = side - r.side
      const ahead = step > 0 ? path.length - s : s
      if (travel && (!step || ahead > 0.24)) {
        const scale = 0.16 / travel
        const ds = step * scale
        const dl = clamp(side + cross * scale, -path.width, path.width) - side
        const ax = x + path.dx * ds - path.dz * dl,
          az = z + path.dz * ds + path.dx * dl
        const grade = this.grade
        const ay = this.footing(r, ax, az, next, cross ? Math.sqrt(ds * ds + dl * dl) : 0.16, grade)
        if (ay === -Infinity || this.obstructed(r, ax, ay, az)) return -Infinity
        this.grade = grade
      }
    }
    set(this.point, x, next, z)
    return next
  }

  // Count actual contact episodes, not samples. The sole clears at a lower
  // depth than it enters, whether the water drains or the wearer escapes.
  private inundation(r: Resident, depth: number): void {
    if (r.wading) {
      if (depth < TOE) {
        r.wading = false
        r.sidling = 0
        this.activations.cleared++
      }
    } else if (depth >= WADE) {
      r.wading = r.responding = true
      this.activations.inundated++
    }
  }

  // Compare only reachable places on the same ribbon. A rising pavement
  // can emerge before the end; a gap in a gallery cuts off everything past it.
  private escape(r: Resident, sign: number, depth: number, along: number, side = false): number {
    const { path, position: p } = r
    const limit = side
      ? path.width - sign * r.side
      : Math.min(2.8, (sign > 0 ? path.length - r.s : r.s) - 0.06)
    if (limit < 0.14) return -Infinity
    const ease = side ? 0 : 0.025 + 0.015 * clamp(sign * along, -2, 2)
    const dx = sign * (side ? -path.dz : path.dx)
    const dz = sign * (side ? path.dx : path.dz)
    let y = p.y,
      grade = r.grade,
      best = -Infinity
    for (let d = 0; d < limit;) {
      const run = Math.min(limit - d, d ? 0.4 : 0.16)
      d += run
      const x = p.x + dx * d,
        z = p.z + dz * d
      y = this.footing(r, x, z, y, run, grade)
      if (y === -Infinity || this.obstructed(r, x, y, z)) break
      grade = this.grade
      best = Math.max(best, depth - this.stepDepth + 0.4 * (y - p.y) + ease * d)
      if (this.stepDepth < TOE) break
    }
    return best
  }

  // Test the load on planted feet, not the runner's own speed through quiet
  // water. Once footing goes, only relative drag can supply horizontal impulse.
  private swept(r: Resident, depth: number): boolean {
    if (depth < 0.1) return false
    const { vx, vz } = this.wet
    const load = DRAG * Math.min(depth, r.height) * (vx * vx + vz * vz)
    return load > 0.52 * MASS * GRAVITY * Math.max(0, 1 - depth / r.height)
  }

  private drift(r: Resident, depth: number): void {
    const p = r.position
    const dx = this.wet.vx - r.vx,
      dz = this.wet.vz - r.vz
    const drag = DRAG * Math.min(depth, r.height) * Math.sqrt(dx * dx + dz * dz) * STEP
    if (drag > 0) {
      const scale = MASS * (drag / (MASS + drag))
      const jx = dx * scale,
        jz = dz * scale
      const work = jx * r.vx + jz * r.vz + (jx * jx + jz * jz) / (2 * MASS)
      const accepted = this.surge!.exchange(p.x, p.z, jx, jz, work) / MASS
      r.vx += accepted * jx
      r.vz += accepted * jz
    }
    // A tumbling body draws less than a standing one. Integrate buoyancy
    // and vertical drag, never teleport the root to a passing crest.
    const immersed = Math.min(1, depth / (0.3 * r.height))
    r.vy = (r.vy + 1.1 * immersed * GRAVITY * STEP) / (1 + immersed * Math.abs(r.vy) * STEP)
  }

  // A moving solid can arrive over someone already standing still. Find the
  // nearest edge of that same solid along the surveyed ribbon; never escape
  // through a second wall, across a missing floor or over the kerb.
  private exit(r: Resident, along: number, across: number, id: number, limit: number): number {
    const { path, position: p } = r
    let y = p.y
    let first = y
    let grade = r.grade,
      firstGrade = grade
    for (let d = 0.14; d < limit; d += 0.14) {
      const s = r.s + along * d,
        side = r.side + across * d
      if (s < 0 || s > path.length || Math.abs(side) > path.width) break
      const x = path.x + path.dx * s - path.dz * side
      const z = path.z + path.dz * s + path.dx * side
      y = this.footing(r, x, z, y, 0.14, grade)
      if (y === -Infinity) break
      grade = this.grade
      if (d === 0.14) {
        first = y
        firstGrade = grade
      }
      if (!this.obstructed(r, x, y, z)) {
        // Only a strictly shorter escape reaches here. Its first probe
        // is exactly the one step displace will take, not the exit grade.
        this.shoveHeight = first
        this.shoveGrade = firstGrade
        return d
      }
      if (this.hit.id !== id) break
    }
    return Infinity
  }

  private displace(r: Resident): void {
    const { path, position: p } = r
    const { id, velocity: v } = this.hit
    const push = v.x * path.dx + v.z * path.dz
    let along = Math.abs(push) > 0.1 ? Math.sign(push) : -r.sign
    let across = 0
    let best = this.exit(r, along, 0, id, Infinity)
    const back = this.exit(r, -along, 0, id, best)
    if (back < best) {
      along *= -1
      best = back
    }
    for (let side = -1; side <= 1; side += 2) {
      const gap = this.exit(r, 0, side, id, best)
      if (gap < best) {
        best = gap
        along = 0
        across = side
      }
    }
    r.speed = r.vx = r.vy = r.vz = 0
    if (best === Infinity) return
    // Resolve at most one short shove in a tick, not a jump to the far side.
    r.s += along * 0.14
    r.side += across * 0.14
    const x = path.x + path.dx * r.s - path.dz * r.side
    const z = path.z + path.dz * r.s + path.dx * r.side
    r.vx = (x - p.x) / STEP
    r.vy = r.floor ? 0 : (this.shoveGrade - r.grade) / STEP
    r.vz = (z - p.z) / STEP
    r.grade = this.shoveGrade
    set(p, x, this.shoveHeight, z)
    r.openY = NaN
    this.replant(r)
    r.pavingRevision = r.floor ? -1 : this.bedRevision
    if (along) r.sign = along
    if (across) r.lane = r.side
    r.inspect = true
    r.wait = this.world.tick + 18
    // A distant zone normally advances just once per half second. Finish the
    // shove at simulation rate even when the wreck is outside the view.
    r.zone.wake = Math.max(r.zone.wake, this.world.tick + 2)
  }

  // BearingHeight covers settled building slabs, not loose chunks. Only
  // accept an upward face actually crossed on the way down. A car, water
  // surface or passing shard is not a new floor.
  private rubbleTop(p: V3, from: number, to: number): number {
    if (to > this.parked[tile(Math.floor(p.x / CELL), Math.floor(p.z / CELL))]) return -Infinity
    const ray = this.probe
    set(ray.origin, p.x, from + TOE, p.z)
    set(ray.direction, 0, -1, 0)
    ray.range = from + TOE - to
    ray.ignore = TERRAIN_ID
    const hit = this.hit
    const found = this.world.raycast(ray, hit)
    ray.ignore = -1
    if (!found || hit.kind !== 'debris' || hit.distance === 0 || hit.normal.y < 0.6)
      return -Infinity
    const v = hit.velocity
    return v.x || v.y || v.z ? -Infinity : hit.point.y
  }

  // Only the surveyed plate can pull the reflex towards a slipping tread.
  // A bearer changes ID on fracture; building + grid address survive it.
  // Never bind the ballistic root to the moving body or borrow its velocity.
  private release(r: Resident): void {
    const b = r.site!
    const c = Math.cos(b.yaw),
      s = Math.sin(b.yaw)
    const x = r.position.x - b.x,
      z = r.position.z - b.z
    r.localX = c * x + s * z
    r.localZ = c * z - s * x
    const i = Math.floor(r.localX / BAY + b.baysX / 2)
    const j = Math.floor(r.localZ / BAY + b.baysZ / 2)
    if (i >= 0 && i < b.baysX && j >= 0 && j < b.baysZ)
      r.part = i + b.baysX * (j + b.baysZ * (r.floor - 1))
  }

  private readonly follow = (body: BodyView): void => {
    const r = this.watching!
    if (!(body instanceof Compound) || body.grid.spec !== r.site) return
    const cell = body.grid.cells[r.part]
    if (!cell.slab || cell.owner !== body.id) return
    const a = body.world(set(this.point, r.localX, cell.y, r.localZ), this.point)
    const p = r.position
    const dx = a.x - p.x,
      dz = a.z - p.z
    r.tread = (a.y - p.y) / r.height
    r.catchWeight =
      (1 - smoothstep(0.08, 0.52, Math.abs(a.y - p.y))) *
      (1 - smoothstep(0.02, 0.55, dx * dx + dz * dz))
    r.slip = clamp(4 * (dx * Math.cos(r.yaw) + dz * Math.sin(r.yaw)), -1, 1)
  }

  // Shared with the rear stair bay in the facade. Look and reach only
  // towards an intact landing in front of this run, never route across it.
  private landing(r: Resident, b: BuildingSpec): number {
    const ix = stairIndex(b)
    if (
      ix < 0 ||
      b.style === 'bridge' ||
      b.style === 'plant' ||
      b.style === 'hall' ||
      b.style === 'station' ||
      b.style === 'gantry'
    )
      return 0
    const c = Math.cos(b.yaw),
      s = Math.sin(b.yaw)
    const u = (ix + 0.5 - b.baysX / 2) * BAY,
      v = ((b.baysZ - 1) * BAY) / 2
    const x = b.x + c * u - s * v,
      z = b.z + s * u + c * v
    const dx = x - r.position.x,
      dz = z - r.position.z
    const d2 = dx * dx + dz * dz
    if (d2 > 81 || r.sign * (dx * r.path.dx + dz * r.path.dz) < -0.8) return 0
    const y = this.decks.bearingHeight(x, z, r.path.y + TOE, this.bearing)
    if (this.bearing.bearingId !== b.id || Math.abs(y - r.path.y) > TOE) return 0
    const side = r.sign * (dz * r.path.dx - dx * r.path.dz)
    return (side < 0 ? -1 : 1) * (1 - smoothstep(4, 81, d2))
  }

  private airborne(r: Resident): void {
    const { terrain, structures } = this.world
    const p = r.position
    const flow = this.surge
    const immersed =
      flow && p.y < flow.high && flow.sample(p.x, p.z, this.wet) && this.wet.level > p.y
    if (immersed) this.drift(r, this.wet.level - p.y)
    r.yaw += r.yawRate * STEP
    r.yawRate *= 0.979
    r.lean *= 0.965
    const d = Math.sqrt(r.vx * r.vx + r.vz * r.vz)
    if (d > 0.01) {
      const ray = this.probe
      set(ray.origin, p.x, p.y + 0.56, p.z)
      set(ray.direction, r.vx / d, 0, r.vz / d)
      ray.range = d * STEP + 0.15
      let blocked = this.world.raycast(ray, this.hit)
      if (blocked && flow && this.hit.kind === 'water') {
        // The sloping surface is not a solid. Check behind it for a wall.
        ray.ignore = TERRAIN_ID
        blocked =
          this.world.raycast(ray, this.hit) ||
          terrain.height(p.x + r.vx * STEP, p.z + r.vz * STEP) > ray.origin.y
        ray.ignore = -1
      }
      if (blocked) {
        r.vx = r.vz = 0
      } else {
        p.x += r.vx * STEP
        p.z += r.vz * STEP
        r.vx *= 0.992
        r.vz *= 0.992
      }
      if (terrain instanceof CraterField) {
        const g = terrain.grid
        if (
          p.x < g.x ||
          p.z < g.z ||
          p.x > g.x + (g.cols - 1) * g.step ||
          p.z > g.z + (g.rows - 1) * g.step
        ) {
          r.vanished = true
          this.change(r, 'down')
          return
        }
      }
    }
    const from = p.y
    p.y += STEP * (r.vy - 0.5 * GRAVITY * STEP)
    r.vy -= GRAVITY * STEP
    if (r.part >= 0) {
      r.catchWeight = 0
      if (r.age < 0.55) {
        this.watching = r
        this.decks.nearby?.(p, 1, this.follow)
        this.watching = null
      }
      if (!r.catchWeight) r.part = -1
    }
    const slab = structures.bearingHeight(p.x, p.z, from + 0.06, this.bearing)
    const ground = p.y > this.groundCeiling ? -Infinity : this.paving(r.path, p.x, p.z)
    const bed = Math.max(ground, slab)
    const rubble =
      p.y < from && from > bed ? this.rubbleTop(p, from, Math.max(p.y, bed)) : -Infinity
    const support = Math.max(bed, rubble)
    if (p.y > support && p.y > (flow ? flow.high : this.waterCeiling)) {
      if (r.wading) this.inundation(r, 0)
      return
    }
    this.touchdown(r, immersed, d, ground, rubble, bed, support)
  }

  private touchdown(
    r: Resident,
    immersed: boolean | undefined,
    d: number,
    ground: number,
    rubble: number,
    bed: number,
    support: number,
  ): void {
    const { terrain, effects, tick } = this.world
    const p = r.position
    const flow = this.surge
    const disturbed = flow && flow.sample(p.x, p.z, this.wet)
    const water = disturbed ? this.wet.level : flow ? flow.level(p.x, p.z) : terrain.water(p.x, p.z)
    const y = disturbed ? support : Math.max(support, water)
    const flooded = water > y
    if (flooded || r.wading) this.inundation(r, flooded ? water - Math.max(p.y, y) : 0)
    if (flooded && !immersed && p.y <= water)
      effects.burst('splash', set(this.point, p.x, water, p.z), 0.14)
    if (p.y > y) return
    p.y = y
    if (flooded) {
      const depth = water - y
      const friction = 0.38 * GRAVITY * Math.max(0, 1 - depth / (0.3 * r.height))
      const keep = d > 0 ? Math.max(0, 1 - (friction * STEP) / d) : 0
      r.vx *= keep
      r.vz *= keep
      if (r.vy > -4.5 && (d * keep > 0.35 || this.swept(r, depth) || r.age < 0.35)) {
        r.vy = 0
        return
      }
    } else if (!disturbed && water > support) {
      effects.burst('splash', p, 0.14)
      r.vanished = true
    } else if (r.vy < -6 && tick >= this.nextDust) {
      effects.burst('dust', p, 0.12)
      this.nextDust = tick + 9
    }
    this.activations.impact++
    r.rubble = rubble > bed && !r.vanished ? this.hit.id : 0
    r.floor =
      y <= ground + 0.1 || r.rubble || r.vanished
        ? 0
        : Math.max(1, Math.round((y - r.path.y) / STOREY) + r.path.floor)
    r.part = -1
    r.catchWeight = r.slip = 0
    if (!r.floor || r.path.floor !== r.floor || r.site?.id !== this.bearing.bearingId)
      r.site = undefined
    if (!r.vanished && r.previous !== 'down') {
      this.soles.add(this.world, r, Math.min(0.7, 0.32 - r.vy * 0.055))
      // Only a small stumble back onto the same usable strip can be
      // recovered from. Never project someone back up to a lost deck.
      const path = r.path
      if (!r.rubble && d * d + r.vy * r.vy < 4.5 ** 2 && r.floor === path.floor) {
        const x = p.x - path.x,
          z = p.z - path.z
        const s = x * path.dx + z * path.dz
        const side = z * path.dx - x * path.dz
        if (
          s >= 0 &&
          s <= path.length &&
          Math.abs(side) <= path.width &&
          (!r.floor || Math.abs(path.y - y) < RISE) &&
          this.footing(r, p.x, p.z, y, 0) !== -Infinity &&
          !this.obstructed(r, p.x, y, p.z)
        ) {
          r.s = s
          r.side = side
          this.replant(r)
          this.duck(r)
          return
        }
      }
    }
    this.change(r, 'down')
  }

  // Return water over the sole, or a negative depth if support failed.
  // Even on alarm, a clear column above an unchanged bed cannot contain
  // a new bearing. Never extend that exemption to the proposed next step.
  private support(r: Resident, continuous: boolean): number {
    const { structures, terrain, tick } = this.world
    const p = r.position,
      path = r.path
    // Even on a wet or freshly cut street the horizontal mask rules out
    // every slab. Only the grade and immersion still need live samples.
    const street = !r.floor && (
      (r.activity !== 'down' && r.alarm < tick) ||
      this.clearance?.query(p.x, p.z, p.y, p.y + 0.34, path) === Column.Clear
    )
    if (
      street &&
      r.pavingRevision === this.bedRevision &&
      this.bedRevision >= 0 &&
      r.activity !== 'down' &&
      !r.rubble &&
      !r.wading &&
      p.y >= this.dryAbove
    )
      return 0
    // Check the live column, not the original building health or a saved
    // floor address. Even someone already prone must fall with a second cut.
    let y = -Infinity
    if (r.floor && r.activity !== 'down' && this.fixedDeck(r, p.x, p.z)) {
      y = path.y
      if (y === p.y && y > this.groundCeiling && y >= this.dryAbove && !r.wading) return 0
      this.bearing.bearingId = r.site!.id
    } else if (!street)
      y = structures.bearingHeight(p.x, p.z, p.y + 0.34, this.bearing)
    // Only a planted foot on the unchanged bed can reuse its exact grade.
    // A slab may replace it at any time; water is checked independently.
    if (r.rubble) {
      if (continuous && this.settled[r.rubble & (this.settled.length - 1)] === r.rubble) {
        if (y > p.y) r.rubble = 0
        else y = p.y
      } else {
        const top = this.rubbleTop(p, p.y, p.y - TOE)
        r.rubble = top > y ? this.hit.id : 0
        y = Math.max(y, top)
        r.pavingRevision = -1
      }
    }
    const since = r.pavingRevision
    if (
      (y === -Infinity || r.rubble) &&
      since >= 0 &&
      (since === this.bedRevision ||
        (terrain instanceof CraterField && !terrain.bedChanged(since, p, p)))
    ) {
      y = p.y
      r.pavingRevision = this.bedRevision
    } else if (y <= this.groundCeiling) {
      const grade = this.paving(path, p.x, p.z)
      if (grade > y) r.rubble = 0
      y = Math.max(grade, y)
      r.grade = this.grade
      r.pavingRevision = y === grade || r.rubble ? this.bedRevision : -1
    } else r.pavingRevision = -1
    const flow = this.surge
    const disturbed = flow && y < flow.high && flow.sample(p.x, p.z, this.wet)
    if (
      y < p.y - 0.34 ||
      (!disturbed &&
        y < this.waterCeiling &&
        (flow ? flow.level(p.x, p.z) : terrain.water(p.x, p.z)) > y)
    ) {
      this.activations.support++
      if (r.site && r.activity !== 'down') this.release(r)
      if (r.activity === 'down') this.fall(r, 0, 0, 0)
      else this.fall(r, r.vx, r.vy, r.vz)
      this.airborne(r)
      return -1
    }
    if (r.site && r.site.id !== this.bearing.bearingId) r.site = undefined
    if (y > p.y + 0.65) this.change(r, 'down')
    p.y = y
    const depth = disturbed ? Math.max(0, this.wet.level - y) : 0
    if (depth >= WADE || r.wading) this.inundation(r, depth)
    if (r.wading && this.swept(r, depth)) {
      const prone = r.activity === 'down'
      this.activations.swept++
      this.world.effects.burst('splash', set(this.point, p.x, this.wet.level, p.z), 0.14)
      this.fall(r, prone ? 0 : r.vx, prone ? 0 : r.vy, prone ? 0 : r.vz)
      this.airborne(r)
      return -1
    }
    return depth
  }

  // A dry shoe can still see a bore coming. Look along one axis of the
  // walkway per survey; require a real, converging flow above this tread.
  // This turns the head and checks the step, never supplies a water impulse.
  private watchWater(r: Resident, flow: Hydraulics): void {
    const { position: p, path } = r
    const across = (this.world.tick + r.id) & LOOK
    const dx = across ? -path.dz : path.dx, dz = across ? path.dx : path.dz
    const water = this.wet
    for (let side = -1; side <= 1; side += 2) {
      const x = p.x + side * dx * 2.4, z = p.z + side * dz * 2.4
      if (!flow.sample(x, z, water) || water.level < p.y + 0.12) continue
      const closing = -side * (dx * water.vx + dz * water.vz)
      if (closing < 1.1) continue
      const ray = this.sight
      set(ray.origin, p.x, p.y + 0.75, p.z)
      set(ray.direction, side * dx, 0, side * dz)
      ray.range = 2.4
      if (this.world.raycast(ray, this.screen, 'architecture')) continue
      this.flinch(r, x, z, Math.min(0.84, 0.39 + 0.12 * closing), water.level - p.y - 1.4)
      return
    }
  }

  private update(r: Resident, near: boolean): void {
    const { player, tick } = this.world
    const continuous = r.stepped === tick - 1
    const scan = !continuous || (tick + r.id) % LOOK === 0
    const before = r.age
    r.age += (r.age ? tick - Math.max(0, r.stepped) : 1) * STEP
    r.stepped = tick
    if (r.activity === 'fall') {
      this.airborne(r)
      return
    }
    const wading = r.wading
    const depth = this.support(r, continuous)
    if (depth < 0 || r.activity === 'down') return
    if (r.activity === 'hide' && before < 0.41 && r.previous !== 'fall')
      gather(r, this.world.terrain, before)
    if (r.peak) {
      // Damped body angle in world axes (14 rad/s, damping ratio 0.46).
      // A turned runner and a crouching witness feel the same passing wave.
      r.rateX -= STEP * (196 * r.waveX + 13 * r.rateX)
      r.rateZ -= STEP * (196 * r.waveZ + 13 * r.rateZ)
      r.waveX += STEP * r.rateX
      r.waveZ += STEP * r.rateZ
      r.peak *= 0.93
      if (r.peak < 0.002) r.peak = r.waveX = r.waveZ = r.rateX = r.rateZ = 0
    }
    const p = r.position,
      y = p.y,
      path = r.path
    const spout = this.world.spout
    if (scan && spout?.speed && !r.wading) this.squall(r, spout)
    if (r.loadX || r.loadZ || r.gustX || r.gustZ) {
      if (!spout?.speed || r.wading) r.loadX = r.loadZ = 0
      // The centre of mass follows pressure with a delay. Keep this in
      // world axes so turning around never flips the direction of a gust.
      r.gustX += 0.18 * (r.loadX - r.gustX)
      r.gustZ += 0.18 * (r.loadZ - r.gustZ)
      if (!r.loadX && !r.loadZ && Math.abs(r.gustX) + Math.abs(r.gustZ) < 0.003)
        r.gustX = r.gustZ = 0
    }
    if (r.lean) r.lean *= 0.91
    if (r.thrust) r.thrust = decay(r.thrust, 0.8, 0.002)
    if (r.beckon) r.beckon = decay(r.beckon, 0.86, 0.002)
    if (r.signal) {
      if (tick <= Math.abs(r.signal)) r.beckon += Math.sign(r.signal) * 0.14
      else if (!r.beckon) r.signal = 0
    }
    if (r.squeeze) r.squeeze = decay(r.squeeze, 0.83, 0.008)
    if (r.activity === 'hide' || (r.activity === 'walk' && r.wait > tick)) r.vx = r.vy = r.vz = 0
    if (near && scan) {
      this.survey(r)
      if (!r.floor && !r.wading && !r.heard && this.surge && y + 0.12 < this.surge.high &&
          tick > r.shield && tick > r.checkedUntil + 45)
        this.watchWater(r, this.surge)
    }
    if (near && !r.wading && r.threatTick === tick) this.react(r)
    if (r.focusUntil || r.attention) {
      if (tick > Math.abs(r.focusUntil) || r.wading || r.heard || tick <= r.shield)
        r.focusUntil = 0
      if (r.focusUntil) r.attention += 0.19 * (Math.sign(r.focusUntil) - r.attention)
      else r.attention = decay(r.attention, 0.81, 0.005)
    }
    const checked = tick <= r.checkedUntil && tick > r.shield && !r.wading
    if (r.shield >= tick) r.startle += (r.warningSide - r.startle) * 0.22
    else if (checked) r.startle += (r.recoil - r.startle) * (0.2 + 0.04 * (r.seed & 7))
    // A direct brace need not start a running alarm. Keep probing the
    // overhead clearance while the incoming object closes on the crouch.
    const survey =
      !near || r.inspect || r.alarm >= tick || r.shield >= tick || r.wading || r.activity === 'hide'
    // Only movers can request an unscheduled inspection or close a
    // previously open column. Leave the three fixed masks cold otherwise.
    const mode = this.clearance?.query(p.x, p.z, y + TOE, y + r.height, path, survey && r.openY !== y)
    const inspect = survey || mode === Column.Mobile
    if (
      inspect &&
      mode !== Column.Clear &&
      this.obstructed(r, p.x, y, p.z, mode) &&
      this.hit.kind !== 'player'
    ) {
      const v = this.hit.velocity
      const high = this.hit.distance + TOE > CROUCH
      const moving = v.x * v.x + v.z * v.z > 12
      const freight = moving && (this.hit.kind === 'train' ||
        (this.hit.kind === 'debris' && this.hit.mass >= 1))
      if (high && (!freight || r.activity === 'hide')) {
        if (r.activity !== 'hide') this.duck(r)
      } else if (freight || (this.hit.kind === 'car' && moving)) {
        this.activations.contact++
        this.fall(r, v.x * 0.57, 1.8, v.z * 0.57)
      } else this.displace(r)
      return
    }
    if (inspect && (mode === Column.Architecture || mode === Column.All)) r.openY = y
    if (!near) return
    if (this.pilot) {
      const rival = this.world.rival
      let fighter = player
      const dx = p.x - player.position.x,
        dz = p.z - player.position.z
      let distance = dx * dx + dz * dz
      if (rival) {
        const x = p.x - rival.player.position.x,
          z = p.z - rival.player.position.z
        if (x * x + z * z < distance) {
          distance = x * x + z * z
          fighter = rival.player
        }
      }
      // The contact column, unlike the notice radius, follows the pose.
      if (mode === Column.Mobile || (mode === undefined && distance < 91 ** 2)) {
        const ray = this.probe
        set(ray.origin, p.x, p.y + 0.025, p.z)
        set(ray.direction, 0, 1, 0)
        ray.range = r.activity === 'hide' ? CROUCH : r.height
        this.hit.distance = ray.range
        this.hit.id = -1
        ;(rival ?? this.pilot).trace(ray, this.hit)
        if (this.hit.id !== -1) {
          this.activations.contact++
          this.change(r, 'down')
          return
        }
      }
      if (distance < 91 ** 2) {
        const notice = (path.place === 'room' ? 31 : 61) + (r.seed % 30)
        if (distance < notice * notice && tick > 6 + (r.seed % 43) && fighter.hp > 0) {
          if (r.activity === 'walk') {
            const head = fighter.mouth
            if (this.visible(r, head.x, head.y, head.z) || this.screen.kind === 'player')
              this.flinch(r, head.x, head.z, 0.6, head.y - p.y - 0.86 * r.height)
          }
          this.flee(r, fighter.position.x, fighter.position.z, 2.8)
        }
      }
    }
    if (r.heard) {
      const until = Math.abs(r.heard) - tick
      r.startle = r.warningSide * smoothstep(9, 0, until)
      if (until <= 0) {
        if (r.activity === 'hide') this.breakCover(r, tick, r.companion)
        else if (r.heard > 0 && !r.wading) this.flee(r, r.sourceX, r.sourceZ, 1.8)
        r.heard = 0
      }
    } else if (r.startle && tick > r.shield && !checked) {
      r.startle = decay(r.startle, 0.9, 0.01)
    }
    let mobility = 1
    if (r.wading) {
      const arrival = !wading
      const along = this.wet.vx * path.dx + this.wet.vz * path.dz
      const across = this.wet.vz * path.dx - this.wet.vx * path.dz
      r.alarm = Math.max(r.alarm, tick + 1.5 / STEP)
      if (!arrival && !scan && r.activity === 'hide') return
      if (arrival || scan || r.activity !== 'run') {
        const forward = this.escape(r, 1, depth, along)
        const reverse = this.escape(r, -1, depth, along)
        // A narrow strip can have a dry high side even with both ends
        // blocked. Don't trade a clear uphill run for a sideways shuffle.
        r.sidling = 0
        const best = Math.max(forward, reverse)
        if (best < depth && !r.floor) {
          const left = this.escape(r, -1, depth, across, true)
          const right = this.escape(r, 1, depth, across, true)
          if (Math.max(left, right) > Math.max(0, best) + 0.025) r.sidling = left > right ? -1 : 1
        }
        if (!r.sidling && best < 0) {
          if (r.activity !== 'hide') this.duck(r)
          return
        }
        if (forward > reverse + 0.025) r.sign = 1
        else if (reverse > forward + 0.025) r.sign = -1
        if (arrival || r.activity !== 'run') this.activations.retreat++
        this.change(r, 'run')
      }
      mobility = 1 / (1 + depth * (3.8 + 1.6 * Math.max(0, -along * r.sign)))
      r.lean = clamp(r.lean - 0.12 * across * depth * r.sign, -1, 1)
    }
    if (r.boltAt && tick >= Math.abs(r.boltAt)) {
      if (tick === Math.abs(r.boltAt) && !r.heard) this.breakCover(r, tick, null)
      r.boltAt = 0
    }
    if (r.activity === 'hide') {
      if (tick <= Math.max(r.wait, r.alarm)) return
      this.change(r, 'walk')
      r.sign = r.s > path.length / 2 ? -1 : 1
    }
    const gate = path.rail !== undefined && path.rail >= 0 && !r.wading
      ? this.world.railway?.crossings[path.rail] : undefined
    const stop = gate ? this.crossingRun(r, gate, scan) : Infinity
    if (r.activity === 'run' && !r.clearing && tick > r.alarm) {
      this.duck(r)
      return
    }
    this.move(r, mobility, scan, checked, inspect, stop)
  }

  private survey(r: Resident): void {
    // Alarms already demand continuous clearance. Retain that check
    // through the next survey if the alarm expires between scans.
    r.inspect = r.alarm >= this.world.tick || r.wading
    this.watching = r
    const p = r.position
    const center = set(this.point, p.x, p.y + r.height / 2, p.z)
    // The ten-metre sweep also tests car clearance. Upstairs, cars
    // still need the ordinary obstacle visit. Pilot contact is separate.
    const traffic = this.traffic
    if (traffic) {
      if (!r.floor) {
        this.miss = Infinity
        traffic.nearby(center, 10, this.vehicle)
        const q = this.oncoming, tick = this.world.tick
        if (this.miss < Infinity && this.visible(r, q.x, q.y, q.z, this.carId)) {
          if (r.avoid < tick) this.activations.traffic++
          r.sidestep = ((p.z - q.z) * r.path.dx - (p.x - q.x) * r.path.dz > 0 ? 1 : -1) * r.path.width
          r.avoid = tick + 32
          if (this.miss < 2.5 ** 2) this.flee(r, q.x, q.z, 2.1)
          if (!r.heard && !r.signal && tick > r.shield && tick > r.checkedUntil && !r.startle)
            this.glance(r, q, 0, -14)
        }
      } else if (!r.inspect && center.y <= (this.clearance?.carCeiling ?? Infinity))
        traffic.nearby(center, CLEARANCE, this.obstacle)
    }
    if (!r.inspect) {
      const clear = center.y > this.wreckage[tile(r.zone.x, r.zone.z)]
      if (this.clearance) {
        // The mask is sufficient to request a short look-ahead. Only
        // the actual foot and column tests may reject the next step.
        r.inspect = this.clearance.nearby(p, r.height, !clear)
      } else {
        const group = clear ? (traffic ? 'wayside' : 'targets') : traffic ? 'roadside' : undefined
        this.world.nearby(center, CLEARANCE, this.obstacle, group)
      }
    }
    if (r.path.rail !== undefined && this.world.railway && !r.wading &&
        r.activity !== 'hide' && this.world.tick > r.shield)
      this.watchLine(r, this.world.railway)
    this.watching = null
    if (r.floor || r.wading || r.activity === 'hide' || this.world.tick < Math.abs(r.focusUntil) ||
        r.signal || r.heard || r.startle ||
        this.world.tick <= Math.max(r.checkedUntil, r.shield, r.avoid)) return
    const friend = r.companion
    // After a blow a companion may have fallen behind the file. Look
    // down at the actual landing, not the launch point. Don't arrest an
    // escape run or a crossing, or call someone out of cover to respond.
    const operator = this.world.dispatch?.operator
    if (operator && friend?.activity === 'down' && friend.age < 0.8 && !friend.vanished &&
        !r.clearing && distanceSq(p, operator.position) < 12 ** 2 &&
        distanceSq(p, friend.position) < 5 ** 2) {
      const q = friend.position
      if (this.visible(r, q.x, q.y + 0.25, q.z)) {
        this.glance(r, q, 0.25, 52)
        if (r.activity === 'walk') {
          r.wait = this.world.tick + 24 + (r.seed & 7)
          r.speed = r.yawRate = 0
        }
        return
      }
    }
    // Stagger the distant look over many survey intervals. Check a real
    // face or the animated mouth above the street, never an idle yaw loop.
    const beat = (Math.floor(this.world.tick / LOOK) + (r.seed >>> 8)) % 23
    if (r.activity === 'walk' && beat === 0 && this.pilot) {
      const head = this.world.player.mouth
      if (distanceSq(head, p) < 180 ** 2 &&
          (this.visible(r, head.x, head.y, head.z) || this.screen.kind === 'player')) {
        this.glance(r, head, 0, 44)
        return
      }
    }
    if (!friend || friend.vanished || friend.wading) return
    const gap = (r.s - friend.s) * r.sign
    const running = r.activity === 'run'
    if (running && friend.activity === 'hide') {
      const tick = this.world.tick
      if (gap < 1 || gap > 5.5 || r.speed * r.sign < 1.9 || friend.heard ||
          friend.companion !== r || friend.boltAt * r.sign < 0 || !this.exposed(friend, tick)) return
      const q = friend.position
      if (!this.visible(r, q.x, q.y + 0.68, q.z)) return
      this.glance(r, q, 0.68, 28)
      // A warning delivered to a crouching partner is a recall, not
      // hearsay. The same ear-to-movement delay survives camera cuts.
      friend.warningSide = this.attend(friend, p.x - q.x, p.y + 0.8 * r.height - q.y - 0.68, p.z - q.z)
      friend.heard = tick + 12 + (friend.seed & 7)
      friend.zone.wake = Math.max(friend.zone.wake, friend.heard)
      return
    }
    if (friend.sign !== r.sign || (friend.activity !== 'walk' && friend.activity !== 'run')) return
    if (running ? gap < 0.65 || gap > 5 || r.age < 0.25 || r.age > 1.65
      : beat !== 11 || Math.abs(gap) > 2.6) return
    const q = friend.position
    if (this.visible(r, q.x, q.y + 0.86 * friend.height, q.z))
      this.glance(r, q, 0.86 * friend.height, running ? 22 : 28)
  }

  private sameWalk(r: Resident, other: Resident): boolean {
    if (r.path === other.path) return true
    // Overlapping address cells need not share a walkway.
    const p = r.position, a = other.position
    const d = Math.sqrt(distanceSq(p, a))
    if (d <= TOE) return true
    const ray = this.sight
    set(ray.origin, p.x, p.y + 0.77, p.z)
    set(ray.direction, (a.x - p.x) / d, (a.y - p.y) / d, (a.z - p.z) / d)
    ray.range = d
    return !this.world.raycast(ray, this.screen, 'architecture')
  }

  // Short-horizon shoulder clearance. Look ahead only at the normal traffic
  // survey cadence, then steer against the neighbour's actual moving root.
  // No pair impulses: a runner may give way, never push anyone off a kerb.
  private passing(r: Resident): Resident | null {
    const { position: p, path, sign } = r
    r.guard = null
    let best = Infinity
    let other: Resident | null = null
    let oncoming: Resident | null = null
    let channel = 0, range = Infinity
    const x1 = Math.floor((p.x + 4) / CELL),
      z1 = Math.floor((p.z + 4) / CELL)
    for (let j = Math.floor((p.z - 4) / CELL); j <= z1; j++) {
      for (let i = Math.floor((p.x - 4) / CELL); i <= x1; i++) {
        const zone = this.zoneAt(i, j)
        if (!zone) continue
        for (let q = zone.head; q; q = q.next) {
          if (q === r || q.activity === 'fall' || q.activity === 'down' ||
              Math.abs(q.position.y - p.y) > 0.46) continue
          const x = q.position.x - p.x, z = q.position.z - p.z
          // Retain even a shoulder behind us: a turn, sudden cut or a
          // third person can change which step is free between surveys.
          if (x * x + z * z < REACH * REACH) r.guard = r.guard ? r : q
          // Partners share one ribbon. Reversing there isn't meeting an
          // opposing file: changing sides would take them through each other.
          if (q === r.companion) continue
          const ahead = sign * (path.dx * x + path.dz * z)
          if (ahead < -0.16 || ahead > 4) continue
          const across = path.dx * z - path.dz * x
          if (Math.abs(across) > 1.8) continue
          const closing = sign * (r.speed - path.dx * q.vx - path.dz * q.vz)
          // Two opposing files need almost a second to open a channel.
          // Use the centre of the other strip rather than weaving around
          // successive shoulders in the same party.
          const axis = path.dx * q.path.dx + path.dz * q.path.dz
          const offset = across + r.side - axis * q.side
          const opposing = sign * q.sign * axis < -0.96 && closing > 1 &&
            q.activity !== 'hide' && Math.abs(offset) < 1.15
          if (ahead > 0.84 + (opposing ? 1 : 0.38) * closing) continue
          const t = closing > 0.1 ? clamp(ahead / closing, 0, 0.38) : 0
          const miss = across + t * (path.dx * q.vz - path.dz * q.vx)
          if (opposing && ahead < range) {
            range = ahead
            oncoming = q
            channel = Math.abs(offset) < 0.06 ? sign : -Math.sign(offset)
          }
          if (Math.abs(miss) > 0.62) continue
          const cost = ahead * ahead + miss * miss
          if (cost >= best) continue
          best = cost
          other = q
        }
      }
    }
    // A close companion ahead still controls braking while the opposing
    // party determines the side. Keep the lane through the last shoulder.
    const clear = other && this.sameWalk(r, other)
    if (oncoming && (oncoming === other ? clear : this.sameWalk(r, oncoming)))
      r.fileUntil = channel * (this.world.tick + 28)
    return clear ? other : null
  }

  // Predict the photographer's lane at the meeting, not where the lens
  // happens to point. Keep the chosen shoulder through the pass. Traffic
  // and urgent cover decisions retain their own lane and reaction clocks.
  private makeRoom(r: Resident, operator: Walker, scan: boolean): number {
    const { position: p, path, sign } = r
    const { position: q, velocity: v } = operator
    const tick = this.world.tick
    const x = q.x - p.x, z = q.z - p.z
    const ahead = sign * (path.dx * x + path.dz * z)
    const cross = path.dx * z - path.dz * x
    const along = sign * (path.dx * v.x + path.dz * v.z)
    const closing = Math.max(r.pace, r.speed * sign) - along
    const reserved = Math.abs(r.yieldUntil) >= tick
    if (!reserved) r.blockedAt = 0
    if (scan && ahead >= -0.3 && ahead < 0.96 + 0.8 * Math.max(0, closing)) {
      const time = clamp(ahead / Math.max(0.2, closing), 0, 0.74)
      const miss = cross + time * (path.dx * v.z - path.dz * v.x)
      if (Math.abs(miss) < 0.86 && this.visible(r, q.x, q.y + operator.eyeHeight, q.z)) {
        const offset = r.side + miss
        const side = Math.abs(offset) > 0.09 ? -Math.sign(offset) :
          reserved ? Math.sign(r.yieldUntil) : Math.sign(r.side) || sign
        r.yieldUntil = side * (tick + 23)
        if (!reserved && !r.heard && !r.signal && !r.startle && tick > r.checkedUntil)
          this.glance(r, q, operator.eyeHeight, -21)
      }
    }
    if (Math.abs(r.yieldUntil) < tick) return Infinity
    if (ahead < 0 || Math.abs(cross) >= 0.65) {
      r.blockedAt = 0
      return Infinity
    }
    const room = Math.max(0, ahead - 0.78)
    if (room > 0.04 || Math.abs(along) > 0.45 || r.clearing || r.signal || r.heard ||
        tick <= r.checkedUntil || r.peak) r.blockedAt = 0
    else if (!r.blockedAt) r.blockedAt = tick
    else if (tick - r.blockedAt >= (r.activity === 'run' ? 18 : 40) + (r.seed & 7)) {
      // No room on this ribbon. Check the return step before warning
      // the next person; never send the pair backwards into a fresh cut.
      const back = -0.4 * sign
      r.blockedAt = 0
      if (r.s + back > r.refuge && r.s + back < path.length - r.refuge &&
          this.plant(r, r.s + back, r.side, back, 0.4, true) !== -Infinity) {
        this.turnBack(r)
        r.sign = -sign
        r.yieldUntil = 0
        return Infinity
      }
    }
    return room
  }

  private occupiedStep(r: Resident, operator: Walker | undefined, step: number, side: number): boolean {
    const { path, position: p } = r
    const x = path.x + path.dx * (r.s + step) - path.dz * side
    const z = path.z + path.dz * (r.s + step) + path.dx * side
    if (operator && crowds(p, x, p.y, z, operator.position)) return true
    const q = r.guard
    if (operator || q === r) return this.blocksFootstep(p, x, p.y, z)
    return !!q && !q.vanished && q.activity !== 'fall' && q.activity !== 'down' &&
      crowds(p, x, p.y, z, q.position)
  }

  private move(
    r: Resident,
    mobility: number,
    scan: boolean,
    checked: boolean,
    inspect: boolean,
    stop: number,
  ): void {
    const tick = this.world.tick
    const p = r.position,
      path = r.path
    const run = r.activity === 'run'
    if (r.turnAt && tick >= Math.abs(r.turnAt)) {
      const back = -r.sign * 0.4
      if (r.sign === Math.sign(r.turnAt) && !r.wading && r.avoid < tick && !checked &&
          tick > r.shield && r.s + back > r.refuge && r.s + back < path.length - r.refuge &&
          this.plant(r, r.s + back, r.side, back, 0.4, true) !== -Infinity)
        r.sign *= -1
      r.turnAt = 0
    }
    if (run && r.site) {
      if (scan || r.age <= STEP) r.landingSide = this.landing(r, r.site)
      r.stair += 0.2 * (r.landingSide - r.stair)
    } else if (r.stair) r.stair = 0
    if (!run && tick < r.wait) {
      this.finishStep(r)
      return
    }
    const operator = this.world.dispatch?.operator
    const nearby = operator && Math.abs(p.y - operator.position.y) <= 0.95 &&
      distanceSq(p, operator.position) < 9 ** 2
    const friend = r.companion
    if (nearby && !r.wading && tick > Math.max(r.avoid, r.shield)) {
      stop = Math.min(stop, this.makeRoom(r, operator, scan))
      // A blocked leader needs a turning pocket. Don't draw level and
      // lose sight of the raised palm just before they double back.
      if (!r.clearing && friend?.blockedAt && !friend.vanished && friend.sign === r.sign &&
          tick <= Math.abs(friend.yieldUntil)) {
        const gap = (friend.s - r.s) * r.sign
        const q = friend.position
        if (gap > 0 && gap < 2 && this.visible(r, q.x, q.y + 0.8 * friend.height, q.z))
          stop = Math.min(stop, Math.max(0, gap - 0.84))
      }
    }
    let edge = run && !r.wading ? r.refuge : 0.06
    const pair = friend && !friend.vanished && !friend.wading && !r.wading &&
      friend.activity !== 'fall' && friend.activity !== 'down'
    const single = 2 * path.width < SHOULDERS ||
      (pair && r.avoid >= tick && friend.avoid >= tick && Math.abs(r.sidestep - friend.sidestep) < SHOULDERS)
    if (!run && pair && friend.activity === 'walk') {
      // Leave a staggered turning pocket for the first arrival. On a
      // one-person ledge the follower must turn short: there's no passing
      // lane. Keep the pocket while the leader plants the return step.
      const gap = (friend.s - r.s) * r.sign
      const end = r.sign > 0 ? path.length - friend.s : friend.s
      if (gap > 0 && (friend.sign === r.sign || end < 0.8)) {
        edge = single ? 0.85 : 0.32 + 0.04 * (r.seed & 7)
        if (single && friend.sign !== r.sign) edge = Math.max(edge, end + 0.78)
      }
    }
    if (run && pair) {
      // If both people are driven to the same kerb, start braking for
      // the leading person's refuge, not for the wall behind their back.
      // Keep a staggered file even while traffic owns the lateral step.
      const tucked = friend.activity === 'hide'
      if (
        (tucked || (friend.activity === 'run' && friend.sign === r.sign)) &&
        (friend.s - r.s) * r.sign > 0
      ) {
        const side = r.avoid >= tick ? r.sidestep : r.lane
        const other = tucked ? friend.side : friend.avoid >= tick ? friend.sidestep : friend.lane
        const gap = r.sign > 0 ? path.length - friend.s : friend.s
        // Even abreast, leave the first arrival room to fold and swivel
        // at the screen. A pinched exit needs the whole depth of a crouch.
        const narrow = Math.abs(side - other) < SHOULDERS
        if (narrow || !tucked || gap < friend.refuge + 0.65) {
          const room = narrow ? 0.76 : 0.34 + 0.035 * (r.seed & 7)
          edge = Math.max(edge, (tucked ? gap : Math.min(gap, friend.refuge)) + room)
        }
      }
    }
    let remaining = (r.sign > 0 ? path.length - r.s : r.s) - edge
    if (r.sidling) remaining = Math.max(0, remaining)
    if (!r.sidling && remaining < 0.02) {
      if (run) {
        this.duck(r)
        return
      }
      r.sign *= -1
      remaining = path.length - remaining - 2 * edge
      if (pair && !r.focusUntil && !r.signal && !r.heard && !r.startle &&
          tick > Math.max(r.avoid, r.shield) && Math.abs(friend.s - r.s) < 1.4) {
        const q = friend.position
        if (this.visible(r, q.x, q.y + 0.8 * friend.height, q.z))
          this.glance(r, q, 0.8 * friend.height, 19)
      }
      // Browsing a shopfront and checking a gallery are much slower than a
      // through trip. Hold the gait phase on a planted foot between errands.
      const pause = hash32(r.seed + ++r.turn)
      if (r.floor || (pause & 3) === 0) {
        r.wait = tick + 17 + (pause % (r.floor ? 171 : 75))
        r.speed = r.yawRate = 0
        this.finishStep(r)
        return
      }
    }
    remaining = Math.min(stop, remaining)
    const desired = r.sign > 0 ? path.forward : path.reverse
    let delta = 0,
      bank = 0
    if (desired !== r.yaw || r.yawRate) {
      delta = angleDelta(r.yaw, desired)
      // Either turn is possible at a full reversal. Keep an ongoing turn;
      // otherwise open into the free half of the lane, not always to the left.
      if (Math.abs(delta) > 3.13) {
        const open = Math.abs(r.yawRate) > 0.1 ? r.yawRate : r.sign * r.side || r.supportSide
        if (delta * open < 0) delta += Math.sign(open) * TAU
      }
      const turn = (run ? 9.6 : 6.25) + 0.22 * ((r.seed >>> 12) & 7)
      const change = (run ? 91 : 58) * STEP
      r.yawRate += clamp(clamp(10 * delta, -turn, turn) - r.yawRate, -change, change)
      r.yaw += r.yawRate * STEP
      bank = r.yawRate / turn
    }
    const flinch = r.avoid >= tick
    let pace = run ? 2.46 + r.pace + (r.seed % 90) / 100 : r.pace * (flinch ? 0.57 : 1)
    if (
      friend &&
      !friend.vanished &&
      !flinch &&
      !r.wading &&
      !friend.wading &&
      ((r.sign === friend.sign && (friend.activity === 'walk' || friend.activity === 'run')) ||
        (friend.activity === 'hide' && friend.heard))
    ) {
      // Match a companion's pace on an ordinary walk. On the escape run
      // look back and wave them on, but don't wait in the danger zone.
      const gap = (r.s - friend.s) * r.sign
      if (!run && friend.activity === 'walk') pace -= clamp(gap * 0.064, -0.12, 0.12)
      else if (run && r.focusUntil > 0 && !r.signal && gap > 0.65 && gap < 5.5 &&
          (friend.activity === 'hide' || (r.age > 0.25 && r.age < 1.65))) {
        const side = r.sign * (friend.side - r.side)
        const reach = smoothstep(0.65, 1.8, gap) * (1 - smoothstep(3.5, 5.5, gap))
        r.beckon += (side < 0 ? -0.14 : 0.14) * reach
        // Check one stride to let a lagging companion close up. Keep
        // running if the road, water or an incoming object needs the lane.
        if (!checked && tick > r.shield && !r.peak && !r.gustX && !r.gustZ)
          pace -= reach * Math.min(0.95, Math.max(0, pace - Math.abs(friend.speed) + 0.55))
      }
    }
    if (checked && !flinch && (run || path.rail !== undefined)) {
      const check = Math.abs(r.recoil)
      pace = Math.min(pace, r.pace * (1.08 - 0.86 * check))
    }
    let drift = 0
    if (!r.wading && (r.gustX || r.gustZ)) {
      const head = -r.sign * (r.gustX * path.dx + r.gustZ * path.dz)
      const cross = r.gustZ * path.dx - r.gustX * path.dz
      mobility *= 1 / (1 + 2.6 * Math.max(0, head) + 1.5 * Math.abs(cross))
      if (!flinch) drift = cross * 0.65
    }
    // A passing car can demand the same patch of pavement as an oncoming
    // walker. Check the sidestep instead of squeezing through their chest;
    // keep the kerb escape target so it resumes as soon as they clear.
    let sidestep = r.sidestep
    if ((!r.floor || r.site?.style === 'bridge') && !r.wading && tick > r.shield) {
      if (scan) r.passing = this.passing(r)
      const file = tick <= Math.abs(r.fileUntil) ? Math.sign(r.fileUntil) : 0
      if (file && !flinch) drift = file * path.width - r.lane
      const q = r.passing
      if (q && !q.vanished && q.activity !== 'fall' && q.activity !== 'down') {
        const x = q.position.x - p.x, z = q.position.z - p.z
        const ahead = (path.dx * x + path.dz * z) * r.sign
        const cross = path.dx * z - path.dz * x
        if (ahead > -0.22 && Math.abs(cross) < 0.69) {
          if (flinch && (sidestep - r.side) * cross > 0) {
            const room = Math.max(0, Math.abs(cross) - 0.57)
            sidestep = clamp(sidestep, r.side - room, r.side + room)
          }
          const away = file || (Math.abs(cross) > 0.06 ? -Math.sign(cross) : r.sign)
          const gap = 0.69 - Math.abs(cross)
          const lateral = file ? file * path.width : clamp(r.side + away * gap, -path.width, path.width)
          drift = lateral - r.lane
          const pressure = 1 - smoothstep(0.32, 1.65, ahead)
          r.squeeze += 0.17 * away * r.sign * pressure
          const slow = (q.vx * path.dx + q.vz * path.dz) * r.sign
          if (Math.abs(cross) < 0.49 && slow >= -0.1 && ahead >= 0) {
            if (run && q.activity === 'hide' && ahead < 0.64 && Math.abs(lateral - r.side) < 0.08) {
              this.duck(r)
              return
            }
            pace = Math.min(pace, Math.max(0, slow + (ahead - 0.56) * 3.5))
          }
        }
      }
    } else {
      r.passing = null
      r.guard = pair ? friend : null
    }
    if (pair) {
      const gap = (friend.s - r.s) * r.sign
      const cross = r.side - friend.side
      const turning = r.sign !== friend.sign || Math.abs(r.yawRate) + Math.abs(friend.yawRate) > 0.65
      if (Math.abs(gap) < (turning ? 1.45 : 0.84)) {
        // Keep the occupied shoulder through a pivot, including when a
        // previous dodge put both walkers on one side. The hips follow
        // the tread; squeeze turns the loaded shoulder past the other bag.
        const away = Math.sign(cross || r.lane - friend.lane) || r.supportSide
        const pressure = (1 - smoothstep(0.28, turning ? 1.45 : 0.84, Math.abs(gap))) *
          (1 - smoothstep(0.5, turning ? 0.9 : 0.72, Math.abs(cross)))
        if (!single && !flinch && !checked && !r.passing &&
            tick > Math.max(r.shield, Math.abs(r.fileUntil))) {
          const width = turning ? path.width : Math.max(0.35, Math.abs(r.lane))
          drift = (away * width - r.lane) * (turning ? 1 : 1 - smoothstep(0.48, 0.84, Math.abs(gap)))
        }
        r.squeeze = clamp(r.squeeze + 0.17 * away * r.sign * pressure, -1, 1)
        if (gap > 0 && Math.abs(cross) < SHOULDERS && !r.clearing) {
          const lead = Math.max(0, friend.speed * r.sign)
          // Finish a checking step in double support instead of creeping
          // asymptotically towards the gap with a suspended swing foot.
          const follow = lead + (gap - 0.71) * 3.5
          pace = follow < 0.04 ? 0 : Math.min(pace, follow)
          if (run && gap <= 0.74 && friend.activity === 'hide' &&
              (single || Math.abs(cross) + path.width - away * r.side < SHOULDERS)) {
            this.duck(r)
            return
          }
        }
      }
    }
    if (nearby && !flinch && !r.wading && tick > r.shield && tick <= Math.abs(r.yieldUntil)) {
      const away = Math.sign(r.yieldUntil)
      drift = away * path.width - r.lane
      const pressure = 1 - smoothstep(0.7 ** 2, 1.9 ** 2, distanceSq(p, operator.position))
      r.squeeze = clamp(r.squeeze + 0.17 * away * r.sign * pressure, -1, 1)
    }
    const brake = run ? 10 : 7
    const target =
      r.sidling || Math.abs(delta) > 1.3
        ? 0
        : r.sign * Math.min(pace * mobility, Math.sqrt(2 * brake * remaining))
    const rate = Math.abs(target) < Math.abs(r.speed) || r.speed * target < 0
      ? brake : run ? 8.9 + (r.seed & 7) * 0.26 : 6
    const old = r.speed
    r.speed += clamp(target - old, -rate * STEP, rate * STEP)
    if (Math.abs(old) > 2.3 && Math.abs(r.speed) <= 2.3) this.soles.add(this.world, r, 0.59)
    let step =
      r.speed * r.sign >= 0
        ? r.sign * Math.min(Math.abs(r.speed) * STEP, remaining)
        : clamp(r.speed * STEP, -r.s, path.length - r.s)
    // Check each accepted axis, including a straight fallback if the
    // diagonal would miss its tread. This also handles a sudden cut across
    // the file between surveys. Never translate either person's root.
    const close = nearby && distanceSq(p, operator.position) < 3 ** 2 ? operator : undefined
    const guarded = close || r.guard
    if (guarded && step && this.occupiedStep(r, close, step, r.side)) step = r.speed = 0
    let side = r.side
    if (bank || side !== r.lane || flinch || drift || r.sidling) {
      const stride = STEP * mobility
      const lane = r.sidling
        ? r.sidling * path.width
        : flinch
          ? sidestep
          : drift
            ? clamp(r.lane + drift, -path.width, path.width)
            : r.lane
      side += clamp(lane - side, -stride, stride)
      if (guarded && side !== r.side && (this.occupiedStep(r, close, step, side) ||
          (r.sidling && step && this.occupiedStep(r, close, 0, side)))) side = r.side
      const lateral = ((side - r.side) * r.sign) / STEP
      r.lean = clamp(r.lean + 0.09 * (bank + 0.72 * lateral), -1, 1)
    }
    // Two files can fill a short strip right up to the turn. Once both
    // feet have planted and the next step is still occupied, yield the
    // pocket. Don't undo a gate stop or turn a runner into the threat.
    if (scan && r.guard && !step && side === r.side && !r.span && !r.plantBy &&
        stop === Infinity && !r.clearing && !r.wading && !flinch && !checked &&
        !r.heard && !r.signal && tick > Math.max(r.shield, Math.abs(r.yieldUntil)) &&
        (this.occupiedStep(r, undefined, r.sign * 0.08, side) ||
         this.occupiedStep(r, undefined, r.sign * 0.4, side))) {
      if (run) {
        this.duck(r)
        return
      }
      const back = -r.sign * 0.4
      if (r.s + back > r.refuge && r.s + back < path.length - r.refuge &&
          !this.occupiedStep(r, close, back, side) &&
          this.plant(r, r.s + back, side, back, 0.4, true) !== -Infinity) {
        this.turnBack(r)
        r.sign *= -1
        r.fileUntil = 0
      }
    }
    this.stride(r, step, side, old, inspect || !!close, run, edge)
  }

  private stride(
    r: Resident,
    step: number,
    side: number,
    old: number,
    inspect: boolean,
    run: boolean,
    edge: number,
  ): void {
    const tick = this.world.tick
    const { position: p, path } = r
    let s = r.s + step
    if (!step && side === r.side) {
      if (Math.abs(r.yawRate) > 0.05) {
        r.vx = r.vy = r.vz = 0
        this.advanceFeet(r, 0)
      } else this.finishStep(r)
      if (old) r.thrust = Math.max(-1, r.thrust - 0.2)
      return
    }
    let travel = side === r.side ? Math.abs(step) : Math.sqrt(step * step + (side - r.side) ** 2)
    if (inspect) this.hit.id = -1
    let next = this.plant(r, s, side, step, travel, inspect)
    // A flinch onto a broken shoulder need not cut off the straight
    // route. Conversely, arrest forward speed for a clear lateral escape.
    if (next === -Infinity && step && side !== r.side) {
      if (r.sidling) {
        s = r.s
        r.speed = step = 0
        travel = Math.abs(side - r.side)
      } else {
        side = r.sidestep = r.side
        r.avoid = tick + 42
        travel = Math.abs(step)
      }
      next = this.plant(r, s, side, step, travel, inspect)
    }
    if (next === -Infinity) {
      this.finishStep(r)
      r.thrust = -Math.min(1, Math.abs(old) * 0.5)
      // A braking foot can still be travelling into the hazard after
      // choosing the clear end. Stop it without cancelling the turn.
      if (step * r.sign < 0) {
        r.speed = 0
        return
      }
      if (step) {
        if (inspect && this.hit.id > 0) this.turnBack(r)
        r.sign = -Math.sign(step)
      }
      r.sidestep = r.side
      r.avoid = tick + 42
      if (run) {
        // Before sheltering at a cut or a flood edge, check that the rear
        // really is clear. A wader compares both routes on the next scan.
        if (!r.wading && step && (r.sign > 0 ? path.length - r.s : r.s) > edge + 0.4) {
          const back = r.sign * 0.16
          if (this.plant(r, r.s + back, r.side, back, 0.16, true) !== -Infinity) {
            r.speed = 0
            return
          }
        }
        this.duck(r)
      } else {
        r.wait = tick + 12 + (r.seed % 25)
        r.speed = r.yawRate = 0
      }
      return
    }
    const { x, z } = this.point
    r.vx = (x - p.x) / STEP
    // A lost shoulder preserves motion along the ramp. A change of
    // pavement finish, unlike a grade, cannot launch the walker.
    r.vy = r.floor ? 0 : (this.grade - r.grade) / STEP
    r.vz = (z - p.z) / STEP
    r.thrust += 0.2 * clamp((Math.abs(step) / STEP - Math.abs(old)) / (8 * STEP), -1, 1)
    this.advanceFeet(r, travel)
    r.s = s
    r.side = side
    if (r.sidling) r.lane = side
    r.grade = this.grade
    set(p, x, next, z)
    r.openY = inspect ? next : NaN
    r.pavingRevision = r.floor ? -1 : this.bedRevision
  }

  // A recovery or short shove invalidates both world-space contacts.
  private replant(r: Resident): void {
    const { x, z } = r.position
    land(r, this.world.terrain, -1, x, z, r.yaw)
    land(r, this.world.terrain, 1, x, z, r.yaw)
    r.stride = r.plantBy = 0
  }

  // A blocked walker finishes the airborne half-step under the hip, then
  // waits in double support. Don't advance either ankle once both are down.
  private finishStep(r: Resident): void {
    const tick = this.world.tick
    if (r.span) {
      r.supportSide = Math.floor(r.phase / Math.PI) & 1 ? -1 : 1
      catchShoe(r, -r.supportSide)
      r.plantBy = tick + 8
      r.span = r.stride = 0
      r.vx = r.vy = r.vz = 0
      return
    }
    if (!r.plantBy) return
    const p = r.position, side = -r.supportSide
    if (tick >= r.plantBy) {
      land(r, this.world.terrain, side, p.x, p.z, r.yaw)
      r.phase = (Math.floor(r.phase / Math.PI) + 1) * Math.PI
      r.plantBy = 0
      return
    }
    const foot = side > 0 ? r.rightFoot : r.leftFoot
    const offset = side * r.height * 0.054
    const t = (r.plantBy - tick) / 8
    const take = 1 - smoothstep(0, 1, t) / smoothstep(0, 1, t + 0.125)
    foot.x += (p.x + offset * Math.cos(r.yaw) - foot.x) * take
    foot.z += (p.z + offset * Math.sin(r.yaw) - foot.z) * take
    foot.y = Math.max(foot.y + (p.y - foot.y) * take, p.y + 0.168 * t * (1 - t))
    foot.yaw += angleDelta(foot.yaw, r.yaw) * take
  }

  // Integrate only accepted travel. During a pivot the free foot has to
  // come around even while longitudinal speed passes through zero.
  private advanceFeet(r: Resident, travel: number): void {
    // A checked step or lateral shuffle is shorter, not a frozen split.
    // Pass the same measured stride to swing recovery as to heel planting.
    r.plantBy = 0
    const speed = travel / STEP
    const pace = speed / r.height
    const stride = (r.stride = smoothstep(0.94, 2.1, pace))
    r.span = 0.38 + 0.47 * smoothstep(0, 0.8, pace) + 0.62 * stride
    const length = r.span * r.height
    const phase = r.phase
    const delta = Math.max((TAU * travel) / length, TURN_STEP * Math.abs(r.yawRate) * STEP)
    r.phase += delta
    const half = Math.floor(r.phase / Math.PI)
    if (Math.floor(phase / Math.PI) === half) return
    const side = half & 1 ? -1 : 1
    const t = (r.phase - half * Math.PI) / delta
    const lead = (0.295 - 0.125 * stride) * (1 + Math.min(0, r.thrust) * 0.63)
    const leadTime = lead * strideTime(length, speed, r.yawRate) + STEP * (1 - t)
    const x = r.position.x + r.vx * leadTime, z = r.position.z + r.vz * leadTime
    const spill = sideExcess(r.path, x, z)
    land(
      r,
      this.world.terrain,
      side,
      x + spill * r.path.dz,
      z - spill * r.path.dx,
      r.yaw - r.yawRate * STEP * t,
    )
    if (travel) this.soles.add(this.world, r, 0.15 + 0.1 * speed)
  }

  step(): void {
    const { tick, player, options } = this.world
    const observer = options.scene === 'view' ? this.world.structures.buildings[0] : player.position
    if (!observer || !this.people.length) return
    const terrain = this.world.terrain
    // Include the pavement marking above the highest terrain vertex.
    if (terrain instanceof CraterField) {
      this.groundCeiling = terrain.groundCeiling + 0.074 + TOE
      this.bedRevision = terrain.bedRevision
    }
    this.wreckage.fill(-Infinity)
    this.parked.fill(-Infinity)
    this.settled.fill(0)
    this.intact.fill(0)
    if (this.clearance) {
      this.clearance.carCeiling = -Infinity
      this.clearance.columns.fill(0)
      this.clearance.resetMovers()
      this.world.movingObstacles!(this.clearance.moving)
    }
    this.world.nearby(player.position, Infinity, this.enclose, 'wreckage')
    this.clearance?.finishWalls()
    // A distant consist can still reach a sleeping pavement between its
    // half-second surveys. Wake only the occupied addresses along the line.
    const cars = this.world.railway?.cars
    if (cars && tick % SWEEP === 0) {
      for (let i = 0; i < cars.length; i++) {
        const car = cars[i]
        if (!car.alive) continue
        const { x, z } = car.position
        const lead = car.speed * 2.5
        const end = Math.floor((z + 10 + Math.max(0, lead)) / CELL)
        const right = Math.floor((x + 14) / CELL)
        for (let j = Math.floor((z - 10 + Math.min(0, lead)) / CELL); j <= end; j++)
          for (let k = Math.floor((x - 14) / CELL); k <= right; k++) {
            const zone = this.zoneAt(k, j)
            if (zone?.head) zone.wake = Math.max(zone.wake, tick + SWEEP)
          }
      }
    }
    if (this.pilot) {
      this.approach(this.pilot.volumes, tick % SWEEP)
      const other = this.pilot.rig.opponent
      if (other) this.approach(other.surface, (tick + 3) % SWEEP)
    }
    if (this.flights && tick % SWEEP === 0) {
      const { units, rockets } = this.flights
      for (let i = 0; i < units.length; i++) {
        const u = units[i]
        if (u.mode === 'fall') this.forecast(u)
      }
      const inbound = rockets.inbound
      for (let i = 0; i < inbound.length; i++) this.forecast(inbound[i], 0)
    }
    const flow = this.world.hydraulics
    this.surge = flow?.active ? flow : undefined
    const high = this.surge?.high ?? -Infinity
    this.dryAbove = Math.max(high, this.waterCeiling)
    const gust = this.world.draft?.lastTick ?? -Infinity
    const fresh = tick - gust <= LOOK
    const onset = fresh && gust - this.lastGust > LOOK
    this.lastGust = gust
    const opponent = this.world.rival?.player.position
    const photographer = this.world.dispatch?.operator.position
    let runner: Resident | null = null
    let calls = 0
    for (let i = 0; i < this.occupied.length; i++) {
      const zone = this.occupied[i]
      if (!zone.head) continue
      const x = (zone.x + 0.5) * CELL - observer.x,
        z = (zone.z + 0.5) * CELL - observer.z
      let active = x * x + z * z < 238 ** 2 || tick <= zone.wake
      if (!active && photographer) {
        const dx = (zone.x + 0.5) * CELL - photographer.x
        const dz = (zone.z + 0.5) * CELL - photographer.z
        active = dx * dx + dz * dz < (SIGHT + CELL) ** 2
      }
      if (!active && opponent) {
        const dx = (zone.x + 0.5) * CELL - opponent.x,
          dz = (zone.z + 0.5) * CELL - opponent.z
        active = dx * dx + dz * dz < (91 + CELL) ** 2
      }
      // Sample the indexed local field immediately at onset, then stagger
      // cells while fronts advance. A sleeping cell can hear a fresh arrival
      // without waking every distant support and collision probe.
      const air = fresh && (onset || (tick + i) % (active ? 4 : LOOK) === 0)
      const survey = (tick + i) % 32 === 0
      // Distant zones need only a waterline probe at low feet. A wet
      // pavement must not trigger a support/obstacle survey of every room.
      const shore = !active && zone.low + WADE <= high && (tick + i) % 4 === 0
      if (!active && !survey && !air && !shore && !zone.responding) continue
      zone.responding = false
      let low = Infinity, ceiling = -Infinity
      let previous: Resident | null = null
      let r: Resident | null = zone.head
      while (r) {
        const next: Resident | null = r.next
        if (r.stepped !== tick && air) {
          this.pressure(r)
          if (tick <= zone.wake) active = true
        }
        const p = r.position
        const reached =
          r.responding ||
          (shore && !active && p.y + WADE <= high && this.surge!.level(p.x, p.z) >= p.y + WADE)
        if (r.stepped !== tick && (active || survey || reached)) {
          this.update(r, active || reached)
          if (
            r.activity === 'run' &&
            tick >= this.voice &&
            r.age < 1.1 &&
            distanceSq(p, photographer ?? player.position) < 83 ** 2
          ) {
            if (!runner || distanceSq(p, runner.position) < 22 ** 2) {
              runner = r
              calls++
            }
          }
          if (r.responding) {
            if (!r.wading && (r.activity === 'walk' || r.activity === 'down')) r.responding = false
          } else if (r.activity === 'fall') zone.wake = Math.max(zone.wake, tick + 2)
          const retired = r.vanished || (r.activity === 'down' && r.age > REST)
          if (retired || Math.floor(p.x / CELL) !== zone.x || Math.floor(p.z / CELL) !== zone.z) {
            if (previous) previous.next = next
            else zone.head = next
            r.next = null
            if (retired) r.vanished = true
            else {
              const dest = this.zone(p.x, p.z)
              dest.wake = Math.max(dest.wake, zone.wake)
              dest.low = Math.min(dest.low, p.y)
              dest.high = Math.max(dest.high, p.y + r.height)
              if (r.responding) dest.responding = true
              r.zone = dest
              r.next = dest.head
              dest.head = r
            }
            r = next
            continue
          }
        }
        if (r.responding) zone.responding = true
        low = Math.min(low, p.y)
        ceiling = Math.max(ceiling, p.y + r.height)
        previous = r
        r = next
      }
      zone.low = low
      zone.high = ceiling
    }
    this.cloth.flush(this.world)
    this.soles.flush(this.world)
    if (runner && calls >= 2) {
      this.world.effects.sound(
        'evac',
        runner.position,
        Math.min(0.78, 0.47 + calls * 0.055),
        0.94 + (runner.seed % 14) / 100,
      )
      this.activations.evac++
      this.voice = tick + 238 + (runner.seed % 139)
    }
  }

  draw(frame: DrawFrame): void {
    this.exposure.begin(frame)
    this.presentation++
    // Spend the existing part allowance on the immediate street first.
    // A wide, busy intersection must not exhaust it before the near file.
    const near = this.world.dispatch ? (FOREGROUND + 0.71 * CELL) ** 2 : 0
    if (near) this.drawBand(frame, 0, near)
    if (this.exposure.batch.count < PART_LIMIT)
      this.drawBand(frame, near, (SIGHT + 0.71 * CELL) ** 2)
  }

  private drawBand(frame: DrawFrame, inner: number, outer: number): void {
    const { eye } = frame.camera
    const { lens, batch } = this.exposure
    const stamp = this.presentation
    // Visit occupied cells directly. The district index has far more empty
    // addresses in a wide shot than there are people actually on screen.
    for (let i = 0; i < this.occupied.length; i++) {
      const zone = this.occupied[i]
      const dx = (zone.x + 0.5) * CELL - eye.x
      const dz = (zone.z + 0.5) * CELL - eye.z
      const d2 = dx * dx + dz * dz
      if (d2 < inner || d2 >= outer) continue
      for (let r = zone.head; r; r = r.next) {
        const { x, y, z } = r.position
        if (!lens.visible(x, y, z)) continue
        // A detached lens can reach a sleeping strip. Don't leave a standing
        // silhouette in a freshly opened bay between surveys.
        if (
          r.floor && r.stepped !== this.world.tick && r.activity !== 'fall' &&
          Math.abs(this.decks.bearingHeight(x, z, y + TOE) - y) > TOE
        ) continue
        r.drawn = stamp
        drawPedestrian(frame, r, batch, lens.scale)
        if (batch.count >= PART_LIMIT) return
      }
    }
  }

  // Reuse the two deferred bands. These are live references only until
  // store() packs the pose; no mutable resident goes into a film sample.
  private readonly witnesses: Resident[] = []
  private readonly periphery: Resident[] = []

  private collect(take: ResidentTake): void {
    const photographer = this.world.dispatch?.operator.position
    const eye = photographer ?? this.world.player.position
    const tick = this.world.tick
    let witnesses = 0, periphery = 0
    // Classify once in survey order. A reverse cut may need foreground
    // walkers ahead of the original witnesses, even outside the lens.
    for (let i = 0; i < this.people.length; i++) {
      const r = this.people[i]
      if (r.vanished) continue
      const shown = r.drawn === this.presentation
      if (!shown && tick && r.stepped !== tick) continue
      const dx = r.position.x - eye.x, dz = r.position.z - eye.z
      const d2 = dx * dx + dz * dz
      if (!shown && d2 > 238 ** 2) continue
      if (!shown && d2 > 128 ** 2) this.periphery[periphery++] = r
      else if (photographer && d2 > FOREGROUND ** 2) this.witnesses[witnesses++] = r
      else if (!take.store(r)) return
    }
    for (let i = 0; i < witnesses; i++) if (!take.store(this.witnesses[i])) return
    for (let i = 0; i < periphery; i++) if (!take.store(this.periphery[i])) return
  }

  snapshot() {
    const counts = {
      total: this.people.length,
      street: 0,
      inside: 0,
      walk: 0,
      run: 0,
      hide: 0,
      fall: 0,
      down: 0,
    }
    const position = this.world.dispatch?.operator.position ?? this.world.player.position
    const nearest: Resident[] = []
    for (const r of this.people) {
      counts[r.activity]++
      if (r.floor) counts.inside++
      else counts.street++
      if (
        !r.vanished &&
        (this.world.options.scene === 'view' ||
          (r.position.x - position.x) ** 2 + (r.position.z - position.z) ** 2 <= SIGHT ** 2)
      )
        nearest.push(r)
    }
    const byDistance = (a: Resident, b: Resident) =>
      distanceSq(position, a.position) - distanceSq(position, b.position) || a.id - b.id
    nearest.sort(byDistance)
    const picked = new Set<Resident>()
    let inside = 0,
      outside = 0,
      falls = 0
    for (const r of nearest) {
      if (r.activity === 'fall' && falls++ < 3) picked.add(r)
      if (r.activity === 'walk' || r.activity === 'run') {
        if (r.floor ? inside++ < 5 : outside++ < 6) picked.add(r)
      }
    }
    for (const r of nearest) {
      if (picked.size >= 20) break
      picked.add(r)
    }
    const sample = Array.from(picked)
      .sort(byDistance)
      .map((r) => ({
        id: r.id,
        activity: r.activity,
        floor: r.floor,
        position: copy(r.position),
        place: r.path.place,
        phase: r.phase,
        age: r.age,
        yaw: r.yaw,
      }))
    return { ...counts, activations: { ...this.activations }, sample }
  }
}
