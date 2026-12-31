import { clamp, hash32, TAU, type V3 } from '../core/math'

// Each fix is a pressure packet leaving the seam, not another ignition.
// The 150 ms overlap blends independent jets at successive world bearings.
export const frontHz = 24000
export const frontSeconds = { lock: 0.39, shear: 0.30, blowback: 1.06 }
export type FrontCue = keyof typeof frontSeconds

export function isFrontCue(clip: string): clip is FrontCue {
  return clip in frontSeconds
}

// Arrival spacing already changes with slant range. Change the duration of
// the air passing the ear by the same ratio. Do not print the camera's pitch
// into the recording: a witness across the street can hear the reverse pass.
export function seamShift(velocity: Readonly<V3>, at: Readonly<V3>, eye: Readonly<V3>): number {
  const x = eye.x - at.x, y = eye.y - at.y, z = eye.z - at.z
  const toward = (x * velocity.x + y * velocity.y + z * velocity.z) /
    Math.sqrt(x * x + y * y + z * z + 16)
  return 343 / (343 - clamp(toward, -56, 56))
}

// Velocity of a lossy, pressure-loaded cavity. The drive is the irregular
// flow in each throat, never a free-running oscillator or pitched loop.
class Cavity {
  private displacement = 0
  private velocity = 0

  pass(flow: number, hz: number, loss: number): number {
    const dt = hz * (TAU / frontHz)
    this.velocity += dt * (flow - this.displacement - loss * this.velocity)
    this.displacement += dt * this.velocity
    return this.velocity
  }
}

// A fast positive compression followed by suction, with zero net area.
function shock(age: number): number {
  return age < 0 ? 0 : (1 - age) * Math.exp(-age)
}

export function printFront(cue: FrontCue, data: Float32Array, take = 0, braced = false): void {
  const held = cue === 'shear', release = cue === 'blowback'
  const seated = held && braced
  const low = new Cavity(), throat = new Cavity(), bite = new Cavity(), edge = new Cavity()
  let seed = hash32((held ? 0x7731 : release ? 0x2ff5 : 0x8c31) + take)
  let jet = 0, wash = 0, drift = 0, hot = 0, weight = 0, flutter = 0, dc = 0
  for (let i = 0; i < data.length; i++) {
    const t = i / frontHz, left = (data.length - 1 - i) / frontHz
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    const air = seed / 0x80000000
    // The narrower jet chokes against the slower, broader one. Separate
    // turbulent scales break up its rim into short, hard bursts of grit.
    jet += 0.72 * (air - jet)
    wash += 0.14 * (jet - wash)
    drift += 0.0028 * (wash - drift)
    const squeeze = clamp(0.56 + drift * 10, 0.12, 1)
    const hiss = jet - wash
    // Unseating the pocket drives the trapped air with the same pressure
    // step we hear. Its first reversal no longer waits on a random eddy.
    const front = release ? shock((t - 0.002) / 0.0033) : 0
    const bulk = low.pass(wash + 0.55 * front, release ? 51 + 61 / (1 + 27 * t) : 103 + 47 * squeeze, 0.33)
    // When the feet take recoil the driven stream pinches the pocket.
    // Its shorter eddies carry a rough low-mid bark through cover instead
    // of adding more spray to the two mouths. Same turbulent driver.
    const neck = seated ? 408 + 163 * squeeze : 283 + 96 * squeeze
    const eddy = throat.pass(wash - 0.46 * bulk, neck + 52 * bulk, 0.21)
    flutter += 0.048 * (Math.abs(eddy) - flutter)
    weight += Math.abs(eddy) * (0.53 + squeeze)
    if (weight > 17) {
      weight -= 17
      hot = 0.4 + 0.6 * Math.abs(air)
    }
    hot *= 0.987
    const pinch = clamp(0.17 + 1.9 * flutter + 0.38 * bulk, 0, 1)
    const rasp = bite.pass(air, 704 + 418 * pinch + 110 * hot, 0.094 + 0.12 * hot)
    const spray = edge.pass(hiss, 1860 + 1250 * squeeze, 0.25)
    const rim = pinch * rasp
    const cut = 0.097 * rim + pinch * ((0.046 + 0.14 * hot) * spray + 0.12 * hiss)
    const core = release ? 0.31 * eddy + 0.33 * wash : 0.385 * bulk + 0.29 * eddy + 0.13 * wash
    let x: number
    if (held) {
      // Equal-power lap: no identical waveform under itself, including
      // through a replay cut between two pressure fixes.
      const flow = seated
        ? 0.48 * bulk + (0.14 + 0.49 * squeeze) * eddy + 0.23 * cut + 0.083 * rim
        : core + cut + 0.055 * rim
      x = flow * Math.sin(Math.PI * i / (data.length - 1))
    } else if (release) {
      // The first reversal is pressure. The torn rim follows as the
      // pocket empties: its dynamic pressure varies as flow squared,
      // so it clears well before the low wake dies away.
      const exhaust = Math.min(1, t / 0.022) * Math.exp(-5.5 * t)
      x = 0.48 * front + 1.45 * bulk * Math.exp(-3.25 * t) +
        (0.27 * hiss + cut) * Math.exp(-21 * t) +
        (core + 0.22 * cut + (0.205 * rim + 0.24 * eddy) * exhaust) * exhaust
    } else {
      // Two different admission times, then the narrowing sheet catches.
      // Leave the low register to the mouth jets once pressure has seated.
      const shove = shock((t - 0.003) / 0.002) - 0.69 * shock((t - 0.012) / 0.0035)
      const fill = Math.min(1, t / 0.027, left / 0.24)
      const choke = (0.36 * rim + 0.8 * eddy) * Math.min(1, t / 0.012)
      x = 0.35 * shove + (core - 0.205 * bulk + 1.46 * cut) * fill +
        (0.26 * hiss + 0.7 * wash + choke) * Math.exp(-27 * t)
    }
    dc += 0.006 * (x - dc)
    x -= dc
    // Bound only the exceptional peaks before the two spatial paths split.
    const over = Math.abs(x) - 0.34
    if (over > 0) x = Math.sign(x) * (0.34 + over / (1 + over / 0.19))
    data[i] = x * Math.min(1, t / 0.0015, left / 0.036)
  }
}

// Fixed once per duel-capable device. Adjacent nine-tick emissions always
// use different banks; selecting by source tick also survives a dropped voice.
export class FrontBank {
  private readonly lock: AudioBuffer
  private readonly blowback: AudioBuffer
  private readonly shear: AudioBuffer[] = []

  constructor(context: BaseAudioContext) {
    function print(cue: FrontCue, take = 0, braced = false): AudioBuffer {
      const buffer = context.createBuffer(1, Math.round(frontHz * frontSeconds[cue]), frontHz)
      printFront(cue, buffer.getChannelData(0), take, braced)
      return buffer
    }
    this.lock = print('lock')
    this.blowback = print('blowback')
    for (let i = 0; i < 6; i++) this.shear.push(print('shear', i), print('shear', i, true))
  }

  source(cue: FrontCue, tick: number, seed: number, braced: boolean): AudioBuffer {
    if (cue !== 'shear') return this[cue]
    const take = (tick & 1) * 3 + hash32(tick ^ seed) % 3
    return this.shear[2 * take + Number(braced)]
  }
}
