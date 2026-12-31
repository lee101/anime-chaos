import { clamp, copy, cross, dot, lengthSq, madd, scale, set, sub, v3, type V3 } from '../core/math'
import { sampleSpout, type Spout } from '../core/squall'
import { GRAVITY, RayHit, STEP, waterLevel, type World } from '../core/world'
import type { Chunk } from './debris'

const AIR = 0.001225 // tonnes/m³
// Intact glazing, open torn frames, roughly rectangular rubble and timber.
const CD = { glass: 1.42, steel: 1.06, concrete: 1.12, asphalt: 1.22, wood: 1.15 }

export class DebrisWind {
  private readonly air = v3()
  private readonly arm = v3()
  private readonly flow = v3()
  private readonly force = v3()
  private readonly torque = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: 0, ignoreDebris: true }
  private readonly hit = new RayHit()

  // Transverse slip pressure at a station along a girder or wagon. The
  // ends of a spinning load move differently even in a uniform current.
  private pressure(a: Chunk, s: Readonly<Spout>, axis: V3, offset: number): number {
    const { force, torque, ray } = this
    if (!sampleSpout(s, madd(a.position, axis, offset, ray.origin), force)) return 0
    sub(force, a.velocity, force)
    madd(force, cross(a.spin, axis, torque), -offset, force)
    return lengthSq(cross(axis, force, torque))
  }

  private exposed(a: Chunk, world: World, period: number): boolean {
    const tick = world.tick
    if (!a.sleeping && tick < a.windCheck) return true
    const { ray, hit, air } = this
    copy(a.position, ray.origin)
    ray.ignore = a.id
    if (a.sleeping) {
      // Don't pluck the support out of a stack. Include parked rubble here,
      // but not in the much more frequent upstream architecture probe.
      set(ray.direction, 0, 1, 0)
      ray.range = a.plumb + 0.06
      ray.ignoreDebris = false
      if (world.raycast(ray, hit) && hit.kind !== 'water') {
        a.windCheck = -(tick + 4)
        return false
      }
    }
    // Look along the feeder wind, not back down the updraft into the deck.
    // Moving bodies refresh in staggered cohorts during a collapse.
    const horizontal = Math.sqrt(air.x * air.x + air.z * air.z)
    if (horizontal) set(ray.direction, -air.x / horizontal, 0, -air.z / horizontal)
    else set(ray.direction, 0, -1, 0)
    ray.range = 9
    ray.origin.y += Math.max(0, this.arm.y)
    // A light object in front of a solid wall must not mask the wall.
    ray.ignoreDebris = true
    let lee = world.raycast(ray, hit, 'architecture') && hit.kind !== 'water'
    if (!lee && a.sleeping) {
      ray.ignoreDebris = false
      lee = world.raycast(ray, hit) && hit.kind !== 'water' && hit.mass >= 2
    }
    // Slow pieces move less than 27 cm over two skipped ticks. Keep
    // fast airborne shards on the normal contact cadence.
    if (a.sleeping) period = lee ? 4 : 1
    else if (period < 3 && lengthSq(a.velocity) < 8 ** 2) period = 3
    a.windCheck = (lee ? -1 : 1) * (tick + period - ((tick + a.id) % period))
    return !lee
  }

  // A parked body only tests breakaway. Integrate once, before the ordinary
  // swept contacts, so impacts spend the momentum acquired in the wind.
  apply(
    a: Chunk,
    world: World,
    s: Readonly<Spout>,
    tide: number,
    bed: number,
    period: number,
  ): boolean {
    // The same signed exposure deadline guards the final impulse below.
    // In a known lee no force or pressure-centre work can reach the body.
    if (a.windCheck < -world.tick) return false
    const { air, arm, flow, force, torque } = this
    const p = a.position
    if (!sampleSpout(s, p, air)) return false
    const windSq = lengthSq(air)
    if (!windSq) return false
    const bottom = p.y - a.extent.y
    const wet =
      bottom < tide ? clamp((waterLevel(world, p.x, p.z) - bottom) / (2 * a.extent.y), 0, 1) : 0
    if (wet === 1) return false

    // The pressure centre moves toward the leading edge as a plate turns
    // oblique, and toward the exposed end as a spar enters the water.
    const x = a.axes[0],
      y = a.axes[1],
      z = a.axes[2]
    const h = a.half
    sub(air, a.velocity, flow)
    const slipSq = lengthSq(flow)
    if (!slipSq) return false
    const bias = -0.45 / Math.sqrt(slipSq)
    scale(x, h.x * dot(flow, x) * bias, arm)
    madd(arm, y, h.y * dot(flow, y) * bias, arm)
    madd(arm, z, h.z * dot(flow, z) * bias, arm)
    // Two Gauss stations resolve the first moment of broadside pressure
    // across long spans. Bias the resultant toward the loaded end within
    // the remaining span, then use the same point-slip work bound as a
    // compact shard. A waterline already selects the exposed end below.
    const span = Math.max(h.x, h.y, h.z)
    if (!wet && span >= 2.4 && span * span > 0.68 * a.radius * a.radius) {
      const axis = span === h.z ? z : span === h.x ? x : y
      const station = span / Math.sqrt(3)
      const left = this.pressure(a, s, axis, -station)
      const right = this.pressure(a, s, axis, station)
      const shift = (right - left) / (left + right + 1)
      madd(arm, axis, shift * (station - Math.abs(dot(arm, axis))), arm)
    }
    arm.y += wet * (a.extent.y - arm.y)
    sub(flow, cross(a.spin, arm, torque), flow)
    const speed = Math.sqrt(lengthSq(flow))
    if (!speed) return false

    // Project all three faces onto relative flow. Resolve part of the
    // pressure along each face normal: an inclined sheet develops lift,
    // and a rolling sheet alternately presents its edge and broad face.
    const size = a.size
    const u = dot(flow, x) * size.y * size.z
    const v = dot(flow, y) * size.x * size.z
    const round = a.lading === 'tank'
    const w = dot(flow, z) * size.x * size.y * (round ? Math.PI / 4 : 1)
    const broadside = round ? Math.sqrt(u * u + v * v) : Math.abs(u) + Math.abs(v)
    scale(flow, 0.65 * (broadside + Math.abs(w)), force)
    madd(force, x, 0.35 * speed * u, force)
    madd(force, y, 0.35 * speed * v, force)
    madd(force, z, 0.35 * speed * w, force)

    // Near the bed, fast flow across the top and still air beneath can
    // peel a loose sheet off the street before the updraft develops.
    // This lift is perpendicular to slip, fading as the underside vents.
    if (!wet) {
      // Reuse the contact height while seated. Once a sheet starts to
      // rise off a roof, the last sweep's bearing is only a hint: check
      // the actual deck until the gap vents or the sheet clears the lip.
      let floor = -Infinity
      if (a.support === 'terrain' || a.support === 'structure') floor = a.floor
      else if (a.windCheck && a.bearingId && a.velocity.y > 0 && bottom < a.floor + a.radius)
        floor = world.structures.bearingHeight(p.x, p.z, p.y - a.plumb + 0.055)
      if (floor === -Infinity && bottom < bed + a.radius) floor = world.terrain.height(p.x, p.z)
      const gap = Math.max(0, bottom - floor)
      if (gap < a.radius) {
        const plan = round
          ? Math.sqrt(x.y * x.y + y.y * y.y) * size.x * size.z + Math.abs(z.y) * Math.PI * h.x * h.x
          : Math.abs(x.y) * size.y * size.z +
            Math.abs(y.y) * size.x * size.z +
            Math.abs(z.y) * size.x * size.y
        // Edge separation creates more suction over a long, flat sheet
        // than a block. Use its volume per projected area as thickness.
        const flat = Math.max(0, 1 - 3 * size.x * size.y * size.z / (plan * a.radius))
        const lift = (0.3 + 0.23 * flat) * plan * (1 - gap / a.radius) ** 2
        force.x -= lift * flow.x * flow.y
        force.y += lift * (flow.x * flow.x + flow.z * flow.z)
        force.z -= lift * flow.z * flow.y
      }
    }

    // The same effective inertia as the water and contact pivots. Limit
    // the impulse by point slip, including rotational work, so even foil
    // cannot overshoot the air and gain energy in its rest frame.
    const inertia = 0.4 * a.radius * a.radius
    cross(arm, force, torque)
    const forceSq = lengthSq(force)
    const limit = dot(force, flow) / (forceSq + lengthSq(torque) / inertia)
    const drag = 0.5 * AIR * CD[a.material] * (1 - wet) * STEP * Math.min(1, windSq / 100)
    const k = Math.min(limit, drag / a.mass)
    if (a.support && (a.sleeping || lengthSq(a.velocity) < 0.01)) {
      const normal = dot(force, a.up)
      const load = GRAVITY * STEP - k * normal
      // A load can roll across a deck long before it skids lengthwise.
      // Compare the wind's moment about the contact line to the same
      // pressure offset used in the active solver (I/m = r²/2).
      const rolling = a.rollArm(a.up)
      if (rolling) {
        const drive = dot(torque, z) + h.x * dot(cross(a.up, force, flow), z)
        if (load >= 0 && k * Math.abs(drive) <= rolling * load &&
            k * Math.abs(dot(force, z)) <= 0.55 * load) return false
      } else {
        const grip = (a.heavy ? 0.55 : 0.68 + 0.73 / 0.93) * load
        if (grip >= 0 && k * k * (forceSq - normal * normal) <= grip * grip) return false
      }
    }
    if (!this.exposed(a, world, period)) return false
    if (!a.sleeping) {
      madd(a.velocity, force, k, a.velocity)
      madd(a.spin, torque, k / inertia, a.spin)
    }
    return true
  }
}
