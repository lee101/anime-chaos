import { normalize, set, smoothstep, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { GRAVITY, PLAYER_ID, STEP, waterLevel } from '../core/world'
import type { World } from '../core/world'
import { TUNING } from './combat'
import { hull, type Volume } from './hulls'
import type { Pose } from './pose'

const UP = v3(0, 1, 0)
const SKIN = 0.08

// Fractions of the *remaining* orientation. Start from the actual strike,
// gait or brace caught by the killing shot, not a neutral animation frame.
function blend(time: number, start: number, end: number): number {
  if (time <= start) return 0
  // A propped limb must not snap through its bearing on the last frame.
  if (time >= end) return 0.1
  const before = smoothstep(start, end, time - STEP)
  return Math.min(0.1, (smoothstep(start, end, time) - before) / (1 - before))
}

// The knees share a load, as do the breastplate, shoulders and head. Take
// the strongest closing patch, never a fresh blow for each neighbouring bone.
class Load {
  private readonly at = v3()
  private readonly direction = v3()
  private readonly bearing = { bearingId: 0 }
  private speed = 0
  private wet = false
  private loaded = false
  private gap = Infinity

  offer(v: Volume, level: number, wet: boolean, peak: number): void {
    const p = v.center,
      prev = v.previous
    const gap = p.y - v.radius - level
    this.gap = Math.min(this.gap, gap)
    if (this.loaded || gap > SKIN || prev.y - v.radius < level - SKIN) return

    // A rapidly rotating tip cannot spend more normal work than the fall
    // supplied. The initial descent is included in the equivalent peak.
    const down = (prev.y - p.y) / STEP
    const speed = Math.min(down, Math.sqrt(2 * GRAVITY * (peak - p.y)), 36)
    if (speed <= Math.max(2, this.speed)) return
    this.speed = speed
    this.wet = wet
    set(this.at, p.x, level, p.z)
    const dx = p.x - prev.x,
      dz = p.z - prev.z
    const drag = Math.min(0.36, (0.55 * speed * STEP) / Math.max(1e-5, Math.hypot(dx, dz)))
    normalize(set(this.direction, dx * drag, -speed * STEP, dz * drag), this.direction)
  }

  finish(w: World, heavy: boolean): number {
    // Only another unsupported fall (e.g. the roof giving way) rearms it.
    if (this.gap > 1 && w.player.velocity.y < -2) this.loaded = false
    this.gap = Infinity
    const speed = this.speed
    if (!speed) return 0
    this.speed = 0
    this.loaded = true

    const { at, direction, wet } = this
    const mass = Math.sqrt(TUNING[w.options.titan].mass / TUNING.vesper.mass)
    const impulse = (heavy ? 14 : 10) * mass * speed
    const work = 0.5 * impulse * speed
    const radius = heavy ? 10 : 6.5
    const strength = impulse / 185
    if (wet) {
      w.hydraulics?.plunge(at.x, at.z, radius, speed, work, PLAYER_ID, PLAYER_ID)
    } else {
      const deck = at.y > w.terrain.height(at.x, at.z)
      if (deck) w.structures.bearingHeight(at.x, at.z, at.y + SKIN, this.bearing)
      w.damage.enqueue({
        kind: 'kinetic',
        source: PLAYER_ID,
        from: at,
        radius,
        amount: work * 0.072,
        impulse,
        direction,
        bearingId: deck ? this.bearing.bearingId : undefined,
        bearingWork: deck ? work : undefined,
        groundCoupling: deck ? 0 : 0.16,
      })
    }
    const fx = w.effects
    fx.shake(at, 1.45 * strength)
    fx.sound(wet ? 'splash' : 'step', at, 1.1 * strength, (heavy ? 0.78 : 0.91) - 0.006 * speed)
    direction.y = 1
    fx.burst(wet ? 'splash' : 'dust', at, 1.65 * strength, direction)
    fx.burst('shockwave', at, strength, UP)
    return strength
  }
}

export class Fall {
  private age = 0
  get elapsed() {
    return this.age
  }
  private readonly hip: V3
  private readonly lip = v3()
  private readonly lead: number
  private readonly across: number
  private readonly along: number
  private readonly parts: Volume[]
  private readonly peaks: number[] = []
  private readonly knees = new Load()
  private readonly trunk = new Load()
  private drop = 0
  private descent = 0
  private recoil = 0
  private compression = 0

  constructor(w: World, pose: Pose, side: number) {
    const { position, mouth, velocity: v, yaw } = w.player
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    const scale = Math.max(9, Math.hypot(v.x, v.z))
    this.across = (v.x * c + v.z * s) / scale
    this.along = (v.x * s - v.z * c) / scale
    this.lead = Math.abs(this.across) > 0.18 ? -Math.sign(this.across) : side
    this.hip = sub(pose.pivots[B.Pelvis], position)
    const { body, left, right } = hull(w.options.titan)
    body.push(...left, ...right)
    this.parts = body
    for (const part of this.parts) {
      pose.surface(part.bone, part.rest, part.previous)
      this.peaks.push(part.previous.y + Math.min(0, v.y) ** 2 / (2 * GRAVITY))
    }
    // Bring the emitter into the head's bind frame once; the hit may have
    // caught a moving jaw. Keep its world position valid for aim and audio.
    const m = pose.skin.matrices,
      i = 16 * B.Head
    const x = mouth.x - m[i + 12],
      y = mouth.y - m[i + 13],
      z = mouth.z - m[i + 14]
    set(
      this.lip,
      m[i] * x + m[i + 1] * y + m[i + 2] * z,
      m[i + 4] * x + m[i + 5] * y + m[i + 6] * z,
      m[i + 8] * x + m[i + 9] * y + m[i + 10] * z,
    )
    w.effects.sound(w.options.titan, mouth, 1.05, 0.76)
  }

  // Project the same skin spheres Pilot will sweep, leaving a small contact
  // skin so its wall sweep doesn't spend the vertical arrest a second time.
  // Hands and toes only constrain the pose; their sweeps and wet pads still
  // own their own work. Never project against water or a detached floor.
  private settle(w: World, pose: Pose): void {
    const allowance = Math.min(0.16, this.age * 0.45)
    for (let i = 0; i < this.parts.length; i++) {
      const v = this.parts[i],
        b = v.bone
      if (b < B.Chest) continue
      const shoulder = v.braced && (b === B.LeftUpperArm || b === B.RightUpperArm)
      const knee = b === B.LeftShin || b === B.RightShin
      const p = pose.surface(b, v.rest, v.center)
      const bed = Math.max(
        w.terrain.height(p.x, p.z),
        w.structures.bearingHeight(p.x, p.z, Math.max(p.y, v.previous.y) + SKIN),
      )
      const load = knee ? this.knees : b <= B.Jaw || shoulder ? this.trunk : null
      if (load) {
        const water = waterLevel(w, p.x, p.z)
        const peak = (this.peaks[i] = Math.max(this.peaks[i], p.y))
        load.offer(v, Math.max(water, bed), water > bed, peak)
      }
      const depth = bed + v.radius + SKIN - p.y
      if (depth <= 0) continue
      if (b <= B.Jaw || shoulder) {
        // When the low belly catches, Caldera's long wheelbase lets the
        // spine lift the shoulder girdle without throwing the head back.
        if (w.options.titan === 'caldera' && (b === B.Chest || shoulder)) {
          pose.bend(B.Spine, B.Spine, B.Spine, p, UP, depth, allowance)
          for (let j = B.Chest; j <= B.Jaw; j++) pose.follow(j, 0, 0, 0, 0)
        } else {
          // Distribute a high ledge across the back, not just the short jaw lever.
          pose.bend(B.Spine, B.Jaw, shoulder ? B.Chest : b, p, UP, depth, allowance)
        }
        for (let j = B.LeftUpperArm; j <= B.RightClaw; j++) pose.follow(j, 0, 0, 0, 0)
      } else if (b < B.LeftThigh) {
        const arm = b < B.RightUpperArm ? B.LeftUpperArm : B.RightUpperArm
        pose.bend(arm, arm + 2, b, p, UP, depth, allowance)
      } else {
        const leg = b < B.RightThigh ? B.LeftThigh : B.RightThigh
        pose.bend(leg, leg + 3, b, p, UP, depth, allowance)
      }
    }
    for (const v of this.parts) {
      if (v.bone >= B.Chest) pose.surface(v.bone, v.rest, v.previous)
    }
    const impact = this.knees.finish(w, false)
    if (impact) {
      this.recoil = Math.min(1.4, impact)
      this.compression = 0
    }
    this.trunk.finish(w, true)
  }

  step(w: World, pose: Pose): void {
    const p = w.player
    const { position: at, velocity: v, yaw } = p
    const t = (this.age += STEP)
    const broad = w.options.titan === 'caldera',
      tall = w.options.titan === 'nacre'
    const side = this.lead,
      c = Math.cos(yaw),
      s = Math.sin(yaw)
    const height = broad ? 13.5 : 10.7
    const fall = Math.max(0, this.hip.y - height)
    // Carry horizontal momentum until sliding friction catches it. Losing
    // support on a roof does not suspend the body above the collapsing floor.
    at.x += v.x * STEP
    at.z += v.z * STEP
    const ground = Math.max(
      w.terrain.height(at.x, at.z),
      w.structures.bearingHeight(at.x, at.z, at.y + 0.4),
    )
    v.y -= GRAVITY * STEP
    at.y += v.y * STEP
    if (at.y <= ground) {
      const speed = Math.hypot(v.x, v.z)
      if (speed) {
        const brake = Math.max(0, 1 - (0.8 * GRAVITY * STEP) / speed)
        v.x *= brake
        v.z *= brake
      }
      // The feet stop first. Carry the incoming vertical momentum into
      // the buckling legs rather than adding gravity twice in midair.
      if (this.drop < fall && (t > 0.14 || v.y < -GRAVITY * STEP)) {
        this.descent -= v.y
        this.drop = Math.min(fall, this.drop + this.descent * STEP)
      }
      at.y = ground
      v.y = 0
    }

    const pelvis = pose.pivots[B.Pelvis]
    const first = Math.sqrt((2 * fall) / GRAVITY) + 0.14
    const drop = this.drop
    const buckle = smoothstep(0, first, t)
    const slump = smoothstep(0.48, 3.1, t)
    const along = ((broad ? 4.5 : 6.5) + 2.7 * this.along) * buckle,
      across = -side * 2.65 * slump + 3.8 * this.across * buckle
    const bank = side * 0.18 - this.across * (broad ? 0.3 : 0.62)
    const twist = side * 0.22 - this.across * 0.42
    const recoil = (this.compression += STEP)
    set(
      pelvis,
      at.x + this.hip.x + c * across + s * along,
      at.y + this.hip.y - drop - this.recoil * Math.sin(11 * recoil) * Math.exp(-4.8 * recoil),
      at.z + this.hip.z + s * across - c * along,
    )
    pose.follow(
      B.Pelvis,
      yaw - 0.14 * side,
      broad ? -0.05 * this.along : -0.36 - 0.2 * this.along,
      bank * 0.5,
      blend(t, 0, first),
    )
    // The hips are already almost in free fall. Delay forward rotation
    // until the knees start accepting load, rather than adding the peak
    // angular speed of a thirty metre torso to that vertical velocity.
    const fold = broad ? blend(t, 0.39, 2.95) : blend(t, 1.26, 3.56)
    pose.follow(B.Spine, yaw - twist, broad ? -0.18 : -1.68 - 0.13 * this.along, bank, fold)
    pose.follow(
      B.Chest,
      yaw - twist * 1.15,
      broad ? -0.37 : tall ? -1.84 : -2.23,
      bank + side * 0.14,
      broad ? blend(t, 0.78, 3.19) : blend(t, 1.5, 3.6),
    )
    pose.follow(
      B.Neck,
      yaw - twist * 1.25,
      broad ? -0.38 : tall ? -1.74 : -2.27,
      bank + side * 0.2,
      broad ? blend(t, 1.1, 3.24) : blend(t, 1.67, 3.63),
    )
    pose.follow(
      B.Nape,
      yaw - twist,
      broad ? -0.29 : tall ? -1.3 : -2.09,
      bank + side * 0.23,
      broad ? blend(t, 1.32, 3.29) : blend(t, 1.83, 3.68),
    )
    const head = broad ? blend(t, 1.4, 2.78) : blend(t, 1.97, 3.7)
    const pitch = broad ? -0.02 : tall ? -0.42 : -0.58
    pose.follow(B.Head, yaw + side * 0.39, pitch, side * 0.55, head)
    pose.follow(B.Jaw, yaw + side * 0.39, pitch - 0.11, side * 0.55, head)

    for (let i = 0; i < 2; i++) {
      const sign = i ? 1 : -1
      const arm = i ? B.RightUpperArm : B.LeftUpperArm
      const reach = sign === side
      const brace = blend(t, reach ? 0.15 : 0.56, reach ? 2.36 : 3.13)
      const angle = yaw + sign * (reach ? 0.42 : 0.86)
      pose.follow(
        arm,
        angle,
        broad ? 1.17 : reach ? 0.74 : 0.21,
        sign * (broad ? 1.04 : 0.62),
        brace,
      )
      pose.follow(arm + 1, angle, broad ? 0.95 : reach ? 0.66 : 0.56, sign * 0.34, brace)
      pose.follow(arm + 2, angle, broad ? 0.93 : 1.08, sign * 0.12, brace)
      // Retain the exact knee plane and toe roll caught by the strike.
      // Let the contact solver fold the supporting leg first, then release
      // both heels as the hips descend past a stable two-foot stance.
      const leg = i ? B.RightThigh : B.LeftThigh
      const release = Math.max(0, drop - 3) * 0.004
      pose.follow(leg, yaw + sign * 0.28, broad ? 0.54 : tall ? 0.32 : 0.64, sign * 0.08, release)
      pose.follow(leg + 1, yaw - sign * 0.14, broad ? -1.29 : tall ? -1.65 : -1.6, 0, release)
      pose.follow(leg + 2, yaw + sign * 0.24, -0.56, 0, release)
      pose.follow(leg + 3, yaw + sign * 0.24, 0, 0, release)
    }
    // An unloaded tail follows the pelvis in a delayed wave. ChainSweep
    // handles the last metres over pavement, rubble, cars and parapets.
    for (let b = B.Tail0; b <= B.Paddle; b++) {
      const d = b - B.Tail0
      const lift = broad ? -0.34 : tall ? -0.58 : -0.49
      pose.follow(
        b,
        yaw + side * 0.31 * Math.sin(0.36 * d),
        lift * (1 - smoothstep(3, 9, d)),
        0,
        blend(t, 0.45 + 0.13 * d, 2.35 + 0.15 * d),
      )
    }
    this.settle(w, pose)
    pose.point(B.Head, this.lip, p.mouth)
  }
}
