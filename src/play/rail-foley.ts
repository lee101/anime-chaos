import { Chainage, railHeight, railX } from '../city/freight-line'
import { clamp, copy, distanceSq, hash32, madd, set, TAU, v3, type V3 } from '../core/math'
import { axleOffset, stock, wheelRadius, type FreightReach, type WagonView } from '../core/rail-stock'
import { STEP, type SoundCue, type World } from '../core/world'
import type { Chunk } from '../sim/debris'
import type { Hurl } from '../sim/hurl'

const tie = 0.65
const joint = 30 * tie
const running = 8.4

type Grip = Pick<Hurl, 'active' | 'body'>
export type RailWorld = World & {
  readonly freightReach?: FreightReach
  readonly hurl?: Grip
  readonly rival?: { readonly hurl?: Grip } | null
}

// The lane is shared, but only the joint stays put. Feedback flushes after
// rubble integrates, so match a loose load at the start of its sweep.
export function wheelSource(world: RailWorld, at: Readonly<V3>): WagonView | Chunk | undefined {
  if (at.y < wheelRadius) return
  for (const car of world.railway!.cars)
    if (distanceSq(at, car.load ? car.freight : car.position) < 0.01) return car
  const own = world.hurl?.body, other = world.rival?.hurl?.body
  if (own?.lading && distanceSq(at, own.previous) < 0.01) return own
  if (other?.lading && distanceSq(at, other.previous) < 0.01) return other
}

export function fitting(car: WagonView, cue: SoundCue, out: V3): V3 {
  if (cue === 'wheelset' && car.load) return copy(car.freight, out)
  const lift = cue === 'airhorn' ? car.height / 2 : cue === 'airbrake' ? 0.8 - car.height / 2 : 0
  madd(car.position, car.axes[1], lift, out)
  return cue === 'airhorn' ? madd(out, car.axes[2], -2, out) : out
}

export class RailFoley {
  private readonly line = new Chainage()
  private readonly at = v3()
  private readonly previous: Float64Array
  private readonly speeds: Float64Array
  private readonly velocity = v3()
  private carrying = 0
  private settle = 0
  private readonly joints: number[] = []
  private warned = 0
  private horn = 0
  private venting = false
  private motor = 0
  private next = 0

  constructor(private readonly world: RailWorld) {
    const road = world.railway!
    this.previous = Float64Array.from(road.cars, car => this.line.metres(car.position.z))
    this.speeds = Float64Array.from(road.cars, car => car.speed)
    // The embedded lengths are continuous. At a roadway the change of
    // support is at either edge of the apron, not at every concrete panel.
    for (let s = joint; s < this.line.length - 0.5; s += joint) {
      const z = this.line.station(s)
      if (!road.crossings.some(c => Math.abs(c.z - z) < c.half + 1.5)) this.joints.push(s)
    }
    for (const c of road.crossings) {
      this.joints.push(this.line.metres(c.z - c.half - 1), this.line.metres(c.z + c.half + 1))
    }
    this.joints.sort((a, b) => a - b)
  }

  // The wrist can carry the load at constant speed in silence. Measure
  // net velocity change, not distance travelled or time on the button.
  private carry(): void {
    const { tick, hurl, rival, effects } = this.world
    const own = hurl?.active ? hurl.body : undefined
    const body = own?.lading ? own : rival?.hurl?.active ? rival.hurl.body : undefined
    if (!body?.lading || body.carriedUntil <= tick) {
      this.carrying = 0
      return
    }
    if (body.id !== this.carrying) {
      this.carrying = body.id
      copy(body.velocity, this.velocity)
      // Leave the actual fracture and the receiving claw clear.
      this.settle = tick + 12
      return
    }
    if (tick < this.next || tick < this.settle) return
    const change = distanceSq(this.velocity, body.velocity)
    if (change < 7 ** 2) return
    const shove = Math.min(1, Math.sqrt(change) / 36)
    effects.sound('wheelset', body.position, 0.46 + 0.44 * shove, 0.89 + 0.18 * shove)
    copy(body.velocity, this.velocity)
    this.next = tick + 5
    this.settle = tick + (body.lading === 'tank' ? 27 : 19)
    this.motor = Math.max(this.motor, this.settle)
  }

  step(): void {
    const { railway, effects, tick } = this.world
    if (!railway) return
    const { cars, crossings } = railway
    const engine = cars[0]
    const speed = Math.abs(engine.speed)
    if (engine.alive && speed > 2 && engine.braking < 0.2 && tick >= this.horn) {
      const direction = Math.sign(engine.speed)
      let lead = engine
      // Shoving: only count stock still connected to the cab. An isolated
      // tank on the far approach can lower a gate but cannot blow this horn.
      if (direction < 0) {
        for (let i = 1; i < cars.length && cars[i].alive && cars[i].attached; i++) lead = cars[i]
      }
      const nose = lead.position.z + direction * lead.axes[2].z * stock[lead.role].length / 2
      for (let i = 0; i < crossings.length; i++) {
        const c = crossings[i], key = (i + 1) * direction
        const gap = direction * (c.z - nose) - c.half
        if (!c.active || c.occupied || this.warned === key || gap <= 0 || gap > 1.17 * direction * lead.speed) continue
        effects.sound('airhorn', fitting(engine, 'airhorn', this.at), 1.3, 0.98 + 0.004 * Math.min(10, speed))
        this.warned = key
        this.horn = tick + 180
        break
      }
    }

    this.carry()
    const packet = tick >= this.motor && tick >= this.next && engine.alive && speed > 0.7
    // Prioritise the load closing on the player within one firing packet.
    // Only the ranking looks ahead; emit at the real shell, never the
    // future intercept, and leave travel time to the listener.
    const leadTime = 37 * STEP
    if (packet) {
      const { position, velocity, yaw } = this.world.player
      madd(position, velocity, leadTime, this.at)
      this.at.x += 13 * Math.sin(yaw)
      this.at.z -= 13 * Math.cos(yaw)
    }
    let brake: WagonView | undefined, cargo: WagonView | undefined
    let force = 0, best = 0
    let strike = false
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i]
      if (!car.alive) continue
      if (!brake || car.braking > brake.braking) brake = car
      const before = this.previous[i], now = this.previous[i] = this.line.metres(car.position.z)
      const pace = Math.abs(car.speed)
      const dv = car.speed - this.speeds[i]
      this.speeds[i] = car.speed
      if (tick < this.next || pace < 0.5 || now === before) continue
      if (packet) {
        if (!car.load || Math.abs(dv) <= 0.12 * STEP) continue
        // Under draw or service braking let the moving lading take the
        // governor's slot. A reach can focus an existing sound, never
        // excite a stationary tank or leave a marker on a lost load.
        const thrust = Math.min(1, Math.abs(dv) / STEP)
        const dx = car.freight.x + leadTime * car.velocity.x - this.at.x
        const dz = car.freight.z + leadTime * car.velocity.z - this.at.z
        const near = 1 + (dx * dx + dz * dz) / 16 ** 2
        const score = car === this.world.freightReach?.wagon ? 2 : thrust / near
        if (score > best) {
          best = score
          force = thrust
          cargo = car
        }
        continue
      }
      const pivot = stock[car.role].pivot
      const reach = pivot + axleOffset
      const low = Math.min(before, now), high = Math.max(before, now)
      for (let k = 0; k < this.joints.length; k++) {
        const s = this.joints[k]
        if (s > high + reach) break
        if (s <= low - reach) continue
        // Each axle separately, in either direction. Never pre-schedule
        // its mate: the truck may be stopped or torn off between strikes.
        const centre = s + (low < s ? -pivot : pivot)
        const threshold = centre + (low < centre ? -axleOffset : axleOffset)
        if (threshold <= low || threshold > high) continue
        const z = this.line.station(s)
        const height = railHeight(z)
        set(this.at, railX(z), height + 0.1, z)
        // The apron seats on concrete. Its shorter, harder response and
        // the unsprung web don't drop an octave as the wheels slow down.
        const hard = height < 0.08 ? 1 : 0
        const load = Math.min(1, Math.sqrt(car.mass / stock.switcher.mass))
        const paceRatio = Math.min(1.3, pace / running)
        const gain = (0.44 + 0.56 * load + 0.06 * hard) * Math.sqrt(paceRatio)
        const lead = (s - now) * car.speed > 0
        const rate = 1.08 - 0.26 * load + 0.15 * paceRatio + 0.12 * hard
        effects.sound('wheelset', this.at, gain, rate + (lead ? 0.025 : -0.025))
        strike = true
      }
    }
    // Let Feedback choose the strongest simultaneous axle, then respect
    // its five-tick gate before spending a governor packet or another hit.
    if (strike) this.next = tick + 5
    else if (packet) {
      // A six-cylinder four-stroke at 1440 rpm fires at 72 Hz. Keep its
      // packet spacing even when the nearer acceleration masks the motor.
      const load = Math.max(0, 1 - engine.braking) * Math.min(1, speed / running)
      const rate = 0.72 + 0.29 * load + 0.04 * (hash32(tick) / 0x100000000 - 0.5)
      if (cargo && (best > 0.1 || engine.braking > 0.2)) {
        const weight = Math.sqrt(cargo.mass / stock.switcher.mass)
        effects.sound('wheelset', cargo.freight, 0.31 + 0.5 * force * weight,
          0.89 + 0.13 * Math.min(1, Math.abs(cargo.speed) / running))
      } else effects.sound('wheelset', engine.position, 0.26 + 0.52 * load, rate)
      this.motor = tick + Math.round(37 / rate)
      this.next = tick + 5
    }
    // The pressure change propagates down a single brake pipe. Don't
    // retrigger the dump at every distributor or as demand hunts at rest.
    if (!brake || brake.braking < 0.06) this.venting = false
    else if (!this.venting && brake.braking >= 0.2) {
      this.venting = true
      const pace = Math.abs(brake.speed)
      if (pace > 0.8) {
        const load = Math.min(1, Math.sqrt(brake.mass / stock.switcher.mass))
        const hard = railHeight(brake.position.z) < 0.08 ? 1 : 0
        effects.sound('airbrake', fitting(brake, 'airbrake', this.at),
          (0.63 + 0.54 * Math.min(1, pace / 9)) * (0.7 + 0.3 * load),
          1.03 - 0.16 * load + 0.016 * Math.min(14, pace) + 0.07 * hard)
      }
    }
  }
}

// Print the mono source once per device. Pressure, valve noise and wheel
// modes share a clock; all propagation belongs to the live/replay mixer.
const hz = 24000
const dt = TAU / hz
export const railSeconds = {
  airhorn: 1.29, wheelset: 0.29, traction: 0.83, airbrake: 1.04, tankSurge: 0.44, boxRattle: 0.27,
}
export type RailClip = keyof typeof railSeconds
export type RailBank = Record<RailClip, AudioBuffer>

export function isRailClip(clip: string): clip is RailClip {
  return clip in railSeconds
}

export function printRail(clip: RailClip, data: Float32Array): void {
  let a = 0, b = 0, c = 0, low = 0, high = 0, body = 0, drift = 0, pulse = 0
  let seed = 0x34d871cb
  for (let i = 0; i < data.length; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    const t = i / hz, left = (data.length - i - 1) / hz
    const noise = seed / 0x80000000
    high += 0.64 * (noise - high)
    low += 0.105 * (high - low)
    body += 0.035 * (low - body)
    drift += 0.002 * (body - drift)
    const hiss = high - low, rumble = body - drift
    let sample: number
    if (clip === 'airhorn') {
      // Two slightly mismatched throats and a shorter bell sharing one
      // valve. Pressure locks the diaphragms after the spit; they break
      // up at different points as the manifold empties. No second attack.
      const pressure = Math.min(1, t / 0.063) * Math.min(1, left / 0.22)
      const air = 0.944 + 0.056 * pressure + 0.13 * drift + 0.012 * low
      a += dt * 218.5 * air
      b += dt * 223.8 * (air + 0.023 * rumble)
      c += dt * 326 * (air + 0.065 * drift)
      const bore = Math.sin(a) + 0.81 * Math.sin(b) + 0.76 * Math.sin(c)
      const brass = Math.sin(2 * a) + 0.51 * Math.sin(3 * a) + 0.74 * Math.sin(2 * b) +
        0.53 * Math.sin(3 * c) + 0.29 * Math.sin(5 * b) + 0.26 * Math.sin(7 * a)
      sample = pressure * (0.092 * bore + 0.068 * pressure * brass + 0.15 * low) +
        hiss * (0.054 + 0.17 * (1 - pressure)) * Math.min(1, t / 0.018, left / 0.16)
    } else if (clip === 'airbrake') {
      // Broad valve discharge gives way to stick-slip on a wheel web.
      // Intermittent grip modulates the higher mode more strongly.
      const pressure = Math.min(1, t / 0.026) / (1 + 8 * t * t)
      const grip = clamp(0.6 + 15 * drift + 0.52 * Math.sin(35 * t), 0, 1) *
        clamp((t - 0.14) / 0.19, 0, 1) * Math.min(1, left / 0.25)
      a += dt * (1160 + 31 * grip + 92 * rumble)
      b += dt * (2680 + 16 * grip + 460 * drift)
      // Shoe drag roughens the web, breaking up the sustained whistle.
      c += dt * (409 + 44 * grip + 155 * rumble)
      sample = pressure * (0.39 * hiss + 0.7 * low) + grip *
        (0.069 * Math.sin(a) + 0.046 * grip * Math.sin(b) + 0.24 * low +
          (0.04 + 0.18 * low) * Math.sin(c))
    } else if (clip === 'traction') {
      a += 72 * (1 + drift) / hz
      if (a >= 1) {
        a--
        pulse = 0.86 + 0.14 * noise
      }
      pulse *= 0.982
      b += 0.1 * (pulse - b)
      c += 0.01 * (b - c)
      sample = (0.58 * (b - c) + 1.12 * rumble + 0.14 * low + 0.2 * pulse * hiss) *
        Math.min(1, t / 0.13, left / 0.18)
    } else if (clip === 'tankSurge') {
      // A broad shove into the head, then a turbulent return through
      // the liquid. The wet wall chokes off the steel modes early.
      const front = Math.min(1, t / 0.018) * Math.exp(-t * 15)
      const wash = Math.min(1, t / 0.13, left / 0.24) * clamp(0.77 + 8 * drift, 0.2, 1)
      a += dt * (158 + 52 * rumble)
      b += dt * (457 + 90 * low)
      const bend = 0.12 + 0.32 * wash
      pulse += bend * (low - c - 0.48 * pulse)
      c += bend * pulse
      sample = front * (0.31 * Math.sin(a) + 0.22 * Math.sin(b) + 0.38 * low) +
        wash * (1.24 * rumble + 0.68 * pulse + 0.28 * (low - body))
    } else if (clip === 'boxRattle') {
      // A corrugated side gives first; the lighter keeper runs out of
      // play and rings back against the cam bar on a separate decay.
      const u = Math.max(0, t - 0.049)
      const panel = Math.exp(-t * 23), latch = Math.min(1, u / 0.002) * Math.exp(-u * 32)
      sample = panel * (0.24 * Math.sin(237 * TAU * t) + 0.17 * Math.sin(683 * TAU * t) +
        0.58 * low + 0.26 * hiss) + latch * (0.17 * Math.sin(892 * TAU * u) +
        0.15 * Math.sin(2031 * TAU * u) + 0.39 * hiss + 0.37 * low)
    } else {
      const shock = Math.exp(-t * 40), edge = Math.exp(-t * 141)
      const roll = 0.72 + 0.28 * Math.cos(TAU * t * running / tie)
      const u = Math.max(0, t - 0.014)
      const seat = Math.min(1, u / 0.002) * Math.exp(-u * 48)
      sample = shock * (0.26 * Math.sin(109 * TAU * t) + 0.16 * Math.sin(381 * TAU * t) + 0.49 * low) +
        edge * (0.37 * hiss + 0.14 * Math.sin(2471 * TAU * t)) +
        seat * (0.13 * Math.sin(527 * TAU * u) + 0.28 * low) +
        Math.exp(-t * 17) * (0.089 * Math.sin(997 * TAU * t) + 0.062 * Math.sin(1665 * TAU * t)) +
        roll * (1.08 * rumble + 0.25 * low + 0.07 * hiss) * Math.min(1, left / 0.16)
    }
    data[i] = sample * Math.min(1, t / 0.001, left / 0.035)
  }
}

export function railBank(context: BaseAudioContext): RailBank {
  function print(clip: RailClip): AudioBuffer {
    const buffer = context.createBuffer(1, Math.round(railSeconds[clip] * hz), hz)
    printRail(clip, buffer.getChannelData(0))
    return buffer
  }
  return {
    airhorn: print('airhorn'), airbrake: print('airbrake'), wheelset: print('wheelset'),
    traction: print('traction'), tankSurge: print('tankSurge'), boxRattle: print('boxRattle'),
  }
}
