import {
  TAU,
  clamp,
  copy,
  cross,
  dot,
  hash32,
  length,
  madd,
  right,
  scale,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import { ParticleKind } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { PLAYER_ID, RayHit, STEP } from '../core/world'
import type { BodyView } from '../core/world'
import type { Resonance, WeaponView } from './combat'
import { Vortex } from './vortex'

const PERIOD = Math.round(1 / STEP)
const PULL = Math.round(0.7 / STEP)
const PULSE = Math.round(0.1 / STEP)
const RADIUS = 24
// kN·s per beat, not damage. The first two strokes take up slack before
// the well has enough momentum to tear frames from their fixings.
const DRAW = [10, 16, 30, 46, 62, 78, 90]

// A ray must find the same exposed face again on every half-beat. Only the
// ID gets preference next time; no borrowed BodyView or pending force survives.
class Eddy {
  readonly at = v3()
  id = -1
  carried = -1
  score = 0
}

export class Tide implements Resonance {
  private readonly vortex = new Vortex()
  private phase = 0
  private readonly edge = new RayHit()
  private readonly drift = {
    origin: v3(),
    direction: v3(),
    range: 0,
    ignore: PLAYER_ID,
    ignoreDebris: true,
  }
  private readonly suction = {
    kind: 'implosion' as const,
    source: PLAYER_ID,
    from: v3(),
    radius: RADIUS,
    amount: 0,
    impulse: 0,
  }
  private readonly intake = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  private readonly eddies = [new Eddy(), new Eddy(), new Eddy(), new Eddy()]
  private readonly radial = v3()
  private readonly wake = v3()
  private reserve = 0
  private owner = -1
  private surface: RayHit['kind'] = 'miss'
  private readonly slip = {
    kind: 'implosion' as const,
    source: PLAYER_ID,
    from: this.edge.point,
    direction: v3(),
    radius: 0.09,
    groundCoupling: 0,
    amount: 0,
    impulse: 0,
  }
  private readonly burst = {
    kind: 'blast' as const,
    source: PLAYER_ID,
    from: v3(),
    radius: RADIUS,
    amount: 200,
    // Concentrate the rupture near contact rather than cutting every bay
    // across the frontage. Preserve the old kick at half radius (105 kN·s).
    falloff: 'quadratic' as const,
    impulse: 420,
    groundCoupling: 0.34,
  }

  private gather(s: WeaponView, phase: number): void {
    const { world: w, axis } = s
    const { hit, yaw } = w.aim
    const sink = this.suction.from
    if (
      hit.kind === 'miss' ||
      hit.kind === 'jet' ||
      hit.kind === 'helicopter' ||
      hit.kind === 'missile' ||
      hit.kind === 'bastion'
    ) {
      copy(hit.point, sink)
      return
    }

    // Retreat along the clear mouth trace. A rolling eccentric load takes
    // one edge of a panel before the other, so loose pieces acquire torque
    // from their actual contact arms instead of receiving a prescribed spin.
    const ray = this.drift
    const reach = Math.min(0.55 * hit.distance, 4 + 7 * smoothstep(0.08, 0.9, phase))
    madd(hit.point, axis, -reach, ray.origin)
    const turn = 3.7 - 4.8 * phase
    const lateral = (1.8 + 3.8 * phase) * Math.cos(turn)
    const d = right(yaw, ray.direction)
    scale(d, lateral, d)
    const road =
      hit.kind === 'terrain' ||
      hit.kind === 'water' ||
      hit.kind === 'car' ||
      hit.kind === 'police' ||
      hit.kind === 'tank'
    // Draw low targets off their bearings, not horizontally into a kerb.
    d.y = Math.max(road ? 6.5 + hit.point.y - ray.origin.y : 0, 1.8 + 2.1 * Math.sin(turn))
    const extent = length(d)
    if (extent < 0.001 || !reach) {
      copy(ray.origin, sink)
      return
    }
    scale(d, 1 / extent, d)
    ray.range = Math.min(reach, extent)
    // A neighbouring wing, a lintel or the lip of a fresh hole can arrest
    // the roll. Never place the low-pressure centre through solid cover.
    const travel = w.raycast(ray, this.edge) ? Math.max(0, this.edge.distance - 0.2) : ray.range
    madd(ray.origin, d, travel, sink)
  }

  // Give broad strips one lane and lighter shards three independent lanes.
  // A stable partition keeps a cluster of fresh panes from replacing all the
  // pieces already turning. A stopped or screened piece loses its place.
  private readonly select = (body: BodyView): void => {
    if (body.kind !== 'debris' || body.radius < 0.26 || body.mass > 2) return
    const { origin, direction, range } = this.intake
    const lane = this.eddies[body.mass < 0.56 ? body.id % 3 : 3]
    const carried = lane.carried === body.id
    const speedSq = dot(body.velocity, body.velocity)
    if (speedSq < 6 || (!carried && dot(direction, body.velocity) > -1)) return
    const d = sub(body.position, origin, this.radial)
    const depth = dot(d, direction)
    if (depth < 14 || depth > range + 1 || depth < range - RADIUS) return
    const radialSq = dot(d, d) - depth * depth
    if (radialSq > RADIUS * RADIUS) return
    const span = (body.radius * body.radius) / body.mass
    const score = carried ? Infinity : span * (0.3 + radialSq / (36 + radialSq))
    if (score <= lane.score) return
    lane.score = score
    lane.id = body.id
    copy(body.position, lane.at)
  }

  private entrain(s: WeaponView, phase: number, budget: number): number {
    const { world: w, axis } = s
    const { hit } = w.aim
    const { mouth } = w.player
    const ray = this.intake
    copy(mouth, ray.origin)
    copy(axis, ray.direction)
    ray.range = hit.distance
    for (const lane of this.eddies) lane.score = 0
    w.nearby(this.suction.from, RADIUS, this.select, 'wreckage')

    const close = smoothstep(0.7, 1, phase)
    const run = dot(sub(this.suction.from, mouth, this.radial), axis)
    let left = budget
    for (const lane of this.eddies) {
      lane.carried = -1
      if (!lane.score) continue
      // Start on the open mouth trace. Lintels, moving slabs and other
      // fragments can intercept the short branch to the selected centre.
      const d = sub(lane.at, mouth, ray.direction)
      const depth = dot(d, axis)
      madd(mouth, axis, depth - 12, ray.origin)
      sub(lane.at, ray.origin, d)
      ray.range = length(d)
      scale(d, 1 / ray.range, d)
      const face = this.edge
      if (!w.raycast(ray, face) || face.id !== lane.id) continue
      lane.carried = lane.id

      // A contracting vortex with a solid-body core and a limited tip speed.
      // Aim for the velocity of the air, not a position on a prescribed orbit.
      // Decelerate through the eye and shed circulation just before rupture.
      const r = sub(face.center, mouth, this.radial)
      madd(r, axis, -depth, r)
      const omega = Math.min(7.4, 38 / Math.max(1, length(r))) * (1 - 0.76 * close)
      const flow = cross(axis, r, this.slip.direction)
      scale(flow, omega, flow)
      madd(flow, r, -1.05 - 2.3 * close - 0.25 * PULSE * STEP * omega * omega, flow)
      madd(flow, axis, clamp(3.8 * (run - depth - 4 * (1 - close)), -32, 24), flow)
      // Negative signed pressure: point from the stream back to the face.
      sub(face.velocity, flow, flow)
      const impulse = Math.min(left, face.mass * Math.min(24, length(flow)))
      if (impulse > 0.035 * face.mass) {
        this.slip.impulse = -impulse
        w.damage.enqueue(this.slip)
        left -= impulse
      }

      // Keep the wake on the measured trajectory. The next sample follows
      // the actual collision response; detached fines coast on release.
      const speed = length(face.velocity)
      if (speed < 6) continue
      const light = face.mass < 0.56
      s.particles.spawn(
        w.time,
        light ? ParticleKind.Steam : ParticleKind.Dust,
        face.point,
        scale(face.velocity, 0.24, this.wake),
        1,
        hash32(face.id ^ Math.imul(w.tick, 239)),
        light ? 2.2 : 3.3,
        Math.min(0.32, 9 / speed),
        1.5,
        0.18,
        light ? 0.6 : 0.83,
        light ? 0xc6e6ec : 0xfff3e0,
      )

      // Only a swept, exposed face sheds flakes into the fast return flow.
      // Carry some of its measured motion into the swirl; the parent strip
      // still takes only the impulse above and can collide independently.
      const drift = cross(axis, r, this.wake)
      scale(drift, 0.32 * omega, drift)
      madd(drift, r, -1.9, drift)
      madd(drift, axis, -Math.min(205, (depth - 6) * 1.65), drift)
      madd(drift, face.velocity, 0.23, drift)
      s.particles.spawn(
        w.time,
        light ? ParticleKind.Glass : ParticleKind.Debris,
        face.point,
        drift,
        light ? 2 : 1,
        hash32(face.id ^ Math.imul(w.tick, 733)),
        light ? 0.78 : 1.04,
        0.49,
        4.5,
        0.24,
        1,
        light ? 0xc2f1ff : 0xb5b2a7,
      )
    }
    return budget - left
  }

  // A rupture can straddle a hull or quay. Sample sectors of its footprint
  // from the exposed side, keeping the first wet intersection in each.
  // Blocked sectors lose their share; don't dump it into the nearest inlet.
  private displace(s: WeaponView): number {
    const { world: w } = s
    const sea = w.hydraulics
    const { hit } = w.aim
    if (!sea || hit.point.y - sea.high >= RADIUS) return 0
    const ray = this.drift
    const d = ray.direction
    madd(hit.point, hit.normal, hit.kind === 'miss' ? 0 : 0.85, ray.origin)
    const count = 5
    const turn = hash32(w.tick) / 4294967296
    // kN·s times half the shell speed in m/s gives the incident kJ.
    // The solver prices each outward shove against the live incoming
    // current and may spend all of it arresting the draw.
    const share = (0.5 * this.burst.impulse * (RADIUS / 0.24)) / count
    let wet = 0
    for (let i = 0; i < count; i++) {
      const seed = hash32(w.tick * count + i)
      const angle = (turn + (i + (0.32 * (seed & 255)) / 255) / count) * TAU
      const r = RADIUS * (0.28 + (0.23 * (seed >>> 24)) / 255)
      const x = Math.cos(angle)
      const z = Math.sin(angle)
      d.x = x * r
      d.z = z * r
      d.y = sea.level(ray.origin.x + d.x, ray.origin.z + d.z) - ray.origin.y
      if (Math.abs(d.y) >= RADIUS) continue
      const distance = length(d)
      scale(d, 1 / distance, d)
      ray.range = Math.min(RADIUS, distance + 0.08)
      const edge = this.edge
      if (!w.raycast(ray, edge) || edge.kind !== 'water') continue
      const at = edge.point
      const reach = length(sub(at, hit.point, this.radial))
      const depth = at.y - w.terrain.height(at.x, at.z)
      const load = smoothstep(0.05, 1.6, depth) * (1 - smoothstep(4, RADIUS, reach))
      if (load <= 0) continue
      const speed = 18 * load
      sea.plunge(at.x, at.z, 3.8, speed, share * load * load, PLAYER_ID, PLAYER_ID)
      wet += load
      if (w.structures.bearingHeight(at.x, at.z, at.y + 5) <= at.y)
        this.vortex.breaker(s, at, x, z, speed, seed)
    }
    return wet / count
  }

  step(s: WeaponView): void {
    const { world: w, firing, share } = s
    this.vortex.wash(s)
    this.phase = 0
    if (!firing) {
      this.vortex.charge(s)
      return
    }
    // Firing is one-based and belongs to this uninterrupted hold. There's no
    // pending detonation to survive cancellation, a melee input or exhaustion.
    const tick = (firing - 1) % PERIOD
    const phase = (tick + share) / PULL
    const { hit } = w.aim
    const release = tick === PULL - 1 && share >= 1 - 1e-8
    if (release || tick >= PULL) {
      // Only the tail of the last stroke is still in flight. Break it
      // permanently for this cycle on a miss, retarget or newly opened hole.
      // Terrain and water can share an ID but cannot share a wake.
      if (this.surface !== 'miss') {
        const gap = sub(hit.point, release ? this.suction.from : this.burst.from, this.radial)
        if (hit.kind !== this.surface || hit.id !== this.owner || dot(gap, gap) > RADIUS * RADIUS)
          this.surface = 'miss'
        else this.phase = release ? 1 : phase
      }
      if (!release) return
      // Release at the actual contact, not the raised suction centre. Even a
      // free-air burst is a finite 3-D sphere at the end of the mouth trace.
      copy(hit.point, this.burst.from)
      w.damage.enqueue(this.burst)
      this.vortex.burst(s, RADIUS, this.displace(s))
      return
    }

    this.gather(s, phase)
    this.surface = hit.kind
    if (!tick || hit.id !== this.owner) {
      this.owner = hit.id
      this.reserve = 0
      for (const lane of this.eddies) lane.carried = -1
    }
    const stripping = hit.kind === 'structure' && hit.distance > 18
    let waterWork = 0
    if (hit.kind === 'water' && w.hydraulics) {
      // Draw at the mouth ray's actual contact, not the raised vortex eye.
      // The water carries this stroke instead of an instant implosion. The
      // one completed rupture above still belongs to the weapon.
      // Unlike the slack taken up by a facade, water responds to the
      // pressure difference from the first beat. Flow speed scales with
      // its square root. Start a broad head before the eye closes; the
      // same solver limits speed, work, and run-up on a shallow bank.
      const strength = share * Math.sqrt(DRAW[Math.floor(tick / PULSE)] / 90)
      waterWork = w.hydraulics.drawIn(hit.point.x, hit.point.z, strength, PLAYER_ID)
      if (waterWork > 0) w.squall?.drawIn(hit.point, waterWork)
    } else if (tick % PULSE === 0) {
      // Only exposed moving fragments divert work from the broad stroke.
      // Re-sample midway through it to turn the same pieces after integration.
      const beat = DRAW[tick / PULSE] * share
      const shear = 0.1 + 0.1 * smoothstep(0.4, 0.72, phase)
      const focused = stripping ? this.entrain(s, phase, shear * beat) : 0
      this.reserve = focused
      this.suction.impulse = 2 * focused - beat
      w.damage.enqueue(this.suction)
    } else if (tick % PULSE === PULSE / 2 && stripping && this.reserve) {
      this.entrain(s, phase, this.reserve * share)
      this.reserve = 0
    }
    this.phase = phase
    this.vortex.pull(s, tick, phase, this.suction.from, RADIUS, waterWork)
  }

  draw(s: WeaponView, frame: DrawFrame): void {
    this.vortex.draw(s, frame, this.phase, this.suction.from)
  }
}
