import { Planting } from '../city/canopy'
import { copy } from '../core/math'
import { Batch } from '../core/scene'

// Retained quays can contain 15,000 instances. A loose mooring edits a
// handful of them, a rising tide edits just the Y words of entire hulls.
// Store changed *bits* against an immutable key, not against the previous
// tick. No seek chain or orphaned base when the front of the reel retires.
const MIN_WORDS = 6144
// A heaving quay with loose vessels can cross 8,192 (offset, word)
// pairs every tick even with most of its hulls intact.
const FIRST_EDITS = 16384
const MAX_EDITS = 24576

class Exposure {
  private floats?: Float32Array<ArrayBuffer>
  revision = -1

  constructor(public words: Uint32Array<ArrayBuffer>) {}

  // A moving slot can settle or become a sparse key. Save just its slice
  // before the rest of the retiring take is overwritten.
  detach(): void {
    this.words = this.words.slice()
    this.floats = undefined
  }

  // Recording and differencing only need raw words. Most exposures roll
  // off the reel without a survey or a draw ever needing their float view.
  get data(): Float32Array<ArrayBuffer> {
    const { words } = this
    return (this.floats ??= new Float32Array(words.buffer, words.byteOffset, words.length))
  }

  project(page: FilmPage, previous?: FilmPage): this {
    if (this.revision !== page.revision) {
      const patch = page.patch!
      const dst = this.words, key = page.base.words
      // Undo a few isolated changes in place. A rolling tide still wants
      // the native bulk copy. Never retain a retired patch in the projector.
      const old = previous?.patch
      if (old && old.length * 16 <= key.length) {
        for (let i = 0; i < old.length; i += 2) dst[old[i]] = key[old[i]]
      } else dst.set(key)
      for (let i = 0; i < patch.length; i += 2) dst[patch[i]] = patch[i + 1]
      this.revision = page.revision
    }
    return this
  }
}

class Plate extends Exposure {
  // Looking through the historical street must not change geometry already
  // bound for rendering. Reserve both scratch copies before accepting a
  // sparse version; actual projection is deferred until somebody looks.
  reserved = false
  screen?: Exposure
  survey?: Exposure

  get bytes(): number {
    return this.words.byteLength * (this.reserved ? 3 : 1)
  }
}

const empty = new Plate(new Uint32Array(0))

// `recorded` is type-only on Batch. Adding it to a plain Batch during
// a cut invalidates optimized live builders. Give playback its own layout
// from construction, including late registrations.
class ScreenBatch extends Batch {
  override recorded: Batch['recorded'] = undefined
}

class ScreenGrove extends Planting {
  override recorded: Batch['recorded'] = undefined
}

function sameBounds(a: Batch['bounds'], b: Batch['bounds']): boolean {
  return a === b || !!(a && b && a.radius === b.radius &&
    a.center.x === b.center.x && a.center.y === b.center.y && a.center.z === b.center.z)
}

export class FilmPage {
  readonly source: Batch
  readonly mesh: Batch['mesh']
  readonly revision: number
  readonly count: number
  readonly visible: boolean
  readonly castShadow: boolean
  readonly bounds: Batch['bounds']
  readonly forks?: number

  constructor(
    b: Batch,
    readonly base: Plate,
    readonly patch?: Uint32Array,
    previous?: FilmPage,
  ) {
    this.source = b
    this.mesh = b.mesh
    this.revision = b.revision
    this.count = b.count
    this.visible = b.visible
    this.castShadow = b.castShadow
    this.bounds = previous && sameBounds(b.bounds, previous.bounds)
      ? previous.bounds
      : b.bounds && { center: copy(b.bounds.center), radius: b.bounds.radius }
    if (b instanceof Planting) this.forks = b.forks
  }

  // A parked late registration must not keep a previous roll alive.
  static hide(batch: Batch | undefined, live: Batch): Batch {
    // Visibility can rebind a cut only if *all* the slots match, including
    // the planting shader and any mesh first registered after this shot.
    if (live instanceof Planting) {
      const grove = batch instanceof Planting && batch.mesh === live.mesh
        ? batch : new ScreenGrove(0, live.mesh)
      grove.forks = 0
      batch = grove
    } else if (!batch || batch instanceof Planting || batch.mesh !== live.mesh) {
      batch = new ScreenBatch(0, live.mesh)
    }
    batch.recorded = undefined
    batch.visible = false
    batch.clear()
    batch.words = empty.words
    batch.data = empty.data
    return batch
  }

  static pack(b: Batch, roll: ArrayBuffer, offset: number, spare?: FilmPage): FilmPage {
    const n = b.count * b.stride
    // A still-visible slice has already been detached from the retiring
    // roll. Reuse the other views when their boundaries have not moved.
    const old = spare?.base
    const base = old && !old.reserved && old.words.buffer === roll &&
      old.words.byteOffset === offset && old.words.length === n
      ? old : new Plate(new Uint32Array(roll, offset, n))
    base.words.set(n === b.words.length ? b.words : b.words.subarray(0, n))
    return new FilmPage(b, base)
  }

  static freeze(b: Batch, length: number, spare?: FilmPage): FilmPage {
    const n = b.count * b.stride
    if (!n) return new FilmPage(b, empty)
    // A fresh, exact-size key needs only one native copy, not a temporary
    // prefix view as well as a new allocation for every moving shard.
    if (!spare && length === n) return new FilmPage(b, new Plate(b.words.slice(0, n)))
    const base = spare?.base ?? new Plate(new Uint32Array(length))
    base.words.set(n === b.words.length ? b.words : b.words.subarray(0, n))
    return new FilmPage(b, base)
  }

  attributes(b: Batch): FilmPage {
    if (b.visible === this.visible && b.castShadow === this.castShadow &&
      (this.forks === undefined || (b instanceof Planting && b.forks === this.forks)) &&
      sameBounds(b.bounds, this.bounds)) return this
    return new FilmPage(b, this.base, this.patch, this)
  }

  // Survey views are borrowed until the next exposure on this same plate.
  private read(): Exposure {
    const { base } = this
    if (!this.patch) return base
    // A scout often starts on the exposure already on screen. Borrow its
    // exact view read-only, never project a different shot into that view.
    if (base.screen?.revision === this.revision) return base.screen
    return (base.survey ??= new Exposure(new Uint32Array(base.words.length))).project(this)
  }

  get words(): Uint32Array<ArrayBuffer> {
    return this.read().words
  }

  get data(): Float32Array<ArrayBuffer> {
    return this.read().data
  }

  // GPU residency is keyed by the playback batch, not the recorded view.
  // Keep the tree shader's wood/stone distinction when changing lenses.
  bind(batch?: Batch, scratch?: Batch): Batch {
    // Shared city pages stay bound across shots. A lens substitution clears
    // recorded, so a later unmodified view still restores the real plate.
    if (!scratch && batch?.recorded === this) return batch
    let dirty = !!scratch
    if (this.forks !== undefined) {
      const grove = batch instanceof Planting && batch.mesh === this.mesh ? batch : new ScreenGrove(0, this.mesh)
      if (grove.forks !== this.forks) dirty = true
      grove.forks = this.forks
      batch = grove
    } else if (!batch || batch instanceof Planting || batch.mesh !== this.mesh) {
      batch = new ScreenBatch(0, this.mesh)
    }
    let src: Exposure | Batch = scratch ?? this.base
    if (!scratch && this.patch) {
      const base = this.base
      // Scouting an angle can already have developed the requested tide.
      // Exchange the two private views instead of copying and scattering
      // the same edits a second time. The old shot is no longer bound.
      if (base.survey?.revision === this.revision) {
        const ready = base.survey
        base.survey = base.screen
        base.screen = ready
      }
      const view = (base.screen ??= new Exposure(new Uint32Array(base.words.length)))
      const bound = batch.recorded
      const previous = bound instanceof FilmPage && bound.base === this.base &&
        view.revision === bound.revision ? bound : undefined
      if (previous?.patch === this.patch) view.revision = this.revision
      dirty ||= view.revision !== this.revision
      src = view.project(this, previous)
    }
    if (dirty || batch.words !== src.words || batch.count !== this.count) {
      batch.words = src.words
      batch.data = src.data
      batch.count = scratch ? scratch.count : this.count
      batch.touch()
    }
    batch.recorded = scratch ? undefined : this
    batch.visible = this.visible
    batch.castShadow = this.castShadow
    batch.bounds = this.bounds
    return batch
  }
}

export class PlateWriter {
  // Allow one full vec4 of edits before testing the encoding limit.
  static readonly workspace = MAX_EDITS + 8

  constructor(private readonly edits: Uint32Array) {}

  // Only fixed-layout retained pages qualify. Dense changes (e.g. an
  // entire rotating building) fall through to the ordinary bulk copy.
  revise(b: Batch, prev: FilmPage): FilmPage | undefined {
    const prior = prev.base.words
    const n = b.count * b.stride
    if (n < MIN_WORDS || n !== prior.length) return
    const next = b.words
    const edits = this.edits
    // Start a sparse run conservatively: the first patch also reserves
    // two projections. Once paid for, two changed lanes per instance
    // still cost only a third of a new key, without breaking the run.
    const limit = prev.patch ? Math.min(n / 3, MAX_EDITS) : Math.min(2 * Math.ceil(n / 8), FIRST_EDITS)
    let used = 0
    // The common height edits take a predictable branch in just one lane.
    for (let i = 0; i < n; i += 4) {
      if (prior[i] !== next[i]) {
        edits[used++] = i
        edits[used++] = next[i]
      }
      if (prior[i + 1] !== next[i + 1]) {
        edits[used++] = i + 1
        edits[used++] = next[i + 1]
      }
      if (prior[i + 2] !== next[i + 2]) {
        edits[used++] = i + 2
        edits[used++] = next[i + 2]
      }
      if (prior[i + 3] !== next[i + 3]) {
        edits[used++] = i + 3
        edits[used++] = next[i + 3]
      }
      if (used > limit) return
    }
    // A touched page may publish the same sparse changes for many ticks.
    // Preserve the source revision for GPU cutover, but only own one patch.
    let patch = prev.patch
    if (patch && patch.length === used) {
      for (let i = 0; i < used; i++) {
        if (patch[i] === edits[i]) continue
        patch = undefined
        break
      }
    } else patch = undefined
    return new FilmPage(b, prev.base, patch ?? (used ? edits.slice(0, used) : undefined), prev)
  }
}
