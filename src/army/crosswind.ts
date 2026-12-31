import { clamp, dot, length, madd, normalize, rotate, scale, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { sampleSpout } from '../core/squall'
import type { Spout } from '../core/squall'
import { GRAVITY, RayHit, STEP, TERRAIN_ID } from '../core/world'
import type { World } from '../core/world'
import type { Fires } from '../sim/fires'
import type { Unit } from './squad'

const HALF_RHO = 0.0006125 // tonnes/m³
const span = v3(),
  normal = v3(),
  aft = v3(),
  flow = v3(),
  point = v3()
const overload = {
  kind: 'kinetic' as const,
  source: TERRAIN_ID,
  instigator: 0,
  from: point,
  radius: 0.15,
  falloff: 'flat' as const,
  amount: 0,
  playerLimit: 0,
  groundCoupling: 0,
}

// A short-lived avoidance demand, not a second collision volume. Probe along
// the real drift (not the nose), just beyond each lifting surface and below
// the keel. A receding obstacle or a chip crossing the sight isn't a wall.
export class Clearance {
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private next = 0
  turn = 0
  rise = 0

  scan(world: World & { fires?: Pick<Fires, 'smokeAhead'> }, u: Unit): void {
    const decay = world.tick > this.next + 1 ? 0 : 1 - 1.16 * STEP
    this.turn *= decay
    this.rise *= decay
    if (world.tick < this.next) return
    const jet = u.kind === 'jet'
    this.next = world.tick + (jet ? 5 : 10)
    const { ray, hit } = this
    const speed = length(u.velocity)
    if (speed < 2) return
    const axis = scale(u.velocity, 1 / speed, ray.direction)
    const reach = jet ? 65 : 12 + speed * 1.15
    const rightX = -axis.z,
      rightZ = axis.x
    const p = u.position
    ray.ignore = u.id
    ray.range = reach
    let risk = 0,
      turn = 0
    for (let s = -1; s <= 1; s++) {
      const tip = s * (jet ? 10 : 9)
      set(ray.origin, p.x + tip * rightX, p.y + (s ? (jet ? 0 : 2) : -6), p.z + tip * rightZ)
      if (!world.raycast(ray, hit)) continue
      if (hit.kind === 'missile' || hit.mass < 0.12 * u.mass) continue
      const closing = speed - dot(hit.velocity, axis)
      if (closing <= 0) continue
      const urgency = 1 - hit.distance / (reach * Math.min(1, closing / speed))
      if (urgency <= 0) continue
      const across = hit.velocity.x * rightX + hit.velocity.z * rightZ
      const incoming = clamp((-s * across) / 35, -0.6, 0.6)
      // The shoulder was already in the survey. A claw in motion, not
      // incidental overlap with a resting upper arm, calls for a hard break.
      // For a committed sweep even the receding edge has just crossed
      // the wing. Remember transverse speed in either direction.
      const response = hit.striking
        ? 1 + Math.abs(across) / 35
        : (hit.kind === 'player' ? 0.14 : 1) * (1 + incoming)
      const demand = Math.min(1, urgency * response)
      risk = Math.max(risk, demand)
      turn -= s * demand
    }
    const fires = world.fires
    if (fires) {
      const soot = fires.smokeAhead(madd(p, axis, reach * 0.55, point), flow)
      risk = Math.max(risk, soot)
      turn += soot * (flow.x * rightX + flow.z * rightZ)
    }
    if (risk >= this.rise) {
      this.rise = risk
      this.turn = clamp(turn, -1, 1)
    }
  }
}

// Split the lifting surface at the fuselage. Each half sees its own incidence,
// including the height difference in a bank. CL rises with sin(alpha) until
// stall; on the rotor the disc admits flow even at zero forward airspeed.
function pressure(jet: boolean, air: V3, speed: number): number {
  const through = dot(air, normal)
  return jet
    ? speed * clamp(4 * through, -1.45 * speed, 1.45 * speed)
    : Math.sqrt(speed * speed + 32 * 32) * through
}

function panel(s: Readonly<Spout>, u: Unit, arm: number, trim: number): number {
  madd(u.position, span, arm, point)
  if (u.kind === 'helicopter') madd(point, normal, 2.35, point)
  if (!sampleSpout(s, point, flow)) return 0
  sub(flow, u.velocity, flow)
  return pressure(u.kind === 'jet', flow, length(flow)) + trim
}

// The controller already flies in still air. Charge only the difference in
// aerodynamic force, never a drag step merely for entering the sample radius.
// Return the extra bank demanded of the existing rate-limited flight controls.
export function airLoad(world: Pick<World, 'spout' | 'damage'>, u: Unit): number {
  const s = world.spout
  if (!s || !sampleSpout(s, u.position, flow)) return 0
  const jet = u.kind === 'jet',
    v = u.velocity
  rotate(u.orientation, set(span, 1, 0, 0), span)
  rotate(u.orientation, set(normal, 0, 1, 0), normal)
  rotate(u.orientation, set(aft, 0, 0, 1), aft)
  const speed = length(sub(flow, v, flow)),
    still = length(v)
  const k = HALF_RHO / u.mass
  const side = k * (jet ? 17 : 20) * (speed * dot(flow, span) + still * dot(v, span))
  const axial = k * (jet ? 1.4 : 6) * (speed * dot(flow, aft) + still * dot(v, aft))
  const arm = jet ? 3.8 : 5.2
  const area = jet ? 42 : 48 // wing planform or effective loaded fraction of the rotor disc, m²
  const trim = pressure(jet, v, still)
  const left = k * area * panel(s, u, -arm, trim)
  const right = k * area * panel(s, u, arm, trim)
  madd(v, span, side * STEP, v)
  madd(v, aft, axial * STEP, v)
  madd(v, normal, (left + right) * 0.5 * STEP, v)

  // A brief peak can be ridden out. Sustained overload on either root tears
  // the spar/mast through the regular FIFO, preserving the actual velocity,
  // sweep, kill attribution and ballistic handoff. No radial blast or kick.
  const peak = Math.max(Math.abs(left), Math.abs(right))
  const excess = Math.sqrt(peak * peak + side * side + axial * axial) / GRAVITY - (jet ? 6.5 : 2.2)
  if (excess > 0) {
    overload.instigator = u.id
    overload.from = u.position
    overload.amount = u.maxHp * excess * 5 * STEP
    world.damage.enqueue(overload)
  }
  // Half-load difference times arm / specific roll inertia, against the
  // attitude servo's restoring torque. Positive bank leans into a +X gust.
  const torque = (right - left) * 0.5 * arm
  const bank = torque / ((jet ? 11 : 6) * 4 ** 2) + 0.5 * Math.atan2(side, GRAVITY)
  return clamp(bank, -0.72, 0.72)
}

// The broken jet already gets still-air drag in Wrecks; the gunship loses
// its lifting disc. Neither has an autopilot to cancel the crossflow.
export function wreckLoad(s: Readonly<Spout>, u: Unit): void {
  if (!sampleSpout(s, u.position, flow)) return
  const v = u.velocity
  const speed = length(sub(flow, v, flow))
  const k = (HALF_RHO * STEP) / u.mass
  if (u.kind === 'helicopter') {
    madd(v, flow, 17 * k * speed, v)
    return
  }
  rotate(u.orientation, set(aft, 0, 0, 1), aft)
  const still = length(v)
  const axial = speed ? dot(flow, aft) / speed : 0
  const trim = still ? dot(v, aft) / still : 0
  madd(v, v, (5.7 + 28 * (1 - trim * trim)) * k * still, v)
  madd(v, flow, (5.7 + 28 * (1 - axial * axial)) * k * speed, v)
}

// A 4.4 m round presents its casing and fins to crossflow but only its small
// nose to a headwind. Bend the ray as well as the trail, even after cutoff.
export function missileLoad(s: Readonly<Spout>, at: V3, v: V3, heading: V3, mass: number): void {
  if (!sampleSpout(s, at, flow)) return
  const along = dot(flow, heading),
    speed = length(v)
  madd(flow, heading, -along, flow)
  const k = (HALF_RHO * STEP) / mass
  const head = along - speed
  madd(v, heading, 0.09 * k * (head * Math.abs(head) + speed * speed), v)
  madd(v, flow, 1.65 * k * length(flow), v)
  normalize(v, heading)
}
