import { copy } from '../core/math'
import { Beams, ParticleQueue, PointLights } from '../core/scene'
import type { Batch, CameraFrame, DrawFrame, SkinPose } from '../core/scene'
import { STEP } from '../core/world'
import { recordedCars, type CarTake } from '../sim/car-film'
import { CarPlayback } from '../sim/cars'
import { recordedResidents, ResidentPlayback, type ResidentTake } from '../sim/resident-film'
import { FilmPage, PlateWriter } from './film-plate'
import { ShoreFilm, type ShoreSample } from './shore-film'

const SPAN = Math.round(5.5 / STEP)
const INTERVAL = Math.round(1 / (30 * STEP))
const MAX_BYTES = 256 * 1024 * 1024
const BURSTS = 65536

// Track bursts even on presentations between geometry samples. An absolute
// cursor in each sample separates two launches with the same birth time.
class Launches {
  readonly ring = new ParticleQueue(BURSTS)
  end = 0
  private restored = 0

  constructor(private readonly spans: Int8Array) {}

  record(queue: ParticleQueue, previousTime: number): void {
    // restore() can precede either record() or a render of the paused tick.
    // In the latter case the GPU has already drained the restored prefix.
    const skip = queue.count && queue.data[12] <= previousTime ? this.restored : 0
    this.restored = 0
    const { words, stride, count } = queue
    let i = Math.max(skip, count - BURSTS)
    while (i < count) {
      const slot = this.end % BURSTS
      const n = Math.min(BURSTS - slot, count - i)
      this.ring.words.set(words.subarray(i * stride, (i + n) * stride), slot * stride)
      this.end += n
      i += n
    }
  }

  // Re-prime a reset GPU ring in birth order, using original seeds and ages.
  // A live queue can also contain newer events not yet presented.
  emit(frame: DrawFrame, start: number, end: number, live = false): void {
    const queue = frame.particles
    const time = Math.fround(frame.time)
    const before = live && queue.count ? queue.data[12] : Infinity
    const { words, data, stride } = this.ring
    const cut = live || start === 0
    start = Math.max(start, this.end - BURSTS)
    // Positive spans copy, negative spans skip. A completely alternating
    // ring costs one byte per slot, already available in the plate scratch.
    // End a span at the physical wrap, never in the middle of a record.
    const spans = this.spans
    let n = 0, used = 0
    for (let i = start; i < end;) {
      const slot = i % BURSTS
      const count = Math.min(127, end - i, BURSTS - slot)
      const stop = (slot + count) * stride
      let span = 0
      for (let p = slot * stride; p < stop; p += stride) {
        const born = data[p + 12]
        if (born < before && Math.fround(born + data[p + 14]) > time) {
          if (span < 0) {
            spans[used++] = span
            span = 0
          }
          span++
          n++
        } else {
          if (span > 0) {
            spans[used++] = span
            span = 0
          }
          span--
        }
      }
      spans[used++] = span
      i += count
    }
    if (live) this.restored = n
    if (!n) return
    // A replay always starts with an empty queue. Power-of-two growth
    // bounds it by one ring even when a seek adds a single extra launch.
    if ((queue.count + n) * stride > queue.words.length)
      queue.reserve(live ? queue.count + n : 2 ** Math.ceil(Math.log2(n)))
    if (queue.count) queue.words.copyWithin(n * stride, 0, queue.count * stride)
    queue.count += n
    // On a cut, entire runs of smoke or spray are still alive together.
    // Copy them as words (not floats: the seed can be a NaN bit pattern).
    const out = queue.words
    let dst = 0, from = (start % BURSTS) * stride
    for (let i = 0; i < used; i++) {
      const count = spans[i]
      if (count < 0) from -= count * stride
      else {
        let to = from + count * stride
        if (cut && count >= 8 && n > 64) {
          // A long surviving plume may fill several signed spans. One
          // contiguous upload view suffices up to the physical boundary.
          while (to < words.length && i + 1 < used && spans[i + 1] > 0)
            to += spans[++i] * stride
          out.set(words.subarray(from, to), dst)
          dst += to - from
          from = to
        } else {
          while (from < to) out[dst++] = words[from++]
        }
      }
      if (from === words.length) from = 0
    }
  }
}

type State = Omit<DrawFrame, 'retained' | 'dynamic' | 'particles'>
interface Sample {
  tick: number
  launches: number
  pages: FilmPage[] // dynamic first, then the retained prefix in registration order
  roll?: ArrayBuffer // grouped moving prefixes; any spare tail is charged in bytes
  cars?: CarTake
  crowd?: ResidentTake
  shore: ShoreSample
  state: State
  bytes: number // exclusive of shared page buffers
}

// A second consecutive replacement distinguishes moving shards, wheels
// and figures from the occasional key change on a standing city block.
function rolling(i: number, last?: Sample, prior?: Sample): boolean {
  const previous = prior?.pages[i]
  return i === 0 || (!!previous && last?.pages[i]?.base !== previous.base)
}

function camera(c: CameraFrame, spare?: CameraFrame): CameraFrame {
  if (!spare) return { ...c, eye: copy(c.eye), focus: copy(c.focus), shake: copy(c.shake) }
  copy(c.eye, spare.eye)
  copy(c.focus, spare.focus)
  copy(c.shake, spare.shake)
  spare.pitch = c.pitch
  spare.roll = c.roll
  spare.yaw = c.yaw
  spare.fovY = c.fovY
  spare.aspect = c.aspect
  spare.near = c.near
  spare.far = c.far
  spare.cutawayRadius = c.cutawayRadius
  spare.cab = c.cab
  return spare
}

function recordFloats<T extends ArrayBufferLike>(src: Float32Array<T>, spare?: Float32Array<T>) {
  if (spare?.length !== src.length) return src.slice()
  spare.set(src)
  return spare
}

function pose(src: SkinPose | null, spare?: SkinPose | null): SkinPose | null {
  if (!src) return null
  const matrices = recordFloats(src.matrices, spare?.matrices)
  const scars = src.scars && recordFloats(src.scars, spare?.scars)
  const pressure = src.pressure && recordFloats(src.pressure, spare?.pressure)
  const result = spare ? Object.assign(spare, src) : { ...src }
  result.matrices = matrices
  result.scars = scars
  result.pressure = pressure
  return result
}

function capture(frame: DrawFrame, spare?: State): State {
  const { sky, water, skin, rival, ripples, lightning } = frame
  const lights = spare?.lights.count === frame.lights.count ? spare.lights : new PointLights(frame.lights.count)
  const beams = spare?.beams.count === frame.beams.count ? spare.beams : new Beams(frame.beams.count)
  lights.count = frame.lights.count
  beams.count = frame.beams.count
  if (lights.count) lights.words.set(frame.lights.words.subarray(0, lights.words.length))
  if (beams.count) beams.words.set(frame.beams.words.subarray(0, beams.words.length))
  let voltage = frame.voltage
  if (voltage) {
    if (spare?.voltage?.length === voltage.length) {
      spare.voltage.set(voltage)
      voltage = spare.voltage
    } else voltage = voltage.slice()
  }
  return {
    time: frame.time,
    camera: camera(frame.camera, spare?.camera),
    sky: { ...sky, sun: copy(sky.sun), wind: copy(sky.wind) },
    water: water.map((plane) => ({ ...plane })),
    ripples: recordFloats(ripples, spare?.ripples),
    voltage,
    spout: frame.spout && { ...frame.spout },
    lightning: lightning && {
      cloud: copy(lightning.cloud), foot: copy(lightning.foot), flux: lightning.flux,
    },
    lamps: frame.lamps,
    // Only the playback frame borrows the rewound grids.
    terrain: null,
    flood: null,
    skin: pose(skin, spare?.skin),
    rival: pose(rival, spare?.rival),
    lights,
    beams,
    flash: frame.flash,
    damage: frame.damage,
  }
}

export class Footage {
  private readonly samples: Sample[] = []
  private live?: DrawFrame
  // Encoding a retained plate and filtering launches on playback are
  // disjoint synchronous passes. Neither keeps a view into this workspace.
  private readonly scratch = new Uint32Array(Math.max(PlateWriter.workspace, BURSTS / Uint32Array.BYTES_PER_ELEMENT))
  private readonly launches = new Launches(new Int8Array(this.scratch.buffer))
  private readonly shore = new ShoreFilm()
  private readonly writer = new PlateWriter(this.scratch)
  private readonly limit: number
  private used = 0
  private seen = -1
  private time = -Infinity
  private interval = INTERVAL
  private playback?: DrawFrame
  private lens?: CameraFrame
  private queue?: ParticleQueue
  private parked?: Batch[]
  private shown?: Sample
  private cars?: CarPlayback
  private crowd?: ResidentPlayback
  private crowdReserve = 0
  private fleetPeak = 0
  private dynamicPeak = 0
  private from = 0

  constructor(budget = MAX_BYTES) {
    // Ring and bounded playback queue. Both hydraulic keys and projection
    // scratch are charged separately when the district actually floods.
    this.limit = Math.min(budget, MAX_BYTES) - 2 * this.launches.ring.words.byteLength - this.scratch.byteLength
  }

  get history(): readonly Readonly<Sample>[] {
    return this.samples
  }

  get firstTick(): number {
    return this.samples[0]?.tick ?? 0
  }

  get lastTick(): number {
    return this.samples.at(-1)?.tick ?? 0
  }

  get count(): number {
    return this.samples.length
  }

  get bytes(): number {
    if (!this.count) return 0
    return (
      this.used +
      this.scratch.byteLength +
      this.shore.bytes +
      this.launches.ring.words.byteLength +
      (this.queue?.words.byteLength ?? 0) +
      (this.cars?.bytes ?? 0) +
      (this.crowd?.bytes ?? 0)
    )
  }

  record(frame: DrawFrame, tick: number): void {
    this.live = frame
    if (tick <= this.seen) return
    this.seen = tick
    this.launches.record(frame.particles, this.time)
    this.time = Math.fround(frame.time)
    this.shore.observe(frame)
    const last = this.samples.at(-1)
    // A return stroke has one exposure with fully illuminated branches.
    // Preserve it even if it falls between ordinary 30 Hz film samples.
    if (last && tick - last.tick < this.interval && (frame.lightning?.flux ?? 0) < 0.8) return

    const cars = recordedCars(frame)
    const crowd = recordedResidents(frame)
    if (crowd) this.crowdReserve = ResidentPlayback.allowance
    const fleetPeak = Math.max(this.fleetPeak, cars?.count ?? 0)
    const dynamicPeak = cars ? Math.max(this.dynamicPeak, frame.dynamic.count) : this.dynamicPeak
    const deltaBytes = this.shore.measure(frame)
    const limit = this.limit - this.shore.bytes -
      (fleetPeak ? CarPlayback.allowance(fleetPeak, dynamicPeak) : 0) -
      this.crowdReserve
    const pages = new Array<FilmPage>(frame.retained.length + 1)
    // Include the per-sample arrays, small objects and slots as well as all
    // live typed-array prefixes. Mesh topology belongs to the original scene.
    const bytes =
      4096 +
      32 * pages.length +
      deltaBytes +
      (cars?.bytes ?? 0) +
      (crowd?.bytes ?? 0) +
      256 * frame.water.length +
      frame.ripples.byteLength +
      (frame.voltage?.byteLength ?? 0) +
      (frame.skin?.scars?.byteLength ?? 0) +
      (frame.rival?.scars?.byteLength ?? 0) +
      (frame.skin?.pressure?.byteLength ?? 0) +
      (frame.rival?.pressure?.byteLength ?? 0) +
      (frame.skin?.matrices.byteLength ?? 0) +
      (frame.rival?.matrices.byteLength ?? 0) +
      4 * (frame.beams.count * frame.beams.stride + frame.lights.count * frame.lights.stride)
    const prior = this.samples.at(-2)
    let rollBytes = 0
    let rollCount = 0
    let added = bytes
    let shared = 0
    let reserve = 0
    for (let i = 0; i < pages.length; i++) {
      const b = i ? frame.retained[i - 1] : frame.dynamic
      const prev = last?.pages[i]
      if (prev && b === prev.source && b.count === prev.count) {
        if (b.revision === prev.revision) {
          pages[i] = prev.attributes(b)
          shared += prev.base.bytes + (prev.patch?.byteLength ?? 0)
          continue
        }
        const revision = i && this.writer.revise(b, prev)
        if (revision) {
          pages[i] = revision
          shared += prev.base.bytes
          if (revision.patch) {
            if (revision.patch === prev.patch) shared += revision.patch.byteLength
            else added += revision.patch.byteLength
            if (!prev.base.reserved) reserve += prev.base.words.byteLength * 2
          }
          continue
        }
      }
      const size = b.count * b.stride * 4
      added += size
      if (size && rolling(i, last, prior)) {
        rollBytes += size
        rollCount++
      }
    }
    // A large district can fit uncompressed but not with per-plate seek
    // storage. In that case keep recording and evict old keys as usual.
    if (added + shared + reserve > limit) {
      rollBytes = 0 // the fallback below can change which plates are fresh
      for (let i = 1; i < pages.length && added + shared + reserve > limit; i++) {
        const p = pages[i]
        if (!p || (!p.base.reserved && !p.patch)) continue
        shared -= p.base.bytes
        if (p.patch) {
          if (p.patch === last!.pages[i].patch) shared -= p.patch.byteLength
          else added -= p.patch.byteLength
          if (!p.base.reserved) reserve -= p.base.words.byteLength * 2
        }
        added += p.count * frame.retained[i - 1].stride * 4
        delete pages[i]
      }
      if (added + shared + reserve > limit) return
    }
    this.fleetPeak = fleetPeak
    this.dynamicPeak = dynamicPeak

    // Each plate and each patch occupies a consecutive run. A sparse page
    // can outlive its key exposure; release the base only on a real cut.
    let spare: Sample | undefined
    while (this.count && (tick - this.firstTick > SPAN || this.used + added + reserve > limit)) {
      spare = this.samples.shift()!
      this.shore.retire(spare.shore, this.samples[0]?.shore)
      // Release expiring views without throwing away the registered shells.
      // Pages shared with the next sample still have their valid tallies.
      const parked = this.parked
      const next = this.samples[0]?.pages ?? pages
      this.used -= spare.bytes
      for (let i = 0; i < spare.pages.length; i++) {
        const page = spare.pages[i]
        const { base, patch } = page
        const batch = i ? parked?.[i - 1] : undefined
        if (batch && page !== next[i] && batch.recorded === page)
          FilmPage.hide(batch, batch)
        if (base !== next[i]?.base) this.used -= base.bytes
        else if (spare.roll && base.words.buffer === spare.roll) {
          // A later exposure can still be showing a slice of this roll.
          if (batch?.words.buffer === spare.roll) FilmPage.hide(batch, batch)
          base.detach()
        }
        if (patch && patch !== next[i]?.patch) this.used -= patch.byteLength
      }
    }
    // Reduce capture frequency for a heavy moving stream, not the static city.
    if (last) {
      const ticks = Math.round((SPAN * added) / (limit - shared - reserve))
      this.interval = Math.max(INTERVAL, Math.min(12, ticks))
    }
    this.used += added + reserve
    // One backing for independently addressed streams. Apply the dynamic
    // slot's usual growth allowance once, not once per moving mesh.
    let roll: ArrayBuffer | undefined
    let slack = 0
    if (rollCount > 1 && rollBytes) {
      const old = spare?.roll
      const n = pages[0] ? 0 : frame.dynamic.count * frame.dynamic.stride
      const room = 4 * Math.min(Math.ceil(n / 8), Math.floor((limit - this.used) / 4))
      if (old && old.byteLength >= rollBytes && old.byteLength <= rollBytes + room) {
        roll = old
        slack = old.byteLength - rollBytes
      } else {
        if (old && old.byteLength < rollBytes) slack = Math.min(room, 16384)
        roll = new ArrayBuffer(rollBytes + slack)
      }
      this.used += slack
    }
    let offset = 0
    for (let i = 0; i < pages.length; i++) {
      const b = i ? frame.retained[i - 1] : frame.dynamic
      const kept = pages[i]
      if (kept) {
        if (kept.patch) kept.base.reserved = true
        continue
      }
      const n = b.count * b.stride
      if (roll && n && rolling(i, last, prior)) {
        pages[i] = FilmPage.pack(b, roll, offset, spare?.pages[i])
        offset += n * 4
        continue
      }
      const old = spare?.pages[i]
      const room = Math.min(Math.ceil(n / 8), Math.floor((limit - this.used) / 4))
      // Recycle the retiring stream, never a retained page still referenced
      // by the oldest surviving sample. Allow modest dynamic count jitter.
      const reuse =
        old &&
        !old.base.reserved &&
        old.base.words.buffer !== spare?.roll &&
        old.base !== this.samples[0]?.pages[i]?.base &&
        old.base.words.length >= n &&
        old.base.words.length <= n + room
          ? old
          : undefined
      // Don't pay for growth on every exposure up front. A stream earns
      // slack only when its retiring slot proves too small for this take.
      const grow = !i && old && old.base.words.length < n
      const length = reuse?.base.words.length ?? (grow ? n + Math.min(room, 4096) : n)
      pages[i] = FilmPage.freeze(b, length, reuse)
      this.used += (length - n) * 4
    }
    this.samples.push({
      tick,
      launches: this.launches.end,
      pages,
      roll,
      cars: cars?.snapshot(spare?.cars),
      crowd: crowd?.snapshot(spare?.crowd),
      shore: this.shore.capture(frame, spare?.shore),
      state: capture(frame, spare?.state),
      bytes: bytes + slack,
    })
  }

  // Borrowed until the next call. Only camera and particle submission state
  // are writable; both belong to playback, never the live scene or history.
  at(tick: number): DrawFrame {
    if (!this.count) throw new Error('Cannot play an empty history')
    let lo = 0,
      hi = this.count
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (this.samples[mid].tick <= tick) lo = mid
      else hi = mid
    }
    const sample = this.samples[lo]
    const { state, pages } = sample
    const frame: DrawFrame = (this.playback ??= {
      ...state,
      dynamic: pages[0].bind(),
      retained: this.parked ?? [],
      particles: (this.queue ??= new ParticleQueue(0)),
    })
    if (sample !== this.shown) {
      this.parked = undefined
      if (this.cars) this.cars.active = undefined
      if (this.crowd) this.crowd.active = undefined
      if (this.shown) {
        Object.assign(frame, state)
        frame.dynamic = pages[0].bind(frame.dynamic)
      }
      this.shore.seek(this.samples, lo, frame)
      for (let i = 1; i < pages.length; i++)
        frame.retained[i - 1] = pages[i].bind(frame.retained[i - 1])
      // Keep the live mesh slots even when the first cut is before a late
      // append. Only their geometry is absent, not their GPU registration.
      const live = this.live!.retained
      frame.retained.length = Math.max(live.length, pages.length - 1)
      for (let i = pages.length - 1; i < live.length; i++)
        frame.retained[i] = FilmPage.hide(frame.retained[i], live[i])
      if (!this.shown || sample.tick < this.shown.tick) this.from = 0
      else if (!frame.particles.count) this.from = this.shown.launches
      frame.particles.count = 0
      this.launches.emit(frame, this.from, sample.launches)
      this.shown = sample
    }
    frame.camera = this.lens = camera(state.camera, this.lens)
    return frame
  }

  // Compose after choosing the replay lens, even on repeated draws of the
  // same tick. Bind scratch through the stable playback batches; never edit
  // the survey's original traffic pages or pass them to an appending builder.
  refine(frame: DrawFrame): void {
    const sample = this.shown
    if (frame !== this.playback || !sample) return
    const { pages, cars, crowd } = sample
    if (crowd) {
      const people = (this.crowd ??= new ResidentPlayback())
      // Size the first projection from the same crowd's recorded view, not
      // a chain of growing and copying buffers during the first lens cut.
      if (!people.batch.words.length) people.batch.reserve(pages[crowd.index + 1].count)
      if (people.project(frame, crowd))
        pages[crowd.index + 1].bind(frame.retained[crowd.index], people.batch)
    }
    if (!cars) return
    const view = (this.cars ??= new CarPlayback())
    if (!view.project(frame, cars, pages)) return
    pages[0].bind(frame.dynamic, view.dynamicChanged ? view.dynamic : undefined)
    // The skylight at the end has no distance tiers. Keep it in the film.
    for (let i = 0; i < view.batches.length - 1; i++) {
      const index = cars.first + i
      pages[index + 1].bind(frame.retained[index], view.meshesChanged ? view.batches[i] : undefined)
    }
  }

  restore(frame: DrawFrame): void {
    if (!this.playback) return
    this.launches.emit(frame, 0, this.launches.end, true)
    this.shore.seek(this.samples, this.count - 1)
    // A second camera pass reuses the registered batch shells. Recycle
    // their individual bindings as their backing exposures leave the reel.
    this.parked = this.playback.retained
    this.playback = this.shown = undefined
    // Scratch remains inside the peak allowance; never pin a retired take.
    if (this.cars) this.cars.active = undefined
    if (this.crowd) this.crowd.active = undefined
  }
}
