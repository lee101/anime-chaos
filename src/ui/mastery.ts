import { cities, ranks, rivals, type Career } from '../play/career'
import type { District } from '../core/world'
import { coasts, roster, titans, type Intent } from './display'

const districts = Object.keys(cities) as District[]
const crown = `<svg viewBox="0 0 28 21" aria-hidden="true"><path d="m2 6 7 5 5-9 5 9 7-5-3 12H5Z"/></svg>`

export class Mastery {
  private readonly panel: HTMLElement
  private readonly link: HTMLButtonElement
  private readonly rows: NodeListOf<HTMLButtonElement>
  private selected = 0

  constructor(
    root: HTMLElement,
    private readonly career: Career,
    private readonly save: () => void,
    private readonly toggle: () => void,
  ) {
    root.insertAdjacentHTML(
      'beforeend',
      `<section class="mastery" aria-label="Career" hidden>
      <h2></h2><p class="crowns"></p>
      <h3>Rampage <span>Defeat Skyrend</span></h3><div class="medals cities"></div>
      <h3>Rival Battle <span>Defeat each kaiju</span></h3><div class="medals rivals"></div>
      <h3>Style <span>Cosmetic only</span></h3>
      <div class="hides">${ranks.map((r, i) => `<button type="button" data-hide="${i}"><i></i>${r.hide}<span></span></button>`).join('')}</div>
      <p class="mastery-guide"><b class="keys-only">↑ ↓</b><b class="pad-only">D-pad</b> Select &emsp; <b class="keys-only">Enter</b><b class="pad-only">A</b> Equip &emsp; <b class="keys-only">Esc</b><b class="pad-only">B</b> Back</p>
    </section>
    <button type="button" class="career-link"><kbd class="keys-only">K</kbd><kbd class="pad-only">Y</kbd><strong></strong>${crown}<span></span></button>`,
    )
    this.panel = root.querySelector('.mastery')!
    this.link = root.querySelector('.career-link')!
    this.link.onclick = toggle
    this.rows = this.panel.querySelectorAll('button')
    this.rows.forEach((button, index) => {
      button.onfocus = () => {
        this.selected = index
      }
      button.onclick = () => this.equip(index)
    })
  }

  get open(): boolean {
    return !this.panel.hidden
  }

  show(open: boolean): void {
    const { career, panel, link } = this
    panel.hidden = !open
    link.setAttribute('aria-expanded', String(open))
    link.querySelector('strong')!.textContent = open ? 'Back' : 'Career'
    link.querySelector('span')!.textContent = `${career.count} / 6`
    if (!open) return
    panel.querySelector('h2')!.textContent = ranks[career.rank].title
    const next = ranks[career.rank + 1]
    panel.querySelector('.crowns')!.textContent = next
      ? `${career.count} / 6 crowns  ·  ${next.hide} unlocks at ${next.crowns}`
      : 'All six crowns earned'
    const badge = (name: string, mark: number) => {
      const won = career.has(mark)
      return `<span class="${won ? 'earned' : ''}" aria-label="${name}: ${won ? 'won' : 'not won'}">${crown}${name}</span>`
    }
    panel.querySelector('.cities')!.innerHTML = districts
      .map((id) => badge(coasts[id].name, cities[id]))
      .join('')
    panel.querySelector('.rivals')!.innerHTML = roster
      .map((id) => badge(titans[id].name, rivals[id]))
      .join('')
    this.rows.forEach((button, i) => {
      button.disabled = i > career.rank
      button.setAttribute('aria-pressed', String(i === career.hide))
      button.querySelector('span')!.textContent = button.disabled
        ? `${ranks[i].crowns} ${i === 1 ? 'crown' : 'crowns'}`
        : i === career.hide
          ? 'Equipped'
          : 'Equip'
    })
    this.rows[career.hide].focus({ preventScroll: true })
  }

  private equip(index: number): void {
    this.career.equip(index)
    this.save()
    this.toggle()
  }

  input(intent: Intent): void {
    if (intent === 'back' || intent === 'pause') return this.toggle()
    if (intent === 'confirm') return this.equip(this.selected)
    if (intent === 'replay') return
    const n = this.career.rank + 1
    const step = intent === 'left' || intent === 'up' ? -1 : 1
    this.rows[(this.selected + step + n) % n].focus({ preventScroll: true })
  }
}
