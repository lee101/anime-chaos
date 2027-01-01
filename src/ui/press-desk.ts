import { assignments, type Assignment, type Exposure } from '../core/reportage'
import type { SceneOptions } from '../core/world'
import { PINS, type Dispatch } from '../play/dispatch'
import { edition, type Negative } from '../play/edition'
import { subjectName, type Intent } from './display'
import './press-desk.css'

const layout = `
  <div class="pd-picks" role="group" aria-label="Best by assignment"></div>
  <button type="button" class="pd-print" aria-expanded="false">
    <span class="pd-mat"><img alt="" decoding="sync"><span class="pd-status" role="status"></span></span>
    <span class="pd-label" aria-live="polite" aria-atomic="true">
      <b></b><span class="pd-caption"></span><span class="pd-size">Enlarge</span>
    </span>
  </button>
  <div class="pd-strip">
    <button type="button" class="pd-prev" aria-label="Previous photo">‹</button>
    <div class="pd-film" role="group" aria-label="Film roll"></div>
    <button type="button" class="pd-next" aria-label="Next photo">›</button>
  </div>
  <div class="pd-tools">
    <button type="button" class="pd-pin" aria-pressed="false"></button>
    <button type="button" class="pd-pick" aria-pressed="false">Pick</button>
    <span class="pd-meta"></span>
  </div>
  <div class="pd-actions">
    <button type="button" class="pd-edition" aria-pressed="false" hidden>Front page</button>
    <a class="pd-save" download>Save JPEG</a>
  </div>`

function serial(photo: Exposure): string {
  return String(photo.serial).padStart(2, '0')
}

// One sheet per open dialog. Replay hides it in place; leaving the dialog
// detaches it, but only Dispatch can retire the underlying photographs.
export class PressDesk {
  private readonly sheet = document.createElement('section')
  private readonly print: HTMLButtonElement
  private readonly save: HTMLAnchorElement
  private readonly film: HTMLElement
  private readonly edition: HTMLButtonElement
  private page?: string
  private printing?: Record<Assignment, Exposure>
  private readonly pin: HTMLButtonElement
  private readonly pick: HTMLButtonElement
  private readonly roll: readonly Negative[]
  private index = -1
  active?: HTMLElement

  constructor(root: HTMLElement, private readonly scene: SceneOptions, private readonly album: Dispatch, onFocus: () => void) {
    const { roll, best } = album
    this.roll = roll
    this.sheet.className = 'pd-sheet'
    this.sheet.setAttribute('aria-label', 'Contact sheet')
    this.sheet.innerHTML = layout
    this.print = this.sheet.querySelector('.pd-print')!
    this.save = this.sheet.querySelector('.pd-save')!
    this.film = this.sheet.querySelector('.pd-film')!
    this.edition = this.sheet.querySelector('.pd-edition')!
    this.pin = this.sheet.querySelector('.pd-pin')!
    this.pick = this.sheet.querySelector('.pd-pick')!
    this.pin.onclick = () => {
      album.pin(roll[this.index])
      this.mark()
    }
    this.pick.onclick = () => {
      album.choose(roll[this.index])
      this.printing = undefined
      if (this.page) URL.revokeObjectURL(this.page)
      this.page = undefined
      this.mark()
    }
    if (album.complete) {
      this.edition.hidden = false
      this.edition.onclick = () => {
        if (this.onPage) this.select(this.index)
        else void this.publish(scene, edition(roll, album.picks)!)
      }
    }
    const mat = this.print.querySelector('img')!
    mat.onload = () => {
      this.print.querySelector('.pd-status')!.textContent = ''
    }
    this.sheet.addEventListener('focusin', (event) => {
      this.active = event.target as HTMLElement
      onFocus()
    })
    this.print.onclick = () => this.expand()
    this.sheet.querySelector<HTMLButtonElement>('.pd-prev')!.onclick = () => this.move(-1)
    this.sheet.querySelector<HTMLButtonElement>('.pd-next')!.onclick = () => this.move(1)
    const picks = this.sheet.querySelector('.pd-picks')!
    for (const category of assignments) {
      const photo = best[category]
      const pick = document.createElement('button')
      pick.type = 'button'
      pick.disabled = !photo
      pick.innerHTML = `<b>${category}</b> ${photo ? `Best #${serial(photo)} · ${photo.points}` : 'Not filed'}`
      if (photo) pick.onclick = () => this.select(roll.indexOf(photo))
      picks.append(pick)
    }

    roll.forEach((photo, index) => {
      const thumb = document.createElement('button')
      const picked = !!photo.category && best[photo.category] === photo
      thumb.type = 'button'
      thumb.classList.toggle('pd-best', picked)
      thumb.setAttribute(
        'aria-label',
        `Photo ${photo.serial}, ${picked ? 'best ' : ''}${photo.category ?? 'unscored'}, ${photo.points} points`,
      )
      thumb.innerHTML = `<img alt="" decoding="async"><span>${serial(photo)}</span>`
      thumb.onclick = () => this.select(index)
      this.film.append(thumb)
      const image = thumb.querySelector('img')!
      if (photo.url) image.src = photo.url
      else if (photo.ready) {
        thumb.setAttribute('aria-busy', 'true')
        void photo.ready.then(() => {
          if (!this.sheet.isConnected) return
          thumb.removeAttribute('aria-busy')
          if (photo.url) image.src = photo.url
          if (index === this.index && !this.onPage) this.develop(photo)
        })
      }
    })
    root.insertBefore(this.sheet, root.querySelector('footer'))
    this.select(roll.length - 1)
  }

  remove(): void {
    this.sheet.remove()
    if (this.page) URL.revokeObjectURL(this.page)
  }

  preview(): void {
    this.print.focus({ preventScroll: true })
  }

  input(intent: Intent): boolean {
    if (intent === 'left' || intent === 'right') {
      this.move(intent === 'left' ? -1 : 1)
      return true
    }
    if (!this.active) return false
    const enlarged = this.sheet.classList.contains('pd-full')
    if (intent === 'confirm') this.active.click()
    else if (enlarged && (intent === 'pause' || intent === 'back')) this.expand()
    else if (intent === 'up' || intent === 'down') {
      // The enlarged viewer wraps instead of moving to an invisible menu.
      const actions: HTMLElement[] = [this.print]
      if (!this.edition.hidden) actions.push(this.edition)
      if (this.pin.offsetWidth && !this.pin.disabled) actions.push(this.pin)
      if (this.pick.offsetWidth) actions.push(this.pick)
      if (this.save.href) actions.push(this.save)
      const i = Math.max(0, actions.indexOf(this.active)) + (intent === 'up' ? -1 : 1)
      if (!enlarged && !actions[i]) return false
      actions[(i + actions.length) % actions.length].focus({ preventScroll: true })
    } else return false
    return true
  }

  private expand(): void {
    const enlarged = this.sheet.classList.toggle('pd-full')
    this.print.setAttribute('aria-expanded', String(enlarged))
    this.print.querySelector('.pd-size')!.textContent = enlarged ? 'Close' : 'Enlarge'
    if (!enlarged) this.center()
    this.preview()
  }

  private move(step: number): void {
    this.select((this.index + step + this.roll.length) % this.roll.length)
  }

  private mark(): void {
    const { pins, picks } = this.album
    const current = this.roll[this.index]
    const pinned = pins.has(current)
    const picked = !!current.category && picks[current.category] === current
    this.pin.hidden = this.onPage
    this.pin.disabled = !pinned && pins.size === PINS
    this.pin.textContent = `${pinned ? 'Unpin' : 'Pin'} ${pins.size}/${PINS}`
    this.pin.setAttribute('aria-pressed', String(pinned))
    this.pick.hidden = this.onPage || !current.category || !current.points
    this.pick.textContent = picked ? 'Picked' : 'Pick'
    this.pick.title = picked ? 'Restore automatic choice' : 'Use this frame on the front page'
    this.pick.setAttribute('aria-pressed', String(picked))
    for (let i = 0; i < this.roll.length; i++) {
      const photo = this.roll[i]
      const thumb = this.film.children[i]
      const chosen = !!photo.category && picks[photo.category] === photo
      thumb.classList.toggle('pd-pinned', pins.has(photo))
      thumb.classList.toggle('pd-chosen', chosen)
      thumb.setAttribute('aria-description',
        [pins.has(photo) && 'Pinned', chosen && 'Front page pick'].filter(Boolean).join(', '))
    }
  }

  private select(index: number): void {
    if (this.index === index && !this.onPage) return this.preview()
    this.edition.setAttribute('aria-pressed', 'false')
    const initial = this.index < 0
    if (!initial) this.film.children[this.index].removeAttribute('aria-current')
    this.index = index
    const thumb = this.film.children[index]
    thumb.setAttribute('aria-current', 'true')
    const photo = this.roll[index]
    const best = thumb.classList.contains('pd-best') ? ' · Best' : ''
    const grade = photo.category ? `${photo.category} · ${photo.points} pts${best}` : 'Unscored'
    this.print.querySelector('b')!.textContent = `#${serial(photo)}  /  ${grade}`
    this.print.querySelector('.pd-caption')!.textContent = photo.caption
    const subject = photo.subject ? `${subjectName(photo.subject, this.scene.titan)}  ·  ` : ''
    const distance = photo.distance === undefined ? '' : `${Math.round(photo.distance)} m  ·  `
    this.sheet.querySelector('.pd-meta')!.textContent =
      `${subject}${distance}${photo.zoom.toFixed(1)}×  ·  ${photo.width} × ${photo.height}`
    this.mark()
    this.develop(photo)
    if (!this.sheet.classList.contains('pd-full')) this.center()
    if (!initial) this.preview()
  }

  private center(): void {
    // Scroll only the film, not the surrounding pause menu on small screens.
    const thumb = this.film.children[this.index] as HTMLElement
    this.film.scrollLeft = thumb.offsetLeft - (this.film.clientWidth - thumb.offsetWidth) / 2
  }

  private get onPage(): boolean {
    return this.edition.getAttribute('aria-pressed') === 'true'
  }

  private async publish(scene: SceneOptions, picks: Record<Assignment, Exposure>): Promise<void> {
    this.edition.setAttribute('aria-pressed', 'true')
    this.mark()
    this.film.children[this.index].removeAttribute('aria-current')
    this.print.querySelector('b')!.textContent = 'Front page'
    this.print.querySelector('.pd-caption')!.textContent = 'Special edition'
    this.sheet.querySelector('.pd-meta')!.textContent =
      assignments.map(key => `#${serial(picks[key])}`).join('  ·  ')
    this.preview()
    const filename = `field-report-${scene.district}-front-page.jpg`
    this.show(this.page, filename, 'Going to press…')
    if (this.page || this.printing) return

    // A print belongs only to this open roll. Reopening the album after
    // another shot must use the new winners, not the previous edition.
    this.printing = picks
    try {
      const [{ frontPage }] = await Promise.all([
        import('./newsprint'),
        ...assignments.map(key => picks[key].ready),
      ])
      if (!this.sheet.isConnected || this.printing !== picks) return
      if (assignments.some(key => !picks[key].url)) throw new Error('Photograph unavailable')
      const file = await frontPage(scene, picks)
      if (!this.sheet.isConnected || this.printing !== picks) return
      this.page = URL.createObjectURL(file)
      if (this.onPage) this.show(this.page, filename)
    } catch (error) {
      if (!this.sheet.isConnected || this.printing !== picks) return
      console.warn('Could not print front page', error)
      if (this.onPage) this.show(undefined, filename, 'Front page unavailable')
    } finally {
      if (this.printing === picks) this.printing = undefined
    }
  }

  private develop(photo: Exposure): void {
    const pending = this.film.children[this.index].hasAttribute('aria-busy')
    this.show(photo.url, `field-report-${serial(photo)}-${photo.category ?? 'outtake'}.jpg`,
      pending ? 'Developing…' : 'Image unavailable')
  }

  private show(url: string | undefined, filename: string, pending = ''): void {
    const image = this.print.querySelector('img')!
    const status = this.print.querySelector('.pd-status')!
    if (url) {
      status.textContent = 'Loading…'
      image.src = this.save.href = url
      this.save.download = filename
    } else {
      image.removeAttribute('src')
      this.save.removeAttribute('href')
      status.textContent = pending
    }
  }
}
