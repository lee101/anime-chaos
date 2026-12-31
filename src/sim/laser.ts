import {
  copy,
  cross,
  distance,
  distanceSq,
  dot,
  hash32,
  lerp3,
  madd,
  normalize,
  right,
  scale,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { Material, Shape } from '../core/scene'
import type { DrawFrame, SkinPose } from '../core/scene'
import { BAY, PLAYER_ID, RayHit, STEP, TERRAIN_ID, waterLevel } from '../core/world'
import type { World } from '../core/world'
import { beamTint, WallFlow } from './ablation'
import { BeamTrace } from './beam-trace'
import { PoweredWeapon } from './channel'
import type { Pose } from './pose'
const RIM = 0xff3012
const LOWER_VENT = v3(0, 31, 9.5)
const UPPER_VENT = v3(0, 48, 9.4)
const COOL_TICKS = Math.round(1.6 / STEP)
// Seconds of visible heat. Loose grains disperse before a fused pavement
// edge; a cut through reinforcing steel retains the full tracking interval.
const GROUND_COOL = { sand: 0.9, earth: 0.95, rubble: 1.08, road: 1.22, concrete: 1.4 }

class Scar {
  readonly entry = v3()
  readonly axis = v3()
  readonly sweep = v3()
  readonly at = v3()
  readonly normal = v3()
  readonly velocity = v3()
  owner = -1
  part = -1
  tick = -Infinity
  due = Infinity
  lit = -Infinity
  power = 0
  cooling = 0
  seed = 0
  live = false
  side = 0
  reach = 0
  swept = false
  tail = 0

  attach(hit: RayHit): void {
    this.live = true
    this.owner = hit.id
    this.part = hit.part
    copy(hit.point, this.at)
    copy(hit.normal, this.normal)
    copy(hit.velocity, this.velocity)
  }
}

// Keep the strike, the surviving lip and its blowback on one clock. Travelling
// deeper into the same bore is not a sweep, even across a full room of air.
class HeatTrail {
  private readonly marks = Array.from({ length: 24 }, () => new Scar())
  private last = 0
  private start = 0
  private sampled = -Infinity
  private nextRoll = -Infinity
  private until = -Infinity
  private readonly surface = new RayHit()
  private readonly probe = {
    origin: v3(),
    direction: v3(),
    range: 0,
    ignore: PLAYER_ID,
    ignoreDebris: true,
  }
  private readonly across = v3()
  private readonly jet = v3()
  private readonly spot = v3()
  private readonly a = v3()
  private readonly b = v3()

  reset(tick: number): void {
    this.start = tick
    this.sampled = this.nextRoll = -Infinity
  }

  touch(w: World, power: number, axis: V3): void {
    const { aim, tick } = w
    if (tick - this.sampled < 4) return
    const { hit } = aim
    const street = hit.id === TERRAIN_ID
    const spacing = street ? 1.5 * BAY : 0.71 * BAY
    let fresh = true
    const d = this.a
    // Retain the footprint of a spent or stripped outlet until it leaves
    // the ring. A vibrating sight can't relight it by hitting the back wall.
    for (let i = 0; i < this.marks.length; i++) {
      const old = this.marks[i]
      if (old.tick < this.start || old.owner !== hit.id) continue
      sub(hit.point, old.entry, d)
      if (!street) madd(d, axis, -dot(d, axis), d)
      const travel = dot(d, d)
      if (travel < (street ? 1 : 2.56)) {
        // The rear wall cannot keep feeding a lip that already flew
        // clear, even when it still projects into the same bore.
        if (old.live && (street || distanceSq(old.at, hit.point) < 4.5 ** 2)) {
          old.tick = tick
          old.power = Math.max(old.power, power)
          this.until = tick + COOL_TICKS
        }
        return
      }
      if (travel < spacing * spacing && (old.lit >= this.start || old.due !== Infinity))
        fresh = false
    }

    const previous = this.marks[this.last]
    this.last = (this.last + 1) % this.marks.length
    const mark = this.marks[this.last]
    this.sampled = mark.tick = tick
    this.until = tick + COOL_TICKS
    mark.attach(hit)
    mark.power = power
    mark.cooling = street
      ? GROUND_COOL[w.terrain.surface(hit.point.x, hit.point.z)]
      : COOL_TICKS * STEP
    mark.seed = hash32(w.options.seed ^ tick ^ Math.imul(hit.part, 0x9e3779b1))
    mark.due = Infinity
    mark.lit = -Infinity
    copy(hit.point, mark.entry)
    copy(axis, mark.axis)
    const sweep = mark.sweep
    sub(hit.point, previous.entry, sweep)
    if (!street) madd(sweep, axis, -dot(sweep, axis), sweep)
    const travel = dot(sweep, sweep)
    const continuous =
      previous.tick >= this.start && previous.owner === hit.id && travel <= 4 * BAY * BAY
    mark.swept = !street && continuous && sweep.y * sweep.y < 0.25 * travel
    // Stretch the melt pool only back over the last struck patch, never
    // bridge a skipped street, submerged bank or intervening target.
    mark.tail =
      street && continuous && previous.live && tick - previous.tick <= 5 && travel < BAY * BAY
        ? Math.min(2.4, Math.sqrt(travel) * 0.77)
        : 0
    if (!continuous) {
      if (street) madd(axis, hit.normal, -dot(axis, hit.normal), sweep)
      if (!street || dot(sweep, sweep) < 0.001) right(aim.yaw, sweep)
    }
    normalize(sweep, sweep)

    // The skin at the ray centre usually goes in the first damage wave.
    // Pick the near edge of the *actual* opening, not the last deck visible
    // through it. Either bank must be struck on this same compound.
    mark.side = 0
    if (!street) {
      mark.reach = Math.min(4 * BAY, hit.distance)
      const side = mark.seed & 1 ? 1 : -1
      if (!this.bank(w, mark, side)) this.bank(w, mark, -side)
    }
    if (!fresh) return
    if (this.nextRoll === -Infinity) {
      this.erupt(w, mark, true)
      this.nextRoll = tick + 13
      return
    }
    // Reserve a launch, not a mutable "latest hit". Independent delays
    // survive release, with at most two outstanding and five rolls/second.
    const due = Math.max(this.nextRoll, tick + (street ? 10 : 12 + ((mark.seed >>> 8) & 7)))
    if (due - tick > 26) return
    mark.due = due
    this.nextRoll = due + (street ? 15 : 12 + ((mark.seed >>> 12) & 3))
  }

  private bank(w: World, mark: Scar, side: number): boolean {
    const { probe: ray, surface: hit, across } = this
    cross(mark.axis, mark.sweep, across)
    const offset = side * (2.7 + ((mark.seed >>> 16) & 15) * 0.055)
    madd(mark.entry, across, offset, ray.origin)
    madd(ray.origin, mark.axis, -mark.reach, ray.origin)
    copy(mark.axis, ray.direction)
    ray.range = mark.reach + 2.4
    if (!w.raycast(ray, hit) || hit.id !== mark.owner || !hit.distance) return false
    if (hit.distance < mark.reach - 3.2) return false
    mark.attach(hit)
    mark.side = side
    return true
  }

  // Track a moving plate one step at a time. A released compound receives
  // a new ID, but keeps the bay index, face and position at separation.
  private follow(w: World, mark: Scar): boolean {
    const { at, normal, velocity } = mark
    if (mark.owner === TERRAIN_ID) {
      at.y = w.terrain.height(at.x, at.z)
      return at.y >= waterLevel(w, at.x, at.z)
    }
    const { probe: ray, surface: hit } = this
    madd(at, velocity, STEP, ray.origin)
    madd(ray.origin, normal, 0.55, ray.origin)
    scale(normal, -1, ray.direction)
    ray.range = 1.2
    if (
      w.raycast(ray, hit) &&
      hit.kind === 'structure' &&
      hit.distance > 0 &&
      dot(hit.normal, normal) > 0.93 &&
      (hit.id === mark.owner || (hit.part === mark.part && Math.abs(hit.distance - 0.55) < 0.2))
    ) {
      mark.attach(hit)
      return true
    }
    // A stripped skin may expose the spandrel behind it or the other
    // bank. Search only once, never chase a moving slab back to its origin.
    if (!mark.side || dot(velocity, velocity) > 0.01) return false
    const found = this.bank(w, mark, mark.side) || this.bank(w, mark, -mark.side)
    mark.side = 0
    return found
  }

  step(w: World): void {
    if (w.tick > this.until) return
    for (let i = 0; i < this.marks.length; i++) {
      const mark = this.marks[i]
      if (!mark.live) continue
      mark.live = w.tick - mark.tick < COOL_TICKS && this.follow(w, mark)
      if (mark.live && mark.owner !== TERRAIN_ID && w.hydraulics?.active) {
        const at = mark.at
        if (at.y < w.hydraulics.level(at.x, at.z)) mark.live = false
      }
      if (mark.live && mark.due === w.tick) this.erupt(w, mark, false)
    }
  }

  private erupt(w: World, mark: Scar, first: boolean): void {
    const { effects, tick } = w
    const { at, axis, normal, sweep, seed, power } = mark
    mark.due = Infinity
    mark.tick = mark.lit = tick
    this.until = tick + COOL_TICKS
    if (mark.owner === TERRAIN_ID && !first) {
      // A hot pavement edge sheds mineral fines, not an independent
      // fuel explosion. A film left by a receding flood boils off first.
      const film = w.hydraulics?.film(at.x, at.z) ?? 0
      const jet = madd(normal, sweep, -1.15, this.jet)
      effects.burst(film > 0.25 ? 'steam' : 'dust', at, 0.71 * power, jet)
      return
    }
    // Clear the balcony edge before launching. A tangential vent sends
    // the molten spray sideways, not back into the beam's white core.
    const jet = madd(normal, axis, -1.45, this.jet)
    normalize(jet, jet)
    const p = madd(at, jet, first ? 1.1 : 1.65, this.spot)
    // A lateral cut leaves a trailing outlet; isolated punctures can
    // still blow out on either side of the bore.
    const side = mark.swept || !(seed & 2) ? -1 : 1
    madd(jet, sweep, side * (0.9 + (seed >>> 24) / 320), jet)
    normalize(jet, jet)
    const strength = (first ? 1.55 : 2.25 + ((seed >>> 4) & 15) * 0.065) * power
    effects.burst('beamHit', p, strength, jet)
    effects.flash(
      p,
      first ? 0xffda91 : 0xffc072,
      first ? 23 : 18,
      first ? 21 * power : 12 * strength,
      0.2,
    )
    if (first) effects.shake(p, strength * 1.35)
    else effects.burst('sparks', p, 2.1 * power, jet)
  }

  private spill(frame: DrawFrame, mark: Scar, flux: number): void {
    const p = madd(mark.at, mark.normal, 1.1, this.spot)
    const ground = mark.owner === TERRAIN_ID
    const radius = (ground ? 9 : 11) + 4 * flux
    const color = 0xff2509 + (Math.round((ground ? 49 : 71) * flux) << 8) + Math.round(28 * flux)
    frame.lights.add(p.x, p.y, p.z, radius, color, (ground ? 7 : 9) * flux)
  }

  draw(w: World, frame: DrawFrame): void {
    if (w.tick >= this.until) return
    const { marks, a, b, spot } = this
    // Keep all surviving incandescent edges, but radiate from only the
    // hottest patch on the ground and the hottest attached lip. A slow
    // sweep mustn't stack a row of unshadowed lights in the same bay.
    let bed: Scar | undefined, lip: Scar | undefined
    let bedFlux = 0.01,
      lipFlux = 0.01
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i]
      if (!mark.live) continue
      const { at, normal, seed } = mark
      const street = mark.owner === TERRAIN_ID
      const age = ((w.tick - mark.tick) * STEP) / mark.cooling
      if (age >= 1) continue
      const heat = 1 - smoothstep(0, 1, age)
      // The pool contracts and reddens faster than the visible ember.
      const flux = mark.power * (1 - age) * (1 - age)
      if (street) {
        if (flux > bedFlux) {
          bed = mark
          bedFlux = flux
        }
      } else if (flux > lipFlux) {
        lip = mark
        lipFlux = flux
      }
      const flare = 1 - smoothstep(0, 0.24, (w.tick - mark.lit) * STEP)
      const span = street ? 0.48 + 0.32 * heat : 1.05 + ((seed >>> 20) & 15) * 0.045
      const tangent = madd(mark.sweep, normal, -dot(mark.sweep, normal), this.across)
      if (dot(tangent, tangent) < 0.001) {
        tangent.x = normal.z
        tangent.y = 0
        tangent.z = -normal.x
        if (Math.abs(normal.y) > 0.99) tangent.x = 1
      }
      normalize(tangent, tangent)
      madd(at, normal, 0.1, spot)
      madd(spot, tangent, span, b)
      const trailing = span + mark.tail * heat
      madd(spot, tangent, -trailing, a)
      const width = (street ? 0.47 + (seed & 7) * 0.043 : 0.54 + 0.18 * flare) * Math.sqrt(heat)
      if (street) {
        a.y = w.terrain.height(a.x, a.z) + 0.04
        b.y = w.terrain.height(b.x, b.z) + 0.04
        // Pin the trailing end back to the root when excavation or
        // rising water cuts across the pool. Don't span air over a rut.
        if (mark.tail) {
          const root = (a.y * span + b.y * trailing) / (span + trailing)
          if (a.y < waterLevel(w, a.x, a.z) || Math.abs(root - at.y - 0.04) > 0.42 * width)
            copy(at, a).y += 0.04
        }
      }
      const tint = (Math.round(155 + 100 * heat) << 16) | (Math.round(27 + 57 * heat) << 8) | 0x0c
      frame.dynamic.beamBetween(
        a,
        b,
        width,
        tint,
        Material.Metal,
        Shape.Ellipsoid,
        14 * mark.power * heat * heat,
      )
      if (!street && heat > 0.4) {
        // An irregular, shorter liquid core recedes before the orange edge.
        const white = (heat - 0.4) / 0.6
        madd(spot, normal, width * 0.42, spot)
        madd(spot, tangent, span * (0.4 + 0.41 * white), a)
        madd(spot, tangent, -span * (0.32 + (seed & 7) * 0.07), b)
        frame.dynamic.beamBetween(
          a,
          b,
          width * 0.55,
          0xffdb8f,
          Material.Metal,
          Shape.Ellipsoid,
          (25 + 49 * flare) * mark.power * white * white,
        )
      }
    }
    if (bed) this.spill(frame, bed, bedFlux)
    if (lip) this.spill(frame, lip, lipFlux)
  }
}

// The centres of the two gum fans (scripts/maw.py, UV -1,0) are on
// bind X = 0. Each rides its own bone, including during a pressure lock.
function gumHub(m: Float32Array, bone: B, y: number, z: number, out: V3): void {
  const i = 16 * bone
  out.x = m[i + 4] * y + m[i + 8] * z + m[i + 12]
  out.y = m[i + 5] * y + m[i + 9] * z + m[i + 13]
  out.z = m[i + 6] * y + m[i + 10] * z + m[i + 14]
}

export function drawLaserFeed(
  frame: DrawFrame, skin: SkinPose, mouth: V3, flux: number, upper: V3, lower: V3,
): void {
  gumHub(skin.matrices, B.Head, 53.26177, -5.40412, upper)
  gumHub(skin.matrices, B.Jaw, 52.66111, -5.18788, lower)
  // The ray starts clear of the teeth. Feed its flat cap from inside
  // the gape with a rounded, untagged filament, never a second cut.
  const diameter = Math.min(2.25, 1.45 * distance(upper, lower))
  frame.beams.add(lerp3(upper, lower, 0.5, upper), mouth, diameter, RIM, 1.7 * flux)
}

export class Laser extends PoweredWeapon {
  protected readonly trace: BeamTrace
  private readonly trail = new HeatTrail()
  private readonly flow = new WallFlow()
  private readonly outlet = v3()
  private foam = -Infinity
  private lastBurst = -Infinity
  private delivered = 0
  private readonly light = v3()

  constructor(world: World) {
    super(world)
    this.trace = new BeamTrace(world)
  }

  override prepare(blocked = false): void {
    this.trail.step(this.world)
    super.prepare(blocked)
  }

  protected override cast(pose: Pose, headYaw: number): void {
    const w = this.world,
      { player: p, aim, effects } = w
    // The dorsal seam peaks on charge, then drains into the much hotter cut.
    const crest = this.firing ? 1 - smoothstep(0, 0.2, this.firing * STEP) : p.charge
    pose.skin.emissive *= 0.4 + 0.32 * crest
    const power = this.trace.resolve(headYaw, this.share)
    this.delivered = power
    if (!this.firing) return
    if (this.firing === 1) {
      this.trail.reset(w.tick)
      effects.sound('laser', p.mouth)
      effects.flash(p.mouth, RIM, 25, 7, 0.14)
      effects.shake(p.mouth, 0.75)
    }
    if (!power) return
    const { hit } = aim
    if (hit.kind === 'structure' || hit.kind === 'terrain')
      this.trail.touch(w, power, this.trace.axis)
    if (w.tick - this.lastBurst < 6) return
    this.lastBurst = w.tick
    const incidence = this.flow.sample(hit, this.trace.axis, w.tick)
    const { slide, sweep } = this.flow
    const jet = madd(slide, hit.normal, 0.55 + 0.77 * incidence, this.outlet)
    if (hit.kind === 'water') {
      effects.burst('steam', hit.point, (0.85 + 0.52 * incidence) * power, jet)
      // Resolve the two wings of a moving trench less frequently than
      // the fine steam. The splash lane samples current and wet banks.
      if (w.tick >= this.foam) {
        this.foam = w.tick + 12
        effects.burst('splash', hit.point, (0.93 + 0.42 * sweep + 0.28 * incidence) * power, jet)
      }
      return
    }
    // Fresh material peels away down the cut. The stationary bore only
    // keeps shedding sparks; the separate supported breach owns the roll.
    const surface = hit.kind === 'terrain' && w.terrain.surface(hit.point.x, hit.point.z)
    if (surface === 'earth' || surface === 'sand' || surface === 'rubble') {
      effects.burst('dust', hit.point, (0.7 + 0.32 * sweep) * power, jet)
    } else {
      // WallFlow measures a cut in the target's frame. Shed metal also
      // carries its parent's tangential speed into the ~20 m/s spray;
      // translation into the face must never reverse the exhaust.
      const along = dot(hit.velocity, hit.normal)
      madd(jet, hit.velocity, 1 / 20, jet)
      madd(jet, hit.normal, -along / 20, jet)
      effects.burst('sparks', hit.point, (0.8 + 0.49 * sweep) * power, jet)
      if (sweep > 0.5 && (hit.kind === 'structure' || surface))
        effects.burst('chips', hit.point, 0.56 * sweep * power, jet)
    }
    effects.flash(hit.point, 0xffb656, 8, 6 * power, 0.09)
  }

  override draw(frame: DrawFrame, pose: Pose): void {
    this.trail.draw(this.world, frame)
    if (this.glow <= 0) return
    const { player: p, aim, time } = this.world
    const lights = frame.lights
    const spot = pose.point(B.Pelvis, LOWER_VENT, this.light)
    lights.add(spot.x, spot.y, spot.z, 12, 0xff1610, this.glow * 2.7)
    if (this.wave > 0.5) {
      pose.point(B.Chest, UPPER_VENT, spot)
      lights.add(spot.x, spot.y, spot.z, 13, 0xff1810, (this.wave - 0.5) * this.glow * 7)
    }
    const firing = p.power === 'channeling' && p.energy > 0
    const glow = this.glow * smoothstep(0.68, 1, this.wave)
    const m = p.mouth
    if (glow > 0) lights.add(m.x, m.y, m.z, 16, RIM, glow * (firing ? 14 : 5))
    if (!firing || aim.hit.distance <= 0.001) return
    const pulse = 1 + 0.065 * Math.sin(time * 71)
    frame.beams.add(m, aim.hit.point, 3, this.delivered ? beamTint(RIM, aim.hit) : RIM, 13 * pulse)
    drawLaserFeed(frame, pose.skin, m, pulse, spot, this.outlet)
    const opening = 1 - smoothstep(0.05, 0.24, this.firing * STEP)
    // The mouth trace returns zero for misses and stopped shards, and
    // only the transmitted share after a breakthrough. Never light the pick.
    if (this.delivered) {
      const { kind, point, normal } = aim.hit
      const ground = kind === 'terrain'
      if (ground || kind === 'structure') {
        // At one radius the night pool is already down to 3.3% before
        // incidence. One broad source survives projected-area ranking and
        // lets the first few storeys catch light above a deepening crater.
        const incidence = Math.max(0, -dot(this.trace.axis, normal))
        const flux = this.delivered * pulse * (0.72 + 0.28 * incidence)
        const radius = (ground ? 22 : 18) + 2 * opening
        madd(point, normal, ground ? 2.2 : 1.65, spot)
        lights.add(spot.x, spot.y, spot.z, radius, 0xff883e, (ground ? 19 : 16) * flux)
      } else {
        madd(point, normal, 1.4, spot)
        lights.add(spot.x, spot.y, spot.z, 9 + 5 * opening, 0xff7034, 11 * pulse * this.delivered)
      }
    }
    // A miss or a stopped plate still has an incident beam. After a
    // breakthrough use only the transmitted share. Integrate the exposed
    // length of the last pool instead of switching on a whole light as
    // the strike moves past it. The last ten metres belong to the impact.
    const end = aim.hit.distance - 10
    const incident = this.delivered || this.share
    const power = incident * (8 + 2 * opening) * (1 + 0.5 * (pulse - 1))
    for (let d = 17; d < end; d += 34) {
      madd(m, this.trace.axis, d, spot)
      lights.add(spot.x, spot.y, spot.z, 24 + 3 * opening, 0xff6c55, power * smoothstep(0, 18, end - d))
    }
  }
}
