import { add, clamp, copy, distanceSq, hash32, sub } from '../core/math'
import type { V3 } from '../core/math'
import type { WagonView } from '../core/rail-stock'
import type { DrawFrame } from '../core/scene'
import { GRAVITY, PLAYER_ID, STEP, waterLevel } from '../core/world'
import type { PlayerState, SoundCue, Titan, World } from '../core/world'
import { TUNING } from '../sim/combat'
import type { Chunk } from '../sim/debris'
import type { Hurl } from '../sim/hurl'
import type { FrontView } from '../sim/pressure-lock'
import { AirTrack, Output, SoundPath } from './acoustics'
import { CabinNoise, CabinSound } from './cabin-sound'
import { contacts, firmness } from './contact-modes'
import { articulate } from './foley'
import { FrontBank, frontSeconds, isFrontCue, seamShift } from './front-sound'
import { cueMix, impacts, mix, takes } from './mix'
import type { Clip, Music } from './mix'
import { PressSound, type Press } from './press-sound'
import { fitting, isRailClip, railBank, wheelSource, type RailBank, type RailWorld } from './rail-foley'
import { ReplayStreet } from './replay-street'
import { constriction, Flight, type Emission, type RecordedCue, type SoundReel } from './sound-reel'
import { WindSound, windNoise } from './wind-sound'

const clips = Object.keys(mix) as (keyof typeof mix)[]
const hits = Object.keys(impacts) as (keyof typeof impacts)[]
const labels = [...clips, ...hits, ...Object.keys(frontSeconds), 'crack', 'snap', 'airhorn', 'airbrake', 'wheelset']
const banks = Object.entries(takes)
const VOICES = 24
// The edits and the cross-seam audio are already printed into the masters.
// Start at sample zero once, then let the renderer wrap at the decoded end.
const loopStart = { dawn: 3, breach: 39.7, pursuit: 0, bastion: 40.033, surf: 0, storm: 0 }

type SoundWorld = RailWorld & {
  readonly dispatch?: Press
  readonly hurl?: Hurl
  readonly rival?: { player: PlayerState; titan: Titan; hurl: Hurl; front: FrontView } | null
  readonly circuit?: { readonly recipient: number }
}

// Common low pressure, equal-power head shadow above it. Never delay a
// copy in the far ear: at small bearings the first mono null then sweeps
// right through the roar's formants. Width comes from direction and the
// independently measured returns, not from comb filtering the dry hit.
class Bearing {
  readonly stereo: ChannelMergerNode
  private readonly left: AudioParam
  private readonly right: AudioParam
  private side = 0
  private shade = 0
  private hz = 0
  screenHz = 0
  private bend = 0
  private ex = 0
  private ey = 0
  private ez = 0
  private sx = 0
  private sy = 0
  private sz = 0

  constructor(context: AudioContext, input: AudioNode, side: number, private readonly focused = false) {
    this.stereo = context.createChannelMerger(2)
    this.left = this.ear(context, input, 0)
    this.right = this.ear(context, input, 1)
    this.turn(side)
  }

  private ear(context: AudioContext, input: AudioNode, channel: number): AudioParam {
    const shelf = context.createBiquadFilter()
    shelf.type = 'highshelf'
    // Resolve a single pad, fracture or axle through its low mids too.
    // Broad discharges retain their common pressure up to the old split.
    shelf.frequency.value = this.focused ? 110 : 215
    shelf.channelCountMode = 'explicit'
    shelf.channelCount = 1
    input.connect(shelf).connect(this.stereo, 0, channel)
    return shelf.gain
  }

  probe(path: SoundPath, world: World, eye: V3, at: V3, now: number): void {
    this.ex = eye.x
    this.ey = eye.y
    this.ez = eye.z
    this.sx = at.x
    this.sy = at.y
    this.sz = at.z
    this.screenHz = path.cover(world, eye, at, now) ? path.screenHz : 0
    this.bend = this.screenHz ? path.bend : 0
  }

  moved(eye: V3, at: V3): boolean {
    return (eye.x - this.ex) ** 2 + (eye.y - this.ey) ** 2 + (eye.z - this.ez) ** 2 > 5 ** 2 ||
      (at.x - this.sx) ** 2 + (at.y - this.sy) ** 2 + (at.z - this.sz) ** 2 > 5 ** 2
  }

  // A screened path loses direct midrange as well as its top octave.
  // Diffracted energy is less sharply localised. Leave the pressure below
  // the shelf and the independently traced returns out of that shadow.
  listen(path: SoundPath, filter: BiquadFilterNode, priority: number,
    presence: number, now?: number): void {
    if (path.direct || path.metres < 12) this.screenHz = 0
    const { screenHz } = this
    const screen = screenHz ? 1500 / (1500 + screenHz) : 0
    const loss = priority === 5 ? screen * 0.38 : screen
    const far = path.direct || priority === 5 ? 0 : clamp((path.metres - 95) / 210, 0, 1)
    // The rear cutoff alone is above most of a phone's useful band.
    // Shade the airborne presence, not bone conduction or a warning.
    const rear = path.direct || priority === 5 ? 0 : Math.max(0, -path.front)
    const edge = screen ? this.bend * (priority === 5 ? 0.38 : 1) : 0
    this.turn(path.bearing(loss, edge), now, 9 * loss + 3.5 * far + 4 * rear)
    const hz = cutoff(path, screenHz, priority, filter.context) * presence
    if (Math.abs(hz - this.hz) <= 0.025 * hz) return
    // Glide in octaves. A linear-Hz ramp from open air would leave the
    // bright attack in the clear for most of a sudden street obstruction.
    const cents = 1200 * Math.log2(hz / 1000)
    if (now === undefined) filter.detune.value = cents
    else filter.detune.setTargetAtTime(cents, now, hz < this.hz ? 0.032 : 0.082)
    this.hz = hz
  }

  turn(side: number, now?: number, shade = 0): void {
    if (Math.abs(this.side - side) < 0.012 && Math.abs(this.shade - shade) < 0.12) return
    this.side = side
    this.shade = shade
    // Separate adjacent contacts near the sightline, preserving centre,
    // the far-ear floor and the continuous turn through either extreme.
    const off = Math.abs(side)
    const focus = this.focused ? 0.48 * (1 - off) ** 2 : 0
    const direction = Math.sin(clamp(side * (1.22 - 0.32 * off + focus), -0.87, 0.87) * Math.PI * 0.5)
    const left = 10 * Math.log10(1 - direction) - shade,
      right = 10 * Math.log10(1 + direction) - shade
    if (now === undefined) {
      this.left.value = left
      this.right.value = right
    } else {
      this.left.setTargetAtTime(left, now, 0.025)
      this.right.setTargetAtTime(right, now, 0.025)
    }
  }
}

interface Playback {
  source: AudioBufferSourceNode
  volume: GainNode
}

type BedName = Music | 'surf' | 'storm'
interface Bed extends Playback {
  name: BedName
  level: number
  start: number
  rise: number
  end: number
}

interface Spray extends Playback {
  pan: Bearing
  air: BiquadFilterNode
  start: number
  last: number
  end: number
  screenHz: number
  probeAt: number
}

interface Scatter {
  source: AudioBufferSourceNode
  at: V3
  split: number
  start: number
  gain: number
}

interface Voice extends Playback, Emission {
  cue: SoundCue
  tally: Clip | keyof typeof impacts
  at: V3
  offset?: V3
  pan: Bearing
  coupled: boolean
  releaseAt?: number
  hearth: boolean
  range?: AudioParam
  reference: number
  ceiling: number
  filter?: BiquadFilterNode
  wet?: GainNode
  scatter?: Scatter
  resonance?: AudioBufferSourceNode
  conduction?: Playback
  throat?: AudioParam
  bore?: AudioParam
  track?: AirTrack
  wagon?: WagonView
  cargo?: Chunk
  cargoId?: number
  probeAt: number
  tested: boolean
  survey: boolean
  reflected: boolean
  start: number
  end: number
  heard: boolean
  joined: boolean
  rank: number
  level: number
}

function fade(gain: AudioParam, now: number, seconds: number): void {
  gain.cancelAndHoldAtTime(now)
  gain.linearRampToValueAtTime(0, now + seconds)
}

function fadeOut(playing: Playback, now: number, seconds: number): void {
  fade(playing.volume.gain, now, seconds)
  playing.source.stop(now + seconds)
}

function envelope(
  gain: AudioParam,
  level: number,
  start: number,
  attack: number,
  end: number,
  scatter: Scatter | undefined,
  head: number,
  settling = 0.36,
): void {
  gain.setValueAtTime(0, start)
  gain.linearRampToValueAtTime(level, start + attack)
  if (head) {
    gain.setValueAtTime(level, start + head)
    level *= settling
    gain.linearRampToValueAtTime(level, start + head + 0.097)
  }
  if (scatter) {
    gain.setValueAtTime(level, scatter.split - 0.018)
    gain.linearRampToValueAtTime(0, scatter.split)
    level *= scatter.gain
    gain.setValueAtTime(0, scatter.start)
    gain.linearRampToValueAtTime(level, scatter.start + 0.008)
  }
  if (end !== Infinity) {
    gain.setValueAtTime(level, end - 0.02)
    gain.linearRampToValueAtTime(0, end)
  }
}

function cutoff(
  path: SoundPath,
  screenHz: number,
  priority: number,
  context: BaseAudioContext,
): number {
  const air = Math.min(context.sampleRate * 0.46, path.cutoff)
  if (!screenHz) return air
  // Air and obstruction both absorb highs. Preserve the warning register
  // through a screen, without making a far or rearward pass brighter.
  const wall = priority === 5 ? Math.max(4200, screenHz) : screenHz
  return air / Math.sqrt(1 + (air / wall) ** 2)
}

// Colour the seated load once, before either the dry path or its returns.
// A wet transfer already has its own master. A film can soften grit but
// neither the nearby sea nor a later flood can turn a step into a splash.
function contact(
  world: World,
  owner: PlayerState,
  titan: Titan,
  path: SoundPath,
  cue: SoundCue,
  at: Readonly<V3>,
  weight: number,
  tone: BiquadFilterNode,
  start: number,
  speed: number,
  seating: Pick<Emission, 'attack' | 'colour'>,
  recorded?: RecordedCue,
): number {
  const hz = tone.frequency
  tone.Q.value = -3
  if (cue === 'step') {
    if (recorded) {
      hz.setValueAtTime(recorded.colour, start)
      hz.setTargetAtTime(0.32 * recorded.colour, start + 0.095 / speed, 0.075 / speed)
      return recorded.attack / speed
    }
    const { x, y, z } = at
    const deck = y > world.terrain.height(x, z) + 0.6
    const surface = deck ? 'concrete' : world.terrain.surface(x, z)
    const film = deck ? 0 : (world.hydraulics?.film(x, z) ?? 0)
    const grit =
      surface === 'concrete'
        ? 9200
        : surface === 'road'
          ? 6200
          : surface === 'rubble'
            ? 4200
            : surface === 'earth'
              ? 2300
              : 1500
    const v = owner.velocity
    const stride = Math.hypot(v.x, v.z) / TUNING[titan].sprint
    const drive = clamp(0.55 * (weight - 0.35) + 0.46 * stride, 0, 1)
    const edge = grit * (0.46 + 0.54 * drive) * (1 - 0.67 * film)
    hz.setValueAtTime(edge, start)
    hz.setTargetAtTime(0.32 * edge, start + (0.06 + 0.06 * drive) / speed, 0.075 / speed)
    seating.colour = edge
    // A broad landing continues to seat after the first edge touches.
    // Don't stack a full-pressure heel on the buckle of the falling body.
    seating.attack = 0.003 + 0.023 * (1 - drive) ** 2 + 0.011 * film + 0.009 * compression(weight)
    return seating.attack / speed
  }
  // Keep the low shove under the water. Let the brighter spray clear
  // later in deep water, instead of repeating the printed explosive edge.
  const deep = recorded?.colour ?? path.immersion(world, at)
  seating.colour = deep
  const foot = cue === 'fountain'
  hz.setValueAtTime(1450 + (foot ? 8700 : 5900) * (1 - deep) ** 2, start)
  // The take's crown breaks at 135 ms. Even above deep water, the
  // droplets have left the absorbing column by then.
  hz.setTargetAtTime(12800 - 2400 * deep, start + (0.018 + 0.051 * deep) / speed, 0.036 / speed)
  return ((foot ? 0.009 : 0.046) + (foot ? 0.028 : 0.042) * deep) / speed
}

function isImpact(cue: SoundCue): cue is keyof typeof impacts {
  return cue in impacts
}

function falloff(cue: SoundCue, street: boolean): number {
  if (street && cueMix[cue].priority === 4) return 98
  return cue === 'wheelset' ? 46 : cue === 'airbrake' ? 76 : 145
}

// Feedback keeps one claw per tick. Require the winning emission to be at
// the latched palm, not an unrelated swipe or even the initial interception.
function caught(hurl: Hurl | undefined, tick: number, at: Readonly<V3>): boolean {
  return hurl?.catchTick === tick && hurl.returning && distanceSq(at, hurl.goal) < 0.01
}

function compression(weight: number): number {
  return clamp((weight - 1.2) * 1.6, 0, 1)
}

// Use the load before camera falloff. The quiet leg-plate rub during a
// stride has no shell rupture; a submerged strike cannot ring dry stone.
// Save the transfer, not a reference to terrain that can subsequently fall.
function transfer(world: World, cue: SoundCue, at: Readonly<V3>, weight: number): number {
  if (cue === 'chitin') return clamp((weight - 0.25) * 1.2, 0, 1)
  const drive = clamp(weight * 1.2, 0, 1)
  if (cue !== 'landing' && cue !== 'smash' && cue !== 'rubble' && cue !== 'wall') return drive
  const { x, y, z } = at
  if (waterLevel(world, x, z) > y) return cue === 'landing' ? drive * 0.28 : 0
  if (cue === 'wall' || y > world.terrain.height(x, z) + 0.6) return drive
  const ground = firmness(world.terrain.surface(x, z), world.hydraulics?.film(x, z) ?? 0)
  return drive * (cue === 'landing' ? 0.5 + 0.5 * ground : ground)
}

// The takes contain both the crack and the subsequent shower. Separate
// those regions at the natural lull; never layer the attack on itself.
// A short drop already fits the take and needs no second source.
const BREAK = 0.105
const SHARDS = 0.425

function fracture(
  context: AudioContext,
  world: World,
  path: SoundPath,
  at: Readonly<V3>,
  eye: Readonly<V3>,
  buffer: AudioBuffer,
  start: number,
  speed: number,
  recorded?: RecordedCue,
): Scatter | undefined {
  if (recorded && !recorded.landing) return
  const p = recorded?.landing ?? path.landing
  const flight = recorded
    ? Math.sqrt((2 * (at.y - p.y)) / GRAVITY) +
      (Math.sqrt(distanceSq(p, eye)) - Math.sqrt(distanceSq(at, eye))) / 343
    : path.fall(world, at, eye)
  const split = (SHARDS - BREAK) / speed
  if (flight <= split + 0.035) return
  let gain = recorded?.landingGain ?? 1
  if (!recorded) {
    const ground = world.terrain.height(p.x, p.z)
    const surface = p.y > ground + 0.15 ? 'concrete' : world.terrain.surface(p.x, p.z)
    if (p.y <= waterLevel(world, p.x, p.z)) gain = 1 - 0.87 * path.immersion(world, p)
    else if (surface === 'earth' || surface === 'sand') gain = 0.48
  }
  const source = context.createBufferSource()
  source.buffer = buffer
  source.playbackRate.value = speed
  return {
    source,
    at: copy(p),
    split: start + split,
    start: start + flight,
    gain,
  }
}

// Resonances of the close foley, in source time. Keep the bass at a
// tooth/heel strike, not in the air dragged by a limb or escaping a vent.
// Each take's salient edge falls at a different point in its envelope.
type Articulation = [floor: number, hz: number, db: number, release: number]
const articulation: Partial<Record<Clip, Articulation>> = {
  claw: [145, 3300, 4, 0.19],
  bite: [65, 1360, 4.5, 0.07],
  chitin: [185, 4400, 4.5, 0.22],
  tail: [80, 940, 4, 0.21],
  smash: [48, 1840, 4, 0.085],
  cannon: [62, 2180, 4, 0.065],
  salvo: [140, 3250, 3, 0.18],
  vent: [290, 4150, 4, 0.56],
  inhale: [135, 1530, 3, 1.58],
  pant: [180, 2260, 2.5, 0.4],
  cloth: [240, 3450, 5, 0.83],
  clothb: [220, 2480, 5, 0.36],
}

// Only a live mouth ray loads a sustained jet. Free discharge has an
// exposed hiss; a water hit buries it progressively, leaving the bottom
// of the same recording. This never starts a contact or changes its pitch.
function register(world: SoundWorld, path: SoundPath): number {
  // A coupled jet ends at a moving pressure boundary. Its shortened aim
  // ray says "miss", but the mouth no longer radiates a free hiss. The
  // local change precedes the distant seam; the reel records both clocks.
  const front = world.rival?.front
  if (front?.active) return front.bracing ? -4 - 5 * front.pressure : -2 * front.pressure
  const { hit } = world.aim
  if (hit.kind === 'miss') return 3
  if (hit.kind === 'water') {
    // A draw pulls air and droplets back to the mouth. Only the outgoing
    // beam and furnace discharge are buried in the column.
    const deep = path.immersion(world, hit.point)
    return world.options.titan === 'nacre' ? -1 - 3 * deep : -6 - 12 * deep
  }
  return -2.5 * (1 - clamp(hit.distance / TUNING[world.options.titan].reach, 0, 1))
}

// Keep the printed attack and its pitch clock. The inflating sac closes
// over the long turbine sweep, leaving a broad, falling vowel. Nacre
// opens again into the pull. Under discharge the shortened column loses
// its lowest modes first; the seam itself still radiates independently.
function boreHz(cue: SoundCue, titan: Titan, load: number): number {
  if (cue !== 'charge') return 86 + 485 * load
  const open = 1 - load
  if (titan === 'caldera') return 145 + 445 * open ** 3
  if (titan === 'nacre') return 185 + 1380 * load * open
  return 260 + 545 * open * open
}

export class AudioEngine {
  private world: SoundWorld | null = null
  private frame: DrawFrame | null = null
  private playback: DrawFrame | null = null
  private reel?: SoundReel
  private readonly seating = { colour: 0, attack: 0 }
  heard?: (cue: SoundCue, at: Readonly<V3>, gain: number, rate: number, source: Emission) => void
  private output?: Output
  private readonly abort = new AbortController()
  private readonly buffers = new Map<Clip, AudioBuffer>()
  private rail?: RailBank
  private front?: FrontBank
  private readonly failed: Clip[] = []
  private loading?: Promise<void>
  private deviceError?: string
  private paused = false
  private suspended = false
  private muted = false
  private music?: Bed
  private weather?: Bed
  private outgoingScore?: Bed
  private outgoingWeather?: Bed
  private readonly path = new SoundPath()
  private press?: PressSound
  private spray?: Spray
  private wind?: WindSound
  private noise?: AudioBuffer
  private interior?: CabinSound
  private cabinNoise?: CabinNoise
  private readonly voices: Voice[] = []
  private next: Partial<Record<SoundCue, number>> = {}
  private hard: Partial<Record<SoundCue, number>> = {}
  private take: Partial<Record<SoundCue, number>> = {}
  private readonly starts: Record<string, number> = Object.fromEntries(labels.map((c) => [c, 0]))
  private repan = 0
  private played = 0
  private dropped = 0
  private stolen = 0
  private sweepUntil = 0
  private chainTick = -1
  private readonly horn = { at: { x: 0, y: 0, z: 0 }, tick: -1, time: 0, gain: 0, rate: 1 }

  // Called in the gesture itself: never wait for the downloads to resume audio.
  async unlock(): Promise<void> {
    if (this.abort.signal.aborted) return
    if (!this.output) {
      let context: AudioContext | undefined
      try {
        context = new AudioContext({ latencyHint: 'interactive' })
        this.output = new Output(context)
      } catch (error) {
        this.deviceError = String(error)
        if (context) await context.close()
        return
      }
      this.output.master.gain.value = this.muted ? 0 : 1
      if (this.world?.railway) this.rail = railBank(this.output.context)
      if (this.world?.rival) this.front = new FrontBank(context)
      this.loading = this.load(context)
    }
    await this.transport(true)
    await this.loading
  }

  private async load(context: AudioContext): Promise<void> {
    const { signal } = this.abort
    let index = 0
    // Bound concurrent decodes; a bad file mustn't silence the other tracks.
    const worker = async () => {
      while (!signal.aborted && index < clips.length) {
        const cue = clips[index++]
        try {
          const response = await fetch(`./audio/${cue}.mp3`, { signal })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const buffer = await context.decodeAudioData(await response.arrayBuffer())
          if (signal.aborted) return
          articulate(cue, buffer)
          this.buffers.set(cue, buffer)
          if (
            !this.suspended &&
            (cue === 'dawn' || cue === 'breach' || cue === 'surf' || cue === 'storm')
          )
            this.directBeds(context.currentTime)
        } catch (error) {
          if (signal.aborted) return
          this.failed.push(cue)
          console.warn(`Audio clip unavailable: ${cue}`, error)
        }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    // The title can be a static screen without a running world frame loop.
    this.update()
  }

  private listen(): void {
    const press = this.world?.dispatch
    this.press = press && !this.playback && !this.muted ? new PressSound(press) : undefined
  }

  // A street listener has no conducting body, even when standing directly
  // under the primary fighter. Keep the live street for cover and reflections.
  private get body(): V3 | null {
    return this.press ? null : this.world!.player.position
  }

  // Null bindings return to the selection screen without reopening the device.
  attach(world: World, frame: DrawFrame): void
  attach(world: null, frame: null): void
  attach(world: World | null, frame: DrawFrame | null): void {
    if (this.abort.signal.aborted) return
    this.clearVoices()
    this.world = world
    this.frame = frame
    if (world?.railway && this.output) this.rail ??= railBank(this.output.context)
    if (this.world?.rival && this.output) this.front ??= new FrontBank(this.output.context)
    this.playback = null
    this.listen()
    this.reel = this.path.archive = undefined
    this.heard = undefined
    this.paused = false
    this.played = this.dropped = this.stolen = this.repan = 0
    this.take = {}
    this.path.reset()
    if (this.output) this.output.ducks = 0
    for (const label of labels) this.starts[label] = 0
    this.update()
  }

  private clearVoices(): void {
    if (this.output) {
      const now = this.output.context.currentTime
      for (const voice of this.voices) this.stop(voice, now, 0.025)
      if (this.spray) {
        fadeOut(this.spray, now, 0.025)
        this.spray = undefined
      }
      if (this.wind) {
        fadeOut(this.wind, now, 0.025)
        this.wind = undefined
      }
      if (this.interior) {
        this.interior.leave(now)
        this.interior = undefined
      }
      this.press?.leave(now)
      if (this.played || this.press) this.output.clear(now)
    }
    this.press = undefined
    this.voices.length = 0
    this.repan = 0
    this.next = {}
    this.hard = {}
    this.sweepUntil = 0
    this.chainTick = this.horn.tick = -1
  }

  private transport(gesture = false): Promise<void> | undefined {
    const context = this.output?.context
    if (!context) return
    const pause = !this.playback && (this.paused || this.world?.run.phase === 'paused')
    // Track requested state, not the (asynchronous) state reported by the
    // device. Rapid pause/resume must enqueue both operations in order.
    if (this.suspended === pause && !(gesture && !pause && context.state !== 'running')) return
    this.suspended = pause
    return (pause ? context.suspend() : context.resume()).then(
      () => {
        this.deviceError = undefined
      },
      (error: unknown) => {
        if (!this.abort.signal.aborted) this.deviceError = String(error)
      },
    )
  }

  capture(reel: SoundReel, w: SoundWorld, rival?: PlayerState): void {
    const firing = w.player.power === 'channeling'
    const load = firing ? register(w, this.path) : 0
    const spray = firing ? this.path.spray(w) : 0
    reel.sample(w, rival, load, spray, w.rival?.front)
  }

  replay(frame: DrawFrame, reel: SoundReel): void
  replay(frame: null): void
  replay(frame: DrawFrame | null, reel?: SoundReel): void {
    this.clearVoices()
    this.playback = frame
    this.listen()
    this.reel = reel
    this.path.reset()
    this.path.archive = frame ? new ReplayStreet() : undefined
    void this.transport()
  }

  pause(paused: boolean): void {
    this.paused = paused
    void this.transport()
  }

  mute(muted: boolean): void {
    if (muted === this.muted) return
    this.muted = muted
    if (muted) this.clearVoices()
    else this.listen()
    if (this.output) {
      const { master, context } = this.output
      master.gain.setTargetAtTime(muted ? 0 : 1, context.currentTime, 0.012)
    }
  }

  private bed(
    previous: Bed | undefined,
    name: BedName,
    level: number,
    now: number,
  ): Bed | undefined {
    const gain = mix[name].gain * level
    if (previous?.name === name) {
      if (previous.level !== level) {
        previous.level = level
        previous.volume.gain.setTargetAtTime(gain, Math.max(now, previous.rise), 0.5)
      }
      return previous
    }
    const buffer = this.buffers.get(name)
    if (!buffer) return previous
    const { context, shore, score } = this.output!
    const source = context.createBufferSource()
    source.buffer = buffer
    const ambience = name === 'storm' || name === 'surf'
    const coda = name === 'respite' || name === 'undertow'
    const fade = name === 'respite' ? 0.012 : name === 'undertow' ? 0.28 : previous ? 2.4 : 0.7
    // Only one outgoing bed per bus, even on a double objective or a fast
    // restart via the title. Never stack multiple full-length crossfades.
    const outgoing = ambience ? this.outgoingWeather : this.outgoingScore
    if (outgoing && outgoing.end > now) fadeOut(outgoing, now, Math.min(0.075, outgoing.end - now))
    if (previous && previous.end > now) {
      // Resolve Breach on a 108 BPM bar without delaying the new threat.
      // The victory hit can decay uncut over dawn when entering free roam.
      let release = coda ? 1.15 : 2.8
      if (previous.name === 'breach' && !coda) {
        const bar = 240 / 108
        const downbeat = previous.start + loopStart.breach
        release = downbeat + Math.ceil((now + 1.3 - downbeat) / bar) * bar - now
      }
      if (!(previous.name === 'respite' && this.world?.run.phase === 'roam')) {
        const seconds = Math.min(release, previous.end - now)
        fadeOut(previous, now, seconds)
        previous.end = now + seconds
      }
    }
    if (ambience) this.outgoingWeather = previous
    else this.outgoingScore = previous
    const volume = context.createGain()
    volume.gain.setValueAtTime(0, now)
    volume.gain.linearRampToValueAtTime(gain, now + fade)
    source.connect(volume).connect(ambience ? shore.input : score)
    if (!coda) {
      source.loop = true
      source.loopStart = loopStart[name]
      source.loopEnd = buffer.duration
    }
    // Begin in the existing swell, not the same wave on every departure.
    // The printed loop boundaries remain sample-accurate.
    if (ambience && this.world) {
      const { seed } = this.world.options
      const { x, z } = this.world.dispatch?.operator.position ?? this.world.player.position
      const phase = hash32(seed ^ Math.imul(Math.round(x), 7919) ^ Math.round(z)) / 0x100000000
      source.start(now, phase * buffer.duration)
    } else source.start(now)
    this.starts[name]++
    return {
      name,
      level,
      source,
      volume,
      start: now,
      rise: now + fade,
      end: coda ? now + buffer.duration : Infinity,
    }
  }

  private directBeds(now: number): void {
    const run = this.world?.run
    const light = this.world?.options.light
    let song: Music = 'dawn'
    let level = 1
    if (run?.phase === 'playing') {
      song = run.threat >= 90 ? 'bastion' : run.threat >= 55 ? 'pursuit' : 'breach'
      level = run.threat < 30 ? 0.74 : run.threat < 55 ? 0.87 : 1
    } else if (run?.phase === 'victory') song = 'respite'
    else if (run?.phase === 'defeat') song = 'undertow'
    else if (run?.phase === 'roam') {
      if (this.music?.name === 'respite' && now < this.music.end - 1.3) song = 'respite'
      else level = 0.62
    }
    if (this.world?.dispatch) {
      // Cut from the menu score to location sound, including a title
      // crossfade still in progress on a fast return to the street.
      if (this.music && this.music.end > now) fadeOut(this.music, now, 0.25)
      if (this.outgoingScore && this.outgoingScore.end > now) fadeOut(this.outgoingScore, now, 0.25)
      this.music = this.outgoingScore = undefined
    } else this.music = this.bed(this.music, song, level, now)
    const wash = light === 'night' ? 0.68 : light === 'sunset' ? 0.86 : 1
    this.weather = this.bed(this.weather, light === 'storm' ? 'storm' : 'surf', wash, now)
  }

  // Count only arrivals, not distant starts cancelled while still in flight.
  private arrive(voice: Voice, now: number): void {
    if (voice.heard || now < voice.start) return
    voice.heard = true
    this.starts[voice.tally]++
    if (voice.reflected) this.path.stats.sends++
    if (voice.joined) return
    const { cue, level } = voice
    const priority = cueMix[cue].priority
    const metres = Math.sqrt(distanceSq((this.playback ?? this.frame!).camera.eye, voice.at))
    const present = !voice.filter || (metres < 160 && (!voice.pan.screenHz || voice.pan.screenHz >= 2600))
    // Moving warnings make space at their own bearing, not by pulling
    // down the entire shore and score on every tube of a ripple.
    const warning = priority === 5 && cue !== 'dive' && cue !== 'missile'
    const structural =
      cue === 'collapse' || cue === 'rebar' || cue === 'plunge' || isImpact(cue)
    const output = this.output!
    if (present && (
      voice.coupled ||
      (cue === 'claw' && voice.colour > 0) ||
      isImpact(cue) ||
      cue === 'smash' ||
      cue === 'snap' ||
      cue === 'bite' ||
      cue === 'hurt' ||
      (cue === 'chitin' && level > 0.16)
    ))
      output.strike(now)
    if (structural || cue === 'blast' || cue === 'crash' || cue === 'smash' || cue === 'crack') {
      const strength = clamp((245 - metres) / 110, 0, 1) * clamp(level / 0.52, 0, 1)
      if (strength > 0.16) output.impact(now, strength, structural || cue === 'crack')
    }
    // A walking cadence must not pump the score and city compressor.
    const accent = priority === 4 && cue !== 'step' && cue !== 'fountain'
    if (warning || (present && level > 0.48 && (accent || cue === 'blast' || structural)))
      output.accent(now, warning, priority >= 4)
  }

  private stop(voice: Voice, now: number, release: number): void {
    if (voice.conduction) fadeOut(voice.conduction, now, release)
    if (voice.resonance) voice.resonance.stop(now < voice.start ? now : now + release)
    if (voice.end === Infinity) this.output!.release(voice.wet ?? voice.volume, now + release)
    if (voice.scatter && now < voice.end) voice.scatter.source.stop(now + release)
    if (voice.start > now) voice.source.stop(now)
    else {
      this.arrive(voice, now)
      if (voice.end > now) {
        fadeOut(voice, now, release)
        if (voice.wet) fade(voice.wet.gain, now, release)
      }
    }
  }

  private remove(index: number): void {
    const voices = this.voices
    voices[index] = voices[voices.length - 1]
    voices.pop()
  }

  private reserve(
    cue: SoundCue,
    rank: number,
    now: number,
    owner: PlayerState,
    track?: AirTrack,
  ): boolean {
    const voices = this.voices
    const spec = cueMix[cue]
    let count = 0,
      same = -1,
      sameCost = Infinity,
      weakest = -1,
      cost = rank
    for (let i = voices.length - 1; i >= 0; i--) {
      const voice = voices[i]
      if (voice.end <= now) {
        this.arrive(voice, now)
        this.remove(i)
        // The last entry, if moved, has already been evaluated.
        if (weakest === voices.length) weakest = i
        if (same === voices.length) same = i
        continue
      }
      const value = voice.rank - clamp(now - voice.start, 0, 3) * 0.16
      if (voice.cue === cue && (voice.owner === owner || (cue !== 'charge' && voice.end !== Infinity))) {
        // Only a real release can end a held weapon. Long washes play their
        // full tail; don't turn repeated wet contact into a row of attacks.
        if (voice.end === Infinity || cue === 'waterline') return false
        if (cue === 'rotor' && track && voice.track?.id === track.id) {
          this.stop(voice, now, this.path.delay + 0.36)
          this.remove(i)
          return true
        }
        count++
        if (value < sameCost) {
          sameCost = value
          same = i
        }
      }
      // Keep both legs of a discharge in flight and let them decay.
      // Never restart a six-second roll just to admit its next onset.
      if (voice.cue === 'crack' || voice.cue === 'thunder') {
        if (voice.cue === cue && count >= spec.limit) return false
        continue
      }
      if (voice.end === Infinity || (voice.rank >= 5 && now < voice.start + 0.75)) continue
      if (value < cost) {
        cost = value
        weakest = i
      }
    }
    if (count < spec.limit && voices.length < VOICES - (this.spray ? 1 : 0)) return true
    const victim = count >= spec.limit ? same : weakest
    if (victim < 0 || voices[victim].rank > rank + 0.4) return false
    if (voices[victim].rank >= 5 && now < voices[victim].start + 0.75) return false
    // A busy pile can ask for the same snap on every merge window. Let
    // quieter tails finish rather than replacing them at a mechanical rate.
    if (count >= spec.limit && rank < 3 && voices[victim].end > now + 0.16) {
      const shards = voices[victim].scatter
      if (!shards || now < shards.start + 0.35) return false
    }
    this.stop(voices[victim], now, 0.055)
    this.remove(victim)
    this.stolen++
    return true
  }

  // One path per slot. Give imminent first arrivals a bounded lead over
  // rechecks, not an unlimited priority over an already ageing shadow.
  private probe(now: number): void {
    const { path, voices } = this
    if (!path.archive && !path.available(now)) return
    const { eye, yaw } = (this.playback ?? this.frame!).camera
    let next: Voice | undefined
    let deadline = Infinity
    for (let i = 0; i < voices.length; i++) {
      const voice = voices[i]
      if (voice.probeAt === Infinity || voice.end <= now) continue
      if (voice.probeAt > now) {
        if (!voice.pan.moved(eye, voice.at)) continue
        voice.probeAt = now
      }
      const due = voice.tested ? voice.probeAt :
        voice.probeAt + Math.min(0.28, Math.max(0, voice.start - now)) - 0.066 * voice.rank
      if (due >= deadline || distanceSq(voice.at, eye) < 12 ** 2) continue
      next = voice
      deadline = due
    }
    if (!next) return
    const { cue, at, filter, track } = next
    next.probeAt = now + (track || next.trail ? 0.13 : path.archive ? 0.2 : 0.36)
    const world = this.world!
    path.locate(cue, at, this.body, eye, yaw)
    next.pan.probe(path, world, eye, at, now)
    if (path.direct) return
    if (!next.tested) {
      path.stats.tested++
      next.tested = true
    }
    next.pan.listen(path, filter!, cueMix[cue].priority, track?.presence ?? 1,
      now <= next.start ? undefined : now)
  }

  // Rotate only through takes already decoded, including if one download
  // failed. The cursor advances only when this event gets a voice.
  private choose(cue: SoundCue): Clip {
    if (isImpact(cue)) return impacts[cue]
    const bank = takes[cue]
    if (!bank) return cue
    const first = this.take[cue] ?? 0
    for (let i = 0; i < bank.length; i++) {
      const clip = bank[(first + i) % bank.length]
      if (this.buffers.has(clip)) return clip
    }
    return cue
  }

  readonly sound = (cue: SoundCue, at: Readonly<V3>, gain = 1, rate = 1): void => {
    // Cast-off and a collision warning can both sound the horn. Collect
    // the order-independent pair for one presentation; a lone warning
    // never waits for a chain. Replays have already recorded this timing.
    if (cue === 'foghorn' && !this.playback && this.world) {
      if (!this.output || this.muted || this.suspended || gain <= 0) return
      const { horn } = this
      copy(at, horn.at)
      horn.tick = this.world.tick
      horn.time = 0
      horn.gain = gain
      horn.rate = rate
      return
    }
    if (cue === 'chain' && this.world && !this.playback) this.chainTick = this.world.tick
    this.emit(cue, at, gain, rate)
  }

  private readonly playCue = (event: RecordedCue, gain: number): void => {
    if (event.cue === 'fire') {
      for (const v of this.voices)
        if (v.hearth && distanceSq(v.at, event.at) < 16 ** 2 && v.end > this.output!.context.currentTime)
          return
    }
    this.emit(event.cue, event.at, gain, event.rate * this.reel!.speed, event)
  }

  private emit(
    cue: SoundCue,
    at: Readonly<V3>,
    gain: number,
    rate: number,
    recorded?: RecordedCue,
    rivalChannel = false,
  ): void {
    const { output, world, path, reel } = this
    const frame = this.playback ?? this.frame
    if (!output || !frame || !world || this.muted || this.suspended || gain <= 0) return
    const { context } = output
    const now = context.currentTime
    // Only contacts in reach during a real sweep conduct through the
    // arm. Other crashes still cross the full distance, even in a duel.
    const coupled =
      !reel && !this.press &&
      cue === 'crash' &&
      now < this.sweepUntil &&
      distanceSq(at, world.player.position) < 68 ** 2 &&
      gain > 0.35
    // A brushing plate, falling chips or a remote structural groan must
    // not consume the next loaded contact's cooldown. Judge the load
    // before camera falloff, never from an animation or a gameplay flag.
    const { eye, yaw } = frame.camera
    // The reel keeps the original hand transfer in its contact colour.
    // Never consult today's grasp for a catch seen by another listener.
    const grip = cue === 'claw' && (recorded ? recorded.colour > 0 :
      caught(world.hurl, world.tick, at) || caught(world.rival?.hurl, world.tick, at))
    const material = cue === 'rebar' || cue === 'stress' || cue === 'rubble' || cue === 'chitin'
    const force = material ? recorded?.gain ?? gain * Math.sqrt(1 + distanceSq(eye, at) / 145 ** 2) : 0
    const hard = grip || force >= (cue === 'stress' ? 0.75 : cue === 'rebar' ? 0.65 : 0.56) &&
      (reel ? distanceSq(eye, at) < 175 ** 2 : distanceSq(at, world.player.position) < 78 ** 2 ||
        (!!world.rival && distanceSq(at, world.rival.player.position) < 78 ** 2))
    const blocked = !reel && !coupled && now < ((hard ? this.hard : this.next)[cue] ?? 0)
    if (context.state !== 'running' || blocked) {
      this.dropped++
      return
    }
    let wagon: WagonView | undefined, cargo: Voice['cargo']
    const cars = reel ? undefined : world.railway?.cars
    if (cars) {
      if (cue === 'wheelset') {
        const source = wheelSource(world, at)
        if (source?.kind === 'debris') cargo = source
        else wagon = source
      } else if (cue === 'airhorn') wagon = cars[0]
      else if (cue === 'airbrake')
        for (const car of cars) if (distanceSq(at, car.position) < 3 ** 2) {
          wagon = car
          break
        }
    }
    const role = cue === 'wheelset' ? wagon?.role ?? cargo?.lading : undefined
    const clip = recorded?.clip ?? (role === 'switcher' ? 'traction' : role === 'tank' ? 'tankSurge' :
      role === 'flat' ? 'boxRattle' : this.choose(cue))
    const front = isFrontCue(clip)
    // Foot purchase belongs to this emitted packet, not the current
    // stance when a later cut reaches it or joins it halfway through.
    const braced = cue === 'shear' && (recorded ? !!recorded.colour : !!world.rival?.front.bracing)
    const tick = recorded?.tick ?? world.tick
    const buffer = clip === 'crack' || clip === 'snap' ? output[clip] :
      front ? this.front?.source(clip, tick, world.options.seed, braced) :
      isRailClip(clip) ? this.rail?.[clip] : this.buffers.get(clip)
    if (!buffer) {
      this.dropped++
      return
    }
    const resume = recorded?.offset ?? 0
    if (resume && resume + 0.09 >= buffer.duration) return
    const spec = cueMix[cue]
    path.locate(cue, at, this.body, eye, yaw, coupled)
    const priority = path.direct ? 4 : spec.priority
    const { player, rival } = world
    const foot = cue === 'step' || cue === 'fountain'
    const thrown = cue === 'chitin' && !this.playback && (player.launched || rival?.player.launched)
    const throatCue =
      cue === 'vesper' ||
      cue === 'caldera' ||
      cue === 'nacre' ||
      cue === 'hurt' ||
      cue === 'charge' ||
      cue === 'laser' ||
      cue === 'flame' ||
      cue === 'pull' ||
      cue === 'inhale' ||
      cue === 'vent' ||
      cue === 'pant'
    const other =
      rival &&
      (rivalChannel || (reel
        ? recorded?.other
        : thrown
          ? rival.player.launched
          : foot
            ? distanceSq(at, rival.player.position) < distanceSq(at, player.position)
            : throatCue && distanceSq(at, rival.player.mouth) < distanceSq(at, player.mouth)))
    const owner = other ? rival.player : player
    const titan = other ? rival.titan : world.options.titan
    // Keep a brief aperture transient ahead of settling fragments without
    // promoting it off the city bus or letting it displace combat.
    const impact = isImpact(cue)
    const loadHit = cue === 'slab' || cue === 'girder'
    const rank =
      (hard ? 4.48 : priority) +
      Math.min(gain, 1.5) * 0.4 - (resume ? 1.4 : 0) +
      (front ? (cue === 'shear' ? 0.62 : 1.34) : cue === 'crack' ? 1.46 : cue === 'thunder' ? 0.8 :
        impact || cue === 'snap' ? 0.56 : coupled ? 0.35 : foot ? -0.36 : cue === 'cloth' ? 0.36 : 0)
    let track: AirTrack | undefined
    if (
      !reel &&
      (cue === 'jet' || cue === 'rotor' || cue === 'dive' || cue === 'missile' || cue === 'salvo')
    ) {
      const air = new AirTrack(cue, world, at, path.metres)
      if (air.id) track = air
    }
    if (!this.reserve(cue, rank, now, owner, track)) {
      this.dropped++
      return
    }

    const bank = takes[cue]
    if (bank && !reel) this.take[cue] = (bank.indexOf(clip) + 1) % bank.length
    const noise = reel ? 0 : hash32(world.options.seed ^ world.tick ^ Math.imul(this.played, 7919)) / 0x80000000 - 1
    // Irregular settling under a continuous collapse; never jitter timing
    // or pitch of a pre-aligned sweep. Pressure lowers the landing note.
    this.next[cue] = now + spec.interval * (priority < 3 ? 1 + 0.18 * noise : 1)
    if (hard) this.hard[cue] = now + Math.min(0.52, spec.interval)
    if (cue === 'claw' || cue === 'tail' || cue === 'bite') this.sweepUntil = now + 0.42
    if (foot && !reel) {
      const body = titan === 'caldera' ? 0.95 : titan === 'nacre' ? 1.03 : 1
      rate *= body * (1 - clamp(gain - 0.75, -0.5, 0.6) * 0.06)
    }
    const sourceRate =
      cue === 'charge' && !reel
        ? 1.2 / TUNING[titan].charge
        : clamp(rate * (1 + noise * spec.scatter), 0.55, 1.8)
    const velocity = recorded ? recorded.seamVelocity : cue === 'shear' ? rival?.front.velocity : undefined
    const speed = velocity ? sourceRate * seamShift(velocity, at, eye) : sourceRate
    // Give the contact the first wavefront. The throat responds after
    // the compression, rather than printing another attack on the buckle.
    // Replay arrival has already been resolved against the source clock.
    const start = now + (reel ? 0 : path.delay) + (cue === 'hurt' ? 0.095 / speed : 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = speed
    const sustain = cue === 'laser' || cue === 'flame'
    if (sustain) {
      source.loop = true
      source.loopEnd = buffer.duration
    }
    const offset = cue === 'glass' ? BREAK : resume
    const scatter =
      cue === 'glass' ? fracture(context, world, path, at, eye, buffer, start, speed, recorded) : undefined
    // Only the crushed corner or short steel strain belongs to this hit.
    // The solver already emits any later falling chips and tearing rebar.
    const duration = loadHit ? (cue === 'slab' ? 0.285 : 0.42) : buffer.duration - offset
    const end = sustain
      ? Infinity
      : scatter
        ? scatter.start + (buffer.duration - SHARDS) / speed
        : start + duration / speed
    // A sheet underfoot reaches us immediately but still closes down as
    // pressure drops. Direct conduction must not bypass that envelope.
    const filter = path.direct && cue !== 'waterline' ? undefined : context.createBiquadFilter()
    let attack = resume ? 0.025 : cue === 'rotor' ? 0.23 : cue === 'waterline' ? 0.085 : sustain ? 0.007 : 0.001
    const profile = cue === 'claw' && !grip ? undefined : contacts[cue]
    const weight = recorded?.gain ??
      (profile || cue === 'step' ? gain * Math.sqrt(1 + (path.metres / 145) ** 2) : 0)
    const pressure = profile ? recorded?.colour ?? transfer(world, cue, at, weight) : 0
    let throat: AudioParam | undefined
    let bore: AudioParam | undefined
    let signal: AudioNode = source
    if (cue === 'step' || cue === 'fountain' || cue === 'splash') {
      const tone = context.createBiquadFilter()
      attack = contact(world, owner, titan, path, cue, at, weight, tone, start, speed, this.seating, recorded)
      signal = source.connect(tone)
    } else if (!other && (sustain || cue === 'pull')) {
      const load = context.createBiquadFilter()
      load.type = 'highshelf'
      load.frequency.value = 680
      throat = load.gain
      throat.value = reel ? reel.player.load : register(world, path)
      signal = source.connect(load)
      // The last stroke can ring under the next one, but it no longer
      // follows a fresh aim point.
      if (cue === 'pull')
        for (const prior of this.voices) if (prior.cue === cue) prior.throat = undefined
    }
    if (sustain || cue === 'charge') {
      const aperture = context.createBiquadFilter()
      aperture.type = sustain ? 'highpass' : 'bandpass'
      aperture.Q.value = sustain ? -3 : 0.8
      const load = reel ? (other ? reel.rival : reel.player).constriction :
        constriction(owner, rival?.front, !!other)
      bore = aperture.frequency
      bore.value = boreHz(cue, titan, load) * (reel?.speed ?? 1)
      signal = signal.connect(aperture)
    }
    if (cue === 'glass' || cue === 'rubble' || cue === 'asphalt' || cue === 'collapse' ||
      cue === 'rebar' || cue === 'crack') {
      const edge = context.createBiquadFilter()
      edge.type = 'highshelf'
      const slab = cue === 'collapse'
      const steel = cue === 'rebar'
      const stroke = cue === 'crack'
      edge.frequency.value = cue === 'glass' || steel ? 2900 : slab ? 2450 : 1550
      // The direct and reflected edges still lose treble independently
      // along their paths. A steel tear peaks well after its first strain.
      if (steel) {
        edge.gain.setValueAtTime(resume > 1.08 ? 1.5 : 2 + 6 * Math.min(1, resume / 0.48), start)
        if (resume < 0.48) edge.gain.linearRampToValueAtTime(8, start + (0.48 - resume) / speed)
        if (resume <= 1.08) edge.gain.setTargetAtTime(1.5, start + (1.08 - resume) / speed, 0.16 / speed)
      } else {
        edge.gain.value = stroke ? 7 : slab ? 8 : cue === 'glass' ? 5 : 4
        edge.gain.setTargetAtTime(stroke ? 0 : 1.5, start + (slab ? 0.32 : stroke ? 0.04 : 0.11) / speed, 0.055 / speed)
      }
      if (cue === 'rubble') {
        const chip = start + (clip === 'rubbleb' ? 1.015 : 1.085) / speed
        edge.gain.setTargetAtTime(4.5, chip - 0.035 / speed, 0.012 / speed)
        edge.gain.setTargetAtTime(0, chip + 0.035 / speed, 0.055 / speed)
      }
      signal.connect(edge)
      scatter?.source.connect(edge)
      signal = edge
    }
    // Distinguish airborne detail from the low transient that launched it.
    // A transferred load still has its first compression; do not let every
    // receding pad, bore and blast keep radiating that pressure together.
    const pad = cue === 'step'
    const hardness = pad ? clamp(((recorded?.colour ?? this.seating.colour) - 1400) / 4800, 0, 1) : 0
    if (sustain || cue === 'pull' || cue === 'blast' || pad || cue === 'charge' ||
      cue === 'traffic' || cue === 'fire') {
      const body = context.createBiquadFilter()
      if (sustain) {
        // The pressure at ignition settles; retain the wide spray, hiss
        // and the changing high register of a cutting or submerged jet.
        body.type = 'peaking'
        body.frequency.value = (cue === 'laser' ? 185 : 220) * speed
        body.Q.value = 0.83
        body.gain.setTargetAtTime(-3.8, start + 0.16 / speed, 0.12 / speed)
      } else {
        body.type = 'lowshelf'
        if (cue === 'traffic' || cue === 'fire') {
          body.frequency.value = 330
          body.gain.value = cue === 'fire' ? -8 : -4
        } else if (pad) {
          body.frequency.value = 145 * speed
          body.gain.value = (reel ? -2.5 : -0.5) + 1.6 * hardness
          body.gain.setTargetAtTime(-8, start + 0.085 / speed, (0.07 - 0.03 * hardness) / speed)
        } else {
          // The initial blast carries its full compression. Let its sub
          // decay faster than the airborne roll when several charges go.
          body.frequency.value = cue === 'blast' ? 155 : 200
          body.gain.value = cue === 'blast' ? 0 : -3
          body.gain.setTargetAtTime(
            cue === 'blast' ? -7 : cue === 'pull' ? -8.5 : -5.5,
            start + (cue === 'pull' ? 0.24 : 0.13) / speed,
            0.12 / speed,
          )
        }
      }
      signal = signal.connect(body)
    }
    const close = path.direct ? 1 : clamp((205 - path.metres) / 155, 0, 1)
    const detail = articulation[clip]
    if (detail) {
      const [floor, hz, db, release] = detail
      const relief = context.createBiquadFilter()
      relief.type = 'highpass'
      relief.Q.value = -3
      relief.frequency.value = floor * speed
      signal = signal.connect(relief)
      if (close) {
        const edge = context.createBiquadFilter()
        edge.type = 'peaking'
        edge.Q.value = 0.86
        edge.frequency.value = hz * speed
        edge.gain.value = db * close
        edge.gain.setTargetAtTime(0, start + release / speed, 0.088 / speed)
        signal = signal.connect(edge)
      }
    }
    if (close && (foot || cue === 'splash' || cue === 'pull' || cue === 'fire' ||
      cue === 'traffic' || cue === 'blast' || cue === 'wall' || cue === 'landing' ||
      cue === 'crash' || cue === 'flame')) {
      const grain = context.createBiquadFilter()
      grain.type = 'highshelf'
      grain.frequency.value = cue === 'fire' ? 2600 : foot ? 720 : 1150
      const grit = 3.5 + 4 * hardness - (pad ? 3.5 * compression(weight) : 0)
      grain.gain.value = close * (cue === 'fire' ? 9 : cue === 'flame' ? 5 : grit)
      if (pad) grain.gain.setTargetAtTime(2 * close, start + 0.095 / speed, 0.06 / speed)
      else if (impact || cue === 'blast' || cue === 'crash')
        grain.gain.setTargetAtTime(0, start + 0.13 / speed, 0.07 / speed)
      signal = signal.connect(grain)
    }
    // Feed one pickup into this voice *before* both propagation paths.
    // The take's presence EQ does not boost the pickup again. The same
    // shutter, listener, returns and voice-steal envelope act on both.
    let resonance: AudioBufferSourceNode | undefined
    let joint: GainNode | undefined
    if (profile && pressure > 0 && !resume) {
      resonance = context.createBufferSource()
      const patches = output.contacts.get(profile)!
      const fracture = patches.length > 1
      resonance.buffer = patches[fracture ? hash32(world.options.seed ^ tick) % patches.length : 0]
      // Smaller fracture patches ring higher. The voice already scales
      // with impact work; couple the radiated power, not its square.
      resonance.playbackRate.value = speed * (fracture ? 1.16 - 0.2 * pressure : 0.88 + 0.12 * pressure)
      const force = context.createGain()
      force.gain.value = fracture ? Math.sqrt(pressure) : pressure
      joint = context.createGain()
      signal.connect(joint)
      resonance.connect(force).connect(joint)
      signal = joint
    }
    let range: AudioParam | undefined
    if (reel || throatCue || wagon || cargo || (filter && !track && end - start > 0.65)) {
      // The pickup summing point already drives both propagation paths.
      // Follow the moving listener there instead of cascading two gains.
      const motion = joint ?? context.createGain()
      if (!joint) signal = signal.connect(motion)
      range = motion.gain
    }
    const volume = context.createGain()
    // Feedback and the reel both start from the same 145 m falloff.
    // A racing axle is a local sound; the cab horn carries across the yard.
    const radius = falloff(cue, !!this.press)
    const attenuation = radius === 145 ? 1 :
      Math.sqrt((1 + (path.metres / 145) ** 2) / (1 + (path.metres / radius) ** 2))
    const level = spec.gain * Math.min(1.5, gain * attenuation)
    const amplitude = level * Math.SQRT1_2
    // Separate the body impulse from the subsequent airborne debris.
    // The rake's printed attack is later than the bite of the wall.
    const head =
      (cue === 'wall' ? 0.13 : cue === 'claw' ? 0.17 : loadHit ? 0.11 : impact || coupled ? 0.075 : 0) / speed
    // The sharp direct portion of a distant source falls behind the
    // reverberant field. Keep its actual wall paths ringing at full length.
    const tear = cue === 'rebar'
    const call = cue === 'caldera' || cue === 'vesper' || cue === 'nacre'
    const sustainAt = tear ? 0.82 : call ? 0.54 : cue === 'collapse' || cue === 'stress' ? 0.32 : 0
    const decay = sustainAt ? (1 - close) * 0.48 : 0
    const held = (sustainAt - resume) / speed
    if (decay && held > attack && start + held + 0.12 < end)
      envelope(volume.gain, amplitude, start, attack, end, scatter, held, 1 - decay)
    else envelope(volume.gain, amplitude * (1 - decay), start, attack, track ? Infinity : end, scatter, head)
    // A visible wall can return energy around a screened dry path. Tap
    // the coloured emission before that obstruction, with the same fade.
    // A lightning strike can coincide with a blast on another street.
    // Use its flight time to wait for the next survey slot in that case.
    const survey = (cue === 'crack' || cue === 'airhorn') && now < path.nextFarSurvey
    const bounce = spec.reflect && !survey && path.reflect(world, eye, at, yaw, now)
    let wet: GainNode | undefined
    if ((bounce || survey) && filter && !track) {
      wet = context.createGain()
      signal.connect(wet)
      envelope(wet.gain, amplitude, start, attack, end, scatter, head)
    }
    const focused = !!profile || foot || isRailClip(clip) || cue === 'shear' || cue === 'snap' || cue === 'claw' ||
      cue === 'bite' || cue === 'glass' || cue === 'crash'
    const pan = new Bearing(context, signal, path.pan, focused)
    // Playback fires at arrival time: even the first sample needs the
    // historical wall, not a glide from a fictitious open-air attack.
    const tested = !!path.archive && cue !== 'thunder' && path.metres >= 12
    if (tested) {
      path.stats.tested++
      pan.probe(path, world, eye, at, now)
    }
    if (filter) {
      filter.frequency.value = 1000
      filter.Q.value = -3
      pan.listen(path, filter, priority, 1)
      pan.stereo.connect(filter).connect(volume)
    } else pan.stereo.connect(volume)
    // The inbound leg alone keys the cut. A receding engine is a masker,
    // not a second warning, even while the original recording is playing.
    if (cue === 'jet' || cue === 'dive' || cue === 'rotor' || cue === 'missile')
      output.engine(volume, cue, start, track)
    else volume.connect(priority >= 3 ? output.exterior : output.city)
    if (foot) output.tail(volume, start, true, cue, speed)
    if (cue === 'thunder') volume.connect(output.roll)
    else if (detail || cue === 'lock' || cue === 'blowback' ||
      cue === 'snap' || cue === 'crack' || cue === 'airhorn' || clip === 'wheelset' ||
      cue === 'airbrake' || cue === 'fountain' || cue === 'splash' ||
      cue === 'waterline' || cue === 'flame' || cue === 'vesper' || cue === 'caldera' ||
      cue === 'nacre' || cue === 'hurt' || cue === 'landing')
      volume.connect(output.scatter)
    if (cue === 'carrier' || cue === 'breaker') volume.connect(output.warning)
    else if (
      cue === 'shear' ||
      cue === 'cloth' ||
      cue === 'airbrake' ||
      cue === 'scrape' ||
      cue === 'chain' ||
      cue === 'inhale' ||
      cue === 'pant' ||
      cue === 'vent' ||
      cue === 'fountain' ||
      cue === 'waterline' ||
      cue === 'backrush'
    )
      output.detail(volume, priority >= 3)
    else if (
      sustain ||
      detail ||
      cue === 'lock' ||
      cue === 'blowback' ||
      cue === 'hurt' ||
      cue === 'wheelset' ||
      cue === 'airhorn' ||
      cue === 'charge' ||
      cue === 'traffic' ||
      cue === 'fire' ||
      cue === 'caldera' ||
      cue === 'nacre' ||
      cue === 'vesper' ||
      cue === 'crack' ||
      cue === 'snap' ||
      cue === 'thunder' ||
      cue === 'pull' ||
      cue === 'splash' ||
      cue === 'collapse' ||
      cue === 'rebar' ||
      cue === 'plunge' ||
      cue === 'blast' ||
      cue === 'stress' ||
      cue === 'rubble' ||
      cue === 'crash' ||
      impact ||
      cue === 'glass'
    )
      output.tail(volume, start, priority >= 3, cue, speed, resume)
    const voice: Voice = {
      cue,
      clip,
      colour: foot || cue === 'splash' ? this.seating.colour : braced ? 1 : pressure,
      attack: cue === 'step' ? this.seating.attack : 0,
      hearth: !!reel && cue === 'fire' && !recorded,
      range,
      reference: radius ** 2 + path.metres * path.metres,
      // Moving closer can recover emission falloff, never exceed the
      // same source cap as a fresh arrival or jump more than 6 dB.
      ceiling: Math.min(2, 1.5 / Math.min(1.5, gain * attenuation)),
      trail: recorded?.trail,
      wagon,
      cargo,
      cargoId: cargo?.id,
      tally: impact || cue === 'wheelset' ? cue : clip,
      at: copy(at),
      offset: thrown ? sub(at, owner.position) : undefined,
      source,
      volume,
      pan,
      owner,
      coupled,
      filter,
      wet,
      scatter,
      resonance,
      throat,
      bore,
      probeAt: tested ? now + 0.2 : cue === 'crack' ? -Infinity : filter && cue !== 'thunder' ? now : Infinity,
      tested,
      survey,
      reflected: false,
      track,
      start,
      end,
      rank,
      level,
      heard: false,
      joined: !!resume,
    }
    if (track) {
      // Doppler automation changes the end time. Let the renderer report it.
      voice.end = start + (end - start) * 1.1
      source.onended = () => {
        voice.end = 0
      }
    }
    // Feedback flushes after the circuit resolves its actual receiver.
    // Only a caught stroke conducts. A detached replay listener hears
    // the two recorded airborne paths, never today's player or circuit.
    if (cue === 'crack' && !reel && !this.press && world.circuit?.recipient === PLAYER_ID) {
      const strength = gain * Math.sqrt(1 + (path.metres / 145) ** 2)
      voice.conduction = output.conduct(now, strength, speed)
    }
    if (bounce) voice.reflected = output.reflect(wet ?? volume, path, voice.end)
    if (scatter) {
      source.start(start, offset, SHARDS - offset)
      scatter.source.start(scatter.start, SHARDS)
    } else if (loadHit) source.start(start, offset, duration)
    else source.start(start, offset)
    resonance?.start(start)
    this.voices.push(voice)
    if (wagon || cargo) {
      voice.trail = new Flight()
      voice.trail.record(world.tick, at)
    }
    if (!reel && this.heard) {
      if (track) {
        voice.trail = track.trail = new Flight()
        voice.trail.record(world.tick, at)
      }
      // Lend only the source motion. The replay will have another ear.
      if (velocity) voice.seamVelocity = velocity
      this.heard(cue, at, gain, sourceRate, voice)
      if (velocity) voice.seamVelocity = undefined
    }
    if (!reel) this.probe(now)
    this.arrive(voice, now)
    this.played++
  }

  // One moving sheet, either intake spray or steam at a hot water hit.
  // Keep the valve at the contact, not on the mouth, through the final
  // travelling release. Replay resolves its own historical contact first.
  private aerate(world: World, eye: V3, yaw: number, now: number, drawing: boolean): void {
    const { path } = this
    let sheet = this.spray
    if (sheet && now >= sheet.end) sheet = this.spray = undefined
    if (sheet && (sheet.last < 0 || sheet.last >= sheet.end)) return
    const lift = this.reel ? this.reel.lift : drawing ? path.spray(world) : 0
    if (lift < 0.05) {
      if (sheet) {
        // A brief sweep can leave the water before the first spray has
        // arrived. Preserve the last sampled interval before fading.
        const release = Math.max(now, sheet.last + 1 / 30)
        sheet.end = Math.min(sheet.end, release + 0.23)
        if (release < sheet.end) fadeOut(sheet, release, sheet.end - release)
        sheet.last = -1
      }
      return
    }
    const at = this.reel?.intake ?? world.aim.hit.point
    path.locate('splash', at, this.body, eye, yaw)
    const arrival = this.reel ? now : now + path.metres / 343
    const output = this.output!
    if (!sheet) {
      const buffer = this.buffers.get('waterline')
      if (!buffer || this.voices.length >= VOICES) return
      const { context } = output
      const source = context.createBufferSource()
      source.buffer = buffer
      const hot = world.options.titan !== 'nacre'
      const speed = hot ? 1.46 : 1.18
      source.playbackRate.value = speed * (this.reel?.speed ?? 1)
      const cell = Math.imul(Math.round(at.x), 7919) ^ Math.round(at.z)
      const offset = hash32(world.options.seed ^ cell) / 0x100000000
      const mist = context.createBiquadFilter()
      mist.type = 'highpass'
      mist.frequency.value = hot ? 2450 : 1050
      mist.Q.value = -3
      const air = context.createBiquadFilter()
      air.Q.value = -3
      source.connect(mist).connect(air)
      const pan = new Bearing(context, air, path.pan)
      const volume = context.createGain()
      volume.gain.value = 0
      pan.stereo.connect(volume).connect(output.city)
      volume.connect(output.scatter)
      output.detail(volume, false)
      const end = arrival + (buffer.duration - offset) / source.playbackRate.value
      source.start(arrival, offset)
      sheet = this.spray = {
        source,
        volume,
        pan,
        air,
        start: arrival,
        last: arrival,
        end,
        screenHz: 0,
        probeAt: now,
      }
    }
    if (now >= sheet.probeAt && path.available(now)) {
      sheet.screenHz = path.cover(world, eye, at, now) ? path.screenHz : 0
      sheet.probeAt = now + 0.31
    }
    const when = Math.max(sheet.last, arrival)
    sheet.last = when
    sheet.pan.turn(path.pan, when)
    const air = cutoff(path, sheet.screenHz, 2, output.context)
    sheet.air.frequency.setTargetAtTime(air, when, 0.04)
    const level = (1.03 * lift) / Math.sqrt(1 + (path.metres / 145) ** 2)
    sheet.volume.gain.setTargetAtTime(level, when, 0.06)
  }

  private recover(titan: Titan, mouth: V3, eye: V3, other: boolean): void {
    if (titan === 'nacre') return
    const cue = titan === 'vesper' ? 'laser' : 'flame'
    if (!this.buffers.has(cue) || this.output!.context.state !== 'running') return
    const gain = (cue === 'flame' ? 1.2 : 1) / Math.sqrt(1 + distanceSq(eye, mouth) / 145 ** 2)
    const reel = this.reel
    this.emit(cue, mouth, reel ? 0.85 * gain : gain, reel?.speed ?? 1, undefined, other)
  }

  update(): void {
    if (!this.output) return
    void this.transport()
    if (this.suspended) return
    const { context } = this.output
    const now = context.currentTime
    const { world, voices, path, playback, reel } = this
    const frame = playback ?? this.frame
    if (playback && !this.muted) path.archive!.update(playback, now)
    const cab = playback?.camera.cab
    if (playback && cab && !this.muted) {
      if (!this.interior) {
        this.cabinNoise ??= new CabinNoise(context)
        this.interior = new CabinSound(this.output, this.cabinNoise, cab, now)
      }
      this.interior.update(playback, reel!, path.archive!, now)
    } else if (this.interior) {
      this.interior.leave(now)
      this.interior = undefined
    }
    const spout = playback ? playback.spout : world?.spout
    if (spout && spout.speed > 0 && world && !this.muted) {
      const { eye, yaw } = frame!.camera
      this.wind ??= new WindSound(this.output, (this.noise ??= windNoise(context)), frame!.time)
      this.wind.update(spout, eye, yaw, world, path, now, !!playback || !!this.press)
    } else if (this.wind) {
      fadeOut(this.wind, now, 0.23)
      this.wind = undefined
    }
    if (!playback) this.directBeds(now)
    if (!this.muted)
      this.output.shore.update(world, frame?.camera.yaw ?? 0, now, playback ?? undefined, path.archive)
    if (!frame || !world || this.muted) return
    this.press?.update(this.output, world, frame.camera, now)
    const { horn } = this
    if (horn.tick >= 0) {
      if (!horn.time && horn.tick === this.chainTick) {
        // Crew response after the line pays out. Use the actual berth,
        // hull, sea state and distance, not a global soundscape clock.
        const berth = Math.imul(Math.round(horn.at.x), 733) ^ Math.imul(Math.round(horn.at.z), 151)
        const wait = hash32(world.options.seed ^ berth ^ horn.tick) / 0x100000000
        horn.time =
          now +
          (world.options.light === 'storm' ? 0.32 : 0.65) +
          wait / horn.rate +
          0.55 * clamp(1 - horn.gain, 0, 1)
      }
      if (now >= horn.time) {
        horn.tick = -1
        this.emit('foghorn', horn.at, horn.gain, horn.rate)
      }
    }
    const { player, run, rival } = world
    const { eye, yaw } = frame.camera
    reel?.listen(eye, !!rival, this.playCue)
    const power = reel
      ? reel.player.power
      : run.phase === 'playing' || run.phase === 'roam' ? player.power : 'idle'
    const repan = now >= this.repan
    if (repan) this.repan = now + 1 / 30
    let channel = false, opponent = false, fire = false
    if (repan && (this.spray || power === 'channeling' || reel?.lift))
      this.aerate(world, eye, yaw, now, power === 'channeling')
    for (let i = voices.length - 1; i >= 0; i--) {
      const voice = voices[i]
      const sustain = voice.end === Infinity
      const breath = voice.cue === 'inhale' || voice.cue === 'vent' || voice.cue === 'pant'
      const actor = reel && (voice.owner === player ? reel.player : reel.rival)
      const active = actor ? actor.power :
        voice.owner === player ? power : run.phase === 'playing' ? voice.owner.power : 'idle'
      const released =
        (sustain && active !== 'channeling') ||
        (voice.hearth && (!reel!.fireGain || distanceSq(voice.at, reel!.fire) > 16 ** 2)) ||
        (voice.cue === 'charge' && active !== 'charging') ||
        (breath && (actor ? actor.held :
          voice.owner.breathHeld || run.phase === 'victory' || run.phase === 'defeat'))
      // The last pressure front has to cross the street too. Do not
      // swallow an entire short jet when it ends before first arrival.
      if (released && this.press && voice.releaseAt === undefined)
        voice.releaseAt = now + Math.sqrt(distanceSq(eye, voice.at)) / 343
      const cancel = voice.releaseAt === undefined ? released : now >= voice.releaseAt
      this.arrive(voice, now)
      if (now >= voice.end || cancel) {
        if (cancel) {
          this.stop(voice, now, 0.065)
          this.next[voice.cue] = 0
        }
        this.remove(i)
        continue
      }
      if (sustain) {
        if (voice.owner === player) channel = true
        else opponent = true
      }
      if (voice.cue === 'fire') {
        fire = true
        if (voice.hearth) copy(reel!.fire, voice.at)
      }
      if (voice.survey && now >= path.nextFarSurvey) {
        voice.survey = false
        path.locate(voice.cue, voice.at, this.body, eye, yaw)
        if (path.reflect(world, eye, voice.at, yaw, now)) {
          voice.reflected = this.output.reflect(voice.wet!, path, voice.end)
          if (voice.reflected && voice.heard) path.stats.sends++
        }
      }
      if (voice.throat && power !== 'channeling') voice.throat = undefined
      if (!repan) continue
      const { cue, track, filter, pan, throat, bore } = voice
      if (voice.scatter && now >= voice.scatter.start - 0.04 && voice.at.y !== voice.scatter.at.y) {
        copy(voice.scatter.at, voice.at)
        voice.probeAt = now
      }
      if (throat) {
        const db = actor ? actor.load : register(world, path)
        if (Math.abs(throat.value - db) > 0.2) throat.setTargetAtTime(db, now, 0.04)
      }
      if (bore && now >= voice.start) {
        const other = voice.owner !== player
        const titan = other ? rival!.titan : world.options.titan
        const load = actor ? actor.constriction : constriction(voice.owner, rival?.front, other)
        const rate = reel?.speed ?? 1
        const hz = boreHz(cue, titan, load) * rate
        if (Math.abs(bore.value - hz) > 1) bore.setTargetAtTime(hz, now, 0.036 / rate)
        if (reel && sustain && Math.abs(voice.source.playbackRate.value - rate) > 0.005)
          voice.source.playbackRate.setTargetAtTime(rate, now, 0.036 / rate)
      }
      // The draw stays attached to the muzzle; a vent leaves a cloud at
      // its release point. Both still stop on a real throat hold.
      const at = voice.at
      if (
        sustain ||
        throat ||
        cue === 'charge' ||
        cue === 'inhale' ||
        cue === 'pant' ||
        cue === 'vesper' ||
        cue === 'caldera' ||
        cue === 'nacre' ||
        cue === 'hurt'
      )
        copy(actor ? actor.mouth : voice.owner.mouth, at)
      else if (voice.offset) add(voice.owner.position, voice.offset, at)
      if (voice.wagon) {
        const { wagon, trail } = voice
        if (!wagon.alive) trail!.end = Math.min(trail!.end, world.tick)
        else trail!.record(world.tick, fitting(wagon, cue, at))
      } else if (voice.cargo) {
        const { cargo, trail } = voice
        if (cargo.id !== voice.cargoId || !cargo.mass || cargo.carriedUntil <= world.tick)
          trail!.end = Math.min(trail!.end, world.tick)
        else trail!.record(world.tick, cargo.position)
      }
      if ((track && !track.follow(world, at)) ||
        ((reel || voice.wagon || voice.cargo) && voice.trail && !voice.trail.follow(
          (reel?.cursor ?? world.tick) - Math.sqrt(distanceSq(eye, at)) / (343 * STEP), at))) {
        this.stop(voice, now, cue === 'rotor' ? 0.28 : 0.085)
        this.remove(i)
        continue
      }
      if (now < voice.start - 0.05) continue
      path.locate(cue, at, this.body, eye, yaw, voice.coupled)
      if (!filter) pan.turn(path.pan, now)
      if (voice.range) {
        const change = Math.min(voice.ceiling, Math.sqrt(voice.reference / (falloff(cue, !!this.press) ** 2 + path.metres ** 2)))
        if (Math.abs(voice.range.value - change) > 0.015)
          voice.range.setTargetAtTime(change, now, 0.045)
      }
      if (track && now >= voice.start + (cue === 'rotor' ? 0.23 : 0.002))
        track.tune(voice.source, voice.volume.gain, voice.level, at, eye, path.metres, now)
      if (filter)
        pan.listen(path, filter, cueMix[cue].priority, track?.presence ?? 1,
          now < voice.start ? undefined : now)
    }
    if (voices.length) this.probe(now)
    // Recover a held emitter after a cut, mute or late decode. In replay
    // each mouth has its own retarded clock, including an off-screen rival.
    if (!channel && power === 'channeling')
      this.recover(world.options.titan, reel?.player.mouth ?? player.mouth, eye, false)
    if (rival && !opponent && (reel ? reel.rival.power === 'channeling' :
      this.press && run.phase === 'playing' && rival.player.power === 'channeling'))
      this.recover(rival.titan, reel?.rival.mouth ?? rival.player.mouth, eye, true)
    if (reel && !fire && reel.fireGain > 0.12 && now >= (this.next.fire ?? 0) && this.buffers.has('fire'))
      this.emit('fire', reel.fire, reel.fireGain, 0.9 + 0.1 * reel.speed)
  }

  snapshot(): Record<string, unknown> {
    const context = this.output?.context
    const now = context?.currentTime ?? 0
    let pending = this.spray && now < this.spray.start ? 1 : 0
    const starts = { ...this.starts }
    for (const voice of this.voices) {
      if (voice.start > now) pending++
      else if (!voice.heard) starts[voice.tally]++
    }
    const cueStarts = { ...starts }
    for (const cue of hits) {
      starts[impacts[cue]] += starts[cue]
      delete starts[cue]
    }
    for (const [cue, bank] of banks) {
      for (let i = 1; i < bank.length; i++) {
        cueStarts[cue] += cueStarts[bank[i]]
        delete cueStarts[bank[i]]
      }
    }
    return {
      state:
        context?.state ??
        (this.abort.signal.aborted ? 'closed' : this.deviceError ? 'unavailable' : 'locked'),
      error: this.deviceError,
      loaded: this.buffers.size,
      failed: this.failed.slice(),
      paused: this.paused || this.suspended,
      muted: this.muted,
      music: this.music?.name,
      ambience: this.weather?.name,
      wind: !!this.wind,
      cabin: !!this.interior,
      press: this.press && { shots: this.press.shots, steps: this.press.steps },
      voices: this.voices.length + (this.spray ? 1 : 0),
      pending,
      played: this.played,
      starts,
      cueStarts,
      dropped: this.dropped,
      stolen: this.stolen,
      compressionDb: this.output?.city.reduction,
      paths: {
        ...this.path.stats,
        leftMs: this.path.left.seconds * 1000,
        rightMs: this.path.right.seconds * 1000,
        leftGain: this.path.left.gain,
        rightGain: this.path.right.gain,
        tailGain: this.path.left.gain + this.path.right.gain,
        ducks: this.output?.ducks ?? 0,
        airGain: this.output?.aircraft.gain.value ?? 0,
      },
    }
  }

  destroy(): void {
    this.abort.abort()
    const context = this.output?.context
    if (context && context.state !== 'closed') void context.close()
    this.world = this.frame = this.playback = null
    this.reel = this.path.archive = undefined
    this.output = this.music = this.weather = this.spray = undefined
    this.outgoingScore = this.outgoingWeather = undefined
    this.wind = this.noise = undefined
    this.interior = this.cabinNoise = undefined
    this.press = undefined
    this.voices.length = 0
    this.buffers.clear()
    this.rail = undefined
    this.front = undefined
  }
}
