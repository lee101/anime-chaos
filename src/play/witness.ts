import {
  angleDelta,
  clamp,
  copy,
  DEG,
  forward,
  lerp,
  madd,
  quat,
  saturate,
  set,
  smoothstep,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { crossings, railX } from '../city/freight-line'
import { Bone } from '../core/rig'
import { INSTANCE_WORDS, Material } from '../core/scene'
import type { CameraFrame, IndexedMesh, SkinPose, TerrainGrid } from '../core/scene'
import { BAY, STEP, STOREY, waterLevel } from '../core/world'
import type { SoundCue } from '../core/world'
import { specs, Vehicle } from '../sim/cars'
import { hull, type Volume } from '../sim/hulls'
import type { RailWreck } from '../sim/rail-wreck'
import { covered, location, type Trajectory } from './flight-view'
import type { Footage } from './footage'
import type { Slice } from './slice'

type Sample = Footage['history'][number]
interface Reel {
  start: number
  peak: number
  end: number
  history: Footage['history']
  positions: Float32Array
  flight?: Omit<Trajectory, 'finish'> & { finish?: number }
  wreck?: RailWreck
  linked?: RailWreck
  site?: V3
  strike?: boolean
  cues: readonly { tick: number; cue: SoundCue; at: V3; gain: number }[]
}

const EYE = 1.66
const REACH = 102
const MAX_LENS = 76 * DEG
// Preserve quarter-metre parapets on the lower decks, then whole metres
// up the skyline. Taller than this is already well above either fighter.
const LOW_ROOF = 32
const LANDING = 29
// A low bit for an unsafe seat; the remaining bits mark which parts of
// the cut have tall traffic in front of it. The safety veto is never timed.
const UNSAFE = 1

// A resize can reuse the swept footprints of exactly this cut. Don't
// retain exposures, their pages or the pose track. A new recording, even
// one reusing the same plate buffers, has different sample identities.
const coverage = new WeakMap<TerrainGrid, {
  first: WeakRef<Sample>
  last: WeakRef<Sample>
  start: number
  peak: number
  end: number
  release: number
  x: number
  z: number
  raised: boolean
  roof: Uint8Array
  unsafe: Uint8Array
  near: Uint8Array
}>()

// A custom mesh can use the scale of one part as its datum, e.g. a
// tractor's cab with the tank extending well past the nominal unit box.
const extents = new WeakMap<IndexedMesh, V3>()
function meshSize(mesh: IndexedMesh): V3 {
  const known = extents.get(mesh)
  if (known) return known
  const { data: d, count, stride } = mesh
  let x = 0, y = 0, z = 0
  for (let i = 0; i < count * stride; i += stride) {
    x = Math.max(x, Math.abs(d[i]))
    y = Math.max(y, Math.abs(d[i + 1]))
    z = Math.max(z, Math.abs(d[i + 2]))
  }
  const size = v3(x, y, z)
  extents.set(mesh, size)
  return size
}

// A reel's moving landmarks are in world space, not at the ground pivots.
// In particular Caldera's head can be 30 m ahead of its pivot and its back
// can be considerably higher than its head. Keep every sphere as a potential
// blocker, but judge readability mostly by the face, trunk and bracing limbs.
class Body {
  readonly face = v3()
  readonly top = v3()
  readonly points: Float32Array
  x = 0
  z = 0
  weight = 0
  head = -1
  faceVisible = 0
  chest = -1
  radius = 0

  constructor(n: number) {
    // World XYZ, radius, weight; scratch screen XY, projected radius, depth.
    this.points = new Float32Array(9 * n)
  }

  add(i: number, x: number, y: number, z: number, v: Volume): void {
    const r = v.radius
    const face = v.bone === Bone.Head && this.head < 0
    if (face) {
      set(this.face, x, y, z)
      this.head = i
    }
    if (y + r > this.top.y) set(this.top, x, y + r, z)
    const weight = face ? 3 : v.braced ? Math.min(1.5, r * 0.16) : 0
    this.weight += weight
    this.radius = Math.max(this.radius, r)
    this.x += x * weight
    this.z += z * weight
    const a = this.points
    a[i] = x
    a[i + 1] = y
    a[i + 2] = z
    a[i + 3] = r
    if (v.bone === Bone.Chest && (this.chest < 0 || r > a[this.chest + 3])) this.chest = i
    a[i + 4] = weight
  }
}

interface Discharge {
  origin: V3
  end: V3
}

function discharge(sample: Sample): Discharge | undefined {
  const { beams } = sample.state
  const d = beams.data
  for (let i = 0; i < beams.count * beams.stride; i += beams.stride) {
    // Ignore tracers, sparks and point flares.
    if (d[i + 3] < 2 || d[i + 7] < 1 ||
        (d[i] - d[i + 4]) ** 2 + (d[i + 1] - d[i + 5]) ** 2 + (d[i + 2] - d[i + 6]) ** 2 < 12 ** 2) continue
    return { origin: v3(d[i], d[i + 1], d[i + 2]), end: v3(d[i + 4], d[i + 5], d[i + 6]) }
  }
}

interface View {
  tick: number
  actor: Body
  rival?: Body
  payload?: V3
  incoming?: V3
  beam?: Discharge
  sample: Sample
  follow: number
  yaw: number
  tilt: number
}

// Temporary street survey, only on selecting this angle. Conservatively project
// the *recorded* city onto terrain posts. A roof overhang closes a position,
// but an already demolished tower doesn't. Never seek the particle player.
class Survey {
  private readonly roof: Uint8Array
  private readonly unsafe: Uint8Array
  private readonly near: Uint8Array
  readonly views: View[] = []
  readonly cx: number
  readonly cz: number
  readonly site?: V3
  readonly wreck?: RailWreck
  readonly linked?: RailWreck
  readonly release: number
  readonly wrist: number
  readonly arc?: V3
  readonly wall?: V3
  readonly turn?: V3
  readonly counter?: V3
  readonly crossing?: V3
  readonly approach?: V3
  readonly terminal?: V3
  readonly catchWrist: number
  readonly lock: boolean
  beam?: Discharge
  private readonly raised: boolean
  private readonly cached: boolean

  constructor(
    private readonly g: TerrainGrid,
    private readonly w: Slice,
    private readonly reel: Reel,
  ) {
    const { history, start, peak, end, positions: p, site } = reel
    const k = (peak % (p.length / 6)) * 6
    const x = p[k],
      z = p[k + 2]
    const distance = site ? Math.hypot(site.x - x, site.z - z) : Infinity
    // A failure across the basin can still share a frame with its cause.
    // Survey the side streets between them, biased towards the falling mass.
    if (reel.wreck) {
      // The live train can have parted again by the end of the recording.
      // Keep the marked wagon, not the last wagon or the player's position.
      this.wreck = reel.wreck
      this.site = reel.wreck.at
      if (reel.linked && reel.linked.tick <= end) this.linked = reel.linked
    } else if (!w.rival && site && (reel.strike || reel.flight || distance < 2 * REACH)) this.site = site
    const follow = this.wreck ? 1 : reel.strike ? 1 - Math.min(0.35, 24 / distance) : 0.6
    this.cx = this.site ? lerp(x, this.site.x, follow) : w.rival ? (x + p[k + 3]) / 2 : x
    this.cz = this.site ? lerp(z, this.site.z, follow) : w.rival ? (z + p[k + 5]) / 2 : z
    this.raised = !!(this.site || w.rival)
    const opening = history.findLast(s => s.tick <= start)!
    const last = history.findLast(s => s.tick <= end)!
    // For a contested return stroke the two faces are not the two ends
    // of the action. Use the recorded trunk, not a live lightning target.
    if (w.rival && !this.wreck) {
      const { lightning, beams } = history.findLast(s => s.tick <= peak)!.state
      if (lightning) {
        const d = beams.data
        let width = 0
        for (let i = 0; i < beams.count * beams.stride; i += beams.stride) {
          if (d[i + 3] <= width || (d[i + 4] - x) ** 2 + (d[i + 6] - z) ** 2 < REACH ** 2) continue
          this.arc = v3(d[i + 4], d[i + 5], d[i + 6])
          width = d[i + 3]
        }
      }
    }
    // A wall impact can win the edit after a throw. Keep the hold and
    // first flight as well as the receiving wall. A solo hurl has its
    // own loaded hand and recorded second-subject track.
    const opponent = w.rival && hull(w.rival.titan)
    const other = opponent && opponent.body.concat(opponent.left, opponent.right, opponent.tail)
    const hold = w.rival?.hold
    const front = w.rival?.front
    this.lock = !!front && front.age >= 6 && peak >= front.start && (front.active || peak === front.end) &&
      !reel.flight && !this.wreck && !this.arc
    const flight = reel.flight && { ...reel.flight, finish: Math.min(end, reel.flight.finish ?? peak) }
    // On a return the slot follows the concrete, not the original hand.
    const caught = flight?.caught ?? -Infinity
    const returned = flight?.returned ?? -Infinity
    const finish = flight?.finish ?? -Infinity
    const guest = flight?.slot === 3 || caught !== -Infinity
    const release = flight?.launch ?? (!this.wreck && hold && hold.since <= hold.throwTick && hold.throwTick >= start &&
      (peak === hold.throwTick || (peak === w.rival?.wallTick && hold.throwTick <= peak))
      ? hold.throwTick : -Infinity)
    this.release = release
    const mid = (Math.max(start, release) + (flight?.caught ?? finish)) / 2
    const outbound = (returned + finish) / 2
    const cradled = (caught + (flight?.returned ?? finish)) / 2
    if (flight) {
      if (caught >= start) this.turn = location(flight, caught, v3())
      this.crossing = location(flight, Math.round(mid), v3())
      this.terminal = location(flight, finish, v3())
      if (!w.rival) this.approach = location(flight, Math.round(lerp(mid, finish, 0.68)), v3())
    }
    this.catchWrist = caught >= start ? 9 * w.pilot!.volumes.findIndex(v => v.bone === w.hurl!.claw) : -1
    // A second, independently recorded slab can land before the selected
    // highlight. Require a completed throw overlapping the same flight.
    const otherHurl = w.rival && (guest ? w.hurl : w.rival.hurl)
    let incoming: Trajectory | undefined
    if (flight && caught === -Infinity && otherHurl && otherHurl.throwTick >= start && otherHurl.throwTick < finish &&
        otherHurl.impactTick > Math.max(release, otherHurl.throwTick) && otherHurl.impactTick <= end) {
      incoming = {
        positions: flight.positions, slot: guest ? 0 : 3,
        launch: otherHurl.throwTick, finish: otherHurl.impactTick,
      }
      this.counter = location(incoming, incoming.finish, v3())
    }
    const wall = !flight && !this.wreck && peak === w.rival?.wallTick
    if (wall) this.wall = reel.cues.find(c => c.tick === peak && c.cue === 'wall')?.at
    const claw = flight ? (guest ? w.rival!.hurl : w.hurl!).claw : hold?.claw
    const carrier = guest ? other! : w.pilot!.volumes
    this.wrist = release >= start ? 9 * carrier.findIndex(v => v.bone === claw) : -1
    const map = coverage.get(g)
    this.cached = !!map && map.first.deref() === opening && map.last.deref() === last &&
      map.start === start && map.end === end && map.peak === peak && map.release === release &&
      map.raised === this.raised && map.x === this.cx && map.z === this.cz
    if (this.cached) {
      this.roof = map!.roof
      this.unsafe = map!.unsafe
      this.near = map!.near
    } else {
      this.roof = new Uint8Array(g.heights.length)
      this.unsafe = new Uint8Array(g.heights.length)
      this.near = new Uint8Array(g.heights.length)
      // Avoid courtyards, missing floors and the hinges of bridges.
      for (const b of w.catalog) {
        const c = Math.abs(Math.cos(b.yaw)) * BAY * 0.5
        const s = Math.abs(Math.sin(b.yaw)) * BAY * 0.5
        this.exclude(b.x, b.z, c * b.baysX + s * b.baysZ, s * b.baysX + c * b.baysZ)
      }
    }
    // Bound the number of city passes independently of capture rate.
    // Include the load and release, not just the marked tick.
    let previous: View | undefined
    let sampledBeam = false
    const interval = Math.ceil((end - start) / 6)
    for (let i = 0; i < history.length; i++) {
      const sample = history[i]
      if (sample.tick > end) break
      const next = history[i + 1]?.tick ?? Infinity
      if (next <= start) continue
      const d = sample.tick - peak
      // A brief shot may start and finish between ordinary survey keys.
      // Reserve at most one extra exposure; identify its emitter below.
      const streak = !this.raised && !sampledBeam && sample.state.beams.count ? discharge(sample) : undefined
      if (streak) sampledBeam = true
      const key =
        !previous || !!streak ||
        next > end ||
        sample.tick - previous.sample.tick >= interval ||
        (d <= 0 && next > peak) ||
        (d <= -24 && next > peak - 24) ||
        (d <= 24 && next > peak + 24) ||
        (d <= 54 && next > peak + 54) ||
        (sample.tick <= mid && next > mid) ||
        (flight?.touch !== undefined && sample.tick <= flight.touch && next > flight.touch) ||
        (this.linked && sample.tick <= this.linked.tick && next > this.linked.tick) ||
        (sample.tick <= caught && next > caught) ||
        (sample.tick <= cradled && next > cradled) ||
        (sample.tick <= returned && next > returned) ||
        (sample.tick <= outbound && next > outbound) ||
        (sample.tick <= finish && next > finish) ||
        (incoming && ((sample.tick <= incoming.launch && next > incoming.launch) ||
          (sample.tick <= incoming.finish && next > incoming.finish))) ||
        (sample.tick <= release + 8 && next > release - 24 &&
          Math.ceil((sample.tick - release) / 8) !== Math.ceil((next - release) / 8))
      if (!key && this.cached) continue
      const { skin, rival, spout } = sample.state
      const actor = this.pose(skin!, w.pilot!.volumes, key, guest ? previous?.rival : previous?.actor)
      const second = rival && other ? this.pose(rival, other, key, guest ? previous?.actor : previous?.rival) : undefined
      if (!this.cached && spout && spout.speed > 0) {
        const r = spout.radius * 1.6 / g.step
        this.stamp((spout.x - g.x) / g.step, (spout.z - g.z) / g.step, r, r, 255, this.near)
      }
      if (!actor) continue
      const tick = Math.max(start, sample.tick)
      let payload: V3 | undefined
      if (flight && next > release && tick <= finish) {
        if (next > finish && this.terminal) payload = this.terminal
        else if (tick <= caught && next > caught) payload = this.turn
        else payload = location(flight, tick <= returned && next > returned ? returned : tick, v3())
      }
      let beam = !this.raised ? streak ?? discharge(sample) : undefined
      if (beam) {
        const { origin } = beam, { face } = actor
        if ((origin.x - face.x) ** 2 + (origin.y - face.y) ** 2 + (origin.z - face.z) ** 2 > 14 ** 2)
          beam = undefined
        else this.beam ??= beam
      }
      this.views.push({
        tick,
        actor: guest ? second! : actor,
        rival: guest ? actor : second,
        payload,
        incoming: incoming && next > incoming.launch && tick <= incoming.finish
          ? next > incoming.finish ? this.counter : location(incoming, tick, v3())
          : undefined,
        beam,
        sample,
        // If the event won't fit beside the titan, turn towards it
        // during the windup and settle before the first impact.
        follow: wall ? smoothstep(48, 12, Math.abs(d)) :
          this.site ? smoothstep(0, 1, (sample.tick - start + 30) / Math.max(1, peak - start)) : 0,
        yaw: 0,
        tilt: 0,
      })
      previous = this.views[this.views.length - 1]
    }
  }

  // Traffic is re-bodied for the replay camera. Protect its whole
  // footprint at every exposure, independent of the original LOD.
  private traffic(reach: number): void {
    const { history, start, end } = this.reel
    const car = {
      type: Vehicle.Sedan, position: v3(), rotation: quat(), height: 0, paint: 0,
      wheel: 0, curvature: 0, dive: 0, dust: 0, stage: 0, scorch: 0, buckle: 0,
      struckSide: 0, brake: false, parked: false, wet: false, revision: 0,
    }
    const { x: left, z: front, step } = this.g
    const ceiling = this.raised ? LANDING + 5 : 12
    reach += 24 // foreground fan plus the longest vehicle's half diagonal
    const scale = 1 / step
    for (let i = 0; i < history.length; i++) {
      const { cars, tick } = history[i]
      if (tick > end) break
      if (!cars || (i + 1 < history.length && history[i + 1].tick <= start)) continue
      const phase = 2 << Math.floor((Math.max(start, tick) - start) * 7 / (end - start + 1))
      for (let j = 0; j < cars.count; j++) {
        if (!cars.near(j, this.cx, this.cz, reach)) continue
        cars.read(j, car)
        const { x, y, z } = car.position
        if (y > ceiling || (x - this.cx) ** 2 + (z - this.cz) ** 2 > reach * reach) continue
        const shape = specs[car.type]
        const q = car.rotation
        const a = shape.width * 0.5, b = shape.height * 0.5, c = shape.length * 0.5
        const dx =
          Math.abs(1 - 2 * (q.y * q.y + q.z * q.z)) * a +
          2 * (Math.abs(q.x * q.y - q.z * q.w) * b + Math.abs(q.x * q.z + q.y * q.w) * c)
        const dz =
          Math.abs(1 - 2 * (q.x * q.x + q.y * q.y)) * c +
          2 * (Math.abs(q.x * q.z - q.y * q.w) * a + Math.abs(q.y * q.z + q.x * q.w) * b)
        const dy =
          Math.abs(1 - 2 * (q.x * q.x + q.z * q.z)) * b +
          2 * (Math.abs(q.x * q.y + q.z * q.w) * a + Math.abs(q.y * q.z - q.x * q.w) * c)
        const top = y + dy
        if (y - dy < 8) this.exclude(x, z, dx + 1.3, dz + 1.3, top > 2.2 ? UNSAFE | phase : UNSAFE)
        if (top < EYE) continue
        const u = (x - left) * scale, v = (z - front) * scale
        const height = top < LOW_ROOF ? Math.ceil(top * 4) : Math.ceil(top) + 3 * LOW_ROOF
        this.stamp(u, v, dx * scale, dz * scale, height, this.roof)
        if (top <= 2.2) continue
        this.stamp(u, v, dx * scale + 0.5, dz * scale + 0.5, Math.ceil(top), this.near)
      }
    }
  }

  city(reach: number, impact: View): void {
    if (reach === REACH && this.cached) return
    if (reach !== REACH) coverage.delete(this.g)
    this.traffic(reach)
    // The large district pages often get a new revision for a single
    // toppled prop. Bound the standing survey to opening, hit and aftermath;
    // still check moving traffic and debris throughout the take.
    let previous: Sample | undefined
    for (const view of this.views) {
      const { sample } = view
      const moving = sample.pages[0]
      if (sample !== previous && moving.visible) this.project(moving, reach, sample)
      if (previous && view !== impact && view !== this.views.at(-1)) continue
      // Slice registers the resident exposure immediately after the
      // fleet. Its index closes the run regardless of vehicle detail or
      // make count. The swept car envelopes already cover every take.
      const { cars, crowd } = sample
      for (let j = 1; j < sample.pages.length; j++) {
        if (cars && crowd && j > cars.first && j <= crowd.index) continue
        const page = sample.pages[j]
        const prior = previous?.pages[j]
        if (page.visible && page !== prior) this.project(page, reach, undefined, prior)
      }
      previous = sample
    }
    if (reach === REACH) {
      const { start, peak, end } = this.reel
      coverage.set(this.g, {
        first: new WeakRef(this.views[0].sample), last: new WeakRef(this.views[this.views.length - 1].sample),
        start, peak, end, release: this.release, x: this.cx, z: this.cz, raised: this.raised,
        roof: this.roof, near: this.near, unsafe: this.unsafe,
      })
    }
  }

  // The drifting tail and a fighter falling across the kerb are not part
  // of the instance stream. Use the actual skin transforms at every exposure.
  private pose(pose: SkinPose, volumes: readonly Volume[], key: boolean, previous?: Body): Body | undefined {
    const m = pose.matrices
    const body = key ? new Body(volumes.length) : undefined
    for (let j = 0; j < volumes.length; j++) {
      const v = volumes[j]
      const i = v.bone * 16
      const { x, y, z } = v.rest
      const h = m[i + 1] * x + m[i + 5] * y + m[i + 9] * z + m[i + 13]
      if (!body && h - v.radius > 10) continue
      const a = m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12]
      const b = m[i + 2] * x + m[i + 6] * y + m[i + 10] * z + m[i + 14]
      body?.add(j * 9, a, h, b, v)
      if (this.cached || h - v.radius > 10) continue
      // All seats already exclude the trunk of every key pose. Only mark
      // a swept box if even its furthest corner could leave that clearance.
      const r = v.radius + 4
      if (previous && (Math.abs(a - previous.x) + r) ** 2 + (Math.abs(b - previous.z) + r) ** 2 <
          (this.wrist >= 0 ? 43 : this.raised ? 38 : 26) ** 2) continue
      this.exclude(a, b, r, r)
    }
    if (body) {
      body.x /= body.weight
      body.z /= body.weight
    }
    return body
  }

  private project(
    page: Sample['pages'][number],
    reach: number,
    moving?: Sample,
    prior?: Sample['pages'][number],
  ): void {
    const { count, bounds, mesh } = page
    if (!count) return
    const { cx, cz } = this
    // The furthest corner of the foreground wedge is under 17 m out.
    // Reject whole blocks outside this disc before touching their plates.
    reach += 17
    if (bounds) {
      const { center, radius } = bounds
      if ((center.x - cx) ** 2 + (center.z - cz) ** 2 > (reach + radius) ** 2) return
      if (!this.raised && !this.beam && !mesh && !moving &&
          this.block(center.x, center.z, !!prior?.visible)) return
    }
    // Sparse exposures share an immutable key. The union of the two
    // sorted edit runs includes reversions to that key, not just new edits.
    // Unchanged rows already contributed their entire footprint.
    const size = mesh && meshSize(mesh)
    const ax = size?.x ?? 0.5, ay = size?.y ?? 0.5, az = size?.z ?? 0.5
    const end = count * INSTANCE_WORDS
    if (prior?.visible && prior.base === page.base && prior.mesh === mesh &&
        (prior.bounds === bounds || (prior.bounds && bounds &&
          prior.bounds.center.x === bounds.center.x && prior.bounds.center.z === bounds.center.z &&
          prior.bounds.radius === bounds.radius))) {
      const before = prior.patch, after = page.patch
      if (before === after) return
      // Compare the sorted edits directly. Only materialise the new plate
      // when a row actually moved. A long run of repeated edits on a quay
      // or a grove shouldn't require copying the entire immutable key.
      // A vessel or a moving grove changes thousands of consecutive
      // instances. Feed whole runs through the same loop as the first plate.
      let old = 0, fresh = 0, first = 0, done = 0
      let data: Float32Array | undefined, words: Uint32Array | undefined
      for (;;) {
        const a = before?.[old] ?? Infinity, b = after?.[fresh] ?? Infinity
        const word = Math.min(a, b)
        if (word >= end) break
        if (a <= b) old += 2
        if (b <= a) fresh += 2
        if (word < done || (a === b && before![old - 1] === after![fresh - 1])) continue
        const k = word % INSTANCE_WORDS
        if (k === 3) continue // emissive multiplier
        const i = word - k
        if (done !== i) {
          if (first < done)
            this.raster(data ??= page.data, words ??= page.words, first, done, cx, cz, reach, ax, ay, az, false)
          first = i
        }
        done = i + INSTANCE_WORDS
      }
      if (first < done)
        this.raster(data ?? page.data, words ?? page.words, first, done, cx, cz, reach, ax, ay, az, false)
      return
    }
    // Skip the contiguous run of vehicle trim, already covered by the fleet.
    const { data, words } = page
    const cars = moving?.cars
    let start = 0
    if (cars?.count) {
      this.raster(data, words, 0, cars.start * INSTANCE_WORDS, cx, cz, reach, ax, ay, az, true)
      start = cars.end(cars.count - 1) * INSTANCE_WORDS
    }
    this.raster(data, words, start, end, cx, cz, reach, ax, ay, az, !!moving)
  }

  // From the kerb an intact block's occupied footprint is the obstruction,
  // not every sill and chair inside. Detached floors, firing lanes and
  // elevated angles still require the actual recorded plates.
  private block(x: number, z: number, projected: boolean): boolean {
    for (const b of this.w.catalog) {
      if (b.x !== x || b.z !== z) continue
      if (b.style === 'bridge' || b.style === 'gantry' || b.style === 'silo' ||
          this.w.structures.detachedFraction(b.id) > 0) return false
      if (projected) return true
      const c = Math.abs(Math.cos(b.yaw)) * BAY * 0.5, s = Math.abs(Math.sin(b.yaw)) * BAY * 0.5
      const dx = c * b.baysX + s * b.baysZ + 1, dz = s * b.baysX + c * b.baysZ + 1
      const { step } = this.g
      const u = (x - this.g.x) / step, v = (z - this.g.z) / step
      const h = Math.ceil(b.baseY + STOREY * b.floors)
      this.exclude(x, z, dx + 1.25, dz + 1.25)
      this.stamp(u, v, dx / step + 0.5, dz / step + 0.5, h, this.near)
      this.stamp(u, v, dx / step, dz / step, h < LOW_ROOF ? h * 4 : Math.min(255, h + 3 * LOW_ROOF), this.roof)
      return true
    }
    return false
  }

  private raster(
    d: Float32Array, words: Uint32Array, start: number, end: number,
    cx: number, cz: number, reach: number,
    ax: number, ay: number, az: number, moving: boolean,
  ): void {
    const raised = this.raised
    const ceiling = raised ? LANDING + 5 : 12
    const pad = moving ? 2.5 : 1.25
    const small = moving ? 0.5 : 0
    const { step, x: left, z: front } = this.g
    const scale = 1 / step
    const leafScale = raised ? 0.72 : 0.55
    for (let i = start; i < end; i += INSTANCE_WORDS) {
      const a = d[i + 4] * ax, b = d[i + 5] * ay, c = d[i + 6] * az
      const extent = a + b + c
      if (extent <= 0 || extent < small) continue
      const px = d[i], pz = d[i + 2]
      if ((px - cx) ** 2 + (pz - cz) ** 2 > (reach + extent) ** 2) continue
      const h = d[i + 1]
      const x = d[i + 8], z = d[i + 10]
      // Upright spans dominate the cold street survey. Most need no
      // rotation at all, and railings and trim often miss both height gates.
      let dx = a, dy = b, dz = c
      if (x || z) {
        const y = d[i + 9], w = d[i + 11]
        dy =
          2 * Math.abs(x * y + z * w) * a +
          Math.abs(1 - 2 * (x * x + z * z)) * b +
          2 * Math.abs(y * z - x * w) * c
        if (h + dy < 0.5 || (moving && h - dy > ceiling)) continue
        dx =
          Math.abs(1 - 2 * (y * y + z * z)) * a +
          2 * Math.abs(x * y - z * w) * b +
          2 * Math.abs(x * z + y * w) * c
        dz =
          2 * Math.abs(x * z - y * w) * a +
          2 * Math.abs(y * z + x * w) * b +
          Math.abs(1 - 2 * (x * x + y * y)) * c
      } else {
        if (h + b < 0.5 || (moving && h - b > ceiling)) continue
        const y = d[i + 9]
        if (y) {
          const cos = Math.abs(1 - 2 * y * y), sin = 2 * Math.abs(y * d[i + 11])
          dx = cos * a + sin * c
          dz = sin * a + cos * c
        }
      }
      // Clearance and opacity differ. A passing car needs a safety margin,
      // but that margin mustn't turn into a solid wall across the junction.
      // Sparse crowns and lamp uprights are not opaque from roof to grade.
      const bottom = h - dy, top = h + dy
      if (bottom < 8) this.exclude(px, pz, dx + pad, dz + pad)
      if (top < EYE) continue
      const dense = dx >= 0.24 && dz >= 0.24
      const close = bottom < ceiling && top > 2.2
      if (!dense && !close) continue
      const u = (px - left) * scale, v = (pz - front) * scale
      // Cover the entire cell touched by a stem or a sign. A 13 cm lamp
      // between two terrain posts can otherwise bisect the shot at arm's length.
      if (close) {
        this.stamp(u, v, dx * scale + 0.5, dz * scale + 0.5, Math.min(255, Math.ceil(top)), this.near)
      }
      if (!dense) continue
      const density = ((words[i + 7] >>> 24) & 15) === Material.Leaf ? leafScale : 1
      const height = top < LOW_ROOF ? Math.ceil(top * 4) : Math.min(255, Math.ceil(top) + 3 * LOW_ROOF)
      this.stamp(u, v, dx * scale * density, dz * scale * density, height, this.roof)
    }
  }

  // Street seats lie on even terrain posts. A moving wheel or toe can
  // cover the same rectangle hundreds of times; touch only usable seats,
  // not the higher resolution required for tracing oblique sight lines.
  private exclude(x: number, z: number, dx: number, dz: number, mask = UNSAFE): void {
    const { cols, rows, step, x: left, z: front } = this.g
    const x0 = Math.max(0, 2 * Math.ceil((x - dx - left) / (2 * step)))
    const x1 = Math.min(cols - 1, (x + dx - left) / step)
    if (x0 > x1) return
    const z0 = Math.max(0, 2 * Math.ceil((z - dz - front) / (2 * step)))
    const z1 = Math.min(rows - 1, (z + dz - front) / step)
    for (let row = z0; row <= z1; row += 2) {
      const start = row * cols
      for (let col = x0; col <= x1; col += 2) this.unsafe[start + col] |= mask
    }
  }

  private stamp(u: number, v: number, du: number, dv: number, top: number, field: Uint8Array): void {
    const { cols, rows } = this.g
    const x0 = Math.max(0, Math.ceil(u - du))
    const x1 = Math.min(cols - 1, Math.floor(u + du))
    if (x0 > x1) return
    const z0 = Math.max(0, Math.ceil(v - dv))
    const z1 = Math.min(rows - 1, Math.floor(v + dv))
    // A funnel can sweep thousands of the same posts between keys.
    if (top === 255) {
      for (let row = z0 * cols; row <= z1 * cols; row += cols)
        field.fill(top, row + x0, row + x1 + 1)
      return
    }
    for (let row = z0 * cols; row <= z1 * cols; row += cols) {
      for (let i = row + x0; i <= row + x1; i++) {
        if (top > field[i]) field[i] = top
      }
    }
  }

  // Worst obstruction inside the foreground fan. Keep trees and facades
  // as side framing; protect the approach to the action, not a bare circle.
  obstruction(index: number, eye: V3, sx: number, sz: number, width: number, limit: number): number {
    const { cols, rows, step } = this.g
    // Bound the rotated wedge, not the full square around the camera.
    const i = index % cols, j = Math.floor(index / cols)
    const side = width * 13 + 1.5
    const dx = side * Math.abs(sz), dz = side * Math.abs(sx)
    const left = Math.max(-i, Math.ceil(Math.min(-1.5, sx * 13 - dx) / step))
    const right = Math.min(cols - 1 - i, Math.floor(Math.max(1.5, sx * 13 + dx) / step))
    const startRow = Math.max(-j, Math.ceil(Math.min(-1.5, sz * 13 - dz) / step))
    const end = Math.min(rows - 1 - j, Math.floor(Math.max(1.5, sz * 13 + dz) / step))
    let worst = 0, traffic = 0
    for (let row = startRow; row <= end; row++) {
      const z = row * step
      const start = index + row * cols
      for (let col = left; col <= right; col++) {
        const h = this.near[start + col] - eye.y
        if (h <= 0) continue
        const x = col * step
        const d = x * sx + z * sz
        if (d < 0 || d > 13) continue
        const side = Math.abs(z * sx - x * sz)
        const cut = saturate((width * d + 1.5 - side) / (1 + 0.3 * d))
        const cover = cut * saturate(h / (1 + d * 0.32)) * saturate((14 - d) / 8)
        worst = Math.max(worst, cover)
        if (worst === 1 || worst > limit) return worst
        if (cover > 0.15) traffic |= this.unsafe[start + col] & ~UNSAFE
      }
    }
    // A single crossing can sell the scale. A bus parked in the fan, or
    // a procession of different vehicles, can mask an entire exchange.
    for (; traffic; traffic &= traffic - 1) worst += 0.045
    return Math.min(1, worst)
  }

  safe(i: number): boolean {
    if ((this.unsafe[i] & UNSAFE) || this.roof[i] || this.near[i] === 255) return false
    const { heights, cols } = this.g
    const h = heights[i]
    return (
      h >= -1 &&
      Math.abs(heights[i - 1] - h) <= 0.45 &&
      Math.abs(heights[i + 1] - h) <= 0.45 &&
      Math.abs(heights[i - cols] - h) <= 0.45 &&
      Math.abs(heights[i + cols] - h) <= 0.45
    )
  }

  // A kerb may have no line down the cross street at all. Only use a
  // landing if the recorded slab is still attached to its original support.
  // Detached plates can settle at the same level; never stand on those.
  landings(w: Slice, visit: (i: number, x: number, y: number, z: number, id: number) => void): void {
    const { cols, step, x: left, z: front } = this.g
    for (const b of w.catalog) {
      const h = b.baseY + STOREY * b.floors
      if (h < 4 || h > LANDING || b.style === 'bridge' || b.style === 'gantry' || b.style === 'silo') continue
      const dx = this.cx - b.x, dz = this.cz - b.z
      if (Math.abs(dx) + Math.abs(dz) > REACH * 1.42 + BAY * (b.baysX + b.baysZ)) continue
      const c = Math.cos(b.yaw), s = Math.sin(b.yaw)
      // Walk just the perimeter of the roof, half a bay in from the rail.
      // Bay centres avoid the cut corners and the voids between plates.
      for (let row = 0; row < b.baysZ; row++) {
        const stride = row === 0 || row === b.baysZ - 1 ? 1 : Math.max(1, b.baysX - 1)
        const v = (row + 0.5 - b.baysZ / 2) * BAY
        for (let col = 0; col < b.baysX; col += stride) {
          const u = (col + 0.5 - b.baysX / 2) * BAY
          const x = b.x + u * c + v * s, z = b.z + v * c - u * s
          if ((x - this.cx) ** 2 + (z - this.cz) ** 2 > REACH ** 2) continue
          const i = Math.round((z - front) / step) * cols + Math.round((x - left) / step)
          if (Math.abs(this.roof[i] * 0.25 - h) > 0.3 || this.near[i] > Math.ceil(h + 0.3)) continue
          visit(i, x, h, z, b.id)
        }
      }
    }
  }

  // World elevation hidden by the intervening skyline. Stop at the subject's
  // front face: a falling floor isn't a wall in front of its own collapse.
  skyline(eye: V3, x: number, y: number, z: number, front: number, fringe = false): number {
    const { cols, rows, step, heights } = this.g
    const dx = (x - eye.x) / step,
      dz = (z - eye.z) / step
    const n = Math.sqrt(dx * dx + dz * dz)
    const stop = n - front / step
    if (stop <= 1) return 0
    const du = dx / n, dv = dz / n
    let u = (eye.x - this.g.x) / step + 0.5, v = (eye.z - this.g.z) / step + 0.5
    // March in grid units. Compare slopes without a divide at each post;
    // from a landing a negative slope may still hide a crouched head.
    let slope = eye.y > EYE + 2 ? -Infinity : 0
    for (let j = 1; j < stop; j++) {
      u += du
      v += dv
      if (u < 0 || v < 0 || u >= cols || v >= rows) break
      const i = (u | 0) + (v | 0) * cols
      const code = this.roof[i]
      // A sparse crown isn't a solid building, but a stem or frond can
      // easily cover a distant hand or a flying slab.
      const edge = fringe && this.near[i] < 255 ? this.near[i] : 0
      const h = Math.max(code < 4 * LOW_ROOF ? code * 0.25 : code - 3 * LOW_ROOF, heights[i], edge) - eye.y
      if (h > slope * j) {
        slope = h / j
        if (slope * n + eye.y >= y) break
      }
    }
    return Math.max(0, slope * n + eye.y)
  }
}

// Hold the point of departure at the driver's eyeline. Include the wheels
// and a car length either side of a struck coupler. Only pan down the line
// if another release was actually recorded in this take.
function railAim(survey: Survey, eye: V3, aspect: number): number {
  const { at, tick } = survey.wreck!
  const next = survey.linked
  const yaw = Math.atan2(at.x - eye.x, eye.z - at.z)
  const range = Math.hypot(at.x - eye.x, at.z - eye.z)
  const turn = next ? angleDelta(yaw, Math.atan2(next.at.x - eye.x, eye.z - next.at.z)) : 0
  const half = Math.atan2(14, range) + Math.abs(turn) * 0.55
  const lens = clamp(2 * Math.atan(Math.tan(Math.min(1.3, half)) / aspect),
    39 * DEG, (76 + 16 * (1 - smoothstep(0.45, 1, aspect))) * DEG)
  const base = Math.atan2(3.2 - eye.y, range)
  const rise = Math.atan2(3, range)
  for (const v of survey.views) {
    const recoil = smoothstep(tick, tick + 44, v.tick)
    v.yaw = yaw + turn * (0.28 + 0.28 * recoil)
    v.tilt = base + rise * (0.52 + 0.48 * recoil)
  }
  return lens
}

// Use a constant lens for the take. Aim between the moving bodies, not
// between their feet: those can be well apart during a grapple. Leave some
// pavement below the horizon even when the crown breaks the top edge.
function aim(survey: Survey, eye: V3, aspect: number, strike: boolean): number {
  const { site } = survey
  if (survey.wreck) return railAim(survey, eye, aspect)
  let lens = (site ? 52 : 61) * DEG
  // The flight can stretch beyond both faces when the receiver recoils.
  // Allow the wide end of the lens on a phone, only if the span needs it.
  const limit = MAX_LENS + (1 - smoothstep(0.45, 1, aspect)) * (survey.crossing ? 16 : 12) * DEG
  const fit = 2 * Math.atan(aspect * Math.tan(limit / 2))
  const headroom = Math.atan(0.6 * Math.tan(limit / 2))
  for (const view of survey.views) {
    const { actor, rival } = view
    const storm = view.sample.state.spout
    const b = rival ?? site
    let pan = Math.atan2(actor.x - eye.x, eye.z - actor.z)
    let follow = 0
    if (b) {
      const gap = angleDelta(pan, Math.atan2(b.x - eye.x, eye.z - b.z))
      if (site) {
        // Do not abandon the shooter just because the blast approaches
        // the edge. Allow a pan away only if the pair really won't fit.
        follow = smoothstep(fit - 0.36, fit + 0.08, Math.abs(gap))
      }
      pan += gap * lerp(strike ? 0.66 : site ? 0.48 : 0.5, view.follow, follow)
      let half = Math.abs(gap) * 0.5 + 0.31
      if (rival) {
        // The thrown head can cross the frame before its pelvis. Spend
        // spare room on the far cheek while the carriage still has to turn.
        const a = actor.face, b = rival.face
        const left = angleDelta(pan, Math.atan2(a.x - eye.x, eye.z - a.z))
        const right = angleDelta(pan, Math.atan2(b.x - eye.x, eye.z - b.z))
        const edge = Math.max(Math.abs(left), Math.abs(right))
        // A pressure lock plays out between the jaws. On a distant deck
        // the pelvis span plus two fixed shoulders can leave most of the
        // image on empty pavement. Keep the heads and both body centres.
        const lead = survey.lock ? 1 : smoothstep(fit * 0.3, fit * 0.54, edge)
        const turn = clamp(0.5 * (left + right), -0.36, 0.36) * lead
        pan += turn
        if (survey.lock) half = Math.abs(gap) * 0.5 + Math.abs(turn) + 0.08
        half = Math.max(half, Math.abs(left - turn) + 0.2, Math.abs(right - turn) + 0.2)
        if (view.follow) {
          // Hold on the receiving wall through the rebound. Without a
          // recorded impact sound, follow the victim instead of guessing
          // the contact point. Leave enough room for the thrower.
          const target = survey.wall
          const wall = target ? angleDelta(pan, Math.atan2(target.x - eye.x, eye.z - target.z)) : right - turn
          const spare = Math.max(0, fit * 0.42 - Math.abs(left - turn) - 0.12)
          const lead = clamp(wall * 0.35, -spare, spare) * view.follow
          pan += lead
          half = Math.max(half, Math.abs(left - turn - lead) + 0.2, Math.abs(wall - lead) + 0.16)
          // The near hand can swing past both faces as the thrower
          // uncoils. Spend only the room left by the heads and impact
          // on that follow-through; never pan the victim off the wall.
          const i = survey.wrist
          if (i >= 0) {
            const p = actor.points
            const hand = angleDelta(pan, Math.atan2(p[i] - eye.x, eye.z - p[i + 2]))
            const border = fit * 0.41
            const occupied = Math.max(Math.abs(left - turn - lead), Math.abs(right - turn - lead),
              Math.abs(wall - lead))
            const room = Math.max(0, border - occupied)
            pan += clamp(hand - clamp(hand, -border, border), -room, room) * view.follow
          }
        }
        const third = survey.arc ?? view.payload ?? view.incoming
        if (third) {
          // Hold both faces and the outgoing beam or slab in one shot.
          const arc = angleDelta(pan, Math.atan2(third.x - eye.x, eye.z - third.z))
          const lo = Math.min(left - turn - 0.22, right - turn - 0.22, arc - 0.12)
          const hi = Math.max(left - turn + 0.22, right - turn + 0.22, arc + 0.12)
          pan += clamp((lo + hi) / 2, -0.42, 0.42)
          half = Math.max(half, (hi - lo) / 2)
        }
      } else if (survey.crossing) {
        const p = actor.points, i = survey.wrist
        const face = angleDelta(pan, Math.atan2(actor.face.x - eye.x, eye.z - actor.face.z))
        const end = angleDelta(pan, Math.atan2(b.x - eye.x, eye.z - b.z))
        const hand = view.payload
          ? angleDelta(pan, Math.atan2(view.payload.x - eye.x, eye.z - view.payload.z))
          : i >= 0 && Math.abs(view.tick - survey.release) <= 30
            ? angleDelta(pan, Math.atan2(p[i] - eye.x, eye.z - p[i + 2])) : 0
        // On a tall screen the head can lead the body by most of the
        // available margin. Centre the working span, not the pelvis.
        const lo = Math.min(face - 0.16, hand - 0.13, end - 0.12)
        const hi = Math.max(face + 0.16, hand + 0.13, end + 0.12)
        const turn = clamp((lo + hi) / 2, -0.25, 0.25) * smoothstep(1.1, 0.5, aspect)
        pan += turn
        half = Math.max(half, Math.abs(hand - turn) + 0.18)
      }
      // The face or target may be outside a vertical frame. Keep the
      // moving slab inside, without chasing it across an already wide shot.
      if (view.payload && aspect < 1) {
        const p = view.payload
        const arc = angleDelta(pan, Math.atan2(p.x - eye.x, eye.z - p.z))
        const spare = fit * 0.435
        pan += arc - clamp(arc, -spare, spare)
      }
      lens = Math.max(lens, 2 * Math.atan(Math.tan(Math.min(1.3, half)) / aspect))
    }
    if (view.beam) {
      const { origin, end } = view.beam
      const source = angleDelta(pan, Math.atan2(origin.x - eye.x, eye.z - origin.z))
      const span = angleDelta(pan + source, Math.atan2(end.x - eye.x, eye.z - end.z))
      // Lead along the beam, but keep the mouth in frame even when the
      // entire sweep won't fit (particularly on portrait screens).
      const lead = clamp(span * 0.5, -fit * 0.38, fit * 0.38)
      pan += source + lead
      const half = Math.max(Math.abs(lead) + 0.25, Math.abs(span - lead) + 0.12)
      lens = Math.max(lens, 2 * Math.atan(Math.tan(Math.min(1.3, half)) / aspect))
    }
    if (storm && storm.speed > 0) {
      const x = storm.x + storm.shearX * 55,
        z = storm.z + storm.shearZ * 55
      const delta = angleDelta(pan, Math.atan2(x - eye.x, eye.z - z))
      const glance = (1 - smoothstep(0.55, 1, Math.abs(delta))) * smoothstep(8, 42, storm.speed)
      if (glance && survey.skyline(eye, x, 75, z, storm.radius) < 75) pan += delta * glance * (b ? 0.09 : 0.25)
    }
    const sx = Math.sin(pan),
      sz = -Math.cos(pan)
    const a = actor.top
    let top = Math.atan2(a.y - eye.y, (a.x - eye.x) * sx + (a.z - eye.z) * sz)
    const t = rival?.top ?? site
    if (t) {
      const height = site ? Math.max(22, site.y + 10) : t.y
      const angle = Math.atan2(height - eye.y, (t.x - eye.x) * sx + (t.z - eye.z) * sz)
      top = lerp(Math.max(top, angle), lerp(top, angle, view.follow), follow)
    }
    view.yaw = pan
    const down = eye.y > EYE + 2 ? Math.atan2(eye.y - EYE, Math.hypot(actor.x - eye.x, actor.z - eye.z)) : 0
    view.tilt = Math.min(0.54, top * 0.47 - down * 0.4)
    lens = Math.max(lens, top + down * 0.8 + 14 * DEG)
    // A leaning head can be above the highest shoulder on screen. Reserve
    // room for the crown below the replay matte even at full wide angle.
    if (rival) {
      const a = actor.face, b = rival.face
      const head = Math.max(
        Math.atan2(a.y - eye.y, (a.x - eye.x) * sx + (a.z - eye.z) * sz),
        Math.atan2(b.y - eye.y, (b.x - eye.x) * sx + (b.z - eye.z) * sz),
      )
      view.tilt = Math.max(view.tilt, Math.min(0.62, head - headroom))
    }
  }
  return Math.min(limit, lens)
}

// Screen coordinates in units of half the frame's height. Keep depth:
// two coincident silhouettes obscure the far fighter, not both of them.
function project(body: Body, eye: V3, view: View, focal: number, full: boolean, wrist: number): number {
  const a = body.points
  let area = 0
  const sx = Math.sin(view.yaw),
    sz = -Math.cos(view.yaw),
    sy = Math.sin(view.tilt),
    cy = Math.cos(view.tilt)
  const raised = eye.y > EYE + 2
  for (let i = 0; i < a.length; i += 9) {
    const needed = full || i === body.head || i === body.chest || i === wrist
    if (!needed && !raised) continue
    const x = a[i] - eye.x,
      y = a[i + 1] - eye.y,
      z = a[i + 2] - eye.z
    const r = a[i + 3]
    // Elevated decks clear the traffic mask but not a swept arm or tail.
    if (raised && x * x + y * y + z * z < (r + 4) ** 2) return -1
    if (!needed) continue
    const d = x * sx + z * sz
    const depth = d * cy + y * sy
    const scale = focal / Math.max(0.5, depth)
    a[i + 5] = (-x * sz + z * sx) * scale
    a[i + 6] = (y * cy - d * sy) * scale
    a[i + 7] = r * scale
    a[i + 8] = depth - r
    if (a[i + 4] > 0) area += a[i + 7] ** 2
  }
  return area
}

// Five screen samples per landmark. Intersect the exposed sets, not just the
// worst pairwise overlap: a jaw and shoulder can each hide a different half.
// The depth is that of the facing cap, not the centre of the joint.
function exposed(mask: number, a: Float32Array, i: number, b: Float32Array): number {
  const x = a[i + 5], y = a[i + 6], r = a[i + 7] * 0.58
  const depth = a[i + 8]
  for (let j = 0; mask && j < b.length; j += 9) {
    if (b[j + 8] >= depth || b[j + 8] < 0) continue
    const dx = x - b[j + 5], dy = y - b[j + 6]
    const radius = b[j + 7]
    if (Math.abs(dx) > radius + r || Math.abs(dy) > radius + r) continue
    const square = radius * radius
    const xx = dx * dx, yy = dy * dy
    if (xx + yy < square) mask &= ~1
    if ((dx - r) ** 2 + yy < square) mask &= ~2
    if ((dx + r) ** 2 + yy < square) mask &= ~4
    if (xx + (dy - r) ** 2 < square) mask &= ~8
    if (xx + (dy + r) ** 2 < square) mask &= ~16
  }
  return mask
}

function readable(survey: Survey, eye: V3, aspect: number, body: Body): number {
  const a = body.points
  body.faceVisible = 0
  let total = 0
  for (let i = 0; i < a.length; i += 9) {
    const weight = a[i + 4]
    if (!weight || a[i + 8] < 0) continue
    const x = a[i + 5], y = a[i + 6], r = a[i + 7]
    let fraction = saturate((aspect - Math.abs(x) + r) / (2 * r))
    fraction *= saturate((1 - Math.abs(y) + r) / (2 * r))
    if (!fraction) continue
    const radius = a[i + 3], top = a[i + 1] + radius
    const hidden = survey.skyline(eye, a[i], top, a[i + 2], radius, !!survey.approach && i === body.head)
    fraction *= saturate((top - hidden) / (2 * radius))
    if (!fraction) continue
    const face = i === body.head
    const mask = face && survey.site ? exposed(31, a, i, a) : 31
    const count = 2 * (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) +
      ((mask >> 3) & 1) + (mask >> 4)
    fraction *= count / 6
    if (face) body.faceVisible = fraction * saturate(r * 16)
    total += weight * fraction * saturate(r * 12)
  }
  return total / body.weight
}

// The horizontal component of the throw axis, irrespective of the animal's
// size or how close the two bodies are in the clinch.
function broadside(a: Body, b: Body, sx: number, sz: number): number {
  const x = b.x - a.x, z = b.z - a.z
  return Math.abs(x * sz - z * sx) / Math.sqrt(1 + x * x + z * z)
}

// A centre-depth disc can pass *behind* a foreground plate even as that
// plate covers the entire face. Test the facing cap along the actual eye
// ray, in metres. Adjacent parts of the same joint form one silhouette.
function aperture(survey: Survey, eye: V3, aspect: number, body: Body, i: number, other?: Body): number {
  const p = body.points
  const x = p[i] - eye.x, y = p[i + 1] - eye.y, z = p[i + 2] - eye.z
  const r = p[i + 3], size = p[i + 7]
  if (p[i + 8] <= 0 || size > 0.34) return 0
  const range = Math.sqrt(x * x + y * y + z * z)
  if (range < r + 4) return 0
  const inverse = 1 / range
  const horizon = survey.skyline(eye, p[i], p[i + 1] + r, p[i + 2], r, i === survey.wrist ||
    (survey.wrist >= 0 && !survey.crossing && i === body.head))
  let open = saturate((p[i + 1] + r - horizon) / (2 * r))
  open = Math.min(open, saturate((aspect - Math.abs(p[i + 5])) / size),
    saturate((1 - Math.abs(p[i + 6])) / size))
  for (let side = 0; side < (other ? 2 : 1) && open; side++) {
    const b = side ? other!.points : p
    for (let j = 0; j < b.length && open; j += 9) {
      const a = b[j] - eye.x, h = b[j + 1] - eye.y, c = b[j + 2] - eye.z
      const along = (x * a + h * y + z * c) * inverse
      const radius = b[j + 3]
      if (along <= 0 || along - radius >= range - r) continue
      if (!side && (x - a) ** 2 + (y - h) ** 2 + (z - c) ** 2 < (r + radius) ** 2) continue
      const width = r * along * inverse
      const separation = a * a + h * h + c * c - along * along
      if (separation >= (radius + width) ** 2) continue
      const gap = Math.sqrt(Math.max(0, separation)) - radius
      open = Math.min(open, saturate(0.5 + gap / (2 * width)))
    }
  }
  return open
}

// A steep low angle can separate two heads vertically while leaving the
// victim entirely inside the attacker's outline. Measure the opening across
// the image in projected radii as well as testing the depth of each cap.
function split(a: Body, i: number, b: Body, j: number): number {
  const p = a.points, q = b.points
  const span = p[i + 7] + q[j + 7]
  return saturate(Math.abs(p[i + 5] - q[j + 5]) / (1.45 * span))
}

// Project a target against both silhouettes. A slab needs clear air along
// its own ray; a collapsing block can hide behind its own outer wall.
function visibleTarget(
  survey: Survey, eye: V3, aspect: number, view: View, focal: number,
  point: V3, flying: boolean,
): number {
  const radius = flying ? 3 : survey.wreck ? 2 : 10
  const h = flying ? point.y : Math.max(survey.wreck ? 2.5 : 12, point.y)
  const x = point.x - eye.x, z = point.z - eye.z, y = h - eye.y
  const sx = Math.sin(view.yaw), cz = Math.cos(view.yaw)
  const sy = Math.sin(view.tilt), cy = Math.cos(view.tilt)
  const d = x * sx - z * cz
  const depth = d * cy + y * sy
  if (depth <= 0) return 0
  const scale = focal / depth
  const u = (x * cz + z * sx) * scale, v = (y * cy - d * sy) * scale
  const r = radius * scale
  const hidden = survey.skyline(eye, point.x, h + radius, point.z, flying ? 4 : survey.wreck ? 5 : 18, flying)
  let visible = saturate((h + radius - hidden) / (2 * radius))
  if (flying && view.rival) {
    // A visible centre skimming the roofline can still be lost in the
    // parapet. Reserve a strip of clear sky beneath the moving silhouette,
    // in screen space, including on the way back past the same building.
    visible *= saturate((h - hidden) / (radius + 0.07 * depth))
  }
  visible *= saturate((aspect - Math.abs(u)) / r) * saturate(((flying ? 0.82 : 1) - Math.abs(v)) / r)
  for (let side = 0; visible && side < (view.rival ? 2 : 1); side++) {
    const p = side ? view.rival!.points : view.actor.points
    for (let i = 0; visible && i < p.length; i += 9) {
      if (p[i + 8] > depth - radius || p[i + 8] <= 0) continue
      const dist = Math.sqrt((u - p[i + 5]) ** 2 + (v - p[i + 6]) ** 2)
      visible = Math.min(visible, saturate((dist + r - p[i + 7]) / (2 * r)))
    }
  }
  return flying ? visible : visible * (0.68 + 0.32 * saturate(r * 6))
}

function value(survey: Survey, eye: V3, aspect: number, reel: Reel): number {
  const lens = aim(survey, eye, aspect, !!reel.strike)
  const focal = 1 / Math.tan(lens / 2)
  const { site } = survey
  let sum = 0,
    weights = 0,
    worst = 1
  const slam = survey.wrist >= 0 && !reel.flight && reel.peak > survey.release
  let contactFloor = 1
  let clearance = 1
  let action = 0, beats = 0, clipped = 0
  let reveal = 0, effort = 0, exit = 0
  const arc = survey.arc
  const skyline = arc ? survey.skyline(eye, arc.x, arc.y + 20, arc.z, 14) : 0
  for (const view of survey.views) {
    const { actor, rival, tick, yaw } = view
    const storm = view.sample.state.spout
    const wall = survey.wall && Math.abs(tick - reel.peak) <= 24
    const full = !!(view.payload || view.incoming || wall || survey.wreck)
    const a = project(actor, eye, view, focal, !rival || full, survey.wrist)
    if (a < 0 || (rival && project(rival, eye, view, focal, full, survey.catchWrist) < 0)) return -Infinity
    if (survey.wreck) {
      const hit = visibleTarget(survey, eye, aspect, view, focal, site!, false)
      const weight = 1 + 4 * (1 - smoothstep(10, 44, Math.abs(tick - reel.peak)))
      sum += weight * hit
      weights += weight
      const next = survey.linked
      if (next && Math.abs(tick - next.tick) < 26) {
        sum += 2 * visibleTarget(survey, eye, aspect, view, focal, next.at, false)
        weights += 2
      }
      continue
    }
    const first = rival ? aperture(survey, eye, aspect, actor, actor.head, rival)
      : readable(survey, eye, aspect, actor)
    let score = first
    if (rival) {
      const second = aperture(survey, eye, aspect, rival, rival.head, actor)
      // Separation outside the frame is worthless. Count loss of either
      // face across the take, not just at the single marked impact.
      if (reel.flight || survey.arc) {
        const a = actor.points, b = rival.points
        const edge = Math.max(
          Math.abs(a[actor.head + 5]) / aspect, Math.abs(a[actor.head + 6]) / 0.82,
          Math.abs(b[rival.head + 5]) / aspect, Math.abs(b[rival.head + 6]) / 0.82,
        )
        clipped += smoothstep(0.82, 1, edge)
      }
      const faceGap = split(actor, actor.head, rival, rival.head)
      const trunks = split(actor, actor.chest, rival, rival.chest)
      const side = broadside(actor, rival, Math.sin(yaw), -Math.cos(yaw))
      score = 0.38 * (first + second) + 0.45 * Math.min(first, second) +
        0.28 * faceGap + 0.38 * trunks + 0.16 * side
      // Spend exact cap tests on the loaded side and the moving receiver,
      // not on an all-pairs overlap of every bracing limb at every exposure.
      if (!reel.flight && tick >= survey.release - 30 &&
          tick <= survey.release + (reel.peak === survey.release ? 10 : 0)) {
        const i = survey.wrist, p = actor.points
        const hand = aperture(survey, eye, aspect, actor, i, rival)
        const front = rival.points[rival.head + 8] + rival.points[rival.head + 3] - p[i + 8] - p[i + 3]
        const facing = saturate(front / 8)
        const read = Math.min(first, second, hand)
        contactFloor = Math.min(contactFloor, read)
        const reach = split(actor, i, actor, actor.head)
        if (slam && tick >= survey.release - 8) clearance = Math.min(clearance, facing, hand, reach)
        score += read + hand + 0.45 * facing + 0.4 * reach
      } else if (!reel.flight && tick > survey.release && survey.wrist >= 0) {
        // The victim can cross the thrower briefly after release. Judge
        // the exit by the clear lane to the wall, not continued contact.
        const chest = aperture(survey, eye, aspect, rival, rival.chest, actor)
        const wall = Math.abs(tick - reel.peak) <= 8
        const lane = split(rival, rival.head, actor, actor.chest)
        if (slam && wall) {
          clearance = Math.min(clearance, faceGap)
          // A victim can separate from the thrower perfectly in projection
          // and still disappear below the parapet on the final downswing.
          exit = Math.max(exit, Math.min(faceGap, second * 1.4, 0.36 + chest))
        }
        score += (wall ? 2.4 : 0.95) * (0.5 * chest + 0.5 * second + trunks + faceGap + lane)
      }
      if (wall) {
        action += visibleTarget(survey, eye, aspect, view, focal, survey.wall!, false)
        beats++
      }
      if (arc) {
        const { x, y, z } = arc
        const d = (x - eye.x) * Math.sin(yaw) - (z - eye.z) * Math.cos(yaw)
        const depth = d * Math.cos(view.tilt) + (y - eye.y) * Math.sin(view.tilt)
        const offset = Math.abs((x - eye.x) * Math.cos(yaw) + (z - eye.z) * Math.sin(yaw))
        const fit = saturate((depth * aspect / focal - offset) / 16)
        score += fit * (0.75 + 0.44 * saturate((y + 20 - skyline) / 24))
      }
    } else if (site) {
      // Reserve the lightning's origin as well as its terminal. Reward
      // sharing the frame, not a panorama in which one has disappeared.
      const source = 0.68 * first + 0.32 * actor.faceVisible
      const size = saturate(Math.sqrt(a) * 1.75)
      const target = visibleTarget(survey, eye, aspect, view, focal, site, false)
      score = reel.strike
        ? lerp(source, target, 0.82)
        : 0.43 * target + 0.28 * source * size + 0.38 * Math.min(source, target)
      if (view.payload) score += 0.45 * target
      if (survey.approach && tick >= survey.release - 32 && tick <= survey.release + 12) {
        // Keep a recognisable thrower behind the wrist. A disembodied
        // claw above a hotel is not an open view, even on a clear flight.
        reveal += Math.min(first, actor.faceVisible)
        effort++
      }
    }
    if (reel.flight) {
      const i = survey.wrist
      const age = tick - survey.release
      if (i >= 0 && age >= -30 && age <= 8) {
        const hand = aperture(survey, eye, aspect, actor, i, rival)
        // The working hand can sweep behind the shoulder as the animal
        // coils. Require it on the near side for the actual forward stroke.
        if (!rival && age >= -10) contactFloor = Math.min(contactFloor, hand)
        score += hand + 0.42 * split(actor, i, actor, actor.head)
      }
      // A throw can have a clear release and still disappear behind the
      // attacker's shoulder or a foreground tree before it hits the wall.
      if (view.payload) {
        const clear = visibleTarget(survey, eye, aspect, view, focal, view.payload, true)
        score += 1.25 * clear
        // A clear turn doesn't excuse losing the incoming flight just
        // after separation. Neither launch nor contact needs empty air.
        if (survey.turn && age > 4 && tick < (reel.flight.touch ?? reel.flight.caught!))
          clearance = Math.min(clearance, air(survey, eye, view.payload))
        if (!rival) {
          // A wall can legitimately swallow the terminal sample, but
          // not the whole journey from the claw to the receiving facade.
          if (view.payload !== survey.terminal) {
            action += clear
            beats++
          }
        } else {
          const weight = view.payload === survey.turn || view.payload === survey.terminal ? 3 : 1
          if (survey.catchWrist >= 0 && (view.payload === survey.turn ||
              Math.abs(tick - (reel.flight.returned ?? -Infinity)) < 8)) {
            action += aperture(survey, eye, aspect, rival, survey.catchWrist, actor)
            beats++
          }
          action += weight * clear
          beats += weight
        }
      }
      if (view.incoming) {
        const weight = view.incoming === survey.counter ? 2 : 1
        action += weight * visibleTarget(survey, eye, aspect, view, focal, view.incoming, true)
        beats += weight
      }
    } else if (view.beam) {
      const { origin, end } = view.beam
      const start = Math.atan2(origin.x - eye.x, eye.z - origin.z)
      const span = Math.abs(angleDelta(start, Math.atan2(end.x - eye.x, eye.z - end.z)))
      const face = aperture(survey, eye, aspect, actor, actor.head)
      const fit = smoothstep(2.4, 1.5, span)
      const hit = visibleTarget(survey, eye, aspect, view, focal, end, true)
      action += face * (0.35 + 0.65 * saturate(span / 1.1) * fit) + 0.65 * hit
      beats++
    }
    // Open on recognisable mass rather than a distant speck. Don't reward
    // the lens disappearing under a much bulkier animal on the way past.
    if (!rival && !site) {
      if (view === survey.views[0]) score += first * saturate(a * 3)
      score -= 0.4 * saturate(a - 0.7)
    }
    worst = Math.min(worst, score)
    if (storm && storm.speed > 0) {
      const x = storm.x + 55 * storm.shearX,
        z = storm.z + 55 * storm.shearZ
      const delta = angleDelta(yaw, Math.atan2(x - eye.x, eye.z - z))
      const fit = saturate((Math.atan(aspect / focal) - Math.abs(delta)) * 5)
      const gap = angleDelta(Math.atan2(actor.x - eye.x, eye.z - actor.z), yaw + delta)
      const separate = smoothstep(0.18, 0.53, Math.abs(gap))
      const visible = saturate(1 - survey.skyline(eye, x, 85, z, storm.radius) / 85)
      // Look across the spray, not through it. Project the column onto
      // the finite eye-to-torso ray: a vortex behind the actor is fine.
      const dx = actor.x - eye.x, dz = actor.z - eye.z
      const t = saturate(((x - eye.x) * dx + (z - eye.z) * dz) / (dx * dx + dz * dz))
      const range = Math.sqrt((x - eye.x - t * dx) ** 2 + (z - eye.z - t * dz) ** 2)
      const veil = 1 - smoothstep(0.85, 1.55, range / storm.radius)
      const context = site || rival ? 0.18 * first : 0.45
      score += (context * fit * separate * visible - 1.1 * veil) * smoothstep(8, 42, storm.speed)
    }
    const weight = 1 + 2 * (1 - smoothstep(24, 78, Math.abs(tick - reel.peak)))
    weights += weight
    sum += weight * score
  }
  // A consistently open contact window beats any combination of later
  // separation, scale, weather and street dressing. If every bearing is
  // compromised retain the best physical seat, not an unsafe camera.
  if (survey.wreck) return 4 * sum / weights
  // A wall throw has two beats. The faces can brush during the hold;
  // never trade the entire exit lane for a barely clearer cheek then.
  const obscured = slam ? 4 * (1 - clearance) : contactFloor < 0.2 ? 6 : 0
  return sum / weights + worst * 0.4 - obscured - (1 - contactFloor) - (1 - clearance) +
    (beats ? 1.5 * action / beats : 0) - clipped / survey.views.length +
    (effort ? 2.4 * reveal / effort : 0) + 2.6 * exit
}

// Don't promote a clean background at the expense of a face behind a hotel.
// The full silhouette test runs only on one finalist per street bearing.
function sight(survey: Survey, eye: V3, body: Body): number {
  const { x, y, z } = body.face
  const r = body.points[body.head + 3]
  const skyline = survey.skyline(eye, x, y + r, z, r)
  return saturate((y + r - skyline) / (2 * r)) * 0.65 +
    saturate(1 - skyline / body.top.y) * 0.35
}

// A clear skyline above the face says little about the space at chest
// height. Test the actual flight corridor, including clearance below it.
function air(survey: Survey, eye: V3, p: V3): number {
  return saturate((p.y + 2 - survey.skyline(eye, p.x, p.y + 2, p.z, 4, true)) / 5)
}

// This district has paved storage pads as well as roads. Check the
// surveyed carriageway and its kerb, not just the asphalt material.
function pavement(w: Slice, x: number, z: number): number {
  let best = 0
  for (const { a, b, width } of w.city.roads) {
    const h = width / 2
    if (Math.abs(x - (a.x + b.x) * 0.5) > Math.abs(b.x - a.x) * 0.5 + h + 4 ||
        Math.abs(z - (a.z + b.z) * 0.5) > Math.abs(b.z - a.z) * 0.5 + h + 4) continue
    const dx = b.x - a.x, dz = b.z - a.z
    const t = saturate(((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz))
    const edge = Math.sqrt((x - a.x - t * dx) ** 2 + (z - a.z - t * dz) ** 2) - h
    best = Math.max(best, 1 - smoothstep(1.5, 4, Math.abs(edge - 0.5)))
  }
  return best
}

function scout(w: Slice, reel: Reel, survey: Survey): V3 {
  const { cx, cz, views, site, beam, wreck } = survey
  const { grid, bounds } = w.city
  const { cols, rows, heights, step } = grid
  const eye = v3()
  const key = views.findLast((v) => v.tick <= reel.peak)!
  const paired = !!(key.rival || site)
  const throwing = survey.wrist >= 0
  const slam = throwing && !reel.flight && reel.peak > survey.release
  const load = throwing ? views.findLast(v => v.tick <= survey.release)! : key
  const grip = throwing ? load.actor.points : undefined
  const destination = throwing && reel.peak === survey.release
    ? views.find(v => v.tick >= survey.release + 40) ?? views[views.length - 1] : key
  const last = views[views.length - 1]
  const { crossing } = survey
  const aspect = w.camera.aspect
  const target = wreck ? 32 + 10 * (1 - smoothstep(0.45, 1, aspect)) : paired
    ? 64 + (1 - smoothstep(0.45, 1.1, aspect)) * 22
    : Math.max(key.sample.state.spout?.speed ? 65 : 46, key.actor.radius * 5)
  const sectors = paired ? 16 : 32
  // Keep a few independent cross-street landings in reserve for a boxed-in
  // fight. They must earn their elevation against the best pavement shots.
  const options = Array.from({ length: sectors + (paired ? 8 : 0) }, (_, i) => ({
    eye: v3(), rank: -Infinity, blocked: 0, raised: i >= sectors,
  }))
  const width = Math.min(0.68, 0.52 * aspect)
  const min = (paired ? 38 : 26) ** 2
  let best: V3 | undefined
  let high = -Infinity
  const support = { bearingId: 0 }

  function consider(j: number, x: number, h: number, z: number, reach: number, building?: number): void {
    const raised = building !== undefined
    const dx = cx - x, dz = cz - z
    const radiusSq = dx * dx + dz * dz
    if (radiusSq < 26 ** 2 || radiusSq > reach * reach) return
    const { actor, rival } = key
    const clearance = throwing ? 43 ** 2 : raised ? 34 ** 2 : min
    if ((x - actor.x) ** 2 + (z - actor.z) ** 2 < clearance ||
        (rival && (x - rival.x) ** 2 + (z - rival.z) ** 2 < clearance) ||
        (site && (x - site.x) ** 2 + (z - site.z) ** 2 < 24 ** 2)) return
    const radius = Math.sqrt(radiusSq)
    const yaw = Math.atan2(dx, -dz)
    const n = raised ? 8 : sectors
    const slot = options[(raised ? sectors : 0) + (Math.round((yaw * n) / (2 * Math.PI)) & (n - 1))]
    const road = !raised && grid.material[j] === Material.Road ? 0.12 : 0
    let rank = road - Math.abs(radius - target) * 0.011
    const sx = dx / radius, sz = dz / radius
    // Project the load and the flight onto the candidate's lateral axis.
    // This is a cheap upper bound before tracing any of the city rays:
    // a clear window on two superposed bodies isn't a useful throw.
    if (wreck) {
      // Look across the track, from behind the gate rather than between
      // the rails. A yard can be surfaced in asphalt without being a road.
      if (Math.abs(x - railX(z)) < 11) return
      const side = Math.abs(wreck.axis.z * sx - wreck.axis.x * sz)
      let kerb = 0
      for (const c of crossings) {
        if (Math.abs(x - railX(c.z)) > 62) continue
        const gap = Math.abs(z - c.z) - c.half
        kerb = Math.max(kerb, 1 - smoothstep(1, 10, Math.abs(gap - 1)))
      }
      rank += 0.8 * side + 0.58 * kerb - Math.abs(radius - target) * 0.018
      if (raised) rank -= 0.55
    } else if (grip) {
      const i = survey.wrist
      const a = load.actor.face
      const f = survey.turn ?? survey.wall ?? (reel.flight ? reel.site! : destination.rival!.face)
      const b = destination.actor.face
      const hand = Math.abs((a.x - grip[i]) * sz - (a.z - grip[i + 2]) * sx)
      const fall = Math.abs((b.x - f.x) * sz - (b.z - f.z) * sx)
      const front = ((load.rival ?? a).x - grip[i]) * sx + ((load.rival ?? a).z - grip[i + 2]) * sz
      rank += 0.35 * saturate(hand / 16) + 0.55 * saturate(fall / 36) + 0.4 * saturate(front / 12)
    } else if (rival && last.rival) {
      rank += 0.24 * broadside(actor, rival, sx, sz) + 0.2 * broadside(last.actor, last.rival, sx, sz)
      if (survey.arc) {
        const u = survey.arc.x - x, v = survey.arc.z - z
        const facing = (u * sx + v * sz) / Math.sqrt(u * u + v * v)
        rank += 0.85 * saturate((facing + 0.16) * 2)
      }
    }
    if (beam) {
      const u = beam.end.x - beam.origin.x, v = beam.end.z - beam.origin.z
      const facing = -(u * sx + v * sz) / Math.sqrt(1 + u * u + v * v)
      rank += 1.3 * smoothstep(-0.3, 0.4, facing) + 0.45 * (1 - Math.abs(facing))
    }
    if (rank + 1 <= slot.rank) return
    for (let i = 0; i < views.length; i++) {
      const a = views[i].actor, b = views[i].rival
      if ((x - a.x) ** 2 + (z - a.z) ** 2 < clearance ||
          (b && (x - b.x) ** 2 + (z - b.z) ** 2 < clearance)) return
    }
    set(eye, x, h + EYE, z)
    if (wreck) {
      const { at, axis } = wreck
      const centre = survey.skyline(eye, at.x, 4.5, at.z, 5)
      const visible = saturate((4.5 - centre) / 2.5)
      if (rank + 0.6 * visible + 0.4 <= slot.rank) return
      const fore = survey.skyline(eye, at.x + 6 * axis.x, 4.5, at.z + 6 * axis.z, 5)
      const aft = survey.skyline(eye, at.x - 6 * axis.x, 4.5, at.z - 6 * axis.z, 5)
      rank += 0.6 * visible + 0.2 * (saturate((4.5 - fore) / 2.5) + saturate((4.5 - aft) / 2.5))
    } else if (crossing && rival) {
      const end = air(survey, eye, survey.terminal!)
      if (rank + 0.4 * end + 0.6 <= slot.rank) return
      const mid = air(survey, eye, crossing)
      if (rank + 0.4 * end + 0.3 * mid + 0.3 <= slot.rank) return
      const turn = survey.turn ?? survey.counter
      const other = turn ? air(survey, eye, turn) : mid
      rank += 0.4 * end + 0.3 * mid + 0.3 * other
    } else if (grip) {
      const i = survey.wrist, r = grip[i + 3], top = grip[i + 1] + r
      const skyline = survey.skyline(eye, grip[i], top, grip[i + 2], r, true)
      let hand = saturate((top - skyline) / (2 * r))
      if (rank + 0.5 * hand + 0.5 <= slot.rank) return
      const receiver = destination.rival
      // Don't displace a clear kerb by a couple of metres if the arm
      // passes behind a sign there during the load. Check before pruning
      // down to a single seat on this bearing.
      if (!receiver && hand) {
        for (const v of views) {
          if (v === load || v.tick < survey.release - 30 || v.tick > survey.release + 8) continue
          const p = v.actor.points
          const high = p[i + 1] + r
          const mask = survey.skyline(eye, p[i], high, p[i + 2], r, true)
          hand = Math.min(hand, saturate((high - mask) / r))
          if (rank + 0.5 * hand + 0.5 <= slot.rank) return
          if (!hand) break
        }
      }
      if (receiver) {
        if (slam) {
          const exit = sight(survey, eye, receiver)
          const side = broadside(destination.actor, receiver, sx, sz)
          rank += 0.3 * hand + 0.42 * exit + 0.28 * side * Math.min(exit, sight(survey, eye, destination.actor))
        } else rank += 0.5 * hand + 0.5 * sight(survey, eye, receiver)
      } else {
        const wall = saturate(1 - survey.skyline(eye, site!.x, site!.y, site!.z, 12) / Math.max(15, site!.y))
        rank += 0.5 * hand + 0.3 * wall + 0.2 * air(survey, eye, crossing!)
      }
    } else if (rival && last.rival) {
      const first = sight(survey, eye, actor)
      if (rank + 0.66 * first + 0.34 <= slot.rank) return
      const both = Math.min(first, sight(survey, eye, rival))
      if (rank + 0.66 * both + 0.34 <= slot.rank) return
      rank += 0.66 * both + 0.34 * sight(survey, eye, last.rival)
    } else if (site) {
      const y = Math.max(18, site.y)
      const second = saturate(1 - survey.skyline(eye, site.x, y, site.z, 16) / y)
      rank += lerp(sight(survey, eye, actor), second, reel.strike ? 0.8 : 0.56)
    } else if (beam) {
      rank += 0.4 * air(survey, eye, beam.origin) + 0.15 * air(survey, eye, beam.end) +
        0.45 * sight(survey, eye, views[0].actor)
    } else {
      rank += saturate(1 - survey.skyline(eye, actor.x, actor.top.y, actor.z, 8) / actor.top.y)
    }
    if (rank <= slot.rank) return
    const blocked = survey.obstruction(j, eye, sx, sz, width, (rank - slot.rank) / 1.35)
    rank -= 1.35 * blocked
    // Pay for a hydraulic sample or a structural support query only if
    // the seat can actually replace the incumbent on this bearing.
    if (rank <= slot.rank || waterLevel(w, x, z) > h) return
    if (raised) {
      const y = w.structures.bearingHeight(x, z, h + 0.2, support)
      if (support.bearingId !== building || Math.abs(h - y) >= 0.1) return
      eye.y = y + EYE
    }
    slot.rank = rank
    slot.blocked = blocked
    copy(eye, slot.eye)
  }

  for (const reach of [REACH, Infinity]) {
    survey.city(reach, key)
    // Cover the district first. In open streets, trace the expensive
    // paired sightlines at half density, then resolve the actual kerb
    // around each promising bearing. Keep isolated gaps in the first pass.
    const refine = paired && reach === REACH
    const stride = (paired || beam) && reach === REACH ? 2 : 4
    const first = (v: number) => Math.max(2, 2 + Math.ceil((v / step - 2) / stride) * stride)
    const x0 = first(Math.max(bounds.minX, cx - reach) - grid.x)
    const z0 = first(Math.max(bounds.minZ, cz - reach) - grid.z)
    const x1 = Math.min(cols - 3, (Math.min(bounds.maxX, cx + reach) - grid.x) / step)
    const z1 = Math.min(rows - 3, (Math.min(bounds.maxZ, cz + reach) - grid.z) / step)
    for (let row = z0; row <= z1; row += stride) {
      const z = grid.z + row * step
      for (let col = x0; col <= x1; col += stride) {
        const j = row * cols + col
        if (!survey.safe(j)) continue
        if (refine && ((row + col) & 2) && col > x0 && col + 2 <= x1 &&
            (survey.safe(j - 2) || survey.safe(j + 2))) continue
        consider(j, grid.x + col * step, heights[j], z, reach)
      }
    }
    if (refine) {
      for (let i = 0; i < sectors; i++) {
        const slot = options[i]
        if (slot.rank === -Infinity) continue
        const x = Math.round((slot.eye.x - grid.x) / step), z = Math.round((slot.eye.z - grid.z) / step)
        if ((x + z) & 2) continue
        for (let d = 0; d < 4; d++) {
          const row = z + (d === 0 ? -2 : d === 1 ? 2 : 0)
          const col = x + (d === 2 ? -2 : d === 3 ? 2 : 0)
          if (col < x0 || col > x1 || row < z0 || row > z1) continue
          const j = row * cols + col
          if (survey.safe(j)) consider(j, grid.x + col * step, heights[j], grid.z + row * step, reach)
        }
      }
      survey.landings(w, (j, x, h, z, id) => consider(j, x, h, z, reach, id))
    }
    // Spend the silhouette passes on clear bearings. Keep the original
    // sector order intact in case no local seat survives the safety test.
    const finalists = options.filter(slot => slot.rank > -Infinity).sort((a, b) => b.rank - a.rank)
    // A reverse toss can finish on the opposite bearing from the grip.
    // The coarse rank sees only the first pose, not the projected exit.
    const budget = slam ? finalists.length : throwing || survey.arc ? 6 : paired ? 10 : 6
    for (let i = 0; i < finalists.length; i++) {
      if (i >= budget && best && (!throwing || high >= 0)) break
      const slot = finalists[i]
      const at = slot.eye
      let score = value(survey, at, aspect, reel)
      if (wreck) {
        // Prefer a public approach over an empty strip in the marshalling
        // yard. An obstructed crossing still loses to a clear side street.
        score += slot.rank - slot.blocked + (slot.raised ? -0.85 : 0.8 * pavement(w, at.x, at.z))
      } else {
        score += paired ? 0.2 * slot.rank - 0.2 * slot.blocked : 0.24 * slot.rank
        if (slot.raised) score -= survey.turn ? 1.34 : survey.arc ? 0.45 : throwing ? 0.21 : 0.1
        if (survey.turn && reel.flight?.returned !== undefined) {
          // The receiving face can dip behind a parapet during the cast.
          // A whole building in the way matters more than a grazing tree.
          for (const v of views) {
            if (!v.payload || v.tick < reel.flight.returned) continue
            if (covered(w.catalog, at, v.rival!.face)) {
              score -= 1.3
              break
            }
          }
        } else if (survey.approach) {
          // The original lot still includes demolished wings and even the
          // receiving wall. Use it to break ties on grazing corners; actual
          // recorded surfaces and visible poses carry the decision.
          if (covered(w.catalog, at, survey.approach, 0, 0.93)) score -= 0.24
          if (covered(w.catalog, at, crossing!, 0, 0.93)) score -= 0.52
          if (covered(w.catalog, at, load.actor.face)) score -= 0.72
        }
      }
      // A few metres of facade at the edge and a visible face sell scale.
      const yaw = key.yaw
      for (let side = -1; side <= 1; side += 2) {
        const a = yaw + side * 0.63
        const h = survey.skyline(at, at.x + 32 * Math.sin(a), 14, at.z - 32 * Math.cos(a), 0)
        score += 0.04 * saturate(h / 14)
      }
      const { face, x, z } = key.actor
      score -= (paired ? 0.06 : 0.02) * Math.cos(Math.atan2(face.x - x, z - face.z) - yaw)
      if (score > high) {
        high = score
        best = at
      }
    }
    if (best) break
  }
  return best!
}

// Bake the operator's response against source ticks. Switching to this angle
// mid-shot, frame skipping and slow motion all see exactly the same pan.
export class Witness {
  readonly aspect: number
  private readonly eye: V3
  private readonly track: Float32Array
  private readonly start: number
  private readonly fov: number

  constructor(w: Slice, reel: Reel) {
    const survey = new Survey(w.city.grid, w, reel)
    const eye = (this.eye = scout(w, reel, survey))
    const { start, end } = reel
    const { views } = survey
    this.aspect = w.camera.aspect
    this.fov = aim(survey, eye, this.aspect, !!reel.strike)
    this.start = start
    // Smooth the surveyed pan and tilt in source time, across the yaw seam.
    const track = (this.track = new Float32Array((end - start + 1) * 4))
    let yaw = views[0].yaw,
      pitch = -views[0].tilt,
      key = 0
    for (let tick = start, j = 0; tick <= end; tick++, j += 4) {
      while (views[key + 1]?.tick <= tick) key++
      const a = views[key],
        b = views[key + 1] ?? a
      const u = a === b ? 0 : (tick - a.tick) / (b.tick - a.tick)
      const pan = a.yaw + angleDelta(a.yaw, b.yaw) * u
      const turn = clamp(angleDelta(yaw, pan) * 0.12, -0.027, 0.027)
      yaw += turn
      pitch = lerp(pitch, -lerp(a.tilt, b.tilt, u), 0.09)
      track[j] = yaw
      track[j + 1] = pitch
      track[j + 2] = j ? lerp(track[j - 2], -turn * 0.72, 0.14) : 0
    }
    // Sound travel delays the flinch. A close footfall pulls the operator
    // down, then the hands overshoot on recovery; don't shake at distant hits.
    for (const { tick, at, cue, gain } of reel.cues) {
      if (tick < start - 60 || tick > end) continue
      if (
        cue !== 'step' &&
        cue !== 'collapse' &&
        cue !== 'smash' &&
        cue !== 'blast' &&
        cue !== 'chitin' &&
        cue !== 'landing' &&
        cue !== 'wall'
      ) continue
      const d = Math.hypot(at.x - eye.x, at.y - eye.y, at.z - eye.z)
      const strength = (1 - smoothstep(15, 105, d)) * Math.min(1, gain)
      if (!strength) continue
      const arrival = tick + d / (343 * STEP)
      const bank = 0.021 * Math.cos(tick)
      for (let t = Math.max(start, Math.ceil(arrival)); t <= Math.min(end, arrival + 40); t++) {
        const age = (t - arrival) * STEP,
          j = (t - start) * 4
        const envelope = strength * Math.exp(-7 * age)
        // Collapse cues can arrive in clusters. Keep the strongest response
        // at each instant rather than adding dozens of simultaneous kicks.
        const kick = envelope * 0.036 * Math.sin(age * 25)
        if (Math.abs(kick) > Math.abs(track[j + 3])) track[j + 3] = kick
        track[j + 2] += envelope * bank * Math.sin(age * 17)
      }
    }
  }

  compose(c: CameraFrame, cursor: number): void {
    const t = cursor - this.start
    const i = Math.floor(t) * 4,
      j = Math.min(i + 4, this.track.length - 4)
    const a = this.track,
      u = t - Math.floor(t)
    copy(this.eye, c.eye)
    c.yaw = lerp(a[i], a[j], u) + 0.004 * Math.sin(t * 0.057)
    c.pitch = lerp(a[i + 1] + a[i + 3], a[j + 1] + a[j + 3], u) + 0.003 * Math.sin(t * 0.09)
    c.roll = clamp(lerp(a[i + 2], a[j + 2], u), -0.03, 0.03) + 0.005 * Math.sin(t * 0.043)
    c.fovY = this.fov
    c.cutawayRadius = 0
    forward(c.yaw, c.pitch, c.focus)
    madd(c.eye, c.focus, 48, c.focus)
  }
}
