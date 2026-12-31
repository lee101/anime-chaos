import { axisAngle, quatMul, rng, TAU, v3, yawQuat } from '../core/math'
import type { V3 } from '../core/math'
import { Batch, IndexedMesh, Material, Shape } from '../core/scene'
import type { TerrainGrid } from '../core/scene'
import { leaves, plantChart, Planting, SprayMesh } from './canopy'
import { districtFixtures, fixture, localToQuay } from './dressing'
import type { Fixture } from './dressing'
import type { Plan } from './plan'

export const QUAY = 90
export const BRIDGE_Z = -27
export const BOULEVARD = 48
export const ASPHALT = 0x676568
export interface Road {
  a: V3
  b: V3
  width: number
}

const cream = 0xe6dcc4
const steel = 0x5a6260
const stripe = 0xdad6ca
const ochre = 0xdba84e
const green = [0x415e32, 0x506930, 0x365733, 0x275044, 0x616733, 0x325538]
const leafShade = [0x314d31, 0x3e552e, 0x2c4a31, 0x25453c, 0x494f2b, 0x264932]
const leafTip = [0x657b43, 0x7b883f, 0x59743f, 0x4a7061, 0x827842, 0x5a7945]
const youngPalm = [0x6c8430, 0x4b7537, 0x698840, 0x376839, 0x788038, 0x477338]
const oldPalm = [0x465733, 0x66622f, 0x4b572a, 0x365345, 0x676133, 0x405736]
const gardenStone = [0xc2af91, 0xb1987b, 0x968478, 0xc9bea8]
const medianStone = [0x958f80, 0xbdaf99, 0xaea596, 0x817f7a]

function palmCrown(): IndexedMesh {
  const mesh = new SprayMesh(435, 1016 * 3)
  const r = rng(0x70616c6d)

  // A pair of folded spears, a spiral of opening feathers and the torn
  // skirts. The two lower atlas strips carry the intact and split pinnae.
  for (let i = 0; i < 18; i++) {
    const spear = i < 2,
      spent = i >= 15
    const age = (i - 2) / 12
    const segments = spear ? 4 : spent ? 5 : 8
    const angle = 2.4 * i + 0.37 * r()
    const twist = 0.55 * (r() - 0.5)
    const reach = spear
      ? 0.07 + i * 0.12
      : spent
        ? 0.12 + 0.1 * r()
        : 0.3 + 0.15 * Math.sin(age * 2.64) + 0.04 * r()
    const drop = spear ? 0.45 - i * 0.1 : spent ? -0.4 - 0.05 * r() : 0.28 - 0.63 * age - 0.05 * r()
    const arch = spear ? 0.044 : spent ? 0.04 : 0.15 + 0.074 * r()
    const bank = 0.75 * (r() - 0.5)
    const curl = spear ? 0 : spent ? 0.92 : 0.17 + 0.76 * age
    const set = (spent ? 0.09 : 0.32 - 0.14 * age) * Math.sin(0.7 - angle)
    const breadth = spear ? 0.013 + i * 0.024 : spent ? 0.047 : 0.091 + 0.025 * r()
    const mid = spent || age + r() * 0.68 > 0.93 ? 0.875 : 0.625
    const across = r() < 0.5 ? -0.125 : 0.125
    // Successive leaves leave the bud at different pitches. The long,
    // weathered ones turn over earlier, hanging below the fresh fan.
    const skirt = spear || spent ? 0 : age * (0.7 + 0.3 * Math.cos(3 * angle))
    const lift = spear || spent ? 0 : 0.043 * Math.sin(angle + 3 * bank) - 0.086 * skirt
    for (let j = 0; j <= segments; j++) {
      const t = j / segments
      const a = angle + twist * t + set * (0.32 + 0.68 * t)
      const cx = Math.cos(a),
        cz = Math.sin(a)
      const radius = reach * t * (1 + curl * (1 - t))
      const bow = Math.sin(Math.PI * t)
      const y = arch * bow + drop * t

      // Newly opened pinnae stand out from the rachis. As they mature
      // their weight rolls each comb down, drawing the tips back towards
      // the rib. Counter some of the forward sweep in the atlas itself.
      const profile = 0.17 + 0.83 * bow ** 0.57
      const hang = spear ? 0 : spent ? 0.94 : (0.34 + 0.66 * age) * (0.52 + 0.48 * bow)
      const crest = y + t * lift + (spear || spent ? 0 : bow * (0.054 - 0.048 * skirt))
      for (let side = -1; side <= 1; side++) {
        const width = side * profile * breadth
        const fold = bank + side * (spear ? 1.35 : 0.27 + 0.39 * age + 0.34 * r())
        // Keep the rib continuous. Narrow the combs where they cross at
        // the hub and roll individual margins clear of the next feather.
        const comb = width * (spear ? 1 : 0.69 + 0.19 * bow + 0.23 * side * bank)
        const flare = comb * (1 - 0.59 * hang)
        const run = radius * (1 - 0.19 * skirt * t * t) - Math.abs(comb) * hang * bow * 0.67
        const fall = comb * fold + Math.abs(comb) * hang * (0.88 + 0.32 * side * bank)
        const k = mesh.vertex(
          cx * radius - cz * width,
          y - width * fold,
          cz * radius + cx * width,
          cx * run - cz * flare,
          crest - fall,
          cz * run + cx * flare,
          plantChart + (6 + 497 * t) / 512,
          mid + side * profile * across,
        )
        if (j > 0 && side >= 0) {
          mesh.blade(k - 4, k - 3, k)
          mesh.blade(k - 4, k, k - 1)
        }
      }
    }
  }
  mesh.settle(0.43982825, 0.45732203, 0.4628238)
  return mesh
}

const crown = palmCrown()

// Grow the branch and its spray together. The radius encloses both poses
// of the folded mesh, including its yaw and wind deflection. It also covers
// the length back to the fork. Leave room for the projecting balcony lip;
// the survey includes rotated lots and the full abutments of the bridges.
function crownRoom(plan: Plan, x: number, z: number, dx: number, dz: number, span: number): number {
  const radius = span * 0.55
  if (!plan.inSite(x + dx, z + dz, radius + 0.9)) return 1
  let lo = 0,
    hi = 1
  for (let i = 0; i < 5; i++) {
    const t = (lo + hi) * 0.5
    if (plan.inSite(x + dx * t, z + dz * t, radius * t + 0.9)) hi = t
    else lo = t
  }
  return lo
}

export class Gardens {
  readonly fixtures: Fixture[]
  readonly plants = new Planting(3000, leaves)
  readonly crowns = new Batch(320, crown)
  private readonly random: () => number

  constructor(
    seed: number,
    private readonly fullDistrict = false,
  ) {
    this.fixtures = fullDistrict ? districtFixtures() : []
    this.random = rng(seed, 0x74696465)
  }

  palm(x: number, z: number, h = 7.4 + this.random() * 5.6, y = 0, resort?: Plan): void {
    const r = this.random,
      out = this.plants
    const first = out.count
    const stem = 0.19 + 0.012 * h + 0.07 * r()
    const lean = h * (resort ? 0.22 : this.fullDistrict ? 0.14 : 0.26)
    const swayX = (r() - 0.5) * lean,
      swayZ = (r() - 0.5) * lean
    const span = Math.min(8.8, 2.1 + h * 0.63) * (0.87 + r() * 0.26)
    const rise = span * (0.58 + 0.28 * r())
    const depth = span * (0.83 + r() * 0.31)
    const breadth = Math.max(span, depth)
    const open = resort
      ? Math.min(1.59, 14.6 / breadth)
      : this.fullDistrict
        ? Math.min(1.24, 10.15 / breadth)
        : 1
    const room = resort ? crownRoom(resort, x, z, swayX, swayZ, breadth * open) : 1
    const tiltX = swayX * room,
      tiltZ = swayZ * room
    // A bowed shaft, then nearly plumb new growth beneath the crown.
    // Both collars follow their own bearing segment, including the bend.
    const bowX = resort ? tiltX * 1.08 - tiltZ * 0.24 : tiltX * 0.78
    const bowZ = resort ? tiltZ * 1.08 + tiltX * 0.24 : tiltZ * 0.78
    const a = v3(x, y - 0.15, z),
      b = v3(x + bowX, y + h * 0.54, z + bowZ)
    const bud = v3(x + tiltX, y + h, z + tiltZ)
    out.beamBetween(a, b, stem * 1.31, 0x6a5746, Material.Wood)
    out.beamBetween(b, bud, stem, 0x90775a, Material.Wood)
    if (this.fullDistrict) {
      // Flared root plate and the pale, tightly wrapped new leaf bases.
      out.beamBetween(
        a,
        v3(x + bowX * 0.12, y + h * 0.065, z + bowZ * 0.12),
        stem * 1.69,
        0x5e5041,
        Material.Wood,
      )
      out.beamBetween(
        v3(bud.x + (b.x - bud.x) * 0.32, y + h * 0.85, bud.z + (b.z - bud.z) * 0.32),
        bud,
        stem * 1.18,
        0x92834e,
        Material.Wood,
      )
    }
    // Old leaf sheaths hug the trunk beneath the hanging blades.
    const sheath = stem * 1.85
    out.shape(Shape.Mesh, bud.x, bud.y - 0.5, bud.z, sheath, 1.46, sheath, 0x745435, Material.Leaf)
    // Compact, upright heads are in fresh growth. Broad old palms bleach
    // towards olive at the tips; no second draw or change of planting seed.
    const age = (resort ? h * 0.69 : h) + 12 * (0.72 - rise / span)
    const fronds = age < 8.8 ? youngPalm : age > 11.9 ? oldPalm : green
    const frond = this.crowns.shape(
      Shape.Mesh,
      bud.x,
      bud.y,
      bud.z,
      span * open * room,
      resort ? rise * (0.93 + 0.27 * room) : rise / (open * open),
      depth * open * room,
      fronds[Math.floor(r() * fronds.length)],
      Material.Leaf,
      yawQuat(r() * TAU),
    )
    const mid = h * 0.5 + rise * 0.18
    const palm = fixture(
      this.fixtures,
      out,
      first,
      'wood',
      x + tiltX * 0.65,
      y + mid,
      z + tiltZ * 0.65,
      Math.hypot(mid, 0.28 * span),
    )
    palm?.parts.push({ batch: this.crowns, first: frond, count: 1 })
  }

  private spray(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    tint: number,
    axis?: number,
    fan = 1,
    dx = 0,
    dy = 0,
    dz = 0,
  ): void {
    const turn = this.random()
    // Signed bytes measure the socket from the spray centre in world axes.
    // Negative fractions are non-emissive and never tag airframes (<= -1).
    const scale = 127 / Math.max(w * fan, h / fan, d)
    const socket = (Math.round(dx * scale) & 255) |
      ((Math.round(dy * scale) & 255) << 8) | ((Math.round(dz * scale) & 255) << 16)
    this.plants.shape(
      Shape.Mesh,
      x,
      y,
      z,
      w * fan,
      h / fan,
      d,
      tint,
      Material.Leaf,
      yawQuat(axis === undefined ? turn * TAU : axis + (turn - 0.5) * 0.56),
      -socket / 16777216,
    )
  }

  grove(
    x: number,
    z: number,
    radius: number,
    kind: 'shade' | 'flower' | 'column' = 'shade',
    axis?: number,
    resort?: Plan,
  ): void {
    const r = this.random,
      out = this.plants
    const first = out.count
    const column = kind === 'column'
    const vigor = r()
    const street = resort && resort.onRoad(x, z, 8)
    const h = resort
      ? (street ? 4.8 : 2.4) + 3.9 * vigor + radius * (2.2 + 0.58 * vigor)
      : radius * ((column ? 1.86 : 1.25) + vigor * 0.48)
    const stem = radius * (resort ? 0.224 : 0.16)
    out.shape(
      Shape.Cylinder,
      x,
      h * 0.5,
      z,
      stem,
      h,
      stem,
      0x685849,
      Material.Wood,
      undefined,
      -0.25, // deciduous profile, not the palm shaft
    )
    // The crown spreads on two levels above a fork. Broad trees form a
    // shaded ceiling; narrow ones climb the gaps between the shop fronts.
    const spread = resort ? (street ? 2.38 : 1.96) + 0.36 * vigor : column ? 0.62 : 1
    const lift = resort ? 1.45 : column ? 1.67 : 0.83
    const tint = Math.floor(r() * green.length)
    const heart = radius * (resort ? 1.52 : 2.08) * spread
    const room = resort ? crownRoom(resort, x, z, 0, 0, heart) : 1
    // A trimmed avenue tree fills the gap parallel to its neighbours.
    // Leave the bearing wood alone; flatten the outermost sprays the
    // most on squat trees and retain a dark, deeper heart at the fork.
    const fan = axis === undefined || resort ? 1 : 1.88 - vigor * 0.39
    this.spray(
      x,
      h,
      z,
      heart * room,
      radius * 1.61 * lift,
      radius * (resort ? 1.46 : 1.88) * spread * room,
      leafShade[tint],
      axis,
      1 + (fan - 1) * 0.65,
    )
    const near = this.fullDistrict || localToQuay(x, z)
    const n = this.fullDistrict ? (column ? 4 : 5) : near ? 6 : 2
    // Local +Z faces the street. Fan the long low forks toward the light;
    // the upright leaders sit back inside the wind-cut roof. Keep the same
    // seed draws and branch sockets even where a wall prunes one flank.
    const bearing = resort ? (column ? 0 : Math.PI / 2) - 0.38 : 0
    const crotch = street ? Math.max(7.6, h * 0.61) : h * 0.51
    const limb = radius * (resort ? 0.118 : 0.086)
    for (let i = 0; i < n; i++) {
      const bud = bearing + (i * TAU) / n + r() * 0.76
      const a = resort ? (axis ?? 0) + bud + 0.44 * Math.cos(bud) : bud
      const high = i % 2 !== 0
      const flare = resort && !high
      const d = radius * ((high ? 0.36 : flare ? 0.65 : 0.51) + r() * 0.22) * spread
      const dx = Math.cos(a) * d,
        dz = Math.sin(a) * d
      const width = radius * (flare ? 1.66 : 1.54) * spread
      const reach = resort ? crownRoom(resort, x, z, dx, dz, width) : 1
      const cx = x + dx * reach,
        cz = z + dz * reach
      const level = h + radius * (r() * 0.36 + (high ? 0.14 : -0.36)) * lift
      const height = radius * (0.87 + r() * 0.51) * lift
      const cy = street ? Math.max(level, 8.8 + 0.42 * height) : level
      const fork = near && !high
      if (fork) out.fork(v3(x, crotch, z), v3(cx, cy, cz), limb)
      // Break the even ring of light around the fork. One high leader
      // carries last season's flush; its neighbour is still in shade.
      const leader = high && (column || (i === 1) === (vigor > 0.46))
      const flush = this.fullDistrict ? (cy - h) / (radius * lift) : r() - 0.48
      const color = high
        ? leader || flush > 0.42
          ? leafTip[tint]
          : green[tint]
        : flush < -0.24
          ? leafShade[tint]
          : green[tint]
      // Only the surveyed open runs can take a second tier extending
      // along the verge. Turn the low lips outwards over the branches,
      // with broad, darker shelves and a narrower head between them.
      let turn = resort ? a : axis,
        opening = 1
      if (axis !== undefined && !resort) {
        if (Math.cos(a - axis) < 0) turn = axis + Math.PI
        opening = high ? (leader ? 1.15 : fan) : 1.88 - 0.55 * vigor * (i / n)
      }
      this.spray(
        cx,
        cy,
        cz,
        width * reach,
        height,
        radius * 1.22 * spread * reach,
        color,
        turn,
        opening,
        fork ? 0 : x - cx,
        fork ? 0 : Math.min(cy, h - 0.026 * radius) - cy,
        fork ? 0 : z - cz,
      )
      // Rusty flower panicles skim the outer shoots rather than hanging
      // separate red spheres outside the silhouette.
      if (kind === 'flower' && high)
        this.spray(
          cx,
          cy + radius * 0.24,
          cz,
          radius * 1.08 * spread * reach,
          radius * 0.34,
          radius * 0.89 * spread * reach,
          r() < 0.6 ? 0xa86837 : 0xa75132,
          axis,
          1 + (fan - 1) * 0.48,
          0,
          -radius * 0.24,
        )
    }
    const mid = (h + radius) * 0.5
    fixture(this.fixtures, out, first, 'wood', x, mid, z, Math.hypot(mid, radius * 1.04))
  }

  hedge(x: number, z: number, w: number, d: number, yaw = 0): void {
    // Separate stone troughs, so one impact doesn't erase an entire frontage.
    const alongX = w > d,
      length = Math.max(w, d),
      width = Math.min(w, d)
    const n = Math.ceil(length / 4),
      step = length / n
    const out = this.plants,
      r = this.random
    const turn = yaw ? yawQuat(yaw) : undefined
    const u = alongX ? Math.cos(yaw) : -Math.sin(yaw)
    const v = alongX ? Math.sin(yaw) : Math.cos(yaw)
    // One masonry lot per frontage, including both halves of a long
    // trough. Keep the original bearing boxes and plant stream intact.
    const lot = (Math.floor(x / 17) + 3 * Math.floor(z / 19)) & 3
    const stone = (width > 1.35 ? gardenStone : medianStone)[lot]
    // A single stock along each clipped curb strip. Deeper entrance
    // troughs take copper-leaved crotons between banks of glossy green.
    let stock = -1
    for (let i = 0; i < n; i++) {
      const first = out.count
      const offset = (i + 0.5) * step - length * 0.5
      const cx = x + u * offset,
        cz = z + v * offset
      const sx = alongX ? step - 0.05 : width,
        sz = alongX ? width : step - 0.05
      out.shape(Shape.Box, cx, 0.3, cz, sx, 0.61, sz, stone, Material.Concrete, turn)
      out.shape(Shape.Box, cx, 0.61, cz, sx - 0.16, 0.12, sz - 0.16, 0x483b2b, Material.Earth, turn)
      const bushes = Math.ceil(step / (width * 0.74))
      for (let j = 0; j < bushes; j++) {
        const t = step * ((j + 0.5) / bushes - 0.5)
        const off = (r() - 0.5) * (alongX ? 0.27 : -0.27)
        const height = 0.91 + r() * 0.91
        const flush = r()
        if (stock < 0) stock = Math.floor(flush * green.length)
        const color =
          width > 1.35 && flush < 0.16
            ? 0x904729
            : height > 1.62 && flush > 0.46
              ? leafTip[stock]
              : height < 1.19
                ? leafShade[stock]
                : green[stock]
        this.spray(
          cx + u * t - v * off,
          0.88,
          cz + v * t + u * off,
          width * 1.18,
          height,
          width * 1.08,
          color,
          this.fullDistrict ? yaw + (alongX ? 0 : Math.PI / 2) : undefined,
          this.fullDistrict ? 1.15 + off : 1,
          0,
          -0.26,
        )
      }
      fixture(this.fixtures, out, first, 'concrete', cx, 0.8, cz, Math.hypot(sx / 2, sz / 2, 0.8))
    }
  }
}

export function pool(
  out: Batch,
  x: number,
  z: number,
  y: number,
  length: number,
  fixtures?: Fixture[],
): void {
  const n = fixtures ? Math.ceil(length / 4) : 1
  const step = length / n
  for (let i = 0; i < n; i++) {
    const first = out.count
    const cz = z - length / 2 + step * (i + 0.5)
    const left = i === 0 ? 1 : 0,
      right = i === n - 1 ? 1 : 0
    out.box(
      x - 1.52,
      y + 0.1,
      cz + (right - left) * 0.5,
      8.66,
      0.2,
      step + left + right,
      0xbe9775,
      Material.Stone,
    )
    out.box(x - 1.2, y + 0.24, cz, 7.27, 0.16, step, 0xfff5d9)
    const waterZ = cz + (left - right) * 0.18,
      d = step - (left + right) * 0.36
    out.box(x - 1.2, y + 0.33, waterZ, 6.65, 0.06, d, 0x116071, Material.Glass)
    out.box(x - 1.2, y + 0.36, waterZ, 6.28, 0.04, d, 0x179fae, Material.Glass)
    if (i === 0) {
      for (let j = 0; j < 3; j++)
        out.box(
          x - 1.2,
          y + 0.39,
          z - length / 2 + 0.65 + j * 0.45,
          6.24,
          0.04,
          0.43,
          [0x9ce6de, 0x73d9d8, 0x59cacf][j],
          Material.Paint,
        )
    }
    fixture(
      fixtures,
      out,
      first,
      'concrete',
      x - 1.52,
      y + 0.2,
      cz + (right - left) * 0.5,
      Math.hypot(4.33, (step + left + right) / 2),
    )
  }
  // The deck and furniture share a short breakable station. No freestanding
  // umbrellas left in the air when only a section of pool coping gives way.
  const chairs = Math.floor(length / 2)
  const spacing = (length + 2) / chairs
  for (let i = 0; i < chairs; i++) {
    const cz = z - length * 0.5 - 1 + spacing * (i + 0.5)
    const first = out.count
    out.box(x + 4.33, y + 0.1, cz, 3.04, 0.2, spacing - 0.015, 0xc6a685, Material.Stone)
    out.box(x + 3.94, y + 0.31, cz, 1.61, 0.23, 0.64, 0x886247, Material.Wood)
    out.box(x + 3.94, y + 0.47, cz, 1.92, 0.12, 0.79, cream, Material.Paint)
    out.shape(
      Shape.Wedge,
      x + 4.57,
      y + 0.78,
      cz,
      0.79,
      0.53,
      0.75,
      0xf5eddd,
      Material.Paint,
      yawQuat(Math.PI / 2),
    )
    if (i % 3 !== 1) {
      fixture(fixtures, out, first, 'wood', x + 4.33, y + 0.52, cz, 2.02)
      continue
    }
    out.shape(
      Shape.Cylinder,
      x + 4.2,
      y + 1.42,
      cz + 0.81,
      0.07,
      2.56,
      0.07,
      0x706354,
      Material.Wood,
    )
    out.shape(
      Shape.Cone,
      x + 4.2,
      y + 2.7,
      cz + 0.81,
      2.74,
      0.63,
      2.74,
      i % 2 ? 0xeec994 : 0xffebcf,
      Material.Paint,
    )
    fixture(fixtures, out, first, 'wood', x + 4.33, y + 1.5, cz + 0.32, 2.61)
  }
}

export function lamp(
  out: Batch,
  gardens: Gardens,
  x: number,
  z: number,
  dx: number,
  dz: number,
  y = 0,
): void {
  const first = out.count
  const a = v3(x, y + 7.3, z),
    b = v3(x + dx * 2.3, y + 7.92, z + dz * 2.3)
  out.shape(Shape.Cylinder, x, y + 3.63, z, 0.135, 7.36, 0.135, steel, Material.Metal)
  out.beamBetween(a, b, 0.105, steel)
  out.box(b.x, b.y, b.z, dx ? 0.95 : 0.37, 0.23, dz ? 0.95 : 0.37, 0xd8d5bf, Material.Metal)
  // The bridge walk is 205 mm above its carriageway. Keep the flange
  // seated on that ledge, not buried in it or raised off the quay.
  const plate = y + (y ? 0.26 : 0.17)
  out.box(x, (plate + y) / 2, z, 0.52, plate - y, 0.52, 0x444d4e, Material.Metal)
  out.shape(Shape.Cylinder, x, plate + 0.044, z, 0.246, 0.095, 0.246, steel, Material.Metal)
  fixture(gardens.fixtures, out, first, 'steel', x + dx * 1.2, y + 4, z + dz * 1.2, 4.34)
}

function signal(out: Batch, gardens: Gardens, x: number, z: number, side: number): void {
  const first = out.count
  const end = x - side * 7.8
  out.box(x, 3.2, z, 0.22, 6.4, 0.22, steel, Material.Metal)
  out.box((x + end) / 2, 6.22, z, 7.96, 0.18, 0.18, steel, Material.Metal)
  out.box(end, 5.72, z, 0.53, 1.29, 0.46, 0x303739, Material.Metal)
  for (let i = 0; i < 3; i++) {
    out.shape(
      Shape.Ellipsoid,
      end,
      6.13 - 0.42 * i,
      z + side * 0.23,
      0.28,
      0.27,
      0.14,
      i === 2 ? 0x48c997 : 0x552d28,
      Material.Glass,
      undefined,
      i === 2 ? 0.55 : 0,
    )
  }
  out.box(end + side * 2.65, 6.5, z, 2.8, 0.82, 0.12, 0x396c5e, Material.Paint)
  out.box(end + side * 2.65, 6.49, z + side * 0.07, 1.73, 0.09, 0.02, 0xe9e5d8, Material.Paint)
  out.box(x, 0.086, z, 0.55, 0.18, 0.55, 0x444d4e, Material.Metal)
  fixture(gardens.fixtures, out, first, 'steel', (x + end) / 2, 3.46, z, 5.4)
}

// Coordinates on each run are longitudinal metres and signed lateral offset.
// Leave the intersections to the crossing road; keep paint in short pieces so
// the marking shader can take each end down into a different part of a crater.
function run(
  out: Batch,
  horizontal: boolean,
  axis: number,
  width: number,
  from: number,
  to: number,
  enter: boolean,
  exit: boolean,
  gardens: Gardens,
): void {
  const boulevard = width === 21
  const half = width / 2
  const paint = (
    s: number,
    offset: number,
    length: number,
    w: number,
    color: number,
    h = 0.028,
  ) => {
    out.box(
      horizontal ? s : axis + offset,
      h * 0.5 + 0.012,
      horizontal ? axis + offset : s,
      horizontal ? length : w,
      h,
      horizontal ? w : length,
      color,
      Material.Marking,
    )
  }
  const start = from + (enter ? 4.1 : 0),
    end = to - (exit ? 4.1 : 0)
  // Leave the original planting setback behind the two-metre hold line.
  const first = from + (enter ? 2 : 0),
    last = to - (exit ? 2 : 0)
  for (const side of [-1, 1]) {
    const walk = half + 1.24
    for (let a = from; a < to - 0.1; a += 5) {
      const len = Math.min(5, to - a)
      const ramp = (enter && a === from) || (exit && a + len >= to - 1.6)
      paint(a + len / 2, side * walk, len - 0.025, 2.36, 0xc6987f, ramp ? 0.045 : 0.11)
      paint(
        a + len / 2,
        side * (half + 0.16),
        len - 0.015,
        0.32,
        ramp ? ochre : cream,
        ramp ? 0.06 : 0.152,
      )
      const channel = side * (half - 0.27)
      if (!ramp && len > 2.6 && (a - from) % 20 === 0) {
        paint(a + 0.53, channel, 1.025, 0.5, 0x80776e, 0.017)
        paint(a + 1.5, channel, 0.91, 0.5, 0x312f2e, 0.017)
        for (let j = -3; j <= 3; j++)
          paint(a + 1.5 + j * 0.125, channel, 0.047, 0.5, 0x817a6d, 0.033)
        paint(a + (len + 1.96) / 2, channel, len - 1.99, 0.5, 0x80776e, 0.017)
      } else paint(a + len / 2, channel, len - 0.034, 0.5, 0x958a7a, 0.017)
    }
    const incoming = horizontal ? side : -side
    for (let a = first; a < last - 0.1; a += 6) {
      const len = Math.min(6, last - a)
      const s = a + len / 2
      if (width > 12 || side > 0)
        paint(s, width > 12 ? side * (boulevard ? 1.39 : 0.18) : 0, len, 0.15, ochre)
      paint(s, side * (half - (width > 12 ? 0.67 : 2.64)), len, 0.14, 0xbdb9ac)
      if (width > 12) {
        const solid = incoming > 0 ? exit && last - s < 7 : enter && s - first < 7
        paint(s, side * (boulevard ? 5.4 : 3.6), solid ? len : len * 0.46, 0.17, stripe)
      }
    }
    if (boulevard) {
      for (let s = from + 6; s < to - 3; s += 9.3) {
        const offset = side * (half + 1.52)
        paint(s, offset, 1.72, 1.45, 0x5b4937, 0.142)
        gardens.palm(axis + offset, s)
      }
      lamp(out, gardens, axis + side * (half + 0.65), (start + end) / 2 + side * 5, -side, 0)
    }
    if (!(side < 0 ? enter : exit)) continue
    const edge = side < 0 ? from : to
    if (boulevard || (horizontal && Math.abs(edge - BOULEVARD) === 10.5)) {
      const count = Math.floor((width - 1.34) / 1.26)
      const pitch = (width - 1.34) / count
      for (let i = 0; i < count; i++)
        paint(edge - side * 0.73, (i - (count - 1) / 2) * pitch, 1.45, 0.55, stripe)
    } else {
      for (let i = -half + 0.65; i < half - 0.65; i += 4) {
        const length = Math.min(4, half - 0.65 - i)
        paint(edge - side * 0.12, i + length / 2, 0.17, length, 0xcac6ba)
        paint(edge - side * 1.37, i + length / 2, 0.17, length, 0xcac6ba)
      }
    }
    const inner = boulevard ? 1.39 : 0.18
    const span = half - 0.67 - inner
    const lanes = width > 12 ? 2 : 1
    for (let i = 0; i < lanes; i++)
      paint(
        edge - side * 1.79,
        incoming * (inner + ((i + 0.5) * span) / lanes),
        0.37,
        span / lanes,
        stripe,
      )
    if (end - start < 16 || width < 15) continue
    const s = edge - side * 9.2,
      offset = incoming * (boulevard ? 3.3 : 1.8)
    paint(s, offset, 2.5, 0.26, stripe)
    out.shape(
      Shape.Triangle,
      horizontal ? s + side * 1.9 : axis + offset,
      0.046,
      horizontal ? axis + offset : s + side * 1.9,
      1.39,
      0.03,
      1.62,
      stripe,
      Material.Marking,
      yawQuat(horizontal ? (-side * Math.PI) / 2 : side < 0 ? Math.PI : 0),
    )
  }
  if (boulevard && end > start + 3) {
    for (let a = start; a < end - 0.1; a += 5) {
      const len = Math.min(5, end - a)
      paint(a + len / 2, 0, len, 2.4, cream, 0.17)
      paint(a + len / 2, 0, len, 1.78, 0x697043, 0.198)
    }
    for (let s = start + 2.6; s < end - 1; s += 8.2) gardens.palm(axis, s)
  }
}

// Shop units face along local +Z. Each unit includes its own uprights and
// register of glass, transom and sloping canvas, independent of adjacent bays.
const fold = axisAngle(v3(1, 0, 0), 0.22)
const canvas = [0xa74530, 0xbb5739, 0xe7c797, 0x2b625d, 0xddac68, 0x873f2e]
function arcade(
  out: Batch,
  gardens: Gardens,
  x: number,
  z: number,
  yaw: number,
  bays: number,
  start: number,
): void {
  const turn = yawQuat(yaw),
    pitch = quatMul(turn, fold)
  const c = Math.cos(yaw),
    s = Math.sin(yaw)
  const w = 4.32
  for (let i = 0; i < bays; i++) {
    const first = out.count
    const u = w * (i - (bays - 1) / 2)
    const cx = x + u * c,
      cz = z + u * s
    const shade = canvas[(start + (i >> 1)) % canvas.length]
    const depth = (Math.abs(s) > 0.7 ? 1.57 : 2.18) + ((start + i) % 3) * 0.23
    const edge = 2.86 - depth * 0.11
    const box = (
      side: number,
      y: number,
      forward: number,
      width: number,
      height: number,
      d: number,
      color: number,
      mat: Material,
    ) =>
      out.rotatedBox(
        cx + c * side - s * forward,
        y,
        cz + s * side + c * forward,
        width,
        height,
        d,
        turn,
        color,
        mat,
      )
    box(0, 1.46, 0.28, w, 2.91, 0.44, 0x253a3b, Material.Metal)
    box(-0.63, 1.38, 0.51, 2.68, 2.05, 0.07, 0x487579, Material.Glass)
    box(1.32, 1.18, 0.51, 1.05, 2.28, 0.08, 0x214352, Material.Glass)
    box(0, 2.8, 0.54, w, 0.46, 0.24, cream, Material.Stone)
    box(-2.03, 1.48, 0.56, 0.19, 2.96, 0.32, 0xb49970, Material.Stone)
    box(0, 0.09, 1.46, w - 0.02, 0.18, 2.14, 0xad8c71, Material.Stone)
    const mid = 0.55 + depth * 0.5
    out.rotatedBox(
      cx - s * mid,
      2.86,
      cz + c * mid,
      w - 0.09,
      0.1,
      depth + 0.1,
      pitch,
      shade,
      Material.Paint,
    )
    box(0, edge - 0.1, depth + 0.55, w - 0.08, 0.24, 0.07, shade, Material.Paint)
    box(0, edge - 0.2, depth + 0.59, w - 0.1, 0.048, 0.04, cream, Material.Paint)
    for (const side of [-2, 2])
      box(side, edge * 0.5, depth + 0.46, 0.086, edge, 0.086, steel, Material.Metal)
    fixture(gardens.fixtures, out, first, 'glass', cx - s * mid, 1.57, cz + c * mid, 3.22)
  }
}

function terrace(out: Batch, gardens: Gardens, x: number, z: number, count: number): void {
  // Terracotta perimeter and small-format pavement follow ground deformation.
  for (let i = 0; i < count; i++) {
    const cx = x + (i - (count - 1) / 2) * 3.68
    for (const side of [-1, 1]) {
      out.box(
        cx,
        0.035,
        z + side * 1.14,
        3.64,
        0.07,
        2.24,
        (i + side) % 3 ? 0xbb9379 : 0xc69c82,
        Material.Marking,
      )
      out.box(cx, 0.046, z + side * 2.38, 3.66, 0.09, 0.2, cream, Material.Marking)
    }
    const first = out.count
    out.shape(Shape.Cylinder, cx, 0.82, z, 1.14, 0.09, 1.14, 0xd7ba8e, Material.Wood)
    out.box(cx, 1.24, z, 0.087, 2.48, 0.087, steel, Material.Metal)
    for (const side of [-1, 1]) {
      out.box(cx, 0.31, z + side * 0.84, 0.57, 0.49, 0.49, 0x73533a, Material.Wood)
      out.box(cx, 0.73, z + side * 1.06, 0.59, 0.52, 0.08, 0x956949, Material.Wood)
    }
    out.shape(
      Shape.Cone,
      cx,
      2.53,
      z,
      2.84,
      0.67,
      2.84,
      i % 3 === 0 ? 0xc35136 : 0xf0d6ab,
      Material.Paint,
    )
    fixture(gardens.fixtures, out, first, 'wood', cx, 1.45, z, 1.86)
  }
}

function shelter(
  out: Batch,
  gardens: Gardens,
  x: number,
  z: number,
  side: number,
  rearDoor = false,
): void {
  // On the departure side of the junction, align the rear doors with
  // the shelter so the tail clears the crossing and the stop bar.
  const lane = BOULEVARD + side * 8.2
  const mid = z + side * (rearDoor ? -3.45 : 2)
  for (let i = -1; i <= 1; i++)
    out.box(lane, 0.012, mid + i * 4.2, 3.04, 0.014, 4.2, 0x756c60, Material.Marking)
  for (const end of [-1, 1]) {
    out.box(lane, 0.032, mid + end * 6.23, 3.04, 0.022, 0.16, ochre, Material.Marking)
    out.box(lane - side * 1.46, 0.032, mid + end * 5.17, 0.15, 0.022, 2.12, ochre, Material.Marking)
  }
  const first = out.count
  out.box(x, 2.69, z, 2.05, 0.17, 4.86, 0xe5dbc9, Material.Metal)
  out.box(x - side, 2.52, z, 0.09, 0.25, 4.86, 0x30737a, Material.Paint)
  out.box(x + 0.73 * side, 1.44, z, 0.09, 2.27, 4.21, 0x537784, Material.Glass)
  for (const end of [-1, 1])
    out.box(x + 0.75 * side, 1.32, z + end * 2.14, 0.16, 2.65, 0.16, steel, Material.Metal)
  out.box(x + side * 0.36, 0.59, z, 0.59, 0.12, 3.25, 0x975938, Material.Wood)
  out.box(x, 1.42, z + 2.08, 1.56, 2.42, 0.12, 0x274553, Material.Metal)
  out.box(x, 1.53, z + 2.16, 1.32, 1.82, 0.05, 0xeab867, Material.Paint)
  fixture(gardens.fixtures, out, first, 'steel', x, 1.39, z, 2.98)
}

function gardenCourts(out: Batch, gardens: Gardens): void {
  const east = -Math.PI / 2,
    west = Math.PI / 2
  arcade(out, gardens, -78, -50, 0, 5, 3)
  arcade(out, gardens, 17, -47, 0, 5, 2)
  arcade(out, gardens, 32, -62, east, 5, 2)
  arcade(out, gardens, -33.18, 25.98, -0.055, 4, 4)
  arcade(out, gardens, 24, 19, 0, 3, 0)
  arcade(out, gardens, 33, 4, east, 5, 0)
  arcade(out, gardens, 72, 15, 0, 3, 5)
  arcade(out, gardens, 63, 0, west, 5, 5)
  arcade(out, gardens, 72, 86, 0, 3, 1)
  arcade(out, gardens, 25, 67, Math.PI, 3, 3)
  arcade(out, gardens, -33, 58, Math.PI, 4, 2)
  terrace(out, gardens, 72, 21.9, 4)
  terrace(out, gardens, 23, 25.2, 3)
  terrace(out, gardens, -78, -43.3, 4)
  terrace(out, gardens, 24, 59.7, 4)
  terrace(out, gardens, -33, 52, 3)
  shelter(out, gardens, 35.86, -76.35, -1)
  shelter(out, gardens, 60.14, 27.8, 1, true)
  shelter(out, gardens, 35.86, 55.65, -1)

  // Three distinct courtyards. Shading comes from the surrounding tree
  // canopies, not an opaque decal across the displaceable street.
  pool(out, 6.9, 6, 0, 20, gardens.fixtures)
  pool(out, 72, -62, 0, 24, gardens.fixtures)
  pool(out, -78, 22, 0, 15, gardens.fixtures)
  gardens.hedge(13.6, 6, 1.1, 23)
  gardens.hedge(7, 18.6, 10, 1.55)
  gardens.hedge(72, -45, 16, 1.65)
  gardens.hedge(72, -80, 16, 1.65)
  gardens.hedge(23, 29.1, 17, 1.65)
  gardens.hedge(-38.4, -41, 11, 1.5)
  gardens.hedge(-22, -41, 8, 1.5)
  gardens.hedge(10, -40, 8, 1.6)
  gardens.hedge(24, -40, 8, 1.6)
  gardens.hedge(-86.2, 22, 1.54, 16)
  gardens.hedge(-70.7, 22, 1.72, 15)
  gardens.hedge(72, 26.5, 14, 1.66)
  gardens.hedge(24.4, 55.7, 16, 1.49)
  gardens.hedge(72, 91.9, 12, 1.6)
  for (const z of [-74, -65, -60, -51]) {
    gardens.palm(64, z)
    gardens.palm(80, z + 1.6)
  }
  for (const x of [-90, -67, -42, -20, 4, 30]) {
    gardens.palm(x, -39.6)
    gardens.palm(x, -82)
  }
  for (const z of [-12, 0, 15, 27, 51, 64, 88]) {
    gardens.palm(-18.5, z)
    gardens.palm(-61.5, z + 2)
  }
  for (const [x, z] of [
    [-90, 14],
    [-88, 22],
    [-67, 15],
    [-66, 26],
    [-40, -10],
    [4.4, -8],
    [12, -9],
    [12, 21],
    [3, 24],
    [64, 26],
    [81, 21],
    [63, -48],
    [81, -78],
    [-42, -44],
    [30, -44],
    [12, 58],
    [-88, 71],
  ]) {
    gardens.palm(x, z)
    gardens.palm(x + 1.65, z + 1.9, 5.8 + 1.4 * Math.cos(x))
    gardens.grove(x - 0.8, z + 1.6, 1.63)
  }
  for (const x of [-91, -85, -64, -43, -23, 7, 18, 31, 68, 78]) {
    gardens.grove(x, 50, 2.8)
    gardens.grove(x, 95, 2.35)
  }
  for (const z of [-76, -54, -10, 12, 29, 76, 90]) {
    gardens.grove(-101, z, 3.4)
    gardens.grove(85, z, 2.4)
  }
  for (const [x, z] of [
    [-95, 21],
    [-90, 28],
    [-66, 30],
    [6, 28],
    [32, 27],
    [66, 30],
    [78, 29],
    [-94, -42],
    [-63, -42],
    [-39, -81],
    [-23, -80],
    [6, -81],
    [27, -80],
    [66, -83],
    [78, -83],
    [-94, 74],
    [-88, 80],
    [-23, 56],
    [64, 93],
    [79, 93],
  ])
    gardens.grove(x, z, 2.66 + 0.52 * Math.sin(x + z))
}

export function layStreets(grid: TerrainGrid, roads: Road[], gardens: Gardens): Batch {
  const out = new Batch(3600)
  const avenues = [
    [-54, 12],
    [-7.5, 12],
    [BOULEVARD, 21],
  ]
  const streets = [
    [-93, 12],
    [BRIDGE_Z, 15],
    [39, 12],
    [105, 12],
  ]
  const south = grid.z + (grid.rows - 1) * grid.step
  const road = (
    horizontal: boolean,
    axis: number,
    width: number,
    start: number,
    end: number,
    crosses: number[][],
  ) => {
    const a = horizontal ? v3(start, 0, axis) : v3(axis, 0, start)
    const b = horizontal ? v3(end, 0, axis) : v3(axis, 0, end)
    roads.push({ a, b, width })
    const w = horizontal ? 0 : width / 2,
      d = horizontal ? width / 2 : 0
    const i0 = Math.ceil((a.x - w - grid.x) / grid.step),
      i1 = Math.floor((b.x + w - grid.x) / grid.step)
    const j0 = Math.ceil((a.z - d - grid.z) / grid.step),
      j1 = Math.floor((b.z + d - grid.z) / grid.step)
    for (let j = j0; j <= j1; j++)
      grid.material.fill(Material.Road, j * grid.cols + i0, j * grid.cols + i1 + 1)
    let from = start
    for (const [cross, size] of crosses) {
      run(out, horizontal, axis, width, from, cross - size / 2, from > start, true, gardens)
      from = cross + size / 2
    }
    run(out, horizontal, axis, width, from, end, true, false, gardens)
  }
  for (const [x, width] of avenues) road(false, x, width, grid.z, south, streets)
  for (const [z, width] of streets) {
    road(true, z, width, grid.x, z === BRIDGE_Z ? 66 : 78, avenues)
    for (const side of [-1, 1]) {
      signal(out, gardens, BOULEVARD + side * 11.26, z - side * (width / 2 + 0.88), side)
      for (const x of [-54, -7.5])
        lamp(out, gardens, x + side * 6.62, z + side * (width / 2 + 0.73), -side, 0)
    }
  }
  gardenCourts(out, gardens)
  return out
}
