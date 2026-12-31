import type { Device, Intent } from '../ui/display'

type Direction = 'up' | 'down' | 'left' | 'right'
type PadListener = (axes: readonly number[], buttons: number) => void

// Bit positions follow the Gamepad API's standard mapping, not a particular vendor.
export enum Button {
  A = 1 << 0,
  B = 1 << 1,
  X = 1 << 2,
  Y = 1 << 3,
  LB = 1 << 4,
  RB = 1 << 5,
  LT = 1 << 6,
  RT = 1 << 7,
  Menu = 1 << 9,
  L3 = 1 << 10,
  R3 = 1 << 11,
  Up = 1 << 12,
  Down = 1 << 13,
  Left = 1 << 14,
  Right = 1 << 15,
}

export function padButtons(buttons: readonly GamepadButton[], previous: number): number {
  let down = 0
  for (let i = 0; i < Math.min(16, buttons.length); i++) {
    if (buttons[i].pressed) down |= 1 << i
  }
  // Keep a channel alive through small variations in trigger pressure.
  if (buttons[6]?.value > (previous & Button.LT ? 0.32 : 0.5)) down |= Button.LT
  if (buttons[7]?.value > (previous & Button.RT ? 0.32 : 0.5)) down |= Button.RT
  return down
}

export function padCommand(pressed: number, menu: boolean): Intent | undefined {
  if (pressed & Button.Menu) return 'pause'
  if (pressed & Button.R3) return 'replay'
  if (!menu) return
  if (pressed & Button.Y) return 'career'
  if (pressed & Button.B) return 'back'
  if (pressed & Button.A) return 'confirm'
}

export function padDirection(
  axes: readonly number[],
  down: number,
  previous?: Direction,
): Direction | undefined {
  if (down & Button.Up) return 'up'
  if (down & Button.Down) return 'down'
  if (down & Button.Left) return 'left'
  if (down & Button.Right) return 'right'
  const x = axes[0],
    y = axes[1]
  const ax = Math.abs(x),
    ay = Math.abs(y)
  const horizontal = x < 0 ? 'left' : 'right'
  const vertical = y < 0 ? 'up' : 'down'
  // Different engage/release thresholds, and a bias against flapping at a diagonal.
  if (previous === horizontal && ax > 0.36 && ax + 0.15 >= ay) return previous
  if (previous === vertical && ay > 0.36 && ay + 0.15 >= ax) return previous
  if (Math.max(ax, ay) >= 0.56) return ax > ay ? horizontal : vertical
}

class Controller {
  down = 0
  pressed = 0
  direction?: Direction
  turned = false
  private readonly sticks = [0, 0, 0, 0]

  constructor(readonly index: number) {}

  update({ axes, buttons }: Gamepad, menu: boolean): boolean {
    const down = padButtons(buttons, this.down)
    this.pressed = down & ~this.down
    this.down = down
    const direction = padDirection(axes, down, this.direction)
    this.turned = direction !== this.direction
    this.direction = direction
    // A held button or steady stick mustn't steal prompts back from the mouse.
    let moved = false
    for (let i = 0; i < 4; i += 2) {
      const x = axes[i],
        y = axes[i + 1]
      if (x * x + y * y < 0.24 * 0.24) {
        this.sticks[i] = this.sticks[i + 1] = 0
      } else if (Math.hypot(x - this.sticks[i], y - this.sticks[i + 1]) >= 0.2) {
        this.sticks[i] = x
        this.sticks[i + 1] = y
        moved = true
      }
    }
    // In menus, only an actual navigation input can claim the prompts or repeat.
    // Still track both sticks above so a steady hold isn't new motion on launch.
    if (menu) return (this.turned && !!direction) || !!padCommand(this.pressed, true)
    return !!this.pressed || moved || (this.turned && !!direction)
  }
}

const arrows: Readonly<Record<string, Direction>> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
}
const neutral = [0, 0, 0, 0]

export class Navigation {
  private readonly events = new AbortController()
  private readonly pads: Controller[] = []
  private active?: Controller
  private polling = true
  private current: Device = 'mouse'
  private repeating?: Direction
  private nextRepeat = 0
  private refocus = false
  private listener?: PadListener

  constructor(
    private readonly handler: (intent: Intent) => void,
    private readonly device: (d: Device) => void,
    private readonly context: () => 'play' | 'menu' | 'replay',
  ) {
    const options = { signal: this.events.signal, capture: true }
    window.addEventListener('keydown', this.keyDown, options)
    window.addEventListener('keyup', this.keyUp, options)
    window.addEventListener('mousedown', this.mouse, options)
    window.addEventListener('mousemove', this.mouse, options)
    window.addEventListener('blur', this.suspend, options)
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) this.suspend()
      },
      options,
    )
    window.addEventListener(
      'gamepadconnected',
      () => {
        this.polling = true
      },
      options,
    )
    window.addEventListener(
      'gamepaddisconnected',
      ({ gamepad }) => this.disconnect(gamepad.index),
      options,
    )
  }

  // Deliver every hardware sample, even on refreshes without a simulation tick.
  listen(listener?: PadListener): void {
    this.listener = listener
  }

  poll(): void {
    const menu = this.context() !== 'play'
    if (!menu) this.repeating = undefined
    if (document.hidden || !document.hasFocus() || this.events.signal.aborted) return
    const refocus = this.refocus
    this.refocus = false
    const pads = this.readPads()
    if (pads) {
      if (this.active && !pads[this.active.index]?.connected) {
        this.disconnect(this.active.index)
        return
      }
      for (const pad of pads) {
        if (!pad?.connected || pad.mapping !== 'standard') continue
        const controller = (this.pads[pad.index] ??= new Controller(pad.index))
        if (controller.update(pad, menu) && !refocus) {
          if (controller !== this.active) this.repeating = undefined
          this.active = controller
          this.use('pad')
        }
      }
      const pad = this.active
      if (pad) {
        this.listener?.(pads[pad.index]!.axes, pad.down)
        if (refocus) return
        const command = padCommand(pad.pressed, menu)
        if (command) {
          this.repeating = undefined
          this.handler(command)
          return
        }
        if (menu && pad.turned && this.current === 'pad') {
          this.repeating = undefined
          if (pad.direction) this.startRepeat(pad.direction)
          return
        }
      }
    }
    if (this.repeating && performance.now() >= this.nextRepeat) {
      this.nextRepeat = performance.now() + 145
      this.handler(this.repeating)
    }
  }

  dispose(): void {
    this.events.abort()
    this.listener = undefined
    this.repeating = undefined
  }

  private readPads(): (Gamepad | null)[] | undefined {
    if (!this.polling) return
    try {
      const pads = navigator.getGamepads?.()
      if (!pads?.length) this.polling = false // gamepadconnected wakes polling
      return pads
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error
      this.polling = false
    }
  }

  private disconnect(index: number): void {
    delete this.pads[index]
    if (this.active?.index !== index) return
    this.active = undefined
    this.listener?.(neutral, 0)
    if (this.current !== 'pad') return
    this.use('mouse')
    if (this.context() === 'play') this.handler('pause')
  }

  private readonly suspend = (): void => {
    this.repeating = undefined
    this.refocus = true
  }

  private use(device: Device): void {
    if (this.current === device) return
    this.current = device
    this.repeating = undefined
    this.device(device)
  }

  private startRepeat(direction: Direction): void {
    // A camera change is a cut, not a scrolling list. Scouting a new
    // seat can itself hold up the keyup event past the repeat deadline.
    this.repeating = this.context() === 'replay' ? undefined : direction
    this.nextRepeat = performance.now() + 390
    this.handler(direction)
  }

  private readonly mouse = (event: MouseEvent): void => {
    if (event.type === 'mousedown' || Math.abs(event.movementX) + Math.abs(event.movementY) >= 2) {
      this.repeating = undefined
      this.use('mouse')
    }
  }

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    )
      return
    // Escape and the first menu command can arrive between two frames.
    const menu = this.context() !== 'play'
    const code = event.code || event.key
    const direction = menu && arrows[code]
    let command: Intent | undefined
    if (code === 'Escape') command = menu ? 'back' : 'pause'
    else if (code === 'Pause' || code === 'ContextMenu') command = 'pause'
    else if (code === 'KeyV') command = 'replay'
    else if (menu && code === 'KeyK') command = 'career'
    else if (menu && (code === 'Enter' || code === 'NumpadEnter')) command = 'confirm'
    if (!direction && !command) {
      if (!event.repeat && code !== 'F3') this.use('mouse')
      return
    }
    event.preventDefault()
    if (event.repeat) return
    this.use('mouse')
    if (direction) this.startRepeat(direction)
    else if (command) {
      this.repeating = undefined
      this.handler(command)
    }
  }

  private readonly keyUp = (event: KeyboardEvent): void => {
    if (this.current === 'mouse' && this.repeating === arrows[event.code || event.key]) {
      this.repeating = undefined
    }
  }
}
