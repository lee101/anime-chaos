import {
  DEG,
  copy,
  cross,
  distanceSq,
  dot,
  hash32,
  lengthSq,
  madd,
  normalize,
  right,
  scale,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import { PLAYER_ID, RayHit, STEP } from '../core/world'
import type { BodyView } from '../core/world'
import { TUNING } from './combat'
import type { Resonance, WeaponView } from './combat'
import { FireSpray } from './fire-spray'

const REACH = TUNING.caldera.reach
const ANGLE = 15 * DEG
const SLOPE = Math.tan(ANGLE)
const COS = Math.cos(ANGLE)
// The sphere through both the lip and the far circle encloses the spherical sector.
const SEARCH = REACH / (2 * COS)
const DIRECT = 150 * STEP
const SAMPLE_TICKS = 6

// Fine moving targets can slip between successive tongues. Alternate by stable
// ID within each group, so a screened car can't starve the rest of the street.
class Candidate {
  readonly direction = v3()
  last = -1
  id = -1
  order = Infinity
}

class Contact {
  readonly point = v3()
  id = -1
  tick = -Infinity
  radius = 0
}

export class Furnace implements Resonance {
  private readonly spray = new FireSpray()
  private readonly ray = { origin: v3(), direction: v3(), range: REACH, ignore: PLAYER_ID }
  private readonly hit = new RayHit()
  private readonly across = v3()
  private readonly up = v3()
  private readonly center = v3()
  private readonly offset = v3()
  private readonly axis = v3()
  private readonly traffic = new Candidate()
  private readonly defense = new Candidate()
  private readonly heat = {
    kind: 'thermal' as const,
    source: PLAYER_ID,
    from: v3(),
    direction: v3(),
    amount: 0,
    radius: 0,
    impulse: 0,
    groundCoupling: 0,
  }
  // At most the core, two tongues and two targeted rays per step.
  private readonly contacts = Array.from({ length: 5 * SAMPLE_TICKS }, () => new Contact())
  private next = 0
  private deposited = 0
  private sharedHull = false

  step(s: WeaponView): void {
    this.spray.step(s)
    if (!s.firing) return
    const { world: w, axis, firing } = s
    const core = w.aim.hit
    this.deposited = 0
    this.ray.origin = w.player.mouth
    this.spray.jet(s, axis, core, 0)
    this.strike(s, axis, core, true)

    // Work in a plane perpendicular to the true mouth trace, even when the
    // camera pick would have taken the head beyond its physical yaw limit.
    const { across, up } = this
    across.x = -axis.z
    across.y = 0
    across.z = axis.x
    if (lengthSq(across) < 1e-8) right(w.aim.yaw, across)
    else normalize(across, across)
    cross(across, axis, up)
    this.spray.shear(s, across, up)

    // Open across the full 30° fan. Then shed folds out from the core,
    // rather than sweeping a jet around the rim like a rotating sprinkler.
    const age = firing - 1
    if (age < 2) {
      const angle = age * Math.PI * 0.5
      this.tongue(s, 1, angle, 1)
      this.tongue(s, 2, angle + Math.PI, 1)
    } else {
      this.fold(s, 1, (age - 2) / 10)
      this.fold(s, 2, (age + 3) / 13)
    }

    if (age % 3 !== 0) return
    copy(axis, this.axis)
    this.traffic.order = this.defense.order = Infinity
    madd(this.ray.origin, axis, SEARCH, this.center)
    w.nearby(this.center, SEARCH, this.consider, 'targets')
    this.probe(s, this.defense)
    this.probe(s, this.traffic)
  }

  private fold(s: WeaponView, stream: number, cycle: number): void {
    const index = Math.floor(cycle)
    const phase = cycle - index
    const seed = hash32(index * 2 + stream)
    // Each eddy draws its own short arc and pinches back into the nozzle
    // axis before the next one forms. The scattering plane can change there
    // without joining two distant launches with an airborne arc of fuel.
    const opening = Math.sin(phase * Math.PI)
    const twist = ((seed >>> 16) / 65536 - 0.5) * (phase - 0.5)
    const angle = (seed & 65535) * (Math.PI / 32768) + twist
    const spread = stream === 1 ? opening : 0.44 * opening * opening
    this.tongue(s, stream, angle, spread)
  }

  private tongue(s: WeaponView, stream: number, angle: number, spread: number): void {
    const { ray, hit } = this
    const d = ray.direction
    madd(s.axis, this.across, SLOPE * spread * Math.cos(angle), d)
    madd(d, this.up, SLOPE * spread * Math.sin(angle), d)
    normalize(d, d)
    s.world.raycast(ray, hit)
    this.spray.jet(s, d, hit, stream)
    this.strike(s, d, hit, false)
  }

  private readonly consider = (body: BodyView): void => {
    if (body.kind === 'player' || body.kind === 'prop' || body.kind === 'debris') return
    const group = body.kind === 'car' || body.kind === 'boat' ? this.traffic : this.defense
    const order = (body.id - group.last - 1) >>> 0
    if (order >= group.order) return
    const d = sub(body.position, this.ray.origin, this.offset)
    const depth = dot(d, this.axis)
    if (depth <= 0 || lengthSq(d) > (REACH + body.radius) ** 2) return
    madd(d, this.axis, -depth, d)
    const transverse = Math.sqrt(lengthSq(d))
    const limit = depth * SLOPE
    if ((transverse - limit) * COS > body.radius) return
    // For a wingtip just inside the fan, test the rim, not the out-of-cone
    // fuselage centre. The broad sphere is never itself a damage contact.
    if (transverse > limit) scale(d, limit / transverse, d)
    normalize(madd(d, this.axis, depth, d), group.direction)
    group.order = order
    group.id = body.id
  }

  private probe(s: WeaponView, c: Candidate): void {
    if (c.order === Infinity) return
    c.last = c.id
    if (s.world.aim.hit.id === c.id) return
    copy(c.direction, this.ray.direction)
    if (s.world.raycast(this.ray, this.hit) && this.hit.id === c.id)
      this.strike(s, c.direction, this.hit, false)
  }

  // Damage deposits have finite radii. Two distinct contacts (e.g. asphalt
  // under the bumper and a direct hit on the bonnet) can still bathe one
  // vehicle. Reserve its whole bounding hull for the first deposit this tick.
  private readonly checkHull = (body: BodyView): void => {
    if (this.sharedHull || body.kind === 'player' || body.kind === 'prop') return
    for (let n = 0, i = this.next; n < this.deposited; n++) {
      i = i === 0 ? this.contacts.length - 1 : i - 1
      const old = this.contacts[i]
      if (distanceSq(old.point, body.position) <= (body.radius + old.radius) ** 2) {
        this.sharedHull = true
        return
      }
    }
  }

  private strike(s: WeaponView, d: V3, hit: RayHit, core: boolean): void {
    if (hit.kind === 'miss') return
    if (hit.kind === 'water') {
      this.spray.steam(s, d, hit, core)
      return
    }
    const { world: w } = s
    const surface = hit.kind === 'structure' || hit.kind === 'terrain'
    const radius = surface ? 2.5 + Math.min(1.65, hit.distance * 0.015) : 1.65
    let ticks = 1
    if (!core) {
      ticks = Math.min(SAMPLE_TICKS, s.firing)
      // Integrate only time not already delivered to this exposed patch.
      // A vehicle is a single target, including a large multi-part aircraft;
      // a building can receive independent deposits several bays apart.
      for (let i = this.next, n = 0; n < this.contacts.length; n++) {
        i = i === 0 ? this.contacts.length - 1 : i - 1
        const old = this.contacts[i]
        const elapsed = w.tick - old.tick
        if (elapsed >= ticks) break
        // A different slab ID at a joint does not grant the same footprint
        // another six ticks of heat. Mobile targets instead follow their ID.
        if (surface) {
          const reach = elapsed ? Math.max(radius, old.radius) : radius + old.radius
          if (distanceSq(old.point, hit.point) > reach * reach) continue
        } else if (old.id !== hit.id) continue
        if (elapsed < 3) return
        ticks = elapsed
        break
      }
      if (this.deposited) {
        this.sharedHull = false
        w.nearby(hit.point, radius, this.checkHull, 'targets')
        if (this.sharedHull) return
      }
    }
    this.deposited++
    const mark = this.contacts[this.next]
    this.next = (this.next + 1) % this.contacts.length
    mark.id = hit.id
    mark.tick = w.tick
    mark.radius = radius
    copy(hit.point, mark.point)

    // Local surface dose only. A swept cone or a sphere as wide as the fan
    // would cook a target behind the first intact wall. Fires owns afterburn.
    const event = this.heat
    event.from = hit.point
    event.direction = d
    event.radius = radius
    event.amount = DIRECT * (ticks - 1 + s.share)
    event.impulse = event.amount * (hit.kind === 'debris' ? 0.18 : 0.025)
    w.damage.enqueue(event)
    this.spray.splash(s, d, hit, core)
  }

  draw(s: WeaponView, frame: DrawFrame): void {
    this.spray.draw(s, frame)
  }
}
