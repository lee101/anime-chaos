import type { Rig } from '../core/rig'
import type { DrawFrame } from '../core/scene'
import { STEP } from '../core/world'
import type { InputFrame, SceneOptions } from '../core/world'
import type { Renderer } from '../gpu/renderer'
import type { Hud } from '../ui/hud'
import type { AudioEngine } from './audio'
import { FrameClock, RenderScale } from './clock'
import { Director } from './director'
import type { Controls } from './input'
import { Metrics } from './metrics'
import { ShoreScreen } from './shore-film'
import { Slice } from './slice'
import { Viewer } from './viewer'

/** One world and a fixed simulation clock. The shell owns the display and input. */
export class Session {
  slice: Slice
  readonly director?: Director
  private lastReplayTime?: number
  private cutMs = 0
  private shore?: ShoreScreen
  private readonly metrics = new Metrics()
  private readonly clock = new FrameClock()
  private resolution?: RenderScale
  private readonly viewer: Viewer | null
  // Bank the result as soon as the last damage wave settles. Let a carrier
  // finish its real descent instead of freezing the aircraft in mid-air.
  private decidedAt = -1
  private resultAt = Infinity
  get decided(): boolean {
    return this.decidedAt >= 0
  }
  get settled(): boolean {
    return this.slice.tick >= this.resultAt
  }
  resume(): void {
    this.decidedAt = -1
    this.resultAt = Infinity
    this.reset()
  }
  private dirty = true
  private needsDraw = true
  private advancing = false
  private readonly input: InputFrame = {
    moveForward: 0,
    moveRight: 0,
    lookYaw: 0,
    lookPitch: 0,
    held: 0,
    pressed: 0,
    released: 0,
  }
  constructor(
    private readonly canvas: HTMLCanvasElement,
    rig: Rig,
    options: SceneOptions,
    private readonly renderer: Renderer,
    private readonly audio: AudioEngine,
    private readonly controls: Controls | null,
    private readonly hud: Hud | null,
    private readonly manual: boolean,
    private readonly benchmark: boolean,
    adaptive: boolean,
    rivalRig?: Rig,
  ) {
    this.setAdaptive(adaptive)
    const breakdown = benchmark && new URLSearchParams(location.search).get('breakdown') === '1'
    const build = (index = 0): Slice => {
      this.slice = new Slice(options, rig, canvas.width, canvas.height, index, breakdown, rivalRig)
      this.audio.attach(this.slice, this.slice.frame)
      this.slice.effects.audio = this.audio.sound
      this.hud?.connect(this.slice, !!this.controls, this.manual)
      this.needsDraw = true
      this.reset()
      return this.slice
    }
    this.slice = build()
    if (options.scene === 'play' && controls && !benchmark) {
      this.director = new Director(this.slice, audio)
      audio.heard = this.director.heard
    }
    this.viewer =
      options.scene === 'view'
        ? new Viewer(canvas, this.slice, build, () => {
            this.dirty = this.needsDraw = true
          })
        : null
  }

  reset(): void {
    this.lastReplayTime = undefined
    this.clock.reset()
    this.resolution?.restart(this.renderer.stats.frame)
    this.metrics.reset()
    this.dirty = true
  }

  resize(width: number, height: number): void {
    this.resolution?.reset(width, height, this.renderer.stats.frame)
    this.slice.resize(width, height)
    this.viewer?.placeCamera()
    this.needsDraw = true
    this.reset()
  }

  setAdaptive(enabled: boolean): void {
    this.resolution = enabled ? new RenderScale() : undefined
    this.resolution?.reset(this.canvas.width, this.canvas.height, this.renderer.stats.frame)
  }

  toggleMetrics(): void {
    this.metrics.toggle(this.slice, this.renderer.stats)
  }

  frame(now: number): void {
    if (this.advancing) return
    const ticks = this.manual ? 0 : this.clock.take(now)
    if (!ticks && !this.dirty) return
    this.resolution?.sample(this.renderer.stats, now, this.metrics.cpuMs)
    this.render(ticks, now)
  }

  beginReplay(): void {
    const start = performance.now()
    this.lastReplayTime = undefined
    this.metrics.reset()
    // The first live RAF already presents the exact opening exposure at
    // delta zero. Charge priming to that submission, not the wait for RAF.
    if (!this.manual) {
      this.director!.prime()
      this.cutMs = performance.now() - start
      return
    }
    this.present(this.director!.begin(), start, start)
  }

  replayFrame(now: number): boolean {
    if (this.manual || this.advancing) return true
    const delta =
      this.lastReplayTime === undefined ? 0 : Math.min((now - this.lastReplayTime) / 1000, 0.12)
    this.lastReplayTime = now
    return this.playFilm(delta, now)
  }

  private playFilm(delta: number, rafTime?: number): boolean {
    const start = performance.now()
    const frame = this.director!.advance(delta)
    if (!frame) return false
    this.present(frame, start, start, rafTime)
    return true
  }

  async advanceReplay(seconds: number): Promise<boolean> {
    if (!Number.isFinite(seconds) || seconds < 0)
      throw new RangeError('Expected a finite duration in seconds')
    const playing = this.playFilm(seconds)
    await this.renderer.flush()
    return playing
  }

  endReplay(): void {
    // The live draw lists stayed frozen during playback. Present them once
    // with the restored launches, not again on the clock's zero-tick RAF.
    // A resize during the take still needs a fresh camera-dependent draw.
    const start = performance.now()
    this.director!.restore()
    this.reset()
    this.cutMs += performance.now() - start
    this.render(0)
  }

  private render(ticks: number, rafTime?: number): void {
    const start = performance.now()
    for (let i = 0; i < ticks; i++) {
      this.controls?.sample(this.input)
      if (this.decided) {
        // The player can follow wreckage with the mouse or right stick.
        this.input.moveForward = this.input.moveRight = 0
        this.input.released = this.slice.input.held
        this.input.pressed = this.input.held = 0
      }
      this.slice.step(this.input)
      this.director?.sample()
      this.hud?.sample(this.slice)
      const { phase } = this.slice.run
      if (this.slice.options.scene === 'play' && (phase === 'victory' || phase === 'defeat')) {
        const { tick, response } = this.slice
        if (!this.decided) this.decidedAt = tick
        const flying =
          phase === 'victory' &&
          (response?.bastion.unit?.mode === 'fall' || response?.deck?.landed === false)
        if (!flying || tick - this.decidedAt >= 8 / STEP) {
          this.resultAt = Math.min(
            this.resultAt,
            phase === 'victory'
              ? // Let the torn flight line, delayed fuel flash and bow wave
                // clear the contact point before the report obscures the wreck.
                Math.max(tick + Math.round(3.15 / STEP), this.decidedAt + Math.round(3.5 / STEP))
              : this.decidedAt + Math.round(4.25 / STEP),
          )
        }
        if (this.settled) break
      }
    }
    const drawStart = performance.now()
    // Clock resets also follow load and pause. Re-present the frozen lists
    // without rebuilding the city or invalidating the director's lens cache.
    if (ticks || this.needsDraw) {
      const frame = this.slice.draw()
      this.director?.record(frame)
      this.needsDraw = false
    }
    this.present(this.slice.frame, start, drawStart, rafTime, ticks)
  }

  // All submissions own their CPU timings, including zero-tick live draws
  // and replay (no simulation clock). Don't report a device-recovery skip
  // as new work on the preceding GPU frame.
  private present(
    frame: DrawFrame,
    start: number,
    drawStart: number,
    rafTime?: number,
    ticks?: number,
  ): void {
    const grid = frame.terrain
    if (this.director && grid) frame.terrain = (this.shore ??= new ShoreScreen(grid)).show(grid)
    const draw = performance.now() - drawStart + this.cutMs
    const previousFrame = this.renderer.stats.frame
    try {
      this.renderer.render(frame, this.resolution?.scale)
    } finally {
      frame.terrain = grid
    }
    if (ticks !== undefined && previousFrame !== this.renderer.stats.frame)
      this.slice.dispatch?.capture(this.canvas)
    this.audio.update()
    const submitted = performance.now()
    if (ticks !== undefined) {
      this.dirty = false
      this.viewer?.present()
      this.hud?.update(this.slice, this.director?.highlight)
    }
    if (previousFrame === this.renderer.stats.frame) return
    this.metrics.simMs = ticks ? drawStart - start : 0
    this.metrics.drawMs = draw
    this.metrics.cpuMs = performance.now() - start + this.cutMs
    this.cutMs = 0
    if (rafTime !== undefined) {
      if (ticks) this.clock.budget(ticks, this.metrics.simMs, this.metrics.cpuMs)
      this.metrics.record(
        rafTime,
        submitted,
        this.slice.tick + this.clock.slowedTicks,
        this.slice.tick,
      )
    }
    this.metrics.display(this.slice, this.renderer.stats)
  }
  async advance(seconds: number): Promise<void> {
    const ticks = Math.round(seconds / STEP)
    if (seconds < 0 || !Number.isSafeInteger(ticks))
      throw new RangeError('Expected a finite duration in seconds')
    if (this.advancing) throw new Error('Await the previous advance before stepping again')
    this.advancing = true
    this.reset()
    try {
      this.render(ticks)
      await this.renderer.flush()
      this.metrics.display(this.slice, this.renderer.stats, true)
    } finally {
      this.advancing = false
    }
  }

  recordGpu() {
    return this.renderer.recordGpu()
  }

  snapshot(): Record<string, unknown> {
    const data: Record<string, unknown> = this.metrics.snapshot(
      this.slice,
      this.renderer.stats,
      this.benchmark,
    )
    data.slowedTicks = this.clock.slowedTicks
    data.renderScale = this.resolution?.scale ?? 1
    if (this.director) data.replay = this.director.snapshot()
    if (!this.benchmark) data.audio = this.audio.snapshot()
    return data
  }

  destroy(): void {
    this.slice.dispatch?.destroy()
    this.slice.effects.audio = null
    this.audio.attach(null, null)
  }
}
