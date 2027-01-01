import { length, transformPoint, v3, type V3 } from '../core/math'
import { assignments } from '../core/reportage'
import { renderView } from '../core/scene'
import { STEP, type Titan } from '../core/world'
import { ROLL } from '../play/dispatch'
import type { Slice } from '../play/slice'
import { modes, subjectName } from './display'
import './field-hud.css'

const briefs = { portrait: 'Titan’s head', power: 'Roar or attack', impact: 'Hit or collapse' }

function key(mouse: string, pad: string): string {
  return `<kbd data-mouse="${mouse}" data-pad="${pad}">${mouse}</kbd>`
}

function show(node: HTMLElement, visible: boolean): void {
  if (node.hidden === visible) node.hidden = !visible
}

function inFrame(p: V3, half: number, aspect: number): boolean {
  const height = -p.z * half
  return Math.abs(p.x) <= height * aspect && Math.abs(p.y) <= height
}

// This layer reads the submitted lens, never the AI's sights or action bits.
// Keep no world or exposure references when the player goes back to the title.
export class FieldHud {
  readonly node = document.createElement('section')
  private readonly keys: NodeListOf<HTMLElement>
  private readonly mouse: HTMLElement
  private readonly replay: HTMLElement
  private readonly event: HTMLElement
  private readonly count: HTMLElement
  private readonly magazine: HTMLElement
  private readonly score: HTMLElement
  private readonly best: NodeListOf<HTMLElement>
  private readonly receipt: HTMLElement
  private readonly result: HTMLElement
  private readonly caption: HTMLElement
  private readonly name: HTMLElement
  private readonly range: Text
  private readonly edge: HTMLElement
  private readonly shutter: HTMLElement
  private readonly zoom: Text
  private readonly meter: HTMLElement
  private readonly view = new Float32Array(16)
  private readonly first = v3()
  private readonly second = v3()
  private subject?: Titan
  private side = ''
  private metres = -1
  private magnification = -1
  private level = -1
  private ready?: boolean
  private braced = false
  private taken = -1
  private opening = true

  constructor(root: HTMLElement, private readonly interactive: boolean) {
    this.node.className = 'field-hud fh-opening'
    this.node.classList.toggle('fh-passive', !interactive)
    this.node.setAttribute('aria-label', modes.dispatch.name)
    this.node.innerHTML = `
      <header>
        <div class="fh-title">
          <svg aria-hidden="true" viewBox="0 0 32 32">
            <path d="M16 2a14 14 0 1 0 0 28 14 14 0 1 0 0-28Z"/>
            <path d="M3 11h16M14 2l8 14M27 7l-8 14M29 21H13M18 30l-8-14M5 25l8-14"/>
          </svg>
          <strong>${modes.dispatch.name}</strong><b></b><span></span>
        </div>
        <div class="fh-input fh-album">${key('Esc', 'Menu')} Album <span></span></div>
        <div class="fh-replay" hidden>${key('V', 'R3')} Replay <span></span></div>
      </header>
      <div class="fh-brief" aria-label="Best photos">
        ${assignments.map((a) => `
          <div><span>${a}</span><b></b><small>${briefs[a]}</small></div>`).join('')}
      </div>
      <div class="fh-mission">File all three before the knockout</div>
      <div class="fh-receipt" role="status" hidden><b></b><span></span></div>
      <div class="fh-reticle" aria-hidden="true">
        <svg viewBox="0 0 76 50">
          <path id="fh-corners" d="M1 13V1h13M62 1h13v12M75 37v12H62M14 49H1V37"/>
          <use href="#fh-corners"/>
        </svg>
        <i></i><i></i><i></i><i></i>
      </div>
      <div class="fh-edge" aria-hidden="true"></div>
      <footer>
        <div class="fh-input fh-guide">
          <span>${key('WASD', 'LS')} Walk</span><span>${key('Shift', 'L3')} Sprint</span>
          <span>${key('Mouse', 'RS')} Look</span><span>${key('V', 'R3')} Replay</span>
          <div class="fh-mouse"><kbd>L</kbd> Capture mouse · <kbd>Ctrl</kbd> Reposition</div>
        </div>
        <div class="fh-optics">
          <div class="fh-target">
            <div><b></b> <span></span></div>
            <div class="fh-input"><small>Hold</small> ${key('C', 'LB')} Track</div>
          </div>
          <div class="fh-steady">
            <div>Steady <span><i></i></span></div>
            <div class="fh-input"><small>Hold</small> ${key('Space', 'A')} Crouch</div>
          </div>
          <div class="fh-zoom">
            <div></div>
            <div class="fh-input"><small>Hold</small> ${key('RMB', 'RT')} Zoom</div>
          </div>
          <div class="fh-shutter">
            <div></div>
            <div class="fh-input">${key('LMB', 'RB')} Shutter</div>
          </div>
        </div>
      </footer>`
    const get = (selector: string) => this.node.querySelector<HTMLElement>(selector)!
    const reading = (selector: string) => get(selector).appendChild(document.createTextNode(''))
    this.keys = this.node.querySelectorAll('kbd[data-pad]')
    this.mouse = get('.fh-mouse')
    this.replay = get('.fh-replay')
    this.event = get('.fh-replay span')
    this.count = get('.fh-title b')
    this.magazine = get('.fh-album span')
    this.score = get('.fh-title span')
    this.best = this.node.querySelectorAll('.fh-brief b')
    this.receipt = get('.fh-receipt')
    this.result = get('.fh-receipt b')
    this.caption = get('.fh-receipt span')
    this.name = get('.fh-target b')
    this.range = reading('.fh-target span')
    this.edge = get('.fh-edge')
    this.shutter = get('.fh-shutter > div')
    this.zoom = reading('.fh-zoom > div')
    this.meter = get('.fh-steady i')
    root.append(this.node)
  }

  prompt(pad: boolean, freeMouse: boolean): void {
    for (const k of this.keys) k.textContent = pad ? k.dataset.pad! : k.dataset.mouse!
    show(this.mouse, freeMouse)
  }

  // Range to a named, posed head, not a claim of unobstructed focus. Prefer
  // an in-frame head, then the one nearest the optical axis. A small angular
  // deadband keeps the readout from alternating on a centred two-shot.
  private bearing({ camera, options, player, rival }: Slice): void {
    renderView(camera, this.view)
    const a = transformPoint(this.view, player.mouth, this.first)
    const b = transformPoint(this.view, rival!.player.mouth, this.second)
    const da = length(a)
    const db = length(b)
    const half = Math.tan(camera.fovY * 0.5)
    const framedA = inFrame(a, half, camera.aspect)
    const framedB = inFrame(b, half, camera.aspect)
    const bias = this.subject === options.titan ? 0.015 : this.subject ? -0.015 : 0
    const useA = framedA !== framedB ? framedA : a.z * db <= b.z * da + bias * da * db
    const titan = useA ? options.titan : rival!.titan
    if (this.subject !== titan) {
      this.subject = titan
      this.name.textContent = subjectName(titan, options.titan)
    }
    const metres = Math.round(useA ? da : db)
    if (this.metres !== metres) {
      this.metres = metres
      this.range.data = `${metres} m`
    }
    let side = ''
    if (!framedA && !framedB) {
      const p = useA ? a : b
      if (p.z >= 0 || Math.abs(p.x) > Math.abs(p.y) * camera.aspect)
        side = p.x < 0 ? 'left' : 'right'
      else side = p.y > 0 ? 'up' : 'down'
    }
    if (this.side !== side) this.edge.dataset.side = this.side = side
  }

  update(w: Slice, highlight: string): void {
    const d = w.dispatch!
    const { last, lens } = d
    this.bearing(w)
    const zoom = Math.round(lens.zoom * 10)
    if (this.magnification !== zoom) {
      this.magnification = zoom
      this.zoom.data = `${(zoom * 0.1).toFixed(1)}×`
    }
    const level = Math.round(lens.steady * 10)
    if (this.level !== level) {
      this.level = level
      this.meter.style.transform = `scaleX(${level / 10})`
    }
    const braced = d.operator.crouch > 0.5
    if (this.braced !== braced) {
      this.braced = braced
      this.node.classList.toggle('fh-braced', braced)
    }
    const ready = d.ready
    if (this.ready !== ready) {
      this.ready = ready
      this.shutter.textContent = ready ? 'Ready' : 'Wait'
      this.node.classList.toggle('fh-wait', !ready)
    }
    if (this.opening && (d.taken || w.tick >= 9 / STEP)) {
      this.opening = false
      this.node.classList.remove('fh-opening')
    }
    if (this.taken !== d.taken) {
      this.taken = d.taken
      this.magazine.textContent = `${d.roll.length}/${ROLL}`
      this.count.textContent = d.complete ? 'Filed' : `${d.count} / ${assignments.length}`
      this.score.textContent = `${d.total} pts`
      for (let i = 0; i < assignments.length; i++) {
        const best = d.best[assignments[i]!]
        const slot = this.best[i]!
        slot.textContent = best ? String(best.points) : '—'
        slot.parentElement!.classList.toggle('fh-filed', !!best)
      }
      if (last) {
        const { category, points, serial } = last
        const best = category && d.best[category]?.serial === serial
        const credit = category ? `${category} ${points}${best ? ' · New best' : ''}` : 'Unscored'
        this.result.textContent = `Frame ${serial}  /  ${credit}`
        this.caption.textContent = serial === ROLL
          ? 'Roll full · Pin keepers in Album'
          : last.advice ?? (last.subject ? `${subjectName(last.subject, w.options.titan)} · ${last.caption}` : last.caption)
        this.receipt.classList.toggle('fh-filed', !!best)
      }
    }
    show(this.receipt, !!last && w.tick - last.tick < 3 / STEP)
    const replay = this.interactive && !this.opening && !!highlight
    show(this.replay, replay)
    if (replay && this.event.textContent !== highlight) this.event.textContent = highlight
  }
}
