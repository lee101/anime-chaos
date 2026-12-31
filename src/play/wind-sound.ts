import { clamp, dot, hash32, v3, type V3 } from '../core/math'
import { sampleSpout, type Spout } from '../core/squall'
import type { World } from '../core/world'
import type { Output, SoundPath } from './acoustics'
import { mix } from './mix'

// One source, four independent excitations: pressure, turbulent shear,
// atomised water and intermittent grit. Filter state runs across the wrap;
// let the last grains die out before it. No pitched oscillator or pulse train.
export function windNoise(context: BaseAudioContext): AudioBuffer {
  const noise = context.createBuffer(4, 96000, 24000)
  const pressure = noise.getChannelData(0)
  const shear = noise.getChannelData(1)
  const spray = noise.getChannelData(2)
  const grit = noise.getChannelData(3)
  let shower = 0
  for (let i = 0; i < noise.length; i++) {
    const seed = 4 * i
    pressure[i] = hash32(seed) / 0x80000000 - 1
    shear[i] = hash32(seed + 1) / 0x80000000 - 1
    spray[i] = hash32(seed + 2) / 0x80000000 - 1
    const stone = hash32(seed + 3) / 0x80000000 - 1
    if (stone > 0.991 && i < noise.length - 1200) shower = 1
    grit[i] = stone * shower
    shower *= 0.992
  }
  return noise
}

// The low roar radiates from a length of the sloping tube; the bright
// skirt is a compact rotating source at the surface. Back-project the
// arriving lobe, not the ear: turning the camera must work immediately.
export class WindField {
  readonly skirt = v3()
  private readonly air = v3()
  pressure = 0
  roar = 0
  pan = 0
  rate = 0
  lift = 0

  sample(s: Readonly<Spout>, ear: V3, yaw: number, runner?: V3): void {
    const dx = s.x - ear.x,
      dz = s.z - ear.z,
      h = ear.y - s.y
    const lag = Math.sqrt(dx * dx + dz * dz + h * h) / 343
    const x = s.x - s.vx * lag,
      z = s.z - s.vz * lag
    const angle = s.phase - (s.speed / s.radius) * lag
    const a = Math.cos(angle),
      b = Math.sin(angle)
    this.skirt.x = x + a * s.radius * 0.72
    this.skirt.y = s.y + 0.28 * s.radius
    this.skirt.z = z + b * s.radius * 0.72
    const y = clamp(h, 32 + 170 * (1 - s.descent), 245)
    const cx = x + y * s.shearX - ear.x,
      cz = z + y * s.shearZ - ear.z
    const metres = Math.sqrt(cx * cx + cz * cz + (h - y) ** 2 + s.radius ** 2)
    const c = Math.cos(yaw),
      t = Math.sin(yaw)
    const closing = ((runner?.x ?? 0) - s.vx) * cx + ((runner?.z ?? 0) - s.vz) * cz
    const radial = clamp(closing / metres, -48, 48)
    const speed = Math.min(1, s.speed / 82)
    const work = speed * speed
    const rear = Math.max(0, (cz * c - cx * t) / metres)
    const near = 1 / Math.sqrt(1 + (metres / 145) ** 2)
    // q / q_ref at the camera itself. In the hollow or outside the inflow
    // the distant roar remains, but the close microphone buffeting stops.
    const { air } = this
    const v2 = sampleSpout(s, ear, air) ? dot(air, air) : 0
    const q = Math.min(1, v2 / 82 ** 2)
    const upstream = v2 ? -(air.x * c + air.z * t) / Math.sqrt(v2) : 0
    const side = (cx * c + cz * t) / metres
    this.pan = 0.88 * (side + (upstream - side) * q)
    this.rate = (0.71 + 0.32 * speed) * (343 / (343 - radial))
    // A dense sector sweeps past at (-b, a) * speed. Its advancing edge
    // carries spray toward the listener; the distributed column pulses less.
    const sweep = (speed * (b * cx - a * cz)) / metres
    this.pressure = 0.78 * work * near + 0.68 * q
    const face = (1 - 0.32 * rear) * (1 + radial / 140)
    this.roar = (0.4 + 0.08 * sweep) * work * near * face + 0.25 * q
    this.lift = work * s.descent * (0.8 + 0.2 * sweep)
  }
}

function band(input: ChannelSplitterNode, lane: number, low: number, high: number) {
  const context = input.context
  const floor = context.createBiquadFilter()
  floor.type = 'highpass'
  floor.frequency.value = low
  floor.Q.value = -3
  const ceiling = context.createBiquadFilter()
  ceiling.frequency.value = high
  ceiling.Q.value = -3
  const output = context.createGain()
  output.gain.value = 0
  input.connect(floor, lane).connect(ceiling).connect(output)
  return { output, hz: ceiling.frequency }
}

export class WindSound {
  readonly source: AudioBufferSourceNode
  readonly volume: GainNode
  private readonly field = new WindField()
  private readonly pressure: AudioParam
  private readonly roar: AudioParam
  private readonly edge: AudioParam
  private readonly spray: AudioParam
  private readonly grit: AudioParam
  private readonly column: StereoPannerNode
  private readonly skirt: StereoPannerNode
  private readonly screen: BiquadFilterNode
  private screenHz = 0
  private probeAt = 0
  private next = 0

  constructor(output: Output, noise: AudioBuffer, time: number) {
    const { context } = output
    this.source = context.createBufferSource()
    this.source.buffer = noise
    this.source.loop = true
    const input = this.source.connect(context.createChannelSplitter(4))
    const pressure = band(input, 0, 31, 146)
    const roar = band(input, 1, 145, 760)
    const spray = band(input, 2, 910, 9400)
    const grit = band(input, 3, 335, 3400)
    this.pressure = pressure.output.gain
    this.roar = roar.output.gain
    this.edge = roar.hz
    this.spray = spray.output.gain
    this.grit = grit.output.gain
    this.column = context.createStereoPanner()
    this.skirt = context.createStereoPanner()
    this.screen = context.createBiquadFilter()
    this.screen.Q.value = -3
    this.volume = context.createGain()
    this.volume.gain.value = mix.storm.gain
    pressure.output.connect(this.volume)
    roar.output.connect(this.column).connect(this.volume)
    spray.output.connect(this.screen)
    grit.output.connect(this.screen)
    this.screen.connect(this.skirt).connect(this.volume)
    // The existing air bus yields to warnings, wall breaks and nearby hits.
    this.volume.connect(output.aircraft)
    this.source.start(context.currentTime, time % noise.duration)
  }

  update(
    s: Readonly<Spout>,
    ear: V3,
    yaw: number,
    world: World,
    path: SoundPath,
    now: number,
    replay: boolean,
  ): void {
    if (now < this.next) return
    this.next = now + 1 / 30
    const f = this.field
    f.sample(s, ear, yaw, replay ? undefined : world.player.velocity)
    // The same interface and cover budget as a breaking wave. Do not query
    // today's buildings for a replay of yesterday's still-standing quay.
    path.locate('plunge', f.skirt, world.player.position, ear, yaw)
    if (path.metres < 25) this.screenHz = 0
    else if (now >= this.probeAt && path.available(now)) {
      this.screenHz = path.cover(world, ear, f.skirt, now) ? path.screenHz : 0
      this.probeAt = now + 0.21
    }
    const exposed = this.screenHz ? this.screenHz / (this.screenHz + 1450) : 1
    const lift = (f.lift * exposed) / Math.sqrt(1 + (path.metres / 108) ** 2)
    this.source.playbackRate.setTargetAtTime(f.rate, now, 0.08)
    // Restore the energy of each noise bandwidth before the storm fader.
    // Shift the edge too: resampling white noise alone has no pitch cue.
    this.pressure.setTargetAtTime(5 * f.pressure, now, 0.066)
    this.roar.setTargetAtTime(5 * f.roar * (0.7 + 0.3 * exposed), now, 0.044)
    this.edge.setTargetAtTime(760 * f.rate * (0.6 + 0.4 * exposed), now, 0.055)
    this.column.pan.setTargetAtTime(f.pan, now, 0.035)
    this.skirt.pan.setTargetAtTime(path.pan, now, 0.028)
    this.screen.frequency.setTargetAtTime(Math.min(path.cutoff, this.screenHz || 12000), now, 0.05)
    this.spray.setTargetAtTime(0.31 * lift * s.wet, now, 0.055)
    this.grit.setTargetAtTime(1.3 * lift * (1 - s.wet), now, 0.055)
  }
}
