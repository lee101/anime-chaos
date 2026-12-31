import { clamp, copy, distance, distanceSq, lerp, lerp3, set, smoothstep, v3, type V3 } from '../core/math'
import { BAY, STOREY, type BuildingSpec } from '../core/world'
import { OCCLUDER_STRIDE, occluders } from '../gpu/occluders'
import { FlightCover } from './flight-cover'
import type { Footage } from './footage'

export interface Trajectory {
  positions: Float32Array
  launch: number
  finish: number
  slot: number
  touch?: number
  caught?: number
  returned?: number
  lift?: LiftMark[]
}

// Only on the automatic solo shot. The flight scout has the recorded
// palettes; the opening crane has the separate, smoothed payload track.
interface LiftMark {
  pose: Float32Array
  chest: V3
  face: V3
  foot: V3
  wrist: V3
}

type History = Footage['history']
const SIZE = OCCLUDER_STRIDE * 4

export function location(f: Trajectory, tick: number, out: V3): V3 {
  const p = f.positions
  const i = (clamp(tick, f.launch, f.finish) * 6) % p.length + f.slot
  return set(out, p[i], p[i + 1], p[i + 2])
}

// Same continuous guide at scouting and playback. A held exposure
// stays fixed on the film while the optical axis pans across it.
export function flightGuide(f: Trajectory, start: number, clock: number, lead: number, out: V3): V3 {
  const { positions: p, slot, launch, finish } = f
  const ahead = lead * (1 - smoothstep(finish - 12, finish, clock))
  const t = clamp(clock + ahead, Math.max(start, launch - 6), finish)
  const whole = Math.floor(t)
  const i = (whole * 6) % p.length + slot
  const j = (i + 6) % p.length
  const u = t - whole
  return set(out, lerp(p[i], p[j], u), lerp(p[i + 1], p[j + 1], u), lerp(p[i + 2], p[j + 2], u))
}

// A collapse can remove an obstruction from the live world. Use the
// original lots for a conservative sightline in either vertical direction.
export function covered(lots: readonly BuildingSpec[], eye: V3, target: V3, margin = 0, reach = 0.965): boolean {
  const dx = target.x - eye.x, dz = target.z - eye.z
  const rise = target.y - eye.y
  const low = Math.min(eye.y, target.y)
  for (const b of lots) {
    const top = b.baseY + b.floors * STOREY + margin
    const w = b.baysX * BAY * 0.5 + margin, h = b.baysZ * BAY * 0.5 + margin
    const x = b.x - eye.x, z = b.z - eye.z
    if (top <= low || Math.abs(x - dx * 0.5) > w + h + Math.abs(dx) * 0.5 ||
        Math.abs(z - dz * 0.5) > w + h + Math.abs(dz) * 0.5) continue
    const c = Math.cos(b.yaw), s = Math.sin(b.yaw)
    const a = x * c + z * s, d = z * c - x * s
    const u = 1 / (dx * c + dz * s || 1e-8), v = 1 / (dz * c - dx * s || 1e-8)
    const left = (a - w) * u, right = (a + w) * u, front = (d - h) * v, back = (d + h) * v
    const enter = Math.max(0, Math.min(left, right), Math.min(front, back))
    const exit = Math.min(reach, Math.max(left, right), Math.max(front, back))
    if (enter < exit && eye.y + (rise < 0 ? exit : enter) * rise < top) return true
  }
  return false
}

export function silhouettes(sample: History[number]): Float32Array {
  const { skin, rival } = sample.state
  const bodies = new Float32Array(rival ? SIZE * 2 : SIZE)
  occluders(bodies, 0, skin)
  if (rival) occluders(bodies, SIZE, rival)
  return bodies
}

// Weight a grazing wrist differently from a full torso between the lens
// and the slab. Ignore the last two metres occupied by the contact itself.
export function blocked(d: Float32Array, eye: V3, target: V3): number {
  const x = target.x - eye.x, y = target.y - eye.y, z = target.z - eye.z
  const range = Math.hypot(x, y, z)
  if (range < 2) return 1
  let mask = 0
  for (let start = 0; start < d.length; start += SIZE) {
    if (!d[start + 3]) continue
    for (let i = start + 4; i < start + SIZE; i += 4) {
      const a = d[i] - eye.x, b = d[i + 1] - eye.y, c = d[i + 2] - eye.z
      const along = (a * x + b * y + c * z) / range
      const q = a * a + b * b + c * c
      const r2 = d[i + 3]
      if (q < r2) return 1
      if (along <= 0 || along >= range - 2) continue
      const gap = q - along * along
      if (gap < 1.55 * r2) mask = Math.max(mask, 1 - gap / (1.55 * r2))
    }
  }
  return Math.min(1, mask * 1.35)
}

// Entries in the GPU silhouette after its enclosing sphere: four trunk
// samples through the head, two four-link legs, then two three-link arms.
const HEAD = 4 * 4, LEFT = 15 * 4, RIGHT = 18 * 4

function marker(pose: Float32Array, i: number): V3 {
  return v3(pose[i], pose[i + 1], pose[i + 2])
}

function exposure(history: History, tick: number): Float32Array {
  return silhouettes(history[history.findLastIndex(s => s.tick <= tick)])
}

function liftMarks(history: History, start: number, cut: number, hand: number): LiftMark[] {
  const count = Math.max(6, Math.ceil((cut - start) / 9))
  const marks = []
  for (let i = 0; i <= count; i++) {
    const pose = exposure(history, Math.round(lerp(start, cut, i / count)))
    const foot = marker(pose, pose[7 * 4 + 1] < pose[11 * 4 + 1] ? 7 * 4 : 11 * 4)
    marks.push({ pose, chest: marker(pose, 3 * 4), face: marker(pose, HEAD), foot, wrist: marker(pose, hand) })
  }
  return marks
}

// An object can punch straight through a frame and ignite on the far
// side. Reserve room for an actual secondary flash in the same corridor,
// not a prediction of the body's motion after its first collision.
function runout(history: History, tick: number, from: V3, hit: V3, span: number): V3 | undefined {
  const dx = (hit.x - from.x) / span, dz = (hit.z - from.z) / span
  let best = 0, found: V3 | undefined
  for (const sample of history) {
    const dt = sample.tick - tick
    if (dt > 80) break
    if (dt < 8) continue
    const { lights } = sample.state
    const d = lights.data
    for (let i = 0; i < lights.count * lights.stride; i += lights.stride) {
      if (d[i + 3] < 18 || d[i + 5] < 2 || (lights.words[i + 4] >>> 16) <= (lights.words[i + 4] & 255)) continue
      const x = d[i] - hit.x, z = d[i + 2] - hit.z
      const along = x * dx + z * dz
      if (along < 8 || along > Math.min(dt + 4, 38) || Math.abs(z * dx - x * dz) > 6 + 0.2 * along ||
        Math.abs(d[i + 1] - hit.y) > 8 + 0.5 * along) continue
      const power = d[i + 3] ** 2 * d[i + 5]
      if (power <= best) continue
      best = power
      found = set(found ?? v3(), d[i], d[i + 1], d[i + 2])
    }
  }
  return found
}

// How much of the wrist-to-payload chord survives foreshortening?
function profile(eye: V3, a: V3, b: V3): number {
  const x = a.x - eye.x, y = a.y - eye.y, z = a.z - eye.z
  const along = x * (b.x - a.x) + y * (b.y - a.y) + z * (b.z - a.z)
  return along * along / Math.max(1, distanceSq(a, b) * (x * x + y * y + z * z))
}

// Frame the contact and crown in the part of the frame above the replay
// bars. Fit in angle, not metres: a lunging head can be well in front of
// its own breastplate. Return the half-angle tangent.
export function fit(eye: V3, aim: V3, at: V3, radius: number, aspect: number): number {
  const x = aim.x - eye.x, y = aim.y - eye.y, z = aim.z - eye.z
  const h = Math.hypot(x, z), length = Math.hypot(h, y)
  const u = at.x - eye.x, v = at.y - eye.y, w = at.z - eye.z
  const depth = Math.max(1, (x * u + y * v + z * w) / length - radius * 0.4)
  const up = (v * h - y * (x * u + z * w) / h) / length
  return Math.max((Math.abs(up) + radius) / 0.79,
    (Math.abs(x * w - z * u) / h + radius) / (aspect * 0.91)) / depth
}

export interface FlightLens {
  second?: { eye: V3; tick: number }
  lead: number
  glass: number
  launchFace?: V3
  launchPull: number
  launchLens: number
  catchAim?: V3
  catchLens: number
  returnAim?: V3
  returnLens: number
  reaction?: V3
  endLens: number
}

// One physical sideline and three lens marks. Don't switch sides when
// the hand folds or fit the glass afresh at each tick of the windup.
export function sideline(f: Trajectory, history: History, lots: readonly BuildingSpec[],
  start: number, end: number, aspect: number, yaw: number, out: V3): FlightLens {
  const first = Math.max(start, f.launch), last = f.finish
  const turn = clamp(f.caught ?? last, first, last)
  const touch = clamp(f.touch ?? turn, first, turn)
  const release = clamp(f.returned ?? turn, turn, last)
  const from = location(f, first, v3()), to = location(f, turn > first ? turn : last, v3())
  const dx = to.x - from.x, dz = to.z - from.z
  const span = Math.hypot(dx, dz)
  const angle = span > 0.5 ? Math.atan2(dx, -dz) : yaw
  const s = Math.sin(angle), c = Math.cos(angle)
  const narrow = 1 - smoothstep(0.55, 1.4, aspect)
  const guest = f.slot === 3 || f.caught !== undefined
  const arrival = location(f, last, v3())
  const victim = f.slot === 3 ? 0 : SIZE
  const landing = exposure(history, last)
  const solo = !guest && landing.length === SIZE
  const radius = 43 + span * 0.2 + (solo ? 26 : 10) * narrow
  const spill = solo && span > 12 && last - first >= 26 ? runout(history, last, from, arrival, span) : undefined
  const head = victim < landing.length ? marker(landing, victim + HEAD) : undefined
  const reaction = head && distanceSq(head, arrival) < 48 ** 2 &&
    (f.caught === undefined || f.returned !== undefined && last > release)
    ? marker(exposure(history, last + 14), victim + HEAD) : undefined
  const probes = []
  let receiver: V3 | undefined, wristAtTouch: V3 | undefined
  let returnAim: V3 | undefined, returnFace: V3 | undefined
  let floor = Math.max(14, Math.min(from.y, to.y) - 7)
  // First touch is well before the catch event, which certifies that the
  // impulse is paid. The fullest backswing lies between catch and return.
  const times = [first, first + 9, (first + touch) / 2, touch - 9, touch, (touch + turn) / 2, turn]
  if (turn < last)
    times.push((turn + release) / 2, release - 8, release, release + 8, (release + last) / 2, last - 12, last)
  // The front of the clip can already be halfway through an exchange.
  times.sort((a, b) => a - b)
  let prev = -1
  for (const t of times) {
    const k = clamp(Math.round(t), first, last)
    if (k <= prev) continue
    const pose = k === last ? landing : exposure(history, k)
    const site = location(f, k, v3())
    const receiving = f.caught !== undefined && k >= touch - 9 && k <= release
    const casting = k === first && first === f.launch
    let wrist: V3 | undefined, face: V3 | undefined
    if (casting || receiving) {
      const base = casting && guest ? SIZE : 0
      const left = marker(pose, base + LEFT), right = marker(pose, base + RIGHT)
      wrist = distanceSq(site, left) < distanceSq(site, right) ? left : right
      // Track the casting arm back to the pickup, even when the free
      // claw passes closer to the body on its way up.
      if (casting && solo && start < first - 7)
        f.lift ??= liftMarks(history, start, first - 7, wrist === left ? LEFT : RIGHT)
      face = marker(pose, base + HEAD)
      if (receiving && k === touch) {
        receiver = face
        wristAtTouch = wrist
      }
      if (receiving && k === f.returned) {
        returnAim = lerp3(wrist, face, 0.84 - narrow * 0.25)
        returnFace = face
      }
    } else if (k === last && reaction) face = head
    const weight = k === touch || k === turn || k === last ? 3 : 1
    floor = Math.min(floor, site.y, wrist?.y ?? Infinity, face?.y ?? Infinity)
    probes.push({ site, pose, wrist, face, weight, receiving, tick: k })
    prev = k
  }
  const cut = Math.max(start, f.launch - 7)
  const center = lerp3(from, to, 0.5)
  const track: { tick: number; site: V3; weight: number }[] = []
  // The shutter can hold a source exposure for several ticks. Price the
  // time obscured on both legs, not the number of recorded presentations.
  for (let i = history.findLastIndex(s => s.tick <= cut); i < history.length; i++) {
    const tick = Math.max(cut, history[i].tick)
    if (tick >= last) break
    const until = Math.min(last, history[i + 1]?.tick ?? last)
    const k = (tick * 6) % f.positions.length + f.slot
    const site = v3(f.positions[k], f.positions[k + 1], f.positions[k + 2])
    floor = Math.min(floor, site.y)
    track.push({ tick, site, weight: 9 * (until - tick) / (last - cut) })
  }
  // Cull whole roofs once before tracing the bank of views. For a high
  // exchange, even the lowest ray clears most of the original district.
  if (solo) floor = Math.min(floor, spill?.y ?? Infinity)
  const roofs = lots.filter(b => b.baseY + b.floors * STOREY + 4 > floor)
  const eye = v3()
  // Keep open profiles at shoulder height unless the skyline or a moving
  // head closes the view. Test both fold and release, not just the arc.
  const heights = solo ? [-12, -3, 12, 31, 54] : [4, -7, 19, 42]
  const pans = solo ? [0.72, 0.46, 0.96, 0.2, 1.18] : [0.48, 0.23, 0.74]
  let extent = radius
  function include(at?: V3): void {
    if (at) extent = Math.max(extent, Math.hypot(at.x - center.x, at.z - center.z))
  }
  for (const pan of pans) extent = Math.max(extent, Math.hypot(radius, span * (pan - 0.5)))
  for (const p of probes) {
    include(p.site)
    include(p.wrist)
    include(p.face)
  }
  for (const p of track) include(p.site)
  include(spill)
  include(reaction)
  const grove = new FlightCover(history, cut, end, center, extent + 4)
  const wall = solo && arrival.y > 0 ? FlightCover.structure(history, last, arrival) : undefined
  let best = Infinity
  // Where both streets are walled in, also try a high jib closer to
  // the line of travel. Keep the launch in profile and one fixed mount.
  for (let level = 0; level <= heights.length; level++) {
    const jib = level === heights.length
    for (const sign of [-1, 1]) {
      const offset = sign * (jib ? radius / 3 : radius)
      for (const pan of pans) {
        const grade = lerp(from.y, to.y, pan)
        const height = jib ? Math.max(from.y, to.y) + radius - grade : heights[level]
        set(eye, from.x + dx * pan + offset * c, Math.max(14, grade + height), from.z + dz * pan + offset * s)
        let cost = Math.abs(height - heights[0]) * 0.033 + Math.abs(pan - pans[0])
        if (spill) cost += 1.5 * profile(eye, arrival, spill)
        if (cost >= best) continue
        // Foreshortening alone eliminates most perches before any
        // silhouette or parcel intersections are needed.
        for (const p of probes) {
          if (p.wrist) cost += p.weight * 0.6 * profile(eye, p.site, p.wrist)
          if (p.face) cost += p.weight * (solo ? 1.2 : 0.14) * profile(eye, p.site, p.face)
          if (cost >= best) break
        }
        // The perch is locked through the runout. A loose crown can
        // occupy it for just one exposure, long after the landing.
        if (cost >= best || covered(roofs, eye, eye, 4) || grove.blocks(eye, eye, cut, end, 3)) continue
        if (spill && (covered(roofs, eye, spill, 2) || grove.blocks(eye, spill, last, end))) cost += 5
        if (reaction && grove.blocks(eye, reaction, last, end)) cost += 3
        for (const p of probes) {
          const { site, pose, weight, wrist, face } = p
          // A ray ending *on* the struck girder is not a blocked ray.
          // Still reject an intervening bay or the back of the same lot.
          const contact = solo && p.tick === last
          const reach = contact ? 1 - 3 / distance(eye, site) : 0.965
          const at = p.tick === first ? cut : p.tick
          // Keep the strike distinct from its aftermath: a falling tree
          // can land on the hit seconds later without masking the blow.
          // Separate the approached facade from intervening lots. A
          // broad original lot can enclose the hit from every bearing.
          const far = contact && wall ? Math.max(0, 1 - 18 / distance(eye, site)) : reach
          const hidden = covered(roofs, eye, site, contact ? 0.25 : 1.2, far) ||
            contact && wall?.blocks(eye, site, last, last, 0.18, reach) ||
            grove.blocks(eye, site, at, p.tick, contact ? 0.25 : 0.7, reach)
          const key = p.tick === first || p.tick === touch || p.tick === turn || p.tick === release || p.tick === last
          cost += weight * (hidden ? key ? 7 : 3 : blocked(pose, eye, site))
          if (contact && !hidden) {
            // A grazing shot over a roof can still lose the ground hit
            // behind its parapet. Prefer clearance, but keep a strike on
            // the edge of the struck lot eligible when there is no gap.
            if (covered(roofs, eye, site, 2, reach)) cost += 2
            if (grove.blocks(eye, site, last, end, 0.25, reach)) cost += 5
          }
          if (wrist) cost += weight * (covered(roofs, eye, wrist, 1.2) ||
            grove.blocks(eye, wrist, at, p.tick) ? 2 : 0.7 * blocked(pose, eye, wrist))
          if (face) cost += weight * (covered(roofs, eye, face) ||
            grove.blocks(eye, face, at, p.tick) ? 1 : 0.35 * blocked(pose, eye, face))
          if (cost >= best) break
        }
        // A clear launch and impact do not guarantee a clear crossing.
        // Check the intervening exposed payload positions on both legs.
        if (cost < best) {
          for (const { tick, site, weight } of track) {
            if (grove.blocks(eye, site, tick, tick, 0.7, 0.965) || covered(roofs, eye, site, 1.2)) cost += weight
            if (cost >= best) break
          }
        }
        if (cost < best) {
          copy(eye, out)
          best = cost
        }
      }
    }
  }
  if (best === Infinity) {
    // Dense high-rise canyon. Preserve the line of travel above the roofs.
    let roof = grove.top
    for (const b of lots) roof = Math.max(roof, b.baseY + b.floors * STOREY)
    set(out, from.x + dx * 0.5 + radius * c, roof + 6, from.z + dz * 0.5 + radius * s)
  }
  // On a long solo throw, a fixed perch can have a clear grip and
  // landing yet lose the projectile for the entire middle of the flight.
  // Work on the recorded exposures, not the current (wrecked) street.
  let second: FlightLens['second']
  if (solo && first === f.launch && span >= 38 && last - first >= 44 && best >= 3) {
    const stop = first + Math.round(0.76 * (last - first))
    const a = v3(), b = v3()
    const gap = clamp(span * 0.19, 16, 28) + narrow * 5
    const reach = clamp(span * 0.45, 34, 51) + 9 * narrow
    const pose = track.map(p => exposure(history, p.tick))
    const hit = distance(from, arrival)
    const wrist = probes[0].wrist!, face = probes[0].face!, startPose = probes[0].pose
    const joint = lerp3(from, face, 0.55)
    function dark(e: V3, site: V3, at: number, until: number, edge: number): boolean {
      const r = distance(e, site)
      return r < 13 || covered(roofs, e, site, edge, 1 - 3 / r) ||
        grove.blocks(e, site, at, until, 0.48, 1 - 3 / r)
    }
    function arrivalCost(sign: number, pan: number, radius: number, lift: number): number {
      set(b, from.x + dx * pan + sign * radius * c, Math.max(14, arrival.y + lift), from.z + dz * pan + sign * radius * s)
      if (covered(roofs, b, b, 3.25) || grove.blocks(b, b, stop, end, 2.5) ||
          dark(b, arrival, last, Math.min(last + 5, end), 0.25) || blocked(landing, b, arrival) > 0.65 ||
          wall?.blocks(b, arrival, last, last, 0.18, 1 - 3 / distance(b, arrival)) ||
          spill && dark(b, spill, last, end, 0.5)) return Infinity
      const r = distance(b, arrival)
      const tilt = Math.abs(b.y - arrival.y) / r
      // Clear the parapet as well as the nominal storey. Stop short
      // of the landing lot: the impact itself may be inside its footprint.
      const rim = covered(roofs, b, arrival, 2.25, 1 - 6 / r) ? 4 : 0
      const lane = grove.blocks(b, arrival, last, Math.min(end, last + 16), 1.25, 1 - 5 / r) ? 2 : 0
      return rim + lane + 0.029 * r + 2.6 * tilt * tilt + 1.2 * Math.abs(pan - 0.79) + (spill ? profile(b, arrival, spill) : 0)
    }
    function launchCost(sign: number, pan: number, radius: number, lift: number): number {
      set(a, from.x + dx * pan + sign * radius * c, Math.max(14, from.y + lift), from.z + dz * pan + sign * radius * s)
      if (covered(roofs, a, a, 3.25) || grove.blocks(a, a, cut, first, 2.5) ||
          dark(a, from, cut, first, 0.86) || dark(a, face, cut, first, 0.6) || dark(a, wrist, cut, first, 0.6))
        return Infinity
      // A clear line to the hand is no use if keeping the face on
      // screen would put the hand outside a portrait frame.
      const opening = Math.max(fit(a, joint, face, 8, aspect), fit(a, joint, from, 5, aspect))
      const overflow = Math.max(0, opening - (0.57 + narrow * 0.29))
      return 0.015 * distance(a, from) + Math.abs(lift) / hit + 0.9 * profile(a, from, face) +
        0.64 * profile(a, from, wrist) + 0.6 * blocked(startPose, a, face) + 4 * overflow
    }
    // Two stationary operators stay on the same side of the travel
    // line. Cut only between actual exposures, never within a held one.
    function sight(e: V3, i: number): number {
      const { tick, site, weight } = track[i]
      const until = (track[i + 1]?.tick ?? last) - 1
      if (dark(e, site, tick, until, 0.86)) return Infinity
      const actor = blocked(pose[i], e, site)
      const r = distance(e, site)
      return actor > 0.65 ? Infinity : weight * (0.003 * r + 0.19 * actor + 0.55 * ((e.y - site.y) / r) ** 2 +
        0.08 * Math.max(0, 26 - r))
    }
    const releaseEye = v3(), landingEye = v3()
    let low = Infinity
    for (const sign of [1, -1]) {
      const right = new Float64Array(track.length).fill(Infinity)
      const positions: V3[] = []
      for (const pan of [0.75, 0.8, 0.68, 0.94, 1.1]) {
        for (const offset of [gap, gap + 4, gap + 12, gap + 22]) {
          for (const height of [gap + 8, gap + 13, gap + 18]) {
            let cost = arrivalCost(sign, pan, offset, height)
            if (cost >= low) continue
            for (let i = track.length - 1; i >= 1; i--) {
              const t = track[i].tick
              if (t < first + (last - first) * 0.43) break
              cost += sight(b, i)
              if (cost >= low || grove.blocks(b, b, t, (track[i + 1]?.tick ?? last) - 1, 2.5)) break
              if (cost < right[i] && t <= stop) {
                right[i] = cost
                copy(b, positions[i] ??= v3())
              }
            }
          }
        }
      }
      if (!positions.length) continue
      for (const pan of [0.24, 0.05, 0.4, 0.7, 0.95]) {
        // Try a long lens through the far end of the street when neither
        // cross-street operator can see all the way to the handoff.
        const near = clamp(span * 0.15, 13, 23)
        const laterals = pan > 0.5 ? [near, near + 5, near + 14] : [reach, reach - 8, reach + 12]
        for (const offset of laterals) {
          for (const height of [-4, 0.18 * span, 0.33 * span, 0.47 * span]) {
            let cost = launchCost(sign, pan, offset, height)
            if (cost >= low) continue
            for (let i = 0; i + 1 < positions.length; i++) {
              const t = track[i + 1].tick
              cost += sight(a, i)
              if (cost >= low || grove.blocks(a, a, track[i].tick, t - 1, 2.5)) break
              if (cost + right[i + 1] >= low) continue
              const score = cost + right[i + 1] + 1.4 * Math.abs((t - first) / (last - first) - 0.61)
              if (score >= low) continue
              low = score
              copy(a, releaseEye)
              copy(positions[i + 1], landingEye)
              second = { eye: landingEye, tick: t }
            }
          }
        }
      }
    }
    if (second) copy(releaseEye, out)
  }
  const target = f.caught === undefined ? from : to
  // The subject is on the last exposed plate, not at the leading
  // simulation tick. Keep one continuous pan through held exposures.
  let lead = 3
  let glass = clamp((17 + narrow * 7) / distance(out, target), 0.22, 0.34 + narrow * 0.11)
  if (second) {
    let held = 0
    for (let i = 0; i < track.length; i++) {
      const dt = (track[i + 1]?.tick ?? last) - track[i].tick
      held += dt * (dt - 1)
    }
    lead = 1.4 - 1.5 * narrow - 0.5 * held / (last - cut)
    glass = Math.max(glass, 0.235 + 0.26 * narrow)
  }
  const aim = v3()
  let launchFace = first === f.launch ? probes[0].face : undefined
  let catchAim: V3 | undefined
  let catchLens = glass
  if (receiver && wristAtTouch) {
    catchAim = lerp3(wristAtTouch, receiver, 0.78 - 0.24 * narrow)
    lerp3(location(f, touch, aim), catchAim, 0.38, aim)
    catchLens = Math.max(glass, fit(out, aim, wristAtTouch, 5, aspect),
      Math.min(0.36, fit(out, aim, receiver, 11, aspect)))
  }
  let returnLens = glass
  if (returnFace && returnAim) {
    const outgoing = location(f, release, v3())
    lerp3(outgoing, returnAim, 0.39, aim)
    returnLens = Math.max(glass, fit(out, aim, outgoing, 5, aspect),
      Math.min(0.38, fit(out, aim, returnFace, 9, aspect)))
  }
  // Through a reversal the hand travels back across the face before
  // accelerating away again. Size one continuous hold for that whole
  // sweep, not just the two end poses. Preserve the fixed axis and the
  // tighter, independent reaction lens once the slab is clear.
  if (catchAim && returnAim) {
    let hold = Math.max(catchLens, returnLens)
    for (const p of probes) {
      if (!p.receiving || p.tick < touch) continue
      const rest = p.tick < (turn + release) / 2 ? catchAim : returnAim
      lerp3(p.site, rest, 0.38, aim)
      hold = Math.max(hold, fit(out, aim, p.site, 4, aspect),
        fit(out, aim, p.wrist!, 5, aspect), fit(out, aim, p.face!, 9, aspect))
    }
    catchLens = returnLens = Math.min(hold, 0.47 + narrow * 0.16)
  }
  let launchLens = glass, launchPull = 0.42
  if (launchFace && solo) {
    // The pan leads the cargo, not the head. Compose for the crown and
    // shoulder a few ticks *after* release, when the two pull apart.
    const beat = Math.min(last, first + 6)
    const follow = exposure(history, beat)
    const face = marker(follow, HEAD)
    const departure = location(f, Math.min(last, beat + 3), v3())
    launchFace = lerp3(from, face, 1.32)
    launchFace.y += 4
    const hold = 1 - smoothstep(-4, clamp(last - first - 8, 14, 36), beat - first)
    lerp3(departure, launchFace, 0.42 * hold, aim)
    if (spill) lerp3(aim, spill, 0.55 * smoothstep(last - 38, last - 2, beat), aim)
    const frame = Math.max(fit(out, aim, face, 11, aspect), fit(out, aim, departure, 7, aspect),
      fit(out, aim, marker(follow, 3 * 4), 8, aspect))
    launchLens = glass + Math.max(0, frame - glass) / hold
    lerp3(from, launchFace, 0.42, aim)
    launchLens = Math.max(launchLens, fit(out, aim, probes[0].face!, 11, aspect),
      fit(out, aim, from, 7, aspect), fit(out, aim, probes[0].wrist!, 6, aspect))
    if (second && narrow > 0) {
      // Use one pan weight for the entire shot. Check both ends of
      // each hold against the *exposed* slab, not the leading wrist.
      // If the street forces an oblique view, favour the payload.
      const settle = clamp(last - first - 8, 14, 36)
      const aperture = Math.min(launchLens, 0.57 + narrow * 0.29)
      const follow = v3()
      for (let i = 0; i < track.length; i++) {
        const { tick, site } = track[i]
        if (tick >= second.tick || tick >= first + settle) break
        const until = Math.min(first + settle, track[i + 1]?.tick ?? last)
        for (let t = tick; t < until; t += Math.max(1, until - tick - 1)) {
          const strength = 1 - smoothstep(first - 4, first + settle, t)
          const frame = lerp(glass, aperture, strength)
          flightGuide(f, start, t, lead, follow)
          lerp3(follow, launchFace, launchPull * strength, aim)
          if (fit(out, aim, site, 3, aspect) <= frame) continue
          let left = 0, right = launchPull
          for (let pass = 0; pass < 5; pass++) {
            const mid = (left + right) * 0.5
            lerp3(follow, launchFace, mid * strength, aim)
            if (fit(out, aim, site, 3, aspect) <= frame) left = mid
            else right = mid
          }
          launchPull = left
        }
      }
    }
  } else if (launchFace) {
    lerp3(from, launchFace, 0.42, aim)
    launchLens = Math.max(glass, fit(out, aim, from, 4, aspect), fit(out, aim, launchFace, 8, aspect))
  }
  let endLens = glass
  if (spill) {
    lerp3(arrival, spill, 0.55, aim)
    const landingEye = second?.eye ?? out
    endLens = Math.max(glass, fit(landingEye, aim, arrival, 9, aspect), fit(landingEye, aim, spill, 12, aspect))
  } else if (reaction && head) {
    lerp3(arrival, reaction, 0.55, aim)
    endLens = Math.max(glass, fit(out, aim, arrival, 5, aspect), fit(out, aim, head, 10, aspect),
      fit(out, aim, reaction, 10, aspect))
  }
  return { glass, lead, second, launchFace, launchPull, launchLens: Math.min(launchLens, solo ? 0.57 + narrow * 0.29 : 0.49 + narrow * 0.12),
    catchAim, catchLens: returnAim ? catchLens : Math.min(catchLens, 0.4 + narrow * 0.11),
    returnAim, returnLens: catchAim ? returnLens : Math.min(returnLens, 0.43 + narrow * 0.11),
    reaction: spill ?? reaction, endLens: Math.min(endLens, 0.59 + narrow * 0.13) }
}
