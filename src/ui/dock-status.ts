import { gateBed, gateTop, gateWidth, gateX, gateZ, leafZ } from '../city/drydock'
import { PLAYER_ID, waterLevel } from '../core/world'
import type { Slice } from '../play/slice'
import { missileLock } from './signals'
import './dock-status.css'

// Just the link between the two junctions, not the entire crane avenue.
export const crane = { x: -132, north: 34, south: 128 } as const

const cuts = ['', 'N×', 'S×', '×']
const labels = ['North gate', 'Middle gate', 'South gate']

export function gateLabel(w: Slice, id: number): string | undefined {
  if (!w.shutters) return
  for (let i = 0; i < labels.length; i++) {
    if (id === w.shutters.id(i)) return labels[i]
  }
}
const gauge = 1.5 // metres across the rule; the sounding itself is unbounded

function aimed(w: Slice): boolean {
  const { picked, aim, shutters } = w
  const firing = w.player.power === 'charging' || w.player.power === 'channeling'
  for (let i = 0; i < 3; i++) {
    const id = shutters!.id(i)
    if (picked?.id === id || (firing && aim.hit.id === id)) return true
  }
  // A look into the empty slip still counts after the last leaf is gone.
  if (!aim.targetFound || (picked?.kind !== 'water' && picked?.kind !== 'terrain')) return false
  const { x, z } = aim.target
  return x >= gateX - 1.5 && x <= crane.x + 9 && Math.abs(z - gateZ) <= gateWidth * 1.5
}

// A moving leaf is not yet a breach. Check both solved posts on each side
// of its seal; a dry post gives -Infinity, never an assumed tide level.
function exposed(w: Slice, index: number, crest: number): boolean {
  if (crest <= gateBed) return true
  const z = leafZ(index)
  for (let side = -1.5; side <= 1.5; side += 3) {
    if (
      waterLevel(w, gateX + side, z - 1.5) > crest ||
      waterLevel(w, gateX + side, z + 1.5) > crest
    )
      return true
  }
  return false
}

function text(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value
}

export class DockStatus {
  readonly node = document.createElement('aside')
  readonly road = { depth: 0, police: 0, tanks: 0 }
  gaps = 0
  private readonly title: HTMLElement
  private readonly sounding: HTMLElement
  private readonly fill: HTMLElement
  private readonly police: HTMLElement
  private readonly tanks: HTMLElement
  private readonly note: HTMLElement
  private cm = -1
  private next = 0
  private near = false
  private until = -1
  private tracking = false

  constructor(root: HTMLElement) {
    const el = this.node
    el.className = 'dock-status'
    el.hidden = true
    el.innerHTML = `
      <div class="dock-caption"><b></b><strong></strong></div>
      <div class="dock-rule"><i></i></div>
      <div class="dock-fords"><span>Police 0.30 <b></b></span><span>Tanks 1.20 <b></b></span></div>
      <div class="dock-note"></div>`
    this.title = el.querySelector('b')!
    this.sounding = el.querySelector('strong')!
    this.fill = el.querySelector('i')!
    this.police = el.querySelector('.dock-fords b')!
    this.tanks = el.querySelector('.dock-fords span:last-child b')!
    this.note = el.querySelector('.dock-note')!
    // Keep contact bearings in front, even on unusually narrow viewports.
    root.insertBefore(el, root.querySelector('#signals'))
  }

  // Sample on simulation ticks: a fast shot can leave the leaf between
  // two presentations, before a gauge has ever been on screen.
  strike(w: Slice): boolean {
    if (
      w.player.power !== 'channeling' ||
      w.aim.hit.kind !== 'structure' ||
      !gateLabel(w, w.aim.hit.id)
    )
      return false
    this.tracking = true
    this.until = w.time + 5
    return true
  }

  update(w: Slice, guide: boolean): void {
    const { road } = this
    const response = w.response!
    const previous = road.tanks
    const patrols = road.police
    response.craneRoad(road)
    let lowered = false
    let gaps = 0
    for (let i = 0; i < 3; i++) {
      const crest = w.shutters!.crest(i)
      if (crest >= gateTop) continue
      lowered = true
      if (exposed(w, i, crest)) gaps |= 1 << i
    }
    const changed = gaps !== this.gaps || previous !== road.tanks || patrols !== road.police
    this.gaps = gaps

    const { x, z } = w.player.position
    this.near = (x - crane.x) ** 2 + (z - gateZ) ** 2 < (this.near ? 115 : 100) ** 2
    if (this.near || aimed(w)) this.until = Math.max(this.until, w.time + 2.5)
    if (changed) {
      // The crest can reach the second lane long after release. Report
      // route transitions to the pilot who caused them, even facing away.
      for (let i = 0; i < 3; i++) {
        if (w.shutters!.cause(i).instigator === PLAYER_ID) this.tracking = true
      }
      if (this.tracking || w.time <= this.until) this.until = w.time + 5
    }
    const active = w.run.phase === 'playing'
    const visible =
      w.options.scene === 'play' &&
      (active || w.run.phase === 'roam') &&
      w.time <= this.until &&
      !guide &&
      !missileLock(w)
    if (this.node.hidden === visible) this.node.hidden = !visible
    if (!visible) return

    // Only blocked tread probes can break a route. A wave crest on one
    // corner can pass the engraved ford mark while both lanes still work.
    const { police, tanks } = road
    text(this.police, cuts[police])
    text(this.tanks, cuts[tanks])
    let offer = false
    if (active && !gaps && !tanks) {
      for (const relay of response.mission.relays) {
        if (relay.key === 'west' && relay.hp > 0) offer = true
      }
    }
    text(this.title, offer ? 'Flood Kaji Run' : 'Kaji Run')
    let note = lowered ? 'Gate lowered' : 'Gates shut'
    if (tanks === 3) note = 'Ford cut · Tanks can flank & fire'
    else if (tanks) note = tanks === 1 ? 'Tank ford cut northbound' : 'Tank ford cut southbound'
    else if (gaps) note = 'Gate breached · Tanks can ford'
    else if (offer)
      note = lowered ? 'Lower gate to divert A’s tanks' : 'Breach gates → divert A’s tanks'
    text(this.note, note)

    // Keep the chart and direction marks live, but only typeset a new
    // centimetre reading at 10 Hz. No layout reads or canvas text uploads.
    if (w.time < this.next && !changed) return
    this.next = w.time + 0.1
    const cm = Math.round(road.depth * 100)
    if (cm === this.cm) return
    if (cm < gauge * 100 || this.cm < gauge * 100)
      this.fill.style.transform = `scaleX(${Math.min(1, cm / (gauge * 100))})`
    this.cm = cm
    this.sounding.textContent = `${(cm / 100).toFixed(2)} m`
  }
}
