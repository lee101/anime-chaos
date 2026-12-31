import { copy } from '../core/math'
import { assignments } from '../core/reportage'
import { Action, type InputFrame } from '../core/world'
import { Operator } from '../sim/operator'
import { Understudy } from '../sim/understudy'
import { ContactSheet } from './contact-sheet'
import type { Negative, Picks } from './edition'
import { FieldLens } from './field-lens'
import { streetMark } from './field-start'
import type { Slice } from './slice'

export const ROLL = 12
export const PINS = 4
const WIND = 22

// A capture belongs to a submitted exposure, not to every simulation tick in
// the catch-up loop. The browser encodes the game surface without the DOM HUD.
export class Dispatch {
  readonly operator: Operator
  readonly lens: FieldLens
  readonly sheet: ContactSheet
  private readonly actor: Understudy
  private release = false
  private next = 0
  private lab?: Worker
  private readonly pending = new Map<number, () => void>()
  readonly roll: Negative[] = []
  readonly best: Picks = {}
  readonly picks: Picks = {}
  readonly pins = new Set<Negative>()
  total = 0
  count = 0
  taken = 0

  constructor(private readonly world: Slice) {
    const start = streetMark(world)
    this.operator = new Operator(world, start)
    this.lens = new FieldLens(world, start)
    this.sheet = new ContactSheet(world)
    this.actor = new Understudy(world)
  }

  get last(): Negative | undefined {
    return this.roll.at(-1)
  }

  get complete(): boolean {
    return this.count === assignments.length
  }

  get ready(): boolean {
    return !this.release && this.world.tick >= this.next && this.world.run.phase === 'playing'
  }

  steer(): void {
    this.actor.steer()
  }

  step(input: Readonly<InputFrame>): void {
    this.operator.step(input, this.world.camera.yaw)
    this.lens.step(input, this.operator)
    this.sheet.step()
    if (input.pressed & Action.Combo && this.ready) this.release = true
  }

  capture(canvas: HTMLCanvasElement): void {
    if (!this.release) return
    this.release = false
    const { tick, run, camera } = this.world
    this.next = tick + WIND
    const photo: Negative = {
      ...this.sheet.grade(this.lens.steady),
      eye: copy(camera.eye),
      yaw: camera.yaw,
      pitch: camera.pitch,
      fov: camera.fovY * Math.min(1, camera.aspect),
      serial: ++this.taken,
      zoom: this.lens.zoom,
      tick,
      width: canvas.width,
      height: canvas.height,
    }
    const { category, points } = photo
    if (category && points > 0) {
      const prior = this.best[category]
      if (!prior || points > prior.points) {
        if (!prior) this.count++
        this.total += points - (prior?.points ?? 0)
        run.score = this.total
        this.best[category] = photo
      }
    }
    // Four pins plus three bests and three editorial picks leave at
    // least two rotating slots even if all ten are different pictures.
    if (this.roll.length === ROLL) {
      const index = this.roll.findIndex(p => !this.pins.has(p) &&
        (!p.category || (p !== this.best[p.category] && p !== this.picks[p.category])))
      const [old] = this.roll.splice(index, 1)
      this.finish(old.serial)
      if (old.url) URL.revokeObjectURL(old.url)
    }
    this.roll.push(photo)
    const { serial } = photo
    photo.ready = new Promise<void>(resolve => this.pending.set(serial, resolve))
    // Snapshot before the browser presents the swap chain. Asking the DOM
    // canvas for a JPEG here would fence the whole rendering queue.
    const image = createImageBitmap(canvas)
    if (!this.lab) {
      const lab = this.lab = new Worker(new URL('./develop.ts', import.meta.url), {
        type: 'module', name: 'Field Report',
      })
      lab.onmessage = ({ data }) => {
        if (data.failure) console.warn('Could not develop photograph', data.failure)
        this.finish(data.serial, data.jpeg)
      }
      lab.onerror = () => this.closeLab()
    }
    void image.then(
      frame => {
        if (this.pending.has(serial)) this.lab!.postMessage({ serial, image: frame }, [frame])
        else frame.close()
      },
      error => {
        console.warn('Could not expose photograph', error)
        this.finish(serial)
      },
    )
  }

  pin(photo: Negative): void {
    if (!this.pins.delete(photo) && this.pins.size < PINS) this.pins.add(photo)
  }

  choose(photo: Negative): void {
    const { category } = photo
    if (!category || !photo.points) return
    if (this.picks[category] === photo) delete this.picks[category]
    else this.picks[category] = photo
  }

  private finish(serial: number, jpeg?: Blob): void {
    const ready = this.pending.get(serial)
    if (!ready) return // Retired by a later shutter press or a new round.
    this.pending.delete(serial)
    if (jpeg) {
      const photo = this.roll.find(p => p.serial === serial)!
      photo.url = URL.createObjectURL(jpeg)
    }
    ready()
  }

  private closeLab(): void {
    this.lab?.terminate()
    this.lab = undefined
    for (const ready of this.pending.values()) ready()
    this.pending.clear()
  }

  destroy(): void {
    this.closeLab()
    for (const photo of this.roll) if (photo.url) URL.revokeObjectURL(photo.url)
    this.roll.length = 0
    this.pins.clear()
    for (const key of assignments) {
      delete this.picks[key]
      delete this.best[key]
    }
  }

  snapshot() {
    const { operator: op, lens } = this
    return {
      taken: this.taken,
      capacity: ROLL,
      count: this.count,
      complete: this.complete,
      ready: this.ready,
      total: this.total,
      zoom: lens.zoom,
      steady: lens.steady,
      events: this.sheet.snapshot(),
      operator: {
        position: copy(op.position), velocity: copy(op.velocity), eyeHeight: op.eyeHeight,
        surface: op.surface, depth: op.depth, stride: op.stride, exertion: op.exertion,
        crouch: op.crouch, shock: op.shock,
      },
      roll: this.roll.map(p => ({
        serial: p.serial, tick: p.tick, zoom: p.zoom, width: p.width, height: p.height,
        subject: p.subject, distance: p.distance, caption: p.caption, advice: p.advice,
        points: p.points, category: p.category, printed: !!p.url,
        selected: !!p.category && this.best[p.category] === p,
        pinned: this.pins.has(p),
        chosen: !!p.category && this.picks[p.category] === p,
      })),
    }
  }
}
