import { Chainage, railHeight, railX } from '../city/freight-line'
import {
  axisAngle, clamp, dot, lerp3, madd, quat, quatMul, rotate, scale, set, sub, v3, yawQuat,
} from '../core/math'
import type { Quat, V3 } from '../core/math'
import { axleOffset, stock, wheelRadius } from '../core/rail-stock'
import type { Consignment, RailType, WagonView } from '../core/rail-stock'
import { Batch, ParticleKind } from '../core/scene'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { STEP } from '../core/world'
import type { World } from '../core/world'
import { bogie, rollingCaps } from './bogie'
import { exhaust, headlamp, switcher, workingLamps } from './switcher'
import { consignment, wagon } from './wagon'

const X = v3(1, 0, 0), Y = v3(0, 1, 0), Z = v3(0, 0, 1)
const roles: readonly RailType[] = ['switcher', 'tank', 'flat', 'tank', 'flat']
const colors = [0xe9a02a, 0x545a5c, 0x99452f, 0xc7c4af, 0x386566]
const HALF_TRAVEL = 0.018 // metres of free draft before the spring engages

function survey(line: Chainage, s: number, at: V3): void {
  const z = line.station(s)
  set(at, railX(z), railHeight(z), z)
}

// Pitch the wheelsets onto the actual grade, even where the recessed rail
// passes through a road. A truck swivels independently of the body chord.
class Truck {
  readonly at = v3()
  readonly anchor = v3()
  readonly rotation = quat()
  readonly a = v3()
  readonly b = v3()
  yaw = 0

  follow(line: Chainage, s: number, turn: Quat): void {
    survey(line, s - axleOffset, this.a)
    survey(line, s + axleOffset, this.b)
    lerp3(this.a, this.b, 0.5, this.at)
    this.yaw = Math.atan2(this.b.x - this.a.x, this.b.z - this.a.z)
    yawQuat(-this.yaw, this.rotation)
    const slope = (this.b.y - this.a.y) / (2 * axleOffset)
    if (slope) quatMul(this.rotation, axisAngle(X, -slope, turn), this.rotation)
    madd(this.at, rotate(this.rotation, Y, this.anchor), wheelRadius, this.anchor)
  }
}

export class Wagon implements WagonView {
  readonly kind = 'train'
  readonly position = v3()
  readonly velocity = v3()
  readonly rotation = quat()
  readonly axes = [v3(), v3(), v3()]
  readonly clearanceBox = v3()
  readonly trucks = [new Truck(), new Truck()]
  readonly skin: Batch
  readonly gear: Batch
  readonly load?: Consignment
  readonly origin = v3()
  readonly freight = v3()
  readonly spec
  readonly height: number
  readonly mass: number
  readonly fuel: number
  readonly radius: number
  readonly half: V3
  private readonly turn = quat()
  private roll = 0
  private tilt = 0
  private pitch = 0
  private dive = 0
  private wheelAngle = 0
  private oldSpeed: number
  speed: number
  attached: boolean
  alive = true
  braking = 0
  brakeDemand = 0
  force = 0
  stretch = 0
  fault = Infinity
  wear = 0
  heat = 0
  contact = -1
  lastTouch = -Infinity
  readonly cause = { id: 0, instigator: 0 }

  constructor(
    readonly id: number,
    readonly role: RailType,
    readonly index: number,
    public s: number,
    speed: number,
    line: Chainage,
  ) {
    this.spec = stock[role]
    this.attached = index !== 0
    this.speed = this.oldSpeed = speed
    this.skin = new Batch(role === 'switcher' ? 240 : 44)
    if (role === 'switcher') switcher(this.skin, colors[index])
    else {
      wagon(this.skin, role, colors[index])
      this.load = consignment(role, colors[index], index)
    }
    this.gear = bogie(role === 'switcher')
    this.height = this.spec.height
    this.mass = this.spec.mass + (this.load?.mass ?? 0)
    this.fuel = this.load?.fuel ?? (role === 'switcher' ? 1.45 : 0)
    this.half = v3(this.spec.width / 2, this.height / 2, this.spec.length / 2)
    this.radius = Math.sqrt(dot(this.half, this.half))
    this.place(line)
  }

  place(line: Chainage): void {
    const { position, rotation, turn, axes, half, origin, speed, spec, clearanceBox } = this
    const a = this.trucks[0], b = this.trucks[1]
    a.follow(line, this.s - spec.pivot, turn)
    b.follow(line, this.s + spec.pivot, turn)
    const run = sub(b.at, a.at, axes[2])
    const yaw = Math.atan2(run.x, run.z)
    const lateral = speed * speed * (b.yaw - a.yaw) / (2 * spec.pivot)
    // Support springs take up lateral load and braking torque. The body
    // rolls out of a bend but its bogies remain pinned to both railheads.
    this.tilt += (lateral * 0.91 - 90 * this.roll - 10 * this.tilt) * STEP
    this.roll = clamp(this.roll + this.tilt * STEP, -0.042, 0.042)
    const accel = clamp((speed - this.oldSpeed) / STEP, -8, 8)
    this.dive += (-accel * 0.22 - 82 * this.pitch - 9 * this.dive) * STEP
    this.pitch = clamp(this.pitch + this.dive * STEP, -0.012, 0.012)
    this.oldSpeed = speed
    yawQuat(-yaw, rotation)
    quatMul(rotation, axisAngle(X, this.pitch - run.y / (2 * spec.pivot), turn), rotation)
    quatMul(rotation, axisAngle(Z, this.roll, turn), rotation)
    rotate(rotation, X, axes[0])
    rotate(rotation, Y, axes[1])
    rotate(rotation, Z, axes[2])
    lerp3(a.at, b.at, 0.5, origin)
    // Pivot about the truck bowl, not the top of the rail.
    origin.y += 0.94
    madd(origin, axes[1], -0.94, origin)
    madd(origin, axes[1], half.y, position)
    if (this.load) this.point(this.load.centre, this.freight)
    scale(axes[2], speed, this.velocity)
    this.wheelAngle = this.s / wheelRadius
    const x = axes[0], y = axes[1], z = axes[2]
    clearanceBox.x = Math.abs(x.x) * half.x + Math.abs(y.x) * half.y + Math.abs(z.x) * half.z
    clearanceBox.y = Math.abs(x.y) * half.x + Math.abs(y.y) * half.y + Math.abs(z.y) * half.z
    clearanceBox.z = Math.abs(x.z) * half.x + Math.abs(y.z) * half.y + Math.abs(z.z) * half.z
  }

  point(local: V3, out: V3): V3 {
    rotate(this.rotation, local, out)
    return madd(this.origin, out, 1, out)
  }

  draw(out: Batch): void {
    out.appendTransformed(this.skin, this.origin, this.rotation)
    if (this.load) out.appendTransformed(this.load.skin, this.freight, this.rotation)
    for (const t of this.trucks) {
      out.appendTransformed(this.gear, t.at, t.rotation)
      rollingCaps(out, t.at, t.rotation, this.wheelAngle)
    }
  }
}

// One powered end; the opposite trip is a propelling move. Tonnes, metres,
// kN, kW. Couplers exchange equal/opposite impulses. Brake pipe propagation
// is not instantaneous and neither is the release of a compressed buffer.
export class Consist {
  readonly line = new Chainage()
  readonly cars: Wagon[] = []
  private readonly head = new Batch(8)
  private readonly tail = new Batch(8)
  private readonly stack = v3()
  private readonly haze = v3()
  private readonly lit = v3()
  private readonly pipeLag = new Uint8Array(roles.length)
  private readonly mass: number
  private braking = 0
  private throttle = 0
  private readonly valve = new Float64Array(18)
  private tap = 0
  private hold = 0
  private direction = 1
  private quiet = 0
  private emergency = false
  private stopped = false
  private readonly steam: ParticleQueue

  constructor(private readonly w: World, particles: ParticleQueue) {
    this.steam = particles
    const head = this.line.metres(99)
    let s = head, total = 0
    for (let i = 0; i < roles.length; i++) {
      const type = roles[i]
      if (i) s -= (stock[type].length + stock[roles[i - 1]].length) / 2 + HALF_TRAVEL
      this.pipeLag[i] = Math.round((head - s) / (STEP * 235))
      const c = new Wagon(w.allocateId(), type, i, s, 8.4, this.line)
      this.cars.push(c)
      total += c.mass
    }
    this.mass = total
    workingLamps(this.head, true)
    workingLamps(this.tail, false)
  }

  brake(from = this.cars[0].s): void {
    this.emergency = true
    for (const other of this.cars) {
      const gap = Math.abs(from - other.s)
      other.fault = Math.min(other.fault, this.w.tick + Math.ceil(gap / (235 * STEP)))
    }
  }

  sever(c: Wagon): void {
    if (!c.attached) return
    c.attached = false
    c.stretch = 0
    this.brake(c.s + c.half.z)
  }

  private driver(): void {
    const engine = this.cars[0]
    const toEnd = this.direction > 0
      ? this.line.length - 11.5 - engine.s
      : this.cars[this.cars.length - 1].s - 10.5
    const speed = this.direction * engine.speed
    if (this.emergency || !engine.alive) {
      this.throttle = this.braking = 0
      return
    }
    if (this.stopped || (speed < 0.12 && toEnd < 1.3)) {
      this.throttle = 0
      this.braking = 1
      this.stopped = true
      if (++this.hold >= 60 * 4) {
        this.hold = 0
        this.stopped = false
        this.direction *= -1
      }
      return
    }
    // Reserve distance for the brake pipe and cylinder rise. Start a
    // controlled service brake far enough back to avoid the physical stop.
    const target = Math.min(this.direction > 0 ? 8.4 : 6.8, Math.sqrt(1.7 * Math.max(0, toEnd - 0.44 * speed)))
    // Draw the slack out under low traction before accelerating into a
    // crossing. A standing start leaves time for the half-booms to lower.
    const pickup = 0.185 + 0.305 * clamp((speed - 3) / 0.6, 0, 1)
    const request = clamp((target - speed) * 2.6, -1.06, pickup)
    this.braking = clamp((-request - 0.019) / 1.12, 0, 1)
    const demand = clamp(this.mass * (request + 0.019), 0, Math.min(175, 910 / Math.max(0.1, speed)))
    this.throttle += clamp(demand - this.throttle, -18, 2.2)
  }

  private pull(front: Wagon, rear: Wagon): void {
    if (!front.alive || !rear.alive) return
    const gap = front.s - rear.s - front.half.z - rear.half.z
    const travel = gap - clamp(gap, -HALF_TRAVEL, HALF_TRAVEL)
    const rate = front.speed - rear.speed
    if (!travel || (travel > 0 && !rear.attached)) {
      rear.stretch = 0
      return
    }
    let load = 14200 * travel + 610 * rate
    load = travel > 0 ? Math.max(0, load) : Math.min(0, load)
    if (rear.attached && (load > 1760 || load < -2650)) {
      this.sever(rear)
      const hinge = madd(rear.position, rear.axes[2], rear.half.z, this.stack)
      this.w.effects.sound('girder', hinge, 0.88, 0.83)
      this.w.effects.burst('sparks', hinge, Math.min(1.2, Math.abs(rate) / 8), rear.axes[2])
      if (load > 0) return
    }
    if (Math.abs(rate) > 0.55 && !rear.stretch && this.w.tick > this.quiet) {
      this.quiet = this.w.tick + 19
      this.w.effects.sound('landing', rear.position, Math.min(0.86, Math.abs(rate) * 0.24), 0.72)
    }
    // A failed drawbar can no longer tow, but the buffers can still push.
    const force = Math.max(load, -4400)
    front.force -= force
    rear.force += force
    rear.stretch = travel
  }

  step(): void {
    this.driver()
    const { cars, valve, w } = this
    this.tap = (this.tap + 1) % valve.length
    valve[this.tap] = this.braking
    for (const c of cars) {
      if (!c.alive) continue
      const lag = this.pipeLag[c.index]
      c.brakeDemand = w.tick >= c.fault ? 1.16 : valve[(this.tap - lag + valve.length) % valve.length]
      c.braking += clamp(c.brakeDemand - c.braking, -1.6 * STEP, 2.3 * STEP)
    }
    const dt = STEP / 3
    for (let j = 0; j < 3; j++) {
      for (const c of cars) c.force = c.index === 0 ? this.throttle * this.direction : 0
      for (let i = 1; i < cars.length; i++) this.pull(cars[i - 1], cars[i])
      for (const c of cars) {
        if (!c.alive) continue
        const speed = c.speed + dt * c.force / c.mass
        // Dissipation cannot reverse a stopped car, including one standing
        // on compressed draft gear. Release only when traction exceeds it.
        const decel = 0.016 + 0.000026 * speed * speed + 1.12 * c.braking
        c.speed = speed - clamp(speed, -decel * dt, decel * dt)
        c.s += dt * c.speed
      }
    }
    for (const c of cars) if (c.alive) c.place(this.line)
    const lead = cars[0]
    if (!lead.alive) return
    if (w.tick % (this.throttle > 45 ? 5 : 10) === 0) {
      const f = this.throttle / 175
      const at = lead.point(exhaust, this.stack)
      const v = scale(lead.velocity, 0.45, this.haze)
      v.y = 2.1 + f * 2.4
      this.steam.spawn(w.time, ParticleKind.Soot, at, v, 2, lead.id ^ w.tick,
        0.37 + f * 0.18, 1.65, 0.42, 0.085, 0.18 + f * 0.25, 0x71736f)
    }
  }

  draw(frame: DrawFrame): void {
    for (const c of this.cars) if (c.alive) c.draw(frame.dynamic)
    const lead = this.cars[0]
    if (!lead.alive) return
    const forward = this.direction > 0
    frame.dynamic.appendTransformed(forward ? this.head : this.tail, lead.origin, lead.rotation)
    const at = lead.point(headlamp(forward), this.lit)
    madd(at, lead.axes[2], 2.4 * this.direction, at)
    frame.lights.add(at.x, at.y, at.z, 13, 0xffe2ac, 3.1)
  }
}
