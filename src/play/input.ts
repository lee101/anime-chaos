import { DEG } from '../core/math'
import { Action, STEP } from '../core/world'
import type { InputFrame } from '../core/world'
import { Button, type Navigation } from './navigation'
import type { Touch } from './touch'

const bindings: Readonly<Record<string, number>> = {
  KeyW: 0,
  KeyA: 0,
  KeyS: 0,
  KeyD: 0,
  ShiftLeft: Action.Sprint,
  ShiftRight: Action.Sprint,
  KeyE: Action.Smash,
  KeyF: Action.Clinch,
  KeyQ: Action.Tail,
  Space: Action.Stomp,
  KeyR: Action.Roar,
  KeyC: Action.Watch,
}
const MOUSE_GAIN = 0.11 * DEG

// Radial dead zone, rescaled to keep full travel and diagonal speed consistent.
function stickGain(x: number, y: number, dead: number, curved: boolean): number {
  const radius = Math.hypot(x, y)
  if (radius <= dead) return 0
  const travel = (Math.min(1, radius) - dead) / (1 - dead)
  return (curved ? travel * travel : travel) / radius
}

// Keep the menu's physical holds quarantined until that particular button or
// stick returns to rest. A fresh input on a different control is usable at once.
export class PadInput {
  held = 0
  moveRight = 0
  moveForward = 0
  lookYaw = 0
  lookPitch = 0
  private blocked = 0
  private waitMove = false
  private waitLook = false

  update(axes: readonly number[], buttons: number, mode: boolean | 'replay'): void {
    let down = 0
    if (buttons & Button.L3) down |= Action.Sprint
    if (buttons & Button.LB) down |= Action.Watch
    if (buttons & Button.RB) down |= Action.Combo
    if (buttons & Button.LT) down |= Action.Clinch
    if (buttons & Button.RT) down |= Action.Power
    if (buttons & Button.Y) down |= Action.Smash
    if (buttons & Button.B) down |= Action.Tail
    if (buttons & Button.A) down |= Action.Stomp
    if (buttons & Button.X) down |= Action.Roar
    // A trigger held continuously through a cut remains depressed. A
    // release followed by a squeeze during playback is a menu input.
    const enabled = mode === true
    this.blocked = enabled ? this.blocked & down : mode === 'replay' ? down & ~this.held : down
    this.held = down & ~this.blocked

    const move = stickGain(axes[0], axes[1], 0.17, false)
    const look = stickGain(axes[2], axes[3], 0.13, true)
    this.waitMove = move > 0 && (!enabled || this.waitMove)
    this.waitLook = look > 0 && (!enabled || this.waitLook)
    this.moveRight = this.waitMove ? 0 : axes[0] * move
    this.moveForward = this.waitMove ? 0 : -axes[1] * move
    this.lookYaw = this.waitLook ? 0 : axes[2] * look * 165 * DEG * STEP
    this.lookPitch = this.waitLook ? 0 : axes[3] * look * 105 * DEG * STEP
  }

  clear(): void {
    this.blocked |= this.held
    this.waitMove ||= this.moveRight !== 0 || this.moveForward !== 0
    this.waitLook ||= this.lookYaw !== 0 || this.lookPitch !== 0
    this.held = this.moveRight = this.moveForward = this.lookYaw = this.lookPitch = 0
  }
}

export class Controls {
  private readonly events = new AbortController()
  private playing?: AbortController
  private reviewing = false
  private readonly keys = new Set<string>()
  private readonly pad = new PadInput()
  private mouse = 0
  private held = 0
  private pressed = 0
  private released = 0
  private dx = 0
  private dy = 0
  private locking = false
  private locked = false
  private firstMotion = false

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly navigation: Navigation,
    private readonly autoCapture: boolean,
    private readonly touch: Touch | null,
  ) {
    const options = { signal: this.events.signal }
    touch?.connect(this.events.signal, () => this.latch())
    navigation.listen(this.padChange)
    document.addEventListener('pointerlockchange', this.lockChange, options)
    document.addEventListener('pointerlockerror', this.lockDenied, options)
  }

  enable(on: boolean): void {
    if (this.events.signal.aborted || on === !!this.playing) return
    this.reviewing = false
    this.clear()
    this.touch?.play(on)
    if (!on) {
      this.playing?.abort()
      this.playing = undefined
      return
    }
    this.playing = new AbortController()
    const { signal } = this.playing
    const options = { signal }
    window.addEventListener('keydown', this.keyDown, options)
    window.addEventListener('keyup', this.keyUp, { signal, capture: true })
    this.canvas.addEventListener('mousedown', this.mouseDown, options)
    this.canvas.addEventListener('contextmenu', (event) => event.preventDefault(), options)
    window.addEventListener('mouseup', this.mouseUp, { signal, capture: true })
    window.addEventListener('mousemove', this.mouseMove, options)
    window.addEventListener('blur', () => this.clear(), options)
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) this.clear()
      },
      options,
    )
    document.addEventListener(
      'focusin',
      (event) => {
        if (!this.gameTarget(event.target)) this.clear()
      },
      options,
    )
  }

  // Keep the live release listeners, not a snapshot of stale key states.
  // No simulation samples are taken while the film is on screen.
  replay(on: boolean): void {
    this.reviewing = on
    this.dx = this.dy = 0
    this.touch?.play(!on)
  }

  sample(out: InputFrame): void {
    const touch = this.touch
    const x =
      Number(this.keys.has('KeyD')) - Number(this.keys.has('KeyA')) +
      this.pad.moveRight + (touch?.moveRight ?? 0)
    const y =
      Number(this.keys.has('KeyW')) - Number(this.keys.has('KeyS')) +
      this.pad.moveForward + (touch?.moveForward ?? 0)
    const length = Math.max(1, Math.hypot(x, y))
    out.moveRight = x / length
    out.moveForward = y / length
    out.lookYaw = this.dx * MOUSE_GAIN + this.pad.lookYaw
    out.lookPitch = this.dy * MOUSE_GAIN + this.pad.lookPitch
    if (touch?.active) {
      out.lookYaw += touch.lookYaw
      out.lookPitch += touch.lookPitch
      touch.lookYaw = touch.lookPitch = 0
    }
    out.held = this.held
    out.pressed = this.pressed
    out.released = this.released
    this.dx = this.dy = this.pressed = this.released = 0
  }

  clear(): void {
    this.keys.clear()
    this.pad.clear()
    this.touch?.clear()
    this.mouse = this.held = this.pressed = this.released = 0
    this.dx = this.dy = 0
    this.firstMotion = this.locked
  }

  dispose(): void {
    this.enable(false)
    this.navigation.listen(undefined)
    this.events.abort()
    if (document.pointerLockElement === this.canvas) document.exitPointerLock()
  }

  // Request inside the player's gesture, never from a rendering or test browser.
  // Older browsers signal success/failure only through the document events.
  async capture(explicit = false): Promise<void> {
    if (this.touch?.active || navigator.webdriver || window.gameCamera || this.locking) return
    if (!explicit && !this.autoCapture) return
    if (document.pointerLockElement || !this.canvas.requestPointerLock) return
    if (navigator.userActivation?.isActive === false || !document.hasFocus()) return
    this.locking = true
    try {
      await this.canvas.requestPointerLock()
    } catch (error) {
      this.lockDenied()
      if (!(error instanceof DOMException)) throw error
    }
    if (this.events.signal.aborted && document.pointerLockElement === this.canvas) {
      document.exitPointerLock()
    }
  }

  private gameTarget(target: EventTarget | null): boolean {
    return (
      target === this.canvas ||
      (this.reviewing && target instanceof Element && !!target.closest('#replay')) ||
      target === document.body ||
      target === document.documentElement ||
      target === document ||
      target === window
    )
  }

  // Latch transitions of the union, not each device. A short click keeps both
  // edges; releasing one Shift or trigger cannot cancel a second held source.
  private latch(): void {
    let next = this.mouse | this.pad.held | (this.touch?.held ?? 0)
    for (const key of this.keys) next |= bindings[key]
    this.pressed |= next & ~this.held
    this.released |= this.held & ~next
    this.held = next
  }

  private readonly keyDown = (event: KeyboardEvent): void => {
    // WASD (zero-bit axes) can be held across the cut, even after changing
    // shots. Keyup still removes a tap; no new attack or lock can be queued.
    if (
      (this.reviewing && bindings[event.code] !== 0) ||
      (event.code !== 'KeyL' && !Object.hasOwn(bindings, event.code)) ||
      !this.gameTarget(event.target) ||
      event.defaultPrevented ||
      event.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return
    event.preventDefault()
    if (event.repeat || this.keys.has(event.code)) return
    if (event.code === 'KeyL') {
      if (event.isTrusted) void this.capture(true)
      return
    }
    this.keys.add(event.code)
    this.latch()
  }

  private readonly keyUp = (event: KeyboardEvent): void => {
    if (this.keys.delete(event.code)) this.latch()
  }

  private readonly lockDenied = (): void => {
    this.locking = false
  }

  private readonly lockChange = (): void => {
    this.locking = false
    const locked = document.pointerLockElement === this.canvas
    if (this.locked && !locked) {
      if (this.touch?.active) {
        this.mouse = this.dx = this.dy = 0
        this.latch()
      } else this.clear()
    }
    this.firstMotion = locked && !this.locked
    this.locked = locked
  }

  private readonly mouseDown = (event: MouseEvent): void => {
    if (this.touch?.active || this.reviewing || event.defaultPrevented) return
    if (event.button !== 0 && event.button !== 2) return
    if (event.isTrusted && !this.locked && !event.ctrlKey) void this.capture()
    this.mouse |= event.button === 0 ? Action.Combo : Action.Power
    this.latch()
  }

  private readonly mouseUp = (event: MouseEvent): void => {
    if (!this.mouse || (event.button !== 0 && event.button !== 2)) return
    this.mouse &= ~(event.button === 0 ? Action.Combo : Action.Power)
    this.latch()
  }

  private readonly mouseMove = (event: MouseEvent): void => {
    if (this.touch?.active) return
    if (this.firstMotion) {
      // An explicit lock can synthesize a warp from the old position.
      this.firstMotion = false
      return
    }
    if (!this.locked) {
      // Recover a release outside the window without grabbing the pointer.
      const previous = this.mouse
      if (!(event.buttons & 1)) this.mouse &= ~Action.Combo
      if (!(event.buttons & 2)) this.mouse &= ~Action.Power
      if (previous !== this.mouse) this.latch()
      // Hold Ctrl to reposition between turns without moving the camera.
      if (event.ctrlKey || event.target !== this.canvas) return
    }
    if (this.reviewing) return
    this.dx += event.movementX
    this.dy += event.movementY
  }

  private readonly padChange = (axes: readonly number[], buttons: number): void => {
    const previous = this.pad.held
    this.pad.update(axes, buttons, this.reviewing ? 'replay' : !!this.playing && this.gameTarget(document.activeElement))
    if (this.pad.held !== previous) this.latch()
  }
}
