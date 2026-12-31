import { damageWeight, rayBox, recordHit, segmentDistanceSq, segmentT } from '../core/damage'
import {
  axisAngle,
  clamp,
  copy,
  cross,
  distanceSq,
  dot,
  hash32,
  length,
  lengthSq,
  lerp3,
  madd,
  normalize,
  normalizeQuat,
  quat,
  quatMul,
  rotationAxes,
  rotate,
  scale,
  set,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { GRAVITY, RayHit, STEP, TERRAIN_ID, wetSample } from '../core/world'
import type {
  BodyView,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  DebrisSpawn,
  HitKind,
  Hydraulics,
  Ray,
  RaySource,
  World,
} from '../core/world'
import { interceptedImpulse } from './blast'
import { PalmHead } from './tree-fall'
import { SKIN, SolidColumns } from './columns'
import type { Counter } from './counter'
import { CraterField } from './crater'
import { DebrisWind } from './debris-wind'
import { FlightContact } from './flight-contact'
import { looseLight } from './glazing'
import type { Pilot } from './pilot'
import { buildSection, buildShard, deposit } from './piles'
import { LiningSkin } from './soffit'
import { Snags, type Pin } from './snags'

const UP = v3(0, 1, 0)
const SLEEP_TICKS = Math.round(0.42 / STEP)
const LOCKED_TICKS = Math.round(0.12 / STEP)
const RHO = 1.025
const DENSITY = { steel: 7.85, concrete: 2.4, glass: 2.5, asphalt: 2.3, wood: 0.68 }

const RAY_CELL = 12
const PAIR_SCALE = 1 / 3
const TABLE = 4096
const PAGE_SIZE = 128
function bucket(x: number, z: number): number {
  // A 97-cell pitch keeps the closest alias over 40 cells away. In
  // particular opposite banks (-x,-z) shouldn't walk each other's lists.
  return (x + 97 * z) & (TABLE - 1)
}

// One casting for a floor and for the ends of ribs. Sweep from the
// formwork return (+Z) to the stripped corner (-Z). Each station gives
// Z, screed X, aggregate X and Y, soffit X. The three fracture lines
// diverge at the steel pockets; the rear plane seats against a shaft.
function splitCasting(): IndexedMesh {
  const course = [
    [0.5, 0.23, 0.38, -0.04, 0.31],
    [0.34, 0.42, 0.5, 0.18, 0.46],
    [0.256, 0.149, 0.237, -0.29, 0.341],
    [0.19, 0.25, 0.42, 0.19, 0.427],
    [0.07, 0.3, 0.36, 0.04, 0.25],
    [-0.07, 0.16, 0.22, -0.1, 0.28],
    [-0.13, 0.035, 0.106, 0.23, 0.074],
    [-0.24, 0.09, 0.154, -0.15, 0.11],
    [-0.36, -0.123, -0.01, 0.09, 0.023],
    [-0.5, -0.21, -0.126, -0.21, -0.09],
  ]
  const mesh = new IndexedMesh(154, 192)
  // UVs describe the section in the parent, not a separate pour per
  // triangle. Preserve the sharp normals of individual aggregate facets.
  function facet(a: V3, b: V3, c: V3, end = 0): void {
    const n = normalize(cross(sub(b, a), sub(c, a)))
    const i = mesh.count
    for (const p of [a, b, c])
      mesh.vertex(p.x, p.y, p.z, n.x, n.y, n.z, 0.5 + (end ? end * p.x : -p.z), p.y + 0.5)
    mesh.triangle(i, i + 1, i + 2)
  }
  // Both contours are star-shaped from the sound -X/+Z corner.
  // Fan from there rather than putting T-junctions in the seat at
  // every tooth. Spend the freed vertices on the undercut at .256.
  const near = mesh.vertex(-0.5, 0.5, 0.5, 0, 1, 0, 0, 0)
  mesh.vertex(-0.5, -0.5, 0.5, 0, -1, 0, 0, 1)
  const far = mesh.vertex(-0.5, 0.5, -0.5, 0, 1, 0, 0, 1)
  mesh.vertex(-0.5, -0.5, -0.5, 0, -1, 0, 0, 0)
  const rows = course.map(([z, x, tooth, h, foot]) => {
    const i = mesh.vertex(x, 0.5, z, 0, 1, 0, x + 0.5, 0.5 - z)
    mesh.vertex(foot, -0.5, z, 0, -1, 0, foot + 0.5, 0.5 + z)
    return { i, top: v3(x, 0.5, z), nose: v3(tooth, h, z), base: v3(foot, -0.5, z) }
  })
  for (let k = 1; k < rows.length; k++) {
    const a = rows[k - 1],
      b = rows[k]
    mesh.triangle(near, a.i, b.i)
    mesh.triangle(near + 1, b.i + 1, a.i + 1)
    facet(a.top, a.nose, b.nose)
    facet(a.top, b.nose, b.top)
    facet(a.nose, a.base, b.base)
    facet(a.nose, b.base, b.nose)
  }
  const last = rows[rows.length - 1].i
  mesh.triangle(near, last, far)
  mesh.triangle(near + 1, far + 1, last + 1)
  for (const end of [1, -1]) {
    const { top, nose, base } = rows[end > 0 ? 0 : rows.length - 1]
    const a = v3(-0.5, end * 0.5, end * 0.5),
      b = v3(-0.5, -end * 0.5, end * 0.5)
    facet(a, b, nose, end)
    facet(nose, end > 0 ? top : base, a, end)
    facet(nose, b, end > 0 ? base : top, end)
  }
  const back = mesh.vertex(-0.5, -0.5, 0.5, -1, 0, 0, 1, 0)
  mesh.vertex(-0.5, 0.5, 0.5, -1, 0, 0, 1, 1)
  mesh.vertex(-0.5, 0.5, -0.5, -1, 0, 0, 0, 1)
  mesh.vertex(-0.5, -0.5, -0.5, -1, 0, 0, 0, 0)
  mesh.quad(back, back + 1, back + 2, back + 3)
  return mesh
}

const casting = splitCasting()
// The curtain wall has repeating modules. Cast a small library of cuts once,
// not one local model for every copy of the same sill and pane in a tower.
// Keep these separate from supplied skins: only the latter inhibit coalescing.
function panelCuts(material: 'concrete' | 'glass', size: V3, variants: number): Batch[] {
  const cuts: Batch[] = []
  for (let seed = 0; seed < variants; seed++) {
    const cut = new Batch(material === 'glass' ? 1 : 8, casting)
    buildShard(cut, material, size, seed)
    cuts.push(cut)
  }
  return cuts
}
const sillsX = panelCuts('concrete', v3(3.6, 0.82, 0.26), 16)
const sillsZ = panelCuts('concrete', v3(0.26, 0.82, 3.6), 16)
const panesX = panelCuts('glass', v3(1.52, 0.92, 0.08), 8)
const panesZ = panelCuts('glass', v3(0.08, 0.92, 1.52), 8)

// The intact heel lands in the -X or +Z end of the channel. Turn the
// glass in its own plane only when the shoe is gone.
const returnLight = quat(0, Math.SQRT1_2, 0, Math.SQRT1_2)
const reverseLight = quat(0, 0, 1, 0)
const reverseReturn = quatMul(returnLight, reverseLight)
const lightTurn = quat()

// The largest kit is a deck with fascia, a chipped edge and a bent bar.
// One shared backing store replaces a Batch, buffer, both views and rotation
// scratch per chunk. A slot stays with the body across wake, refit and reuse.
const KIT_SIZE = 12

// A late slide or a kick should only invalidate the affected parked pages,
// not re-transform the whole district's sleeping debris.
class ParkedPage extends Batch {
  readonly shards = new Batch(0, casting)
  lights?: Batch
  palms?: Batch
  readonly models = new Batch(PAGE_SIZE * KIT_SIZE, casting)
  readonly turns = new Float64Array(PAGE_SIZE * 3)
  slots = 0
  dirty = false
}

export class Chunk implements BodyView {
  constructor(readonly page: ParkedPage) {
    this.slot = page.slots++ * KIT_SIZE
  }
  id = 0
  readonly kind = 'debris'
  material: DebrisSpawn['material'] = 'concrete'
  lading?: DebrisSpawn['lading']
  fracture?: number
  launch?: Readonly<V3>
  readonly cause = { id: 0, instigator: 0 }
  mass = 0
  radius = 0
  readonly position = v3()
  readonly previous = v3()
  readonly velocity = v3()
  readonly spin = v3()
  readonly rotation = quat()
  readonly axes = [v3(), v3(), v3()]
  readonly size = v3()
  readonly half = v3()
  readonly min = v3()
  readonly extent = v3()
  plumb = 0
  gravity = GRAVITY
  readonly lo = v3()
  readonly hi = v3()
  visited = -1
  cellX = 0
  cellZ = 0
  next = -1
  readonly slot: number
  model?: Batch
  first = 0
  records = 0
  skin?: Batch
  scorchedSkin?: Batch
  buoyancy = 0
  immersed = false
  windCheck = 0 // signed expiry tick: positive in the open, negative in the lee
  snag?: Pin
  snagAfter = 0
  carriedUntil = 0
  carrier = 0
  parting = 0
  // Peak wetted draft of this life only. Zero is fresh, one closes the plunge.
  penetration = 0
  readonly kick = v3()
  readonly arm = v3()
  shock = 0
  work = 0
  shearX = 0
  shearZ = 0
  grounded = false
  bedY = 0
  constrained = false
  flank: Chunk | null = null
  readonly flankNormal = v3()
  readonly seat = v3()
  readonly witness = v3()
  readonly overhang = v3()
  brace: Chunk | null = null
  sleeping = false
  quiet = 0
  cooldown = 0
  crushed = false
  cut?: { along: 'x' | 'z'; offset: number; opening: number; parent: number }
  seam?: Chunk['cut']
  support: HitKind | null = null
  bearingId = 0
  below: Chunk | null = null
  floor = 0
  readonly up = v3()

  // Remember the incident travel before the contact impulse arrests it.
  // This is a peak, not a sum over solver visits to the same patch.
  crush(work: number): void {
    if (work <= this.work) return
    this.work = work
    this.shearX = this.velocity.x
    this.shearZ = this.velocity.z
  }

  fit(): void {
    scale(this.size, 0.5, this.half)
    scale(this.half, -1, this.min)
    this.radius = this.lading === 'tank'
      ? Math.sqrt(this.half.x ** 2 + this.half.z ** 2)
      : length(this.half)
    this.model = undefined
    this.seam = undefined
    this.first = 0
    this.skin = undefined
    this.buoyancy = 0
    this.windCheck = 0
    this.orient()
  }

  orient(): void {
    const a = this.axes[0],
      b = this.axes[1],
      c = this.axes[2],
      h = this.half
    rotationAxes(this.rotation, a, b, c)
    if (this.lading === 'tank') {
      // The jacket turns with the load, but neither the silhouette nor the
      // keel rises and falls with the paint. Local Z is the barrel axis.
      const x = Math.sqrt(a.x * a.x + b.x * b.x)
      const y = Math.sqrt(a.y * a.y + b.y * b.y)
      const z = Math.sqrt(a.z * a.z + b.z * b.z)
      this.plumb = Math.min(h.x / y, h.z / Math.abs(c.y))
      set(this.extent, x * h.x + Math.abs(c.x) * h.z,
        y * h.x + Math.abs(c.y) * h.z, z * h.x + Math.abs(c.z) * h.z)
      return
    }
    // The vertical ray and its exit face change only with the orientation.
    const x = h.x / Math.abs(a.y),
      y = h.y / Math.abs(b.y),
      z = h.z / Math.abs(c.y)
    this.plumb = Math.min(x, y, z)
    set(
      this.extent,
      Math.abs(a.x) * h.x + Math.abs(b.x) * h.y + Math.abs(c.x) * h.z,
      Math.abs(a.y) * h.x + Math.abs(b.y) * h.y + Math.abs(c.y) * h.z,
      Math.abs(a.z) * h.x + Math.abs(b.z) * h.y + Math.abs(c.z) * h.z,
    )
  }

  reach(n: V3): number {
    if (this.lading === 'tank') {
      const x = dot(this.axes[0], n), y = dot(this.axes[1], n)
      return Math.sqrt(x * x + y * y) * this.half.x + Math.abs(dot(this.axes[2], n)) * this.half.z
    }
    return (
      Math.abs(dot(this.axes[0], n)) * this.half.x +
      Math.abs(dot(this.axes[1], n)) * this.half.y +
      Math.abs(dot(this.axes[2], n)) * this.half.z
    )
  }

  // Distance from the centre along a ray, not the furthest projected corner.
  // Using the latter as a ray origin lets a grazing plate hit empty air.
  through(n: V3): number {
    if (this.lading === 'tank') {
      const x = dot(this.axes[0], n), y = dot(this.axes[1], n)
      return Math.min(this.half.x / Math.sqrt(x * x + y * y), this.half.z / Math.abs(dot(this.axes[2], n)))
    }
    return Math.min(
      this.half.x / Math.abs(dot(this.axes[0], n)),
      this.half.y / Math.abs(dot(this.axes[1], n)),
      this.half.z / Math.abs(dot(this.axes[2], n)),
    )
  }

  // Keep bulk collapse on the cheap plate path. A timber shaft needs the
  // same off-centre reaction at its foot as a steel post, even at low mass.
  get heavy(): boolean {
    return !!this.lading || (!!this.skin && (
      (this.material === 'steel' && this.mass >= 2) ||
      (this.material === 'wood' && (this.size.y > 3 * Math.max(this.size.x, this.size.z) ||
        this.skin instanceof LiningSkin))
    ))
  }

  // Offset of the pressure resultant opposing roll, in metres. Off the
  // generator a single end bears and the load pivots instead.
  rollArm(n: V3): number {
    return this.lading === 'tank' && Math.abs(dot(this.axes[2], n)) * this.half.z < SKIN
      ? 0.055 * this.half.x : 0
  }

  // Offset to the nearest point of this solid, in world axes. The caller
  // supplies the query relative to the centre at the time of contact.
  nearest(offset: V3, out: V3, origin?: V3): V3 {
    const { axes, half } = this
    let x = dot(offset, axes[0]), y = dot(offset, axes[1])
    const z = clamp(dot(offset, axes[2]), -half.z, half.z)
    if (this.lading === 'tank') {
      const d = x * x + y * y
      if (d > half.x * half.x) {
        const k = half.x / Math.sqrt(d)
        x *= k
        y *= k
      }
    } else {
      x = clamp(x, -half.x, half.x)
      y = clamp(y, -half.y, half.y)
    }
    if (origin) madd(origin, axes[0], x, out)
    else scale(axes[0], x, out)
    madd(out, axes[1], y, out)
    return madd(out, axes[2], z, out)
  }

  // Inverse specific inertia. Input is the moment of a change in velocity, rather
  // than the moment of an impulse. A full load is a solid cylinder.
  angular(moment: V3, out: V3): V3 {
    const { axes, half: h } = this
    const xx = h.x * h.x, yy = h.y * h.y, zz = h.z * h.z
    const round = this.lading === 'tank'
    const x = 3 * dot(moment, axes[0]) / ((round ? 0.75 * xx : yy) + zz)
    const y = 3 * dot(moment, axes[1]) / ((round ? 0.75 * xx : xx) + zz)
    const z = round ? 2 * dot(moment, axes[2]) / xx : 3 * dot(moment, axes[2]) / (xx + yy)
    scale(axes[0], x, out)
    madd(out, axes[1], y, out)
    return madd(out, axes[2], z, out)
  }

  bearingFace(n: V3): number {
    const x = Math.abs(dot(this.axes[0], n)) / this.half.x
    const y = Math.abs(dot(this.axes[1], n)) / this.half.y
    const z = Math.abs(dot(this.axes[2], n)) / this.half.z
    return x >= y && x >= z ? 0 : y >= z ? 1 : 2
  }

  bounds(): void {
    const a = this.previous,
      b = this.position,
      r = this.extent
    set(this.lo, Math.min(a.x, b.x) - r.x, Math.min(a.y, b.y) - r.y, Math.min(a.z, b.z) - r.z)
    set(this.hi, Math.max(a.x, b.x) + r.x, Math.max(a.y, b.y) + r.y, Math.max(a.z, b.z) + r.z)
  }
}

// Certify a constant height over the whole footprint, including both normal
// probes. Read live posts: a deposit can precede its terrain revision. Most
// cuts fail before the scan, since a uniform Float32 bed would have returned
// an exactly representable post at the centre.
function levelBed(a: Chunk, field: CraterField, height: number): boolean {
  const g = field.grid,
    p = a.position,
    e = a.extent
  // Cover roundoff between the three successive corner additions and the
  // summed extent. Do not certify the chart edge or an off-grid plane.
  const rx = Math.max(0.3, e.x) + 8 * Number.EPSILON * (1 + Math.abs(p.x) + e.x)
  const rz = Math.max(0.3, e.z) + 8 * Number.EPSILON * (1 + Math.abs(p.z) + e.z)
  const u = (p.x - rx - g.x) / g.step,
    v = (p.z - rz - g.z) / g.step
  const right = (p.x + rx - g.x) / g.step,
    back = (p.z + rz - g.z) / g.step
  if (!(u > 0 && v > 0 && right < g.cols - 1 && back < g.rows - 1)) return false
  const x = u | 0,
    z = v | 0,
    width = (right | 0) + 2 - x,
    rows = (back | 0) + 2 - z
  // A long spar can span hundreds of posts. Eight point samples cost less.
  if (width * rows > 36) return false
  const h = g.heights
  for (let j = 0, i = z * g.cols + x; j < rows; j++, i += g.cols) {
    for (let k = i; k < i + width; k++) if (h[k] !== height) return false
  }
  return true
}

// Project each exposed face onto the plane normal to the incident flow.
function projectedArea(a: Chunk, n: V3): number {
  const s = a.size
  if (a.lading === 'tank') {
    const x = dot(a.axes[0], n), y = dot(a.axes[1], n)
    return Math.sqrt(x * x + y * y) * s.x * s.z + Math.abs(dot(a.axes[2], n)) * Math.PI * a.half.x ** 2
  }
  return (
    Math.abs(dot(a.axes[0], n)) * s.y * s.z +
    Math.abs(dot(a.axes[1], n)) * s.x * s.z +
    Math.abs(dot(a.axes[2], n)) * s.x * s.y
  )
}

function displacementRatio(a: Chunk): number {
  if (a.buoyancy) return a.buoyancy
  // Open sections displace their solid material, not the air in a bay.
  const s = a.size
  return RHO * Math.min(1 / DENSITY[a.material], (s.x * s.y * s.z) / a.mass)
}

const radialPlanes = Array.from({ length: 12 }, (_, i) => {
  const angle = i * Math.PI / 12
  return v3(Math.cos(angle), Math.sin(angle), 0)
})

// Intersect the time intervals of overlap on all 15 OBB separating axes.
// Both centres move; freezing only the orientations for this short sweep keeps
// even very thin plates from swapping sides between consecutive poses.
class Sweep {
  readonly normal = v3()
  depth = 0
  entry = 0
  crossed = false
  private margin = 0
  private exit = 0
  private normalSq = 1
  // A crossed boundary or an open exit takes the minimum-depth contest
  // out of play. Zero cannot lose the strict squared-depth comparison.
  private bestSq = Infinity
  private direction = UP
  private side = 0
  private sx = 0
  private sy = 0
  private sz = 0
  private ex = 0
  private ey = 0
  private ez = 0
  private travel = 0
  private readonly radial = v3()
  private readonly tangent = v3()
  private readonly plane = v3()
  private readonly closest = v3()
  // A separating axis wider than the resting skin also rules out a second
  // bearing. Don't repeat the whole SAT with inflated spans for that pair.
  separated = false

  private face(n: V3, span: number): boolean {
    const end = this.ex * n.x + this.ey * n.y + this.ez * n.z
    const depth = (this.margin ? span + this.margin : span) - Math.abs(end)
    // As on the edge axes, reject distant gaps and keep overlapping
    // endpoints out of the interval solver. A start exactly on the face
    // still needs its t=0 crossing; an end exactly on it is inside.
    if (depth <= this.travel) {
      if (depth < -this.travel) {
        this.separated = depth < -SKIN
        return false
      }
      if (!this.margin) {
        const start = this.sx * n.x + this.sy * n.y + this.sz * n.z
        if (
          (depth < 0 || Math.abs(start) >= span) &&
          !this.boundary(start, end, span, 1, n.x, n.y, n.z)
        )
          return false
      }
    }
    // All six faces have unit weight and precede every edge. Retain the
    // winning column by reference until the entire pair has passed.
    const sq = depth * depth
    if (sq < this.bestSq) {
      this.bestSq = sq
      this.depth = depth
      this.direction = n
      this.side = end
    }
    return true
  }

  // Only clip a boundary reached by one endpoint. The length of the
  // normal cancels from the time calculation, even for skew edges.
  private boundary(
    x: number,
    y: number,
    radius: number,
    normSq: number,
    nx: number,
    ny: number,
    nz: number,
  ): boolean {
    if ((x > radius && y > radius) || (x < -radius && y < -radius)) {
      this.separated = Math.abs(y) > radius + SKIN
      return false
    }
    const moving = (x - y) * (x - y) > 1e-18 * normSq
    if (moving && Math.abs(x) >= radius) {
      const sign = x < 0 ? -1 : 1
      const t = (x - sign * radius) / (x - y)
      if (t > this.exit) return false
      if (t > this.entry || (t === 0 && !this.crossed)) {
        this.crossed = true
        this.entry = t
        this.depth = radius - sign * y
        this.normalSq = normSq
        this.bestSq = 0
        this.direction = set(this.normal, nx, ny, nz)
        this.side = sign
      }
    }
    if (Math.abs(y) > radius) {
      if (moving) {
        this.exit = Math.min(this.exit, (x - (y < 0 ? -radius : radius)) / (x - y))
        if (this.exit < this.entry) return false
      }
      if (!this.crossed) {
        this.depth = -1
        this.bestSq = 0
      }
    }
    return true
  }

  private axis(a: Chunk, b: Chunk, n: V3): boolean {
    if (!this.face(n, a.reach(n) + b.reach(n))) return false
    if (this.direction === n) this.direction = copy(n, this.closest)
    return true
  }

  // Same sweep interval as a plate, with the exact circular support on
  // each plane. Resolve the other body's faces and edges first (especially
  // thin moving decks). Bound the remaining corner error by a skin at
  // 1.4 m radius: r * (sec(π/24) - 1). Never follow the jacket's roll.
  private barrel(a: Chunk, b: Chunk): boolean {
    const c = a.axes[2]
    if (!this.axis(a, b, c)) return false
    for (let i = b.lading === 'tank' ? 2 : 0; i < 3; i++) {
      const e = b.axes[i]
      if (!this.axis(a, b, e)) return false
      const n = cross(c, e, this.plane)
      if (lengthSq(n) > 1e-9 && !this.axis(a, b, normalize(n, n))) return false
    }
    const { radial, tangent, plane } = this
    if (Math.abs(c.y) < 0.9) set(radial, c.z, 0, -c.x)
    else set(radial, 0, -c.z, c.y)
    normalize(radial, radial)
    cross(c, radial, tangent)
    for (let i = 0; i < radialPlanes.length; i++) {
      const v = radialPlanes[i]
      scale(radial, v.x, plane)
      madd(plane, tangent, v.y, plane)
      if (!this.axis(a, b, plane)) return false
    }
    if (this.depth < 0) return false
    scale(this.direction, this.side < 0 ? -1 : 1, this.normal)
    return true
  }

  collide(a: Chunk, b: Chunk, margin = 0): boolean {
    this.margin = margin
    this.entry = 0
    this.crossed = false
    this.exit = 1
    this.depth = Infinity
    this.bestSq = Infinity
    this.ex = a.position.x - b.position.x
    this.ey = a.position.y - b.position.y
    this.ez = a.position.z - b.position.z
    // Skin queries validate a bearing at the *resolved* pose, never a
    // transient encounter between it and the previous pose.
    this.separated = false
    this.travel = 0
    if (!margin) {
      this.sx = a.previous.x - b.previous.x
      this.sy = a.previous.y - b.previous.y
      this.sz = a.previous.z - b.previous.z
      const dx = this.ex - this.sx,
        dy = this.ey - this.sy,
        dz = this.ez - this.sz
      // Round outward for nearly coincident faces and unit-axis roundoff.
      this.travel = Math.sqrt(dx * dx + dy * dy + dz * dz) * (1 + 1e-12) + 1e-12
    }

    if (a.lading === 'tank') return this.barrel(a, b)
    if (b.lading === 'tank') return this.barrel(b, a)

    // Absolute direction cosines. An edge cross product has zero projection
    // onto both generating edges; the two remaining components in each frame
    // are the opposite edge's cosines, swapped. Reuse all nine face terms.
    const ax = a.axes[0],
      ay = a.axes[1],
      az = a.axes[2],
      h = a.half
    const bx = b.axes[0],
      by = b.axes[1],
      bz = b.axes[2],
      k = b.half
    // Test the thin axis of a floor plate before either long edge. A
    // sloped plate can bound an entire storey it doesn't actually touch.
    const yx = Math.abs(dot(ay, bx)),
      yy = Math.abs(dot(ay, by)),
      yz = Math.abs(dot(ay, bz))
    if (!this.face(ay, h.y + k.x * yx + k.y * yy + k.z * yz)) return false
    const xy = Math.abs(dot(ax, by)),
      zy = Math.abs(dot(az, by))
    if (!this.face(by, k.y + h.x * xy + h.y * yy + h.z * zy)) return false
    const xx = Math.abs(dot(ax, bx)),
      xz = Math.abs(dot(ax, bz))
    if (!this.face(ax, h.x + k.x * xx + k.y * xy + k.z * xz)) return false
    const zx = Math.abs(dot(az, bx))
    if (!this.face(bx, k.x + h.x * xx + h.y * yx + h.z * zx)) return false
    const zz = Math.abs(dot(az, bz))
    if (!this.face(az, h.z + k.x * zx + k.y * zy + k.z * zz)) return false
    if (!this.face(bz, k.z + h.x * xz + h.y * yz + h.z * zz)) return false

    // A cross of unit axes has length at most one, up to roundoff. If the
    // raw depth already exceeds the best face and the entire travel, neither
    // normalising nor adding skin can make that edge win or clip the sweep.
    this.normalSq = 1
    const travel = this.travel
    const limit = this.bestSq === 0 ? travel : Math.max(travel, this.depth * (1 + 1e-12) + 1e-12)
    const ex = this.ex, ey = this.ey, ez = this.ez
    for (let i = 0; i < 3; i++) {
      const u = a.axes[i]
      let rx: number, ry: number, rz: number
      if (i === 0) {
        rx = h.y * zx + h.z * yx + k.y * xz + k.z * xy
        ry = h.y * zy + h.z * yy + k.x * xz + k.z * xx
        rz = h.y * zz + h.z * yz + k.x * xy + k.y * xx
      } else if (i === 1) {
        rx = h.x * zx + h.z * xx + k.y * yz + k.z * yy
        ry = h.x * zy + h.z * xy + k.x * yz + k.z * yx
        rz = h.x * zz + h.z * xz + k.x * yy + k.y * yx
      } else {
        rx = h.x * yx + h.y * xx + k.y * zz + k.z * zy
        ry = h.x * yy + h.y * xy + k.x * zz + k.z * zx
        rz = h.x * yz + h.y * xz + k.x * zy + k.y * zx
      }
      const ux = u.x, uy = u.y, uz = u.z
      for (let j = 0; j < 3; j++) {
        const v = b.axes[j]
        const nx = uy * v.z - uz * v.y
        const ny = uz * v.x - ux * v.z
        const nz = ux * v.y - uy * v.x
        const span = j === 0 ? rx : j === 1 ? ry : rz
        const end = ex * nx + ey * ny + ez * nz
        const rawDepth = span - Math.abs(end)
        if (rawDepth > limit) continue
        const normSq = nx * nx + ny * ny + nz * nz
        if (normSq <= 1e-9) continue
        const depth = margin ? span + margin * Math.sqrt(normSq) - Math.abs(end) : rawDepth
        if (depth <= travel) {
          if (depth < -travel) {
            this.separated = depth < -SKIN
            return false
          }
          if (!margin) {
            const start = this.sx * nx + this.sy * ny + this.sz * nz
            if (
              (depth < 0 || Math.abs(start) >= span) &&
              !this.boundary(start, end, span, normSq, nx, ny, nz)
            )
              return false
          }
        }
        const sq = depth * depth
        if (sq * this.normalSq < this.bestSq * normSq) {
          this.bestSq = sq
          this.depth = depth
          this.normalSq = normSq
          this.direction = set(this.normal, nx, ny, nz)
          this.side = end
        }
      }
    }
    if (this.depth < 0) return false
    // Sign and normalise only the winning direction. A crossing takes
    // its side from the start pose, not from the possibly reversed end.
    let inv = 1
    if (this.normalSq !== 1) {
      inv = 1 / Math.sqrt(this.normalSq)
      this.depth *= inv
    }
    scale(this.direction, this.side < 0 ? -inv : inv, this.normal)
    return true
  }
}

class Impact {
  readonly point = v3()
  readonly direction = v3()
  readonly cause = { id: 0, instigator: 0 }
  source = 0
  target = 0
  energy = 0
  impulse = 0
  radius = 0
  material: DebrisSpawn['material'] = 'concrete'
}

export class Rubble implements RaySource, DamageReceiver {
  counter?: Counter
  private readonly pieces: Chunk[] = []
  private order: Chunk[] = []
  private staging: Chunk[] = []
  private readonly heightBins = new Int32Array(2048)
  private readonly free: Chunk[] = []
  private readonly struck: Chunk[] = []
  // Per bucket: all footprints, those starting here in X, in Z, or in both.
  private readonly heads = new Int32Array(4 * TABLE)
  private readonly rayHeads = new Int32Array(TABLE)
  private readonly cellPopulation = new Uint32Array(TABLE)
  private rayExtent = -1
  private selection = new Uint32Array(64)
  private selected = new Uint32Array(1024)
  private visiting = false
  private bounds = new Float64Array(6 * 256)
  private heights = new Float64Array(256)
  private readonly occupied = new Uint8Array(TABLE)
  private bedRevision = -1
  // Each cell entry shares one body index and one ceiling across four links.
  private links = new Int32Array(5 * 1024)
  private ceiling = new Float64Array(1024)
  private readonly parked = [new ParkedPage()]
  private readonly moving = new Batch(PAGE_SIZE * 8, casting)
  private lights?: Batch
  private palms?: Batch
  private allocated = PAGE_SIZE
  private frame: DrawFrame | undefined
  private registered = 0
  private dirty = false
  private active = 0
  private unburned = 0
  private touching = 0
  private readonly sweep = new Sweep()
  private readonly solids = new SolidColumns()
  private readonly wind = new DebrisWind()
  private readonly snags = new Snags()
  private readonly flight = new FlightContact()
  private readonly landing = { impulse: 0, work: 0 }
  private readonly torque = v3()
  private readonly twist = v3()
  private readonly shear = v3()
  private readonly bearingNormal = v3()
  private readonly toe = { bearingId: 0 }
  private indexed = false
  private readonly levels = new Float64Array(8)
  private readonly footprint = new Float64Array(3)
  private readonly sleepers: Chunk[] = []
  private readonly normal = v3()
  private readonly point = v3()
  private readonly impulse = v3()
  private readonly scratch = v3()
  private readonly turn = quat()
  private readonly spall = {
    material: 'concrete' as const,
    mass: 0,
    size: this.scratch,
    position: this.point,
    velocity: this.impulse,
    rotation: this.turn,
    spin: this.normal,
    cause: { id: 0, instigator: 0 },
  }
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: 0, ignoreDebris: true }
  private readonly local = { origin: v3(), direction: v3(), range: 0 }
  private readonly hit = new RayHit()
  private readonly impacts: Impact[] = []
  private nImpacts = 0
  private rubbleAfter = 0
  private metalAfter = 0
  private metalWork = 0
  private readonly metalAt = v3()
  private readonly wet = wetSample()
  private wetArea = 0
  private flowFraction = 0
  private flowLoad = 0
  private readonly splashAt = v3()
  private displacement = 0
  private riseSpeed = 0
  private plungeAfter = 0
  private returnAt = Infinity

  constructor(private readonly world: World) {
    // Reserve one page of reusable bodies and its moving stream (about eight
    // records per dressed slab). No IDs, live bodies or render registrations
    // until a real fracture. Further pages grow only as bodies are needed.
    this.ceiling[0] = -Infinity
    for (let i = 0; i < PAGE_SIZE; i++) this.free.push(new Chunk(this.parked[0]))
  }

  armour(pilot: Pilot): void {
    this.snags.armour(pilot.body.id, pilot.rig.pose, pilot.rig)
    this.flight.add(pilot)
  }

  get count(): number {
    return this.pieces.length
  }
  get awake(): number {
    return this.active
  }
  get contacts(): number {
    return this.touching
  }

  spawn(fragment: DebrisSpawn): number {
    // Under a burst, coarsen only co-moving ejecta from the same fracture.
    // Keep their centre of mass, volume, momentum and original damage chain.
    if (this.active >= 256 && fragment.mass < 2 && !fragment.skin && !fragment.displacement) {
      for (let i = this.count - 1; i >= Math.max(0, this.count - 96); i--) {
        const a = this.pieces[i]
        if (
          a.sleeping ||
          a.snag ||
          a.carriedUntil > this.world.tick ||
          a.crushed ||
          a.skin ||
          a.buoyancy ||
          a.mass + fragment.mass > 3 ||
          a.material !== fragment.material ||
          a.cause.id !== fragment.cause.id ||
          a.cause.instigator !== fragment.cause.instigator ||
          distanceSq(a.position, fragment.position) > 4 ||
          distanceSq(a.velocity, fragment.velocity) > 25
        )
          continue
        const t = fragment.mass / (a.mass + fragment.mass)
        const s = fragment.size,
          d = a.size
        const scaleFactor = Math.cbrt(1 + (s.x * s.y * s.z) / (d.x * d.y * d.z))
        scale(d, scaleFactor, d)
        lerp3(a.position, fragment.position, t, a.position)
        copy(a.position, a.previous)
        lerp3(a.velocity, fragment.velocity, t, a.velocity)
        lerp3(a.spin, fragment.spin, t, a.spin)
        a.mass += fragment.mass
        a.quiet = 0
        a.fit()
        if (this.rayExtent >= 0) {
          if (
            a.cellX !== Math.floor(a.position.x / RAY_CELL) ||
            a.cellZ !== Math.floor(a.position.z / RAY_CELL)
          )
            this.rayExtent = -1
          else this.rayExtent = Math.max(this.rayExtent, a.radius)
        }
        return a.id
      }
    }
    return this.create(fragment).id
  }

  private create(fragment: DebrisSpawn): Chunk {
    let a = this.free.pop()
    if (!a) {
      const page = (this.parked[Math.floor(this.allocated++ / PAGE_SIZE)] ??= new ParkedPage())
      a = new Chunk(page)
    }
    a.penetration = a.snagAfter = a.carriedUntil = a.carrier = a.parting = 0
    a.launch = undefined
    a.id = this.world.allocateId()
    a.material = fragment.material
    a.lading = fragment.lading
    a.fracture = fragment.fracture
    a.mass = fragment.mass
    a.cause.id = fragment.cause.id
    a.cause.instigator = fragment.cause.instigator
    copy(fragment.size, a.size)
    copy(fragment.position, a.position)
    copy(fragment.position, a.previous)
    copy(fragment.velocity, a.velocity)
    copy(fragment.spin, a.spin)
    normalizeQuat(fragment.rotation, a.rotation)
    a.fit()
    a.skin = fragment.skin
    a.scorchedSkin = fragment.scorchedSkin
    if (a.scorchedSkin) this.unburned++
    a.immersed = false
    if (fragment.displacement) a.buoyancy = (RHO * fragment.displacement) / a.mass
    a.sleeping = a.crushed = a.grounded = false
    a.quiet = a.cooldown = a.shock = a.work = a.shearX = a.shearZ = 0
    a.support = a.below = a.brace = a.flank = null
    if (this.rayExtent >= 0) this.link(a, this.pieces.length)
    this.pieces.push(a)
    this.order.push(a)
    this.active++
    return a
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: Chunk) => void): void {
    const outer = this.visiting
    // Exposure and immersion survey the whole live set once. No distance,
    // acceleration structure or partial selection is needed for that visit.
    if (radius === Infinity) {
      this.visiting = true
      for (let i = 0, n = this.count; i < n; i++) visit(this.pieces[i])
      this.visiting = outer
      return
    }
    const n = this.candidates(center, center, radius)
    this.visiting = true
    const count = n < 0 ? this.count : n
    for (let i = 0; i < count; i++) {
      const a = this.pieces[n < 0 ? i : this.selected[i]]
      if (distanceSq(center, a.position) <= (radius + a.radius) ** 2) visit(a)
    }
    this.visiting = outer
  }

  private link(a: Chunk, index: number): void {
    a.cellX = Math.floor(a.position.x / RAY_CELL)
    a.cellZ = Math.floor(a.position.z / RAY_CELL)
    const k = bucket(a.cellX, a.cellZ)
    a.next = this.rayHeads[k]
    this.rayHeads[k] = index
    this.cellPopulation[k]++
    this.rayExtent = Math.max(this.rayExtent, a.radius)
  }

  // Build from final poses, not swept bounds. Incremental append means one
  // site can shed hundreds of panels between successive damage waves.
  private indexRays(): void {
    this.rayHeads.fill(-1)
    this.cellPopulation.fill(0)
    this.rayExtent = 0
    for (let i = 0; i < this.pieces.length; i++) this.link(this.pieces[i], i)
  }

  // Share the projectile index with local blast, gait and traffic queries.
  // A bit per piece restores birth order, including when cells hash together.
  // That order decides how momentum is shared and which contact fires first.
  private candidates(a: Readonly<V3>, b: Readonly<V3>, reach: number): number {
    if (this.visiting || this.count < 192) return -1
    if (this.rayExtent < 0) this.indexRays()
    const r = reach + this.rayExtent
    const x0 = Math.floor((Math.min(a.x, b.x) - r) / RAY_CELL)
    const x1 = Math.floor((Math.max(a.x, b.x) + r) / RAY_CELL)
    const z0 = Math.floor((Math.min(a.z, b.z) - r) / RAY_CELL)
    const z1 = Math.floor((Math.max(a.z, b.z) + r) / RAY_CELL)
    // Walking a whole collapse via hash chains is slower than reading its
    // contiguous list once. Negative count selects the latter.
    if ((x1 - x0 + 1) * (z1 - z0 + 1) * 12 >= this.count) return -1
    let total = 0
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) total += this.cellPopulation[bucket(x, z)]
    if (!total) return 0
    if (total * (a === b ? 2 : 4) >= this.count) return -1
    const words = (this.count + 31) >>> 5
    if (this.selection.length < words) this.selection = new Uint32Array(2 * words)
    if (this.selected.length < total) this.selected = new Uint32Array(2 * total)
    const mask = this.selection
    let first = words,
      last = -1
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        for (let i = this.rayHeads[bucket(x, z)]; i >= 0; i = this.pieces[i].next) {
          const p = this.pieces[i]
          if (p.cellX !== x || p.cellZ !== z) continue
          // In a falling tower the ground can have a hundred storeys of
          // fragments above it. Reject only spheres outside this Y slab.
          if (a === b && Math.abs(p.position.y - a.y) > reach + p.radius) continue
          const j = i >>> 5
          mask[j] |= 1 << (i & 31)
          first = Math.min(first, j)
          last = Math.max(last, j)
        }
      }
    }
    let n = 0
    for (let i = first; i <= last; i++) {
      let bits = mask[i]
      if (!bits) continue
      mask[i] = 0
      while (bits) {
        this.selected[n++] = (i << 5) + 31 - Math.clz32(bits & -bits)
        bits &= bits - 1
      }
    }
    return n
  }

  trace(ray: Ray, nearest: RayHit): void {
    if (ray.ignoreDebris) return
    const range = Math.min(ray.range, nearest.distance)
    if (this.count >= 96 && Number.isFinite(range)) {
      if (this.rayExtent < 0) this.indexRays()
      const p = ray.origin,
        r = this.rayExtent
      const dx = range * ray.direction.x,
        dz = range * ray.direction.z
      const x0 = Math.floor((p.x + Math.min(dx, 0) - r) / RAY_CELL)
      const x1 = Math.floor((p.x + Math.max(dx, 0) + r) / RAY_CELL)
      const z0 = Math.floor((p.z + Math.min(dz, 0) - r) / RAY_CELL)
      const z1 = Math.floor((p.z + Math.max(dz, 0) + r) / RAY_CELL)
      if ((x1 - x0 + 1) * (z1 - z0 + 1) < this.count) {
        for (let z = z0; z <= z1; z++) {
          for (let x = x0; x <= x1; x++) {
            for (let i = this.rayHeads[bucket(x, z)]; i !== -1; i = this.pieces[i].next) {
              const a = this.pieces[i]
              if (a.cellX === x && a.cellZ === z) this.tracePiece(a, ray, nearest)
            }
          }
        }
        return
      }
    }
    for (let i = 0; i < this.pieces.length; i++) this.tracePiece(this.pieces[i], ray, nearest)
  }

  private tracePiece(a: Chunk, ray: Ray, nearest: RayHit): void {
    // Most candidates miss even the sphere. Keep the closed-segment projection
    // scalar so misses don't write either scratch vector.
    const p = ray.origin,
      u = ray.direction
    const x = p.x - a.position.x,
      y = p.y - a.position.y,
      z = p.z - a.position.z
    const range = Math.min(nearest.distance, ray.range)
    const t = clamp(-(x * u.x + y * u.y + z * u.z), 0, range)
    const dx = x + u.x * t,
      dy = y + u.y * t,
      dz = z + u.z * t
    if (dx * dx + dy * dy + dz * dz > a.radius * a.radius || a.id === ray.ignore) return
    const r = this.local
    const q = this.turn
    const offset = set(this.scratch, x, y, z)
    q.x = -a.rotation.x
    q.y = -a.rotation.y
    q.z = -a.rotation.z
    q.w = a.rotation.w
    rotate(q, offset, r.origin)
    rotate(q, u, r.direction)
    r.range = range
    let d = rayBox(r, a.min, a.half, this.normal)
    if (a.lading === 'tank' && d !== Infinity) {
      const { origin: p, direction: u } = r
      const radius = a.half.x
      if ((p.x + d * u.x) ** 2 + (p.y + d * u.y) ** 2 > radius * radius) {
        const k = u.x * u.x + u.y * u.y, b = p.x * u.x + p.y * u.y
        const disc = b * b - k * (p.x * p.x + p.y * p.y - radius * radius)
        if (!k || disc < 0) return
        const t = (-b - Math.sqrt(disc)) / k
        if (t < d || t > r.range || Math.abs(p.z + t * u.z) > a.half.z) return
        set(this.normal, (p.x + t * u.x) / radius, (p.y + t * u.y) / radius, 0)
        d = t
      }
    }
    if (d !== Infinity)
      recordHit(ray, nearest, d, a.id, 'debris', 0, rotate(a.rotation, this.normal, this.normal), a)
  }

  private wake(a: Chunk): void {
    if (a.sleeping) {
      a.sleeping = false
      this.active++
      this.dirty = a.page.dirty = true
    }
    a.quiet = 0
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    // These events already exchanged momentum in the solver. Do not apply
    // it a second time to the entire pile on the next dispatch.
    if (
      (!event.impulse && ((!this.unburned && event.kind === 'thermal') || !event.amount)) ||
      event.bearingWork !== undefined
    )
      return
    const end = event.to ?? event.from
    const reach = Math.max(event.radius, event.endRadius)
    const hot =
      this.unburned && (event.kind === 'thermal' || event.kind === 'blast' || event.kind === 'beam')
    // One compound crash can overlap dozens of fragments. Share the delivered
    // impulse instead of launching each one with the full momentum of the bay.
    const secondary = event.parentId !== 0 && event.kind === 'kinetic'
    const blast = event.kind === 'blast' && !event.to
    const budget = Math.abs(event.impulse) || event.amount * 0.24
    let demand = 0
    this.struck.length = 0
    const n = this.candidates(event.from, end, reach)
    const count = n < 0 ? this.count : n
    for (let i = 0; i < count; i++) {
      const a = this.pieces[n < 0 ? i : this.selected[i]]
      // A fuel cell blackens its own panel but cannot push itself. Pure
      // heat otherwise needn't visit the unskinned rubble at all.
      if (event.kind === 'thermal' && !event.impulse && !a.scorchedSkin) continue
      if (
        (a.id === event.source && !(hot && a.scorchedSkin)) ||
        a.cause.id === event.id ||
        (event.to
          ? segmentDistanceSq(event.from, end, a.position)
          : distanceSq(event.from, a.position)) >
          (reach + a.radius) ** 2
      )
        continue
      // The enclosing sphere of a flat deck can reach the next storey.
      // Project onto the actual box before applying either damage or torque.
      const contact = copy(a.position, this.point)
      for (let k = 0; k < (event.to ? 2 : 1); k++) {
        const t = event.to ? segmentT(event.from, end, contact) : 0
        const offset = lerp3(event.from, end, t, this.scratch)
        sub(offset, a.position, offset)
        a.nearest(offset, contact, a.position)
      }
      const force = this.impulse
      const weight = damageWeight(event, contact, 0, force)
      if (!weight) continue
      if (hot && a.scorchedSkin && event.amount * weight > 0.1) {
        a.skin = a.scorchedSkin
        a.scorchedSkin = undefined
        this.unburned--
        if (a.sleeping) this.dirty = a.page.dirty = true
      }
      if (a.id === event.source || (!event.impulse && event.kind === 'thermal')) continue
      if (!event.direction && event.impulse && !lengthSq(force)) {
        // For an axis passing through the box, the surface projection lies
        // on the axis itself. Use the centre's side for radial push or pull.
        const t = segmentT(event.from, end, a.position)
        sub(a.position, lerp3(event.from, end, t, this.scratch), force)
        if (lengthSq(force)) scale(normalize(force, force), event.impulse * weight, force)
      }
      if (!lengthSq(force) && event.amount > 0 && event.kind !== 'thermal') {
        if (event.direction) copy(event.direction, force)
        else sub(a.position, event.from, force)
        if (lengthSq(force) < 1e-8) copy(UP, force)
        normalize(force, force)
        scale(force, event.amount * weight * 0.24, force)
      }
      const j = length(force)
      if (j < a.mass * 0.035) continue
      const limit = secondary ? Math.min(9 * weight, 12 - a.shock) : 26 * weight
      const h = a.half
      const load = blast ? Math.min(j, interceptedImpulse(force, a.axes, h.x, h.y, h.z)) : j
      const speed = Math.min(limit, load / a.mass)
      if (speed < 0.035) continue
      scale(force, speed / j, a.kick)
      sub(contact, a.position, a.arm)
      demand += speed * a.mass
      this.struck.push(a)
    }
    // Fragmenting one panel into many pieces must not multiply the available
    // kick. Share only after screening and projection, before adding torque.
    const share = (secondary || blast) && demand > budget ? budget / demand : 1
    for (let i = 0; i < this.struck.length; i++) {
      const a = this.struck[i]
      const force = scale(a.kick, share, a.kick)
      const speed = length(force)
      if (speed < 0.035) continue
      if (secondary) a.shock += speed
      this.wake(a)
      madd(a.velocity, force, 1, a.velocity)
      // A suction pulse can change the trajectory without becoming the
      // thrower. Transfer credit only once the new motion overcomes most
      // of the launch momentum or turns the shot out of its original cone.
      const launch = a.launch
      if (launch) {
        const drive = dot(launch, a.velocity), original = lengthSq(launch)
        if (drive < 0.5 * original || drive * drive < 0.5 * original * lengthSq(a.velocity))
          a.launch = undefined
      }
      if (!a.launch) {
        a.cause.id = event.id
        a.cause.instigator = event.instigator
      }
      const arm = a.arm
      const angular = cross(arm, force, this.normal)
      if (a.heavy) {
        a.angular(angular, angular)
        madd(a.spin, angular, Math.min(1, 6 / Math.max(0.001, length(angular))), a.spin)
        continue
      }
      madd(
        a.spin,
        angular,
        Math.min(
          0.36 / (a.radius * Math.max(length(arm), 0.2)),
          6 / Math.max(0.001, length(angular)),
        ),
        a.spin,
      )
    }
  }

  private skin(a: Chunk): Batch {
    // A supplied panel may scorch while parked. Always sample its current
    // geometry; unlike generated kits its live count belongs to the source.
    if (a.skin) {
      a.first = 0
      a.records = a.skin.count
      return a.skin
    }
    if (a.model) return a.model
    const seed = a.id ^ this.world.options.seed
    const { x, y, z } = a.size
    let cuts: Batch[] | undefined
    // Equal-size cassettes need not have the same glazing, finish or hand.
    if (a.material === 'concrete' && y === 0.82 && !a.fracture) {
      if (x === 3.6 && z === 0.26) cuts = sillsX
      else if (z === 3.6 && x === 0.26) cuts = sillsZ
    } else if (a.material === 'glass' && y === 0.92) {
      if (x === 1.52 && z === 0.08) cuts = panesX
      else if (z === 1.52 && x === 0.08) cuts = panesZ
    }
    if (cuts) {
      const cut = cuts[hash32(seed) & (cuts.length - 1)]
      a.records = cut.count
      return (a.model = cut)
    }
    const models = a.page.models
    const end = models.count
    models.count = a.first = a.slot
    if (a.seam) {
      const { along, parent, opening } = a.seam
      const side = (along === 'z' ? 2 : 0) | (parent === a.id ? 1 : 0)
      buildSection(models, a.size, side, opening, parent ^ this.world.options.seed, a.fracture)
    } else buildShard(models, a.material, a.size, seed, a.fracture)
    a.records = models.count - a.slot
    if (a.records > KIT_SIZE) throw new Error('Fragment exceeds its local model slot')
    models.count = Math.max(end, models.count)
    return (a.model = models)
  }

  // A broken plate isn't necessarily reinforced on the striking side.
  // Read its actual local rods, even if no frame has been drawn. A rod's
  // length runs along its rotated +Y; test its nearer end against the
  // closing face, allowing a handspan of cover to crush away.
  private metalFace(a: Chunk, n: V3, side: number): boolean {
    if (a.material === 'steel') return true
    if (a.material !== 'concrete' || a.mass < 3) return false
    const skin = this.skin(a)
    const d = skin.data
    const x = side * dot(a.axes[0], n),
      y = side * dot(a.axes[1], n),
      z = side * dot(a.axes[2], n)
    const face = a.reach(n) - 0.12
    const end = (a.first + a.records) * skin.stride
    for (let i = a.first * skin.stride; i < end; i += skin.stride) {
      if (((skin.words[i + 7] >>> 24) & 15) !== Material.Metal) continue
      // Exclude window channels, wide trim and rooftop machinery.
      if (d[i + 4] !== d[i + 6] || d[i + 4] > 0.065 || d[i + 5] < 0.16) continue
      const u = d[i + 8],
        v = d[i + 9],
        w = d[i + 10],
        s = d[i + 11]
      const axis = 2 * (x * (u * v - s * w) + z * (v * w + s * u)) + y * (1 - 2 * (u * u + w * w))
      const centre = x * d[i] + y * d[i + 1] + z * d[i + 2]
      if (centre + 0.5 * Math.abs(axis) * d[i + 5] >= face) return true
    }
    return false
  }

  private ring(a: Chunk, n: V3, work: number, at: V3, b?: Chunk): void {
    if (work < 160 || work <= this.metalWork || this.world.tick < this.metalAfter) return
    if (!this.metalFace(a, n, -1) && !(b && this.metalFace(b, n, 1))) return
    if (at.y <= (this.world.hydraulics?.level(at.x, at.z) ?? this.world.terrain.water(at.x, at.z)))
      return
    this.metalWork = work
    copy(at, this.metalAt)
  }

  // The splash and the return belong to one displacement. Latch the
  // strongest entry on the first tick, not every panel in a breaking hull.
  private displace(a: Chunk, at: V3, speed: number, impulse: number): void {
    if (impulse < 20) return
    const { x, y, z } = a.size
    if (
      a.material !== 'steel' &&
      !(a.material === 'concrete' && Math.min(x, z) > Math.max(1.8, y) && Math.max(x, z) > 2.6)
    )
      return
    if (this.world.tick < this.plungeAfter || impulse <= this.displacement) return
    copy(at, this.splashAt)
    this.displacement = impulse
    this.riseSpeed = speed * 0.42
  }

  // Each arrested piece pays for its own bearing. Reuse the high-water
  // storage; noise and camera feedback can still share the loudest hit.
  private impact(
    a: Chunk,
    at: V3,
    normal: V3,
    speed: number,
    target: number,
    mass: number,
    direct = true,
    transfer?: Pick<FlightContact, 'impulse' | 'work'>,
  ): void {
    if (speed < 2) return
    const impulse = transfer ? transfer.impulse : speed / (1 / a.mass + 1 / mass)
    const energy = transfer ? transfer.work : 0.5 * impulse * speed
    a.crush(energy / a.mass)
    if (speed < 4 || a.cooldown) return
    if (energy < 10) return
    a.cooldown = 10
    if (direct && speed >= 6 && a.mass >= 2 && mass >= 2) this.ring(a, normal, energy, at)
    const e = (this.impacts[this.nImpacts++] ??= new Impact())
    e.source = a.id
    e.target = target
    e.energy = energy
    e.impulse = impulse
    e.material = a.material
    e.radius = clamp(a.radius, 0.65, 3.8)
    e.cause.id = a.cause.id
    e.cause.instigator = a.cause.instigator
    copy(at, e.point)
    scale(normal, -1, e.direction)
  }

  // Same receipt that paid for the damage, valid until the next step.
  impactBy(source: number): Readonly<Impact> | undefined {
    for (let i = 0; i < this.nImpacts; i++) {
      const e = this.impacts[i]
      if (e.source === source) return e
    }
    return undefined
  }

  private flush(): void {
    const { damage, effects, tick } = this.world
    let loudest = 0
    for (let i = 0; i < this.nImpacts; i++) {
      const e = this.impacts[i]
      if (e.energy > this.impacts[loudest].energy) loudest = i
      const strength = Math.sqrt(e.energy)
      // A fast, heavy edge striking a vertical face vents back into the
      // street. Feed the normal to the spall solver, not a second blast.
      const spall = e.energy > 9000 && Math.abs(e.direction.y) < 0.2 &&
        e.material === 'concrete' && e.target !== TERRAIN_ID
      effects.burst(
        e.material === 'steel' ? 'sparks' : e.material === 'glass' ? 'glass' : 'dust',
        e.point,
        clamp(strength * 0.017, 0.12, spall ? 3.6 : 1.8),
        spall ? scale(e.direction, -1, this.scratch) : undefined,
      )
      // A hard road consumes chips without starting an asphalt-ejecta loop.
      if (e.target === TERRAIN_ID && (e.energy < 1600 || e.material === 'asphalt')) continue
      // The edge throws a low lateral front as the slab meets the road.
      // Reserve part of its impulse instead of hitting the deck twice.
      const skirt = e.target === TERRAIN_ID && e.energy > 2400 && e.material === 'concrete'
      if (skirt) {
        const impulse = Math.min(82, 0.14 * e.impulse)
        damage.enqueue(
          {
            source: e.source,
            kind: 'kinetic',
            from: e.point,
            radius: Math.min(19, 4 + 0.097 * strength),
            amount: Math.min(51, 0.29 * strength),
            impulse,
            bearingWork: e.energy * (impulse / e.impulse),
            bearingId: -1,
            groundCoupling: 0,
            playerLimit: 0,
          },
          e.cause,
        )
      }
      const fraction = skirt ? 0.48 : 0.62
      damage.enqueue(
        {
          source: e.source,
          kind: 'kinetic',
          from: e.point,
          direction: e.direction,
          radius: e.radius,
          amount: Math.min(165, 1.28 * strength),
          impulse: e.impulse * fraction,
          // The bed has its own receiver. A road impact cannot also
          // spend its arresting work through a floating panel nearby.
          bearingWork: e.target === TERRAIN_ID ? 0 : e.energy * fraction,
          bearingId: e.target,
          groundCoupling: 0.005 + (0.015 * e.energy) / (e.energy + 1500),
        },
        e.cause,
      )
    }
    if (this.nImpacts) {
      const e = this.impacts[loudest]
      // Impulse² / (2 * work) is the effective mass in tonnes.
      if (tick >= this.rubbleAfter && e.energy >= 45 && e.impulse * e.impulse >= 2 * e.energy) {
        effects.sound('rubble', e.point, clamp(Math.sqrt(e.energy) / 55, 0.1, 1.3))
        this.rubbleAfter = tick + Math.ceil(0.38 / STEP)
      }
      if (e.energy > 500) effects.shake(e.point, Math.min(1.6, Math.sqrt(e.energy) * 0.012))
    }
    if (this.metalWork) {
      const load = Math.sqrt(this.metalWork / (this.metalWork + 1800))
      effects.sound('scrape', this.metalAt, 0.21 + 0.57 * load, 1.16 - 0.28 * load)
      this.metalAfter = tick + Math.ceil(1.65 / STEP)
      this.metalWork = 0
    }
    if (this.displacement && tick >= this.plungeAfter) {
      const load = Math.sqrt(this.displacement / 780)
      effects.sound('plunge', this.splashAt, 0.35 + 0.69 * load, 1.12 - 0.23 * load)
      // Flight time of the displaced sheet, using the spray's incident
      // vertical component. The wash falls back at the original waterline.
      const flight = (2 * Math.min(9, this.riseSpeed)) / GRAVITY
      this.returnAt = tick + Math.ceil(flight / STEP)
      this.plungeAfter = this.returnAt + Math.ceil(5.16 / ((1.09 - 0.16 * load) * STEP))
    }
  }

  // A framed ceiling can bridge its fallen trim and the slab. Recheck
  // the low edge that landed, not empty space under the tilted centre.
  private deckSeat(a: Chunk): number {
    const p = a.position
    const edge = a.brace && a.skin instanceof LiningSkin ? this.contactArm(a, UP) : undefined
    const floor = this.world.structures.bearingHeight(
      p.x + (edge?.x ?? 0), p.z + (edge?.z ?? 0), a.floor + 0.06, a,
    )
    return Math.abs(floor - a.floor) >= SKIN ? -Infinity : a.floor + (edge ? -edge.y : a.plumb)
  }

  private checkSupport(a: Chunk, field: CraterField | null): void {
    const p = a.position
    // Check the lower face before the unchanged-bed shortcut. Waking in
    // bearing order lets a washed-out support release its riders this tick.
    const sea = this.world.hydraulics
    if (sea?.active && a.lo.y < sea.high) {
      const fraction = this.immersion(a, sea, p.y - a.plumb)
      if (!fraction) a.immersed = false
      else {
        const load = 1 - displacementRatio(a) * fraction
        if (!a.immersed || load < 0 || this.flowLoad > 1.41 * GRAVITY * STEP * a.mass * load)
          return this.wake(a)
      }
    }
    if ((a.below && !a.below.sleeping) || (a.brace && !a.brace.sleeping)) return this.wake(a)
    if (a.support === 'structure' && this.deckSeat(a) === -Infinity) return this.wake(a)

    // The old witness alone misses fill arriving under a different corner,
    // or through the middle of a bridge. Only revisit changed bed patches.
    if (field && !field.bedChanged(this.bedRevision, a.lo, a.hi)) return
    const x = a.seat.x,
      z = a.seat.z
    const height = this.groundContact(a, this.world.terrain.height(p.x, p.z))
    if (a.support !== 'terrain') {
      if (height > p.y + SKIN) this.wake(a)
      return
    }
    // Losing one of two equal-height toes leaves the maximum unchanged.
    // Compare against the parked pose, not the last incremental bed edit.
    const rock = (x - a.seat.x) ** 2 + (z - a.seat.z) ** 2
    if (Math.abs(height - a.bedY) >= SKIN || rock * a.radius * a.radius >= SKIN * SKIN) this.wake(a)
    else set(a.seat, x, 0, z)
  }

  // Sample the low generator, not corners of a box rotating with the
  // jacket. Side samples allow the contact line to climb a bank; the end
  // rings still have a footprint when the barrel stands on a cap.
  private barrelBed(a: Chunk, height: number, flat: boolean): number {
    const p = a.position, axis = a.axes[2], h = a.half
    const w = set(a.witness, p.x, height, p.z)
    let y = height + a.plumb
    const terrain = this.world.terrain
    const down = madd(UP, axis, -axis.y, this.twist)
    const side = this.shear
    if (lengthSq(down) < 1e-12) set(down, 1, 0, 0)
    normalize(down, down)
    cross(down, axis, side)
    // The uphill side, not the vertical tangent, bears on a bank. The
    // centre sample wins ties along a generator; don't invent an end torque.
    for (let j = 0; j < 3; j++) {
      const u = j === 0 ? 0 : j === 1 ? -h.z : h.z
      const x = p.x + axis.x * u, z = p.z + axis.z * u
      let slope = 0
      if (!flat) {
        const dx = side.x * h.x * 0.5, dz = side.z * h.x * 0.5
        slope = (terrain.height(x + dx, z + dz) - terrain.height(x - dx, z - dz)) / h.x
      }
      const k = -h.x / Math.sqrt(1 + slope * slope)
      for (let i = 0; i <= (slope ? 1 : 0); i++) {
        const r = i ? -h.x : k, t = i ? 0 : -k * slope
        const px = x + down.x * r + side.x * t, pz = z + down.z * r + side.z * t
        const ground = flat ? height : terrain.height(px, pz)
        const level = ground - (down.y * r + axis.y * u)
        if (level > y + 1e-10) {
          y = level
          set(w, px, ground, pz)
        }
      }
    }
    set(a.seat, (w.x - p.x) / a.radius, 0, (w.z - p.z) / a.radius)
    return y
  }

  // A plumb ray can switch exit faces while the same toe still bears on a
  // bank. Keep the height envelope continuous across that switch: dropping
  // four corners and then restoring them can lift a hull metres for free.
  private groundContact(a: Chunk, height: number, flat = false): number {
    if (a.lading === 'tank') return this.barrelBed(a, height, flat)
    const p = a.position,
      h = a.half,
      axes = a.axes,
      s = a.size
    const center = height + a.plumb
    const seat = set(a.seat, 0, 0, 0)
    const ax = axes[0].y * h.x,
      by = axes[1].y * h.y,
      cz = axes[2].y * h.z
    let y = center
    let dx: number, dy: number, dz: number
    if (flat) {
      y = height + a.extent.y
      if (y <= center) {
        set(a.witness, p.x, height, p.z)
        return center
      }
      // Addition is monotone. With a sign fixed, the other two downward
      // projections give that face's exact maximum. Prefer the negative
      // sign whenever it can still attain y, most significant bit first.
      // This keeps the first witness even when rounding creates a tie.
      const u = Math.abs(ax),
        v = Math.abs(by),
        w = Math.abs(cz)
      const z = height - (-u - v - cz) === y ? -h.z : h.z
      const b = height - (-u - by + axes[2].y * z) === y ? -h.y : h.y
      const x = height - (-ax + axes[1].y * b + axes[2].y * z) === y ? -h.x : h.x
      set(
        a.witness,
        p.x + axes[0].x * x + axes[1].x * b + axes[2].x * z,
        height,
        p.z + axes[0].z * x + axes[1].z * b + axes[2].z * z,
      )
      if (y <= center + 0.002) return y
      dx = (height - (ax - v - w) - (height - (-ax - v - w))) / s.x
      dy = (height - (-u + by - w) - (height - (-u - by - w))) / s.y
      dz = (height - (-u - v + cz) - (height - (-u - v - cz))) / s.z
    } else {
      const l = this.levels,
        terrain = this.world.terrain
      const xx = axes[0].x * h.x,
        xz = axes[0].z * h.x,
        bx = axes[1].x * h.y,
        bz = axes[1].z * h.y,
        zx = axes[2].x * h.z,
        zz = axes[2].z * h.z
      set(a.witness, p.x, height, p.z)
      // Both ends of an X edge share the last two offsets. Keep their
      // addition order, including the translation before either offset.
      for (let i = 0; i < 8; i += 2) {
        const sx = i & 2 ? bx : -bx,
          sy = i & 2 ? by : -by,
          sz = i & 2 ? bz : -bz
        const tx = i & 4 ? zx : -zx,
          ty = i & 4 ? cz : -cz,
          tz = i & 4 ? zz : -zz
        const x0 = p.x - xx + sx + tx,
          z0 = p.z - xz + sz + tz,
          h0 = terrain.height(x0, z0)
        l[i] = h0 - (-ax + sy + ty)
        if (l[i] > y) {
          y = l[i]
          set(a.witness, x0, h0, z0)
        }
        const x1 = p.x + xx + sx + tx,
          z1 = p.z + xz + sz + tz,
          h1 = terrain.height(x1, z1)
        l[i + 1] = h1 - (ax + sy + ty)
        if (l[i + 1] > y) {
          y = l[i + 1]
          set(a.witness, x1, h1, z1)
        }
      }
      if (y <= center + 0.002) return y
      const ab = Math.max(l[0], l[1]),
        cd = Math.max(l[2], l[3]),
        ef = Math.max(l[4], l[5]),
        gh = Math.max(l[6], l[7])
      dx = (Math.max(l[1], l[3], l[5], l[7]) - Math.max(l[0], l[2], l[4], l[6])) / s.x
      dy = (Math.max(cd, gh) - Math.max(ab, ef)) / s.y
      dz = (Math.max(ef, gh) - Math.max(ab, cd)) / s.z
    }
    // Opposing maxima give the grade in box coordinates. Pick the bearing
    // face along that grade, rather than along world Y. Only the two spans
    // across the face contribute tilt; opposite toes can balance one another.
    const x = Math.abs(dx) / s.x,
      b = Math.abs(dy) / s.y,
      z = Math.abs(dz) / s.z
    if (x >= b && x >= z) dx = 0
    else if (b >= z) dy = 0
    else dz = 0
    seat.x = -dx * axes[0].z - dy * axes[1].z - dz * axes[2].z
    seat.z = dx * axes[0].x + dy * axes[1].x + dz * axes[2].x
    return y
  }

  // Quadrature over the most nearly horizontal face. The centre and four
  // toes integrate a linear draft and its first moment, including a rolled
  // hull whose lowest toe is in the channel but whose centre is ashore.
  private immersion(a: Chunk, sea: Hydraulics, bottom: number): number {
    const p = a.position,
      axes = a.axes,
      h = a.half
    const x = Math.abs(axes[0].y),
      y = Math.abs(axes[1].y),
      z = Math.abs(axes[2].y)
    const k = x > y && x > z ? 0 : y >= z ? 1 : 2
    const axis = axes[k],
      u = axes[(k + 1) % 3],
      w = axes[(k + 2) % 3]
    const low = (axis.y > 0 ? -1 : 1) * (k === 0 ? h.x : k === 1 ? h.y : h.z)
    const du = k === 0 ? h.y : k === 1 ? h.z : h.x
    const dw = k === 0 ? h.z : k === 1 ? h.x : h.y
    const height = -2 * low * axis.y
    // The upward projections are the same three cosines used to pick the
    // face. All five samples start at its centre, even on a rolled hull.
    const size = a.size
    const area = a.lading === 'tank' ? projectedArea(a, UP)
      : x * size.y * size.z + y * size.x * size.z + z * size.x * size.y
    const cx = p.x + low * axis.x,
      cy = p.y + low * axis.y,
      cz = p.z + low * axis.z
    const wet = this.wet
    this.wetArea = this.flowFraction = this.flowLoad = 0
    let fraction = 0
    let best = 0
    for (let i = 0; i < 5; i++) {
      const s = !i ? 0 : i & 1 ? du : -du
      const t = !i ? 0 : i > 2 ? dw : -dw
      const foot = cy + s * u.y + t * w.y
      if (foot >= sea.high) continue
      const px = cx + s * u.x + t * w.x
      const pz = cz + s * u.z + t * w.z
      const disturbed = sea.active && sea.sample(px, pz, wet)
      // Quiet ground cannot have flooded a previously dry parked piece.
      if (a.sleeping && !a.immersed && !disturbed) continue
      const level = disturbed ? wet.level : sea.level(px, pz)
      if (foot >= level) continue
      // Do not look through a deck crossed in this short ballistic step.
      if (
        bottom + 0.055 > level &&
        this.world.structures.bearingHeight(px, pz, bottom + 0.055) > level
      )
        continue
      const bed = disturbed ? level - wet.depth : this.world.terrain.height(px, pz)
      const base = Math.max(foot, bed)
      const depth = Math.min(level, foot + height) - base
      if (depth <= 0) continue
      const weight = i ? 1 / 12 : 2 / 3
      const share = weight * (depth / height)
      fraction += share
      this.wetArea += weight * area
      if (share > best) {
        set(this.point, px, level, pz)
        best = share
      }
      if (disturbed && (wet.vx || wet.vz)) {
        const accepted = this.current(a, sea, px, base + depth * 0.5, pz, share, area * weight)
        this.flowFraction += share * accepted
      }
    }
    return Math.min(1, fraction)
  }

  // Apply at the immersed section, not the centre of mass. Use the same
  // inertia as the contact pivots below, both for work and angular response.
  private current(
    a: Chunk,
    sea: Hydraulics,
    x: number,
    y: number,
    z: number,
    share: number,
    area: number,
  ): number {
    const wet = this.wet,
      p = a.position,
      v = a.velocity
    // Only horizontal slip enters the exchange. Keep the full lever for
    // torque, and re-read spin after each preceding sample's impulse.
    const arm = set(this.scratch, x - p.x, y - p.y, z - p.z)
    const spin = a.spin
    const vx = v.x + (spin.y * arm.z - spin.z * arm.y),
      vz = v.z + (spin.x * arm.y - spin.y * arm.x)
    const dx = wet.vx - vx,
      dz = wet.vz - vz
    const speed = Math.sqrt(dx * dx + dz * dz)
    if (!speed) return 1
    const inv = 1 / speed
    const dir = set(this.impulse, dx * inv, 0, dz * inv)
    const torque = cross(arm, dir, this.normal)
    const inertia = 0.4 * a.mass * a.radius * a.radius
    const inverse = 1 / a.mass + lengthSq(torque) / inertia
    const waterMass = RHO * wet.depth * Math.min(9, area)
    const drag = 0.5 * RHO * projectedArea(a, dir) * share * speed * STEP
    const j = speed * Math.min(drag, 1 / (inverse + 1 / waterMass))
    // A parked probe only tests breakaway. Debit on actual integration.
    if (a.sleeping) {
      this.flowLoad += j
      return 0
    }
    const work = j * (dir.x * vx + dir.z * vz + 0.5 * j * inverse)
    const f = sea.exchange(x, z, j * dir.x, j * dir.z, work)
    if (!f) return 0
    const accepted = f * j
    madd(v, dir, accepted / a.mass, v)
    madd(a.spin, torque, accepted / inertia, a.spin)
    // Do not overwrite the cause of an incoming wreck with its own wake.
    if (
      wet.instigator &&
      accepted > 0.035 * a.mass &&
      (a.mass <= 5 || a.penetration === 1)
    )
      a.cause.instigator = wet.instigator
    return f
  }

  private submerge(a: Chunk, bottom: number, oldExtentY: number): void {
    const sea = this.world.hydraulics
    const p = a.position,
      v = a.velocity
    let fraction: number
    if (sea) fraction = this.immersion(a, sea, bottom)
    else {
      const water = this.world.terrain.water(p.x, p.z)
      set(this.point, p.x, water, p.z)
      fraction = a.buoyancy
        ? clamp((water - p.y + a.extent.y) / (2 * a.extent.y), 0, 1)
        : p.y < water
          ? 1
          : 0
      this.flowFraction = 0
    }
    if (!fraction) {
      a.immersed = false
      return
    }
    const ratio = sea ? displacementRatio(a) : a.buoyancy
    const speed = -v.y
    const drag = STEP * fraction
    a.gravity = GRAVITY * Math.max(0, 1 - ratio * fraction)
    // Isolate drag from hydrostatic lift and from the later solid impacts.
    // Neither the initial fall energy nor a rejected receipt is a reserve.
    const before = v.y + GRAVITY * ratio * drag
    v.y = a.buoyancy
      ? before / (1 + drag * (0.86 + 0.128 * Math.abs(v.y)))
      : before * (1 - 0.036 * fraction)
    const edge = this.point
    const oldKeel = a.previous.y - (sea || a.buoyancy ? oldExtentY : 0)
    const first = !a.immersed && speed > 4 && oldKeel >= edge.y
    if (first && (!a.buoyancy || a.mass > 5)) {
      const impulse = Math.min(780, speed * a.mass * 0.46)
      const dir = normalize(set(this.normal, v.x, 0.42 * speed, v.z), this.normal)
      if (this.world.structures.bearingHeight(edge.x, edge.z, edge.y + 4) <= edge.y) {
        this.world.effects.burst(
          'splash',
          edge,
          a.buoyancy ? 0.12 * Math.sqrt(impulse) : clamp(a.radius, 0.15, 1.5),
          dir,
        )
        if (a.mass > 5 && !a.penetration) this.displace(a, edge, speed, impulse)
      }
    }
    if (a.mass > 5) {
      const peak = a.penetration
      if (peak !== 1) {
        // A fragment born submerged, a return stroke or a second entry
        // cannot repay the first plunge. Spend only on new wetted draft.
        if (
          !sea ||
          before >= 0 ||
          speed <= GRAVITY * STEP ||
          (peak ? !a.immersed : !first)
        )
          a.penetration = 1
        else if (fraction > peak) {
          a.penetration = fraction
          const lost = 0.5 * a.mass * (before * before - v.y * v.y)
          if (lost > 0) {
            const radius = Math.sqrt(this.wetArea / Math.PI)
            sea.plunge(edge.x, edge.z, radius, speed, lost, a.id, a.cause.instigator)
          }
        }
      }
    }
    a.immersed = true
    // Blend against ordinary drag for the portion not exchanged. Rejecting
    // an impulse must not refund the passive resistance of still water.
    const quiet = Math.max(0, fraction - this.flowFraction)
    if (!a.buoyancy) {
      v.x *= 1 - 0.036 * quiet
      v.z *= 1 - 0.036 * quiet
      scale(a.spin, 1 - 0.04 * fraction, a.spin)
      return
    }
    const current = this.world.options.light === 'storm' ? 0.73 : 0.29
    const slip = STEP * quiet * (0.36 + 0.096 * Math.hypot(v.x - current, v.z))
    v.x = (v.x + slip * current) / (1 + slip)
    v.z /= 1 + slip
    scale(a.spin, 1 / (1 + 1.34 * drag), a.spin)
    if (a.buoyancy > 1) {
      // A sealed plate presents its broad face to the surface, rather
      // than balancing forever on whichever edge entered first.
      const h = a.half
      const side = a.axes[h.y <= h.x && h.y <= h.z ? 1 : h.x < h.z ? 0 : 2]
      const level = ((side.y < 0 ? -1 : 1) * drag * GRAVITY) / a.radius
      a.spin.x -= side.z * level
      a.spin.z += side.x * level
    }
  }

  // A carrier can present a different plane from the street. A centred
  // line or face takes a distributed reaction; a tilted load strikes at
  // an end and keeps descending as it swings about that bearing.
  private contactArm(a: Chunk, n: V3): V3 {
    const { axes, half: h, arm } = a
    const z = dot(axes[2], n)
    const end = Math.abs(z) * h.z > SKIN ? -Math.sign(z) * h.z : 0
    if (a.lading === 'tank') {
      madd(n, axes[2], -z, arm)
      const radial = length(arm)
      scale(arm, radial * h.x > SKIN ? -h.x / radial : 0, arm)
    } else {
      const x = dot(axes[0], n), y = dot(axes[1], n)
      scale(axes[0], Math.abs(x) * h.x > SKIN ? -Math.sign(x) * h.x : 0, arm)
      madd(arm, axes[1], Math.abs(y) * h.y > SKIN ? -Math.sign(y) * h.y : 0, arm)
    }
    return madd(arm, axes[2], end, arm)
  }

  // Resolve a supported load at the material point which struck first.
  // Input/output impulses are per tonne until the impact receipt. In
  // particular a fast descending end doesn't stop the whole wagon in air.
  private land(a: Chunk, n: V3, arm: V3, lower?: Chunk): number {
    const { torque, twist, shear, landing } = this
    const { spin, velocity: v } = a
    const axis = a.axes[2]
    const rolling = a.rollArm(n)
    const pivot = lengthSq(cross(arm, n, torque)) > SKIN * SKIN
    const closing = (lower ? dot(lower.velocity, n) : 0) - dot(v, n) - (pivot ? dot(spin, torque) : 0)
    if (closing <= 0) return closing
    const ratio = lower ? a.mass / lower.mass : 0
    const inverse = 1 + ratio * (n.x * n.x + n.z * n.z)
    const normal = closing / (inverse + (pivot ? dot(torque, a.angular(torque, twist)) : 0))
    if (pivot) madd(spin, twist, normal, spin)
    madd(v, n, normal, v)
    landing.impulse = a.mass * normal
    landing.work = 0.5 * landing.impulse * closing

    // Static and kinetic friction oppose *point* slip, not COM motion.
    // On a line bearing the ends resist pitching but axial roll is free.
    if (rolling) {
      // Rolling resistance is a moment from the finite contact patch.
      // Apply it before solving slip, so a gripping shell still
      // leaves the contact with zero relative surface speed.
      const loss = 2 * rolling * Math.min(normal, a.gravity * STEP) / (a.half.x * a.half.x)
      madd(spin, axis, -clamp(dot(spin, axis), -loss, loss), spin)
    }
    // A slender shaft standing on its end can still swing about that
    // point. A centred normal does not imply centred friction.
    const leverage = rolling || pivot || a.material === 'wood'
    if (leverage) {
      cross(spin, arm, shear)
      madd(shear, v, 1, shear)
    } else copy(v, shear)
    if (lower) {
      sub(shear, lower.velocity, shear)
      shear.x += ratio * normal * n.x
      shear.z += ratio * normal * n.z
    }
    madd(shear, n, -dot(shear, n), shear)
    const slip = length(shear)
    let friction = 0
    if (slip > 1e-6) {
      scale(shear, 1 / slip, shear)
      let mass = 1 + ratio * (1 - shear.y * shear.y)
      if (leverage) {
        cross(arm, shear, torque)
        if (rolling && !pivot) scale(axis, dot(torque, axis), torque)
        mass += dot(torque, a.angular(torque, twist))
      }
      friction = Math.min(slip / mass, normal * (lower ? 0.38 : 0.55))
      madd(v, shear, -friction, v)
      if (leverage) madd(spin, twist, -friction, spin)
    }
    if (lower) {
      // The stance takes vertical reaction. Both shear and the horizontal
      // part of a sloping normal must reach the bearer, or a tilted plate
      // can propel its own stack indefinitely. Account for the extra grip
      // of the load on a moving ground contact, not just the tare weight.
      const u = lower.velocity
      const x = u.x + (friction * shear.x - normal * n.x) * ratio
      const z = u.z + (friction * shear.z - normal * n.z) * ratio
      const speed = Math.sqrt(x * x + z * z)
      const grip = lower.support === 'terrain' ? 0.55 * ratio * (normal * n.y - friction * shear.y) : 0
      if (lower.sleeping && speed - grip > 0.3) this.dislodge(lower, a)
      if (!lower.sleeping) {
        const k = speed > grip ? 1 - grip / speed : 0
        u.x = x * k
        u.z = z * k
      }
    }
    return closing
  }

  // The normal impulse accelerates an unsupported strip through its root.
  // Integrating a uniform inertial load to that root gives a moment scaling
  // with free span squared, not the full width of the original floor.
  private bend(a: Chunk, n: V3, y: number, lower?: Chunk): number | undefined {
    const s = a.size
    if (
      a.material !== 'concrete' || a.crushed || a.cut || a.mass < 16 ||
      a.skin || a.scorchedSkin || a.buoyancy || a.snag || a.carriedUntil > this.world.tick ||
      Math.min(s.x, s.z) < 2 || Math.max(s.x, s.z) < 4
    ) return
    const face = dot(a.axes[1], n)
    if (Math.abs(face) < 0.8) return
    const arm = scale(a.axes[1], -Math.sign(face) * a.half.y, a.arm)
    const delta = sub(lower ? lower.position : a.witness, a.position, this.scratch)
    if (!lower) delta.y = a.witness.y - y
    let along: 'x' | 'z' = 'x', offset = 0, free = 0
    for (let i = 0; i <= 2; i += 2) {
      const axis = a.axes[i], key = i ? 'z' : 'x'
      const half = a.half[key]
      let centre = 0, span = half
      if (lower) {
        // Midpoint of the projected overlap, not the centre of either box.
        let d = dot(delta, axis), r = 0
        for (let j = 0; j < 3; j++) {
          // A tilted bearing touches at its high edge, not along the
          // full silhouette of the column beneath it.
          const edge = lower.axes[j], h = j === 0 ? lower.half.x : j === 1 ? lower.half.y : lower.half.z
          const rise = dot(edge, n) * h
          const width = dot(edge, axis) * h
          if (Math.abs(rise) > SKIN) d += Math.sign(rise) * width
          else r += Math.abs(width)
        }
        const lo = clamp(d - r, -half, half), hi = clamp(d + r, -half, half)
        centre = (lo + hi) / 2
        span = (hi - lo) / 2
        const slope = dot(n, axis)
        if (Math.abs(slope) * span > SKIN) {
          centre -= Math.sign(slope) * span
          span = 0
        }
      } else {
        // Opposing ground samples distinguish a leading edge from an
        // arbitrary first corner on a level bearing.
        const slope = a.seat.z * axis.x - a.seat.x * axis.z
        if (Math.abs(slope) * half > SKIN) {
          centre = clamp(dot(delta, axis), -half, half)
          span = 0
        }
      }
      madd(arm, axis, centre, arm)
      const overhang = half + Math.abs(centre) - span
      if (overhang > free && overhang >= 0.8 * half && half >= 2.5 * s.y) {
        free = overhang
        along = key
        // A reaction near the tip bends the strip inboard of the toe.
        // Keep both pieces structural rather than shaving off a sliver.
        offset = clamp(centre, -half / 3, half / 3)
      }
    }
    if (!free) return
    const torque = cross(arm, n, this.torque)
    const speed = (lower ? dot(lower.velocity, n) : 0) - dot(a.velocity, n) - dot(a.spin, torque)
    if (speed < 6) return
    const ratio = lower ? (a.mass / lower.mass) * (n.x * n.x + n.z * n.z) : 0
    const work = (0.5 * speed * speed) / (1 + ratio + dot(torque, a.angular(torque, this.twist)))
    const grain = (hash32(a.id ^ this.world.options.seed) & 255) / 255
    if (work * free * free <= s.y * s.y * (665 + 2275 * grain)) return
    const closing = this.land(a, n, arm, lower)
    // Reserve at most 1% of this contact's lost energy for crack opening.
    a.cut = { along, offset, opening: Math.sign(face) * Math.min(2, 0.2 * Math.sqrt(work)), parent: a.id }
    this.landing.work *= 0.99
    return closing
  }

  private advance(a: Chunk, tide: number, bed: number): void {
    const p = a.position,
      v = a.velocity
    const bottom = p.y - a.plumb
    const oldExtentY = a.extent.y
    const onVehicle =
      a.support !== null && a.support !== 'terrain' && a.support !== 'structure' && !a.below
    const braced = a.support === 'terrain' && a.brace?.sleeping
    a.support = a.below = a.brace = a.flank = null
    a.grounded = a.constrained = false
    a.shock = 0
    set(a.overhang, 0, 0, 0)
    if (a.cooldown) a.cooldown--
    const spinSq = lengthSq(a.spin)
    if (spinSq > 1e-6) {
      // Free flight often keeps the same spin for many ticks. Only the
      // scalar factors depend on its magnitude; always apply the live axis.
      const turns = a.page.turns,
        k = (a.slot / KIT_SIZE) * 3
      if (turns[k] !== spinSq) {
        const spin = Math.sqrt(spinSq),
          angle = spin * STEP * 0.5
        turns[k] = spinSq
        turns[k + 1] = Math.sin(angle) / spin
        turns[k + 2] = Math.cos(angle)
      }
      scale(a.spin, turns[k + 1], this.turn)
      this.turn.w = turns[k + 2]
      normalizeQuat(quatMul(this.turn, a.rotation, a.rotation), a.rotation)
      a.orient()
    }
    // Exact ballistic displacement, including the first half-step from rest.
    madd(p, v, STEP, p)
    p.y -= 0.5 * GRAVITY * STEP * STEP
    v.y -= GRAVITY * STEP
    const terrain = this.world.terrain
    a.gravity = GRAVITY
    if (p.y - a.extent.y < tide) this.submerge(a, bottom, oldExtentY)
    else a.immersed = false
    if (onVehicle || lengthSq(v) > 0.55 ** 2) this.cast(a, onVehicle)

    // A vertical query tests the entire fall interval, even if both poses
    // missed a floor thinner than one tick's displacement.
    const ceiling = bottom + 0.055
    let floor =
      this.indexed && this.solids.deck(p, ceiling) < p.y - a.plumb - SKIN
        ? -Infinity
        : this.world.structures.bearingHeight(p.x, p.z, ceiling, a)
    let deckY = floor + a.plumb
    let end = false
    if (a.heavy && a.extent.y > a.plumb + SKIN) {
      // The leading end can strike a different bay while the centre ray
      // is still over open street. Sweep its own fall, not the centre's.
      const arm = this.contactArm(a, UP)
      const level = this.world.structures.bearingHeight(
        p.x + arm.x, p.z + arm.z, a.previous.y - oldExtentY + 0.055, this.toe,
      )
      if (level - arm.y > deckY) {
        floor = level
        deckY = level - arm.y
        a.bearingId = this.toe.bearingId
        end = true
      }
    }
    // The ground probe tests the plumb centre and the eight oriented
    // corners. A broad horizontal floor can clear every post long before
    // its circumsphere does. The deck sweep above remains independent.
    const drop = Math.max(a.plumb, a.extent.y)
    const clear = p.y > bed + drop + SKIN
    const ground = clear ? -Infinity : terrain.height(p.x, p.z)
    if (p.y > Math.max(deckY, ground + a.radius * 1.6) + SKIN) return
    const flat =
      !clear &&
      Math.fround(ground) === ground &&
      terrain instanceof CraterField &&
      terrain.height === CraterField.prototype.height &&
      levelBed(a, terrain, ground)
    if (flat && p.y > Math.max(deckY, ground + drop) + SKIN) return
    const groundY = clear ? -Infinity : this.groundContact(a, ground, flat)
    const onSlab = deckY > groundY
    const y = onSlab ? deckY : groundY
    if (p.y > y + SKIN) return
    const n = copy(UP, this.normal)
    if (!onSlab && !flat) {
      const dx = clamp(a.extent.x * 0.75, 0.3, 2)
      const dz = clamp(a.extent.z * 0.75, 0.3, 2)
      n.x = clamp(
        (terrain.height(p.x - dx, p.z) - terrain.height(p.x + dx, p.z)) / (2 * dx),
        -0.72,
        0.72,
      )
      n.z = clamp(
        (terrain.height(p.x, p.z - dz) - terrain.height(p.x, p.z + dz)) / (2 * dz),
        -0.72,
        0.72,
      )
      normalize(n, n)
    }
    let closing = -dot(v, n)
    const bent = !onSlab && closing > 2 && y > ground + a.plumb + SKIN &&
      a.previous.y + SKIN >= y && !a.heavy
      ? this.bend(a, n, y)
      : undefined
    if (bent !== undefined) {
      closing = bent
      const at = set(this.point, p.x + a.arm.x, y + a.arm.y, p.z + a.arm.z)
      this.impact(a, at, n, closing, TERRAIN_ID, Infinity, true, this.landing)
    } else if (a.heavy) {
      const at = onSlab
        ? set(this.point, p.x + (end ? a.arm.x : 0), floor, p.z + (end ? a.arm.z : 0))
        : a.witness
      const arm = sub(at, p, a.arm)
      arm.y = at.y - y
      if (braced || y - (onSlab ? floor : ground) - a.plumb < SKIN) scale(n, -a.plumb, arm)
      else if (a.lading !== 'tank' && Math.abs(y - ground - a.extent.y) < 1e-6) {
        // Share a level leading edge instead of hitting its arbitrary
        // first sampled corner and imparting spurious yaw.
        for (let i = 0; i < 3; i++) {
          const axis = a.axes[i]
          const half = i === 0 ? a.half.x : i === 1 ? a.half.y : a.half.z
          if (Math.abs(axis.y) * half < SKIN) madd(arm, axis, -dot(axis, arm), arm)
        }
        at.x = p.x + arm.x
        at.z = p.z + arm.z
      }
      closing = this.land(a, n, arm)
      this.impact(a, at, n, closing, onSlab ? a.bearingId : TERRAIN_ID, Infinity, true, this.landing)
    } else if (closing > 0) {
      this.impact(
        a,
        onSlab ? set(this.point, p.x, floor, p.z) : a.witness,
        n,
        closing,
        onSlab ? a.bearingId : TERRAIN_ID,
        Infinity,
      )
      madd(v, n, closing, v)
      const drag = Math.min(1, (0.68 * closing) / Math.max(0.001, length(v)))
      scale(v, 1 - drag, v)
    }
    p.y = Math.max(p.y, y)
    if (closing >= -0.08 && !(a.immersed && !a.gravity && v.y > 0)) {
      a.support = onSlab ? 'structure' : 'terrain'
      a.grounded = !onSlab
      a.floor = onSlab ? floor : ground
      a.bedY = y
      copy(n, a.up)
      this.touching++
    }
  }

  private cast(a: Chunk, onVehicle: boolean): void {
    const ray = this.ray,
      hit = this.hit
    const d = sub(a.position, a.previous, ray.direction)
    const travel = length(d)
    if (travel < 1e-8) return
    scale(d, 1 / travel, d)
    const reach = a.through(d)
    // Start a little behind the moving face, not inside the slab that
    // released this piece. An overlapping origin is not a new closing hit.
    madd(a.previous, d, reach - SKIN, ray.origin)
    ray.range = travel + SKIN + (onVehicle ? 0.03 : 0)
    const berm = travel * travel * (1 - d.y * d.y) >= 0.25
    const coverage = !berm && this.indexed ? this.solids.classify(ray.origin, d, ray.range) : 'full'
    // An empty centre chord does not clear a hand-launched, turning plate.
    if (coverage === 'empty' && !a.launch) return
    const carried = a.carriedUntil > this.world.tick
    let found = false
    if (coverage !== 'empty') {
      // A lifted plate stays solid to the city and incoming ordnance. Only
      // the carrying titan's own hull is excluded until the plate clears it.
      ray.ignore = carried || (a.launch && a.parting) ? a.carrier : a.snag?.owner.id ?? a.id
      found = this.world.raycast(ray, hit, coverage === 'architecture' ? coverage : undefined)
    }
    if (a.launch) {
      // A wall or vehicle in front still owns the first hit. Against a
      // moving body the actual spinning plate replaces the single ray.
      const stop = found && hit.kind !== 'player' ? clamp((hit.distance - SKIN) / travel, 0, 1) : 1
      const f = this.flight
      if (f.sweep(a, carried ? a.carrier : 0, stop, this.counter)) {
        f.resolve(a)
        this.impact(a, f.at, f.outward, f.speed, f.target, f.mass, true, f)
        this.touching++
        return
      }
      if (hit.kind === 'player') return
    }
    if (!found) return
    if (hit.kind === 'player') {
      if (this.counter?.probing(a, hit.id, hit.part)) return
      const speed = this.snags.catch(a, hit, this.world.tick)
      if (speed) {
        this.impact(a, this.snags.at, this.snags.normal, speed, hit.id, hit.mass)
        this.touching++
        return
      }
    }
    if (
      hit.distance === 0 ||
      hit.kind === 'water' ||
      hit.kind === 'debris' ||
      hit.kind === 'miss'
    )
      return
    // Normal landings use the sampled footprint below; a fast lateral sweep
    // can hit a berm and end beyond it in the same tick.
    if (hit.kind === 'terrain' && !berm) return
    const n = hit.normal
    if (dot(n, d) > -0.001) return
    const depth = reach * -dot(n, d) - dot(n, sub(a.position, hit.point, this.scratch))
    if (depth < -SKIN) return
    const mass = hit.mass
    const closing = dot(hit.velocity, n) - dot(a.velocity, n)
    if (closing <= 0) return
    a.snag?.release(a)
    this.impact(a, hit.point, n, closing, hit.id, mass)
    this.touching++
    // A timber rail or car cannot arrest a twenty-tonne falling floor.
    const change = closing / (1 + a.mass / mass)
    madd(a.velocity, n, change, a.velocity)
    if (hit.kind === 'prop' || change < 0.5 * closing) return
    madd(a.position, n, Math.max(0, depth), a.position)
    // Structure and ground bearing are validated under the centre in advance.
    if (n.y > 0.65 && hit.kind !== 'structure' && hit.kind !== 'terrain') {
      a.support = hit.kind
      copy(n, a.up)
    }
  }

  // Clip each local dimension to the contact plane's narrow bearing band.
  // The resulting box bounds the load-bearing feature. A whole sloping slab
  // may extend under the centre while only its high edge touches the load.
  private lever(
    upper: Chunk,
    box: Chunk,
    n: V3,
    sign: number,
    patch: number,
    outside: number,
  ): number {
    const axes = box.axes,
      h = box.half,
      width = this.footprint
    let dx = upper.position.x - box.position.x
    let dz = upper.position.z - box.position.z
    for (let i = 0; i < 3; i++) {
      const axis = axes[i]
      const projection = sign * dot(n, axis)
      const half = i === 0 ? h.x : i === 1 ? h.y : h.z
      const w = Math.min(half, patch / (2 * Math.abs(projection)))
      width[i] = w
      const offset = projection < 0 ? w - half : half - w
      dx -= axis.x * offset
      dz -= axis.z * offset
    }
    // Axes normal to each pair of projected edges bound the XZ silhouette.
    // The orthonormal frame gives the projected spans without six more dots.
    for (let i = 0; i < 3; i++) {
      const edge = axes[i],
        j = i === 2 ? 0 : i + 1,
        k = i === 0 ? 2 : i - 1
      const dist = dz * edge.x - dx * edge.z
      const excess =
        Math.abs(dist) - width[j] * Math.abs(axes[k].y) - width[k] * Math.abs(axes[j].y)
      if (excess <= 0) continue
      const len = Math.sqrt(edge.x * edge.x + edge.z * edge.z)
      if (len < 1e-5 || excess <= (outside + patch) * len) continue
      outside = excess / len - patch
      const scale = (Math.sign(dist) * outside) / len
      set(this.point, -edge.z * scale, 0, edge.x * scale)
    }
    return outside
  }

  // A contact under one end is a fulcrum, not a weld.
  private support(upper: Chunk, lower: Chunk, n: V3, sign: number): void {
    const old = upper.below
    if (upper.support && !old && upper.position.y <= upper.bedY + SKIN) {
      // A parted deck can bridge one remaining truck and the street.
      // Neither toe alone balances it. Remember both for the wake pass.
      if (upper.support === 'terrain' && upper.heavy) {
        const p = upper.position, w = upper.witness, q = lower.position
        if ((w.x - p.x) * (q.x - p.x) + (w.z - p.z) * (q.z - p.z) < 0)
          upper.brace = lower
      } else if (upper.support === 'structure' && lower.sleeping && upper.skin instanceof LiningSkin) {
        // Preserve the live impact arm. This is only a candidate until
        // the sheet stops rocking and the opposing edge still bears.
        upper.flank = lower
        scale(n, sign, upper.flankNormal)
      }
      return
    }
    if (old && !lengthSq(upper.overhang) && upper.position.y <= upper.bedY + SKIN) return
    const gap = set(this.point, 0, 0, 0)
    const patch = SKIN + Math.min(0.045, upper.radius * 0.04, lower.radius * 0.04)
    let outside = this.lever(upper, lower, n, sign, patch, 0)
    if (upper.reach(n) - upper.plumb * Math.abs(n.y) > patch)
      outside = this.lever(upper, upper, n, -sign, patch, outside)
    if (old && upper.position.y <= upper.bedY + SKIN) {
      if (outside > 0 && dot(gap, upper.overhang) < 0) {
        // Opposing end reactions may still both be on one side of the
        // gravity line. In that case the strip rolls about the two piers.
        const line = set(
          this.scratch,
          lower.position.z - old.position.z,
          0,
          old.position.x - lower.position.x,
        )
        const len = length(line)
        const d =
          (upper.position.x - old.position.x) * line.x +
          (upper.position.z - old.position.z) * line.z
        const excess = Math.abs(d) - Math.max(old.reach(line), lower.reach(line)) - patch * len
        if (excess > 0 && len > 1e-5) {
          scale(line, (Math.sign(d) * excess) / (len * len), upper.overhang)
        } else {
          upper.brace = lower
          set(upper.overhang, 0, 0, 0)
        }
        copy(UP, upper.up)
        return
      }
      if (lengthSq(upper.overhang) < outside * outside) return
    }
    if (outside < SKIN && upper.heavy) set(gap, 0, 0, 0)
    upper.bedY = upper.position.y
    upper.below = lower
    upper.brace = null
    upper.support = 'debris'
    upper.grounded = lower.grounded
    copy(gap, upper.overhang)
    scale(n, sign, upper.up)
  }

  // A steep single face cannot carry a load. Two opposed anchored faces can
  // wedge a fragment, or stop it rolling off the end of a bearing. Keep both
  // witnesses so removing either side releases the jam.
  private wedge(a: Chunk, wall: Chunk, n: V3, sign: number): void {
    const base = a.below ?? a.flank
    const flank = a.flankNormal
    const lift = n.y * sign
    if (!base || (!a.below && lift + flank.y < 0.6)) {
      // Parallel vertical walls don't support a piece falling between them.
      if (!base || lift > flank.y) {
        a.flank = wall
        scale(n, sign, flank)
      }
      return
    }
    // The wall must actually oppose the rolling direction (or the other
    // wall's horizontal reaction), not merely have its centre on that side.
    const arm = a.below ? a.overhang : flank
    if (a.brace || (arm.x * n.x + arm.z * n.z) * sign >= 0) return
    const p = a.position
    const dx = base.position.x - p.x,
      dz = base.position.z - p.z
    if (dx * (wall.position.x - p.x) + dz * (wall.position.z - p.z) >= 0) return
    a.below = base
    a.brace = wall
    a.support = 'debris'
    a.grounded = base.grounded || wall.grounded
    a.bedY = p.y
    copy(UP, a.up)
    set(a.overhang, 0, 0, 0)
  }

  private dislodge(target: Chunk, source: Chunk): void {
    this.wake(target)
    target.cause.id = source.cause.id
    target.cause.instigator = source.cause.instigator
  }

  // A sheet or two resting on a floor are not an infinitely deep crash
  // cushion. Send a new hard strike down the *actual* bearing chain. Split
  // bearings and soft material dissipate most of the transmitted work.
  private transmit(upper: Chunk, base: Chunk, speed: number): void {
    while (base.below) {
      speed *= base.brace ? 0.52 : 0.76
      if (speed < 4) return
      base = base.below
    }
    if (base.support !== 'structure' && base.support !== 'terrain') return
    const terrain = base.support === 'terrain'
    speed *= base.material === 'wood' || base.material === 'glass' ? 0.52 : 0.83
    if (speed < 4 || (terrain && upper.mass * speed * speed < 3200)) return
    const p = base.position
    this.impact(
      upper,
      set(this.point, p.x, base.floor, p.z),
      UP,
      speed,
      terrain ? TERRAIN_ID : base.bearingId,
      Infinity,
      false,
    )
  }

  // Once the matrix has cracked, a second distinct blow can grind a
  // spandrel into aggregate. Keep reinforced beams and full slabs intact.
  private friable(a: Chunk, work: number): boolean {
    return a.material === 'glass'
      ? work > 3
      : a.material === 'concrete' && a.mass < 7.8 && work > 12 + 2 * a.mass
  }

  private pair(a: Chunk, b: Chunk): void {
    const n = this.sweep.normal
    const va = dot(a.velocity, n),
      vb = dot(b.velocity, n)
    const closing = vb - va
    // Only a swept arrival can ring a parked bearer. Neither a solver
    // correction nor the transmitted load at the base is a second blow.
    if (
      closing >= 6 &&
      this.sweep.crossed &&
      a.mass >= 2 &&
      b.mass >= 2 &&
      this.world.tick >= this.metalAfter
    ) {
      const work = (0.5 * closing * closing) / (1 / a.mass + 1 / b.mass)
      if (work >= 160 && work > this.metalWork) {
        const r = a.reach(n)
        const t = this.sweep.entry
        const from = lerp3(a.previous, a.position, t, this.point)
        const to = lerp3(b.previous, b.position, t, this.scratch)
        this.ring(a, n, work, lerp3(from, to, r / (r + b.reach(n)), from), b)
      }
    }
    // Separate a swept crossing in full. Limit correction for pre-existing
    // overlap (newly fractured, rotating, or buried in fresh fines); never
    // convert penetration depth into a launch velocity.
    const depth = this.sweep.crossed
      ? this.sweep.depth
      : Math.min(this.sweep.depth, 0.075 + Math.max(0, closing) * STEP)
    this.touching++
    if (a.support) b.constrained = true
    if (b.support) a.constrained = true
    if (Math.abs(n.y) > 0.61) {
      const lower = n.y > 0 ? b : a,
        upper = lower === b ? a : b
      const sign = upper === a ? 1 : -1
      const loaded = upper.heavy
      // A deck tipping on a truck is not a free airborne plate. Let the
      // deck fall, but don't sink it through its supports under the payload.
      const carried = loaded && lower.grounded && lower.heavy
      if (
        lower.support &&
        (carried || !lengthSq(lower.overhang)) &&
        !upper.sleeping &&
        lower.below !== upper &&
        (carried || lengthSq(lower.velocity) < 0.25) &&
        upper.previous.y >= lower.previous.y
      ) {
        // Pass the normal load into a grounded stack, not back into free
        // flight. Dissipate sliding as well as closing speed on landing.
        upper.position.y += depth / Math.abs(n.y)
        let approach = closing
        let resolved = loaded
        if (loaded) {
          const up = scale(n, sign, this.bearingNormal)
          approach = this.land(upper, up, this.contactArm(upper, up), lower)
        } else if (closing > 2 && this.sweep.crossed && upper.material === 'concrete' && !lower.heavy) {
          const up = scale(n, sign, this.bearingNormal)
          const bent = this.bend(upper, up, upper.position.y, lower)
          if (bent !== undefined) {
            approach = bent
            resolved = true
          }
        }
        if (approach > 0) {
          if (approach > 2) {
            let work = resolved ? this.landing.work / upper.mass : 0.5 * closing * closing
            if (lower.crushed && closing > 5) {
              // Charge the reduced-mass share of contact energy to the
              // crushed bearing before passing the remainder down the stack.
              const pressure = (0.55 * work * upper.mass) / (lower.mass + upper.mass)
              if (this.friable(lower, pressure)) {
                work -= (pressure * lower.mass) / upper.mass
                lower.crush(pressure)
                this.wake(lower)
              }
            }
            upper.crush(work)
            if (work > 12.5 && !upper.cooldown) this.transmit(upper, lower, Math.sqrt(2 * work))
          }
          const v = upper.velocity
          const speed = upper === a ? -va : vb
          if (!resolved && speed > 0) {
            madd(v, n, sign * speed, v)
            const friction = closing > 8 ? 0.38 : 0.58
            const drag = Math.min(1, (friction * speed) / Math.max(0.001, length(v)))
            if (lower.sleeping && speed > 2) {
              // A glancing blow can skid a parked support. Transfer only a
              // reduced-mass share of the tangential momentum being removed.
              const share = (drag * upper.mass) / (lower.mass + upper.mass)
              if ((v.x * v.x + v.z * v.z) * share * share > 0.3 ** 2) {
                this.dislodge(lower, upper)
                set(lower.velocity, v.x * share, 0, v.z * share)
              }
            }
            scale(v, 1 - drag, v)
          }
        }
        if (approach >= -0.08 && upper.position.y > lower.position.y) {
          this.support(upper, lower, n, sign)
          if (upper.flank && upper.below) this.wedge(upper, upper.flank, upper.flankNormal, 1)
        }
        return
      }
    }

    const invA = 1 / a.mass,
      invB = 1 / b.mass
    const reduced = 1 / (invA + invB)
    const impulse = closing * reduced
    // A pebble need not wake an entire floor. A sufficiently energetic blow
    // still dislodges a parked base and invalidates its riders' bearings.
    if (a.sleeping && impulse > a.mass * 0.3) this.dislodge(a, b)
    if (b.sleeping && impulse > b.mass * 0.3) this.dislodge(b, a)
    const ma = a.sleeping ? 0 : invA,
      mb = b.sleeping ? 0 : invB
    const inv = a.sleeping || b.sleeping ? 1 / (ma + mb) : reduced
    if (ma) madd(a.position, n, depth * ma * inv, a.position)
    if (mb) madd(b.position, n, -depth * mb * inv, b.position)
    if (n.y >= 0 && b.sleeping && (!a.support || a.below)) this.wedge(a, b, n, 1)
    if (n.y <= 0 && a.sleeping && (!b.support || b.below)) this.wedge(b, a, n, -1)
    if (closing <= 0) return
    if (closing > 2) {
      const work = 0.5 * impulse * closing
      a.crush(work * ma)
      b.crush(work * mb)
    }
    const j = closing * inv
    if (ma) madd(a.velocity, n, ma * j, a.velocity)
    if (mb) madd(b.velocity, n, -mb * j, b.velocity)
    const tangent = sub(b.velocity, a.velocity, this.scratch)
    madd(tangent, n, -dot(tangent, n), tangent)
    const drag = Math.min((0.53 * j) / Math.max(0.001, length(tangent)), inv)
    if (ma) madd(a.velocity, tangent, ma * drag, a.velocity)
    if (mb) madd(b.velocity, tangent, -mb * drag, b.velocity)
  }

  private sortByHeight(): void {
    const count = this.order.length
    if (this.heights.length < count) {
      this.heights = new Float64Array(count * 2)
      this.bounds = new Float64Array(this.heights.length * 6)
    }
    const heights = this.heights
    // A fresh fracture or a stream of falling pieces can cross thousands
    // of neighbours per frame. Bucket those moves in one stable pass. The
    // exact insertion sort below still orders ties and both overflow bins.
    if (this.active >= 256) {
      const bins = this.heightBins,
        src = this.order,
        dst = this.staging
      bins.fill(0)
      dst.length = count
      for (let i = 0; i < count; i++) {
        const bin = clamp(Math.floor(src[i].position.y * 8) + 256, 0, bins.length - 1)
        heights[i] = bin
        bins[bin]++
      }
      let end = 0
      for (let i = 0; i < bins.length; i++) {
        end += bins[i]
        bins[i] = end
      }
      for (let i = count - 1; i >= 0; i--) dst[--bins[heights[i]]] = src[i]
      this.order = dst
      this.staging = src
    }
    const list = this.order
    heights[0] = list[0].position.y
    for (let i = 1; i < list.length; i++) {
      const a = list[i]
      const y = a.position.y
      let j = i
      while (j && heights[j - 1] > y) {
        list[j] = list[j - 1]
        heights[j] = heights[j - 1]
        j--
      }
      if (j !== i) list[j] = a
      heights[j] = y
    }
  }

  // A new fracture often spans hundreds of hash cells before any pieces
  // actually meet. On a small, airborne wave sweep the sorted heights first.
  // One candidate per upper body means no cell-order ties or second bearing;
  // if contested, hand the *entire* solve to the grid before any impulse.
  private isolatedPairs(): boolean {
    const list = this.order,
      top = this.heights,
      pairs = this.links
    let n = 0
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      const lo = a.lo,
        hi = a.hi
      top[i] = i ? Math.max(top[i - 1], hi.y) : hi.y
      let lower = -1
      for (let j = i - 1; j >= 0 && top[j] >= lo.y; j--) {
        const b = list[j]
        if (
          b.hi.y < lo.y ||
          b.hi.x < lo.x ||
          b.lo.x > hi.x ||
          b.hi.z < lo.z ||
          b.lo.z > hi.z
        )
          continue
        if (lower >= 0) return false
        lower = j
      }
      if (lower >= 0) {
        pairs[n++] = i
        pairs[n++] = lower
      }
    }
    for (let i = 0; i < n; i += 2) {
      const a = list[pairs[i]],
        b = list[pairs[i + 1]]
      if (this.sweep.collide(a, b)) this.pair(a, b)
    }
    return true
  }

  private solvePairs(): void {
    // Resolve from the street upward. Most fractured strips cross only
    // one or two 3 m cells on each axis, even in a dense shear plane.
    const list = this.order,
      bounds = this.bounds,
      occupied = this.occupied,
      heads = this.heads
    // Swept bounds are frozen by advance() until the next step. Only a
    // sparse kick needs a pre-pass to find cells reached by live pieces.
    const sparse = this.active * 3 < list.length
    if (sparse) {
      occupied.fill(0)
      for (const a of list) {
        if (a.sleeping) continue
        const right = Math.floor(a.hi.x * PAIR_SCALE),
          far = Math.floor(a.hi.z * PAIR_SCALE)
        for (let x = Math.floor(a.lo.x * PAIR_SCALE); x <= right; x++)
          for (let z = Math.floor(a.lo.z * PAIR_SCALE); z <= far; z++)
            occupied[bucket(x, z)] = 1
      }
    }
    heads.fill(0)
    let links = this.links,
      ceiling = this.ceiling,
      used = 0
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      const k = 6 * i
      // Only earlier members are reachable. Cache their original sweep,
      // not any corrected position or a second copy of the next row.
      const lo = a.lo, hi = a.hi
      const y0 = lo.y, y1 = hi.y
      const x0 = lo.x, x1 = hi.x
      const z0 = lo.z, z1 = hi.z
      a.visited = i
      const left = Math.floor(x0 * PAIR_SCALE),
        right = Math.floor(x1 * PAIR_SCALE)
      const near = Math.floor(z0 * PAIR_SCALE),
        far = Math.floor(z1 * PAIR_SCALE)
      const parked = a.sleeping
      let sleeping = parked
      for (let x = left; x <= right; x++) {
        for (let z = near; z <= far; z++) {
          const cell = bucket(x, z)
          if (sparse && !occupied[cell]) continue
          // After the first column only boxes starting in this column are
          // new; likewise for rows. Walk that subsequence newest first, not
          // every shared cell of a pair of wide plates. A sleeper can wake
          // after skipping a pair, so it still needs the full chain and stamp.
          const base = cell * 4
          const lane = parked ? 0 : (x > left ? 1 : 0) | (z > near ? 2 : 0)
          let node = heads[base + lane]
          while (ceiling[node] >= y0) {
            const link = node * 5,
              idx = links[link + 4],
              j = idx * 6
            node = links[link + lane]
            if (
              bounds[j] < y0 ||
              (sleeping && bounds[j + 5]) ||
              bounds[j + 2] < x0 ||
              bounds[j + 1] > x1 ||
              bounds[j + 4] < z0 ||
              bounds[j + 3] > z1
            )
              continue
            const b = list[idx]
            // Unrelated cells may alias in the hash, even for a single box.
            if (b.visited === i) continue
            b.visited = i
            if (this.sweep.collide(a, b)) {
              this.pair(a, b)
              // Either sleeper can be kicked awake during this very pass.
              sleeping = a.sleeping
              bounds[j + 5] = b.sleeping ? 1 : 0
            } else if (
              // Resolving the first pier can open a sub-millimetre seam
              // over the second. Count that witness within the resting skin,
              // without applying a second separation impulse to the deck.
              !this.sweep.separated &&
              a.below &&
              b.support &&
              lengthSq(a.overhang) > 0 &&
              this.sweep.collide(a, b, SKIN) &&
              this.sweep.normal.y > 0.61
            )
              this.support(a, b, this.sweep.normal, 1)
          }
          const entry = ++used * 5
          if (entry === links.length) {
            this.links = new Int32Array(links.length * 2)
            this.links.set(links)
            links = this.links
            this.ceiling = new Float64Array(ceiling.length * 2)
            this.ceiling.set(ceiling)
            ceiling = this.ceiling
          }
          // The full-chain maximum also bounds every filtered suffix.
          const head = heads[base]
          ceiling[used] = Math.max(y1, ceiling[head])
          links[entry + 4] = i
          links[entry] = head
          heads[base] = used
          if (x === left) {
            links[entry + 1] = heads[base + 1]
            heads[base + 1] = used
          }
          if (z === near) {
            links[entry + 2] = heads[base + 2]
            heads[base + 2] = used
            if (x === left) {
              links[entry + 3] = heads[base + 3]
              heads[base + 3] = used
            }
          }
        }
      }
      bounds[k] = y1
      bounds[k + 1] = x0
      bounds[k + 2] = x1
      bounds[k + 3] = z0
      bounds[k + 4] = z1
      bounds[k + 5] = sleeping ? 1 : 0
    }
  }

  // Most aggregate stays near the shoe. A small, mass-accounted spray runs
  // ahead of a sliding impact, or out either side of a vertical one. Spread
  // it in progressively smaller parcels, not a second ring of full posts.
  private scatter(a: Chunk, tonnes: number, bits: number): number {
    const speed = Math.sqrt(2 * a.work)
    const terrain = this.world.terrain
    // A pane's entire charge fits in one graded parcel. Give it the same
    // shear drift and trough search, without another ring of pin-size loads.
    if (tonnes <= 0.4) return deposit(terrain, a.position, tonnes, a.id, a.shearX, a.shearZ, speed)
    const slide = Math.sqrt(a.shearX ** 2 + a.shearZ ** 2)
    const spray = tonnes * Math.min(0.14, speed * 0.007 + slide * 0.004)
    if (spray < 0.015) return deposit(terrain, a.position, tonnes, a.id, a.shearX, a.shearZ, speed)
    const sliding = slide > Math.max(1, speed * 0.14)
    const yaw = sliding ? Math.atan2(a.shearZ, a.shearX) : (bits >>> 16) * 0.000095874
    // Loose chips skip along the tangent while the crush vents across it.
    // A narrow end of one fan should not set the outline of the entire heap.
    // In the fan the smaller parcels lose less horizontal speed at
    // first bounce. Their range still comes from the impact, not tower size.
    const run = Math.min(45, 2 + (0.79 * speed ** 2 + 0.57 * slide ** 2) / GRAVITY)
    const count = Math.min(18, Math.ceil(spray / 0.135))
    let moved = 0
    for (let i = 0; i < count; i++) {
      bits = hash32(bits + 1)
      const t = (i + (bits & 255) / 255) / count
      const angle = yaw + ((bits >>> 8) / 0x1000000 - 0.5) * (sliding ? 3.54 : 6.28)
      const dx = Math.cos(angle),
        dz = Math.sin(angle)
      const r = run * (0.13 + 0.55 * t + 0.32 * t * t)
      const parcel = (spray / count) * (1.74 - (1.48 * (i + 0.5)) / count)
      // A heavier chip leads a short trail of powder. Rejected off-map
      // tonnes return to the contact patch, never to a second rigid body.
      const trail = r > 6 && parcel > 0.035 ? parcel * 0.28 : 0
      const x = a.position.x + dx * r,
        z = a.position.z + dz * r
      moved += terrain.transferRubble(x, z, parcel - trail)
      if (trail) moved += terrain.transferRubble(x - dx * 1.8, z - dz * 1.8, trail)
    }
    return moved + deposit(terrain, a.position, tonnes - moved, a.id, a.shearX, a.shearZ, speed)
  }

  // Split only after all pairs have seen the original continuous sweep.
  // Partitioning the rigid velocity field preserves angular momentum about
  // any origin, including the orbital part of each piece's new inertia.
  private cleave(a: Chunk, cut: NonNullable<Chunk['cut']>): void {
    const { along, offset, opening } = cut
    const axis = a.axes[along === 'x' ? 0 : 2]
    const left = a.half[along] + offset, right = a.half[along] - offset
    const t = right / a.size[along]
    const spall = this.spall
    copy(a.size, spall.size)[along] = right
    spall.mass = a.mass * t
    spall.rotation = a.rotation
    spall.cause = a.cause
    spall.spin = a.spin
    const sweep = cross(a.spin, axis, this.shear)
    madd(a.position, axis, left / 2, spall.position)
    madd(a.velocity, sweep, left / 2, spall.velocity)
    const child = this.create(spall)
    madd(a.position, axis, -right / 2, a.position)
    copy(a.position, a.previous)
    madd(a.velocity, sweep, -right / 2, a.velocity)
    a.size[along] = left
    a.mass -= child.mass
    a.fit()
    // Equal and opposite impulses a quarter depth from the midplane.
    // Each span >= 5/3 thickness, so spin costs less than translation.
    // Reduced mass <= a quarter of total mass, bounding the energy return.
    const hinge = cross(axis, a.axes[1], this.torque)
    const speed = Math.abs(opening)
    madd(a.velocity, axis, -speed * t, a.velocity)
    madd(child.velocity, axis, speed * (1 - t), child.velocity)
    const h = a.size.y
    madd(a.spin, hinge, (3 * h * opening * t) / (left * left + h * h), a.spin)
    madd(child.spin, hinge, (-3 * h * opening * (1 - t)) / (right * right + h * h), child.spin)
    child.cooldown = a.cooldown
    child.crushed = a.crushed = true
    // Both moulds must use the original pour, not the new child's ID.
    // The cut already belongs to this contact; neither body owns the other.
    child.fracture = a.fracture
    child.seam = a.seam = cut
    a.cut = undefined
    a.work = a.quiet = 0
    a.support = a.below = a.brace = a.flank = null
    a.grounded = false
  }

  // Specific closing work is recorded in kJ/t while tumbling. Dust and
  // aggregate only enter the mobile heightfield on a ground-connected path;
  // a ledge or another airborne slab can't deposit material on the street.
  private compact(a: Chunk): void {
    const secondary = a.crushed
    a.crushed = true
    if (a.buoyancy || a.material === 'steel' || a.material === 'wood') return
    const bits = hash32(a.id ^ this.world.options.seed)
    const grain = (bits & 255) / 255
    const severity = a.work / (a.work + 22)
    const s = a.size,
      mass = a.mass
    const wide = Math.max(s.x, s.z),
      short = Math.min(s.x, s.z)
    const deck = a.material === 'concrete' && short > 1.8 && wide > 2.6 && s.y < short
    const pier = s.y > 2 * wide
    const intact = ((bits >>> 8) & 7) === 0
    const large = deck && ((bits >>> 8) & 15) < 4
    // For a given mass, flexural resistance scales as (thickness/span)^2.
    // A thin bay pancakes where a ribbed strip survives as a long slab.
    // Edge-first impacts also split through the weaker unconfined face.
    const flex = deck && a.work * wide * wide > s.y * s.y * (665 + 2275 * grain)
    const shattered =
      a.material === 'concrete' &&
      !intact &&
      (deck
        ? !large && (flex || (Math.abs(a.axes[1].y) < 0.81 && a.work > 40 + grain * 110))
        : mass <= 7.8 && a.radius < 2.2 && a.work > (mass < 1.7 ? 4 + grain * 9 : 10 + grain * 24))
    let fraction: number
    if (secondary || shattered || (a.radius < 0.5 && mass < 0.16)) fraction = 1
    else if (a.material === 'glass')
      fraction = a.work > (intact ? 68 : 2 + 5 * grain) ? 1 : 0.38 + severity * 0.38
    else if (large) fraction = 0.26 + 0.21 * severity + 0.08 * grain
    else if (deck) fraction = 0.68 + 0.16 * severity + 0.11 * grain
    else if (pier && intact) fraction = 0.17 + 0.22 * severity
    else if (pier) fraction = 0.31 + 0.33 * severity + 0.19 * grain
    else fraction = 0.19 + 0.35 * severity + 0.18 * grain

    const moved = this.scatter(a, mass * fraction, bits)
    if (!moved) return
    const retained = mass - moved
    if (retained <= 1e-8) {
      if (a.scorchedSkin) this.unburned--
      a.mass = 0
      this.active--
      return
    }
    // Preserve section thickness and retained volume. Most plates lose a
    // corner on both axes; only a few peel into full-length edge strips.
    const strip = large && retained > 8 && a.work > 75 && ((bits >>> 13) & 7) < 3
    const chip = strip
      ? Math.min(retained * 0.26, 1.9 + 3.3 * grain)
      : deck && severity > 0.32 && ((bits >>> 13) & 7) < (a.work > 90 ? 3 : 1)
        ? Math.min(retained * 0.26, 0.18 + 1.32 * grain)
        : 0
    const volume = s.x * s.y * s.z
    a.mass = retained - chip
    const keep = a.mass / mass
    if (deck) {
      const cut = ((bits >>> 16) & 255) / 255
      const along = large
        ? Math.max(keep, 0.83 + 0.17 * cut)
        : Math.min(1, Math.sqrt(keep) * (1 + cut * cut * 0.89))
      const alongX = large ? s.x >= s.z : bits & 0x1000
      s.x *= alongX ? along : keep / along
      s.z *= alongX ? keep / along : along
      axisAngle(UP, ((bits >>> 24) / 255 - 0.5) * (large ? 0.32 : 1.26), this.turn)
      normalizeQuat(quatMul(a.rotation, this.turn, a.rotation), a.rotation)
    } else if (pier) {
      // Lose some cover down the post as well as concrete at the ends.
      const cover = Math.pow(keep, intact ? 0.29 : 0.16)
      s.x *= cover
      s.z *= cover
      s.y *= keep / (cover * cover)
    } else {
      scale(s, Math.cbrt(keep), s)
    }
    a.fit()
    scale(a.spin, 0.42, a.spin)
    if (chip > 0) {
      // An independently collidable spall. Split around the old centre of
      // mass and spend a small fraction of the dissipated energy laterally.
      const side = a.axes[s.x > s.z ? 0 : 2]
      const n = set(this.normal, -side.z, 0, side.x)
      if (lengthSq(n) < 1e-6) set(n, 1, 0, 0)
      normalize(n, n)
      const shear = n.x * a.shearX + n.z * a.shearZ
      if (Math.abs(shear) > 1 ? shear < 0 : bits & 0x2000) scale(n, -1, n)
      const d = Math.cbrt((volume * chip) / mass)
      // The broken lip runs out in the impact direction. Spend a bounded
      // share of the incident work, closing momentum against the remnant.
      const slide = Math.hypot(a.shearX, a.shearZ)
      if (slide > 2) {
        n.x += (1.18 * a.shearX) / slide
        n.z += (1.18 * a.shearZ) / slide
        normalize(n, n)
      }
      const distance = a.reach(n) + 0.78 * d + SKIN
      const t = chip / retained
      const loft = 0.39 + 0.38 * ((bits >>> 24) / 255)
      // A torn edge can skip a lane before it lands. The counter-moving
      // pair may spend at most 12% of the incident work on this launch.
      const speed = Math.min(
        25,
        Math.sqrt(a.work) * ((strip ? 1.42 : 0.85) + 0.5 * grain),
        Math.sqrt((0.24 * a.work * mass) / (chip * (1 - t) * (1 + loft * loft))),
      )
      const spall = this.spall
      spall.mass = chip
      if (strip) {
        // Keep section depth and concrete volume on the long shear face.
        const span = Math.min(wide, 2.65 * d)
        const breadth = (d * d * d) / (span * s.y)
        set(spall.size, s.x > s.z ? span : breadth, s.y, s.x > s.z ? breadth : span)
      } else set(spall.size, d * 1.6, d * 0.625, d)
      madd(a.position, n, distance * (1 - t), spall.position)
      madd(a.velocity, n, speed * (1 - t), spall.velocity)
      spall.rotation = a.rotation
      spall.spin = a.spin
      spall.cause = a.cause
      // A launched edge chip still has to land. It is too small to shear
      // off another deck, but can itself shatter into the mobile bed.
      const child = this.create(spall)
      const lift = speed * loft
      const floor = this.world.terrain.height(child.position.x, child.position.z)
      child.position.y = Math.max(floor + child.plumb, child.position.y)
      copy(child.position, child.previous)
      child.velocity.y += lift * (1 - t)
      const spin = Math.min(5, (0.14 * speed) / d)
      child.spin.x += spin * n.z
      child.spin.z -= spin * n.x
      madd(a.position, n, -distance * t, a.position)
      madd(a.velocity, n, -speed * t, a.velocity)
      a.velocity.y -= lift * t
    }
    // Both the contact geometry and the supporting ground have changed.
    // Reacquire actual bearings next tick, never freeze at the old height.
    a.support = a.below = a.brace = null
    a.quiet = 0
  }

  private settle(a: Chunk): void {
    if (a.grounded && (a.crushed ? this.friable(a, a.work) : a.work >= 2 || a.quiet >= 4)) {
      this.compact(a)
      a.work = 0
      if (!a.support || !a.mass) return
    }
    const v = a.velocity,
      n = a.up
    const away = dot(v, n)
    if (away > 0.08) {
      a.quiet = 0
      return
    }
    const loaded = a.heavy && (a.support === 'terrain' || a.support === 'structure' || !!a.below)
    const pivot = loaded && !a.brace && lengthSq(cross(a.arm, n, this.torque)) > SKIN * SKIN
    if (!pivot) madd(v, n, -away, v)
    const arm = a.overhang
    if (!pivot && lengthSq(arm) > 0) {
      // Unbalanced weight rolls the fragment over the edge. Limit tangential
      // movement to that of the rolling contact; no rebound from gravity.
      if (loaded) {
        const lever = set(this.torque, arm.z, 0, -arm.x)
        // On a rolling edge the gravity component along the tangent has
        // already paid for the roll through friction. Only tip endwise.
        if (a.lading === 'tank') madd(lever, a.axes[2], -dot(lever, a.axes[2]), lever)
        const turn = a.angular(lever, this.twist)
        const reaction = a.gravity * STEP / (1 + dot(lever, turn))
        madd(a.spin, turn, reaction, a.spin)
        a.quiet = 0
        return
      }
      const moment = (a.gravity * STEP) / (0.4 * a.radius * a.radius + lengthSq(arm))
      scale(a.spin, 0.91, a.spin)
      a.spin.x += arm.z * moment
      a.spin.z -= arm.x * moment
      scale(v, 0.94, v)
      madd(v, arm, moment * a.plumb * 0.45, v)
      a.quiet = 0
      return
    }
    const onBed = a.support === 'terrain' || a.support === 'structure'
    if (loaded) {
      // Only the rolling moment resists no-slip travel. The much larger
      // sliding coefficient above is spent once, not again at settlement.
      const axis = a.axes[2]
      if (a.rollArm(n)) {
        const roll = dot(a.spin, axis)
        scale(a.spin, 0.72, a.spin)
        madd(a.spin, axis, 0.28 * roll, a.spin)
      } else if (a.material === 'wood' && !a.brace && Math.abs(a.axes[1].y) > 0.66) {
        // The end grain can resist rocking only across the width of the
        // foot. Bound the moment by weight × half-width, I_end/m = L²/3.
        const h = a.half
        const limit = Math.min(h.x, h.z) * a.gravity * STEP / (4 * h.y * h.y / 3)
        scale(a.spin, pivot ? 0.995 : Math.max(0, 1 - limit / Math.max(1e-6, length(a.spin))), a.spin)
      } else {
        scale(a.spin, pivot ? 0.985 : a.brace ? 0.3 : 0.68, a.spin)
      }
    } else this.bed(a, n, onBed)
    const slip = lengthSq(v)
    const rolling = lengthSq(a.spin) * a.radius * a.radius
    const travel = distanceSq(a.position, a.previous)
    if (slip + rolling > 0.11 ** 2 || travel > (0.19 * STEP) ** 2 || (!onBed && !a.below)) {
      a.quiet = 0
      return
    }
    this.park(a, slip, rolling, travel)
  }

  private bed(a: Chunk, n: V3, onBed: boolean): void {
    const v = a.velocity
    const speed = length(v)
    scale(v, Math.max(0, 0.93 - (0.73 * a.gravity * STEP) / Math.max(speed, 0.001)), v)
    const tilt = a.support === 'terrain' ? a.seat : this.scratch
    let turn = 0
    if (onBed && !a.constrained && a.gravity > 0) {
      if (a.support === 'structure') {
        const axis = a.axes[a.bearingFace(n)]
        cross(axis, n, tilt)
        if (dot(axis, n) < 0) scale(tilt, -1, tilt)
      }
      const error = length(tilt)
      if (error > 0) {
        // A tilt is a direction, not a motor. Measure how far the centre
        // can fall per radian about the bearing. The toe also travels along
        // the bank: if that would lift the load, static contact opposes it.
        let lever = a.radius
        if (a.support === 'terrain') {
          const w = a.witness
          const x = tilt.x / error,
            z = tilt.z / error
          const angle = SKIN / a.radius
          const run = (w.y - a.bedY) * angle
          const bed = this.world.terrain.height(w.x - z * run, w.z + x * run)
          lever = z * (w.x - a.position.x) - x * (w.z - a.position.z) + (w.y - bed) / angle
        }
        if (lever > 0) {
          // Weight about the pivot, with the parallel-axis term. As with
          // overhangs, only one step of gravity can supply angular impulse.
          const moment = (a.gravity * STEP * lever) / (0.4 * a.radius * a.radius + lever * lever)
          turn = Math.min(moment / error, 2.7)
        }
      }
    }
    scale(a.spin, turn && dot(a.spin, tilt) > 0 ? 0.84 : 0.61, a.spin)
    if (turn) madd(a.spin, tilt, turn, a.spin)
  }

  private park(a: Chunk, slip: number, rolling: number, travel: number): void {
    const v = a.velocity
    // Static friction has actually arrested this load. Solver corrections
    // can still carry a motionless body along a slope or a shifting stack;
    // require near-zero travel as well as quiet linear and angular speeds.
    const locked = slip < 0.006 ** 2 && rolling < 0.025 ** 2 && travel < (0.025 * STEP) ** 2
    if (
      ++a.quiet < (locked ? LOCKED_TICKS : SLEEP_TICKS) ||
      slip > 0.035 ** 2 ||
      travel > (0.08 * STEP) ** 2 ||
      (a.below && !a.below.sleeping) ||
      (a.brace && !a.brace.sleeping)
    )
      return
    // Pair corrections later in the pass may have displaced either witness.
    // Do not sleep on a contact that only existed at the start of the sweep.
    if (a.below) {
      if (!this.bears(a, a.below)) return
      if (a.brace) {
        const lift = this.sweep.normal.y
        if (!this.bears(a, a.brace) || lift + this.sweep.normal.y < 0.6) return
      }
    } else {
      const p = a.position
      if (a.support === 'structure' && a.flank?.sleeping && a.skin instanceof LiningSkin) {
        const r = this.contactArm(a, UP), q = a.flank.position
        if (r.x * (q.x - p.x) + r.z * (q.z - p.z) < 0) a.brace = a.flank
      }
      if (a.brace && !this.bears(a, a.brace)) return
      if (a.support === 'terrain') a.floor = this.world.terrain.height(p.x, p.z)
      const height = a.support === 'terrain' ? this.groundContact(a, a.floor) : this.deckSeat(a)
      // Irregular undersides bed slightly into loose fill, never into air.
      const bedding =
        a.grounded && this.world.terrain.surface(p.x, p.z) === 'rubble'
          ? Math.min(0.06, 0.1 * a.extent.y)
          : SKIN
      if (p.y > height + SKIN || p.y < height - bedding) return
      a.bedY = height
    }
    set(v, 0, 0, 0)
    set(a.spin, 0, 0, 0)
    copy(a.position, a.previous)
    a.bounds()
    a.sleeping = true
    this.sleepers.push(a)
    this.dirty = a.page.dirty = true
    this.active--
  }

  private bears(upper: Chunk, lower: Chunk): boolean {
    // A contact patch can open by a skin while a second bearing is solved.
    // The allowance applies on both sides of zero, not to deep overlaps.
    return (
      this.sweep.collide(upper, lower, SKIN) &&
      this.sweep.normal.y >= (upper.brace ? 0 : 0.6) &&
      this.sweep.depth <= 2 * SKIN
    )
  }

  step(): void {
    this.touching = this.nImpacts = 0
    const terrain = this.world.terrain
    const field = terrain instanceof CraterField ? terrain : null
    const tide = this.world.hydraulics?.high ?? field?.waterCeiling ?? Infinity
    const bed = field?.groundCeiling ?? Infinity
    const spout = this.world.spout
    // Sample a rotating window before the support pass. Only unburdened
    // pieces can break away; leave room in the solver for new fractures.
    const n = this.sleepers.length
    if (spout && spout.speed > 0 && n) {
      let wakes = Math.min(4, 192 - this.active)
      const start = (this.world.tick * 32) % n
      for (let i = 0; i < Math.min(32, n) && wakes > 0; i++) {
        const a = this.sleepers[(start + i) % n]
        if (a.sleeping && this.wind.apply(a, this.world, spout, tide, bed, 1)) {
          this.wake(a)
          wakes--
        }
      }
    }
    // Sleep order is a topological order: both bearings park before a rider.
    // Height order is not, e.g. a short strip wedged against a tall wall.
    let parked = 0
    for (let i = 0; i < this.sleepers.length; i++) {
      const a = this.sleepers[i]
      if (a.sleeping) this.checkSupport(a, field)
      if (a.sleeping) this.sleepers[parked++] = a
    }
    this.sleepers.length = parked
    if (field) this.bedRevision = field.bedRevision
    // The disturbed water can outlast the last awake piece. Keep no
    // dependency on the body, which may already have been recycled.
    if (this.world.tick >= this.returnAt) {
      const load = Math.sqrt(this.displacement / 780)
      this.world.effects.sound('backrush', this.splashAt, 0.19 + 0.55 * load, 1.09 - 0.16 * load)
      this.returnAt = Infinity
      this.displacement = 0
    }
    if (!this.active) {
      this.snags.remember()
      return
    }
    this.indexed = this.active >= 192
    if (this.indexed) this.solids.build(this.world, this.order)
    // No terrain transfer occurs between integration and pair resolution.
    const period = spout ? Math.min(6, Math.ceil(this.active / 48)) : 1
    for (let i = 0; i < this.order.length; i++) {
      const a = this.order[i]
      if (a.sleeping) continue
      copy(a.position, a.previous)
      if (spout) this.wind.apply(a, this.world, spout, tide, bed, period)
      a.snag?.drive(a)
      this.advance(a, tide, bed)
      a.bounds()
    }
    this.snags.remember()
    this.rayExtent = -1
    const advancing = this.active
    if (this.order.length > 1) {
      this.sortByHeight()
      if (advancing !== this.order.length || advancing > PAGE_SIZE || !this.isolatedPairs())
        this.solvePairs()
    }
    // A late contact can kick a parked pier out during this very solve.
    if (this.active > advancing) {
      for (let i = 0; i < parked; i++) {
        const a = this.sleepers[i]
        if (a.sleeping && ((a.below && !a.below.sleeping) || (a.brace && !a.brace.sleeping)))
          this.wake(a)
      }
    }
    const count = this.order.length
    let removed = false
    for (let i = 0; i < count; i++) {
      const a = this.order[i]
      if (a.sleeping) continue
      if (a.cut) {
        this.cleave(a, a.cut)
        continue
      }
      if (!a.support) {
        a.quiet = 0
        continue
      }
      a.snag?.release(a)
      this.settle(a)
      if (!a.mass) removed = true
    }
    if (removed) {
      let keep = 0
      for (let i = 0; i < this.count; i++) {
        const a = this.pieces[i]
        if (a.mass > 0) this.pieces[keep++] = a
        else this.free.push(a)
      }
      this.pieces.length = keep
      keep = 0
      for (let i = 0; i < this.order.length; i++) {
        const a = this.order[i]
        if (a.mass > 0) this.order[keep++] = a
      }
      this.order.length = keep
    }
    if (this.nImpacts || this.metalWork || this.displacement) this.flush()
  }

  draw(frame: DrawFrame): void {
    if (this.frame !== frame) {
      this.frame = frame
      this.registered = 0
    }
    // The shared dynamic stream has no mesh binding. Keep one equivalent
    // stream for all moving shard kits, and a matching one per parked page.
    while (this.count && this.registered < this.parked.length) {
      const page = this.parked[this.registered++]
      frame.retained.push(page, page.shards)
      if (page.lights) frame.retained.push(page.lights)
      if (page.palms) frame.retained.push(page.palms)
      if (this.registered === 1) {
        frame.retained.push(this.moving)
        if (this.lights) frame.retained.push(this.lights)
        if (this.palms) frame.retained.push(this.palms)
      }
    }
    this.moving.clear()
    this.lights?.clear()
    this.palms?.clear()
    if (!this.active && !this.dirty) return
    if (this.dirty) {
      for (const page of this.parked) {
        if (!page.dirty) continue
        page.clear()
        page.shards.clear()
        page.lights?.clear()
        page.palms?.clear()
      }
    }
    for (let i = 0; i < this.count; i++) {
      const a = this.pieces[i]
      if (a.sleeping && !a.page.dirty) continue
      const skin = this.skin(a)
      const batch = skin.mesh
        ? a.sleeping
          ? a.page.shards
          : this.moving
        : a.sleeping
          ? a.page
          : frame.dynamic
      batch.appendTransformed(skin, a.position, a.rotation, a.first, a.records)
      if (a.material === 'glass' && !a.skin) {
        let lights = a.sleeping ? a.page.lights : this.lights
        if (!lights) {
          lights = new Batch(8, looseLight)
          // The sun map stores only solid blockers. Keep the shoe's
          // shadow above, but admit sunlight through the free sheet.
          lights.castShadow = false
          if (a.sleeping) a.page.lights = lights
          else this.lights = lights
          frame.retained.push(lights)
        }
        const { x, y, z } = a.size, p = a.position
        const flip = !a.records && (hash32(a.id ^ this.world.options.seed) & 8)
        const turn = x > z ? flip ? reverseLight : null : flip ? reverseReturn : returnLight
        lights.shape(Shape.Mesh, p.x, p.y, p.z, Math.max(x, z), y, Math.min(x, z),
          a.fracture ?? 0x436477, Material.Glass,
          turn ? quatMul(a.rotation, turn, lightTurn) : a.rotation)
      } else if (a.material === 'wood' && skin instanceof PalmHead) {
        let palms = a.sleeping ? a.page.palms : this.palms
        if (!palms) {
          palms = new Batch(4, skin.fronds.mesh)
          if (a.sleeping) a.page.palms = palms
          else this.palms = palms
          frame.retained.push(palms)
        }
        palms.appendTransformed(skin.fronds, a.position, a.rotation)
      }
    }
    if (this.dirty) for (const page of this.parked) page.dirty = false
    this.dirty = false
  }
}
