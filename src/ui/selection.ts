import { isDuel } from '../core/world'
import { alternate, avatar } from '../core/heroine'
import type { Career } from '../play/career'
import {
  coasts,
  heroine,
  lights,
  modes,
  opponent,
  roster,
  titans,
  type Device,
  type Intent,
  type Navigator,
  type Selection,
} from './display'
import { powerMarks } from './instruments'
import { masthead } from './masthead'
import { Mastery } from './mastery'
import './selection.css'

const playlists = Object.keys(modes) as (keyof typeof modes)[]
const enum Row {
  Power,
  City,
  Time,
  Mode,
  Rival,
}
const districts = Object.keys(coasts) as Selection['district'][]
const skies = Object.keys(lights) as Selection['light'][]

function turn<T>(values: readonly T[], value: T, step: number): T {
  return values[(values.indexOf(value) + step + values.length) % values.length]!
}

const chevron = `<svg aria-hidden="true" viewBox="0 0 20 32"><path d="M3 2 17 16 3 30"/></svg>`
const timeMarks = {
  afternoon:
    '<circle cx="12" cy="12" r="5"/><path d="M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2"/>',
  sunset: '<path d="M2 16h20M5 20h14M6 16a6 6 0 0 1 12 0M12 2v4M4 6l3 3m10 0 3-3"/>',
  night: '<path d="M20.5 15A9 9 0 0 1 9 3.5a9 9 0 1 0 11.5 11.5ZM18 3v6m-3-3h6"/>',
  storm: '<path d="M6 15a4 4 0 1 1-.3-8 6.5 6.5 0 0 1 12.4 1 4 4 0 1 1 .4 8M13 10l-4 6h5l-4 6"/>',
}
const cityMark = '<path d="M2 21h20M4 21V9h5v12m0-12V5l7-3v19m0-11h4v11M12 8v1m0 3v1m0 3v1"/>'
const modeMark = '<path d="M5 22V3m0 1h14l-3 5 3 5H5"/>'
const cameraMark = '<path d="M2 7h5l2-3h6l2 3h5v13H2Z"/><circle cx="12" cy="13" r="4"/>'
function selector(label: string, art?: string): string {
  const name = label.toLowerCase()
  const hero = label === 'Power' || label === 'Rival'
  const caption = hero
    ? '<span class="position"><b></b><i></i><i></i><i></i><span class="ordinal"></span></span>'
    : `<span class="caption"><svg viewBox="0 0 24 24" aria-hidden="true">${art}</svg>${label}</span>`
  return `<div class="bearing ${hero ? 'hero' : 'setting'}" role="group" aria-label="${label}">
    <button type="button" class="step previous" tabindex="-1" aria-label="Previous ${name}">${chevron}</button>
    <button type="button" class="reading" aria-label="Change ${name}">
      ${caption}
      <span class="value" aria-live="polite" aria-atomic="true"><strong></strong></span>
      ${hero ? '<span class="attack"><svg viewBox="0 0 48 48" aria-hidden="true"></svg><span></span></span>' : ''}
    </button>
    <button type="button" class="step next" tabindex="-1" aria-label="Next ${name}">${chevron}</button>
  </div>`
}

const legend = `<div class="legend">
  <span><kbd class="keys-only">↑ ↓</kbd><kbd class="pad-only">D-pad</kbd> Select</span>
  <span><kbd>← →</kbd> Change</span>
  <span class="return"><kbd class="keys-only">Esc</kbd><kbd class="pad-only">B</kbd> Back to power</span>
</div>`

const sound = `<button type="button" class="sound-toggle" aria-label="Mute sound" aria-pressed="false">
  <kbd class="keys-only">M</kbd>
  <svg aria-hidden="true" viewBox="0 0 28 24"><path d="M3 8h5l6-5v18l-6-5H3Z"/>
  <path class="on" d="M18 8q4 4 0 8m4-12q8 8 0 16"/><path class="off" d="m18 9 6 6m0-6-6 6"/></svg>
</button>`

export class SelectionScreen implements Navigator {
  private readonly rows: NodeListOf<HTMLElement>
  private readonly readings: NodeListOf<HTMLButtonElement>
  private readonly values: NodeListOf<HTMLElement>
  private readonly mastery: Mastery
  private readonly courses: HTMLElement
  private readonly go: HTMLButtonElement
  private readonly speaker: HTMLButtonElement
  private current!: Selection
  private active = Row.Power
  private launching = false

  constructor(
    private readonly root: HTMLElement,
    private readonly launch: (s: Selection) => void,
    private readonly preview: (s: Selection) => void,
    toggleSound: () => void,
    career: Career,
    save: () => void,
  ) {
    root.innerHTML = `<div class="courses">
      ${masthead}${sound}
      <a class="avatar-link" href="${avatar.file}" download="${avatar.download}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v13m-6-6 6 6 6-6M3 15v6h18v-6"/></svg>
        <span>Download VRM<small>${avatar.credit}</small></span>
      </a>
      <a class="avatar-switch" href="${alternate.url}">Play as ${alternate.name} ${chevron}</a>
      <a class="studio-link" href="./studio.html">Motion studio ${chevron}</a>
      ${selector('Power')}
      <div class="dock">
        ${selector('City', cityMark)}${selector('Time', timeMarks.afternoon)}${selector('Mode', modeMark)}
        <div class="departure"><button type="button" class="reading"><span></span>
          <kbd class="keys-only">Enter</kbd><kbd class="pad-only">A</kbd>
        </button></div>
      </div>
      ${selector('Rival')}
      <span class="versus" aria-hidden="true">VS</span>
      <p id="report-brief">
        <b>Photograph the AI duel from street level.</b>
        <span>File three shots before either titan falls.</span>
      </p>
      ${legend}
    </div>`
    this.courses = root.querySelector('.courses')!
    this.values = root.querySelectorAll('.value strong')
    this.rows = root.querySelectorAll('.bearing')
    this.readings = root.querySelectorAll('.bearing .reading')
    this.go = root.querySelector('.departure button')!
    this.go.onclick = () => this.start()
    this.speaker = root.querySelector('.sound-toggle')!
    this.speaker.onclick = () => {
      toggleSound()
      this.focus(this.active)
    }
    this.mastery = new Mastery(
      root,
      career,
      () => {
        save()
        this.preview(this.current)
      },
      () => this.toggleCareer(),
    )
    this.rows.forEach((row, index) => {
      row.addEventListener('focusin', () => this.mark(index))
      row.querySelectorAll('button').forEach((button) => {
        button.onclick = () => {
          this.focus(index)
          this.change(button.classList.contains('previous') ? -1 : 1)
        }
      })
    })
  }

  show(current: Selection): void {
    this.launching = false
    this.current = {
      ...current,
      mode: current.mode ?? 'rampage',
      rival: opponent(current.titan, current.rival),
    }
    this.courses.hidden = false
    this.mastery.show(false)
    this.playlist()
    this.identity(Row.Power, this.current.titan)
    this.identity(Row.Rival, this.current.rival!)
    this.lighting()
    this.focus(Row.Power)
  }

  private toggleCareer(): void {
    const open = !this.mastery.open
    this.courses.hidden = open
    this.mastery.show(open)
    if (!open) this.focus(this.active)
  }

  private playlist(): void {
    const mode = this.current.mode!
    const duel = isDuel(mode)
    const report = mode === 'dispatch'
    this.go.setAttribute('aria-label', modes[mode].launch)
    if (report) this.go.setAttribute('aria-describedby', 'report-brief')
    else this.go.removeAttribute('aria-describedby')
    this.go.querySelector('span')!.textContent = modes[mode].launch
    this.values[Row.Mode].textContent = modes[mode].name
    this.rows[Row.Mode].querySelector('.caption svg')!.innerHTML = report ? cameraMark : modeMark
    this.rows[Row.Power].querySelector('.position b')!.textContent = report ? 'AI 01' : duel ? 'You' : 'Power'
    this.rows[Row.Rival].querySelector('.position b')!.textContent = report ? 'AI 02' : 'Rival'
    this.rows[Row.Rival].hidden = !duel
    this.root.classList.toggle('duel', duel)
    this.root.dataset.mode = mode
  }

  device(value: Device): void {
    this.root.dataset.device = value
  }

  sound(muted: boolean): void {
    this.speaker.setAttribute('aria-pressed', String(muted))
    this.speaker.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound')
  }

  private start(): void {
    if (this.launching) return
    this.launching = true
    this.launch(this.current)
  }

  input(intent: Intent): void {
    if (this.launching || intent === 'replay') return
    if (intent === 'career') return this.toggleCareer()
    if (this.mastery.open) return this.mastery.input(intent)
    if (intent === 'back' || intent === 'pause') return this.focus(Row.Power)
    if (intent === 'confirm') {
      if (document.activeElement instanceof HTMLAnchorElement && this.root.contains(document.activeElement))
        return document.activeElement.click()
      if (document.activeElement === this.speaker) return this.speaker.click()
      if (document.activeElement?.classList.contains('career-link')) return this.toggleCareer()
      return this.start()
    }
    if (intent === 'up' || intent === 'down') {
      const n = this.rows.length
      const step = intent === 'up' ? -1 : 1
      let row = this.active
      do row = (row + step + n) % n
      while (this.rows[row].hidden)
      return this.focus(row)
    }
    this.focus(this.active)
    this.change(intent === 'left' ? -1 : 1)
  }

  private change(step: number): void {
    const s = this.current
    switch (this.active) {
      case Row.Mode:
        this.current = { ...s, mode: turn(playlists, s.mode!, step) }
        this.playlist()
        break
      case Row.Power: {
        const titan = turn(roster, s.titan, step)
        this.current = {
          ...s,
          titan,
          rival: opponent(titan, s.rival === titan ? s.titan : s.rival),
        }
        this.identity(Row.Power, titan)
        if (s.rival !== this.current.rival) this.identity(Row.Rival, this.current.rival!)
        break
      }
      case Row.Rival: {
        const rival = roster.find((id) => id !== s.titan && id !== s.rival)!
        this.current = { ...s, rival }
        this.identity(Row.Rival, rival)
        break
      }
      case Row.City: {
        const district = turn(districts, s.district, step)
        this.current = { ...s, district, light: coasts[district].light }
        this.lighting()
        break
      }
      case Row.Time:
        this.current = { ...s, light: turn(skies, s.light, step) }
        this.lighting()
        break
    }
    this.preview(this.current)
  }

  private lighting(): void {
    const { district, light } = this.current
    this.values[Row.City].textContent = coasts[district].name
    this.values[Row.Time].textContent = lights[light]
    this.rows[Row.Time].querySelector('.caption svg')!.innerHTML = timeMarks[light]
  }

  private identity(row: Row.Power | Row.Rival, titan: Selection['titan']): void {
    const index = roster.indexOf(titan)
    const hero = this.rows[row]
    this.values[row].textContent = row === Row.Power ? heroine : titans[titan].name
    hero.querySelector('.ordinal')!.textContent = `0${index + 1} / 0${roster.length}`
    hero.querySelectorAll('i').forEach((el, i) => el.classList.toggle('chosen', index === i))
    hero.querySelector('.attack span')!.textContent = titans[titan].attack
    hero.querySelector('.attack svg')!.innerHTML = powerMarks[titan]
  }

  private mark(index: number): void {
    this.rows[this.active].classList.remove('aimed')
    this.active = index
    this.rows[index].classList.add('aimed')
  }

  private focus(index: number): void {
    this.readings[index].focus({ preventScroll: true })
  }
}
