import type { Fixture } from '../city/dressing'
import { rayBox, segmentDistanceSq } from '../core/damage'
import {
  DEG, TAU, add, axisAngle, clamp, copy, dot, forward, lerp, lerp3, madd, normalizeQuat, quat, quatMul, right,
  rotate, set, smoothstep, sub, v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Shape, type Cabin, type CameraFrame } from '../core/scene'
import { STEP, type BuildingSpec } from '../core/world'
import { Vehicle, specs, type CarPose } from '../sim/cars'
import { blocked, covered, location, silhouettes, type Trajectory } from './flight-view'
import type { Footage } from './footage'
import type { RecordedCue } from './sound-reel'

type History = Footage['history']
type Sample = History[number]
interface Mark {
  tick: number
  at: V3
}
interface Reel {
  history: History
  lots: readonly BuildingSpec[]
  fixtures?: readonly Fixture[]
  start: number
  peak: number
  end: number
  positions: Float32Array
  site?: V3
  vent?: V3
  rail?: { hit: Mark; linked?: Mark }
  duel: boolean
  flight?: Trajectory
  cues: readonly RecordedCue[]
}

const X = v3(1, 0, 0), Y = v3(0, 1, 0), F = v3(0, 0, -1)
const STRIDE = 10

// See the event through one real car's windscreen. Fleet order, unlike the
// live render buckets, is stable for the lifetime of the district.
function sedan(): Cabin & CarPose & { curvature: number } {
  return {
    index: -1, time: 0, position: v3(), rotation: quat(), paint: 0, speed: 0, brake: false, wet: false,
    dust: 0, stage: 0, scorch: 0, buckle: 0, struckSide: 0, jolt: 0, cycle: 0, wiper: 0,
    swayRight: 0, swayBack: 0,
    type: Vehicle.Sedan, dive: 0, height: 0, wheel: 0, curvature: 0, parked: false, revision: 0,
  }
}

// Director's Backdraft site is six metres out into the street. Start at
// the opening itself, then look for the advancing light on that axis and
// the brightest nearby fuel flash. Use what was exposed, even on mute:
// the jet can stall against a wall and a tanker need never ignite.
function streetMarks(r: Reel): Mark[] | undefined {
  const { rail, site, vent, peak, end } = r
  if (rail) {
    const { hit, linked } = rail
    return linked && linked.tick <= end ? [hit, linked] : [hit]
  }
  if (!site || !vent) return
  const lip = madd(site, vent, -6)
  const marks = [{ tick: peak, at: lip }]
  let jet: Mark | undefined, flash: Mark | undefined
  let travel = 0, intensity = 8
  for (const { tick, state } of r.history) {
    if (tick <= peak || tick > end) continue
    const { lights } = state
    const d = lights.data
    for (let i = 0; i < lights.count * lights.stride; i += lights.stride) {
      const power = d[i + 5], color = lights.words[i + 4]
      if (power < 3 || (color >>> 16) <= (color & 255)) continue
      const x = d[i], y = d[i + 1], z = d[i + 2]
      const dx = x - lip.x, dz = z - lip.z
      const along = dx * vent.x + dz * vent.z
      if (tick - peak < 24 && along > 0 && along < 21 &&
          Math.abs(y - lip.y) < 0.1 && Math.abs(dx * vent.z - dz * vent.x) < 0.1) {
        if (power * along > travel) {
          travel = power * along
          jet ??= { tick, at: v3() }
          jet.tick = tick
          set(jet.at, x, y, z)
        }
      } else if (d[i + 3] > 16 && power > intensity &&
          (x - site.x) ** 2 + (y - site.y) ** 2 + (z - site.z) ** 2 < 18 ** 2) {
        intensity = power
        flash ??= { tick, at: v3() }
        flash.tick = tick
        set(flash.at, x, y, z)
      }
    }
  }
  if (jet && (!flash || jet.tick < flash.tick)) marks.push(jet)
  if (flash) marks.push(flash)
  return marks
}

function subject(r: Reel, marks: Mark[] | undefined, tick: number, out: V3): V3 {
  if (marks) {
    let i = marks.length - 1
    while (i && marks[i].tick > tick) i--
    return copy(marks[i].at, out)
  }
  if (r.flight && tick >= r.flight.launch - 7) return location(r.flight, tick, out)
  const p = r.positions
  const i = tick % (p.length / 6) * 6
  set(out, p[i], p[i + 1], p[i + 2])
  if (r.duel) {
    out.x = (out.x + p[i + 3]) * 0.5
    out.y = (out.y + p[i + 4]) * 0.5
    out.z = (out.z + p[i + 5]) * 0.5
  } else if (r.site) {
    // Pan up the street as the strike approaches; do not turn a passenger
    // away from the monster to face an unrelated collapse across the bay.
    const dx = r.site.x - out.x, dz = r.site.z - out.z
    const mix = 0.42 * smoothstep(r.peak - 63, r.peak, tick) *
      (1 - smoothstep(44, 110, Math.hypot(dx, dz)))
    out.x += dx * mix
    out.y = lerp(out.y, r.site.y, mix)
    out.z += dz * mix
  }
  return out
}

// Look through the gap between the actual A-posts. From the passenger
// seat the near one is only half a metre to the right; yawing the head
// cannot reveal a subject behind it. Leave room for the crown above a
// torso, but allow a much higher line to a single flying object.
function aperture(depth: number, across: number, rise: number, flying: boolean, street: boolean): number {
  if (depth < 24 || across < -0.98 * depth || across > 0.58 * depth) return 0
  const u = across / depth, v = rise / depth
  if (v > 0.54 || v < -0.16) return 0
  const side = u < 0 ? -u / 0.98 : u / 0.58
  const high = smoothstep(flying ? 0.34 : 0.23, flying ? 0.54 : 0.43, v)
  const mirror = u < -0.27 && u > -0.79 && v > 0.36
  const size = street
    ? smoothstep(24, 52, depth) * (1 - smoothstep(72, 226, depth))
    : smoothstep(32, 104, depth) * (1 - smoothstep(168, 360, depth))
  return (0.12 + size) * (1 - 0.86 * smoothstep(0.14, 1, side)) *
    (1 - 0.86 * high) * (mirror ? 0.3 : 1)
}

function cycle(tick: number, index: number): number {
  return (tick * STEP * 0.94 + index * 0.307) % 1
}

// Intersect a low sightline with the raked pane. A blade across the
// ignition only costs that exposure, never the whole view.
function swept(depth: number, across: number, rise: number, tick: number, index: number): boolean {
  const v = rise / depth
  const y = (0.265 + 1.27 * v) / (0.683 + 0.731 * v)
  const x = 0.23 + (1.27 - 0.731 * y) * across / depth
  const travel = 0.5 - 0.5 * Math.cos(TAU * cycle(tick, index))
  const left = 0.09 + 1.54 * travel, right = 0.074 + 1.75 * travel
  return ((x + 0.623) ** 2 + (y - 0.014) ** 2 < 0.788 ** 2 &&
      Math.abs((x + 0.623) * Math.sin(left) - (y - 0.014) * Math.cos(left)) < 0.03) ||
    ((x - 0.028) ** 2 + (y - 0.012) ** 2 < 0.742 ** 2 &&
      Math.abs((x - 0.028) * Math.sin(right) - (y - 0.012) * Math.cos(right)) < 0.03)
}

// At rupture the beams themselves may have gone out. Look for two
// powered outlets on the recorded heads during the last approach, not
// sparks on the seam or a lightning stroke elsewhere in the city.
function outlets(sample: Sample, bodies: Float32Array) {
  const { beams } = sample.state
  const d = beams.data
  // Four trunk samples through the head after each enclosing sphere.
  const a = 4 * 4, b = bodies.length / 2 + a
  let left = -1, right = -1
  for (let i = 0; i < beams.count * beams.stride; i += beams.stride) {
    if (d[i + 3] < 2.8 || d[i + 7] < 1) continue
    const x = d[i], y = d[i + 1], z = d[i + 2]
    if ((x - bodies[a]) ** 2 + (y - bodies[a + 1]) ** 2 + (z - bodies[a + 2]) ** 2 < 14 ** 2) left = i
    else if ((x - bodies[b]) ** 2 + (y - bodies[b + 1]) ** 2 + (z - bodies[b + 2]) ** 2 < 14 ** 2) right = i
    if (left >= 0 && right >= 0) return {
      tick: sample.tick,
      a: v3(d[left], d[left + 1], d[left + 2]),
      b: v3(d[right], d[right + 1], d[right + 2]),
    }
  }
}

function choose(r: Reel, first: number, last: number, marks?: Mark[]) {
  const { flight, peak } = r
  const finish = Math.max(peak, flight?.finish ?? peak)
  const times = [r.start, (r.start + peak) / 2, peak - 14, peak + 16, r.end]
  if (marks) for (let i = 1; i < marks.length; i++) times.push(marks[i].tick)
  if (flight) {
    const { launch, caught, returned, finish } = flight
    times.push(launch, (launch + (caught ?? finish)) / 2, finish - 8, finish)
    if (caught !== undefined) times.push(caught - 8, caught)
    if (returned !== undefined) times.push(returned, (returned + finish) / 2)
  }
  times.sort((a, b) => a - b)
  // Start with the impact. A street release between exposures is only
  // visible in the next one, not the held frame immediately before it.
  const impact = marks ? r.history.find(s => s.tick >= peak)! : r.history.findLast(s => s.tick <= peak)!
  if (impact.tick > r.end) return
  const probes: { sample: Sample; target: V3; key: boolean; bodies?: Float32Array }[] = [
    { sample: impact, target: subject(r, marks, impact.tick, v3()), key: true },
  ]
  let j = first
  for (const t of times) {
    if (t < r.start || t > r.end) continue
    while (j < last && r.history[j + 1].tick <= t) j++
    const event = marks?.some(mark => mark.tick === t)
    const sample = r.history[event && r.history[j].tick < t ? j + 1 : j]
    if (sample === impact || sample.tick > r.end) continue
    const key = !!event || t === flight?.launch || t === flight?.caught ||
      t === flight?.returned || t === flight?.finish
    const prev = probes.at(-1)
    if (prev?.sample === sample) prev.key ||= key
    else probes.push({ sample, target: subject(r, marks, sample.tick, v3()), key })
  }

  const load = r.duel && !r.site && !flight && !marks ? probes.findLast(p => p.sample.tick <= peak - 14) : undefined
  const lock = load?.sample.state.rival && load.sample.state.beams.count >= 2
    ? outlets(load.sample, load.bodies ??= silhouettes(load.sample)) : undefined
  const car = sedan(), other = sedan()
  const f = v3(), up = v3(), side = v3(), start = v3(), end = v3(), line = v3(), eye = v3(), near = v3()
  const min = v3(), max = v3(), ray = { origin: v3(), direction: v3(), range: 1 }
  const inverse = other.rotation
  function intersects(width: number, height: number, length: number): boolean {
    inverse.w = -inverse.w // inverse rotation, up to quaternion sign
    rotate(inverse, ray.origin, ray.origin)
    rotate(inverse, line, ray.direction)
    set(max, width * 0.5, height * 0.5, length * 0.5)
    set(min, -max.x, -max.y, -max.z)
    return rayBox(ray, min, max) < 1
  }
  // Containers and storage vessels aren't building lots. Their part
  // offsets are stable, but a real release zeroes the recorded extents.
  // Read only the fittings straddling an otherwise clear event ray.
  function screened(sample: Sample, target: V3): boolean {
    if (!r.fixtures) return false
    for (const item of r.fixtures) {
      if (item.afloat || item.material === 'wood' || item.radius < 1 ||
          segmentDistanceSq(eye, target, item.at) > item.radius ** 2) continue
      for (const { batch, first, count } of item.parts) {
        const page = sample.pages.find(p => p.source === batch)
        if (!page?.visible) continue
        const d = page.data, words = page.words
        for (let i = first * batch.stride; i < (first + count) * batch.stride; i += batch.stride) {
          if (d[i + 5] < 1 || Math.max(d[i + 4], d[i + 6]) < 1.2) continue
          const shape = words[i + 7] >>> 28
          if (shape !== Shape.Box && shape !== Shape.Cylinder) continue
          inverse.x = d[i + 8]
          inverse.y = d[i + 9]
          inverse.z = d[i + 10]
          inverse.w = d[i + 11]
          set(ray.origin, eye.x - d[i], eye.y - d[i + 1], eye.z - d[i + 2])
          if (intersects(d[i + 4], d[i + 5], d[i + 6])) return true
        }
      }
    }
    return false
  }

  const values = new Float64Array(probes.length)
  let best = 0, winner = -1
  const fleet = impact.cars!
  candidate: for (let i = 0; i < fleet.count; i++) {
    fleet.read(i, car)
    if (car.type !== Vehicle.Sedan || car.parked || car.scorch > 1) continue
    let possible = 0, left = Infinity, rightmost = -Infinity
    let framed = false, split = 1
    for (let k = 0; k < probes.length; k++) {
      const { sample, target, key } = probes[k]
      if (k) sample.cars!.read(i, car)
      if (sample === r.history[first]) {
        if (car.stage) continue candidate
        copy(car.position, start)
      }
      if (sample === r.history[last]) copy(car.position, end)
      rotate(car.rotation, Y, up)
      if (up.y < 0.84 || car.stage >= 2 || car.position.y < -0.8) {
        // A real collision in the aftermath belongs to the same take.
        if (sample.tick <= finish) continue candidate
        values[k] = 0
        continue
      }
      rotate(car.rotation, F, f)
      rotate(car.rotation, X, side)
      if (sample.tick === lock?.tick) {
        // A centred pair of pivots can mean looking straight under a
        // fighter. Price the gap between the outlets in the same pane as
        // aperture(), without vetoing the only safe car on a narrow street.
        sub(lock.a, car.position, line)
        const da = Math.max(1, dot(line, f) + 0.1)
        const a = (dot(line, side) - 0.23) / da
        const high = (dot(line, up) - 0.35) / da
        sub(lock.b, car.position, line)
        const db = Math.max(1, dot(line, f) + 0.1)
        const b = (dot(line, side) - 0.23) / db
        const rise = Math.max(high, (dot(line, up) - 0.35) / db) - car.dive
        const edge = Math.max(-Math.min(a, b) / 0.98, Math.max(a, b) / 0.58, rise / 0.54)
        split = 0.35 + 0.65 * smoothstep(0.08, 0.4, Math.abs(b - a)) * (1 - smoothstep(1, 1.2, edge))
      }
      sub(target, car.position, line)
      const depth = dot(line, f) + 0.1
      const across = dot(line, side) - 0.23
      const rise = dot(line, up) - 0.35 - depth * car.dive
      const flying = !!flight && sample.tick >= flight.launch - 7
      let view = aperture(depth, across, rise, flying, !!marks)
      if (!k && !view && (!marks || marks.length === 1)) continue candidate
      if (key && view) framed = true
      if (marks && view && sample.state.sky.rain > 0.08 &&
          swept(depth, across, rise, sample.tick, i)) view *= 0.58
      if (flight && view && sample.tick >= flight.launch && sample.tick <= flight.finish) {
        left = Math.min(left, across / depth)
        rightmost = Math.max(rightmost, across / depth)
      }
      values[k] = view * (key ? 2 : 1)
      possible += values[k]
    }
    if (!framed) continue
    const travel = Math.hypot(end.x - start.x, end.z - start.z)
    const motion = split * (0.66 + 0.34 * smoothstep(0, 29, travel)) *
      (flight ? 0.7 + 0.3 * smoothstep(0.06, 0.35, rightmost - left) : 1)
    // Price only plausible winners. A clear interval pays once, not once
    // per overlapping obstruction. Missing an entire release, reception
    // or impact matters more than losing a passing frame between them.
    let score = 0, weakest = 1, witnessed = false
    for (let k = 0; k < probes.length; k++) {
      if ((score + possible) * motion * (0.48 + 0.52 * weakest) <= best) continue candidate
      const probe = probes[k]
      const { sample, target } = probe
      let clear = 0
      if (values[k]) {
        const cars = sample.cars!
        cars.read(i, car)
        rotate(car.rotation, set(eye, 0.23, 0.35, 0.1), eye)
        add(car.position, eye, eye)
        if (!covered(r.lots, eye, target)) {
          sub(target, eye, line)
          // A torso is itself the subject of an ordinary shot. Test only
          // the foreground for feet/tails; test the entire flight ray.
          const flying = flight && sample.tick >= flight.launch
          const limit = flying || marks ? target : madd(eye, line, 23 / Math.hypot(line.x, line.y, line.z), near)
          const mask = blocked(probe.bodies ??= silhouettes(sample), eye, limit)
          clear = 1 - mask * (flying ? 0.78 : 1)
          // Test the sightline, not the lane: a bus alongside can block a
          // turn, while a sedan below the ray needn't spoil the approach.
          // A low jet can vanish behind a bus halfway down the block.
          const x = marks ? eye.x + line.x * 0.5 : eye.x
          const z = marks ? eye.z + line.z * 0.5 : eye.z
          const reach = marks ? 7 + 0.5 * Math.max(Math.abs(line.x), Math.abs(line.z)) : 21
          for (let a = 0; a < cars.count && clear; a++) {
            if (a === i || !cars.near(a, x, z, reach)) continue
            cars.read(a, other)
            const { width, length } = specs[other.type]
            sub(eye, other.position, ray.origin)
            if (!intersects(width, other.height, length)) continue
            // A flash inside a burning carrier is on the subject itself.
            if (marks && other.scorch &&
                Math.abs(ray.origin.x + ray.direction.x) <= max.x + 0.5 &&
                Math.abs(ray.origin.y + ray.direction.y) <= max.y + 0.5 &&
                Math.abs(ray.origin.z + ray.direction.z) <= max.z + 0.5) continue
            clear = 0
          }
          if (marks && probe.key && clear && screened(sample, target)) clear = 0
        }
      }
      possible -= values[k]
      score += clear * values[k]
      if (probe.key) {
        weakest = Math.min(weakest, clear)
        witnessed ||= clear > 0.5
      }
    }
    if (marks && !witnessed) continue
    score *= motion * (0.48 + 0.52 * weakest)
    if (score > best) {
      best = score
      winner = i
    }
  }
  if (winner >= 0) return { index: winner, lock }
}

// The carriage, suspended trim and eye share a continuous source clock.
// The street stays on its recorded exposure, including discrete damage.
export class Dashcam {
  private readonly car = sedan()
  private readonly next = sedan()
  private readonly track: Float32Array
  private readonly f = v3()
  private readonly side = v3()
  private readonly pitch = quat()

  static find(r: Reel): Dashcam | undefined {
    const { history } = r
    const first = history.findLastIndex(s => s.tick <= r.start)
    const last = history.findLastIndex(s => s.tick <= r.end)
    const count = history[first].cars?.count
    if (!count) return
    for (let i = first + 1; i <= last; i++) if (history[i].cars?.count !== count) return
    const marks = streetMarks(r)
    const seat = choose(r, first, last, marks)
    if (seat) return new Dashcam(r, first, last, seat.index, marks, seat.lock)
  }

  private constructor(
    private readonly reel: Reel,
    private readonly first: number,
    private readonly last: number,
    index: number,
    marks?: Mark[],
    lock?: { a: V3; b: V3 },
  ) {
    const { history } = reel
    const { car, f, side } = this
    car.index = index
    const track = this.track = new Float32Array((last - first + 1) * STRIDE)
    const previous = v3(), velocity = v3(), old = v3(), acceleration = v3(), look = v3()
    let yaw = 0, tilt = 0, jolt = 0, heave = 0
    for (let i = first, k = 0; i <= last; i++, k += STRIDE) {
      const { tick, cars } = history[i]
      cars!.read(index, car)
      const dt = (i > first ? tick - history[i - 1].tick : 1) * STEP
      rotate(car.rotation, F, f)
      rotate(car.rotation, X, side)
      const target = sub(subject(reel, marks, tick, look), car.position, look)
      // Leave headroom over the wheel line for the rising flame or car.
      if (marks) target.y += 3
      const depth = Math.max(12, dot(target, f))
      const tracking = reel.flight && tick >= reel.flight.launch && tick <= reel.flight.finish
      let pan = clamp(Math.atan2(dot(target, side) - 0.23, depth), -0.49, 0.39)
      let pitch = clamp(Math.atan2(target.y - 0.37, depth) * (tracking ? 0.9 : 0.75), 0.009, 0.26)
      if (lock && tick > reel.peak - 124 && tick < reel.peak + 48) {
        // Bisect the bearings from this exposure's seat, not the world
        // midpoint. Settle during the approach and release on the recoil.
        const age = tick - reel.peak
        const aim = smoothstep(-124, -72, age) * (1 - smoothstep(4, 48, age))
        sub(lock.a, car.position, look)
        const a = Math.atan2(dot(look, side) - 0.23, Math.max(12, dot(look, f)))
        sub(lock.b, car.position, look)
        const b = Math.atan2(dot(look, side) - 0.23, Math.max(12, dot(look, f)))
        pan = lerp(pan, clamp((a + b) * 0.5, -0.62, 0.39), aim)
        // Keep the road below the seam and duck under the mirror.
        pitch = lerp(pitch, Math.min(0.26, pitch * 1.5), aim)
      }
      const follow = i === first ? 1 : 1 - Math.exp(-dt * (tracking ? 8 : 4.8))
      yaw = lerp(yaw, pan, follow)
      tilt = lerp(tilt, pitch, follow)
      if (i > first) {
        sub(car.position, previous, velocity)
        velocity.x /= dt
        velocity.y /= dt
        velocity.z /= dt
        const speed = dot(velocity, f)
        track[k + 2] = speed
        if (i === first + 1) track[2] = speed
        else {
          sub(velocity, old, acceleration)
          const surge = clamp(dot(acceleration, f) / dt, -18, 18)
          const corner = clamp(dot(acceleration, side) / dt, -16, 16)
          const road = clamp(acceleration.y / dt, -22, 22)
          track[k + 8] = -corner - 9.81 * side.y
          track[k + 9] = surge + 9.81 * f.y
          heave = lerp(heave, -0.0017 * road, 1 - Math.exp(-dt * 10))
          jolt = Math.max(jolt * Math.exp(-dt * 6), Math.min(1, Math.hypot(corner, surge, road) / 23))
        }
        copy(velocity, old)
      }
      copy(car.position, previous)
      track[k] = yaw
      track[k + 1] = tilt
      track[k + 3] = jolt
      track[k + 6] = heave
    }
    for (const sound of reel.cues) {
      if (sound.cue !== 'step' && sound.cue !== 'smash' && sound.cue !== 'wall' &&
          sound.cue !== 'slab' && sound.cue !== 'girder' &&
          sound.cue !== 'blast' && sound.cue !== 'landing' && sound.cue !== 'collapse') continue
      if (sound.tick < reel.start - 78 || sound.tick > reel.end) continue
      const range = sound.cue === 'step' ? 153 : 244
      for (let i = first; i <= last; i++) {
        const { tick, cars } = history[i]
        const age = (tick - sound.tick) * STEP
        if (age < 0) continue
        if (age > 1.3) break
        cars!.read(index, car)
        const src = sub(sound.at, car.position, look)
        const d = Math.hypot(src.x, src.z, src.y)
        const since = age - d / 343
        if (since <= 0 || d > range) continue
        const k = (i - first) * STRIDE
        const power = Math.min(1, sound.gain) * (1 - smoothstep(20, range, d)) *
          Math.exp(-since * 6.5) / (1 + d / 117)
        track[k + 3] = Math.max(track[k + 3], power)
        const wave = power * Math.sin(31 * since)
        track[k + 6] = clamp(track[k + 6] - wave * 0.035, -0.058, 0.058)
        // A reflex trails the transmitted shock. One duck even when
        // several parts of a structure hit together.
        track[k + 7] = Math.max(track[k + 7], power * smoothstep(0.075, 0.23, since))
        // The body accelerates away from the wave; suspended trim moves
        // toward the source relative to the glass. Keep overlapping shocks.
        const impulse = wave * 17 / Math.max(d, 1)
        track[k + 8] += impulse * dot(src, rotate(car.rotation, X, side))
        track[k + 9] -= impulse * dot(src, rotate(car.rotation, F, f))
      }
    }
    // Integrate the 18.6 cm suspension on the simulation clock once. A
    // seek or held frame cannot restart it or change the oscillation rate.
    let x = 0, z = 0, vx = 0, vz = 0
    let dx = 0, dz = 0, ux = 0, uz = 0
    for (let i = first + 1, k = STRIDE; i <= last; i++, k += STRIDE) {
      const ticks = history[i].tick - history[i - 1].tick
      const ax = clamp(track[k + 8], -20, 20), az = clamp(track[k + 9], -20, 20)
      for (let t = 0; t < ticks; t++) {
        // The same load drives the belted occupant and the much slower
        // pendant. Let the head overshoot on brake release or a side hit.
        ux += STEP * (ax - 188 * dx - 16 * ux)
        uz += STEP * (az - 188 * dz - 16 * uz)
        dx += STEP * ux
        dz += STEP * uz
        vx += STEP * ((ax - 9.81 * x) / 0.186 - 3.6 * vx)
        vz += STEP * ((az - 9.81 * z) / 0.186 - 3.6 * vz)
        x += STEP * vx
        z += STEP * vz
        if (Math.abs(x) > 0.63) { x = Math.sign(x) * 0.63; vx *= -0.17 }
        if (Math.abs(z) > 0.63) { z = Math.sign(z) * 0.63; vz *= -0.17 }
      }
      track[k + 4] = clamp(dx, -0.09, 0.09)
      track[k + 5] = clamp(dz, -0.12, 0.1)
      track[k + 8] = x
      track[k + 9] = z
    }
    track[8] = track[9] = 0
  }

  compose(c: CameraFrame, cursor: number, rain: number): void {
    const { history } = this.reel
    let lo = this.first, hi = this.last + 1
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (history[mid].tick <= cursor) lo = mid
      else hi = mid
    }
    const { tick, cars } = history[lo]
    const { track: t, f, car, side } = this
    const i = (lo - this.first) * STRIDE
    const j = lo === this.last ? i : i + STRIDE
    const u = i === j ? 0 : (cursor - tick) / (history[lo + 1].tick - tick)
    cars!.read(car.index, car)
    car.time = cursor * STEP
    car.speed = t[i + 2]
    if (u > 0) {
      // Keep the same car and paint. Do not show a shattered hood, a
      // brake dive or a flood crossing before its recorded arrival.
      const next = this.next
      history[lo + 1].cars!.read(car.index, next)
      lerp3(car.position, next.position, u, car.position)
      if (next.stage === car.stage && next.wet === car.wet) {
        const a = car.rotation, b = next.rotation
        // Adjacent orientations can be antipodal across a complete turn.
        const weight = dot(a, b) + a.w * b.w < 0 ? -u : u
        a.x = a.x * (1 - u) + b.x * weight
        a.y = a.y * (1 - u) + b.y * weight
        a.z = a.z * (1 - u) + b.z * weight
        a.w = a.w * (1 - u) + b.w * weight
        normalizeQuat(a, a)
        car.curvature = lerp(car.curvature, next.curvature, u)
        if (next.brake === car.brake) {
          car.dive = lerp(car.dive, next.dive, u)
          car.speed = lerp(car.speed, t[j + 2], u)
        }
      }
    }
    if (car.dive) quatMul(car.rotation, axisAngle(X, car.dive, this.pitch), car.rotation)
    car.swayRight = lerp(t[i + 8], t[j + 8], u)
    car.swayBack = lerp(t[i + 9], t[j + 9], u)
    car.jolt = lerp(t[i + 3], t[j + 3], u)
    car.cycle = rain > 0.08 ? cycle(cursor, car.index) : 0
    car.wiper = 0.5 - 0.5 * Math.cos(TAU * car.cycle)
    c.cab = car
    const yaw = lerp(t[i], t[j], u)
    const tilt = lerp(t[i + 1], t[j + 1], u)
    const lean = lerp(t[i + 4], t[j + 4], u)
    const surge = lerp(t[i + 5], t[j + 5], u)
    const heave = lerp(t[i + 6], t[j + 6], u)
    const duck = lerp(t[i + 7], t[j + 7], u)
    // Peer under the header and around the near pillar. Under braking
    // the head goes forward and nods down, not up toward the headlining.
    set(c.eye, 0.23 + lean - 0.2 * Math.max(0, yaw),
      0.37 + heave - 0.18 * tilt - 0.24 * duck, 0.17 + surge - 0.55 * tilt)
    add(car.position, rotate(car.rotation, c.eye, c.eye), c.eye)
    rotate(car.rotation, forward(yaw, -tilt - 0.72 * surge - 0.42 * heave + 0.36 * duck, f), f)
    rotate(car.rotation, right(yaw, side), side)
    c.yaw = Math.atan2(f.x, -f.z)
    c.pitch = -Math.asin(clamp(f.y, -1, 1))
    c.roll = -0.66 * lean + Math.atan2(side.y, -side.x * f.z + side.z * f.x)
    c.cutawayRadius = 0
    c.near = 0.054
    c.fovY = (54 + 11 * (1 - smoothstep(0.61, 1.48, c.aspect))) * DEG
    madd(c.eye, f, 51, c.focus)
  }
}
