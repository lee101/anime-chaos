import { DEG } from '../core/math'
import { Action } from '../core/world'
import type { Intent } from '../ui/display'
import '../ui/touch.css'

interface Finger {
  button: HTMLButtonElement | null
  action: number
  x: number
  y: number
}

// Reuse the live maneuver glyphs, blocks, counters and cooldown bars. Only the
// legends become buttons; there is no second attack strip over the instruments.
const attacks = [
  [Action.Combo, 'Strike'], [Action.Power, 'Power'], [Action.Clinch, 'Grab'],
  [Action.Smash, 'Smash'], [Action.Tail, 'Sweep'], [Action.Stomp, 'Stomp'], [Action.Roar, 'Roar'],
] as const

function key(action: Action | 'pause' | 'replay', label: string, path = ''): string {
  const icon = path ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>` : ''
  return `<button type="button" class="touch-key" tabindex="-1" value="${action}">${icon}${label}</button>`
}

const layout = `
  <div class="touch-left">
    <div class="touch-row">
      ${key(Action.Sprint, 'Brace', 'M4 4l8-2 8 2v7q0 7-8 11-8-4-8-11zM8 11l4 4 4-4')}
      ${key(Action.Power, 'Zoom', 'M15 15l6 6M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0m4 0h6m-3-3v6')}
      ${key(Action.Watch, 'Follow', 'M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5M8 12h8m-4-4v8')}
    </div>
    <div class="touch-stick" role="group" aria-label="Move · push to the edge to sprint"><span>Sprint</span><i></i></div>
  </div>
  <div class="touch-row touch-nav">
    ${key('replay', 'Replay', 'M3 4v6h6M4 10a8 8 0 1 1 1 7m6-9v8l5-4z')}
    ${key('pause', 'Pause', 'M8 5v14M16 5v14')}
  </div>
  <div class="touch-row touch-field">
    ${key(Action.Stomp, 'Crouch', 'M5 20h14M6 9l6 6 6-6M6 3l6 6 6-6')}
    ${key(Action.Combo, 'Shutter', 'M2 7h5l2-3h6l2 3h5v13H2zM8 13a4 4 0 1 0 8 0 4 4 0 1 0-8 0')}
  </div>`

export class Touch {
  active = false
  held = 0
  moveRight = 0
  moveForward = 0
  lookYaw = 0
  lookPitch = 0
  private playing = false
  private readonly fingers = new Map<number, Finger>()
  private moving?: Finger
  private radius = 0
  private gain = 0
  private root?: HTMLElement
  private knob!: HTMLElement
  private power!: HTMLButtonElement
  private change!: () => void

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly intent: (value: Intent) => void,
    private readonly prompts: () => void,
  ) {}

  connect(signal: AbortSignal, change: () => void): void {
    this.change = change
    // maxTouchPoints alone also matches laptops driven entirely by a mouse.
    const coarse = matchMedia('(pointer: coarse)')
    const options = { signal, capture: true }
    coarse.addEventListener('change', () => this.layout(coarse.matches), options)
    window.addEventListener('pointerdown', this.down, options)
    window.addEventListener('pointermove', this.move, options)
    window.addEventListener('pointerup', this.up, options)
    window.addEventListener('pointercancel', this.up, options)
    window.addEventListener('lostpointercapture', this.up, options)
    window.addEventListener('keydown', e => { if (!e.repeat) this.hardware() }, options)
    window.addEventListener('resize', () => this.clear(), options)
    signal.addEventListener('abort', () => this.layout(false))
    this.layout(coarse.matches)
  }

  hardware(): void {
    if (!this.fingers.size) this.layout(false)
  }

  private layout(on: boolean): void {
    if (this.active === on) return
    this.active = on
    this.clear()
    document.documentElement.classList.toggle('touch-play', on)
    if (on) {
      if (document.pointerLockElement === this.canvas) document.exitPointerLock()
      if (!this.root) this.mount()
      this.play(this.playing)
      this.dialog()
    }
    this.prompts()
  }

  private mount(): void {
    const root = this.root = document.createElement('section')
    root.id = 'touch-controls'
    root.setAttribute('aria-label', 'Touch controls')
    root.innerHTML = layout
    this.knob = root.querySelector('.touch-stick i')!
    // Native accessibility activation has no pointer sequence.
    root.addEventListener('click', event => {
      if (!this.playing || event.detail || !(event.target instanceof HTMLButtonElement)) return
      const { value } = event.target
      if (value === 'pause' || value === 'replay') this.intent(value)
    })
    document.body.append(root)
    document.querySelectorAll('#instruments .maneuver').forEach((slot, i) => {
      const [action, label] = attacks[i]
      slot.insertAdjacentHTML('beforeend', key(action, label))
      if (action === Action.Power) this.power = slot.querySelector('button')!
    })
    document.querySelector('.db-controls:not(.db-camera) header')!.insertAdjacentHTML('afterend', `
      <p class="touch-guide"><strong>Left stick</strong> to move. Push to the edge to sprint. Drag the view to aim. Tap Follow to toggle, hold to track.</p>
      <p class="touch-guide"><strong>Strike</strong> three times to finish a combo. Hold your power and drag to aim. Hold Brace while standing still to resist a hit.</p>
      <p class="touch-guide touch-grab"><strong>Hold Grab</strong> to seize, catch or rip. Drag to aim, steer with the stick and release to throw.</p>
      <p class="touch-guide touch-counter"><strong>Roar</strong> as missiles approach to deflect them.</p>`)
    document.querySelector('.db-camera')!.insertAdjacentHTML('beforeend', `
      <p class="touch-guide">Move with the stick. Drag to frame. Hold Track, Crouch or Zoom while tapping Shutter. Open Album to review.</p>`)
  }

  dialog(): void {
    if (!this.active) return
    // The briefing is rebuilt for every encounter; keep hardware bindings
    // intact for a device switch while the dialog is still open.
    const labels: Record<string, string> = {
      F: 'Grab', 'A/D': 'the stick', Shift: 'Brace', R: 'Roar',
      RMB: document.getElementById('ability')!.textContent!,
    }
    for (const el of document.querySelectorAll<HTMLElement>('.db-brief .db-keys'))
      el.dataset.touch = labels[el.textContent!]
  }

  play(on: boolean): void {
    this.playing = on
    if (!on) this.clear()
    if (!this.root) return
    this.root.hidden = !on
    if (!on) return
    const field = document.getElementById('hud')!.classList.contains('field-active')
    const label = (action: Action | 'pause', name: string) => {
      this.root!.querySelector(`button[value="${action}"]`)!.lastChild!.textContent = name
    }
    label(Action.Watch, field ? 'Track' : 'Follow')
    this.root.querySelector<HTMLElement>(`button[value="${Action.Sprint}"]`)!.hidden = field
    this.root.querySelector<HTMLElement>(`button[value="${Action.Power}"]`)!.hidden = !field
    label('pause', field ? 'Album' : 'Pause')
    this.power.textContent = document.getElementById('ability')!.textContent
    this.root.querySelector<HTMLElement>('[value="replay"]')!.hidden = !field && document.getElementById('film-key')!.hidden
  }

  clear(): void {
    for (const finger of this.fingers.values()) finger.button?.classList.remove('down')
    this.fingers.clear()
    this.center()
    this.lookYaw = this.lookPitch = 0
    this.sync()
  }

  private center(): void {
    if (!this.moving) return
    this.moving = undefined
    this.moveRight = this.moveForward = 0
    this.knob.style.transform = ''
    this.knob.parentElement!.classList.remove('running')
  }

  // Two thumbs can overlap on a key or both request sprint. No falling
  // edge until the last source lifts, even if one contact was cancelled.
  private sync(): void {
    let mask = 0
    for (const finger of this.fingers.values()) mask |= finger.action
    if (mask === this.held) return
    this.held = mask
    this.change()
  }

  private readonly down = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') return this.hardware()
    this.layout(true)
    if (!this.playing || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('.touch-key')
    const stick = event.target.closest('.touch-stick')
    if (!button && !stick && event.target !== this.canvas) return
    event.preventDefault()
    if (this.moving && stick) return
    const x = event.clientX, y = event.clientY
    const finger = { button, action: Number(button?.value) || 0, x, y }
    this.fingers.set(event.pointerId, finger)
    event.target.setPointerCapture(event.pointerId)
    this.gain = 105 * DEG / Math.min(500, innerWidth, innerHeight)
    if (button) button.classList.add('down')
    else if (!this.moving && (stick || (x < innerWidth * 0.4 && y > innerHeight * 0.45))) {
      const rect = this.knob.parentElement!.getBoundingClientRect()
      this.radius = rect.width / 2
      this.moving = finger
      if (stick) {
        finger.x = rect.x + this.radius
        finger.y = rect.y + this.radius
        this.steer(finger, x, y)
      }
    }
    this.sync()
  }

  private steer(finger: Finger, x: number, y: number): void {
    const dx = (x - finger.x) / this.radius, dy = (y - finger.y) / this.radius
    const r = Math.hypot(dx, dy)
    const gain = r < 0.12 ? 0 : Math.min(1, (r - 0.12) / 0.6) / r
    this.moveRight = dx * gain
    this.moveForward = -dy * gain
    const t = 0.64 * this.radius / Math.max(1, r)
    this.knob.style.transform = `translate(${dx * t}px, ${dy * t}px)`
    const run = r >= (finger.action ? 0.8 : 0.96)
    if (run === !!finger.action) return
    this.knob.parentElement!.classList.toggle('running', run)
    finger.action = run ? Action.Sprint : 0
    this.sync()
  }

  private readonly move = (event: PointerEvent): void => {
    if (!this.active) return
    if (event.pointerType === 'mouse' && (event.movementX || event.movementY)) return this.hardware()
    const finger = this.fingers.get(event.pointerId)
    if (!finger) return
    const x = event.clientX, y = event.clientY
    if (finger === this.moving) return this.steer(finger, x, y)
    // An aiming thumb can stay on the beam or the payload while steering;
    // no third hand is needed to sweep a shot during a sprint.
    if (finger.button && !(finger.action & (Action.Power | Action.Clinch))) return
    this.lookYaw += (x - finger.x) * this.gain
    this.lookPitch += (y - finger.y) * this.gain
    finger.x = x
    finger.y = y
  }

  private readonly up = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') return
    const finger = this.fingers.get(event.pointerId)
    if (!finger) {
      // A thumb still resting on the stick suppresses native secondary
      // clicks. Route a second thumb's tap through the focused menu item.
      const button = event.target
      if (
        !this.playing && !event.isPrimary && event.type === 'pointerup' &&
        button instanceof HTMLButtonElement && button.matches('#debrief nav button') &&
        button.contains(document.elementFromPoint(event.clientX, event.clientY))
      ) {
        button.focus({ preventScroll: true })
        this.intent('confirm')
      }
      return
    }
    this.fingers.delete(event.pointerId)
    if (finger === this.moving) this.center()
    this.sync()
    const { button } = finger
    if (!button) return
    for (const other of this.fingers.values()) if (other.button === button) return
    button.classList.remove('down')
    if (event.type !== 'pointerup' || finger.action) return
    if (button.contains(document.elementFromPoint(event.clientX, event.clientY)))
      this.intent(button.value as Intent)
  }
}
