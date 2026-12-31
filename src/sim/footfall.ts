import { length, scale, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { GRAVITY, PLAYER_ID, RayHit, STEP, waterLevel } from '../core/world'
import type { World } from '../core/world'
import { RHO } from './basin'
import { TUNING } from './combat'
import type { Pose } from './pose'

const UP = v3(0, 1, 0),
  DOWN = v3(0, -1, 0)
const rim = v3(),
  jet = v3()

// Integrate the gait's actual heel, ball and toe bearings. A half-width of
// draft exhausts a pad: a submerged stance can't keep displacing water.
class Sole {
  readonly cells: {
    bone: B
    rest: V3
    at: V3
    area: number
    depth: number
    draft: number
    blocked: boolean
  }[] = []
  area = 0

  row(bone: B, x: number, y: number, z: number, half: number, span: number): void {
    for (let i = -1; i <= 1; i++) {
      const area = half * span * (i ? 0.5 : 1)
      this.cells.push({
        bone,
        rest: v3(x + half * i, y, z),
        at: v3(),
        area,
        depth: half,
        draft: 0,
        blocked: false,
      })
      this.area += area
    }
  }
}

// Sample after IK, including between commanded strikes. The gait's footfall
// signal is a seated load transfer, often much later than water entry.
export class WetFeet {
  private readonly soles: Sole[] = []
  private readonly hit = new RayHit()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  private readonly world: World
  private readonly pose: Pose

  constructor(world: World, pose: Pose) {
    this.world = world
    this.pose = pose
    const { titan } = world.options
    for (const side of [-1, 1]) {
      const ankle = side < 0 ? B.LeftFoot : B.RightFoot
      const toe = side < 0 ? B.LeftToes : B.RightToes
      const heel = pose.rest[ankle]
      const ball = pose.rest[toe]
      if (titan === 'caldera') {
        this.paw(side < 0 ? B.LeftClaw : B.RightClaw, true, side)
        this.paw(ankle, false, side)
      } else {
        const sole = new Sole()
        if (titan === 'nacre') {
          sole.row(ankle, ball.x, 0, ball.z + 3.15, 1.65, 3.15 / 2)
          sole.row(toe, ball.x, 0, ball.z, 1.65, (3.15 + 2.45) / 2)
          sole.row(toe, ball.x, 0, ball.z - 2.45, 1.65, 2.45 / 2)
        } else {
          const span = heel.z + 1.7 - ball.z
          const x = heel.x + side * 2.25
          sole.row(ankle, heel.x, 0, heel.z + 1.7, 1.25, span / 2)
          sole.row(toe, x, 0, ball.z, 1.85, (span + 4.6) / 2)
          sole.row(toe, x, 0, ball.z - 4.6, 1.5, 4.6 / 2)
        }
        this.soles.push(sole)
      }
    }
    // A spawn in water has no incoming stroke.
    for (const sole of this.soles)
      for (const cell of sole.cells) {
        const p = pose.point(cell.bone, cell.rest, cell.at)
        cell.draft = Math.max(0, Math.min(cell.depth, waterLevel(world, p.x, p.z) - p.y))
      }
  }

  private paw(bone: B, fore: boolean, side: number): void {
    const { x, y, z } = fore
      ? side < 0
        ? v3(-17.7, 0, -19)
        : v3(17.6, 0.27, -19.5)
      : side < 0
        ? v3(-13.2, 0.31, 19.2)
        : v3(13.8, 0.38, 14.5)
    const rear = fore ? 3 : 5.6
    const front = fore ? 5.6 : 3.2
    const sole = new Sole()
    sole.row(bone, x, y, z + rear, 3.25, rear / 2)
    sole.row(bone, x, y, z, 3.25, (front + rear) / 2)
    sole.row(bone, x, y, z - front, 3.25, front / 2)
    this.soles.push(sole)
  }

  immerse(): void {
    const { world: w, pose, ray, hit } = this
    const water = w.hydraulics!
    const weight = (TUNING[w.options.titan].mass * GRAVITY) / this.soles.length
    for (const sole of this.soles) {
      let area = 0,
        speed = 0,
        lost = 0,
        x = 0,
        z = 0
      let strongest = 0,
        point = sole.cells[0].at
      for (const cell of sole.cells) {
        const { x: x0, y: y0, z: z0 } = cell.at
        const at = pose.point(cell.bone, cell.rest, cell.at)
        const level = at.y < water.high ? water.level(at.x, at.z) : -Infinity
        const previous = cell.draft
        cell.draft = Math.max(0, Math.min(cell.depth, level - at.y))
        if (!cell.draft) cell.blocked = false
        const down = y0 - at.y
        if (cell.blocked || down <= 0.0001 || cell.draft <= previous) continue
        const projected = cell.area * pose.skin.matrices[cell.bone * 16 + 5]
        if (projected <= 0) continue

        // Clip the path before crediting a new column. In particular a wrist
        // driven against a quay must not punch through to the sea behind it.
        set(ray.origin, x0, y0, z0)
        ray.range = length(sub(at, ray.origin, ray.direction))
        scale(ray.direction, 1 / ray.range, ray.direction)
        if (w.raycast(ray, hit) && hit.kind !== 'water' && hit.distance < ray.range - 0.001) {
          cell.blocked = true
          continue
        }
        const floor = Math.max(
          w.terrain.height(at.x, at.z),
          w.structures.supportHeight(at.x, at.z, y0),
        )
        const gain = Math.min(cell.draft - previous, Math.min(level, y0) - Math.max(at.y, floor))
        if (gain <= 0) continue

        // Unit drag coefficient: pressure × newly swept wet volume (kJ).
        // Limit by the load carried by this patch, never the whole titan.
        // The ray direction is a unit vector, not the pad's velocity.
        const vy = down / STEP
        const work = Math.min(0.5 * RHO * vy * vy, weight / sole.area) * projected * gain
        area += projected
        speed += projected * vy
        lost += work
        x += at.x * work
        z += at.z * work
        if (work > strongest) {
          strongest = work
          point = at
        }
      }
      if (!lost) continue
      x /= lost
      z /= lost
      // The centre of two wet toes can itself be on dry land.
      if (water.level(x, z) === -Infinity) {
        x = point.x
        z = point.z
      }
      water.plunge(x, z, Math.sqrt(area / Math.PI), speed / area, lost, PLAYER_ID, PLAYER_ID)
    }
  }
}

// Measure horizontal acceleration between real load transfers. Paired paws
// landing on the same tick share the same change in momentum.
const strides = new WeakMap<
  World,
  { time: number; vx: number; vz: number; ax: number; az: number; nextScrape: number }
>()

function wake(w: World, at: V3, side: number, weight: number, water: number): void {
  const { player, terrain, effects, time } = w
  const v = player.velocity
  let stride = strides.get(w)
  if (!stride) {
    stride = { time: 0, vx: 0, vz: 0, ax: 0, az: 0, nextScrape: 0 }
    strides.set(w, stride)
  }
  const dt = time - stride.time
  if (dt > 0) {
    const dx = v.x - stride.vx,
      dz = v.z - stride.vz
    // Limit traction to one g; a sudden stop against a wall is not all
    // transferred through the pad.
    const scale = 1 / Math.max(dt * GRAVITY, Math.hypot(dx, dz))
    stride.ax = dx * scale
    stride.az = dz * scale
    stride.time = time
    stride.vx = v.x
    stride.vz = v.z
  }

  const titan = w.options.titan
  const c = Math.cos(player.yaw),
    s = Math.sin(player.yaw)
  // Air is left behind the moving body; grains shear back on push-off
  // and skid forward on braking. Keep the main jet predominantly normal
  // so a loaded step feeds the short, ground-hugging plant front.
  const drag = 0.3 / TUNING[titan].sprint
  const dx = 0.25 * side * c - v.x * drag - 0.35 * stride.ax
  const dz = 0.25 * side * s - v.z * drag - 0.35 * stride.az
  const shear = Math.hypot(stride.ax, stride.az)
  const wet = water > at.y
  const point = wet ? set(rim, at.x, water, at.z) : at
  const pitch = titan === 'caldera' ? 0.88 : titan === 'nacre' ? 1.08 : 1
  const rate = pitch * (side < 0 ? 0.97 : 1.03)
  effects.sound(wet ? 'fountain' : 'step', point, weight, rate)
  // Plates rub as the leg takes up traction or catches a drop, not on a
  // steady stride. A pair of shoulders loading together makes one scrape.
  if (time >= stride.nextScrape && (shear > 0.38 || weight > 1.5)) {
    stride.nextScrape = time + 1.6
    effects.sound('chitin', at, 0.14 + 0.09 * shear, rate)
  }
  effects.burst('shockwave', point, 0.68 * weight, UP)
  if (wet) {
    effects.burst('splash', point, weight * (0.94 + 0.16 * shear), set(jet, dx, 0.4, dz))
    return
  }

  const deck = at.y > terrain.height(at.x, at.z) + 0.6
  const material = deck ? 'concrete' : terrain.surface(at.x, at.z)
  const loose =
    material === 'rubble' ? 1.24 : material === 'sand' || material === 'earth' ? 1.12 : 1
  const load = weight * ((titan === 'caldera' ? 1.36 : 1.6) + 0.2 * shear)
  const pressure = Math.min(2.1, load * loose)
  effects.burst('dust', at, pressure, set(jet, dx, 1, dz))

  // The fast front runs past the ankle in a fraction of a second. Leave
  // slower fines and tumbling grit at the outside heel through toe-off.
  // A bearing across a gap need not have solid ground under this corner.
  const across = side * (titan === 'caldera' ? 3.25 : titan === 'nacre' ? 1.65 : 2.1)
  const aft = titan === 'vesper' ? 1.6 : 3
  const x = at.x + across * c - aft * s,
    z = at.z + across * s + aft * c
  let y = terrain.height(x, z)
  if (y < at.y - 0.6) y = Math.max(y, w.structures.supportHeight(x, z, at.y + 0.6))
  if (Math.abs(y - at.y) > 0.6 || waterLevel(w, x, z) > y) return
  set(rim, x, y + 0.25, z)
  set(jet, dx + side * c - 0.45 * s, -0.15, dz + side * s + 0.45 * c)
  // Below plant pressure both samples would merge in the ordinary dust lane.
  if (pressure >= 1.4) effects.burst('dust', rim, 0.46 * pressure, jet)
  if (material !== 'sand' && material !== 'earth') {
    const grit = material === 'rubble' ? 0.32 : 0.18
    effects.burst('chips', rim, grit * pressure, jet)
  }
}

// Sole pressure and the much wider low-energy wave have separate scales.
// Sample the actual bearing at touchdown, not a nominal rest-position disc.
export function footfall(w: World, at: V3, side: number, weight: number): void {
  const water = waterLevel(w, at.x, at.z)
  wake(w, at, side, weight, water)
  w.effects.shake(at, weight)
  if (w.hydraulics && water > at.y) return
  w.damage.enqueue({
    kind: 'kinetic',
    source: PLAYER_ID,
    from: at,
    radius: 5.1,
    amount: 72 * weight,
    impulse: 125 * weight,
    direction: DOWN,
    groundCoupling: 0.12,
  })
  // The low-pressure ring rattles panes farther than the loaded footprint.
  // A 1.5 t car eight metres away receives ~3 m/s of lift (0.45 m hop),
  // not the multi-storey launch reserved for the committed stomp.
  w.damage.enqueue({
    kind: 'kinetic',
    source: PLAYER_ID,
    from: at,
    radius: 18,
    amount: 9 * weight,
    impulse: 8 * weight,
    direction: UP,
    groundCoupling: 0,
  })
}
