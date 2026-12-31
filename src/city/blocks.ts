import { axisAngle, quat, quatMul, rng, TAU, v3, yawQuat } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { TerrainGrid } from '../core/scene'
import { BAY } from '../core/world'
import { fixture } from './dressing'
import type { Fixture } from './dressing'
import type { Plan } from './plan'
import type { Gardens } from './streets'

const bronze = 0x464439
const enamel = 0xf3e9ce
const teak = 0x995737
const zinc = 0xb3b4aa
const warm = 0xffcb86
const canvas = {
  lido: [0xbc4d33, 0xe4a454, 0x367372, 0xf2d4a1, 0x973d30],
  crown: [0x2d4550, 0x45665a, 0xc2995d, 0x794538, 0xeadab6],
  sable: [0xb75432, 0xdb9238, 0x51615c, 0x294a60, 0x987657],
}
const sides = [-1, 1]
const pitchAngle = 0.22
const fold = axisAngle(v3(1, 0, 0), pitchAngle)
const produce = [0xd8572e, 0xe6a23e, 0x719041, 0x873e4c, 0xb4bf56]
const flyStep = 0.24
const axle = axisAngle(v3(1, 0, 0), Math.PI / 2)

// One occupancy bit per terrain quad. Reserve whole touched cells, including
// oblique corners. A dry centre alone would permit feet on the bank slope.
class Ground {
  private readonly used: Uint8Array
  private readonly cells: number[] = []

  constructor(
    private readonly plan: Plan,
    private readonly grid: TerrainGrid,
    prior: Fixture[],
  ) {
    this.used = new Uint8Array(grid.heights.length)
    this.reserve(plan.spawn.x, plan.spawn.z, 10.5)
    // Reserve actual posts, not the broad-phase sphere of each overhead
    // signal arm. Otherwise a 14 m stretch of verge goes bare at every pole.
    for (const item of prior) {
      for (const { batch, first, count } of item.parts) {
        const d = batch.data
        for (let i = first * batch.stride; i < (first + count) * batch.stride; i += batch.stride) {
          if (d[i + 1] - d[i + 5] * 0.5 > 1) continue
          this.reserve(d[i], d[i + 2], Math.hypot(d[i + 4], d[i + 6]) * 0.5 + 0.72)
        }
      }
    }
  }

  private reserve(x: number, z: number, radius: number): void {
    const { grid } = this
    const left = Math.floor((x - radius - grid.x) / grid.step)
    const right = Math.floor((x + radius - grid.x) / grid.step)
    const top = Math.floor((z - radius - grid.z) / grid.step)
    const bottom = Math.floor((z + radius - grid.z) / grid.step)
    for (let j = top; j <= bottom; j++)
      this.used.fill(1, j * grid.cols + left, j * grid.cols + right + 1)
  }

  // A dropped kerb leads to a resurfaced strip through the original lot.
  // Keep both its concrete truck pad and its asphalt hotel drive unoccupied.
  private driveway(k: number): boolean {
    const { grid } = this
    const mat = grid.material[k]
    if (mat !== Material.Road && mat !== Material.Concrete) return false
    const x = grid.x + (k % grid.cols) * grid.step
    const z = grid.z + Math.floor(k / grid.cols) * grid.step
    const original = this.plan.shore(x, z)
    return mat === Material.Road ? original === 'paving' : original === 'asphalt'
  }

  // Look for the actual change of surfacing at a sill, not the painted
  // carriageway beyond it. The centre of a dropped kerb may be off axis.
  access(x: number, z: number): boolean {
    const g = this.grid
    const i = Math.round((x - g.x) / g.step),
      j = Math.round((z - g.z) / g.step)
    return this.driveway(j * g.cols + i) && !this.plan.onRoad(x, z, g.step)
  }

  // Last pass only. Work on existing hardstanding, never pave over a verge.
  // Leave two extra courses at the bank, bridge grade or dry-dock shoulder
  // for the coping, fenders and access to the water.
  pitch(x: number, z: number, yaw: number, rank: boolean): boolean {
    const g = this.grid
    const width = rank ? 6.1 : 3.8,
      depth = rank ? 2.4 : 2
    const r = Math.hypot(width, depth) / 2
    const left = Math.floor((x - r - g.x) / g.step),
      right = Math.ceil((x + r - g.x) / g.step)
    const top = Math.floor((z - r - g.z) / g.step),
      bottom = Math.ceil((z + r - g.z) / g.step)
    for (let j = top - 2; j <= bottom + 2; j++) {
      for (let i = left - 2; i <= right + 2; i++) {
        const k = j * g.cols + i
        if (g.heights[k] !== 0 || g.dry?.[k]) return false
        if (i < left || i > right || j < top || j > bottom) continue
        const mat = g.material[k]
        if (mat !== Material.Concrete && (rank || mat !== Material.Road)) return false
      }
    }
    if (!this.claim(x, z, yaw, width, depth, 2.5)) return false
    // One dispatch point serves neighbouring doors on the same block.
    this.reserve(x, z, rank ? 37 : 23)
    return true
  }

  claim(x: number, z: number, yaw: number, width: number, depth: number, walk = 1.6): boolean {
    const { grid, cells, used, plan } = this
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    // Cover a long narrow piece with short circumscribed discs so it fits
    // alongside a kerb without crossing a perpendicular or oblique road.
    const n = Math.ceil(width / 2),
      dx = width / n
    const pad = Math.hypot(dx, depth) * 0.5 + 0.12
    for (let i = 0; i < n; i++) {
      const u = (i + 0.5) * dx - width / 2
      const px = x + u * c,
        pz = z + u * s
      // Keep a clear walking line even under the shade of a mature canopy.
      if (plan.onRoad(px, pz, pad + walk) || !plan.clear(px, pz, pad)) return false
    }
    const rx = (Math.abs(c) * width + Math.abs(s) * depth) / 2
    const rz = (Math.abs(s) * width + Math.abs(c) * depth) / 2
    const left = Math.floor((x - rx - grid.x) / grid.step)
    const right = Math.floor((x + rx - grid.x) / grid.step)
    const top = Math.floor((z - rz - grid.z) / grid.step)
    const bottom = Math.floor((z + rz - grid.z) / grid.step)
    const half = (Math.abs(c) + Math.abs(s)) * grid.step * 0.5
    cells.length = 0
    for (let j = top; j <= bottom; j++) {
      const b = grid.z + (j + 0.5) * grid.step - z
      for (let i = left; i <= right; i++) {
        const a = grid.x + (i + 0.5) * grid.step - x
        if (
          Math.abs(a * c + b * s) > width / 2 + half ||
          Math.abs(b * c - a * s) > depth / 2 + half
        )
          continue
        const k = j * grid.cols + i,
          h = grid.heights
        // A rigid kerb prop has no graded footing. Exclude both the shore
        // and the bank where a road rises onto a bridge.
        if (
          used[k] ||
          h[k] !== 0 ||
          h[k + 1] !== 0 ||
          h[k + grid.cols] !== 0 ||
          h[k + grid.cols + 1] !== 0 ||
          this.driveway(k) ||
          this.driveway(k + 1) ||
          this.driveway(k + grid.cols) ||
          this.driveway(k + grid.cols + 1)
        )
          return false
        cells.push(k)
      }
    }
    for (const cell of cells) used[cell] = 1
    return true
  }

  // Park strips are soil, not a rigid green slab left bridging a crater.
  lawn(x: number, z: number, yaw: number, rx: number, rz: number): void {
    const { grid, plan } = this
    const c = Math.cos(yaw),
      s = Math.sin(yaw),
      radius = Math.max(rx, rz)
    const left = Math.ceil((x - radius - grid.x) / grid.step)
    const right = Math.floor((x + radius - grid.x) / grid.step)
    const top = Math.ceil((z - radius - grid.z) / grid.step)
    const bottom = Math.floor((z + radius - grid.z) / grid.step)
    for (let j = top; j <= bottom; j++) {
      const pz = grid.z + j * grid.step,
        dz = pz - z
      for (let i = left; i <= right; i++) {
        const px = grid.x + i * grid.step,
          dx = px - x
        const u = (dx * c + dz * s) / rx,
          v = (dz * c - dx * s) / rz
        if (u * u + v * v > 1) continue
        const k = j * grid.cols + i
        if (
          (grid.material[k] === Material.Concrete || grid.material[k] === Material.Earth) &&
          plan.clear(px, pz, 2.25) &&
          !this.driveway(k)
        )
          grid.material[k] = Material.Leaf
      }
    }
  }
}

// Draw directly into world-space ranges. Local +Z is the serving side or
// kerb; a complete counter, parasol or trellis has its own bearing members.
class Furniture {
  readonly batch = new Batch(8192)
  private first = 0
  private readonly turn = quat()
  private readonly slope = quat()
  private readonly hem = quat()
  private readonly reverse = quat()
  private x = 0
  private z = 0
  private c = 1
  private s = 0
  private readonly swatches: number[]
  private readonly light: number
  private readonly frame: number

  constructor(
    p: Plan,
    private readonly gardens: Gardens,
    private readonly random: () => number,
  ) {
    this.swatches = canvas[p.options.district]
    this.frame = p.options.district === 'crown' ? 0x333e43 : 0x55605b
    const sky = p.options.light
    this.light = sky === 'night' ? 3.5 : sky === 'sunset' ? 1.1 : sky === 'storm' ? 0.62 : 0.08
  }

  at(x: number, z: number, yaw: number): void {
    this.x = x
    this.z = z
    this.c = Math.cos(yaw)
    this.s = Math.sin(yaw)
    yawQuat(yaw, this.turn)
    yawQuat(yaw + Math.PI, this.reverse)
    quatMul(this.turn, fold, this.slope)
  }

  color(): number {
    return this.swatches[Math.floor(this.random() * this.swatches.length)]
  }

  private part(
    u: number,
    y: number,
    v: number,
    w: number,
    h: number,
    d: number,
    color: number,
    material: Material,
    shape = Shape.Box,
    emission = 0,
    rotation = this.turn,
  ): void {
    this.batch.shape(
      shape,
      this.x + u * this.c - v * this.s,
      y,
      this.z + u * this.s + v * this.c,
      w,
      h,
      d,
      color,
      material,
      rotation,
      emission,
    )
  }

  private seal(
    material: Fixture['material'],
    u: number,
    y: number,
    v: number,
    radius: number,
  ): void {
    fixture(
      this.gardens.fixtures,
      this.batch,
      this.first,
      material,
      this.x + u * this.c - v * this.s,
      y,
      this.z + u * this.s + v * this.c,
      radius,
    )
    this.first = this.batch.count
  }

  // +Z faces the channel. The broad cap beds on the last complete triangle
  // behind the face, even on the long diagonal of a 1.5 m terrain cell.
  seawall(length: number, bay: number): void {
    const stone = bay % 3 ? 0xb6ab97 : 0xada592
    // The landward cutoff is the lowest bearing member. Its root samples
    // the mutable bank rather than the submerged toe of the retaining face.
    this.part(0, -1.51, -2.16, length, 2.62, 0.3, stone, Material.Concrete)
    this.part(0, -1.35, -0.22, length + 0.06, 2.7, 1.46, stone, Material.Stone)
    this.part(0, -1.76, 0.51, length + 0.06, 0.88, 0.1, 0x52645b, Material.Stone)
    this.part(0, -0.09, -0.86, length - 0.012, 0.42, 2.92, 0xc5b9a6, Material.Concrete)
    this.part(0, 0.16, 0.19, length - 0.018, 0.16, 0.94, 0xe5d6bd, Material.Stone)
    const end = length * 0.5 - 0.43
    if (length > 2) {
      this.part(end, -1.02, 0.64, 0.31, 2.38, 0.27, 0x454641, Material.Rubber)
      if (bay % 4 === 1) {
        this.part(end, 1.65, -0.54, 0.13, 3.08, 0.13, this.frame, Material.Metal)
        this.part(end, 3.35, -0.54, 0.37, 0.44, 0.37, warm, Material.Glass, Shape.Box, this.light)
        this.part(end, 3.61, -0.54, 0.51, 0.1, 0.51, this.frame, Material.Metal)
      } else {
        this.part(end, 0.41, 0.1, 0.29, 0.36, 0.29, bronze, Material.Metal, Shape.Cylinder)
        this.part(end, 0.61, 0.1, 0.6, 0.11, 0.32, bronze, Material.Metal)
      }
    }
    this.seal('concrete', 0, 0, -0.86, Math.hypot(length / 2, 3))
  }

  private seat(u: number, v: number, length: number): void {
    for (const end of sides)
      this.part(
        u + end * (length * 0.5 - 0.26),
        0.22,
        v,
        0.14,
        0.46,
        0.52,
        this.frame,
        Material.Metal,
      )
    this.part(u, 0.47, v, length, 0.1, 0.56, teak, Material.Wood)
    this.part(u, 0.69, v - 0.27, length, 0.46, 0.08, 0x81492c, Material.Wood)
    this.part(u, 0.93, v - 0.31, length, 0.075, 0.1, 0xb57648, Material.Wood)
  }

  bench(): void {
    this.seat(-0.46, 0, 2.18)
    this.seal('wood', -0.46, 0.47, 0, 1.25)
    // Enamel litter basket, recessed black throat and a rain hood.
    this.part(1.23, 0.39, 0, 0.59, 0.78, 0.59, this.frame, Material.Paint, Shape.Cylinder)
    this.part(1.23, 0.82, 0, 0.52, 0.15, 0.52, 0x232722, Material.Rubber, Shape.Cylinder)
    this.part(1.23, 0.95, 0, 0.64, 0.13, 0.64, zinc, Material.Metal, Shape.Cone)
    this.seal('steel', 1.23, 0.5, 0, 0.66)
  }

  stop(): void {
    const stripe = this.swatches[0]
    this.part(0, 2.73, 0, 5.4, 0.15, 2.32, zinc, Material.Metal)
    this.part(0, 2.81, -0.05, 4.86, 0.06, 1.64, 0x46616b, Material.Glass)
    this.part(0, 2.59, 1.1, 5.4, 0.21, 0.12, stripe, Material.Paint)
    this.part(0, 2.52, 1.17, 5.36, 0.055, 0.04, warm, Material.Paint, Shape.Box, this.light)
    for (const side of sides) {
      this.part(2.4 * side, 1.35, -0.91, 0.12, 2.7, 0.13, this.frame, Material.Metal)
      this.part(1.2 * side, 1.51, -0.91, 2.31, 2.23, 0.065, 0x4a6874, Material.Glass)
    }
    this.seat(-0.26, -0.43, 3.28)
    this.part(2.38, 1.32, -0.03, 0.15, 2.65, 1.73, this.frame, Material.Metal)
    this.part(
      2.47,
      1.39,
      -0.03,
      0.05,
      2.1,
      1.47,
      this.color(),
      Material.Paint,
      Shape.Box,
      this.light * 0.36,
    )
    this.part(
      2.5,
      1.72,
      0.12,
      0.04,
      0.94,
      0.94,
      enamel,
      Material.Paint,
      Shape.Ellipsoid,
      this.light * 0.53,
    )
    this.part(-2.39, 1.64, 0.85, 0.12, 3.3, 0.12, zinc, Material.Metal)
    this.part(-2.39, 3.18, 0.85, 0.62, 0.65, 0.15, stripe, Material.Paint)
    this.part(-2.39, 3.21, 0.94, 0.43, 0.2, 0.05, enamel, Material.Paint, Shape.Box, this.light)
    this.seal('steel', 0, 1.5, 0, 3.41)
  }

  // The dispatcher, fixed rail and portable return each stand on their
  // own feet. Local +Z faces traffic; the queue feeds out from the lobby.
  rank(hand: number, drop: boolean): void {
    const u = -1.52 * hand
    const paint = this.swatches[0]
    const cab = 0xf1ac30
    for (const side of sides)
      this.part(u + side * 1.13, 1.4, -0.83, 0.14, 2.8, 0.2, this.frame, Material.Metal)
    this.part(u, 2.79, 0, 2.86, 0.21, 2.25, paint, Material.Paint)
    this.part(u, 2.63, 0.85, 2.78, 0.12, 0.13, warm, Material.Glass, Shape.Box, this.light)
    this.part(u, 2.19, -0.83, 2.2, 0.95, 0.11, 0x345058, Material.Glass)
    this.part(u, 0.52, 0.29, 1.48, 1.04, 0.59, paint, Material.Paint)
    this.part(u, 1.08, 0.29, 1.67, 0.1, 0.76, enamel, Material.Metal)
    this.part(u, 3.07, 0.62, 1.64, 0.4, 0.22, cab, Material.Paint, Shape.Box, this.light * 0.59)
    for (let i = -3; i <= 3; i++)
      this.part(
        u + i * 0.21,
        3.07 + (i % 2 ? 0.09 : -0.09),
        0.74,
        0.21,
        0.19,
        0.04,
        0x232526,
        Material.Paint,
      )
    this.seal('steel', u, 1.59, 0, 2.54)

    this.rail(hand * 1.35, -0.8, 2.32, cab)
    // A porter has swung the near end clear of the luggage drop.
    const slide = hand * (drop ? 1.98 : 1.73)
    this.at(
      this.x + slide * this.c - 0.69 * this.s,
      this.z + slide * this.s + 0.69 * this.c,
      Math.atan2(this.s, this.c) + hand * (drop ? 0.31 : 0.09),
    )
    this.rail(0, 0, 1.84, paint)
  }

  private rail(u: number, v: number, length: number, paint: number): void {
    for (const side of sides) {
      const end = u + side * (length / 2 - 0.16)
      this.part(end, 0.055, v, 0.31, 0.11, 0.41, bronze, Material.Metal)
      this.part(end, 0.55, v, 0.087, 1.02, 0.087, zinc, Material.Metal)
    }
    this.part(u, 1.04, v, length, 0.13, 0.09, paint, Material.Paint)
    this.seal('steel', u, 0.55, v, length * 0.5 + 0.18)
  }

  // A banded load on two runners. The hand truck is a separate body,
  // turned back towards the door, not a projecting part of the pallet.
  delivery(hand: number, market: boolean, drop: boolean): void {
    const u = -0.94 * hand
    const paint = market ? 0x237475 : 0xd88a36
    for (const side of sides)
      this.part(u + side * 0.51, 0.066, -0.19, 0.16, 0.132, 1.05, teak, Material.Wood)
    this.part(u, 0.17, -0.19, 1.47, 0.09, 1.11, 0xba8250, Material.Wood)
    if (market) {
      // Nested fish boxes: thick pale lips and an open top box.
      for (let i = 0; i < 4; i++) {
        const y = 0.36 + i * 0.29
        this.part(u, y, -0.19, 1.27, 0.29, 0.89, i === 1 ? 0xb55a39 : paint, Material.Paint)
        this.part(u, y + 0.12, -0.19, 1.36, 0.055, 0.96, enamel, Material.Paint)
      }
      this.part(u, 1.38, -0.19, 1.17, 0.018, 0.8, 0x1d3639, Material.Paint)
    } else {
      const height = drop ? 1.5 : 0.96
      this.part(u, 0.21 + height / 2, -0.19, 1.38, height, 0.97, 0xc89359, Material.Wood)
      for (const side of sides)
        this.part(
          u + side * 0.46,
          0.21 + height / 2,
          -0.19,
          0.074,
          height + 0.032,
          1,
          bronze,
          Material.Metal,
        )
      this.part(u, height - 0.13, 0.31, 0.46, 0.3, 0.04, enamel, Material.Paint)
    }
    this.seal('wood', u, 0.81, -0.19, 1.33)

    const slide = hand * 0.93
    this.at(
      this.x + slide * this.c - 0.21 * this.s,
      this.z + slide * this.s + 0.21 * this.c,
      Math.atan2(this.s, this.c) + (hand < 0 ? Math.PI : 0) + hand * (drop ? 0.36 : 0.17),
    )
    quatMul(this.turn, axle, this.slope)
    for (const side of sides) {
      for (const end of sides)
        this.part(
          end * 0.49,
          0.125,
          side * 0.32,
          0.25,
          0.25,
          0.1,
          0x25292b,
          Material.Rubber,
          Shape.Cylinder,
          0,
          this.slope,
        )
      this.part(0.62, 0.72, side * 0.34, 0.068, 0.89, 0.068, zinc, Material.Metal)
    }
    this.part(0, 0.28, 0, 1.41, 0.12, 0.85, paint, Material.Paint)
    this.part(0.62, 1.15, 0, 0.091, 0.09, 0.81, bronze, Material.Metal)
    if (drop || market) {
      this.part(-0.1, 0.57, 0, 1.1, 0.46, 0.69, market ? enamel : 0xb87f52, Material.Wood)
      this.part(-0.28, 0.97, 0.03, 0.7, 0.34, 0.61, market ? paint : 0xe2bc84, Material.Wood)
    }
    this.seal('steel', 0, 0.59, 0, 1.07)
  }

  // Length follows the cloth, not its footprint. Hang the valance from
  // the actual eave, including on the shorter fly over the side counter.
  private awning(
    u: number,
    v: number,
    height: number,
    span: number,
    length: number,
    shade: number,
    scallops: number,
  ): void {
    const edge = v + (Math.cos(pitchAngle) * length) / 2 - 0.025
    const drop = height - (Math.sin(pitchAngle) * length) / 2
    this.part(u, height, v, span, 0.062, length, shade, Material.Paint, Shape.Box, 0, this.slope)
    this.part(u, drop - 0.08, edge, span, 0.19, 0.045, shade, Material.Paint)
    this.part(
      u, drop - 0.135, edge + 0.045, span - 0.12, 0.05, 0.055,
      warm, Material.Paint, Shape.Box, this.light,
    )
    if (scallops) {
      const width = span / scallops
      quatMul(this.turn, axle, this.hem)
      for (let i = 0; i < scallops; i++) {
        const x = u - span / 2 + (i + 0.5) * width
        this.part(
          x, drop - 0.17, edge, width, 0.039, 0.21,
          shade, Material.Paint, Shape.Cylinder, 0, this.hem,
        )
      }
    }
    // A contrasting sewn gore, offset from the middle of each run.
    const stripe = shade === enamel ? 0xbd6238 : enamel
    this.part(
      u - span * 0.32, height + 0.032, v, span * 0.095, 0.014, length,
      stripe, Material.Paint, Shape.Box, 0, this.slope,
    )
  }

  // The dark return sits behind the stock rather than filling the front
  // of the counter. Low boxes step back under the lip, leaving the aisle free.
  private crates(u: number, v: number, variety: number, shared = false): void {
    this.part(u, 0.51, v + 0.57, 3.08, 1.02, 0.26, teak, Material.Wood)
    for (let i = 0; i < 3; i++) {
      const x = u + i - 1
      const crop = (variety + i) % produce.length
      const depth = v + (i === 1 ? 1.03 : 0.96)
      const high = crop % 2 === 0
      const wood = high ? 0xb17946 : 0x29726e
      const h = high ? 0.51 : 0.3
      this.part(x, h / 2, depth, 0.92, h, 0.51, wood, Material.Wood)
      this.part(
        x, h + 0.04, depth, 0.86, high ? 0.32 : 0.24, 0.45,
        produce[crop], Material.Leaf, Shape.Ellipsoid,
      )
      if (shared && i < 2) continue
      this.part(x, 1.19, v + 0.89, 0.94, 0.18, 0.64, 0xb58650, Material.Wood)
      const size = crop === 2 ? 0.42 : high ? 0.29 : 0.22
      this.part(
        x, 1.3, v + 0.89, 0.88, size, 0.57,
        produce[(crop + 2) % produce.length], Material.Leaf, Shape.Ellipsoid,
      )
    }
  }

  stall(u: number, v: number, shade: number, row: -1 | 0 | 1 | 'coffee' | 'terrace'): void {
    const fruit = typeof row === 'number'
    const body = fruit ? teak : this.frame
    // High middle sail laps both neighbours without the low hems cutting
    // through it. Each roof is borne entirely by its own pair of bents.
    const height = fruit ? (row === 0 ? 3.14 : row < 0 ? 2.72 : 2.83) : 2.77
    for (const side of sides) {
      const top = height - (row === 'terrace' && side > 0 ? flyStep : 0)
      const rear = top + 1.18 * Math.tan(pitchAngle)
      const front = top - 0.89 * Math.tan(pitchAngle)
      this.part(u + side * 1.58, rear / 2, v - 1.18, 0.12, rear, 0.13, body, Material.Wood)
      this.part(u + side * 1.58, front / 2, v + 0.89, 0.1, front, 0.1, body, Material.Wood)
    }
    this.part(u, 1.05, v + 0.88, 3.44, 0.11, 0.86, enamel, Material.Stone)
    if (fruit) {
      const span = row === 0 ? 4.92 : row < 0 ? 4.62 : 4.12
      this.awning(u, v, height, span, row === 0 ? 4.1 : row < 0 ? 3.5 : 3.74, shade, 5)
      this.crates(u, v, row + 1)
      // An open loading side, with a rail of hanging bags above the stock.
      this.part(u, 2.3, v - 1.18, 3.15, 0.09, 0.09, bronze, Material.Metal)
      for (let i = 0; i < 3; i++) {
        const x = u + (row === 1 ? -1 : 1) * (0.38 + i * 0.42)
        const h = i === 1 ? 0.78 : 0.54
        this.part(
          x, 2.3 - h / 2, v - 1.18, 0.36, h, 0.27,
          i === 1 ? shade : 0xd99a4a, Material.Paint, Shape.Ellipsoid,
        )
      }
    } else {
      this.part(u, 1.24, v - 1.18, 3.11, 2.48, 0.13, body, Material.Wood)
      this.part(u, 1.77, v - 1.08, 2.72, 1.24, 0.09, 0x202c2a, Material.Paint)
      this.part(u - 0.8, 1.43, v + 0.79, 1.33, 0.66, 0.66, 0x536d70, Material.Glass)
      this.part(u - 0.8, 1.79, v + 0.79, 1.38, 0.07, 0.69, zinc, Material.Metal)
      if (row === 'terrace') {
        // Two traders share one frame in a 4.1 m bay. The short return
        // stops below the principal fly; keep the shoulder inside the claim.
        this.awning(u - 0.56, v, height, 2.92, 3.68, shade, 4)
        this.awning(u + 1.34, v, height - flyStep, 1.36, 3.06, 0xd88942, 0)
        this.part(u + 0.5, 1.29, v + 0.89, 0.08, 2.58, 0.08, body, Material.Wood)
        this.part(u + 0.5, 2.75, v - 1.18, 0.09, 0.57, 0.09, body, Material.Wood)
        this.crates(u, v, 2, true)
      } else {
        this.awning(u, v, height, 3.84, 3.38, shade, 0)
        this.part(u, 0.51, v + 0.82, 3.1, 1.02, 0.68, body, Material.Wood)
        this.part(u, 0.83, v + 1.17, 3.06, 0.2, 0.05, shade, Material.Paint)
        this.part(u + 1, 1.29, v + 0.77, 0.5, 0.41, 0.47, 0x453d34, Material.Metal)
      }
      for (const side of sides)
        this.part(
          u + side * 0.65,
          1.92,
          v - 1.01,
          0.84,
          0.075,
          0.04,
          enamel,
          Material.Paint,
          Shape.Box,
          this.light * 0.5,
        )
    }
    this.seal('wood', u, 1.5, v, 3)
  }

  private parasol(u: number, v: number, shade: number, span = 2.92): void {
    // Broader market shades have a shallower crown. Keep the same volume
    // of material in the breakable member as the small pavement parasol.
    const scale = (2.92 / span) ** 2
    const rim = span - 0.08
    const top = 2.32 + 0.56 * scale
    const pole = top - 0.22 * scale
    this.part(u, pole / 2, v, 0.076, pole, 0.076, bronze, Material.Metal, Shape.Cylinder)
    this.part(u, 2.32 - 0.04 * scale, v, rim, 0.12 * scale, rim, enamel, Material.Paint, Shape.Cylinder)
    this.part(u, top - 0.28 * scale, v, span, 0.56 * scale, span, shade, Material.Paint, Shape.Cone)
    this.part(u, top + 0.01, v, 0.59, 0.16, 0.59, enamel, Material.Paint, Shape.Cone)
  }

  table(u: number, v: number, shade: number, span = 2.92): void {
    this.parasol(u, v, shade, span)
    this.part(u, 0.76, v, 1.08, 0.08, 1.08, 0xcf9761, Material.Wood, Shape.Cylinder)
    this.part(u, 0.06, v, 0.49, 0.12, 0.49, bronze, Material.Metal, Shape.Cylinder)
    for (const side of sides) {
      this.part(u, 0.23, v + side * 0.85, 0.45, 0.46, 0.39, teak, Material.Wood)
      this.part(u, 0.68, v + side * 1.05, 0.51, 0.5, 0.075, shade, Material.Paint)
    }
    if (span > 2.92) {
      // Tucked against the table, not in the cross aisle between pitches.
      this.part(u + 0.83, 0.22, v, 0.4, 0.44, 0.4, 0x96422c, Material.Wood)
      this.part(u + 0.83, 0.46, v, 0.45, 0.055, 0.45, warm, Material.Paint)
    }
    this.seal('wood', u, 1.48, v, 2.14)
  }

  pavilion(): void {
    const shade = this.color()
    for (let i = -1; i <= 1; i++) {
      const u = i * 4.5
      for (const end of sides) {
        for (const side of sides)
          this.part(u + side * 2, 1.63, end * 1.58 - 2.34, 0.17, 3.26, 0.17, bronze, Material.Wood)
        this.part(u, 3.19, end * 1.58 - 2.34, 4.49, 0.25, 0.2, teak, Material.Wood)
      }
      for (let k = 0; k < 8; k++)
        this.part(u + (k - 3.5) * 0.56, 3.4, -2.34, 0.28, 0.19, 4.7, enamel, Material.Wood)
      this.part(u, 3.02, -0.68, 3.88, 0.16, 0.09, warm, Material.Paint, Shape.Box, this.light)
      if (i !== 0) this.part(u, 3.04, -2.34, 3.97, 0.11, 3.22, shade, Material.Paint)
      this.seal('wood', u, 1.74, -2.34, 3.7)
      this.seat(u, -3.2, 3.38)
      this.seal('wood', u, 0.47, -3.2, 1.83)
      this.table(u, 2.56, i ? shade : enamel)
    }
  }

  market(): void {
    const stripe = this.color()
    const trim = this.color()
    this.stall(-4.3, -2.64, stripe, -1)
    this.stall(0, -2.64, enamel, 0)
    this.stall(4.3, -2.64, trim === stripe ? 0xa03e33 : trim, 1)
    this.stall(-4.3, 2.41, trim, 'terrace')
    this.table(0, 2.63, stripe, 3.92)
    this.table(4.3, 2.63, enamel, 3.38)
  }

  pool(): void {
    // The mosaic lip, surface and entry steps travel with each short bay.
    // The adjacent chaise deck breaks separately, one pair of seats at a time.
    const shade = this.color()
    for (let i = -1; i <= 1; i++) {
      const u = i * 4.54
      this.part(u, 0.11, -1.56, 4.54, 0.22, 6.54, 0xc69b79, Material.Stone)
      this.part(u, 0.27, -1.56, 4.54, 0.14, 5.97, enamel, Material.Stone)
      this.part(
        u - i * 0.31,
        0.355,
        -1.56,
        4.54 - Math.abs(i) * 0.62,
        0.05,
        5.42,
        0x15586c,
        Material.Glass,
      )
      this.part(
        u - i * 0.4,
        0.394,
        -1.56,
        4.54 - Math.abs(i) * 0.8,
        0.052,
        5.08,
        0x149db2,
        Material.Glass,
        Shape.Box,
        this.light * 0.28,
      )
      if (i === -1) {
        for (let j = 0; j < 3; j++)
          this.part(
            -5.81 + j * 0.42,
            0.43,
            -1.56,
            0.39,
            0.04,
            4.98,
            j === 0 ? 0xb3e6d3 : j === 1 ? 0x81d6ce : 0x43b7c4,
            Material.Paint,
          )
      }
      this.seal('concrete', u, 0.22, -1.56, 4.03)
      this.part(u, 0.105, 3.27, 4.53, 0.21, 3.11, 0xdab38c, Material.Stone)
      for (const end of sides) {
        const chair = u + end * 1.11
        this.part(chair, 0.33, 3.32, 0.71, 0.24, 1.82, teak, Material.Wood)
        this.part(chair, 0.51, 3.32, 0.79, 0.14, 1.96, 0xffefd5, Material.Paint)
        this.part(
          chair,
          0.81,
          3.92,
          0.78,
          0.48,
          0.74,
          enamel,
          Material.Paint,
          Shape.Wedge,
          0,
          this.reverse,
        )
      }
      if (i !== 0) this.parasol(u, 3.28, shade)
      this.seal('wood', u, 1.36, 3.27, 3.2)
    }
  }
}

interface BankPoint {
  x: number
  z: number
  hard: boolean
}

// Walk each closed land/water contour, keeping the wet side to local +Z.
// The raster locates the crossings; the authored shoreline supplies their
// sub-cell positions. Neither the seabed nor the ramp grades are resampled.
function waterfront(
  p: Plan,
  grid: TerrainGrid,
  visit: (x: number, z: number, yaw: number, length: number) => void,
): void {
  const { cols, heights, material, step } = grid
  const seen = new Set<number>()
  const line: BankPoint[] = []
  for (let start = 0; start < heights.length - cols; start++) {
    if (heights[start] < 0 || heights[start + cols] >= 0 || seen.has(start)) continue
    line.length = 0
    let dry = start,
      wet = start + cols
    do {
      const face = wet - dry
      if (face === cols) seen.add(dry)
      const x = grid.x + (dry % cols) * step,
        z = grid.z + Math.floor(dry / cols) * step
      const dx = Math.abs(face) === 1 ? face * step : 0,
        dz = dx ? 0 : (face / cols) * step
      let a = 0,
        b = 1
      for (let i = 0; i < 8; i++) {
        const t = (a + b) / 2
        if (p.shore(x + dx * t, z + dz * t) === 'sea') b = t
        else a = t
      }
      line.push({
        x: x + dx * a,
        z: z + dz * a,
        hard:
          heights[dry] === 0 &&
          (material[dry] === Material.Concrete || material[dry] === Material.Road),
      })

      // Cross the next quad, turning around the dry corner in a saddle.
      const along = dx ? -face * cols : face / cols
      if (heights[dry + along] < 0) wet = dry + along
      else if (heights[wet + along] < 0) {
        dry += along
        wet += along
      } else dry = wet + along
    } while (dry !== start || wet !== start + cols)

    line.push(line[0])
    for (let i = 0; i + 1 < line.length;) {
      const a = line[i]
      let j = i + 1
      if (!a.hard || !line[j].hard) {
        i = j
        continue
      }
      // Short, independently breakable chords follow the turning basin.
      // Stop at a deliberate corner rather than bevel across a dock mouth.
      while (j + 1 < line.length && line[j + 1].hard) {
        const b = line[j + 1],
          dx = b.x - a.x,
          dz = b.z - a.z
        const length = Math.hypot(dx, dz)
        if (length > 7) break
        let k = i + 1
        for (; k <= j; k++) {
          const q = line[k]
          if (Math.abs((q.x - a.x) * dz - (q.z - a.z) * dx) > 0.1 * length) break
        }
        if (k <= j) break
        j++
      }
      const b = line[j],
        dx = b.x - a.x,
        dz = b.z - a.z
      const length = Math.hypot(dx, dz)
      if (length > 0.25) visit((a.x + b.x) / 2, (a.z + b.z) / 2, Math.atan2(dz, dx), length)
      i = j
    }
  }
}

export function blocks(p: Plan, grid: TerrainGrid, gardens: Gardens): Batch[] {
  const random = rng(p.options.seed, 0x7061726b)
  const ground = new Ground(p, grid, gardens.fixtures)
  const street = new Furniture(p, gardens, random)
  const lido = p.options.district === 'lido',
    works = p.options.district === 'sable'
  const resort = lido ? p : undefined

  // Authored plots already have their 14 x 10 m footprints in Plan.clear.
  for (const m of p.landmarks) {
    if (m.type !== 'pool' && m.type !== 'market' && m.type !== 'pavilion') continue
    street.at(m.x, m.z, m.yaw)
    street[m.type]()
  }

  // The centre already cleared this setback at planting. Test both ends
  // of a longer crown, too: the next façade can turn across the verge.
  // Only train foliage into free space, never relocate a claimed root.
  function canopy(
    x: number,
    z: number,
    yaw: number,
    radius: number,
    kind: 'shade' | 'flower' | 'column',
  ): void {
    // The resort has space for large, one-sided crowns. Fit individual
    // boughs against the survey instead of pruning to the tightest side.
    if (resort) return gardens.grove(x, z, radius, kind, yaw, resort)
    const pad = kind === 'column' ? radius : radius * 1.52
    const dx = Math.cos(yaw) * pad * 0.52,
      dz = Math.sin(yaw) * pad * 0.52
    const clear = !p.inSite(x - dx, z - dz, pad) && !p.inSite(x + dx, z + dz, pad)
    gardens.grove(x, z, radius, kind, clear ? yaw : undefined)
  }

  function plant(x: number, z: number, yaw: number, palm: boolean, avenue: boolean, face = yaw): void {
    const scale = random()
    let radius = avenue ? 2.48 + scale * 1.34 : 1.75 + scale * 2.57
    // Claim the root well, not the whole drip line. The street trees can
    // meet above a footway, but a spreader must not grow into a balcony.
    if (palm && p.inSite(x, z, 6.75)) palm = false
    const column = !palm && (p.inSite(x, z, radius * 1.52) || (!lido && random() < 0.28))
    if (column && p.inSite(x, z, radius)) {
      radius = 2.12
      if (p.inSite(x, z, radius)) return
    }
    // A spreading fork reaches past the root well. Leave the full fan
    // clear of moving stock and the raised gates, including wind travel.
    if (works && p.reserved(x, z, radius * (column ? 1.6 : 2.5))) return
    // A working quay needs one unobstructed service lane between the
    // drip line and the water, including at the diagonal bulkheads.
    if (works && p.shore(x, z) !== 'earth') {
      const margin = radius + 3.5
      for (let i = 0; i < 8; i++) {
        const bearing = (i * Math.PI) / 4
        if (p.shore(x + margin * Math.cos(bearing), z + margin * Math.sin(bearing)) === 'sea')
          return
      }
    }
    const bed = palm ? 1.55 : avenue ? 1.74 : radius * 1.13
    if (!ground.claim(x, z, yaw, bed, bed)) return
    if (palm) {
      // Keep even the spent skirts above the traffic lights. Down on
      // the sand there is room for shorter, unsheltered palms as well.
      const h = (avenue ? 11.8 : 7.8) + scale * 10.4
      gardens.palm(x, z, p.onRoad(x, z, 8) ? Math.max(13, h) : h, 0, resort)
    } else {
      const kind = column ? 'column' : !works && random() < 0.1 ? 'flower' : 'shade'
      canopy(x, z, resort ? face : yaw, radius, kind)
    }
    if (avenue) ground.lawn(x, z, yaw, 3.6 + 2.3 * scale, 1.63 + 0.73 * scale)
    else ground.lawn(x, z, yaw, radius * 1.76, radius * 1.23)
  }

  // Stops face in pairs. Loose runs of the same species follow each verge,
  // with a longer break at the change from shaded court to shop frontage.
  for (const { a, b, width } of p.roads) {
    const dx = b.x - a.x,
      dz = b.z - a.z,
      length = Math.hypot(dx, dz)
    const yaw = Math.atan2(dz, dx),
      c = Math.cos(yaw),
      s = Math.sin(yaw)
    const avenue = width >= 16
    const interval = works ? 15 : avenue ? 8.3 : 9.6
    for (const side of sides) {
      const face = side > 0 ? yaw + Math.PI : yaw
      const edge = side * (width / 2 + 3.45)
      const x0 = a.x - s * edge,
        z0 = a.z + c * edge
      if (avenue || length > 90) {
        const count = Math.ceil(length / 152)
        for (let i = 0; i < count; i++) {
          const t = ((i + 0.5) * length) / count + side * 8
          const x = x0 + t * c,
            z = z0 + t * s
          if (t < 9 || t > length - 9 || !ground.claim(x, z, yaw, 5.6, 2.52)) continue
          street.at(x, z, face)
          street.stop()
        }
      }
      let palms = false,
        remaining = 0
      let t = 6 + random() * 4
      while (t < length - 5) {
        if (!remaining) {
          palms = lido && random() < (avenue ? 0.73 : 0.32)
          remaining = 2 + Math.floor(random() * 4)
        }
        const setback = side * (random() * (palms ? 0.54 : 1.94) - 0.26)
        const x = x0 + t * c - s * setback,
          z = z0 + t * s + c * setback
        const pitch = interval * (--remaining ? 0.72 + random() * 0.36 : 1.44)
        t += pitch
        if (works && !avenue && p.shore(x, z) === 'asphalt' && random() < 0.81) continue
        if (random() < (works ? 0.46 : 0.96)) plant(x, z, yaw, palms, true, face)
        if (random() > (avenue ? 0.36 : 0.21)) continue
        const bx = x + c * pitch * 0.5,
          bz = z + s * pitch * 0.5
        if (!ground.claim(bx, bz, yaw, 3.65, 1.38)) continue
        if (!works && random() < 0.52) gardens.hedge(bx, bz, 3.6, 1.28, yaw)
        else {
          street.at(bx, bz, face)
          street.bench()
        }
      }
    }
  }

  // Furnish in the frame of each individual façade. Preserve a door axis
  // and leave the gantry yards, military forecourts and bridge aprons alone.
  for (const site of p.buildings) {
    const { style } = site
    if (style === 'bridge' || style === 'station' || style === 'gantry' || style === 'silo')
      continue
    const service = style === 'plant' || style === 'hall' || style === 'garage'
    const start = Math.floor(random() * 4)
    for (let i = 0; i < 4; i++) {
      if (random() < (service ? 0.65 : 0.17)) continue
      const side = (start + i) % 4,
        yaw = site.yaw + (side * Math.PI) / 2
      const c = Math.cos(yaw),
        s = Math.sin(yaw)
      const width = (side % 2 ? site.baysZ : site.baysX) * BAY
      const extent = ((side % 2 ? site.baysX : site.baysZ) * BAY) / 2
      const shade = street.color()
      const terrace = !service && (style === 'hotel' || random() < 0.38)
      const garden = !service && !works && random() < (terrace ? 0.28 : 0.59)
      for (const end of sides) {
        const offset = extent + (garden ? 3.84 + random() * 1.38 : terrace ? 3.63 : 2.72)
        const u = end * width * (garden ? 0.34 : 0.26)
        const x = site.x + u * c - s * offset,
          z = site.z + u * s + c * offset
        if (garden) {
          // Paired planted returns stop either side of the entrance; longer
          // fronts also have a low, independently breakable planter inside.
          plant(x, z, yaw, false, true)
          const px = x - end * c * 4.9 + s * 1.47,
            pz = z - end * s * 4.9 - c * 1.47
          if (width >= 27 && ground.claim(px, pz, yaw, 3.93, 1.47))
            gardens.hedge(px, pz, 3.86, 1.4, yaw)
        } else if (end < 0 && (i === 0 || terrace) && ground.claim(x, z, yaw, 4.1, 3.67)) {
          street.at(x, z, yaw)
          street.stall(0, 0, shade, terrace && (i === 0 || style === 'hotel') ? 'terrace' : 'coffee')
        } else if (terrace && ground.claim(x, z, yaw, 3.19, 3.19)) {
          street.at(x, z, yaw)
          street.table(0, 0, shade)
        } else if (service) {
          if (!ground.claim(x, z, yaw, 3.46, 1.08)) continue
          street.at(x, z, yaw)
          street.bench()
        } else {
          const span = Math.min(width * 0.34, 7.8)
          if (ground.claim(x, z, yaw, span, 1.69)) gardens.hedge(x, z, span, 1.54, yaw)
        }
      }
    }
  }

  // Pocket parks grow in groups around the remaining dry gaps rather than
  // setting one identical tree at each lattice point. Retain clear work aprons.
  for (let row = -276; row < 285; row += 23) {
    for (let col = -276; col < 285; col += 23) {
      const x = col + random() * 20,
        z = row + random() * 20
      const shore = p.shore(x, z)
      if (shore === 'sea' || shore === 'asphalt' || !p.clear(x, z, 1.25)) continue
      if (works && shore !== 'earth' && random() < 0.68) continue
      const yaw = random() * TAU,
        c = Math.cos(yaw),
        s = Math.sin(yaw)
      const beach = shore === 'sand'
      if (beach && lido && random() < 0.52) {
        const shade = street.color()
        for (const end of sides) {
          const px = x + end * 2.46 * c,
            pz = z + end * 2.46 * s
          if (!ground.claim(px, pz, yaw, 3.21, 3.21)) continue
          street.at(px, pz, yaw)
          street.table(0, 0, shade)
        }
      }
      const count = 2 + Math.floor(random() * 4)
      for (let j = 0; j < count; j++) {
        const a = yaw + j * 2.4,
          distance = 4.4 * Math.sqrt(j)
        const px = x + Math.cos(a) * distance,
          pz = z + Math.sin(a) * distance
        if (p.shore(px, pz) === 'asphalt') continue
        const palm = lido && (beach || random() < 0.42)
        plant(px, pz, yaw, palm, false)
      }
    }
  }
  // Keep the end and broadside approaches to the floating fingers clear
  // for the inclined gangways which the port installs after the street.
  const docks = p.landmarks.filter((m) => m.type === 'dock')
  function approach(x: number, z: number, pad: number): boolean {
    for (const dock of docks) {
      const dx = x - dock.x,
        dz = z - dock.z
      if (dx * dx + dz * dz > (18 + pad) ** 2) continue
      const c = Math.cos(dock.yaw),
        s = Math.sin(dock.yaw)
      const u = dx * c + dz * s,
        v = Math.abs(dz * c - dx * s)
      if (Math.abs(u) < 17 + pad && v < 1.15 + pad) return true
      if (Math.abs(u - 3.25) < 1.15 + pad && v < 9.5 + pad) return true
    }
    return false
  }

  let bay = 0,
    gap = 0
  waterfront(p, grid, (x, z, yaw, length) => {
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    gap -= length
    // The port owns straight raster runs (nine or more dry vertices).
    // The oblique face fits between them without extending the road grid.
    if (Math.min(Math.abs(c), Math.abs(s)) > 1 / 8) {
      const n = Math.ceil(length / 1.5)
      let clear = true
      for (let i = 0; i < n; i++) {
        const t = length * ((i + 0.5) / n - 0.5)
        const u = x + c * t + s * 0.78,
          v = z + s * t - c * 0.78
        if (!p.clear(u, v, 1.76) || approach(u, v, 0.85)) {
          clear = false
          break
        }
      }
      if (clear) {
        street.at(x, z, yaw)
        street.seawall(length, bay++)
      }
    }
    if (works || gap > 0 || length < 3) return

    // Clusters face the water, with a continuous clear walk along the lip.
    // Prefer the canal courts over the long outer flanks. Keep the road and
    // frontage planting above first in the claim order and in the RNG stream.
    const px = x + s * 6.8,
      pz = z - c * 6.8
    if (p.shore(px, pz) !== 'paving' || approach(px, pz, 3.5)) return
    const radius = 2.8 + random() * 1.12
    if (p.inSite(px, pz, radius * 1.52) || !ground.claim(px, pz, yaw, 4.8, 3.9)) return
    canopy(px, pz, yaw, radius, random() < 0.12 ? 'flower' : 'shade')
    ground.lawn(px, pz, yaw, 5.7, 2.35)
    const inner = Math.abs(x) < 180 && Math.abs(z) < 190
    gap = (inner ? 29 : 58) + random() * 18
    const side = random() < 0.5 ? -1 : 1
    const shade = street.color()
    for (let j = 0; j < 2; j++) {
      const u = side * (6.9 + j * 4.4)
      const tx = px + c * u + s * j * 0.75,
        tz = pz + s * u - c * j * 0.75
      if (p.shore(tx, tz) !== 'paving' || approach(tx, tz, 2.5)) continue
      if (!ground.claim(tx, tz, yaw, 3.4, 3.4)) continue
      street.at(tx, tz, yaw)
      street.table(0, 0, shade)
    }
    const bx = px - c * side * 5.8 + s * 1.45,
      bz = pz - s * side * 5.8 - c * 1.45
    if (p.shore(bx, bz) === 'paving' && !approach(bx, bz, 3)) plant(bx, bz, yaw, lido, false)
  })

  // Occupy only spare pavement after planting and after the waterfront
  // survey. No new draw from the street seed, even on a rejected address.
  const protectedSites = p.buildings.filter(
    (b) => b.objective || b.style === 'bridge' || b.style === 'gantry',
  )
  function pitch(x: number, z: number, yaw: number, rank: boolean): boolean {
    if (approach(x, z, 4) || (x - p.spawn.x) ** 2 + (z - p.spawn.z) ** 2 < 24 ** 2) return false
    for (const b of protectedSites) {
      const dx = x - b.x,
        dz = z - b.z
      const c = Math.cos(b.yaw),
        s = Math.sin(b.yaw)
      const pad = b.objective ? 16 : 9
      if (
        Math.abs(dx * c + dz * s) < (b.baysX * BAY) / 2 + pad &&
        Math.abs(dz * c - dx * s) < (b.baysZ * BAY) / 2 + pad
      )
        return false
    }
    if (!ground.pitch(x, z, yaw, rank)) return false
    street.at(x, z, yaw)
    return true
  }

  // Morning stock enters behind the three produce stalls; the serving
  // aisle and the return behind the coffee counter stay clear.
  for (const m of p.landmarks) {
    if (m.type !== 'market') continue
    const c = Math.cos(m.yaw),
      s = Math.sin(m.yaw)
    for (const end of sides) {
      const x = m.x + end * 4.3 * c + 7.4 * s,
        z = m.z + end * 4.3 * s - 7.4 * c
      if (!pitch(x, z, m.yaw + Math.PI, false)) continue
      street.delivery(end, true, false)
      break
    }
  }

  for (const b of p.buildings) {
    const rank =
      b.style === 'hotel' || b.style === 'spire' || (b.style === 'office' && b.floors >= 12)
    if (!rank && b.style !== 'hall' && b.style !== 'plant' && b.style !== 'garage') continue
    // Favour actual dropped kerbs. Otherwise take a street-facing return,
    // never a blind yard or a gap between the backs of two buildings.
    address: for (let pass = 0; pass < 2; pass++) {
      for (let side = 0; side < 4; side++) {
        const width = (side % 2 ? b.baysZ : b.baysX) * BAY
        if (width < 3 * BAY) continue
        const depth = ((side % 2 ? b.baysX : b.baysZ) * BAY) / 2
        const yaw = b.yaw + (side * Math.PI) / 2,
          c = Math.cos(yaw),
          s = Math.sin(yaw)
        const x = b.x - s * (depth + 3.25),
          z = b.z + c * (depth + 3.25)
        const drop = ground.access(x, z)
        if (drop !== (pass === 0)) continue
        for (const end of sides) {
          const u = end * (width / 2 - (rank ? 4.4 : 3.25))
          const px = x + c * u,
            pz = z + s * u
          if (!p.onRoad(px - s * 8, pz + c * 8) && !p.onRoad(px - s * 15, pz + c * 15)) continue
          if (p.inSite(px - s * 5, pz + c * 5, 2) || !pitch(px, pz, yaw, rank)) continue
          if (rank) street.rank(-end, drop)
          else street.delivery(-end, false, drop)
          break address
        }
      }
    }
  }
  return [street.batch]
}
