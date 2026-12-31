import { alignY, axisAngle, quatMul, rng, v3, yawQuat } from '../core/math'
import type { Quat } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import type { TerrainGrid } from '../core/scene'
import { BAY } from '../core/world'
import { fixture } from './dressing'
import { gateX, gateZ } from './drydock'
import { crossings, railX } from './freight-line'
import { craneRoad } from './works'
import type { Freight } from './works'
import type { Plan } from './plan'
import type { Gardens, Road } from './streets'

const white = 0xdad6ca
const yellow = 0xdba84e
const fogLine = 0xbdb9ac
const leftTurn = 1
const straight = 2
const rightTurn = 4
const sides = [-1, 1]
// The crossing nose falls from the 47 mm landing to a 12 mm street lip.
const crossfall = axisAngle(v3(1, 0, 0), -Math.atan(0.035 / 0.34))
// The east return fits inside the road reservation, below the siding wall.
const railInset = 1.2
const finishes = {
  lido: { stone: 0xe2cfb0, walk: 0xc19b84, brick: 0xb37b60, metal: 0x435654, lamp: 0xffe1ac },
  sable: { stone: 0xc1b8a3, walk: 0xa39683, brick: 0x8b7766, metal: 0x746e64, lamp: 0xffba68 },
  crown: { stone: 0xd5d1c5, walk: 0x9b9b98, brick: 0x7d7774, metal: 0x35444b, lamp: 0xffba68 },
}
const output = { afternoon: 0, sunset: 2.4, night: 5, storm: 1.2 }

function panel(
  mesh: IndexedMesh,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y = 0,
  end = y,
): void {
  const slope = (y - end) / (x1 - x0)
  const ny = 1 / Math.hypot(1, slope)
  const nx = slope * ny
  const i = mesh.vertex(x0, y, z0, nx, ny, 0, 0, 0)
  mesh.vertex(x0, y, z1, nx, ny, 0, 0, 1)
  mesh.vertex(x1, end, z1, nx, ny, 0, 1, 1)
  mesh.vertex(x1, end, z0, nx, ny, 0, 1, 0)
  mesh.quad(i, i + 1, i + 2, i + 3)
}

// Only the top face is needed for thermoplastic paint. A midpoint gives the
// long axis a second sample span as the grid folds under a tyre or a foot.
const stripe = new IndexedMesh(6, 12)
for (let i = 0; i <= 2; i++) {
  const u = i / 2
  stripe.vertex(u - 0.5, 0, -0.5, 0, 1, 0, u, 0)
  stripe.vertex(u - 0.5, 0, 0.5, 0, 1, 0, u, 1)
}
stripe.quad(0, 1, 3, 2)
stripe.quad(2, 3, 5, 4)

// An interrupted contact print, from the feathered tail to the loaded end.
// The narrow second rib survives gaps in the main smear. Use the same
// silhouette for the silt carried up to a slot drain by passing tyres.
const print = new IndexedMesh(24, 36)
function smear(x: number, lo: number, hi: number, end: number, a: number, b: number): void {
  const i = print.vertex(x, 0, lo, 0, 1, 0, 0, 0)
  print.vertex(x, 0, hi, 0, 1, 0, 0, 1)
  print.vertex(end, 0, b, 0, 1, 0, 1, 1)
  print.vertex(end, 0, a, 0, 1, 0, 1, 0)
  print.quad(i, i + 1, i + 2, i + 3)
}
smear(-0.5, 0.09, 0.13, -0.24, -0.18, 0.14)
smear(-0.24, -0.18, 0.14, 0.04, -0.22, 0.37)
smear(0.075, -0.16, 0.41, 0.31, -0.31, 0.47)
smear(0.31, -0.31, 0.47, 0.5, -0.31, 0.28)
smear(-0.33, -0.26, -0.21, 0.23, -0.49, -0.35)
smear(0.26, -0.5, -0.36, 0.43, -0.47, -0.42)

// Three independent castings per pour. The open joints expose the same
// asphalt as the 14 cm invert, and each end follows its own terrain sample.
const gutter = new IndexedMesh(48, 72)
function haunch(z0: number, y0: number, z1: number, y1: number): void {
  const slope = (y0 - y1) / (z1 - z0)
  const ny = 1 / Math.hypot(1, slope)
  const nz = slope * ny
  for (let j = 0; j < 3; j++) {
    const a = j === 0 ? -0.5 : j / 3 - 0.498
    const b = j === 2 ? 0.5 : (j + 1) / 3 - 0.502
    const i = gutter.vertex(a, y0, z0, 0, ny, nz, 0, 0)
    gutter.vertex(a, y1, z1, 0, ny, nz, 0, 1)
    gutter.vertex(b, y1, z1, 0, ny, nz, 1, 1)
    gutter.vertex(b, y0, z0, 0, ny, nz, 1, 0)
    gutter.quad(i, i + 1, i + 2, i + 3)
  }
}
haunch(-0.5, -0.5, -0.43, -0.04)
haunch(-0.43, -0.04, 0.06, -0.5)
haunch(0.31, -0.5, 0.42, -0.26)
haunch(0.42, -0.26, 0.5, 0.5)

// Sloping webs return from the wearing face to the sump. Each open
// slot shows the dark bed even between highlights on adjacent bars.
const grate = new IndexedMesh(140, 210)
for (const side of sides) {
  panel(grate, -0.5, side * 0.45 - 0.05, 0.5, side * 0.45 + 0.05, 0.5)
  panel(grate, side * 0.461 - 0.021, -0.4, side * 0.461 + 0.021, 0.4, 0.5)
  panel(grate, -0.44, side * 0.14 - 0.02, 0.44, side * 0.14 + 0.02, 0.23)
}
panel(grate, -0.5, -0.4, -0.482, 0.4, -0.5, 0.5)
panel(grate, 0.482, -0.4, 0.5, 0.4, 0.5, -0.5)
for (let i = -4; i <= 4; i++) {
  const x = i * 0.097
  panel(grate, x - 0.028, -0.4, x - 0.017, 0.4, -0.5, 0.12)
  panel(grate, x - 0.017, -0.4, x + 0.017, 0.4, 0.12)
  panel(grate, x + 0.017, -0.4, x + 0.028, 0.4, 0.12, -0.5)
}

// A pair of warning tiles and a single approach tile. The studs and
// four raised ribs share one draw record, not one fixture per bump.
const tactile = new IndexedMesh(272, 648)
for (let i = 0; i < 32; i++) {
  const x = ((i % 8) + 0.5) / 8 - 0.5
  const z = (Math.floor(i / 8) + 0.5) * (0.075 / 0.64) - 0.5
  const tip = tactile.vertex(x, 0.5, z, 0, 0.036, 0, 0.5, 0.5)
  for (let j = 0; j < 6; j++) {
    const u = Math.cos((j * Math.PI) / 3),
      v = Math.sin((j * Math.PI) / 3)
    tactile.vertex(x + u * 0.038, -0.5, z + v * 0.036, u, 0.036, v, 0.5 + u / 2, 0.5 + v / 2)
    tactile.triangle(tip, tip + 1 + ((j + 1) % 6), tip + 1 + j)
  }
}
for (let i = 0; i < 4; i++) {
  const x = (i - 1.5) * 0.12
  panel(tactile, x - 0.036, 0.035, x - 0.022, 0.47, -0.5, 0.5)
  panel(tactile, x - 0.022, 0.035, x + 0.022, 0.47, 0.5)
  panel(tactile, x + 0.022, 0.035, x + 0.036, 0.47, 0.5, -0.5)
}

// One bearing member, including the turned shoulder and four captive nuts.
// The octagonal flange spans the same 29 cm radius as the mast's anchors.
const shoe = new IndexedMesh(136, 384)
function course(r: number, y: number, end: number, top: number, x = 0, z = 0): void {
  const n = x ? 6 : 8
  const first = shoe.count
  const slope = Math.hypot(top - y, end - r)
  const radial = (top - y) / slope,
    ny = (r - end) / slope
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n
    const c = Math.cos(a),
      s = Math.sin(a)
    const j = shoe.vertex(x + r * c, y, z + r * s, radial * c, ny, radial * s, i / n, 0)
    shoe.vertex(x + end * c, top, z + end * s, radial * c, ny, radial * s, i / n, 1)
    const k = first + 2 * ((i + 1) % n)
    shoe.quad(j, j + 1, k + 1, k)
  }
  if (x) {
    const cap = shoe.count
    for (let i = 0; i < n; i++) {
      const a = (i * 2 * Math.PI) / n
      const u = Math.cos(a),
        v = Math.sin(a)
      shoe.vertex(x + end * u, top, z + end * v, 0, 1, 0, 0.5 + u / 2, 0.5 + v / 2)
      if (i > 1) shoe.triangle(cap, cap + i, cap + i - 1)
    }
  }
}
course(0.5, -0.5, 0.5, -0.05)
course(0.5, -0.05, 0.458, 0.025)
course(0.458, 0.025, 0.31, 0.025)
course(0.31, 0.025, 0.15, 0.5)
for (const x of sides)
  for (const z of sides) course(0.049, 0.025, 0.043, 0.21, x * 0.271, z * 0.271)

// Two staggered courses over the mortar bed. One repeated insert per slab,
// rather than individual instances for every paver on both sides of town.
const bond = new IndexedMesh(52, 78)
for (let i = 0; i < 6; i++) panel(bond, i / 6 - 0.496, -0.48, (i + 1) / 6 - 0.504, -0.02)
for (let i = 0; i < 7; i++)
  panel(
    bond,
    Math.max(-0.496, (i - 0.5) / 6 - 0.496),
    0.02,
    Math.min(0.496, (i + 0.5) / 6 - 0.504),
    0.48,
  )

class Works {
  readonly roads: Avenue[] = []
  readonly paint = new Batch(13000, stripe)
  readonly paving = new Batch(6800, bond)
  readonly iron = new Batch(768, grate)
  readonly wear = new Batch(864, print)
  readonly channels = new Batch(2368, gutter)
  readonly warnings = new Batch(224, tactile)
  readonly brush = yawQuat(0)
  readonly hardware = new Batch(3200, shoe)
  readonly finish: (typeof finishes)[keyof typeof finishes]
  readonly random: () => number
  readonly lighting: () => number
  readonly upkeep: () => number
  readonly emission: number

  constructor(
    readonly plan: Plan,
    readonly grid: TerrainGrid,
    readonly gardens: Gardens,
  ) {
    this.paint.castShadow = this.paving.castShadow = this.iron.castShadow = false
    this.wear.castShadow = this.channels.castShadow = this.warnings.castShadow = false
    this.finish = finishes[plan.options.district]
    this.emission = output[plan.options.light]
    this.random = rng(plan.options.seed, 0x6c616e65)
    this.lighting = rng(plan.options.seed, 0x6c616d70)
    this.upkeep = rng(plan.options.seed, 0x6b657262)
  }
}

// Old service paint stays on the apron when the scale, hose or door goes.
// Use the street's short, deforming faces, not a rigid pad under the load.
function serviceAprons({ plan, grid, paint, iron, wear, brush }: Works): void {
  const along = Math.PI / 2
  const amber = 0xce9947
  const worn = 0xa68a5e
  const film = (
    x: number,
    z: number,
    length: number,
    width: number,
    color: number,
    angle = 0,
    y = 0.036,
    out = paint,
  ) => {
    const turn = yawQuat(angle, brush)
    out.shape(Shape.Mesh, x, y, z, length, 0.02, width, color, Material.Marking, turn)
  }
  const drain = (x: number, z: number, angle = 0) => {
    film(x, z, 1.31, 0.49, 0x343130, angle, 0.033)
    film(x, z, 1.27, 0.46, 0x81796b, angle, 0.043, iron)
  }

  for (const b of plan.buildings) {
    if (b.yaw) continue
    if (b.style === 'hall' && b.baysX === 2 && b.baysZ >= 8) {
      // Kerbside cold store. The dropped entrance already has its own
      // tracks; on the blind bays catch washdown below the rubber seals.
      const x = b.x - BAY
      const col = Math.round((x - 1.48 - grid.x) / grid.step)
      const apron = (z: number) => {
        const row = Math.round((z - grid.z) / grid.step)
        return grid.material[row * grid.cols + col] === Material.Concrete
      }
      for (let i = 0; i < b.baysZ; i++) {
        const z = b.z + (i + 0.5 - b.baysZ / 2) * BAY
        if (!apron(z) || !plan.onRoad(x - 3.8, z) || !plan.clear(x - 1.48, z, 1.34)) continue
        drain(x - 1.81, z, along)
        for (const side of sides) {
          const seal = z + side * 2.19
          if (apron(seal)) film(x - 1.42, seal, 2.31, 0.19, i % 3 ? amber : worn)
          film(x - 1.57, z + side * 0.97, 2.64, 0.48, 0x564f48, 0.04 * side, 0.023, wear)
        }
      }
      continue
    }
    // The south bin doors discharge onto the concrete truck courts. Leave
    // a dry escape box at each swing and put the catchpit at the downpipe,
    // not across the pedestrian line. Skip the narrow conveyor passages.
    if (b.style !== 'silo') continue
    const z = b.z + (b.baysZ * BAY) / 2
    for (let i = 0; i < b.baysX; i++) {
      const x = b.x + (i + 0.5 - b.baysX / 2) * BAY
      if (
        plan.shore(x, z + 1) !== 'paving' ||
        !plan.clear(x, z + 1.57, 1.39) ||
        plan.onRoad(x, z + 1.57, 3.65)
      )
        continue
      // Same fourth-bay riser as the +Z pour of the bin wall.
      if (i % 4 === 2) {
        film(x + 0.08, z + 1.29, 1.77, 2.37, 0x968673, 0, 0.013)
        film(x, z + 0.65, 1.17, 0.84, 0x685446, along, 0.02, wear)
        drain(x, z + 1.37)
        film(x + 0.45, z + 2.09, 1.07, 0.45, 0x786857, -1.88, 0.026, wear)
        continue
      }
      const line = i & 1 ? worn : amber
      for (const side of sides)
        film(x + side * 1.26, z + 1.33, 2.19, 0.14, line, along)
      film(x, z + 2.49, 2.65, 0.14, line)
      for (let j = -1; j <= 1; j++)
        film(x + j * 0.72, z + 1.34, 2.15, 0.17, j ? line : worn, -1.22)
      film(x + 0.12, z + 1.3, 2.48, 0.86, 0x887e6d, -1.48, 0.049, wear)
    }
  }

  for (const mark of plan.landmarks) {
    const m: Freight = mark
    const { x, z } = m
    if (m.type === 'pump' && m.yaw === -along) {
      // Truck racks: pale, saw-cut spill course below the delivery arms,
      // tyre pairs straddling the couplers, a sump at each end of the island.
      for (const side of sides) {
        const at = z + side * 3
        film(x + 3.48, at, 5.97, 3.84, 0x928779, along, 0.012)
        film(x + 5.24, at, 5.97, 0.18, amber, along)
        for (const tyre of sides) {
          const run = x + 3.38 + tyre * 0.94
          film(run, at, 6, 0.46, 0x695f54, along, 0.021)
          film(run, at + side * 0.64, 4.43, 0.36, 0x484444, side * along, 0.03, wear)
        }
        drain(x + 1.89, at, along)
        film(x + 3.39, z + side * 5.82, 3.49, 0.21, side > 0 ? white : worn)
        for (let j = -1; j <= 1; j++)
          film(x + j * 0.82, z + side * 5.47, 1.22, 0.23, amber, -side * 0.99)
      }
    } else if (m.duty === 'through' && x === railX(z) && plan.inSite(x - 5, z)) {
      // The east walk of the weigh house. Each pair of white stop ticks
      // faces a pair of old portal feet. Leave the shoulder and gates clear.
      for (const end of sides) {
        const station = z + end * 6
        for (const edge of sides) {
          const line = x + 4.17 + 0.84 * edge
          for (const half of sides) {
            const run = plan.onRoad(line, station + half * 6, 2.3) ? 5.42 : 5.98
            film(line, station + half * run * 0.5, run, 0.17, edge < 0 ? amber : worn, along)
          }
        }
        film(x + 4.17, station, 1.48, 0.33, white)
        film(x + 4.17, station - end * 0.72, 1.48, 0.16, white)
        film(x + 4.1, station, 3.28, 0.71, 0x655e59, end * along, 0.048, wear)
      }
    } else if (m.duty === 'bonded' && Math.abs(m.yaw) === along) {
      // A straddle carrier's outside wheels polish a lane beside the
      // twistlocks. Only the exposed face of a bank gets a running strip.
      for (const side of sides) {
        const lane = x + side * 3.38
        if (!plan.clear(lane, z, 1.97) || plan.onRoad(lane, z, 4.38)) continue
        for (const end of sides) {
          const at = z + end * 3.1125
          if (!plan.clear(lane, at + end * 1.48, 1.97) || plan.onRoad(lane, at + end * 1.48, 4.38))
            continue
          film(lane, at, 6.2, 0.63, 0x554e49, along, 0.017)
          film(lane, at, 5.89, 0.41, 0x403c3a, end * along, 0.026, wear)
          film(lane - side * 1.44, at, 6.21, 0.19, amber, along)
          film(lane + side * 1.38, at, 3.63, 0.21, fogLine, along)
          film(lane - side * 0.89, at + end * 2.71, 1.13, 0.24, amber)
        }
      }
    }
  }
}

interface Cut {
  lo: number
  hi: number
  // A signal belongs to the crossing survey; a turn belongs to the node,
  // which may consist entirely of meeting survey endpoints.
  cross?: Avenue
  curb?: number
  at?: number
  hasExit?: boolean
  hold?: boolean
  walk?: boolean
}

// In road coordinates +s runs from a to b and +t is the driver's right.
// Keep the lane centres in step with the two carriageways in traffic.ts.
class Avenue {
  readonly length: number
  readonly half: number
  readonly dx: number
  readonly dz: number
  readonly angle: number
  readonly rotation: Quat
  readonly reverse: Quat
  readonly divided: boolean
  readonly loading: boolean
  readonly separator: number
  readonly inside: number
  private phase = 0

  constructor(
    readonly works: Works,
    readonly road: Road,
    readonly index: number,
  ) {
    const x = road.b.x - road.a.x,
      z = road.b.z - road.a.z
    this.length = Math.hypot(x, z)
    this.half = road.width * 0.5
    this.dx = x / this.length
    this.dz = z / this.length
    this.angle = Math.atan2(z, x)
    this.rotation = yawQuat(this.angle)
    this.reverse = yawQuat(this.angle + Math.PI)
    this.divided = road.width >= 19
    this.loading = road.width >= 21.5 && works.plan.options.district === 'sable'
    this.separator = this.divided ? 5.4 : road.width >= 14 ? 3.6 : 0
    this.inside = this.divided ? 3.3 : road.width >= 14 ? 1.8 : Math.min(2.07, road.width * 0.16)
  }

  private x(s: number, t: number): number {
    return this.road.a.x + s * this.dx - t * this.dz
  }
  private z(s: number, t: number): number {
    return this.road.a.z + s * this.dz + t * this.dx
  }

  // Project the intersection of an oriented footprint and our finite-width
  // carriageway. Clip on both axes of the other rectangle too: projecting
  // just its corners would erase entire streets at a shallow crossing.
  private clip(
    cuts: Cut[],
    x: number,
    z: number,
    dx: number,
    dz: number,
    along: number,
    across: number,
    half: number,
    other?: Avenue,
    curb?: number,
  ): void {
    const ox = x - this.road.a.x,
      oz = z - this.road.a.z
    const s = ox * this.dx + oz * this.dz,
      t = oz * this.dx - ox * this.dz
    const c = this.dx * dx + this.dz * dz,
      d = this.dx * dz - this.dz * dx
    const ac = Math.abs(c),
      ad = Math.abs(d)
    if (Math.abs(t) > half + ad * along + ac * across) return
    const reach = ac * along + ad * across
    let lo = Math.max(0, s - reach),
      hi = Math.min(this.length, s + reach)
    if (ac > 1e-6) {
      const mid = s + (t * d) / c,
        span = (along + ad * half) / ac
      lo = Math.max(lo, mid - span)
      hi = Math.min(hi, mid + span)
    }
    if (ad > 1e-6) {
      const mid = s - (t * c) / d,
        span = (across + ac * half) / ad
      lo = Math.max(lo, mid - span)
      hi = Math.min(hi, mid + span)
    }
    if (lo > hi + 0.001) return
    const cut: Cut = { lo, hi }
    if (curb !== undefined) {
      cut.curb = curb
      this.phase = s - 3.55 / 2
    }
    if (other && (lo === 0 || hi === this.length)) cut.at = lo === 0 ? 0 : this.length
    if (other && ad > 0.48) {
      const at = s - (t * c) / d
      const left = t - ad * along < -half - 2,
        right = t + ad * along > half + 2
      const through = at > across + 2 && at < this.length - across - 2
      if (Math.abs(t) <= ad * along + 0.5) {
        if (at >= -0.01 && at <= this.length + 0.01) cut.at = at
        if (through || (left && right)) {
          cut.cross = other
          cut.hasExit = left || right
        }
      }
    }
    cuts.push(cut)
  }

  draw(roads: Avenue[]): void {
    const cuts: Cut[] = []
    for (const other of roads) {
      if (other === this) continue
      const { a, b } = other.road
      this.clip(
        cuts,
        (a.x + b.x) / 2,
        (a.z + b.z) / 2,
        other.dx,
        other.dz,
        other.length / 2,
        other.half,
        this.half,
        other,
      )
    }
    // The structural deck owns even the dry portion of a bridge. Reserve its
    // landfalls, railings and approach shoulders independently of grid height.
    for (const site of this.works.plan.buildings) {
      const bridge = site.style === 'bridge'
      const aligned =
        bridge &&
        Math.abs(Math.sin(this.angle - site.yaw)) < 0.001 &&
        Math.abs((site.z - this.road.a.z) * this.dx - (site.x - this.road.a.x) * this.dz) < 0.01
      const pad = bridge && !aligned ? 1.35 : 0
      this.clip(
        cuts,
        site.x,
        site.z,
        Math.cos(site.yaw),
        Math.sin(site.yaw),
        (site.baysX * BAY) / 2 + pad,
        (site.baysZ * BAY) / 2 + pad,
        this.half + (bridge ? 2.4 : 0),
        undefined,
        aligned ? (site.baysZ * BAY) / 2 - Math.min(3, site.baysZ - 1) : undefined,
      )
    }
    // A level crossing interrupts the kerbs, parking and lane paint, not
    // the traffic graph. The gate is on the approaching driver's right.
    if (this.works.plan.options.district === 'sable' && this.dx === 1) {
      for (const c of crossings) {
        if (this.road.a.z !== c.z) continue
        const s = railX(c.z) - this.road.a.x
        if (s < 0 || s > this.length) continue
        // Stop 2.42 m before the outboard hinge, not under the blade.
        const bar = 9.7
        cuts.push({ lo: s - bar, hi: s + bar })
        const inner = this.divided ? 1.12 : 0.18
        const outer = this.loading ? 9.35 : this.half - 0.67
        for (const dir of sides)
          this.across(s - dir * bar, (dir * (inner + outer)) / 2, outer - inner, 0.41, white)
      }
    }
    cuts.sort((a, b) => a.lo - b.lo)
    let from = 0,
      previous: Cut | undefined
    for (const cut of cuts) {
      if (cut.lo - from > 1) this.block(from, cut.lo, previous, cut)
      if (cut.hi >= from) {
        from = cut.hi
        previous = cut
      }
    }
    if (this.length - from > 1) this.block(from, this.length, previous, undefined)
  }

  // Include the full set of grid vertices supporting a patch, not just its
  // midpoint. This also rejects the sloping last cell of an oblique seawall.
  private dry(s: number, t: number, length: number, width: number, level = false): boolean {
    const { grid, plan } = this.works
    const x = this.x(s, t),
      z = this.z(s, t)
    const ex = (Math.abs(this.dx) * length + Math.abs(this.dz) * width) / 2
    const ez = (Math.abs(this.dz) * length + Math.abs(this.dx) * width) / 2
    const a = Math.floor((x - ex - grid.x) / grid.step),
      b = Math.ceil((x + ex - grid.x) / grid.step)
    const c = Math.floor((z - ez - grid.z) / grid.step),
      d = Math.ceil((z + ez - grid.z) / grid.step)
    if (a < 0 || c < 0 || b >= grid.cols || d >= grid.rows || plan.shore(x, z) === 'sea')
      return false
    for (let j = c; j <= d; j++)
      for (let i = a; i <= b; i++) {
        const k = j * grid.cols + i
        const y = grid.heights[k]
        if (level ? y !== 0 : y < 0 && !grid.dry?.[k]) return false
      }
    return true
  }

  // Rigid posts take the original triangle elevation at the foot. Paint
  // and kerbs instead follow the same triangles dynamically in geoPaint.
  private grade(x: number, z: number): number {
    const { grid } = this.works
    const u = (x - grid.x) / grid.step,
      v = (z - grid.z) / grid.step
    const i = Math.floor(u),
      j = Math.floor(v)
    const s = u - i,
      t = v - j
    const k = i + j * grid.cols,
      h = grid.heights
    const y = s + t <= 1 ? h[k] : h[k + grid.cols + 1]
    return s + t <= 1
      ? y + s * (h[k + 1] - y) + t * (h[k + grid.cols] - y)
      : y + (1 - s) * (h[k + grid.cols] - y) + (1 - t) * (h[k + 1] - y)
  }

  private mark(
    s: number,
    t: number,
    length: number,
    width: number,
    color: number,
    y = 0.04,
    angle = 0,
  ): void {
    const cs = angle ? Math.abs(Math.cos(angle)) : 1
    const sn = angle ? Math.abs(Math.sin(angle)) : 0
    const ds = length * cs + width * sn,
      dt = width * cs + length * sn
    if (!this.dry(s, t, ds, dt)) return
    // The bridge table and the dock sag have short vertical curves. Keep
    // a stripe on those grades within one raster interval per half panel.
    if (
      ds > 3 &&
      (this.grade(this.x(s, t), this.z(s, t)) !== 0 ||
        this.grade(this.x(s - ds / 2, t), this.z(s - ds / 2, t)) !== 0 ||
        this.grade(this.x(s + ds / 2, t), this.z(s + ds / 2, t)) !== 0)
    ) {
      const along = length * cs >= width * sn
      const u = (along ? length * Math.cos(angle) : -width * Math.sin(angle)) / 4
      const v = (along ? length * Math.sin(angle) : width * Math.cos(angle)) / 4
      for (const side of sides)
        this.mark(
          s + side * u,
          t + side * v,
          along ? length / 2 : length,
          along ? width : width / 2,
          color,
          y,
          angle,
        )
      return
    }
    // Put the stripe's middle pair of vertices across a transverse cut,
    // too. A stop bar follows the crown instead of bridging its shoulders.
    const across = width > length
    const turn = across ? angle + Math.PI / 2 : angle
    this.works.paint.shape(
      Shape.Mesh,
      this.x(s, t),
      y,
      this.z(s, t),
      across ? width : length,
      0.02,
      across ? length : width,
      color,
      Material.Marking,
      turn ? yawQuat(this.angle + turn, this.works.brush) : this.rotation,
    )
  }

  private rub(
    s: number,
    t: number,
    run: number,
    width: number,
    color: number,
    y: number,
    ramp = false,
  ): void {
    if (!this.dry(s, t, Math.abs(run), width)) return
    const { wear, brush } = this.works
    const turn = run < 0 ? this.reverse : this.rotation
    wear.shape(
      Shape.Mesh,
      this.x(s, t),
      y,
      this.z(s, t),
      Math.abs(run),
      0.02,
      width,
      color,
      Material.Marking,
      ramp ? quatMul(turn, crossfall, brush) : turn,
    )
  }

  private cover(s: number, t: number, width: number): boolean {
    if (!this.dry(s, t, 1.14, width)) return false
    const { paving, iron } = this.works
    const x = this.x(s, t),
      z = this.z(s, t)
    paving.rotatedBox(x, 0.015, z, 1.14, 0.035, width, this.rotation, 0x282423, Material.Marking)
    iron.shape(
      Shape.Mesh,
      x,
      0.047,
      z,
      1.12,
      0.03,
      width,
      0x887e70,
      Material.Marking,
      this.rotation,
    )
    return true
  }

  // Recessed two-leaf utility lid on the footway, single steel road
  // plate over an open cut. Bed both edges in the same tarred rebate.
  private plate(s: number, t: number, base: number, road: boolean): void {
    const length = road ? 1.86 : 1.16
    const width = road ? 1.09 : 0.62
    const { paving } = this.works
    const x = this.x(s, t),
      z = this.z(s, t)
    paving.rotatedBox(
      x,
      base + 0.005,
      z,
      length + 0.09,
      0.012,
      width + 0.08,
      this.rotation,
      0x373639,
      Material.Marking,
    )
    paving.rotatedBox(
      x,
      base + 0.016,
      z,
      length,
      0.014,
      width,
      this.rotation,
      road ? 0x77665a : 0x696866,
      Material.Marking,
    )
    if (!road) this.mark(s, t, 0.029, width, 0x313032, base + 0.028)
    for (const end of sides) {
      const key = s + end * (length / 2 - 0.14)
      this.mark(key, t, 0.063, 0.16, 0x28272a, base + 0.029)
      if (road) this.mark(key, t + end * 0.39, 0.21, 0.16, 0xd9a244, base + 0.031)
    }
  }

  // The chamber has a solid lid, unlike the slots against the kerb. Keep
  // the two keyways in the cover and the reinstatement joint outside it.
  private manhole(s: number, t: number): void {
    const { iron } = this.works
    const x = this.x(s, t),
      z = this.z(s, t)
    iron.shape(Shape.Cylinder, x, 0.03, z, 0.93, 0.018, 0.93, 0x302f30, Material.Marking)
    iron.shape(Shape.Cylinder, x, 0.044, z, 0.78, 0.016, 0.78, 0x77736d, Material.Marking)
    for (const side of sides) this.mark(s, t + side * 0.24, 0.19, 0.073, 0x28282b, 0.061)
  }

  private line(from: number, to: number, t: number, width: number, color: number, y = 0.04): void {
    const n = Math.ceil((to - from) / 6)
    if (n <= 0) return
    const step = (to - from) / n
    for (let i = 0; i < n; i++) this.mark(from + (i + 0.5) * step, t, step, width, color, y)
  }

  // Phase belongs to the street, not the individual blocks. Keep even
  // the end of a clipped dash where the next plate carries its other half.
  private broken(
    from: number,
    to: number,
    t: number,
    width: number,
    color: number,
    pitch: number,
    length: number,
    deck = false,
  ): void {
    const phase = this.phase + Math.floor((from - this.phase) / pitch) * pitch
    for (let s = phase; s < to; s += pitch) {
      const first = Math.max(from, s),
        last = Math.min(s + length, to)
      if (last - first > (deck ? 0.01 : 0.65))
        this.mark((first + last) / 2, t, last - first, width, color)
    }
  }

  private across(
    s: number,
    t: number,
    width: number,
    length: number,
    color: number,
    y = 0.04,
  ): void {
    const n = Math.ceil(width / 4.5),
      step = width / n
    for (let i = 0; i < n; i++)
      this.mark(s, t - width / 2 + step * (i + 0.5), length, step, color, y)
  }

  private slip(s: number): boolean {
    if (!this.works.grid.dry || this.dx !== 0 || this.road.a.x !== craneRoad.x) return false
    const z = this.z(s, 0)
    return z > craneRoad.north && z < craneRoad.south
  }

  // Break the west kerb for a flush apron. Short returns cap the exposed
  // ends of the walk; the yellow bars lead to the gate, not a new lane.
  private apron(mid: number): void {
    const { paving, finish } = this.works
    const span = craneRoad.x - this.half - gateX - 0.75
    for (const side of sides) {
      const edge = mid + side * craneRoad.mouth
      paving.rotatedBox(
        this.x(edge, -this.half - 1.13),
        0.067,
        this.z(edge - side * 0.17, 0),
        0.32,
        0.134,
        2.2,
        this.rotation,
        finish.stone,
        Material.Marking,
      )
      this.across(edge - side * 1.62, -this.half - span / 2, span, 0.18, yellow)
    }
    for (let s = mid - craneRoad.mouth + 3; s < mid + craneRoad.mouth - 2; s += 1.5)
      this.mark(s, -this.half - 1.26, 2.35, 0.29, yellow, 0.047, 1.04)
  }

  // The trailer strip runs between the outside running lane and the
  // gutter. Hatch the two noses, leaving a drive-width break at a real door.
  private loadingBay(a: number, b: number, side: number): void {
    if (b <= a) return
    const inner = 9.35
    this.line(a, b, side * inner, 0.18, 0xd9d1b9)
    if (b - a < 8) return
    const outer = this.half - 0.63
    const width = outer - inner
    const center = side * (inner + width / 2)
    this.line(a, b, center, width, 0x595049, 0.015)
    const cap = Math.min(6.9, (b - a) * 0.31)
    for (const end of sides) {
      const s = end < 0 ? a : b
      this.across(s - end * 0.14, center, width - 0.2, 0.22, yellow)
      for (let d = 1.4; d < cap; d += 1.9)
        this.mark(
          s - end * d,
          center,
          (width - 0.3) * 1.25,
          0.22,
          0xd7a245,
          0.047,
          side * end * 0.927,
        )
      const nose = end < 0 ? a : b - cap
      this.line(nose, nose + cap, side * outer, 0.2, yellow)
    }
    this.broken(a + cap, b - cap, side * outer, 0.18, 0xd3a154, 4.3, 2.55)
    for (const wheel of sides)
      this.line(a + cap, b - cap, center + wheel * width * 0.27, 0.24, 0x473e39, 0.024)
  }

  // A lane at a time over the settlement line. The matching piece beyond
  // the steel angle belongs to drawBridge, not to this deformable fill.
  private landing(edge: number, dir: number, span: number, curb: number): void {
    // Narrow spans also carry local streets without an outer running lane.
    const lane = curb < 8 ? this.inside : this.divided ? 7.5 : 5.4
    const run = Math.min(span, this.grade(this.x(edge, 0), this.z(edge, 0)) > 0 ? 5.3 : 4.2)
    if (run < 1.5) return
    const t = dir * lane
    const half = Math.min(1.55, this.half - lane - 0.31)
    const s = edge - (dir * run) / 2
    if (half < 1.2 || !this.dry(s, t, run, half * 2)) return
    this.mark(s, t, run, half * 2, 0x39383a, 0.013)
    this.mark(s + dir * 0.06, t, run - 0.12, half * 2 - 0.14, 0x524f50, 0.021)
    // The returning stream still runs on the old course. Its saw cut is
    // closer to the joint; the two seals never span the channel as one.
    this.across(edge - dir * 0.27, -t, half * 2, 0.52, 0x827971, 0.019)
    for (const side of sides) {
      const reach = Math.min(span, run + (side > 0 ? 1.1 : 2.75))
      this.rub(edge - (dir * reach) / 2, t + dir * side * 0.94, dir * reach, 0.43, 0x403e3e, 0.032)
    }
  }

  // Resolve the arms at the centreline crossing, not at the clipped corner.
  // A continuation can start on a different survey (e.g. Palm's bridge
  // table), and a single through survey can supply both side streets.
  private throat(edge: number, dir: number, span: number, reserve: number, cut?: Cut): number {
    if (!cut || cut.at === undefined) return reserve
    // A cut is shared by the blocks on either side of the intersection.
    cut.walk = cut.hold = false
    if (span < 8) return reserve
    const endpoint = dir < 0 ? 0 : this.length
    const at = cut.at
    const x = this.x(at, 0),
      z = this.z(at, 0)
    let arms = Math.abs(at - endpoint) > this.half + 2 ? straight : 0
    let crossing = 0
    for (const other of this.works.roads) {
      if (other === this) continue
      const { dx, dz, length, road } = other
      const u = x - road.a.x,
        v = z - road.a.z
      if (Math.abs(u * dz - v * dx) > 0.05) continue
      const distance = u * dx + v * dz
      if (distance < -0.05 || distance > length + 0.05) continue
      const turn = dir * (this.dx * dz - this.dz * dx)
      const ahead = dir * (this.dx * dx + this.dz * dz)
      for (const hand of sides) {
        if ((hand < 0 ? distance : length - distance) < 2) continue
        if (Math.abs(turn) < Math.abs(ahead) * 0.55) {
          if (ahead * hand > 0) arms |= straight
        } else {
          arms |= turn * hand < 0 ? leftTurn : rightTurn
          crossing = Math.max(crossing, other.half)
        }
      }
    }
    // A bend has only one available direction.
    if (!(arms & (arms - 1))) return reserve
    const freight = this.works.plan.options.district === 'sable'
    const inset = this.slip(edge) ? railInset : 0
    const median = this.divided ? 1.12 : this.separator ? 0.18 : 0.07
    const shoulder = this.loading ? 9.35 : this.half - 0.67 - (dir > 0 ? inset : 0)
    // Traffic measures two metres of bumper clearance from the swept
    // intersection. Place the bar just inside that limit, not behind a
    // second, independent cycle crossing under the stopped front axle.
    const stop = 1.79
    const signal = Math.max(this.half, crossing) >= 8 || Math.min(this.half, crossing) >= 7
    const turnOnly = !(arms & straight)
    cut.hold = signal || this.half <= crossing || turnOnly
    if (cut.hold) {
      const width = shoulder - median
      this.across(edge - dir * stop, dir * (median + width / 2), width, 0.37, white)
    }
    if (this.separator && span > 19) {
      const s = edge - dir * 7.3
      const outside = this.divided ? 7.5 : 5.4
      if (arms & leftTurn) this.arrow(s, dir, this.inside, -1, !turnOnly)
      else if (this.divided) this.arrow(s, dir, this.inside, 0, true)
      if (arms & rightTurn) this.arrow(s, dir, outside, 1, !turnOnly)
      else if (this.divided) this.arrow(s, dir, outside, 0, true)
    }
    const square = Math.abs(edge - at) - crossing < 3
    if (
      signal &&
      square &&
      span >= 14 &&
      (!freight || Math.min(this.half, crossing) >= 8) &&
      this.dry(edge - dir * 0.7, -inset / 2, 2.6, this.road.width - inset + 2.6)
    ) {
      cut.walk = true
      this.crossing(edge, dir, -inset / 2, this.road.width - inset - 1.34, crossing)
    }
    // Only the through boulevard owns the keep-clear box. Confine the
    // diagonals to the central rectangle even where side streets splay.
    if (
      dir > 0 &&
      this.divided &&
      this.works.plan.options.district === 'crown' &&
      arms === (leftTurn | straight | rightTurn) &&
      square &&
      cut.cross &&
      !cut.cross.divided
    )
      this.keepClear(at, Math.min(crossing, this.half) - 1.1)
    return cut.hold ? stop + 0.21 : 0.45
  }

  private keepClear(at: number, radius: number): void {
    const ink = 0xc09243
    for (const side of sides) {
      this.line(at - radius, at + radius, side * radius, 0.17, ink)
      this.across(at + side * radius, 0, radius * 2, 0.17, ink)
      for (let i = -2; i <= 2; i++) {
        const shift = (i * radius) / 3
        const length = (radius - Math.abs(shift)) * 2 * Math.SQRT2
        const n = Math.ceil(length / 5),
          step = length / n
        for (let j = 0; j < n; j++) {
          const d = ((j + 0.5) * step - length / 2) * Math.SQRT1_2
          this.mark(
            at + shift + d,
            side * (d - shift),
            step,
            0.14,
            ink,
            0.036,
            (side * Math.PI) / 4,
          )
        }
      }
    }
  }

  // A flush, rounded warning apron between the two yellow lines, rather
  // than a solid obstacle across the walk. Stop short of the first trough.
  private refuge(edge: number, dir: number): boolean {
    const s = edge + dir * 2.37
    if (!this.dry(s, 0, 4.4, 2.03, true)) return false
    const { paving, finish } = this.works
    const tip = edge + dir * 1.16
    paving.shape(
      Shape.Cylinder,
      this.x(tip, 0),
      0.035,
      this.z(tip, 0),
      1.92,
      0.05,
      1.92,
      0xd1a052,
      Material.Marking,
    )
    const bed = tip + dir * 1.64
    paving.rotatedBox(
      this.x(bed, 0),
      0.033,
      this.z(bed, 0),
      3.28,
      0.064,
      1.92,
      this.rotation,
      finish.stone,
      Material.Marking,
    )
    this.mark(bed + dir * 0.43, 0, 2.42, 1.51, finish.walk, 0.076)
    const lip = tip + dir * 0.48
    paving.shape(
      Shape.Mesh,
      this.x(lip, 0),
      0.087,
      this.z(lip, 0),
      1.54,
      0.02,
      0.72,
      0xe8b461,
      Material.Marking,
      yawQuat(this.angle + Math.PI / 2, this.works.brush),
    )
    this.rub(bed, -dir * 0.83, -dir * 2.72, 0.2, 0x75675b, 0.088)
    return true
  }

  private block(lo: number, hi: number, start?: Cut, end?: Cut): void {
    const span = hi - lo
    const firstPost = this.works.hardware.count,
      firstWalk = this.works.paving.count
    // Planted islands and mast footprints retain the original civil
    // setbacks, independent of the position of the surface stop line.
    const nearReserve = this.setback(lo, -1, span, start)
    const farReserve = this.setback(hi, 1, span, end)
    const islandStart = lo + nearReserve,
      islandEnd = hi - farReserve
    const a = lo + this.throat(lo, -1, span, nearReserve, start)
    const b = hi - this.throat(hi, 1, span, farReserve, end)
    const slip = this.slip((lo + hi) / 2)
    const taper = Math.min(8, (b - a) / 2)
    this.verges(
      lo,
      hi,
      start,
      end,
      slip,
      a + (start?.curb ? taper : 0),
      b - (end?.curb ? taper : 0),
    )
    this.seatPosts(firstPost, firstWalk)
    if (b - a < 1) return
    if (!slip && (start?.curb || end?.curb)) {
      if (start?.curb) this.landing(a, -1, taper, start.curb)
      if (end?.curb) this.landing(b, 1, taper, end.curb)
    }

    if (this.divided) {
      // Leave the turn pockets, bends, elevated table and truck route flush.
      // On the divided city boulevards a trough occupies only the inner 1.3 m
      // between the two yellow lines. Each short section has its own bearing.
      const { plan, gardens } = this.works
      const planted = plan.options.district !== 'sable' && islandEnd - islandStart > 32
      this.line(a, b, 0, 2.04, planted ? 0x827966 : 0x70685e, 0.023)
      if (planted) {
        const count = Math.ceil((islandEnd - islandStart - 26) / 17)
        const pitch = (islandEnd - islandStart - 26) / count
        for (let i = 0; i < count; i++) {
          const s = islandStart + 13 + (i + 0.5) * pitch
          const x = this.x(s, 0),
            z = this.z(s, 0)
          if ((x - plan.spawn.x) ** 2 + (z - plan.spawn.z) ** 2 < 36 ** 2) continue
          const length = Math.min(pitch - 1, (i + this.index) % 3 ? 7.8 : 3.85)
          if (!this.dry(s, 0, length, 1.3, true)) continue
          gardens.hedge(x, z, length, 1.3, this.angle)
        }
      }
      const near = planted && !start?.curb && this.refuge(a, 1)
      const far = planted && !end?.curb && this.refuge(b, -1)
      for (let s = a + 1.4; s < b - 1; s += 3.35) {
        if ((s - a > 9 && b - s > 9) || (near && s - a < 5.3) || (far && b - s < 5.3)) continue
        // Outward-facing chevrons divide opposed streams, not a diagonal
        // bar pointing the driver into the opposing carriageway.
        const end = s < (a + b) / 2 ? -1 : 1
        for (const side of sides)
          this.mark(s, side * 0.46, 1.45, 0.2, yellow, 0.05, -end * side * 0.69)
      }
    }
    const bays = this.half >= 5.5 && !this.separator && b - a >= 15
    const freight = this.works.plan.options.district === 'sable'
    if (bays && !freight && !start?.curb && !end?.curb) {
      // Local streets have a short no-passing lead at the two corners,
      // then a broken advisory centre through the parking run.
      this.line(a, a + 4, 0, 0.15, yellow)
      this.broken(a + 4, b - 4, 0, 0.15, 0xe0b65e, 5.6, 2.2)
      this.line(b - 4, b, 0, 0.15, yellow)
    } else if (!this.separator) this.line(a, b, 0, 0.14, 0xd5a657)
    for (const side of sides) {
      if (this.separator) this.line(a, b, side * (this.divided ? 1.12 : 0.18), 0.16, yellow)
      // Flare narrow streets onto the bridge's full carriageway. The
      // white line meets the cast kerb even on the smaller service cuts.
      const inset = slip && side > 0 ? railInset : 0
      const edge = side * (this.loading ? 9.35 : this.half - inset - (bays ? 2.64 : 0.67))
      const near = start?.curb ? side * (start.curb - 0.67) - edge : 0
      const far = end?.curb ? side * (end.curb - 0.67) - edge : 0
      if (near)
        this.mark(
          a + taper / 2,
          edge + near / 2,
          Math.hypot(taper, near),
          0.16,
          white,
          0.04,
          -Math.atan2(near, taper),
        )
      if (far)
        this.mark(
          b - taper / 2,
          edge + far / 2,
          Math.hypot(taper, far),
          0.16,
          white,
          0.04,
          Math.atan2(far, taper),
        )
      const firstBay = a + (near ? taper : 0),
        lastBay = b - (far ? taper : 0)
      if (slip && side < 0) {
        const mid = this.road.a.z - gateZ
        const nearGate = mid - craneRoad.mouth,
          farGate = mid + craneRoad.mouth
        this.line(firstBay, Math.min(nearGate, lastBay), edge, 0.16, white)
        this.line(Math.max(farGate, firstBay), lastBay, edge, 0.16, white)
        if (nearGate >= firstBay && farGate <= lastBay) this.apron(mid)
      } else if (!this.loading)
        this.line(
          firstBay,
          lastBay,
          edge,
          bays ? 0.12 : 0.16,
          near || far ? white : bays ? 0xa7a296 : fogLine,
        )
      if (this.separator) {
        const channel = Math.min(8.5, (b - a) * 0.36)
        const left = side < 0 && start?.hold ? a + channel : a
        const right = side > 0 && end?.hold ? b - channel : b
        const offset = this.separator * side
        this.line(a, left, offset, 0.19, white)
        this.line(right, b, offset, 0.19, white)
        this.broken(left, right, offset, 0.18, white, 8, 3.55, !!(start?.curb || end?.curb))
      } else if (bays) {
        // The parked stream is 1.32 m in from the kerb. Enclose that strip,
        // rather than running the edge stripe through the passenger seats.
        const count = Math.floor((lastBay - firstBay) / 6.2)
        if (count > 0) {
          const pitch = (lastBay - firstBay) / count
          const center = side * (this.half - 1.32)
          for (let i = 0; i < count; i++) {
            const s = firstBay + i * pitch
            this.mark(
              s + pitch / 2,
              center,
              pitch - 0.05,
              2.42,
              freight ? 0x74675a : 0x57585a,
              0.015,
            )
            this.mark(s + 0.08, center - side * 0.32, 0.14, 1.92, freight ? yellow : white)
          }
        }
      }
    }
    const r = this.works.random
    const lane = this.loading ? 7.5 : freight && this.half === 8 ? 5.4 : this.inside
    for (let s = islandStart + 5 + r() * 17; s < islandEnd - 5; s += 19 + r() * 29) {
      const side = r() < 0.5 ? -1 : 1
      const offset = r(),
        length = 1.6 + r() * 3.2,
        age = r()
      // Keep the chamber frame out of the painted turn arrow.
      if (s < a + 5 || s > b - 5 || (this.separator && (side < 0 ? s - a : b - s) < 9)) continue
      this.repair(s, side, lane, offset, length, age)
    }
  }

  private repair(
    s: number,
    side: number,
    lane: number,
    offset: number,
    length: number,
    age: number,
  ): void {
    const district = this.works.plan.options.district
    const freight = district === 'sable'
    const t = side * (lane + (freight ? 1.02 : 0.89) + offset * 0.08)
    const fresh = district === 'lido' && age < 0.65
    const cut = fresh ? 1.65 : length
    if (!this.dry(s, t, cut, 1.42)) return
    // A saw cut in the outside wheel path. Put the service box at the
    // downhill end, never on the viaduct fill or the sloping slip floor.
    const near = this.grade(this.x(s - 0.75, t), this.z(s - 0.75, t))
    const far = this.grade(this.x(s + 0.75, t), this.z(s + 0.75, t))
    const fall = near === far ? side : near > far ? 1 : -1
    this.mark(s, t, cut, 1.42, 0x424044, 0.014)
    this.mark(s - fall * 0.04, t, cut - 0.22, 1.24, fresh ? 0x626367 : 0x514d4b, 0.023)
    if (near === 0 && far === 0 && !this.slip(s)) {
      if (fresh || age > 0.45) {
        const end = s + fall * (cut / 2 - 0.73)
        if (freight) this.cover(end, t, 0.91)
        else this.manhole(end, t)
      } else if (cut > 2.4 && age < 0.28) this.plate(s, t, 0.023, true)
    }
    if (fresh) return

    // Repeated axles skirt the patch as a pair, then return to the real
    // lane centre. Keep each chord short on the crests and below the paint.
    const drift = 0.49 + offset * 0.07
    const run = 4.85 - cut / 2
    const angle = Math.atan2(drift, run)
    const chord = Math.hypot(run, drift) - 0.08
    const width = freight ? 0.32 : 0.24
    const color = freight ? 0x494444 : 0x555356
    for (const tyre of sides) {
      const track = side * (lane + tyre * (freight ? 0.93 : 0.79))
      this.mark(s, track - side * drift, cut, width, color, 0.027)
      for (const end of sides)
        this.mark(
          s + (end * (cut + run)) / 2,
          track - (side * drift) / 2,
          chord,
          width,
          color,
          0.016,
          side * end * angle,
        )
    }
  }

  private setback(edge: number, dir: number, span: number, cut?: Cut): number {
    if (!cut) {
      const radius = this.half - 0.67
      if (span < 2 * radius + 4 || radius < 2) return Math.min(1, span * 0.2)
      // Carry the edge line around the actual turnaround rather than stripe
      // the centreline right off the quay. The pocket remains open asphalt.
      const base = edge - dir * (radius + 0.65)
      const step = Math.PI / 12,
        r = radius * Math.cos(step / 2)
      for (let i = 0; i < 12; i++) {
        const theta = (i + 0.5) * step - Math.PI / 2
        this.mark(
          base + dir * r * Math.cos(theta),
          r * Math.sin(theta),
          2 * radius * Math.sin(step / 2),
          0.2,
          white,
          0.04,
          Math.PI / 2 + dir * theta,
        )
      }
      if (this.separator && span > 34)
        this.arrow(base - dir * 5, dir, this.separator + 1.65, -1, false)
      return radius + 0.65
    }
    if (cut.curb !== undefined) return 0
    const other = cut.cross
    if (!other || span < 13) return 0.25
    const signal = Math.max(this.half, other.half) >= 8 || Math.min(this.half, other.half) >= 7
    const priority =
      this.half > other.half || (this.half === other.half && this.index < other.index)
    const industrial = this.works.plan.options.district === 'sable'
    if (signal) this.post(edge - dir * 1.35, dir, true, priority)
    const inset = this.slip(edge) ? railInset : 0
    const pedestrian =
      signal &&
      cut.hasExit &&
      span >= 22 &&
      Math.abs(this.dx * other.dx + this.dz * other.dz) < 0.33 &&
      (!industrial || Math.min(this.half, other.half) >= 8) &&
      this.dry(edge - dir * 3.3, -inset / 2, 6.5, this.road.width - inset + 2.6)
    return pedestrian ? (other.divided && !industrial && span > 23 ? 6.6 : 4.8) : 1.7
  }

  // A worn stripe isn't a darker intact rectangle. Keep the old film
  // either side of the wheel and one attached tongue at the heel. The
  // gap exposes whichever bed is really there (including the red walk).
  private crossingBar(
    s: number,
    t: number,
    length: number,
    width: number,
    wheel: number,
    ink: number,
    worn: number,
  ): void {
    const lo = t - width / 2,
      hi = t + width / 2
    const left = Math.max(lo, wheel - 0.11),
      right = Math.min(hi, wheel + 0.11)
    if (right - left < 0.07) {
      this.mark(s, t, length, width, ink)
      return
    }
    if (left - lo > 0.04) this.mark(s, (lo + left) / 2, length, left - lo, worn)
    if (hi - right > 0.04) this.mark(s, (hi + right) / 2, length, hi - right, worn)
    const tail = length * (0.26 + 0.44 * this.works.upkeep())
    this.mark(
      s - (Math.sign(wheel) * (length - tail)) / 2,
      (left + right) / 2,
      tail,
      right - left,
      worn,
    )
  }

  private crossing(edge: number, dir: number, t: number, width: number, cross: number): void {
    const district = this.works.plan.options.district
    const civic = district === 'crown'
    const freight = district === 'sable'
    const depth = cross >= 8.5 ? 1.94 : 1.48
    const s = edge - dir * (1.45 - depth / 2)
    // Painted limits rather than another ladder across every minor leg.
    if (freight || (!this.separator && !civic)) {
      for (const side of sides)
        this.across(s + side * (depth / 2 - 0.1), t, width, 0.19, freight ? 0xd0a456 : white)
      if (!freight) return
    }
    if (civic) this.across(s, t, width, depth, 0x845e50, 0.016)
    const n = Math.floor(width / (freight ? 2.2 : civic ? 1.46 : 1.26))
    const pitch = width / n
    const track = freight ? 0.94 : 0.79
    for (let i = 0; i < n; i++) {
      const at = t + (i - (n - 1) / 2) * pitch
      const lane =
        this.separator && Math.abs(at) > this.separator ? (this.divided ? 7.5 : 5.4) : this.inside
      const wheel = (at < 0 ? -1 : 1) * (lane + (Math.abs(at) < lane ? -track : track))
      if (freight) {
        this.crossingBar(s, at, depth - 0.56, 0.29, wheel, 0xcdaf79, 0xa28a63)
      } else if (civic) {
        for (const end of sides)
          this.crossingBar(s + end * (depth / 2 - 0.2), at, 0.36, 0.82, wheel, 0xe2d7bf, 0xb3a58f)
      } else this.crossingBar(s, at, depth, 0.55, wheel, white, 0xbab7ac)
    }
  }

  private arrow(s: number, dir: number, lane: number, turn: number, straight: boolean): void {
    const t = dir * lane
    if (!this.dry(s, t, 5.4, 3.35)) return
    const worn = turn && (this.index + (dir > 0 ? 1 : 0)) % 3 !== 0
    const chalk = worn ? 0xbab6a8 : white
    this.mark(s - dir * 0.7, t, 2.6, 0.3, chalk)
    const head = (along: number, across: number, angle: number) => {
      this.works.paint.shape(
        Shape.Triangle,
        this.x(along, across),
        0.053,
        this.z(along, across),
        1.22,
        0.02,
        1.48,
        angle && worn ? 0xa6a395 : chalk,
        Material.Marking,
        yawQuat(this.angle - (dir * Math.PI) / 2 + angle, this.works.brush),
      )
    }
    if (straight || !turn) head(s + dir * 1.26, t, 0)
    if (turn) {
      this.mark(s + dir * 0.44, t + dir * turn * 0.29, 1.02, 0.31, chalk, 0.046, turn * 0.71)
      head(s + dir * 1.23, t + dir * turn * 0.97, turn * 0.71)
      if (worn) {
        const tyre = this.works.plan.options.district === 'sable' ? 0.94 : 0.79
        this.rub(s + dir * 0.53, t + dir * turn * tyre, dir * 2.91, 0.32, 0x676365, 0.066)
      }
    }
  }

  // Drop one kerb module at the nearest suitable door. Intersect the drive
  // with the actual wall plane, stopping short of its nearer corner on a skew.
  private access(lo: number, hi: number, side: number, step: number): number {
    if (step < 4 || this.half < 7 || hi - lo < 22) return -1
    const { plan, grid } = this.works
    let bay = -1,
      depth = 15
    let loading = false
    for (const site of plan.buildings) {
      const goods = site.style === 'hall' || site.style === 'plant'
      if (!goods && site.style !== 'garage' && site.style !== 'hotel') continue
      const x = site.x - this.road.a.x,
        z = site.z - this.road.a.z
      const u = x * this.dx + z * this.dz,
        v = side * (z * this.dx - x * this.dz) - this.half
      if (u < lo + 8 || u > hi - 8 || v < 3 || v > 60) continue
      const c = Math.cos(site.yaw - this.angle),
        d = Math.sin(site.yaw - this.angle)
      const along = Math.abs(c) > Math.abs(d)
      const slope = along ? d / c : -c / d
      if (Math.abs(slope) > 0.32) continue
      const half = (along ? site.baysZ : site.baysX) * BAY * 0.5
      const i = Math.floor((u - lo) / step)
      const s = lo + (i + 0.5) * step
      const gap = v - half / Math.max(Math.abs(c), Math.abs(d)) + side * slope * (s - u)
      const reach = gap - Math.abs(slope) * step * 0.5 - 0.55
      if (reach < 2.85 || reach >= depth) continue
      if (!this.dry(s, side * (this.half + reach / 2), step, reach, true)) continue
      // Three overlapping rows of probes exclude other lanes, landmarks
      // and neighbouring lots all the way from the footway to the sill.
      let clear = true
      const n = Math.ceil(reach / 1.5)
      for (let j = 0; j < n && clear; j++) {
        const t = side * (this.half + 1 + (j * (reach - 2)) / (n - 1))
        for (let k = -1; k <= 1; k++) {
          const at = s + k * (step / 2 - 0.94)
          const px = this.x(at, t),
            pz = this.z(at, t)
          const shore = plan.shore(px, pz)
          if ((shore !== 'asphalt' && shore !== 'paving') || !plan.clear(px, pz, 0.95)) {
            clear = false
            break
          }
        }
      }
      if (!clear) continue
      bay = i
      depth = reach
      loading = goods
    }
    if (bay < 0) return bay
    const s = lo + (bay + 0.5) * step,
      t = side * (this.half + depth / 2)
    const x = this.x(s, t),
      z = this.z(s, t)
    // Cast concrete over the yard asphalt; pave a bituminous entrance
    // through a stone forecourt. Blocks keeps these resurfaced cells clear.
    const r = Math.hypot(step, depth) / 2
    const right = Math.floor((x + r - grid.x) / grid.step)
    const bottom = Math.floor((z + r - grid.z) / grid.step)
    for (let j = Math.ceil((z - r - grid.z) / grid.step); j <= bottom; j++) {
      const dz = grid.z + j * grid.step - z
      for (let i = Math.ceil((x - r - grid.x) / grid.step); i <= right; i++) {
        const dx = grid.x + i * grid.step - x
        if (Math.abs(dx * this.dx + dz * this.dz) > step / 2) continue
        if (Math.abs(dz * this.dx - dx * this.dz) >= depth / 2) continue
        const shore = plan.shore(x + dx, z + dz)
        if (shore === 'paving') grid.material[j * grid.cols + i] = Material.Road
        if (shore === 'asphalt') grid.material[j * grid.cols + i] = Material.Concrete
      }
    }
    for (const edge of sides) {
      this.across(s + edge * (step / 2 - 0.22), t, depth, 0.19, loading ? yellow : white)
      if (!loading) continue
      this.across(s + edge * 0.96, t, depth * 0.85, 0.3, 0x645e55, 0.018)
      if (depth < 4.35) continue
      const at = s + edge * (step / 2 - 0.28),
        end = side * (this.half + depth - 0.58)
      const px = this.x(at, end),
        pz = this.z(at, end)
      const { hardware, gardens } = this.works
      const first = hardware.count
      hardware.shape(Shape.Cylinder, px, 0.52, pz, 0.24, 1.13, 0.24, 0xe9b44c, Material.Metal)
      hardware.shape(Shape.Cylinder, px, 0.85, pz, 0.25, 0.19, 0.25, 0x353637, Material.Paint)
      fixture(gardens.fixtures, hardware, first, 'steel', px, 0.52, pz, 0.61)
    }
    if (loading) {
      for (let i = -1; i <= 1; i++)
        this.mark(s + i * 1.21, side * (this.half + 1.14), 2.14, 0.32, yellow, 0.045, side * 1.03)
    } else {
      // Carry the walking course across the dropped entrance. The paired
      // slot drains intercept the wheel tracks on its street side.
      const { paving, finish } = this.works
      const at = side * (this.half + 1.28)
      const span = step - 0.95
      paving.rotatedBox(
        this.x(s, at),
        0.011,
        this.z(s, at),
        span,
        0.022,
        1.42,
        this.rotation,
        0x716960,
        Material.Marking,
      )
      const tiles = at + side * 0.21
      paving.shape(
        Shape.Mesh,
        this.x(s, tiles),
        0.03,
        this.z(s, tiles),
        span,
        0.02,
        0.98,
        finish.walk,
        Material.Marking,
        this.rotation,
      )
      for (const wheel of sides) this.cover(s + wheel * 0.78, at - side * 0.49, 0.32)
    }
    return bay
  }

  // Use the same pair of staggered stations as the shelter survey in
  // blocks. The marked stop occupies the outer running lane; waiting for a
  // bus doesn't require a fictitious third lane beyond the kerb.
  private busBay(a: number, b: number, side: number, drive: number, pitch: number): void {
    if (this.half < 8.5 || b - a < 24) return
    const { plan } = this.works
    const count = Math.ceil(this.length / 152)
    const center = side * (this.half - 2.3)
    const kerb = side * (this.half - 0.67)
    for (let i = 0; i < count; i++) {
      const stop = ((i + 0.5) * this.length) / count + side * 8
      const s = stop - side * 2.3
      if (s < a + 11 || s > b - 11 || Math.abs(s - drive) < 8 + pitch / 2) continue
      const walk = side * (this.half + 3.45)
      if ((side > 0 ? b - s : s - a) < 15) continue
      if (
        !plan.clear(this.x(stop, walk), this.z(stop, walk), 1.65) ||
        !this.dry(s, kerb, 16, 9, true)
      )
        continue
      const civic = plan.options.district === 'crown'
      const ink = civic ? 0xe1be6a : 0xd5c9a9
      this.line(s - 7, s + 7, center, 3.1, civic ? 0x755653 : 0x756c60, 0.012)
      for (const end of sides) {
        this.mark(s + end * 6.9, center, 0.2, 3.11, ink)
        this.mark(s + end * 5.87, center - side * 1.49, 2.06, 0.16, ink)
      }
      // Stencilled BUS, read from the approaching wheels. Separate the
      // letter strokes at their joins to leave narrow casting bridges.
      const left = center - side * 0.82,
        right = center + side * 0.82
      for (let j = -1; j <= 1; j++) {
        this.mark(s + j * 1.04, left, 0.17, 0.57, ink)
        this.mark(s + j * 1.04, right, 0.17, 0.63, ink)
      }
      for (const hand of sides) {
        this.mark(s, center + hand * 0.25, 2.04, 0.16, ink)
        this.mark(s + hand * 0.52, left + side * 0.24, 0.78, 0.15, ink)
        this.mark(s + hand * 0.52, right - side * hand * 0.23, 0.84, 0.17, ink)
      }
      this.mark(s, left - side * 0.25, 2.04, 0.16, ink)
      this.mark(s - side * 1.04, center, 0.17, 0.59, ink)
    }
  }

  // A circumscribed lot test clips a whole pavement module at an abutment:
  // the radius is longer than half the module, even on a straight bridge.
  // Work strictly up to the surveyed joint. The walk and drainage on the
  // other side belong to the structural deck and can come away with it.
  private tieIn(s: number, step: number, side: number, dir: number, curb: number): void {
    const { paving, channels, finish, grid } = this.works
    const change = curb - this.half
    const pitch = (dir * side * change) / step
    const angle = Math.atan(pitch)
    const turn = angle ? yawQuat(this.angle + angle) : this.rotation
    const facing = side > 0 ? turn : angle ? yawQuat(this.angle + angle + Math.PI) : this.reverse
    const deckWidth = curb >= 9 ? 2.64 : 1.64
    const pieces = Math.max(Math.ceil(step / grid.step), Math.ceil(Math.abs(change) / 0.26))
    const run = step / pieces
    const length = Math.hypot(run, change / pieces)
    const raised = this.grade(this.x(s, 0), this.z(s, 0)) > 0
    for (let i = 0; i < pieces; i++) {
      const f = (i + 0.5) / pieces
      const at = s + dir * (f - 0.5) * step
      const edge = this.half + change * f
      // A narrow, skewed mouth fans into its terminal. Bury the inner
      // edge beneath the diagonal nose, but keep the cast joints square.
      const back = raised ? 1.36 : 2.22 + (deckWidth - 2.22) * f
      const walk = side * (edge + (back + 0.15) / 2)
      if (!this.dry(at, walk, run, back - 0.15)) continue
      paving.rotatedBox(
        this.x(at, walk),
        0.055,
        this.z(at, walk),
        run - 0.017,
        0.11,
        back - 0.15,
        this.rotation,
        finish.walk,
        Material.Marking,
      )
      const nose = side * (edge + 0.16)
      paving.rotatedBox(
        this.x(at, nose),
        0.067,
        this.z(at, nose),
        length - 0.016 - (i === pieces - 1 ? 0.34 * Math.abs(pitch) : 0),
        0.134,
        0.34,
        turn,
        finish.stone,
        Material.Marking,
      )
      const invert = side * (edge - 0.29)
      if (this.dry(at, invert, run + 0.2, 0.56 + Math.abs(change) / pieces))
        channels.shape(
          Shape.Mesh,
          this.x(at, invert),
          0.028,
          this.z(at, invert),
          length - 0.02 - (i === pieces - 1 ? 0.56 * Math.abs(pitch) : 0),
          0.056,
          0.56,
          0x81786b,
          Material.Marking,
          facing,
        )
    }
    if (raised) this.edgeCourse(s, side, step, 0.11)
    // The rubber joint at the end of the rigid span has a separate
    // matching seal on the fill, not a strip suspended across both.
    this.mark(s + dir * (step / 2 - 0.11), side * (curb + 0.84), 0.105, 0.93, 0x605851, 0.119)
  }

  // Keep a ribbed course clear of the mast shoes on steep wing walls.
  // This is a low, walkable edge, not an unregistered waist-high rail.
  // Each short pour takes its own crossfall at the break of the slope.
  private edgeCourse(s: number, side: number, step: number, h: number): void {
    const { paving, channels, grid } = this.works
    const strip = side * (this.half + 1.55)
    const back = side * (this.half + 1.85)
    const count = Math.ceil(step / grid.step)
    const run = step / count
    for (let i = 0; i < count; i++) {
      const at = s + (i + 0.5) * run - step / 2
      if (!this.dry(at, side * (this.half + 1.66), run, 0.6)) continue
      paving.rotatedBox(
        this.x(at, strip),
        h / 2,
        this.z(at, strip),
        run - 0.014,
        h,
        0.38,
        this.rotation,
        0xc49951,
        Material.Marking,
      )
      // Keep the rear upstand out of the walk/nose pairs surveyed for
      // road water: it retains the footway, not a second carriageway.
      channels.rotatedBox(
        this.x(at, back),
        0.09,
        this.z(at, back),
        run - 0.014,
        0.18,
        0.22,
        this.rotation,
        0xada18b,
        Material.Marking,
      )
      for (let j = 0; j < 4; j++)
        this.mark(at, strip + (j - 1.5) * 0.078, run - 0.08, 0.035, 0xf3c966, h + 0.009)
    }
  }

  private verges(
    lo: number,
    hi: number,
    start: Cut | undefined,
    end: Cut | undefined,
    slip: boolean,
    a: number,
    b: number,
  ): void {
    const { plan, paving, finish, channels, warnings, upkeep } = this.works
    const n = Math.ceil((hi - lo) / (slip ? 2.5 : 5.1))
    const pitch = (hi - lo) / n
    // Opposite banks share a circuit. Stagger full-output heads across
    // the street instead of doubling the spill in each transverse band.
    const phase = this.works.lighting()
    for (const side of sides) {
      const inset = slip && side > 0 ? railInset : 0
      const curb = this.half - inset
      const walk = side * (curb + (inset ? 0.6 : 1.13))
      const drive = this.access(lo, hi, side, pitch)
      if (this.loading) {
        if (drive < 0) this.loadingBay(a, b, side)
        else {
          const door = lo + drive * pitch
          this.loadingBay(a, Math.min(b, door), side)
          this.loadingBay(Math.max(a, door + pitch), b, side)
        }
      }
      if (!slip && !this.loading)
        this.busBay(a, b, side, drive < 0 ? Infinity : lo + (drive + 0.5) * pitch, pitch)
      const service = plan.options.district === 'sable' || !this.separator
      const facing = side > 0 ? this.rotation : this.reverse
      for (let i = 0; i < n; i++) {
        if (i === drive) continue
        let step = pitch,
          s = lo + (i + 0.5) * pitch
        if (slip && side < 0) {
          const mid = this.road.a.z - gateZ
          const trim = craneRoad.mouth + pitch / 2 - Math.abs(s - mid)
          if (trim > 0) {
            step -= trim
            if (step < 0.05) continue
            s += (Math.sign(s - mid) * trim) / 2
          }
        }
        if (!this.dry(s, walk, step, inset ? 1.2 : 2.26)) continue
        const x = this.x(s, walk),
          z = this.z(s, walk)
        const radius = Math.hypot(1.14, step / 2)
        if ((!inset && !plan.clear(x, z, 0.95)) || plan.reserved(x, z, radius)) continue
        const cut = i === 0 ? start : i === n - 1 ? end : undefined
        if (plan.inSite(x, z, radius)) {
          if (cut?.curb && step > 3 && !slip)
            this.tieIn(s, step, side, i === 0 ? -1 : 1, cut.curb)
          continue
        }
        const ramp = cut?.walk ? cut : undefined
        const jamb = drive >= 0 && Math.abs(i - drive) === 1
        const h = ramp ? 0.047 : jamb ? 0.082 : 0.109
        const raised = this.grade(x, z) > 0
        // Set the backing behind the dropped nose. Leaving the full
        // slab here would hide the slope under a second vertical lip.
        const recess = ramp ? 0.28 : 0
        const strip = (raised ? side * (this.half + 0.69) : walk) + (side * recess) / 2
        const age = upkeep()
        const drain = (i + (side > 0 ? 2 : 0)) % 5 === 0 && step > 2
        // Keep the walk and nose consecutive: their actual two footprints
        // supply the road survey with the wet side of this edge.
        paving.rotatedBox(
          this.x(s, strip),
          h / 2,
          this.z(s, strip),
          step - 0.024,
          h,
          (inset ? 1.16 : raised ? 1.34 : 2.19) - recess,
          this.rotation,
          age < 0.17 ? finish.walk - 0x10100f : age > 0.87 ? finish.walk + 0x100e0e : finish.walk,
          Material.Marking,
        )
        const t = side * (curb + 0.16)
        const stone = drain || age < 0.26 ? finish.stone - 0x282522 : finish.stone
        paving.rotatedBox(
          this.x(s, t),
          ramp ? 0.0005 : (h + 0.025) / 2,
          this.z(s, t),
          step - 0.016,
          ramp ? 0.058 : h + 0.025,
          0.34,
          ramp ? quatMul(facing, crossfall, this.works.brush) : this.rotation,
          ramp ? 0xcfa865 : jamb ? (service ? yellow : 0xb84b33) : stone,
          Material.Marking,
        )
        const channel = side * (curb - 0.29)
        // Put the iron upstream of the ramp, not in the path from the
        // studs to the crossing. Lower both haunches with the stone.
        const pit = ramp ? s + (i === 0 ? 1 : -1) * (step / 2 - 0.78) : s
        const inlet = drain && this.cover(pit, channel, 0.56)
        if (step > 1 && this.dry(s, channel, step, 0.56)) {
          const count = inlet ? 2 : 1
          const rise = ramp ? 0.012 : 0.056
          for (let j = 0; j < count; j++) {
            const length = inlet ? step / 2 - 0.582 + sides[j] * (s - pit) : step - 0.024
            const at = inlet ? pit + sides[j] * (0.57 + length / 2) : s
            channels.shape(
              Shape.Mesh,
              this.x(at, channel),
              rise / 2,
              this.z(at, channel),
              length,
              rise,
              0.56,
              inlet ? 0x716960 : service ? 0x8c8275 : age < 0.26 ? 0x948979 : 0xa49a89,
              Material.Marking,
              facing,
            )
          }
        }
        if (ramp && step > 2) {
          // On the acute return the other road's mast projects part of
          // its 1.35 m setback into our walking line. Move the far tiles
          // with that projection, leaving the near route before our shoe.
          const dir = i === 0 ? -1 : 1
          const other = ramp.cross
          let offset = dir === side ? 0.69 : 1.37
          if (dir !== side && other) {
            const dot = this.dx * other.dx + this.dz * other.dz
            const turn = this.dx * other.dz - this.dz * other.dx
            offset += 1.35 * Math.max(0, dot * Math.sign(turn))
          }
          const at = s + dir * (step / 2 - offset)
          const tint = age < 0.26 ? 0xcda564 : 0xe0ab47
          this.mark(at, side * (curb + 0.51), 0.6, 0.3, tint, h + 0.016)
          this.mark(at, side * (curb + 0.84), 0.3, 0.32, tint, h + 0.016)
          const band = side * (curb + 0.68)
          warnings.shape(
            Shape.Mesh,
            this.x(at, band),
            h + 0.02,
            this.z(at, band),
            0.6,
            0.008,
            0.64,
            age < 0.26 ? 0xe0c07a : 0xf2ce71,
            Material.Marking,
            facing,
          )
        } else if (step > 3 && !service) {
          const band = side * (curb + 0.86)
          paving.shape(
            Shape.Mesh,
            this.x(s, band),
            h + 0.016,
            this.z(s, band),
            step - 0.04,
            0.02,
            0.97,
            finish.brick,
            Material.Marking,
            this.rotation,
          )
        }
        if (raised && step > 3 && !ramp) {
          const outer = side * (curb + 3.5)
          if (this.grade(x, z) - this.grade(this.x(s, outer), this.z(s, outer)) > 0.3)
            this.edgeCourse(s, side, step, h)
        }
        if (step > 3 && !raised) {
          const seam = s + step * (ramp ? (i === 0 ? 0.14 : -0.14) : 0)
          this.mark(seam, side * (curb + 1.26), 0.026, 1.84, 0x665f55, h + 0.006)
          if (!ramp && !jamb && age < 0.18)
            this.plate(s + side * step * 0.23, side * (curb + 1.77), h, false)
        }
        if (inlet && !slip && step > 3.5) {
          const fall =
            this.grade(this.x(pit - 1, channel), this.z(pit - 1, channel)) -
            this.grade(this.x(pit + 1, channel), this.z(pit + 1, channel))
          const flow = Math.sign(fall) || side
          const run = (flow > 0 ? pit - lo : hi - pit) - 0.57
          const stain = Math.min(step, run)
          this.rub(pit - flow * (0.57 + stain / 2), channel, flow * stain, 0.47, 0x474441, ramp ? 0.011 : 0.028)
        }
        if (!slip && (ramp || jamb) && step > 2.5)
          this.rub(s, t, side * (step - 0.47), 0.23, 0x8c755c, ramp ? 0.034 : h + 0.037, !!ramp)
      }
      const bays = Math.round((hi - lo) / (this.divided ? 25 : 32))
      for (let i = 0; i < bays; i++) {
        let s = lo + ((i + 0.5 + side * (this.divided ? 0 : 0.19)) * (hi - lo)) / bays
        if (drive >= 0) {
          const entrance = lo + (drive + 0.5) * pitch
          if (Math.abs(s - entrance) < pitch / 2 + 0.65)
            s = entrance + (s < entrance ? -pitch : pitch)
        }
        if (slip && side < 0) {
          const mid = this.road.a.z - gateZ
          const clear = craneRoad.mouth + 1.5
          if (Math.abs(s - mid) < clear) s = mid + (s < mid ? -clear : clear)
        }
        const bank = (phase + i * 0.618034) % 1
        if (s > lo + 5.5 && s < hi - 5.5) {
          const lead = side * (lo + (drive + 0.5) * pitch - s)
          const warning = this.loading && drive >= 0 && lead > 0 && lead <= (hi - lo) / bays
          this.post(s, side, false, false, side < 0 ? bank : 1 - bank, warning)
        }
      }
    }
  }

  // Signals precede the paving, lights follow it. Resolve both against the
  // actual slab and brick faces in this block, including skipped slabs and
  // dropped entrances. Only the flush socket survives a torn-out fitting.
  private seatPosts(firstPost: number, firstWalk: number): void {
    const { hardware, paving, paint } = this.works
    const post = hardware.data
    const end = paving.count * paving.stride
    const lastPost = hardware.count * hardware.stride
    for (let i = firstPost * hardware.stride; i < lastPost; i += hardware.stride) {
      if (hardware.words[i + 7] >>> 28 !== Shape.Mesh) continue
      const x = post[i],
        z = post[i + 2]
      let bed = 0
      const d = paving.data
      for (let j = firstWalk * paving.stride; j < end; j += paving.stride) {
        const u = x - d[j],
          v = z - d[j + 2]
        if (
          Math.abs(u * this.dx + v * this.dz) > d[j + 4] / 2 + 0.29 ||
          Math.abs(v * this.dx - u * this.dz) > d[j + 6] / 2 + 0.29
        )
          continue
        const top = d[j + 1] + (paving.words[j + 7] >>> 28 === Shape.Box ? d[j + 5] / 2 : 0)
        bed = Math.max(bed, top)
      }
      post[i + 1] += bed
      // A flange can straddle a joint; carry the grout down through both
      // courses rather than suspending a thin plate over the lower edge.
      paving.rotatedBox(
        x,
        bed / 2,
        z,
        0.615,
        bed + 0.01,
        0.615,
        this.rotation,
        0x635951,
        Material.Marking,
      )
      paint.shape(
        Shape.Mesh,
        x,
        bed + 0.009,
        z,
        0.2,
        0.02,
        0.2,
        0x302d2b,
        Material.Marking,
        this.rotation,
      )
    }
  }

  // One support, one fixture, including every cantilever, luminaire and lens.
  // Keep this mutable range out of the much larger immutable paint batches.
  private post(
    s: number,
    side: number,
    signal: boolean,
    green: boolean,
    bank = 1,
    warning = false,
  ): void {
    const { hardware: out, finish, gardens, plan, emission } = this.works
    const inset = side > 0 && this.slip(s) ? railInset : 0
    const t = side * (this.half - inset + 0.86),
      x = this.x(s, t),
      z = this.z(s, t)
    const arm = signal ? Math.min(6.7, this.half * 0.66) : this.divided ? 3.45 : 2.65
    const mid = t - (side * arm) / 2
    if ((!inset && !plan.clear(x, z, 0.55)) || !this.dry(s, mid, 1.6, arm + 1.35)) return
    const first = out.count
    const height = signal ? 6.52 : this.divided ? 8.22 : 6.84
    const base = this.grade(x, z)
    // Sweep the cantilevers rather than the roots: preserve clear door
    // lines, mast spacing at grade and the entire verge occupancy grid.
    const sweep = signal ? 0 : (this.works.lighting() - 0.5) * 1.14
    const along = side * Math.sin(sweep),
      across = side * Math.cos(sweep)
    const headTurn = signal ? this.rotation : yawQuat(this.angle + sweep)
    const point = (u: number, y: number) =>
      v3(this.x(s + along * u, t - across * u), base + y, this.z(s + along * u, t - across * u))
    const box = (
      u: number,
      y: number,
      length: number,
      h: number,
      width: number,
      color: number,
      mat = Material.Metal,
      glow = 0,
      shift = 0,
    ) => {
      const a = s - side * shift + along * u,
        b = t - across * u
      out.rotatedBox(
        this.x(a, b),
        base + y,
        this.z(a, b),
        length,
        h,
        width,
        u ? headTurn : this.rotation,
        color,
        mat,
        glow,
      )
    }
    const steel = finish.metal
    out.shape(
      Shape.Cylinder,
      x,
      base + height / 2 - 0.04,
      z,
      0.19,
      height + 0.08,
      0.19,
      steel,
      Material.Metal,
    )
    out.shape(
      Shape.Mesh,
      x,
      base + 0.068,
      z,
      0.58,
      0.23,
      0.58,
      0x616a68,
      Material.Metal,
      this.rotation,
    )
    if (signal) {
      box(arm / 2, 6.39, 0.2, 0.21, arm + 0.2, steel)
      out.beamBetween(
        point(0, 5.48),
        point(arm * 0.53, 6.38),
        0.105,
        steel,
        Material.Metal,
        Shape.Box,
      )
      box(arm, 5.86, 0.43, 1.49, 0.66, 0x252d2b)
      box(arm, 6.57, 0.38, 0.09, 0.69, 0x303831, Material.Metal, 0, 0.27)
      const axis = alignY(-side * this.dx, 0, -side * this.dz)
      const head = t - side * arm
      for (let i = 0; i < 3; i++) {
        const on = i === (green ? 2 : 0)
        const color = on ? (green ? 0x58fbb1 : 0xff4834) : 0x382e2c
        out.shape(
          Shape.Cylinder,
          this.x(s - side * 0.23, head),
          base + 6.31 - i * 0.45,
          this.z(s - side * 0.23, head),
          0.34,
          0.13,
          0.34,
          color,
          Material.Paint,
          axis,
          on ? 2.6 : 0,
        )
      }
      // A separate low pedestrian head faces across the road, bolted to the mast.
      box(0.23, 2.42, 0.5, 0.69, 0.38, 0x28312e)
      box(0.43, 2.42, 0.32, 0.32, 0.06, green ? 0xf46435 : 0xb7efdf, Material.Paint, 1.5)
    } else {
      const knee = point(arm * 0.34, height + 0.73),
        tip = point(arm, height + 0.92)
      out.beamBetween(point(0, height - 0.08), knee, 0.145, steel)
      out.beamBetween(knee, tip, 0.125, steel)
      box(arm, height + 0.9, 0.53, 0.22, 1.21, 0x989992)
      const night = plan.options.light === 'night'
      const power = night ? emission * (0.24 + bank * bank * 0.76) : emission
      const lens = night && bank < 0.32 ? 0xffdeaf : finish.lamp
      box(arm, height + 0.75, 0.43, 0.12, 1.06, lens, Material.Paint, power)
      if (warning) {
        // Reflective warning sheet clamped to the approaching face of the
        // lamp. Like a ship's pennant it tears away with its host but is
        // neither another bearing member nor another ray target.
        const turn = yawQuat(this.angle - side * Math.PI / 2)
        const up = quatMul(turn, axisAngle(v3(1, 0, 0), -Math.PI / 2))
        const down = quatMul(turn, axisAngle(v3(1, 0, 0), Math.PI / 2))
        const sheet = (y: number, depth: number, width: number, h: number, tint: number) => {
          const a = s - side * depth
          out.shape(
            Shape.Triangle,
            this.x(a, t),
            base + 2.48 + y,
            this.z(a, t),
            width,
            0.012,
            Math.abs(h),
            tint,
            Material.Paint,
            h > 0 ? up : down,
          )
        }
        for (const d of sides) {
          sheet(d * 0.285, 0.095, 1.14, d * 0.57, 0x312f29)
          sheet(d * 0.25, 0.103, 1, d * 0.5, 0xedaf35)
          sheet(-0.181 + d * 0.034, 0.111, 0.131, d * 0.068, 0x25272b)
        }
        sheet(0.095, 0.111, 0.169, -0.37, 0x25272b)
      }
    }
    const y = (height + (signal ? 0.2 : 1.1)) / 2
    fixture(
      gardens.fixtures,
      out,
      first,
      'steel',
      this.x(s, mid),
      base + y,
      this.z(s, mid),
      Math.hypot(y + 0.1, arm / 2 + 0.65),
    )
  }
}

export function avenues(p: Plan, grid: TerrainGrid, gardens: Gardens): Batch[] {
  const works = new Works(p, grid, gardens)
  const { roads } = works
  for (const road of p.roads) {
    if (road.a.x !== road.b.x || road.a.z !== road.b.z)
      roads.push(new Avenue(works, road, roads.length))
  }
  for (const road of roads) road.draw(roads)
  if (p.options.district === 'sable') serviceAprons(works)
  return [
    works.paint,
    works.paving,
    works.hardware,
    works.iron,
    works.wear,
    works.channels,
    works.warnings,
  ]
}
