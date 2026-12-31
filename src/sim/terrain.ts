import {
  TAU,
  alignY,
  clamp,
  hash32,
  quat,
  quatMul,
  rng,
  rotate,
  set,
  v3,
  yawQuat,
  type V3,
} from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import type { DrawFrame, TerrainGrid, WaterPlane } from '../core/scene'
import { STEP, TERRAIN_ID, waterLevel, wetSample } from '../core/world'
import type {
  DamageEvent,
  DamageReceiver,
  DamageSink,
  RaySource,
  Terrain,
  World,
} from '../core/world'
import { CraterField, PATCH } from './crater'
import { dressFines } from './piles'

const UP = v3(0, 1, 0)
const DETACHED = 255
// A crack page suppresses duplicate cuts up to 22 m. The same byte's
// upper three bits count down the short slide onto a freshly exposed bed.
const EXTENT = 31
const CLEAR = 5

// Dust dulls exposed thermoplastic; heat darkens the binder too. The
// fragments aren't terrain decals, so bake this into their actual pigment.
function pigment(color: number, hot: boolean): number {
  const k = hot ? 0.52 : 0.81
  return (((color >> 16) * k) << 16) | ((((color >> 8) & 255) * k) << 8) | ((color & 255) * k)
}

const DASH = 1.2
const STRIPE = 2.4
const films = [
  { width: 0.13, color: 0xd3a154 },
  { width: 0.13, color: 0xddd8c8 },
  { width: 0.34, color: 0xddd8c8 },
]

// A few rigid sections share immutable skins. Never use the terrain-keyed
// Earth material on a flying underside, or the paint shader on moving paint.
function leaf(x: number, y: number, z: number) {
  const skins: Batch[] = []
  for (const hot of [false, true]) {
    const base = new Batch(4)
    base.shape(Shape.Slab, 0, -0.17 * y, 0, x, y * 0.66, z, hot ? 0x826c59 : 0xb7a38a, Material.Stone)
    base.shape(
      Shape.Slab,
      -0.02 * x,
      0.32 * y,
      0,
      x * 0.96,
      y * 0.36,
      z * 0.95,
      hot ? 0x312d2c : 0x47454a,
      Material.Road,
    )
    base.shape(
      Shape.Rock,
      0.15 * x,
      -0.06 * y,
      -0.14 * z,
      0.22 * x,
      y * 0.85,
      0.24 * z,
      0x978773,
      Material.Ruin,
    )
    base.shape(
      Shape.Rock,
      -0.23 * x,
      -0.31 * y,
      0.21 * z,
      x * 0.43,
      y * 0.42,
      z * 0.47,
      0x998166,
      Material.Ruin,
    )
    skins.push(base)
    // A clipped dash cannot donate a whole stop bar. Short and long
    // remnants both end in a chip, entirely on the +Z half of the cap.
    for (const run of [DASH, STRIPE]) {
      for (const { width: band, color } of films) {
        const skin = new Batch(6)
        skin.words.set(base.words)
        skin.count = base.count
        const paint = pigment(color, hot)
        const tip = 0.18 * run
        const cy = 0.5 * y + 0.005
        skin.box(-0.11 * x - tip / 2, cy, 0.17 * z, run - tip, 0.012, band, paint, Material.Paint)
        skin.shape(
          Shape.Slab,
          -0.11 * x + (run - tip) / 2,
          cy,
          0.17 * z,
          tip,
          0.012,
          band,
          paint,
          Material.Paint,
        )
        skins.push(skin)
      }
    }
  }
  return { x, y, z, skins, volume: x * y * z }
}

const LEAVES = [leaf(4.45, 0.46, 2.12), leaf(5.7, 0.54, 2.38), leaf(4.95, 0.41, 2.65)]
const MAX_EJECTA = 10

interface Stripe {
  x: number
  z: number
  yaw: number
  color: number
  width: number
  length: number
}

// Fragments wait for their own patch to shear. Hold just the launch site
// and provenance, never a borrowed DamageEvent or an unspawned rigid body.
class Lift {
  post = 0
  originX = 0
  originZ = 0
  grade = 0
  scale = 0
  allowance = 0
  leaf = -1
  id = 0
  instigator = 0
  vent = false
  rigid = false
}

// One retained page per bearing patch. Sixteen independently replaceable
// 2 x 2 post runs share its contiguous instance buffer and culling sphere.
const TILES = PATCH / 2
const RUNS = TILES * TILES
class Dressing extends Batch {
  readonly first = new Uint16Array(RUNS + 1)
}

export class Ground extends CraterField implements Terrain, RaySource, DamageReceiver {
  private readonly crackPages: (Batch | undefined)[] = []
  private readonly fractured: Uint8Array
  private readonly slides: number[] = []
  private sliding = 0
  private readonly stripes = new Map<number, Stripe>()
  private readonly stripePoint = v3()
  private readonly selected = new Uint32Array(MAX_EJECTA)
  private readonly candidates: number[] = []
  private readonly patches: (Dressing | undefined)[] = []
  private readonly masks: Uint16Array
  private readonly disturbed: Uint8Array
  private readonly redraw: Uint32Array
  private queuedPages = 0
  private lastHalo = -1
  private dressed = false
  private spare = new Dressing()
  private readonly staging = new Batch()
  private readonly batches: Batch[] = []
  private frame: DrawFrame | undefined
  private registered = 0
  private readonly tilt = quat()
  private readonly rotation = quat()
  private readonly plateNormal = v3()
  private readonly lifts: Lift[] = []
  private readonly vents: Lift[] = []
  private waiting = 0
  private venting = 0
  private readonly slab = {
    material: 'asphalt' as 'asphalt' | 'concrete',
    skin: undefined as Batch | undefined,
    size: v3(),
    mass: 0,
    rotation: quat(),
    position: v3(),
    velocity: v3(),
    spin: v3(),
    cause: { id: 0, instigator: 0 },
  }
  private readonly crossing = v3()
  private readonly current = wetSample()
  private readonly fanPoint = v3()
  private readonly fanDirection = v3()
  readonly ripples = new Float32Array(12 * 4)
  private submerged = false
  private travel = 0
  private lastBeam = -Infinity
  private lastDust = -Infinity
  private lastTear = -Infinity
  private launched = 0

  constructor(
    private readonly world: World,
    grid: TerrainGrid,
    water: WaterPlane[],
  ) {
    super(grid, water, world.options.seed, world.options.light === 'storm')
    this.fractured = new Uint8Array(grid.heights.length)
    this.masks = new Uint16Array(this.across * Math.ceil(grid.rows / PATCH))
    this.disturbed = new Uint8Array(this.masks.length)
    this.redraw = new Uint32Array(this.masks.length)
    this.indexStripes(world)
  }

  ripple(x: number, z: number, amplitude: number): boolean {
    return waterLevel(this.world, x, z) > -Infinity && this.markRipple(x, z, amplitude)
  }

  // Coalesce surface detail only; these rings never inject hydraulic work.
  // Keep the first contact time even if a stronger stroke follows it.
  private markRipple(x: number, z: number, amplitude: number): boolean {
    const now = this.world.time,
      rings = this.ripples
    let slot = -1,
      weakest = amplitude
    for (let i = 0; i < rings.length; i += 4) {
      const age = now - rings[i + 2],
        height = rings[i + 3]
      if (height && age < 0.22 && (rings[i] - x) ** 2 + (rings[i + 1] - z) ** 2 < 16) {
        if (height >= amplitude) return false
        rings[i + 3] = amplitude
        return true
      }
      const remaining = age >= 5.5 ? 0 : height / (1 + 1.8 * age)
      if (remaining < weakest) {
        weakest = remaining
        slot = i
      }
    }
    if (slot < 0) return false
    rings[slot] = x
    rings[slot + 1] = z
    rings[slot + 2] = now
    rings[slot + 3] = amplitude
    return true
  }

  // Split the displaced sheet into two outward jets. Stop a fan at the
  // quay instead of spraying through the pavement or onto a dry deck.
  private fan(at: V3, dx: number, dz: number, strength: number): void {
    const spread = 4.3 + 0.9 * strength
    // A retreat can leave a dry strip between two still-wet endpoints.
    const taps = this.world.hydraulics?.active ? Math.ceil(spread / this.grid.step) : 1
    for (let side = -1; side <= 1; side += 2) {
      const nx = 0.28 * dx - side * 0.96 * dz,
        nz = 0.28 * dz + side * 0.96 * dx
      for (let k = 1; k <= taps; k++) {
        const reach = spread * (k / taps)
        const x = at.x + nx * reach,
          z = at.z + nz * reach
        const sea = waterLevel(this.world, x, z)
        if (sea === -Infinity || this.world.structures.bearingHeight(x, z, sea + 4) > sea) break
        if (k < taps) continue
        const p = set(this.fanPoint, x, sea, z)
        const d = set(this.fanDirection, nx, 0.48, nz)
        this.world.effects.burst('splash', p, strength * 0.46, d)
      }
    }
  }

  private fountain(hit: DamageEvent, hot: boolean): void {
    const at = this.spray
    const energy = (hit.amount + 0.24 * Math.abs(hit.impulse)) * this.splash
    const force = Math.min(3.2, Math.sqrt(energy) * 0.19)
    if (force <= 0.14 || !this.ripple(at.x, at.z, force * (hot ? 0.22 : 0.54))) return
    // A pressure front travels beneath a bridge; a fountain cannot
    // pass through the still-supported deck to appear on the road.
    const effects = this.world.effects
    if (this.world.structures.bearingHeight(at.x, at.z, at.y + 4) <= at.y)
      effects.burst(hot ? 'steam' : 'splash', at, force, UP)
    effects.sound('splash', at, Math.min(1, force))
    if (force > 1.45 && Math.max(hit.radius, hit.endRadius) >= 4) {
      const dir = hit.direction
      const angle =
        dir && (dir.x || dir.z) ? Math.atan2(dir.z, dir.x) : (hash32(hit.id) / 4294967296) * TAU
      this.fan(at, Math.cos(angle), Math.sin(angle), force)
    }
  }

  applyDamage(hit: DamageEvent, damage: DamageSink): void {
    this.deform(hit)
    const hot = hit.kind === 'beam' || hit.kind === 'thermal'
    if (this.splash) this.fountain(hit, hot)
    if (this.volume < 0.06) return
    const { tick, effects } = this.world
    const at = this.strike
    // Water suppresses the airborne plume, not the fracture itself. A cut
    // can straddle the shoreline; its outlets test their own release sites.
    const submerged = waterLevel(this.world, at.x, at.z) > at.y
    const scale = clamp(Math.cbrt(this.volume) * 0.38, 0.2, 2.8)
    const folding = this.shoulder.x !== 0 || this.shoulder.z !== 0
    // Only a fresh mechanical break can tear up a lane. A glancing shock,
    // walking print or a recut through exposed soil cannot replay the rip.
    const tear = !hot && this.roadWork >= 6 && hit.amount * (hit.groundCoupling ?? 1) >= 22
    if (
      tear &&
      tick - this.lastTear >= 18 &&
      waterLevel(this.world, this.tear.x, this.tear.z) <= this.tear.y
    ) {
      const load = Math.min(1, Math.sqrt(this.roadWork / 110))
      effects.sound('asphalt', this.tear, 0.52 + 0.48 * load, 1.09 - 0.23 * load)
      this.lastTear = tick
    }
    if (
      !submerged &&
      (tick - this.lastDust >= 4 || (this.fracture > 20 && this.lastDust !== tick))
    ) {
      // The weapon already vented at contact. Leave the leading edge
      // visible until its own moving outlets open along the fracture.
      effects.burst('dust', at, folding ? scale * 0.39 : scale, UP)
      if (this.fracture > 0) {
        if (!folding || !this.spall(scale)) effects.burst('chips', at, scale * 0.8, UP)
        if (!tear) effects.sound('rubble', at, Math.min(0.85, scale * 0.55), hot ? 1.15 : 0.88)
      }
      this.lastDust = tick
    }
    if (!this.cracked && !this.fracture) return
    const radius = Math.max(this.grid.step, Math.min(22, Math.max(hit.radius, hit.endRadius)))
    if (this.paving === Material.Road || this.paving === Material.Concrete)
      this.fissures(this.fracture ? radius : radius * 0.65, hit)
    // A shallow rut cracks the wearing course, but only a primary, fresh
    // breakthrough can start a generation of independent projectiles.
    if (this.fracture) this.launch(hit, damage, hot, submerged, tear, scale, radius)
  }

  private launch(
    hit: DamageEvent,
    damage: DamageSink,
    hot: boolean,
    submerged: boolean,
    tear: boolean,
    scale: number,
    radius: number,
  ): void {
    const at = this.strike
    const rigid = !hit.parentId && this.launched < MAX_EJECTA
    // Secondary explosions can still blow powder out of a fresh shear.
    // Keep these outlets on the same moving front, never another impulse.
    const vent = !hot && this.plates >= 6 && scale > 1.2 && (rigid || hit.kind === 'blast')
    if (!rigid && !vent) return
    if (rigid && !hot && !submerged && this.fracture > 9 && this.volume > 12) {
      damage.enqueue(
        {
          source: TERRAIN_ID,
          kind: 'kinetic',
          amount: 0,
          from: at,
          radius: 1.35 * radius,
          impulse: Math.min(35, 15 * scale),
          direction: UP,
        },
        hit,
      )
    }
    // Only the freshly severed course can supply ejecta. Keep the heaved
    // quarter of the cut and the independently tracked loose fill out of it.
    const g = this.grid
    const area = this.plates * g.step * g.step
    let stock = Math.min(0.19 * area, 0.75 * this.volume)
    const limit = rigid
      ? Math.min(MAX_EJECTA - this.launched, this.plates, Math.ceil(area / 9), hot ? 1 : 8)
      : 2
    const leaves =
      rigid && tear ? this.selectLeaves(Math.min(stock, this.roadArea * 0.19), limit, radius) : 0
    for (let k = 0; k < leaves; k++) stock -= LEAVES[k].volume
    // Spend the remaining cut on smaller independent spalls. Sampling a
    // stratum never adds a second body through the middle of a rising leaf.
    let count = leaves
    const pieces = !leaves || stock > 0.08 ? limit - leaves : 0
    for (let k = 0; k < pieces; k++) {
      const t = (hash32(this.seed ^ hit.id ^ (k * 0x19ec7)) & 65535) / 65536
      const first = Math.floor((k * this.plates) / pieces)
      const next = Math.floor(((k + 1) * this.plates) / pieces)
      const i = this.platePost(first + Math.floor(t * (next - first)))
      if (leaves && this.nearLeaf(i, leaves, 4.8)) continue
      this.selected[count++] = i
    }
    for (let k = 0; k < count; k++) {
      const i = this.selected[k]
      // Swapping out a finished powder vent must never reorder the launch
      // queue: rigid bodies receive simulation IDs in release order.
      const lift = rigid
        ? (this.lifts[this.waiting] ??= new Lift())
        : (this.vents[this.venting] ??= new Lift())
      lift.post = i
      lift.originX = at.x
      lift.originZ = at.z
      const ready = this.shearIn(i) <= 0
      lift.grade = ready ? g.heights[i] - this.relief[i] : g.heights[i]
      lift.scale = scale
      lift.allowance = k < leaves ? LEAVES[k].volume : stock / (count - leaves)
      lift.leaf = k < leaves ? k : -1
      lift.id = hit.id
      lift.instigator = hit.instigator
      lift.rigid = rigid
      lift.vent = vent && (k === 0 || k === count - 1)
      if (ready) this.eject(lift)
      else if (rigid) this.waiting++
      else this.venting++
      if (rigid) this.launched++
    }
  }

  // The first stroke drives chips sideways from the two ends of the
  // loaded seam. Don't wait for, or borrow paint from, the rising shoulder.
  private spall(scale: number): boolean {
    const g = this.grid,
      at = this.strike,
      axis = this.shoulder
    let left = -1,
      right = -1,
      lo = 0,
      hi = 0
    for (let k = 0; k < this.plates; k++) {
      const i = this.platePost(k)
      if (this.shearIn(i) > 0) continue
      const dx = g.x + (i % g.cols) * g.step - at.x,
        dz = g.z + Math.floor(i / g.cols) * g.step - at.z
      const reach = dx * axis.x + dz * axis.z
      if (reach < lo) {
        lo = reach
        left = i
      } else if (reach > hi) {
        hi = reach
        right = i
      }
    }
    let emitted = false
    for (let side = -1; side <= 1; side += 2) {
      const pick = side < 0 ? left : right
      if (pick < 0) continue
      const x = g.x + (pick % g.cols) * g.step,
        z = g.z + Math.floor(pick / g.cols) * g.step
      const y = g.heights[pick] - this.relief[pick]
      if (waterLevel(this.world, x, z) > y) continue
      const r = Math.hypot(x - at.x, z - at.z)
      const outward = set(this.fanDirection, (x - at.x) / r, 0.54, (z - at.z) / r)
      this.world.effects.burst('chips', set(this.fanPoint, x, y + 0.12, z), scale * 0.43, outward)
      emitted = true
    }
    return emitted
  }

  private nearLeaf(i: number, count: number, gap: number): boolean {
    const { cols, step } = this.grid
    for (let k = 0; k < count; k++) {
      const prior = this.selected[k]
      const u = (i % cols) - (prior % cols)
      const v = Math.floor(i / cols) - Math.floor(prior / cols)
      if ((u * u + v * v) * step * step < gap * gap) return true
    }
    return false
  }

  // Start at the inner shear seam, then follow the fold towards the
  // verges. Prefer real stripes and a throw towards a dry paved margin.
  // Timing is a preference, never a gate delaying a physical release.
  private selectLeaves(stock: number, limit: number, radius: number): number {
    const { cols, step, x, z } = this.grid
    const axis = this.shoulder
    const at = this.strike
    const inner = Math.max(3.4, 0.5 * radius)
    const candidates = this.candidates
    let count = 0,
      entries = this.plates
    while (count < LEAVES.length && count < limit && stock >= LEAVES[count].volume) {
      const prior = count ? this.shearIn(this.selected[count - 1]) : 0
      const more =
        count + 1 < LEAVES.length &&
        count + 1 < limit &&
        stock - LEAVES[count].volume >= LEAVES[count + 1].volume
      let best = -Infinity,
        pick = -1,
        kept = 0
      // Compact in plate order without disturbing the strata used for spalls.
      // Only the age and spacing change between picks. Cache the stripe score
      // and the landing survey; NaN means the score bound spared that survey.
      for (let k = 0; k < entries; k++) {
        const i = count ? candidates[3 * k] : this.platePost(k)
        if (count ? this.nearLeaf(i, count, 5.7) : this.skin[i] !== Material.Road) continue
        const delay = Math.max(0, this.shearIn(i))
        const penalty = count ? Math.abs(delay - prior - 3) * 0.18 : delay * 0.42
        let base = count ? candidates[3 * k + 1] : 0
        let runout = count ? candidates[3 * k + 2] : NaN
        if (!count || (Number.isNaN(runout) && base - penalty + 2 > best)) {
          const dx = x + (i % cols) * step - at.x,
            dz = z + Math.floor(i / cols) * step - at.z
          const range = Math.sqrt(dx * dx + dz * dz)
          if (!count) {
            if (range < inner) continue
            const side = (dx * axis.x + dz * axis.z) / range
            const stripe = this.stripes.get(i)
            base = (stripe ? 1.9 + Math.min(0.6, stripe.width) : 0) + 1.15 * side
          }
          if (base - penalty + 2 > best) {
            const reach = 1 + 10 / range
            const px = at.x + dx * reach,
              pz = at.z + dz * reach
            runout =
              waterLevel(this.world, px, pz) > -Infinity
                ? -2
                : this.surface(px, pz) === 'concrete'
                  ? 2
                  : 0
          }
        }
        const score = base - penalty + runout
        if (score > best) {
          best = score
          pick = i
        }
        if (more && this.relief[i] >= 0) {
          candidates[3 * kept] = i
          candidates[3 * kept + 1] = base
          candidates[3 * kept + 2] = runout
          kept++
        }
      }
      if (pick < 0) break
      stock -= LEAVES[count].volume
      this.selected[count++] = pick
      entries = kept
    }
    return count
  }

  private eject(lift: Lift): void {
    const g = this.grid,
      i = lift.post
    const x = g.x + (i % g.cols) * g.step,
      z = g.z + Math.floor(i / g.cols) * g.step
    if (this.fill(i) > 0.19) return
    const y = Math.max(lift.grade, g.heights[i])
    // A bore can overtake the shear front. Hand the real slab to debris
    // at its bearing, not at the free surface; only dry vents blow powder.
    const vent = lift.vent && waterLevel(this.world, x, z) <= y
    if (!vent && !lift.rigid) return
    const bits = hash32(this.seed ^ i ^ (lift.id * 0x19ec7))
    const a = (bits & 255) / 255,
      b = ((bits >>> 8) & 255) / 255,
      c = ((bits >>> 16) & 255) / 255,
      d = (bits >>> 24) / 255
    const leaf = LEAVES[lift.leaf]
    const angle = Math.atan2(z - lift.originZ, x - lift.originX) + (a - 0.5) * (leaf ? 0.28 : 0.89)
    const dx = Math.cos(angle),
      dz = Math.sin(angle)
    if (vent) {
      const at = set(this.fanPoint, x, y + 0.16, z)
      const outward = set(this.fanDirection, dx, 0.38 + 0.48 * b, dz)
      const force = lift.scale * (leaf ? 0.23 : 0.32 + 0.13 * c)
      this.world.effects.burst('chips', at, force, outward)
      this.world.effects.burst('dust', at, force * 0.77, outward)
    }
    if (!lift.rigid) return
    const slab = this.slab
    slab.material = this.skin[i] === Material.Road ? 'asphalt' : 'concrete'
    if (leaf) {
      this.curl(lift, x, z, dx, dz, angle, a, b, c, d)
      // The detached course (including the surveyed stripe) no longer
      // belongs to the bank, even if another cut later exposes this post.
      this.fractured[i] = DETACHED
      this.remesh(i % g.cols, Math.floor(i / g.cols))
    } else {
      slab.skin = undefined
      const thickness = 0.16 + 0.15 * a
      const ratio = 0.44 + 0.44 * d
      const size = Math.min(
        Math.min(1.8, lift.scale) * (0.71 + 1.32 * b),
        Math.sqrt(lift.allowance / (thickness * ratio)),
      )
      const speed = 1.8 + lift.scale * (1.7 + 3.9 * c)
      const rise = 2.7 + lift.scale * (1.6 + 2.1 * d)
      const tumble = 2.6 + 3.7 * a
      set(slab.size, size, thickness, size * ratio)
      yawQuat(angle + Math.PI * (b - 0.5), slab.rotation)
      set(slab.position, x, y + thickness * 0.61, z)
      set(slab.velocity, dx * speed, rise, dz * speed)
      set(slab.spin, -dz * tumble, (c - 0.5) * 2.6, dx * tumble)
    }
    slab.mass = slab.size.x * slab.size.y * slab.size.z * 2.25
    slab.cause.id = lift.id
    slab.cause.instigator = lift.instigator
    this.world.spawnDebris(slab)
  }

  private curl(
    lift: Lift,
    x: number,
    z: number,
    dx: number,
    dz: number,
    angle: number,
    a: number,
    b: number,
    c: number,
    d: number,
  ): void {
    const slab = this.slab
    const paint = this.stripes.get(lift.post)
    const { x: span, y: thickness, z: width, skins } = LEAVES[lift.leaf]
    set(slab.size, span, thickness, width)
    let finish = this.grid.scorch[lift.post] > 92 ? skins.length / 2 : 0
    if (paint && paint.length >= DASH && paint.width >= films[0].width - 1e-6) {
      if (paint.length >= STRIPE) finish += films.length
      finish += (paint.color & 255) < 150 ? 1 : paint.width >= films[2].width ? 3 : 2
    }
    slab.skin = skins[finish]
    // Paint fixes the course direction, not the direction of the blow.
    // Project the bearing onto the radial axis to pitch about the actual
    // outside corner, then split work by its parallel-axis moment.
    const yaw = paint ? paint.yaw : angle + (c - 0.5) * 1.05
    const along = span * Math.abs(Math.cos(yaw - angle))
    const across = width * Math.abs(Math.sin(yaw - angle))
    const reach = 0.5 * (along + across)
    const curl = 0.34 + 0.31 * b
    const tilt = alignY(dx * curl, 1, dz * curl, this.tilt)
    quatMul(tilt, yawQuat(yaw, this.rotation), slab.rotation)
    const cos = 1 / Math.sqrt(1 + curl * curl)
    const arm = reach * cos
    const inertia = (along * along + across * across + thickness * thickness) / 12 + reach * reach
    const omega = (lift.scale * (4.2 + 0.89 * d)) / Math.sqrt(inertia)
    const rise = arm * omega
    const speed = rise * curl + lift.scale * (2.38 + 1.21 * c)
    // The hinge can be on a high shoulder or over a newly opened void.
    // Seat the tilted hull on the same centre plumb and corner witnesses
    // as rubble, not a flat plane through the crest. A direct punch may
    // have dropped the whole bed: release from the former course then.
    let seat = Math.max(
      lift.grade - thickness / 2,
      this.grid.heights[lift.post] + thickness / (2 * cos),
    )
    const p = this.stripePoint
    for (let k = 0; k < 8; k++) {
      set(
        p,
        (k & 1 ? span : -span) / 2,
        (k & 2 ? thickness : -thickness) / 2,
        (k & 4 ? width : -width) / 2,
      )
      rotate(slab.rotation, p, p)
      seat = Math.max(seat, this.height(x + p.x, z + p.z) - p.y)
    }
    set(slab.position, x, seat, z)
    set(slab.velocity, dx * speed, rise, dz * speed)
    set(slab.spin, dz * omega, (a - 0.5) * 0.72, -dx * omega)
  }

  // Surface-following glyphs use the same shader path as the road paint. A
  // fork remains attached when a second blow bends or removes the pavement.
  private fissures(radius: number, hit: DamageEvent): void {
    const g = this.grid,
      at = this.strike
    const col = Math.round((at.x - g.x) / g.step),
      row = Math.round((at.z - g.z) / g.step)
    const extent = Math.min(EXTENT - 1, Math.ceil(radius))
    if ((this.fractured[col + row * g.cols] & EXTENT) >= extent) return
    const span = Math.ceil((radius * 0.5) / g.step)
    for (let j = Math.max(0, row - span); j <= Math.min(g.rows - 1, row + span); j++) {
      const start = j * g.cols
      const end = start + Math.min(g.cols, col + span + 1)
      for (let i = start + Math.max(0, col - span); i < end; i++) {
        const old = this.fractured[i]
        if ((old & EXTENT) < extent) this.fractured[i] = (old & ~EXTENT) | extent
      }
    }
    // A new fracture must not re-upload every fissure in the district.
    // Each retained page includes the longest possible fork from its edge.
    const spanPosts = PATCH * 4
    const cx = Math.floor(col / spanPosts),
      cz = Math.floor(row / spanPosts)
    const key = cx + cz * Math.ceil(g.cols / spanPosts)
    const rays = Math.min(16, Math.ceil(radius) + 3)
    const steps = Math.ceil((0.55 * radius) / g.step) + 2
    let cracks = this.crackPages[key]
    if (!cracks) {
      const span = spanPosts * g.step
      // Include up to three extra segments and a fork every third segment.
      cracks = this.crackPages[key] = new Batch(rays * (steps + 3 + Math.floor((steps + 4) / 3)))
      cracks.castShadow = false
      cracks.bounds = {
        center: v3(g.x + (cx + 0.5) * span, 0, g.z + (cz + 0.5) * span),
        radius: span * Math.SQRT1_2 + 42 + 8 * g.step,
      }
      this.batches.push(cracks)
    }
    const random = rng(this.seed ^ 0x90b4, hit.id)
    // A line charge or a rake opens along the loaded seam, not a star
    // centred on whichever one of its posts happened to take peak load.
    // Take real torn anchors in raster order, venting normal to the sweep.
    const sx = hit.to ? hit.to.x - hit.from.x : 0,
      sz = hit.to ? hit.to.z - hit.from.z : 0
    const sweep = this.plates >= rays && sx * sx + sz * sz > radius * radius
    const axis = sweep ? Math.atan2(sz, sx) : 0
    if (sweep) {
      // Only the sampled anchors can extend a page beyond a radial hit.
      // Include the far cap even when a long sweep crosses several pages.
      const bounds = cracks.bounds!
      const a = bounds.center
      const dist = Math.max(
        Math.hypot(a.x - hit.from.x, a.z - hit.from.z),
        Math.hypot(a.x - hit.to!.x, a.z - hit.to!.z),
      )
      bounds.radius = Math.max(bounds.radius, dist + radius + (steps + 4) * 1.15 * g.step)
    }
    for (let i = 0; i < rays; i++) {
      let angle: number,
        x: number,
        z: number
      let reach: number
      if (sweep) {
        const post = this.platePost(Math.floor(((i + 0.5) * this.plates) / rays))
        x = g.x + (post % g.cols) * g.step
        z = g.z + Math.floor(post / g.cols) * g.step
        const dx = x - hit.from.x,
          dz = z - hit.from.z
        const side = sx * dz - sz * dx
        const t = clamp((sx * dx + sz * dz) / (sx * sx + sz * sz), 0, 1)
        reach = Math.sqrt((dx - t * sx) ** 2 + (dz - t * sz) ** 2)
        angle = axis + (side < 0 ? -1 : 1) * (1.08 + 0.94 * random())
      } else {
        reach = radius * (0.47 + 0.24 * random())
        angle = (TAU * (i + random() * 0.92)) / rays
        x = at.x + Math.cos(angle) * reach
        z = at.z + Math.sin(angle) * reach
      }
      // The tensile split outruns the slower displacement of the base.
      // Its wedges carry arrival time instead of light emission.
      let arrival = this.world.time + Math.max(0, reach - 4.5) / 56
      const pieces = steps + Math.floor(4 * random())
      for (let j = 0; j < pieces; j++) {
        const yaw = angle + (random() - 0.5) * 1.22
        const length = g.step * (0.6 + 0.55 * random())
        const dx = Math.cos(yaw) * length,
          dz = Math.sin(yaw) * length
        const width = (0.14 + 0.22 * random()) * (1 - (0.79 * j) / pieces)
        const cx = x + dx / 2,
          cz = z + dz / 2
        const post = this.vertex(cx, cz)
        // A flooded wearing course still carries its split after drawdown.
        // The coating follows that original boundary, not displaced fines.
        if (post < 0 || this.skin[post] === Material.Sand) break
        cracks.shape(
          Shape.Wedge,
          cx,
          0.042,
          cz,
          length + width,
          0.038,
          width,
          0x211e1d,
          Material.Marking,
          yawQuat(yaw, this.rotation),
          arrival,
        )
        if (j > 0 && j % 3 === 1 && random() < 0.72) {
          const branch = yaw + (random() < 0.5 ? -1.1 : 1.1)
          cracks.shape(
            Shape.Wedge,
            x + (Math.cos(branch) * length) / 2,
            0.034,
            z + (Math.sin(branch) * length) / 2,
            length,
            0.026,
            width * 0.64,
            0x302b27,
            Material.Marking,
            yawQuat(branch, this.rotation),
            arrival,
          )
        }
        arrival += length / 56
        x += dx
        z += dz
      }
    }
  }

  // Survey static city markings at construction, never on first draw:
  // replay and live play must release the same plates on the same ticks.
  private indexStripes({
    city,
  }: World & { readonly city?: { readonly scenery: readonly Batch[] } }): void {
    if (!city) return
    const g = this.grid
    for (const batch of city.scenery) {
      if (batch.castShadow) continue
      const d = batch.data
      for (let j = 0; j < batch.count * batch.stride; j += batch.stride) {
        const tag = batch.words[j + 7]
        if (
          ((tag >>> 24) & 15) !== Material.Marking ||
          ((tag >>> 16) & 255) < 160 ||
          ((tag >>> 8) & 255) < 128
        )
          continue
        const length = Math.max(d[j + 4], d[j + 6]),
          width = Math.min(d[j + 4], d[j + 6])
        if (length < 1.25 || width > 0.55 || d[j + 5] > 0.036 || Math.abs(d[j + 1]) > 0.06) continue
        const yaw = -2 * Math.atan2(d[j + 9], d[j + 11]) + (d[j + 4] < d[j + 6] ? Math.PI / 2 : 0)
        // A six-metre line can straddle the shoulder with its midpoint
        // outside the cut. Partition it rather than cloning it on each leaf.
        const parts = Math.max(1, Math.round(length / (2.35 * g.step)))
        const span = length / parts
        for (let k = 0; k < parts; k++) {
          const t = (k + 0.5) * span - 0.5 * length
          const x = d[j] + t * Math.cos(yaw),
            z = d[j + 2] + t * Math.sin(yaw)
          // On a diagonal the nearest post can own almost none of the
          // coating. Take its strongest actual contributor instead.
          const i = this.vertex(x, z)
          if (i < 0 || this.skin[i] !== Material.Road) continue
          this.stripes.set(i, { x, z, yaw, color: tag & 0xffffff, width, length: span })
        }
      }
    }
  }

  // A height contributes to the slope of its neighbours and to off-centre
  // bearings in their triangles. The 3 x 3 halo crosses at most four runs.
  protected override remesh(x: number, z: number, scoured = false): void {
    if (scoured) {
      const i = x + z * this.grid.cols
      if (this.fractured[i] <= EXTENT) {
        this.fractured[i] |= (6 + (hash32(this.seed + i) >>> 31)) << 5
        this.slides[this.sliding++] = i
      }
      // A bare punch has no neighbours to refit until some dressing
      // has been requested. This tracks terrain edits, never draw calls.
      if (!this.dressed) return
    }
    this.refit(x, z, scoured)
  }

  private refit(x: number, z: number, scoured: boolean): void {
    // Adjacent posts on either side of a run boundary cover the same
    // four anchors. A scoured edit can skip pristine pages, so only a
    // complete refit covers the next post until the queue is drained.
    const u = (x + 1) >> 1,
      v = (z + 1) >> 1
    const halo = u + v * this.grid.cols
    if (halo === this.lastHalo) return
    if (!scoured) this.lastHalo = halo
    const left = u ? u - 1 : 0
    const right = Math.min(u, (this.grid.cols - 1) >> 1)
    const top = v ? v - 1 : 0
    const bottom = Math.min(v, (this.grid.rows - 1) >> 1)
    const key = Math.floor(left / TILES) + Math.floor(top / TILES) * this.across
    const col = left % TILES,
      row = top % TILES
    // Coalesce the runs within a page before touching the queue. If the
    // halo straddles a seam, each page gets the same translated mask.
    const splitX = left !== right && col === TILES - 1
    const splitZ = top !== bottom && row === TILES - 1
    let mask = left !== right && !splitX ? 3 : 1
    if (top !== bottom && !splitZ) mask |= mask << TILES
    this.queueRuns(key, mask << (col + row * TILES), scoured)
    if (splitX) this.queueRuns(key + 1, mask << (row * TILES), scoured)
    if (splitZ) this.queueRuns(key + this.across, mask << col, scoured)
    if (splitX && splitZ) this.queueRuns(key + this.across + 1, mask, scoured)
  }

  private queueRuns(key: number, mask: number, scoured: boolean): void {
    // A bare cut can change an existing neighbour's bearing, but a
    // pristine page has no fragments to refit. Never infer this from draw.
    if (!this.masks[key]) {
      if (scoured && !this.disturbed[key]) return
      this.dressed = true
      this.disturbed[key] = 1
      this.redraw[this.queuedPages++] = key
    }
    this.masks[key] |= mask
  }

  private slide(): void {
    const n = this.grid.cols
    let active = 0
    for (let k = 0; k < this.sliding; k++) {
      const i = this.slides[k]
      if (this.fractured[i] === DETACHED) continue
      this.fractured[i] -= EXTENT + 1
      const remaining = this.fractured[i] >>> 5
      if (remaining) this.slides[active++] = i
      if (remaining >= CLEAR) continue
      // The bed is stationary. Only this anchor's fragments are sliding.
      const x = i % n,
        z = Math.floor(i / n)
      const key = Math.floor(x / PATCH) + Math.floor(z / PATCH) * this.across
      const slot = ((x % PATCH) >> 1) + ((z % PATCH) >> 1) * TILES
      this.queueRuns(key, 1 << slot, false)
    }
    this.sliding = active
  }

  // Fuse adjacent dirty runs. Write a moving front or a new page directly;
  // stage only interior replacements so untouched bearings keep their shapes.
  private rebuild(key: number): void {
    const { x, z, step } = this.grid
    const x0 = (key % this.across) * PATCH,
      z0 = Math.floor(key / this.across) * PATCH
    const page = this.patches[key] ?? this.spare
    const first = page.first
    let mask = this.masks[key]
    this.masks[key] = 0
    while (mask) {
      const start = 31 - Math.clz32(mask & -mask)
      let end = start + 1
      while (mask & (1 << end)) end++
      mask &= -1 << end
      const from = first[start],
        to = first[end]
      const direct = to === page.count
      const out = direct ? page : this.staging
      if (direct) {
        if (from !== to) page.touch()
        page.count = from
      } else out.clear()
      for (let t = start; t < end; t++) {
        this.dress(out, x0 + (t % TILES) * 2, z0 + Math.floor(t / TILES) * 2)
        first[t + 1] = direct ? out.count : from + out.count
      }
      const delta = first[end] - to
      if (delta) {
        for (let t = end + 1; t <= RUNS; t++) first[t] += delta
      }
      if (direct || (!out.count && from === to)) continue
      this.replaceRuns(page, from, to, delta)
    }
    if (page === this.spare && page.count) {
      const r = (PATCH * step) / 2
      page.bounds = { center: v3(x + x0 * step + r, 0, z + z0 * step + r), radius: r * 1.5 + 12 }
      this.patches[key] = page
      this.batches.push(page)
      this.spare = new Dressing()
    }
  }

  private replaceRuns(page: Dressing, from: number, to: number, delta: number): void {
    const stride = page.stride
    if (delta) {
      page.reserve(page.count + delta)
      page.words.copyWithin((to + delta) * stride, to * stride, page.count * stride)
      page.count += delta
    }
    // Copy integer records: material and shape share a packed word.
    const out = this.staging
    const dest = from * stride
    for (let j = 0; j < out.count * stride; j++) page.words[dest + j] = out.words[j]
    page.touch()
  }

  // A clay tongue follows the actual fall line. The powder conforms to
  // the triangulated bed; each coarser inclusion has its own bearing in
  // the one-post remesh halo. These are faces of the cut, not loose mass.
  private talus(
    out: Batch,
    x: number,
    z: number,
    dx: number,
    dz: number,
    bits: number,
    hot: boolean,
    paved: boolean,
    settled: number,
  ): void {
    const step = this.grid.step
    const yaw = Math.atan2(dz, dx)
    const run = step / Math.sqrt(dx * dx + dz * dz)
    const u = dx * run,
      v = dz * run
    const a = ((bits >>> 4) & 255) / 255,
      b = ((bits >>> 12) & 255) / 255
    const clay = hot ? 0x906b54 : a > 0.48 ? 0xd9aa74 : 0xba8258
    out.shape(
      Shape.Rock,
      x + u * 0.22,
      0.032,
      z + v * 0.22,
      step * (1.98 + 1.32 * a) * settled,
      0.17,
      step * (0.68 + 0.49 * b) * settled,
      clay,
      Material.Marking,
      yawQuat(yaw, this.rotation),
    )
    const tilt = alignY(dx, 2 * step, dz, this.tilt)
    for (let k = 0; k < 3; k++) {
      const grain = (bits >>> (8 * k + 6)) & 255
      const side = ((grain & 15) / 15 - 0.5) * 0.28 + (k === 0 ? 0 : k === 1 ? 0.3 : -0.33)
      const along =
        (k === 0 ? -0.42 : k === 1 ? 0.18 : 0.55) + (grain >>> 4) * 0.018 - 0.36 * (1 - settled)
      const px = x + along * u - side * v,
        pz = z + along * v + side * u
      const size = step * (1.13 - 0.36 * k) * (0.8 + grain * 0.0019)
      const split = paved && k === 1
      const lime = paved && (k === 0 || (grain & 3) === 0)
      const y = this.height(px, pz) + size * (0.06 - (1 - settled) * 0.33)
      const q = quatMul(tilt, yawQuat(yaw + side * 2.7, this.rotation), this.rotation)
      out.shape(
        split ? Shape.Slab : Shape.Rock,
        px,
        y,
        pz,
        size,
        size * (split ? 0.21 : 0.46),
        size * (0.54 + 0.31 * b),
        split ? (hot ? 0xb29e89 : 0xe5d5bd) : lime ? (hot ? 0xa78767 : 0xe9cda1) : clay,
        split || lime ? Material.Stone : Material.Earth,
        q,
      )
      if (split && bits & 16) {
        const n = rotate(q, UP, this.plateNormal)
        out.shape(
          Shape.Slab,
          px + n.x * size * 0.14,
          y + n.y * size * 0.14,
          pz + n.z * size * 0.14,
          size * 0.83,
          size * 0.08,
          size * 0.5,
          hot ? 0x433832 : 0x575155,
          Material.Road,
          q,
        )
      }
    }
  }

  // Fit the sheared courses to the new slope; bury them when fines cover
  // the face, reveal them again on excavation.
  private dress(out: Batch, x0: number, z0: number): void {
    const { cols, rows, step, heights: h, material, x, z } = this.grid
    for (let row = z0; row < Math.min(rows, z0 + 2); row++) {
      for (let col = x0; col < Math.min(cols, x0 + 2); col++) {
        const i = col + row * cols,
          offset = this.relief[i]
        const face = material[i],
          skin = this.skin[i]
        // Deep cuts and lifted stone only carry fines under a full blanket.
        // Skip both mass planes for those exposed faces.
        const blanket = face === Material.Ruin
        const depth =
          blanket || (Math.abs(offset) < 0.07 && face !== Material.Stone) ? this.fill(i) : 0
        const fines = blanket || depth >= 0.002
        const road = skin === Material.Road
        const paved = road || skin === Material.Concrete
        // Connected pavement heaves with the actual grid. Only sheared
        // courses support separate leaves; no second skin on a shallow rut.
        const chips = !fines && paved && face === skin
        const slide = this.fractured[i] >>> 5
        if (!fines) {
          if (skin === Material.Sand || Math.abs(offset) < (paved ? 0.025 : 0.07)) continue
          if (slide >= CLEAR || (chips && offset <= -0.19)) continue
        }
        const bits = hash32(this.seed + i)
        if (chips && (bits & 7) < 5) continue
        const west = h[col === 0 ? i : i - 1],
          east = h[col === cols - 1 ? i : i + 1],
          north = h[row === 0 ? i : i - cols],
          south = h[row === rows - 1 ? i : i + cols]
        const dx = west - east,
          dz = north - south
        if (fines) {
          dressFines(out, this, x + col * step, z + row * step, step, bits, depth, dx, dz)
          continue
        }
        const a = ((bits >>> 10) & 255) / 255,
          b = ((bits >>> 18) & 255) / 255
        const X = x + col * step,
          Z = z + row * step
        // Keep the surveyed wearing course through the first stroke. On
        // the downstroke the flat bed swallows most of it; the same slabs
        // riding a bank slip downhill and expose their broken edges.
        const drop = clamp(-offset * 0.24, 0, 1)
        const press = clamp((-offset - 3.45) * 0.24, 0, 1)
        const grade = (dx * dx + dz * dz) / (step * step)
        const bank = Math.min(1, grade * 0.2)
        const toe = Math.min(1, grade * 1.35) * drop
        const lip = Math.max(bank, clamp(offset * 0.72, 0, 1))
        const hot = this.grid.scorch[i] > 92
        const settled = 1 - slide / CLEAR
        if (offset < -1.35 && (bits & 15) + 0.4 < 4.5 * toe)
          this.talus(out, X, Z, dx, dz, bits, hot, paved, settled)
        const stripe = road && !chips ? this.stripes.get(i) : undefined
        const chance = (road ? 0.24 : 0.14) * (1 - drop) + 0.16 * drop + lip * (0.27 - 0.16 * drop)
        const crease = road && face === Material.Stone && offset > 0 && offset < 0.3
        const plate = paved && !chips && (crease || !!stripe || bits >>> 26 < chance * 64)
        if (!plate && !chips && (bits & 15) < 10 + 3 * drop - 3 * lip - 1.5 * toe) continue
        const hold = ((bits >>> 5) & 31) / 31
        const buried = plate
          ? clamp((press - hold * (stripe ? 1.13 : 0.84) - 0.28 * toe) * 3, 0, 1)
          : 0
        if (buried === 1) continue
        const yaw = stripe
          ? stripe.yaw + ((bits & 31) - 15.5) * (0.012 + 0.01 * drop + 0.021 * press)
          : plate && lip > 0.36
            ? Math.atan2(dz, dx) + Math.PI / 2 + (a - 0.5) * 0.92
            : ((bits & 1023) * TAU) / 1024
        // At a convex break the unloaded edge projects out over the cut.
        // Take the pitch from the backed half of the slab there, rather
        // than bending the cap down into a deep hole. Concave toes and
        // shallow swept ruts still take the full centred grade.
        const hinge = plate
          ? clamp((4 * h[i] - west - east - north - south) / step - 0.24, 0, 1)
          : 0
        let pitch = dx,
          roll = dz
        if (hinge) {
          // Only an axis spanning the void loses its downhill support.
          // A narrow pinnacle with two free edges cannot tip end for end.
          const crown = 2 * h[i]
          pitch -= hinge * Math.sign(dx) * clamp(crown - west - east, 0, 1.25 * Math.abs(dx))
          roll -= hinge * Math.sign(dz) * clamp(crown - north - south, 0, 1.25 * Math.abs(dz))
        }
        const buckle = crease ? 0.32 : plate ? 0.78 + lip * 0.47 : 0.94
        const tilt = alignY(
          pitch + (a - 0.5) * step * buckle,
          2 * step,
          roll + (b - 0.5) * step * buckle,
          this.tilt,
        )
        const q = quatMul(tilt, yawQuat(yaw, this.rotation), this.rotation)
        if (chips) {
          const px = X + (a - 0.5) * step * 0.8,
            pz = Z + (b - 0.5) * step * 0.8
          const size = 0.19 + 0.57 * b * b
          out.shape(
            Shape.Slab,
            px,
            this.height(px, pz) + size * 0.065,
            pz,
            size,
            size * 0.22,
            size * (0.42 + 0.4 * a),
            hot ? 0x4e433d : road && a < 0.58 ? 0x595453 : a < 0.78 ? 0xac9680 : 0xd5cbb9,
            Material.Ruin,
            q,
          )
          if (!hot && offset < -0.025)
            this.scuff(out, px, pz, dx, dz, a, b, this.grid.scorch[i], road)
        } else if (plate) {
          const span =
            step * (1 + 0.24 * lip - 0.17 * drop) * (1 - 0.42 * buried) * (crease ? 0.79 : 1)
          const width = span * (stripe ? 2.38 + 0.94 * a : 1.16 + 1.7 * a),
            length = span * (stripe ? 0.99 + 0.45 * b : 0.54 + 0.71 * b)
          const n = rotate(tilt, UP, this.plateNormal)
          const thickness = road ? 0.18 + 0.09 * b : 0.22 + 0.09 * b
          const exposed = crease
            ? -0.68 * thickness
            : 0.035 +
              0.11 * a +
              0.08 * drop +
              lip * (0.11 + 0.21 * b) * (1 - hinge) -
              (buried + (1 - settled)) * (0.58 + 0.45 * lip)
          const top = exposed + thickness * 0.5
          let px = X + step * (((bits & 31) / 31 - 0.5) * 0.57),
            pz = Z + step * ((((bits >>> 5) & 31) / 31 - 0.5) * 0.57)
          const p = this.stripePoint
          if (stripe) {
            // Seat the surviving -X/+Z shoulder beneath the surveyed paint,
            // not the nearest grid line. Rotate the paint with its own leaf.
            set(p, -0.105 * width, top + thickness * 0.5 + 0.007, 0.2 * length)
            rotate(q, p, p)
            px = stripe.x - p.x
            pz = stripe.z - p.z
          }
          if (crease) this.lodge(out, X, Z, bits)
          const slip = (drop * (0.23 + 0.53 * a) * settled) / Math.sqrt(1 + grade)
          const travel = (0.65 + 0.3 * drop) * step
          px = X + clamp(px + dx * slip - X, -travel, travel)
          pz = Z + clamp(pz + dz * slip - Z, -travel, travel)
          const py = this.height(px, pz)
          // Embed the aggregate at the bearing and extend its lower rim to
          // the terrain in both geometry passes. Keep the cap plane rigid.
          const base = 0.66 + 0.26 * b + 0.29 * lip
          const seat = base * 0.5 - exposed - 0.016
          out.shape(
            Shape.Slab,
            px - n.x * seat,
            py - n.y * seat,
            pz - n.z * seat,
            width * (1.01 + 0.06 * b),
            base,
            length * (1.02 + 0.08 * a),
            hot ? 0x685749 : a > 0.56 ? 0x9c8a74 : 0xb7a38a,
            Material.Earth,
            q,
          )
          out.shape(
            Shape.Slab,
            px + n.x * top,
            py + n.y * top,
            pz + n.z * top,
            width,
            thickness,
            length,
            road ? (hot ? 0x322e2e : b < 0.55 ? 0x464349 : 0x5c5755) : hot ? 0x796959 : 0xc2b6a7,
            road ? Material.Road : Material.Concrete,
            q,
          )
          if (stripe) {
            set(p, px + p.x, py + p.y, pz + p.z)
            const folded = (crease || lip > 0.38) && buried < 0.35
            this.paint(out, stripe, width, length, thickness, a, b, lip, hot, folded)
          }
        } else {
          const size = step * (0.32 + 0.17 * drop + (0.89 + 0.26 * bank) * b * b)
          const drag = slide ? ((1 - settled) * 0.43) / Math.sqrt(1 + grade) : 0
          const px = X + (a - 0.5) * step * 0.74 - dx * drag,
            pz = Z + (((bits >>> 4) & 63) / 63 - 0.5) * step * 0.74 - dz * drag
          const pale = paved && a < 0.28 + 0.34 * bank + 0.2 * drop
          const color = pale
            ? hot
              ? 0x9e8873
              : bits & 8
                ? 0xe1cfac
                : 0xbdad96
            : hot
              ? 0x493b32
              : a > 0.8
                ? 0xb5865b
                : 0x856045
          out.shape(
            Shape.Rock,
            px,
            this.height(px, pz) - (1 - settled) * (0.08 + size * 0.22),
            pz,
            size,
            0.14 + size * (0.22 + 0.28 * a),
            size * (0.46 + 0.38 * a),
            color,
            pale ? Material.Stone : Material.Earth,
            q,
          )
          if (paved && (bits & 48) === 0) {
            // A finer spall lodged alongside the main clod. Give it its
            // own bearing rather than hiding it inside a larger rock.
            const sx = X + (0.5 - a) * step * 0.88,
              sz = Z + (0.5 - b) * step * 0.78
            const chip = step * (0.28 + 0.53 * a)
            out.shape(
              Shape.Slab,
              sx,
              this.height(sx, sz) + 0.036 - (1 - settled) * 0.17,
              sz,
              chip,
              0.11 + 0.07 * b,
              chip * (0.48 + 0.35 * b),
              road ? (hot ? 0x312b28 : pale ? 0x484443 : 0x868079) : 0xd6cab8,
              road ? Material.Road : Material.Ruin,
              q,
            )
          }
        }
      }
    }
  }

  // Short, lodged fragments ahead of the crushed joint. Keep
  // them within this anchor's one-post remesh halo.
  private lodge(out: Batch, x: number, z: number, bits: number): void {
    const step = this.grid.step
    for (let k = 0; k < 3; k++) {
      const grain = (bits >>> (8 * k)) & 255
      const u = x + step * ((grain & 15) / 8 - 0.94)
      const v = z + step * ((grain >>> 4) / 8 - 0.94)
      const size = step * (0.46 - 0.13 * k) * (0.68 + grain * 0.0024)
      out.shape(
        k ? Shape.Rock : Shape.Slab,
        u,
        this.height(u, v) + size * 0.067,
        v,
        size,
        size * (k ? 0.43 : 0.22),
        size * 0.56,
        k === 1 ? 0xc7b08c : 0x645d57,
        k ? Material.Stone : Material.Road,
        this.rotation,
      )
    }
  }

  private paint(
    out: Batch,
    stripe: Stripe,
    width: number,
    length: number,
    thickness: number,
    a: number,
    b: number,
    lip: number,
    hot: boolean,
    folded: boolean,
  ): void {
    const q = this.rotation
    const p = this.stripePoint
    const { x: cx, y: cy, z: cz } = p
    const paint = pigment(stripe.color, hot)
    const band = Math.min(length * 0.24, stripe.width)
    const run = Math.min(width * (0.53 + 0.09 * a), stripe.length)
    out.shape(Shape.Box, cx, cy, cz, run, 0.014, band, paint, Material.Paint, q)
    // Fold the remaining stripe back over the torn -X edge. Both faces
    // meet at the same hinge; the paint never crosses open air.
    if (!folded) return
    const flap = Math.min(width * 0.24, stripe.length - run)
    if (flap <= 0.32) return
    rotate(q, set(p, -0.5 * run, 0, 0), p)
    const hx = cx + p.x,
      hy = cy + p.y,
      hz = cz + p.z
    const bend = alignY(0.17 + 0.34 * lip + 0.15 * b, 1, 0, this.tilt)
    quatMul(q, bend, bend)
    rotate(bend, set(p, -0.5 * flap, 0, 0), p)
    const edge = rotate(bend, UP, this.plateNormal)
    const half = thickness * 0.36
    out.shape(
      Shape.Box,
      hx + p.x - edge.x * (half + 0.007),
      hy + p.y - edge.y * (half + 0.007),
      hz + p.z - edge.z * (half + 0.007),
      flap,
      2 * half,
      Math.max(band * 1.32, length * 0.43),
      hot ? 0x342d29 : 0x524f4c,
      Material.Road,
      bend,
    )
    out.shape(
      Shape.Box,
      hx + p.x,
      hy + p.y,
      hz + p.z,
      flap,
      0.014,
      band,
      paint,
      Material.Paint,
      bend,
    )
  }

  // Pressure drives a flake towards the low side of a rut. Score the
  // coating along that slip, from exposed aggregate to the lodged flake.
  // The scar follows the grid and disappears with the actual wearing course.
  private scuff(
    out: Batch,
    x: number,
    z: number,
    dx: number,
    dz: number,
    a: number,
    b: number,
    dose: number,
    road: boolean,
  ): void {
    const yaw = Math.atan2(dz, dx) + (a - 0.5) * 0.58
    const length = this.grid.step * (0.29 + 0.41 * b + dose * 0.005)
    const width = 0.046 + dose * 0.0017
    const u = Math.cos(yaw),
      v = Math.sin(yaw)
    const q = yawQuat(yaw, this.rotation)
    out.shape(
      Shape.Slab,
      x - u * length * 0.4,
      0.029,
      z - v * length * 0.4,
      length,
      0.016,
      width,
      road ? 0x2e2929 : 0x776552,
      Material.Marking,
      q,
    )
    if (dose <= 88) return
    out.shape(
      Shape.Slab,
      x - u * length * 0.7 - v * width * 0.62,
      0.035,
      z - v * length * 0.7 + u * width * 0.62,
      length * 0.76,
      0.012,
      width * 0.33,
      road ? 0x97836b : 0xd5c1a4,
      Material.Marking,
      q,
    )
  }

  private release(queue: Lift[], count: number): number {
    for (let k = count - 1; k >= 0; k--) {
      const lift = queue[k]
      if (this.shearIn(lift.post) > 0) continue
      this.eject(lift)
      queue[k] = queue[--count]
      queue[count] = lift
    }
    return count
  }

  step(): void {
    this.launched = 0
    if (this.sliding) this.slide()
    this.settle()
    if (this.waiting) this.waiting = this.release(this.lifts, this.waiting)
    if (this.venting) this.venting = this.release(this.vents, this.venting)
    const { player, effects, tick, aim, hydraulics } = this.world
    // The emitter stops at the water before enqueueing solid damage.
    // Its steam and spray are already spawned at the actual mouth trace.
    if (player.power === 'channeling' && aim.hit.kind === 'water' && tick - this.lastBeam >= 8) {
      const p = aim.hit.point
      this.ripple(p.x, p.z, 0.49)
      this.lastBeam = tick
    }
    const { x, y, z } = player.position
    const sea = waterLevel(this.world, x, z)
    const wet = y < sea
    if (!wet && !this.submerged) return
    const crossing = wet !== this.submerged
    this.submerged = wet
    const at = this.crossing
    const v = player.velocity
    let vx = v.x,
      vz = v.z
    if (crossing) {
      this.travel = 0
      if (wet) set(at, x, sea, z)
      // Swash passing a stationary pivot isn't another landing or launch.
      if (hydraulics?.active && vx * vx + vz * vz <= 0.04 && (wet ? -v.y : v.y) <= 0.2) return
      if (!wet) {
        // A bank exit sheds spray from the last wet point, but only if
        // the retreat hasn't already exposed the bed there too.
        at.y = waterLevel(this.world, at.x, at.z)
        if (at.y === -Infinity) return
      }
    } else {
      // Measure the sheet passing the body, not travel over the seabed.
      let dx = x - at.x,
        dz = z - at.z
      if (hydraulics?.active && hydraulics.sample(x, z, this.current)) {
        dx -= this.current.vx * STEP
        dz -= this.current.vz * STEP
        vx -= this.current.vx
        vz -= this.current.vz
      }
      this.travel += Math.hypot(dx, dz)
      set(at, x, sea, z)
      if (this.travel < 4.6) return
      this.travel = 0
    }
    const speed = Math.hypot(vx, vz)
    const strength = crossing
      ? clamp(Math.hypot(speed, v.y) * 0.13, 0.5, 3) * (wet ? 1 : 0.55)
      : clamp(speed * 0.083, 0.35, 1.6)
    if (!this.markRipple(at.x, at.z, strength * 0.48)) return
    if (crossing) {
      effects.burst('splash', at, strength, UP)
      effects.sound('splash', at, 0.85)
    }
    if (speed > 0.2) this.fan(at, vx / speed, vz / speed, strength)
  }

  draw(frame: DrawFrame): void {
    frame.terrain = this.grid
    frame.water = this.planes
    frame.ripples = this.ripples
    for (let k = 0; k < this.queuedPages; k++) this.rebuild(this.redraw[k])
    this.queuedPages = 0
    this.lastHalo = -1
    if (this.frame !== frame) {
      this.frame = frame
      this.registered = 0
    }
    while (this.registered < this.batches.length)
      frame.retained.push(this.batches[this.registered++])
  }
}
