import { clamp, hash32, lerp, quat, rotationAxes, set, smoothstep, v3, type V3 } from '../core/math'
import type { Cabin, DrawFrame } from '../core/scene'
import { specs } from '../sim/cars'
import type { Output } from './acoustics'
import type { ReplayStreet } from './replay-street'
import type { SoundReel } from './sound-reel'

const LANES = 8

// Strike the damped panels above each seat with a sparse impulse train.
// Drops landing near a brace couple differently to the low flexure and
// the short, harder skin response. Pre-roll the IIRs over the loop seam.
function roofRain(data: Float32Array, lane: number): void {
  let flex = 0, oldFlex = 0, tap = 0, oldTap = 0, film = 0, spray = 0
  let low = 1.922, high = 1.66
  for (let i = -512; i < data.length; i++) {
    const bits = hash32(lane * data.length + (i & (data.length - 1)))
    const n = bits / 0x80000000 - 1
    let drop = 0
    if (n > 0.986) {
      const size = (n - 0.986) / 0.014
      drop = 0.05 + 0.95 * size * size
      const edge = (bits & 255) / 255
      low = 1.935 - 0.036 * edge
      high = 1.57 + 0.15 * edge
      spray = Math.max(spray, size)
    }
    const a = low * flex - 0.96 * oldFlex + 0.083 * drop
    const b = high * tap - 0.895 * oldTap + 0.176 * drop
    oldFlex = flex
    oldTap = tap
    flex = a
    tap = b
    spray *= 0.971
    film += (spray * n - film) * 0.35
    if (i >= 0) data[i] = 0.47 * flex + 0.59 * tap + 0.39 * film
  }
}

// One set of short excitation tracks per device, made only if the lens
// is used. No looping recording of the car going through a manoeuvre.
export class CabinNoise {
  readonly texture: AudioBuffer
  readonly road: AudioBuffer
  readonly block: AudioBuffer
  readonly contact = new Float32Array(1025)

  constructor(context: BaseAudioContext) {
    this.texture = context.createBuffer(LANES, 32768, 16000)
    for (let lane = 0; lane < LANES; lane++) {
      const data = this.texture.getChannelData(lane)
      if (lane === 4 || lane === 5) {
        roofRain(data, lane)
        continue
      }
      let burst = 0, skin = 0
      for (let i = 0; i < data.length; i++) {
        const n = hash32(lane * data.length + i) / 0x80000000 - 1
        if (lane === 1 || lane === 7) data[i] = n // air and passing traffic
        else if (lane === 0 || lane === 6) {
          // Loose trim still has a surface to excite when the car stops.
          burst = Math.abs(n) > 0.999 ? 1 : burst * 0.993
          data[i] = n * (0.54 + 0.46 * burst)
        } else if (lane === 2) {
          // Uneven drag of fabric across the seat bolster.
          burst = n > 0.998 ? 1 : burst * 0.995
          data[i] = n * (0.15 + 0.85 * burst)
        } else {
          skin += (n - skin) * 0.24
          data[i] = skin
        }
      }
    }
    // Independent fine grit, not a loop of wheel strikes. Keep it moving
    // even at a crawl: spray does not pitch down to DC at a stop sign.
    this.road = context.createBuffer(2, 65521, 12000)
    for (let side = 0; side < 2; side++) {
      const data = this.road.getChannelData(side)
      const base = LANES * this.texture.length + side * data.length
      for (let i = 0; i < data.length; i++) data[i] = hash32(base + i) / 0x80000000 - 1
    }
    // A fitting rattles only after its clearance is taken up. Bound the
    // excursion locally, without keying a compressor on the room mix.
    for (let i = 0; i < this.contact.length; i++) {
      const travel = Math.max(0, Math.abs(i / 512 - 1) - 0.036)
      this.contact[i] = 0.56 * travel / (0.088 + travel)
    }
    // Four-cylinder firing order at a nominal 1200 rpm. Model the short
    // compression and longer unloading of each mount, not a pitched tone.
    this.block = context.createBuffer(1, 6400, 16000)
    const block = this.block.getChannelData(0)
    let push = 0, mount = 0, mean = 0
    for (let i = -800; i < block.length; i++) {
      const n = hash32((i + block.length) % block.length) / 0x80000000 - 1
      // The pair next to the firewall couples harder than the far
      // pair (1-3-4-2). The rubber mounts isolate the long recoil.
      if (!(i % 400)) {
        const order = (i / 400) & 3
        push = (order === 1 || order === 2 ? 0.92 : 0.65) + 0.09 * n
      }
      mount += (push * (1 + 0.14 * n) - mount) * 0.084
      mean += (mount - mean) * 0.031
      push *= 0.972
      if (i >= 0) block[i] = mount - mean
    }
  }
}

interface Band {
  level: AudioParam
  hz: AudioParam
}

function band(input: ChannelSplitterNode, lane: number, hz: number, q: number, out: AudioNode): Band {
  const filter = input.context.createBiquadFilter()
  filter.type = 'bandpass'
  filter.frequency.value = hz
  filter.Q.value = q
  const level = input.context.createGain()
  level.gain.value = 0
  input.connect(filter, lane).connect(level).connect(out)
  return { hz: filter.frequency, level: level.gain }
}

// Metre-scale changes in aggregate, shared by all tyres. Skew the survey
// off the street axes; the *pressure*, never the noise waveform, recurs
// when another axle reaches the same point, even braking or reversing.
function aggregate(x: number, z: number): number {
  const u = 0.87 * x - 0.53 * z, v = 0.53 * x + 0.87 * z
  const a = Math.floor(u), b = Math.floor(v), k = a + b * 65537
  const top = lerp(hash32(k), hash32(k + 1), u - a)
  const bottom = lerp(hash32(k + 65537), hash32(k + 65538), u - a)
  const grit = lerp(top, bottom, v - b) / 0x100000000
  return 0.69 + 0.96 * grit * grit
}

// Same diagonal as the recorded carriageway. On the coarser hydraulic
// grid use the greater of liquid coverage and the film left by retreat.
function moisture(word: number): number {
  return Math.max((word >>> 8) & 255, (word >>> 16) & 255)
}

function film(frame: DrawFrame, x: number, z: number): number {
  const g = frame.flood
  if (!g) return 0
  const u = (x - g.x) / g.step, v = (z - g.z) / g.step
  const a = Math.floor(u), b = Math.floor(v)
  if (a < 0 || b < 0 || a >= g.cols - 1 || b >= g.rows - 1) return 0
  const i = 2 * (a + g.cols * b), j = i + 2 * g.cols
  const s = u - a, t = v - b
  const ne = moisture(g.data[i + 3]), sw = moisture(g.data[j + 1])
  return (s + t <= 1
    ? (1 - s - t) * moisture(g.data[i + 1]) + s * ne + t * sw
    : (s + t - 1) * moisture(g.data[j + 3]) + (1 - s) * sw + (1 - t) * ne) / 255
}

export class RoadContact {
  // Read the unsprung gear from the same exposure as the glass. In
  // particular, the camera rotation already includes the brake dive.
  readonly pose = {
    position: v3(), rotation: quat(), wheel: 0, type: 0, height: 0, brake: false,
    parked: false, wet: false, revision: 0, curvature: 0, dive: 0, paint: 0,
    dust: 0, stage: 0, scorch: 0, buckle: 0, struckSide: 0,
  }
  readonly wells = [{ pressure: 0, film: 0 }, { pressure: 0, film: 0 }]
  readonly right = v3()
  private readonly up = v3()
  readonly back = v3()

  sample(
    speed: number, rain: number, street: ReplayStreet, frame?: DrawFrame,
    centre = this.pose.position, ear?: V3,
  ): void {
    const { pose, right, up, back, wells } = this
    rotationAxes(pose.rotation, right, up, back)
    const { axles, width, tire, mass } = specs[pose.type]
    const track = width * 0.5 - 0.415 * tire
    const half = pose.height * 0.5
    const span = axles[axles.length - 1] - axles[0]
    // Invert the sprung-body travel in Traffic.suspension. A negative
    // pitch loads the front, and the outside wheel carries the turn.
    const pitch = clamp(pose.dive * span / (mass > 6 ? 0.26 : 0.14), -0.42, 0.42)
    const turn = clamp(speed * speed * pose.curvature / 24, -0.35, 0.35)
    const g = frame?.terrain
    for (let i = 0; i < 2; i++) {
      const side = 2 * i - 1, well = wells[i]
      well.pressure = well.film = 0
      if (!speed || up.y <= 0 || pose.parked) continue
      const load = up.y * (1 - side * turn) / axles.length
      for (let n = 0; n < axles.length; n++) {
        const end = axles[n]
        const x = centre.x + side * track * right.x + end * back.x - half * up.x
        const y = centre.y + side * track * right.y + end * back.y - half * up.y
        const z = centre.z + side * track * right.z + end * back.z - half * up.z
        let bed = 0, damp = 0
        if (g) {
          const u = (x - g.x) / g.step, v = (z - g.z) / g.step
          const a = Math.floor(u), b = Math.floor(v)
          if (a >= 0 && b >= 0 && a < g.cols - 1 && b < g.rows - 1) {
            const k = a + g.cols * b, j = k + g.cols
            const s = u - a, t = v - b, h = g.heights
            bed = s + t <= 1
              ? (1 - s - t) * h[k] + s * h[k + 1] + t * h[j]
              : (s + t - 1) * h[j + 1] + (1 - s) * h[j] + (1 - t) * h[k + 1]
            const w = g.wetness
            damp = (s + t <= 1
              ? (1 - s - t) * w[k] + s * w[k + 1] + t * w[j]
              : (s + t - 1) * w[j + 1] + (1 - s) * w[j] + (1 - t) * w[k + 1]) / 255
          }
        }
        // A span can carry real traffic above the seabed. Don't import
        // the water beneath it, or keep rolling against an empty crater.
        const gap = y - bed
        // ReplayStreet skips the first 3.5 m of a ray. Probe just
        // below the tread, not every roof between it and the sky.
        const deck = gap > 0.15 && y > 0.65 &&
          street.trace(set(street.point, x, y + 3.25, z), x, y - 0.5, z, 0) > 0
        const bearing = deck ? 1 : 1 - smoothstep(0.065, 0.24, gap)
        if (!bearing) continue
        const wet = pose.wet ? 1 : deck ? rain : Math.max(0.83 * rain, damp, frame ? film(frame, x, z) : 0)
        const balance = 2 * (end - axles[0]) / span - 1
        let pressure = load * bearing * (1 + pitch * balance) * aggregate(x, z)
        if (ear) {
          const dx = x - ear.x, dz = z - ear.z
          pressure *= Math.max(0, 1 / Math.sqrt(4 + dx * dx + dz * dz) - 0.05)
        }
        well.pressure += pressure
        well.film += pressure * wet
      }
      if (well.pressure) well.film /= well.pressure
    }
  }
}

// One passing rolling contact through the glass. Measure the strongest
// *moving* neighbour from two fleet photographs, about twelve times a
// second. No voice per car, and a parked row cannot generate a pass.
export class PassBy {
  private readonly road = new RoadContact()
  level = 0
  pan = 0
  hz = 0

  sample(reel: SoundReel, cab: Cabin, yaw: number, rain: number, street: ReplayStreet, frame?: DrawFrame): void {
    this.level = 0
    const fleet = reel.cars(0), previous = reel.cars(1)
    if (!fleet || !previous || fleet.count !== previous.count) return
    const dt = fleet.time - previous.time
    if (dt <= 0) return
    const { road } = this, p = road.pose, ear = cab.position
    // Compare both cars over the same two exposures. Interpolated ears
    // can be almost another exposure ahead, especially in slow motion.
    previous.read(cab.index, p)
    const startX = p.position.x, startZ = p.position.z
    fleet.read(cab.index, p)
    const ux = (p.position.x - startX) / dt, uz = (p.position.z - startZ) / dt
    const c = Math.cos(yaw), s = Math.sin(yaw)
    for (let i = 0; i < fleet.count; i++) {
      if (i === cab.index || !fleet.near(i, ear.x, ear.z, 20)) continue
      previous.read(i, p)
      const x = p.position.x, z = p.position.z
      fleet.read(i, p)
      if (p.parked || p.stage || Math.abs(p.position.y - ear.y) > 3) continue
      const vx = (p.position.x - x) / dt, vz = (p.position.z - z) / dt
      const speed = Math.sqrt(vx * vx + vz * vz)
      if (speed < 0.5) continue
      let dx = p.position.x - ear.x, dz = p.position.z - ear.z
      const lag = Math.sqrt(dx * dx + dz * dz) / 343
      dx -= vx * lag
      dz -= vz * lag
      const d = Math.sqrt(4 + dx * dx + dz * dz)
      const roll = Math.min(1, speed / 15)
      p.position.x = ear.x + dx
      p.position.z = ear.z + dz
      road.sample(speed, rain, street, frame, p.position, ear)
      const left = road.wells[0], right = road.wells[1]
      const pressure = left.pressure + right.pressure
      if (!pressure) continue
      const spray = (left.film * left.pressure + right.film * right.pressure) / pressure
      // A convoy still rolls, but doesn't shear air and water past the
      // window like an oncoming vehicle. This peaks at closest approach,
      // just as the radial Doppler shift passes through zero.
      const rx = vx - ux, rz = vz - uz
      const sweep = Math.abs(rx * dz - rz * dx) / d
      const wash = 1 + Math.min(1.3, sweep * (0.046 + 0.042 * spray))
      const level = (0.28 + 0.085 * p.height + 0.14 * spray) * roll * pressure * 2 * wash
      if (level <= this.level || street.trace(ear, ear.x + dx, p.position.y, ear.z + dz, 2)) continue
      const radial = (rx * dx + rz * dz) / d
      this.level = level
      this.pan = clamp((dx * c + dz * s) / d, -0.95, 0.95)
      this.hz = (235 + 470 * roll + 380 * spray) * 343 / (343 + clamp(radial, -45, 45))
    }
  }
}

// All derivatives use film seconds. A constant nose-down attitude loads
// the tyres but does not keep moving the dampers or rubbing the seat.
export class CabinLoads {
  private time?: number
  private speed = 0
  private dive = 0
  private jolt = 0
  motor = 0
  rpm = 0
  travel = 0
  scrub = 0
  cross = 0
  flow = 0

  sample(cab: Cabin, road: RoadContact, wind: Readonly<V3>): void {
    if (this.time === cab.time) return
    const { back, right, pose } = road
    const { tire, axles } = specs[pose.type]
    const speed = Math.abs(cab.speed)
    const dt = this.time === undefined ? 0 : cab.time - this.time
    const moving = dt > 0 && dt < 0.5
    const acceleration = moving ? (speed - this.speed) / dt : 0
    const span = axles[axles.length - 1] - axles[0]
    const stroke = Math.abs(pose.dive - this.dive) * span
    const shock = Math.abs(cab.jolt - this.jolt)
    this.travel = moving ? Math.min(1, (1.6 * stroke + 0.14 * shock) / dt) : 0
    this.time = cab.time
    this.speed = speed
    this.dive = pose.dive
    this.jolt = cab.jolt

    // Motion relative to the seals, not the camera's look direction.
    const head = wind.x * back.x + wind.z * back.z + cab.speed
    const side = wind.x * right.x + wind.z * right.z
    this.cross = clamp(-side / 18, -1, 1)
    this.flow = Math.min(1, Math.sqrt(head * head + side * side) / 21)

    // Tractive effort includes grade, rolling resistance and drag.
    // On overrun the wheels can still turn the block with no fuel.
    const grade = back.y * (cab.speed < 0 ? 9.81 : -9.81)
    const effort = acceleration + grade + 0.16 + speed * speed * 0.0006
    const drive = cab.brake ? 0 : clamp(effort / 3.6, 0, 1)
    this.scrub = cab.brake ? clamp(-effort / 7, 0, 1) : 0
    const wheel = speed / (2 * Math.PI * tire)
    const ratio = cab.speed < 0 ? 11 :
      10.8 - 4.2 * smoothstep(6, 8, speed) - 2.1 * smoothstep(12, 15, speed)
    // Firing track is printed at 20 crank revolutions/s. Blend out
    // the converter's slip once the wheels can carry the idle speed.
    const coupled = smoothstep(1, 4, speed)
    this.rpm = Math.max(0.66 + drive * (0.82 - 0.69 * coupled), wheel * ratio / 20)
    const idle = 0.051 * (1 - coupled)
    this.motor = cab.stage || cab.wet || pose.parked ? 0 :
      idle + 0.245 * drive + 0.024 * coupled * (1 - this.scrub)
  }
}

const CUT = 0.027

export class CabinSound {
  private readonly seat: GainNode
  private readonly glass: AudioParam[] = []
  private readonly cavity: AudioParam
  private readonly floor: AudioParam
  private readonly texture: AudioBufferSourceNode
  private readonly road: AudioBufferSourceNode
  private readonly engine: AudioBufferSourceNode
  private readonly motor: AudioParam
  private readonly tread: Band[] = []
  private readonly grit: Band[] = []
  private readonly contact = new RoadContact()
  private readonly trim: AudioParam[] = []
  private readonly passing = new PassBy()
  private readonly lane: Band
  private readonly bearing: AudioParam
  private survey = 0
  private roof = 1
  private readonly air: Band
  private readonly leak: AudioParam
  private readonly springs: AudioParam
  private readonly driver: AudioParam
  private readonly rubber: Band
  private readonly clack: Band
  private strokeTime: number
  private returning: boolean
  private readonly blade: AudioParam
  private readonly drops: AudioParam
  private readonly loads = new CabinLoads()
  private next = 0
  private seal = -1
  private side = 0

  constructor(private readonly output: Output, noise: CabinNoise, cab: Cabin, now: number) {
    const { context, exterior, heads, master, openAir } = output
    const { time } = cab
    this.strokeTime = time
    const phase = hash32(cab.index) / 0x100000000
    const seat = this.seat = context.createGain()
    seat.gain.value = 0
    seat.connect(master)

    // Separate door seals retain the incoming bearing. The transverse
    // pressure mode (~1.5 m inside) weakens as the shell opens up.
    const split = exterior.connect(context.createChannelSplitter(2))
    const windows = context.createChannelMerger(2)
    for (let i = 0; i < 2; i++) {
      const glass = context.createBiquadFilter()
      glass.type = 'highshelf'
      glass.frequency.value = 740
      glass.gain.value = -14
      split.connect(glass, i).connect(windows, 0, i)
      this.glass.push(glass.gain)
    }
    const mode = context.createBiquadFilter()
    mode.type = 'peaking'
    mode.Q.value = 1.85
    mode.frequency.value = 114
    this.cavity = mode.gain
    const shell = context.createGain()
    shell.gain.value = 0.62
    windows.connect(mode).connect(shell).connect(seat)

    // The differential attack bus holds only actual arrivals, already
    // positioned, screened and stripped of their settling tails. No tap
    // from a return, no re-trigger from the camera shock or a lens cut.
    const chassis = context.createBiquadFilter()
    chassis.type = 'bandpass'
    chassis.channelCountMode = 'explicit' // a mono conducted hit loads both sides
    // A short, heavily damped path through the body and glazing supports.
    // Pass the first low-mid flexure as well as the floor thump, but not
    // the continuing roar: that still has to cross the sealed windows.
    chassis.frequency.value = 120
    chassis.Q.value = 0.42
    const rail = context.createGain()
    rail.gain.value = 0
    heads.connect(chassis).connect(rail).connect(seat)
    this.floor = rail.gain
    // Drive the two door fittings independently at audio rate. The actual
    // incoming pressure, not a frame event, takes up each side's slack.
    const stops = context.createWaveShaper()
    stops.curve = noise.contact
    const pressure = chassis.connect(stops).connect(context.createChannelSplitter(2))

    this.road = context.createBufferSource()
    this.road.buffer = noise.road
    this.road.loop = true
    this.road.playbackRate.value = 0.8 + 0.4 * Math.min(1, Math.abs(cab.speed) / 17)
    const wheels = this.road.connect(context.createChannelSplitter(2))
    this.texture = context.createBufferSource()
    this.texture.buffer = noise.texture
    this.texture.loop = true
    const input = this.texture.connect(context.createChannelSplitter(LANES))
    for (let i = 0; i < 2; i++) {
      const well = context.createStereoPanner()
      well.pan.value = i ? 0.68 : -0.54
      well.connect(seat)
      this.tread.push(band(wheels, i, 150, 0.72, well))
      this.grit.push(band(wheels, i, i ? 1540 : 1110, 0.78, well))
      const trim = band(input, i * 6, i ? 1310 : 745, 2.6, well).level
      pressure.connect(trim, i)
      this.trim.push(trim)
    }
    const pass = context.createStereoPanner()
    pass.connect(split)
    this.bearing = pass.pan
    this.lane = band(input, 7, 450, 0.73, pass)
    this.springs = band(input, 1, 62, 1.38, seat).level
    const door = context.createStereoPanner()
    door.connect(seat)
    this.leak = door.pan
    this.air = band(input, 1, 1000, 0.69, door)
    const left = context.createStereoPanner()
    left.pan.value = -0.62
    left.connect(seat)
    this.driver = band(input, 2, 1550, 0.72, left).level
    const sweep = context.createStereoPanner()
    sweep.connect(seat)
    this.blade = sweep.pan
    this.rubber = band(input, 3, 700, 1.38, sweep)
    this.clack = band(input, 3, 255, 2.15, sweep)
    this.returning = cab.cycle >= 0.5
    const roof = context.createChannelMerger(2)
    input.connect(roof, 4, 0)
    input.connect(roof, 5, 1)
    const rain = context.createGain()
    rain.gain.value = 0
    roof.connect(rain).connect(seat)
    this.drops = rain.gain
    this.engine = context.createBufferSource()
    this.engine.buffer = noise.block
    this.engine.loop = true
    const drive = context.createGain()
    drive.gain.value = 0
    this.engine.connect(drive).connect(seat)
    this.motor = drive.gain
    this.texture.onended = () => {
      exterior.disconnect(split)
      heads.disconnect(chassis)
      seat.disconnect()
    }
    this.road.start(now, (time + phase) % noise.road.duration)
    this.texture.start(now, (time + phase) % noise.texture.duration)
    this.engine.start(now, (time + phase) % noise.block.duration)
    openAir.gain.setTargetAtTime(0, now, CUT)
    seat.gain.setTargetAtTime(1, now, CUT)
  }

  update(frame: DrawFrame, reel: SoundReel, street: ReplayStreet, now: number): void {
    const { camera, sky } = frame
    const { rain, wind } = sky
    const cab = camera.cab!
    const time = cab.time
    const rate = reel.speed
    // Catch the lip reversal on the presentation that shows it, not on
    // the next 30 Hz mix update. No impact on a cut, seek or paused frame.
    const back = cab.cycle >= 0.5
    const advance = time - this.strokeTime
    if (rain > 0.08 && back !== this.returning && advance > 0 && advance < 0.5) {
      const flip = this.clack
      flip.hz.setValueAtTime(back ? 315 : 228, now)
      flip.level.setTargetAtTime(back ? 0.71 : 0.92, now, 0.003)
      flip.level.setTargetAtTime(0, now + 0.012 / rate, 0.019 / rate)
    }
    this.returning = back
    this.strokeTime = time
    if (now < this.next) return
    this.next = now + 1 / 30
    if (reel.cursor >= this.survey) {
      this.survey = reel.cursor + 5
      const pass = this.passing
      pass.sample(reel, cab, camera.yaw, rain, street, frame)
      if (pass.level) {
        this.bearing.setTargetAtTime(pass.pan, now, 0.034)
        this.lane.hz.setTargetAtTime(pass.hz, now, 0.048)
      }
      this.lane.level.setTargetAtTime(pass.level, now, 0.044)
      if (rain) {
        // Test the upward rain path against the recorded deck, not a
        // building standing in today's street after the film has ended.
        const { eye } = camera
        this.roof = street.trace(eye, eye.x - wind.x, eye.y + 18, eye.z - wind.z, 0) ? 0.12 : 1
      }
    }
    const speed = Math.abs(cab.speed)
    const roll = Math.min(1, speed / 17)
    this.texture.playbackRate.setTargetAtTime(rate, now, 0.064)
    const q = cab.rotation
    const upright = clamp(1 - 2 * (q.x * q.x + q.z * q.z), 0, 1)
    const grip = upright * (cab.wet ? 0.28 : 1)
    const seal = 1 - cab.stage * (cab.buckle ? 0.32 : 0.46)
    if (seal !== this.seal || this.side !== cab.struckSide) {
      this.side = cab.struckSide
      this.seal = seal
      for (let i = 0; i < 2; i++) {
        const leak = (1 - seal) * (1 + (2 * i - 1) * this.side * 0.33)
        this.glass[i].setTargetAtTime(-14 + Math.min(13, leak * 12), now, 0.027)
      }
      this.cavity.setTargetAtTime(2.1 * seal, now, 0.032)
    }
    this.floor.setTargetAtTime(grip * (0.14 + 0.24 * seal), now, 0.032)
    // Measure at the interpolated seat position, not at the 12 Hz pass
    // survey. Water softens the low contact and adds a much brighter
    // leading-edge hiss even when the roof above the seat is sheltered.
    const { contact, loads } = this
    reel.cars(0)!.read(cab.index, contact.pose)
    contact.sample(speed, rain, street, frame, cab.position)
    loads.sample(cab, contact, wind)
    const { travel: stroke, scrub, cross, flow } = loads
    this.engine.playbackRate.setTargetAtTime(rate * loads.rpm, now, 0.075 / rate)
    this.motor.setTargetAtTime(loads.motor, now, 0.047 / rate)
    const pressure = 0.5 * (contact.wells[0].pressure + contact.wells[1].pressure)
    // Coarser aggregate excites fewer, harder contacts per metre.
    // Even at a fixed cruising speed the carrier won't cycle in step.
    const grains = (0.8 + 0.4 * roll) * (1 - 0.16 * (pressure - 1))
    this.road.playbackRate.setTargetAtTime(rate * grains, now, 0.038)
    const tread = roll * (cab.wet ? 0.1 : 0.18 + 0.19 * scrub)
    const rattle = 0.21 * stroke + 0.11 * Math.abs(pressure - 1) * tread
    for (let i = 0; i < 2; i++) {
      const side = 2 * i - 1
      const { pressure, film } = contact.wells[i]
      // Coarse patches drive the wheel wells much harder than smooth
      // asphalt. Water spray rides over both, even when coasting.
      const load = pressure * (0.54 + 0.14 * roll + 0.31 * Math.max(0, pressure - 0.85))
      const grit = roll * (0.046 + (cab.wet ? 0.17 : 0.14 * film) + 0.061 * scrub)
      this.tread[i].hz.setTargetAtTime(87 + 147 * roll, now, 0.06)
      this.tread[i].level.setTargetAtTime(tread * load * (1 - 0.16 * film), now, 0.029)
      this.grit[i].hz.setTargetAtTime((i ? 1540 : 1110) + 810 * film, now, 0.046)
      this.grit[i].level.setTargetAtTime(grit * load, now, 0.026)
      const loose = (1 - seal) * (1 + side * this.side)
      this.trim[i].setTargetAtTime(rattle * (1 + 0.42 * loose), now, 0.018)
    }
    this.springs.setTargetAtTime((0.32 + 0.57 * stroke) * stroke * upright, now, 0.023 / rate)
    this.driver.setTargetAtTime(0.34 * stroke, now, 0.046 / rate)
    this.leak.setTargetAtTime(0.12 + 0.36 * cross + 0.48 * this.side * (1 - seal), now, 0.055)
    this.air.hz.setTargetAtTime(650 + 800 * flow + 430 * rain, now, 0.06)
    this.air.level.setTargetAtTime(flow * (0.073 * flow + 0.034 * rain + 0.091 * (1 - seal)), now, 0.05)
    this.drops.setTargetAtTime(rain * this.roof * (0.44 + 0.21 * upright + 0.15 * roll), now, 0.055)

    // Wet sliding friction sits above the short, low reversal knock.
    const travel = 2 * Math.sqrt(cab.wiper * (1 - cab.wiper))
    this.blade.setTargetAtTime(0.29 - 0.83 * cab.wiper, now, 0.014)
    this.rubber.hz.setTargetAtTime(568 + 211 * travel + 81 * +back, now, 0.019)
    this.rubber.level.setTargetAtTime((back ? 0.193 : 0.234) * travel, now, 0.014)
  }

  leave(now: number): void {
    this.output.openAir.gain.setTargetAtTime(1, now, CUT)
    this.seat.gain.setTargetAtTime(0, now, CUT)
    this.texture.stop(now + 7 * CUT)
    this.road.stop(now + 7 * CUT)
    this.engine.stop(now + 7 * CUT)
  }
}
