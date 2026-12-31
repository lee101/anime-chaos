import { copy, distanceSq, set, v3, type V3 } from '../core/math'
import type { PointLights } from '../core/scene'
import { STEP, type PlayerState, type SoundCue, type World } from '../core/world'
import type { CarTake } from '../sim/car-film'
import type { FrontView } from '../sim/pressure-lock'
import { snapSeconds } from './foley'
import { frontSeconds, isFrontCue, seamShift } from './front-sound'
import type { Clip } from './mix'
import { isRailClip, railSeconds } from './rail-foley'

// Capture the emission, not the mix at the end of the old camera boom. The
// mixer lends this record only for the duration of the callback.
export interface Emission {
  clip: Clip
  owner: PlayerState
  colour: number
  attack: number
  scatter?: { at: V3; gain: number }
  seamVelocity?: Readonly<V3>
  trail?: Flight
}

export interface RecordedCue {
  tick: number
  cue: SoundCue
  at: V3
  gain: number
  rate: number
  clip: Clip
  other: boolean
  colour: number
  attack: number
  landing?: V3
  landingGain: number
  seamVelocity?: V3
  trail?: Flight
  offset: number
}

// AirTrack already samples the actual body about ten times a second. Save
// those fixes, not the ID (which now points at a different moment in time).
export class Flight {
  private readonly fixes = new Float32Array(72 * 4)
  private used = 0
  end = Infinity

  record(tick: number, p: V3): void {
    const i = this.used
    if (i === this.fixes.length) return
    this.fixes[i] = tick
    this.fixes[i + 1] = p.x
    this.fixes[i + 2] = p.y
    this.fixes[i + 3] = p.z
    this.used += 4
  }

  follow(tick: number, at: V3): boolean {
    if (tick >= this.end) return false
    const p = this.fixes
    let i = 0
    while (i + 4 < this.used && p[i + 4] <= tick) i += 4
    const j = i + 4 < this.used ? i + 4 : i
    const t = j === i ? 0 : Math.max(0, (tick - p[i]) / (p[j] - p[i]))
    set(
      at,
      p[i + 1] + (p[j + 1] - p[i + 1]) * t,
      p[i + 2] + (p[j + 2] - p[i + 2]) * t,
      p[i + 3] + (p[j + 3] - p[i + 3]) * t,
    )
    return true
  }
}

type Exposure = { tick: number; state: { lights: PointLights }; cars?: CarTake }

const SAMPLES = 512
const STRIDE = 6
const SPRAY = 2 * STRIDE
const PER_TICK = SPRAY + 5

type Boundary = Pick<FrontView, 'active' | 'pressure' | 'a' | 'b' | 'at' | 'speed'>

// A closing throat during intake; after ignition a free jet opens up.
// In a lock the shorter column is loaded harder. Project the shared
// compression point along the line of the mouths, rejecting sideways
// excursions. Motion towards an outlet increases its back pressure.
export function constriction(p: PlayerState, front: Boundary | undefined, other: boolean): number {
  if (p.power === 'charging') return p.charge
  if (p.power !== 'channeling' || !front?.active) return 0
  const { a, b, at, speed, pressure } = front
  const shift = (distanceSq(a, at) - distanceSq(b, at)) / distanceSq(a, b)
  const push = Math.max(-1, Math.min(1, shift + speed / 67))
  return pressure * (0.6 + (other ? 0.4 : -0.4) * push)
}

// Read twice along the light cone: estimate flight from the current mouth,
// then refine it from the moving source. The receiver never lags a head turn.
class Throat {
  readonly mouth = v3()
  power: PlayerState['power'] = 'idle'
  held = false
  load = 0
  constriction = 0

  listen(data: Float32Array, lane: number, first: number, cursor: number, eye: V3): void {
    let tick = cursor
    for (let pass = 0; pass <= 2; pass++) {
      const i = (Math.max(first, Math.floor(tick)) % SAMPLES) * PER_TICK + lane
      set(this.mouth, data[i], data[i + 1], data[i + 2])
      if (pass === 2) {
        const state = data[i + 3]
        this.held = !!(state & 4)
        this.power = state & 2 ? 'channeling' : state & 1 ? 'charging' : 'idle'
        this.load = data[i + 4]
        this.constriction = data[i + 5]
      } else tick = cursor - Math.sqrt(distanceSq(this.mouth, eye)) / (343 * STEP)
    }
  }
}

function recordMouth(
  data: Float32Array, i: number, p: PlayerState, active: boolean, load: number, aperture: number,
) {
  data[i] = p.mouth.x
  data[i + 1] = p.mouth.y
  data[i + 2] = p.mouth.z
  const mode = p.power === 'channeling' ? 2 : p.power === 'charging' ? 1 : 0
  data[i + 3] = active ? mode + (p.breathHeld ? 4 : 0) : 4
  data[i + 4] = load
  data[i + 5] = aperture
}

export class SoundReel {
  private readonly data = new Float32Array(SAMPLES * PER_TICK)
  private readonly spent = new Uint8Array(SAMPLES)
  private first = Infinity
  private last = 0
  private next = 0
  private start = 0
  private frames: readonly Exposure[] = []
  private latest = -1
  private checkFire = 0
  readonly fire = v3()
  fireGain = 0
  readonly cues: RecordedCue[] = []
  readonly player = new Throat()
  readonly rival = new Throat()
  readonly intake = v3()
  private readonly fitting = v3()
  lift = 0
  cursor = 0
  speed = 1

  sample(
    w: Pick<World, 'tick' | 'player' | 'aim' | 'run'>,
    rival: PlayerState | undefined,
    load: number,
    spray: number,
    front?: Boundary,
  ): void {
    const { tick, run, player } = w
    this.first = Math.max(Math.min(tick, this.first), tick - SAMPLES + 1)
    const i = (tick % SAMPLES) * PER_TICK
    const playing = run.phase === 'playing'
    recordMouth(this.data, i, player, playing || run.phase === 'roam', load, constriction(player, front, false))
    if (rival) recordMouth(this.data, i + STRIDE, rival, playing, 0, constriction(rival, front, true))
    const p = w.aim.hit.point
    this.data[i + SPRAY] = p.x
    this.data[i + SPRAY + 1] = p.y
    this.data[i + SPRAY + 2] = p.z
    this.data[i + SPRAY + 3] = spray
    this.data[i + SPRAY + 4] = tick
  }

  record(
    w: Pick<World, 'tick' | 'player'>,
    eye: V3,
    cue: SoundCue,
    at: V3,
    gain: number,
    rate: number,
    source: Emission,
  ): void {
    // Continuous channels are recovered even when their onset pre-dates the cut.
    if (cue === 'laser' || cue === 'flame') return
    const e = (this.cues[this.last++ % SAMPLES] ??= {
      tick: 0, cue, at: v3(), gain, rate, clip: source.clip, other: false,
      colour: 0, attack: 0, landingGain: 0, offset: 0,
    })
    e.tick = w.tick
    e.cue = cue
    copy(at, e.at)
    e.gain = gain * Math.sqrt(1 + distanceSq(eye, at) / 145 ** 2)
    e.rate = rate
    e.clip = source.clip
    e.other = source.owner !== w.player
    e.colour = source.colour
    e.attack = source.attack
    e.landing = source.scatter?.at
    e.landingGain = source.scatter?.gain ?? 0
    e.seamVelocity = source.seamVelocity ? copy(source.seamVelocity, e.seamVelocity) : undefined
    e.trail = source.trail
  }

  begin(start: number, frames: readonly Exposure[]): void {
    this.frames = frames
    this.latest = -1
    this.checkFire = this.fireGain = 0
    this.start = this.cursor = start
    this.speed = 0.93
    this.next = this.last - this.cues.length
    this.spent.fill(0)
  }

  // The cabin and the fire survey use the same recorded street. Never
  // infer a passing car from the current simulation or a future exposure.
  private advance(): void {
    while (this.frames[this.latest + 1]?.tick <= this.cursor) this.latest++
  }

  cars(back: number): CarTake | undefined {
    this.advance()
    return this.frames[this.latest - back]?.cars
  }

  // Fires.draw prints a luminous base at 14 times the burning width,
  // following its carrier and cooling along the red/amber line. Resolve
  // the loudest hearth at the *new* ear, including pre-cut ignitions.
  private burning(eye: V3): void {
    const { frames, cursor } = this
    this.advance()
    this.fireGain = 0
    for (let j = this.latest; j >= 0; j--) {
      const frame = frames[j]
      if (frame.tick < cursor - 40) break
      const { data, words, count, stride } = frame.state.lights
      for (let i = 0; i < count * stride; i += stride) {
        const radius = data[i + 3], color = words[i + 4]
        if (radius < 7 || radius > 21 || color >>> 16 !== 255) continue
        const cooling = 137 - ((color >>> 8) & 255)
        if (cooling < 0 || cooling > 60 || Math.abs(46 - (color & 255) - cooling * 26 / 60) > 1) continue
        const x = data[i], y = data[i + 1], z = data[i + 2]
        const d2 = (x - eye.x) ** 2 + (y - eye.y) ** 2 + (z - eye.z) ** 2
        if (d2 > 150 ** 2) continue
        const tick = cursor - Math.sqrt(d2) / (343 * STEP)
        if (tick < frame.tick || frames[j + 1]?.tick <= tick) continue
        const gain = Math.min(0.83, 0.011 * radius * data[i + 5]) / Math.sqrt(1 + d2 / 68 ** 2)
        if (gain <= this.fireGain) continue
        this.fireGain = gain
        set(this.fire, x, y, z)
      }
    }
    this.checkFire = cursor + 4
  }

  listen(eye: V3, duel: boolean, play: (event: RecordedCue, gain: number) => void): void {
    const { cursor, data, first } = this
    if (cursor >= this.checkFire) this.burning(eye)
    this.player.listen(data, 0, first, cursor, eye)
    if (duel) this.rival.listen(data, STRIDE, first, cursor, eye)
    // A crest leaves a fixed point, unlike a moving mouth. Keep the last
    // audible sample through a release, not the next (possibly dry) aim ray.
    this.lift = 0
    for (let tick = Math.floor(cursor); tick >= Math.max(first, cursor - 90); tick--) {
      const i = (tick % SAMPLES) * PER_TICK + SPRAY
      if (!data[i + 3] || data[i + 4] !== tick) continue
      set(this.intake, data[i], data[i + 1], data[i + 2])
      const age = cursor - tick - Math.sqrt(distanceSq(eye, this.intake)) / (343 * STEP)
      if (age >= 0 && age < 2) {
        this.lift = data[i + 3]
        break
      }
    }
    // Events are ordered by emission, not by arrival. A distant salvo must
    // not hold up a heel landing beside the witness several ticks later.
    for (let j = this.next; j < this.last; j++) {
      const slot = j % SAMPLES
      const e = this.cues[slot]
      if (e.tick > cursor) break
      if (!this.spent[slot]) {
        let range2 = distanceSq(eye, e.at)
        let age = cursor - e.tick - Math.sqrt(range2) / (343 * STEP)
        if (age < 0) continue
        this.spent[slot] = 1
        // A cut can bisect a long roll, tear or call. Join its audible
        // tail at source time, never the attack or a live replacement.
        const before = age > cursor - this.start
        let at = e.at
        let ringing = e.cue === 'thunder' || e.cue === 'rebar' ||
          (e.cue === 'snap' && age * STEP * e.rate < snapSeconds) ||
          e.cue === 'vesper' || e.cue === 'caldera' || e.cue === 'nacre'
        if (before && isFrontCue(e.clip)) {
          // Packets stay where they left the front, including after rupture.
          // The source clock into a cut depends on the new listener's bearing.
          if (e.seamVelocity) age *= seamShift(e.seamVelocity, at, eye)
          ringing = age * STEP * e.rate < frontSeconds[e.clip]
        } else if (before && isRailClip(e.clip) && age * STEP * e.rate < railSeconds[e.clip]) {
          // Join a moving horn at its recorded roof, not at the point
          // where the valve opened. The last pressure front can arrive
          // after the switcher has been destroyed.
          ringing = !e.trail || e.trail.follow(e.tick + age, this.fitting)
          if (ringing && e.trail) {
            at = this.fitting
            range2 = distanceSq(eye, at)
            age = cursor - e.tick - Math.sqrt(range2) / (343 * STEP)
          }
        }
        if (before ? ringing : age < 10) {
          const event = before ? { ...e, at, offset: age * STEP * e.rate } : e
          play(event, (0.85 * e.gain) / Math.sqrt(1 + range2 / 145 ** 2))
        }
      }
      if (j === this.next) this.next++
    }
  }
}
