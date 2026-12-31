import { clamp, hash32, v3 } from '../core/math'
import type { Finder, OperatorState } from '../core/reportage'
import type { DrawFrame } from '../core/scene'
import type { World } from '../core/world'
import { SoundPath, type Output } from './acoustics'
import { firmness, printContact } from './contact-modes'

export interface Press {
  readonly operator: OperatorState
  readonly lens: Finder
  readonly taken: number
}

// Finite, mono close pickups. Peak budgets are before equal-power placement;
// the dry sole and the displaced water crossfade rather than summing at full load.
export const pickups = {
  shutter: [182, 0.192],
  ring: [354, 0.039],
  shoe: [204, 0.125],
  grit: [176, 0.04],
  water: [294, 0.115],
  sleeve: [225, 0.034],
  breath: [912, 0.059],
  draft: [390, 0.062],
} as const
type Pickup = keyof typeof pickups
type Landing = 'heel' | 'flat' | 'ball'

// A short friction or air packet. The two poles bound the turbulent band;
// the irregular pressure envelope is shared by all frequencies in the packet.
function rush(pcm: Float32Array, start: number, length: number, low: number, high: number, gain: number): void {
  const first = Math.round(start * 48), span = Math.round(length * 48)
  const a = 1 - Math.exp(-Math.PI * low / 24000), b = 1 - Math.exp(-Math.PI * high / 24000)
  let seed = hash32(first + span * 233 + low), floor = 0, air = 0, pressure = 0
  for (let i = 0; i < span; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    air += b * (seed / 0x80000000 - air)
    floor += a * (air - floor)
    pressure += 0.005 * (seed / 0x80000000 - pressure)
    const t = i / span
    pcm[first + i] += gain * 4 * t * (1 - t) * (air - floor) * (1 + 7 * pressure)
  }
}

export function printPickup(clip: Pickup, pcm: Float32Array, landing: Landing = 'heel'): void {
  if (clip === 'shutter') {
    // Latch, first curtain stops, then the second traverse and spring reset.
    // Successive releases load the same little magnesium shell in opposition.
    printContact({
      peak: 1, strain: 0.042, slip: 0.34,
      forces: [[1, 0.51, 38], [4.8, -0.84, 29], [9.3, 1, 19], [15, -0.46, 54],
        [62, -0.68, 39], [68.5, 0.83, 23], [72, -0.65, 32], [85, 0.51, 90],
        [108, -0.25, 46], [127, 0.12, 88]],
      modes: [[312, 12, 0.56], [547, 9, -0.8], [918, 5, 1], [1467, 6, 0.94],
        [2713, 4, -0.93], [4231, 2, 0.78], [6350, 1.4, -0.68]],
    }, pcm)
    rush(pcm, 2, 15, 1350, 9400, 0.45)
    rush(pcm, 61, 14, 1100, 8900, 0.38)
    rush(pcm, 74, 62, 420, 2800, 0.14)
  } else if (clip === 'ring') {
    // Rubber grip breaking free, then the much finer drag of the guide
    // in its greased cam track. No motor or end-stop on a partial pull.
    rush(pcm, 1, 43, 240, 1450, 1.22)
    rush(pcm, 5, 154, 450, 2690, 0.56)
    rush(pcm, 83, 253, 292, 1620, 0.64)
    for (let i = 0; i < 39; i++) {
      const n = hash32(i + 664) / 0x100000000
      rush(pcm, 3 + 301 * n, 4 + i % 13, 1080, 4500, 0.68 - 0.41 * n)
    }
  } else if (clip === 'shoe') {
    // Same sole, different pressure histories. Running loads the ball
    // first; a bent knee spreads the load instead of stamping the heel.
    const ball = landing === 'ball', flat = landing === 'flat'
    printContact({
      peak: 1, strain: 0.22, slip: 0.54,
      forces: ball ?
        [[1, 0.42, 164], [6, -0.7, 210], [13, 0.91, 275], [23, -0.86, 190],
          [31, 0.46, 125], [37, -0.38, 305], [53, 0.31, 360]] :
        flat ?
        [[2, 0.3, 296], [11, -0.51, 435], [23, 0.8, 372], [38, -0.72, 316],
          [52, 0.42, 370], [75, -0.29, 408], [119, 0.16, 435]] :
        [[1, 0.43, 82], [4, -0.93, 165], [9, 0.76, 440], [19, -0.67, 360],
          [47, 0.47, 125], [57, -0.52, 260], [69, 0.42, 390], [94, -0.21, 460]],
      modes: [[99, 18, 1], [163, 14, -0.89], [278, 12, 0.71], [496, 8, -0.65],
        [813, 5, 0.44], [1265, 3, -0.29]],
    }, pcm)
    rush(pcm, 1, flat ? 63 : 28, 350, ball ? 3100 : 2100, flat ? 0.22 : 0.44)
    rush(pcm, ball ? 19 : flat ? 79 : 42, 85, 440, 1670, 0.32)
  } else if (clip === 'grit') {
    rush(pcm, 5, 54, 790, 4400, 0.42)
    for (let i = 0; i < 28; i++) {
      const n = hash32(i + 71) / 0x100000000
      rush(pcm, 3 + 144 * n * n, 2 + i % 7, 860, 3100 + i * 170, 1 - 0.61 * n)
    }
  } else if (clip === 'water') {
    rush(pcm, 1, 71, 138, 720, 1.5)
    rush(pcm, 18, 172, 380, 2480, 0.72)
    // Small, rising cavities break in the spray after the initial shove.
    for (let i = 0; i < 37; i++) {
      const n = hash32(i + 211) / 0x100000000
      const start = Math.round(48 * (12 + 246 * n * n))
      const hz = 620 + 1960 * (hash32(i + 33) / 0x100000000)
      let phase = 0
      for (let j = 0; j < 576; j++) {
        const t = j / 576
        phase += Math.PI * hz / 24000 * (1 + 0.34 * t)
        pcm[start + j] += (1 - n * 0.51) * 0.92 * t * (1 - t) ** 3 * Math.sin(phase)
      }
      rush(pcm, start / 48, 6 + i % 16, 1330, 7800, 0.31 - 0.17 * n)
    }
  } else if (clip === 'sleeve') {
    rush(pcm, 2, 111, 360, 1680, 1)
    rush(pcm, 35, 153, 1470, 5600, 0.39)
    rush(pcm, 134, 81, 610, 2420, 0.78)
  } else if (clip === 'breath') {
    // Short draw through the nose, longer unvoiced release through the lips.
    rush(pcm, 1, 293, 630, 2380, 0.5)
    rush(pcm, 45, 212, 2350, 5260, 0.16)
    rush(pcm, 332, 473, 245, 1090, 1.32)
    rush(pcm, 367, 538, 780, 1920, 0.59)
  } else {
    rush(pcm, 1, 247, 48, 180, 1.4)
    rush(pcm, 48, 334, 152, 580, 0.56)
  }
  // Reject the slow pressure offset left by the turbulent envelope.
  let peak = 0, dc = 0
  for (let i = 0; i < pcm.length; i++) {
    dc += 0.003 * (pcm[i] - dc)
    pcm[i] -= dc
    peak = Math.max(peak, Math.abs(pcm[i]))
  }
  const trim = pickups[clip][1] / peak
  for (let i = 0; i < pcm.length; i++) pcm[i] *= trim * Math.min(1, (pcm.length - i - 1) / 240)
}

// Observe the committed roll and the sole odometer, never the input buttons.
// Joining the scene, resuming after a cut or redrawing a frame has no attack.
export class PressCadence {
  private taken: number
  private plant: number
  private lastTime?: number
  private phase = -1.3
  private zoom: number
  private stance: number
  private shock: number
  private nextShift = 0
  pull = 0
  shift = 0
  landing: Landing = 'heel'
  scuff = 0
  rate = 1
  shot = false
  foot = 0
  inhale = false
  breath = 0
  shoe = 0
  grit = 0
  water = 0
  sleeve = 0
  hard = 0
  wade = 0
  running = 0

  constructor(press: Press) {
    this.taken = press.taken
    this.plant = Math.floor(press.operator.stride / Math.PI)
    this.zoom = press.lens.zoom
    this.stance = press.operator.crouch
    this.shock = press.operator.shock
  }

  sample(press: Press, time: number): void {
    const { operator, lens, taken } = press
    const plant = Math.floor(operator.stride / Math.PI)
    this.foot = plant > this.plant ? (plant & 1 ? -1 : 1) : 0
    this.plant = plant
    this.shot = taken > this.taken
    this.taken = taken
    const { exertion, crouch, shock } = operator
    const brace = crouch * (0.66 + 0.34 * lens.steady)
    this.breath = (0.32 + 0.68 * exertion) * (1 - 0.88 * brace)
    const dt = time - (this.lastTime ?? time)
    this.lastTime = time
    // Integrate the hand-held lens's breathing rate through recovery.
    // Rest means a slow, quiet draw, not an abrupt gate at walking pace.
    this.phase += dt * (1.64 + 2.6 * exertion)
    this.inhale = this.phase >= 0
    if (this.inhale) this.phase = this.phase % (2 * Math.PI) - 2 * Math.PI
    this.shift = 0
    if (dt > 0) {
      // Fractional focal travel, not field of view: rotating a phone
      // changes the gate without making the operator pull the ring.
      const speed = 2 * (lens.zoom - this.zoom) / ((lens.zoom + this.zoom) * dt)
      this.pull = Math.abs(speed) > 0.12 ? clamp(speed / 5, -1, 1) : 0
      const bend = crouch - this.stance
      const jolt = shock - this.shock
      if (time >= this.nextShift && (Math.abs(bend) > 0.025 || jolt > 0.12)) {
        this.shift = jolt > 0.12 ? 0.65 + 0.35 * shock : bend > 0 ? 0.82 : -0.68
        this.nextShift = time + 0.29
      }
    }
    this.zoom = lens.zoom
    this.stance = crouch
    this.shock = shock
  }

  seat(operator: OperatorState, speed: number, wet: number, seed = 0): void {
    const { depth, surface, crouch } = operator
    this.running = clamp(speed / 5.95, 0, 1)
    // Variation is attached to a plant, never to the presentation tick.
    const mark = hash32((this.plant + 821) ^ seed)
    const transfer = (mark & 0xffff) / 65536
    this.rate = 0.88 + 0.08 * this.running + 0.12 * (mark >>> 16) / 65536
    const roll = this.running - 0.57 * crouch + 0.47 * (transfer - 0.5)
    this.landing = roll > 0.77 ? 'ball' : roll > 0.23 ? 'heel' : 'flat'
    this.scuff = (0.018 + 0.065 * transfer) * (1 - 0.56 * this.running)
    const work = (0.53 + 0.47 * this.running) * (1 - 0.39 * crouch) * (0.83 + 0.17 * transfer)
    const hard = this.hard = firmness(surface, wet)
    const wade = this.wade = clamp(depth / 0.16, 0, 1)
    const grit = surface === 'rubble' ? 1 : surface === 'road' ? 0.62 : surface === 'concrete' ? 0.32 : 0.49
    this.shoe = work * (0.52 + 0.48 * hard) * (1 - 0.92 * wade)
    this.grit = work * grit * (1 - wade) * (1 - wet * 0.74)
    this.water = work * (wade + (1 - wade) * (0.31 * wet + 0.24 * Math.sqrt(wade)))
    this.sleeve = work
  }
}

interface Lane {
  source: AudioBufferSourceNode
  volume: GainNode
  end: number
}

function release(lane: Lane, now: number): void {
  const stop = now + 0.012
  if (lane.end <= stop) return
  lane.volume.gain.cancelAndHoldAtTime(now)
  lane.volume.gain.linearRampToValueAtTime(0, stop)
  lane.source.stop(stop)
}

export class PressSound {
  private readonly path = new SoundPath()
  private readonly at = v3()
  private readonly gust = v3()
  private readonly buffers: Partial<Record<Pickup | Landing, AudioBuffer>> = {}
  private readonly lanes = new Map<Pickup, Lane>()
  private readonly cadence: PressCadence
  private nextDraft = 0
  private nextPull = 0
  private pull = 0
  private breath = 0
  shots = 0
  steps = 0

  constructor(private readonly press: Press) {
    this.cadence = new PressCadence(press)
  }

  leave(now: number): void {
    for (const lane of this.lanes.values()) release(lane, now)
    this.lanes.clear()
  }

  private play(output: Output, clip: Pickup, level: number, pan: number, rate: number, now: number,
    reflect = false, lag = 0): void {
    const { context } = output
    const old = this.lanes.get(clip)
    if (old) release(old, now)
    const take = clip === 'shoe' ? this.cadence.landing : clip
    let buffer = this.buffers[take]
    if (!buffer) {
      buffer = this.buffers[take] = context.createBuffer(1, pickups[clip][0] * 48, 48000)
      printPickup(clip, buffer.getChannelData(0), this.cadence.landing)
    }
    const source = context.createBufferSource(), volume = context.createGain()
    source.buffer = buffer
    source.playbackRate.value = rate
    volume.gain.value = level
    const side = context.createStereoPanner()
    side.pan.value = pan
    source.connect(volume).connect(side).connect(output.exterior)
    const end = now + lag + buffer.duration / rate
    if (reflect) {
      const send = context.createGain()
      send.gain.value = 0.46
      volume.connect(send)
      output.reflect(send, this.path, end)
    }
    source.start(now + lag)
    this.lanes.set(clip, { source, volume, end })
  }

  update(output: Output, world: World, camera: DrawFrame['camera'], now: number): void {
    const { press, cadence, at, path } = this
    const { operator } = press
    const { eye, yaw } = camera
    const time = world.time
    cadence.sample(press, time)
    const key = world.tick ^ world.options.seed
    if (cadence.shot) {
      this.shots++
      const walls = path.pickup(world, eye, eye, yaw)
      this.play(output, 'shutter', 1, 0.055, 0.99 + 0.02 * hash32(key) / 0x100000000, now, walls)
    }
    if (world.run.phase !== 'playing') return
    const { pull, shift } = cadence
    if (pull !== this.pull) {
      if (pull && Math.sign(pull) !== Math.sign(this.pull) && time >= this.nextPull) {
        this.play(output, 'ring', Math.abs(pull), -0.14, pull > 0 ? 1 : 0.91, now)
        this.nextPull = time + 0.09
      } else {
        const ring = this.lanes.get('ring')
        if (ring && now < ring.end) ring.volume.gain.setTargetAtTime(Math.abs(pull), now, 0.017)
      }
      this.pull = pull
    }
    if (shift)
      this.play(output, 'sleeve', Math.abs(shift), 0.16, shift > 0 ? 0.89 : 0.74, now)
    if (cadence.foot) {
      this.steps++
      const { position, velocity, depth } = operator
      const c = Math.cos(yaw), s = Math.sin(yaw)
      const speed = Math.hypot(velocity.x, velocity.z)
      const reach = 0.21 / Math.max(1, speed)
      at.x = position.x + velocity.x * reach + cadence.foot * 0.13 * c
      at.z = position.z + velocity.z * reach + cadence.foot * 0.13 * s
      at.y = position.y + Math.max(0.04, depth)
      const pan = clamp(((at.x - eye.x) * c + (at.z - eye.z) * s) / Math.max(0.65, eye.y - at.y), -0.48, 0.48)
      const film = position.y > world.terrain.height(position.x, position.z) + 0.1
        ? 0 : world.hydraulics?.film(position.x, position.z) ?? 0
      const rain = world.options.light === 'storm' && world.structures.supportHeight(at.x, at.z, Infinity) < eye.y
      cadence.seat(operator, speed, Math.max(film, rain ? 0.42 : 0), world.options.seed)
      const { running, wade, hard, shoe, grit, water, sleeve, scuff, rate } = cadence
      const walls = path.pickup(world, eye, at, yaw)
      this.play(output, 'shoe', shoe, pan, rate * (0.87 + 0.19 * hard), now, walls && wade < 0.5, path.delay)
      if (grit) this.play(output, 'grit', grit, pan, (0.65 + 0.49 * hard) / rate, now, false, path.delay + scuff)
      if (water) this.play(output, 'water', water, pan, rate * (1.23 - 0.52 * wade), now, walls && wade >= 0.5, path.delay)
      if (!shift) this.play(output, 'sleeve', sleeve, -0.24 * cadence.foot, rate + 0.07 * running, now, false, 0.087 - scuff)
    }
    if (cadence.inhale) {
      this.breath = cadence.breath
      this.play(output, 'breath', this.breath, 0, 0.58 + 0.44 * operator.exertion +
        0.08 * hash32(key ^ 479) / 0x100000000, now)
    } else if (Math.abs(this.breath - cadence.breath) > 0.021) {
      const air = this.lanes.get('breath')
      this.breath = cadence.breath
      if (air && now < air.end) air.volume.gain.setTargetAtTime(this.breath, now, 0.044)
    }
    // No wind oscillator. A physical pressure front must sweep this ear.
    if (world.draft && time >= this.nextDraft) {
      const air = world.draft.sample(eye, this.gust)
      this.nextDraft = time + (air > 0.06 ? 0.36 : 0.05)
      if (air > 0.06) {
        const side = this.gust.x * Math.cos(yaw) + this.gust.z * Math.sin(yaw)
        this.play(output, 'draft', air, -0.7 * side, 0.94 + 0.22 * air, now)
      }
    }
  }
}
