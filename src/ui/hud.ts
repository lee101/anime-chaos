import { angleDelta, v3 } from '../core/math'
import { STOREY } from '../core/world'
import type { Slice } from '../play/slice'
import { Chart } from './chart'
import { titans } from './display'
import type { Device } from './display'
import { DockStatus } from './dock-status'
import { FieldHud } from './field-hud'
import { Instruments } from './instruments'
import { Sight } from './sight'
import { Signals } from './signals'

const get = (id: string) => document.getElementById(id)!

export class Hud {
  private readonly root = get('hud')
  private readonly guide = get('guide')
  private readonly look = get('look')
  private readonly follow = get('follow')
  private readonly highlight = get('highlight')
  private readonly replayKey = this.highlight.appendChild(document.createTextNode(''))
  private readonly replayEvent = this.highlight.appendChild(document.createElement('span'))
  private readonly score = get('arena-score').querySelector('b')!
  private readonly total = get('arena-score').querySelector('span')!
  private readonly enemy = get('challenger')
  private readonly signal = get('tell')
  private readonly range = get('range-to-rival')
  private readonly health = this.enemy.querySelector('i')!
  private readonly remaining = this.enemy.querySelector('b')!
  private readonly number = new Intl.NumberFormat('en-US')
  private previousScore = -1
  private previousLoss = -1
  private previousHp = -1
  private readonly estimate = { at: v3(), metres: 0, bearing: 0 }
  private wallTick = -Infinity
  private slam = ''
  private battle = false
  private hurl = false
  private freight = false
  private readonly followLabels = {
    titan: '',
    rival: 'Rival lock',
    collapse: 'Following collapse',
    paused: 'Follow paused',
  }
  private readonly gauges = new Instruments(get('instruments'))
  private readonly contacts = new Signals(get('signals'))
  private readonly chart = new Chart(get('chart'))
  private dock: DockStatus | null = null
  private sight: Sight | null = null
  private field: FieldHud | null = null
  private pad = false

  connect(w: Slice, interactive: boolean, manual: boolean): void {
    const attached =
      (w.dispatch || w.pilot) && w.frame.camera === w.camera && w.options.scene !== 'stride'
    this.root.hidden = !attached
    this.field?.node.remove()
    this.field = attached && w.dispatch ? new FieldHud(this.root, interactive) : null
    this.root.classList.toggle('field-active', !!this.field)
    this.sight = attached && !this.field ? new Sight() : null
    this.dock?.node.remove()
    this.dock = this.sight && w.response && w.shutters ? new DockStatus(this.root) : null
    if (!attached) return
    this.highlight.hidden = true
    this.root.classList.toggle('live', interactive && !manual)
    if (this.field) {
      this.guide.hidden = true
      this.prompt()
      return
    }
    this.battle = !!w.rival
    this.hurl = !!w.hurl
    this.freight = !!w.railway
    this.root.classList.toggle('duel', this.battle)
    this.root.classList.toggle('hurl', this.hurl)
    get('film-key').hidden = w.options.scene !== 'play'
    this.previousScore = this.previousLoss = this.previousHp = -1
    this.wallTick = -Infinity
    this.guide.hidden = !interactive
    this.device(this.pad ? 'pad' : 'mouse')
    this.followLabels.titan = `Following ${titans[w.options.titan].name}`
    get('ability').textContent = titans[w.options.titan].short
    this.gauges.connect(w)
    const map = w.options.scene === 'play' || !!w.response
    get('signals').hidden = !w.response
    get('chart').hidden = !map
    get('arena').hidden = !map || !!w.response
    if (map) this.chart.connect(w)
    if (w.response) this.contacts.connect(w)
    if (w.rival) this.enemy.querySelector('strong')!.textContent = titans[w.rival.titan].name
    this.enemy.hidden = !this.battle
  }

  device(device: Device): void {
    this.pad = device === 'pad'
    if (!this.field) {
      this.gauges.device(device)
      this.contacts.device(device)
    }
    this.prompt()
  }

  prompt(): void {
    const freeMouse = !this.pad && !document.pointerLockElement && !window.gameCamera
    if (this.field) return this.field.prompt(this.pad, freeMouse)
    this.look.hidden = !freeMouse
    const travel = this.pad ? 'LS Move' : 'WASD Move'
    const hold = this.pad ? 'Hold\u00a0LT' : 'Hold\u00a0F'
    const grab = this.freight ? 'Grab / rip cargo / catch' : this.hurl ? 'Grab rival / rip / catch' : 'Grab rival'
    get('travel').textContent = this.battle
      ? `${travel} · ${this.pad ? 'L3' : 'Shift'} Sprint / brace · ${hold} ${grab}`
      : this.freight
        ? `${travel} · ${hold} to rip rubble or train cargo`
        : this.hurl ? `${travel} · ${hold} by a building to hurl rubble` : travel
    get('cast').textContent = this.pad ? 'Hold RT' : 'Hold RMB'
    get('watch').textContent = `${this.pad ? 'LB' : 'C'} ${this.battle ? 'Lock' : 'Follow'}`
    this.replayKey.data = get('film-key').textContent = this.pad ? 'R3 Replay' : 'V Replay'
    get('help').textContent = this.pad ? 'Menu Controls' : 'Esc Controls'
  }

  sample(w: Slice): void {
    if (this.field) return
    this.gauges.sample(w)
    if (this.dock?.strike(w)) this.guide.hidden = true
  }

  private arena(w: Slice): void {
    const { run, rival, wrecked } = w
    if (this.previousScore !== run.score) {
      this.previousScore = run.score
      this.score.textContent = rival ? `${this.number.format(run.score)} pts` : 'Sandbox'
    }
    if (this.previousLoss !== wrecked) {
      this.previousLoss = wrecked
      this.total.textContent = `${wrecked} ${wrecked === 1 ? 'building' : 'buildings'} down`
    }
    if (!rival) return
    this.enemy.hidden = run.phase === 'roam'
    const { hp, position } = rival.player
    if (hp !== this.previousHp) {
      this.previousHp = hp
      this.health.style.transform = `scaleX(${hp / rival.maxHp})`
      this.remaining.textContent = `${Math.ceil(hp)} HP`
    }
    const dx = position.x - w.player.position.x
    const dz = position.z - w.player.position.z
    const bearing = angleDelta(w.camera.yaw, Math.atan2(dx, -dz))
    const suffix = Math.abs(bearing) > 1.22 ? (bearing > 0 ? ' →' : ' ←') : ''
    const distance = `${Math.round(Math.hypot(dx, dz))} m${suffix}`
    if (this.range.textContent !== distance) this.range.textContent = distance
    const tell = rival.tell
    const { wallTick, wallContact } = rival.cpu.poise
    if (wallTick !== this.wallTick) {
      this.wallTick = wallTick
      const building = w.catalog.find(b => b.id === wallContact.bearingId)
      this.slam = 'Slab slam'
      if (building) {
        const floor = Math.round((wallContact.point.y - building.baseY) / STOREY)
        const level = building.style === 'bridge' ? 'deck'
          : floor === building.floors ? 'roof' : `L${floor}`
        this.slam = `${building.style ?? 'Block'} ${level} slam`
      }
    }
    const slammed = tell === 'Wall slam' || (tell === 'Airborne' && w.tick - wallTick < 36)
    const label = slammed ? this.slam : tell
    if (this.signal.textContent !== label) {
      this.signal.textContent = label
      this.signal.classList.toggle(
        'opening',
        tell === 'Staggered' || slammed || tell === 'Recovering',
      )
    }
  }

  update(w: Slice, highlight = ''): void {
    if (this.root.hidden) return
    if (this.field) return this.field.update(w, highlight)
    if (!this.sight) return
    const estimate = w.rival?.hold.forecast(this.estimate)
    this.sight.present(w, estimate?.metres ? estimate.at : undefined)
    this.gauges.update(w, estimate)
    const mode = w.following
    const label = mode ? this.followLabels[mode] : ''
    if (this.follow.textContent !== label) this.follow.textContent = label
    // Hand off the opening controls to the first committed move or timed response.
    const directing = this.gauges.directing
    if (
      !this.guide.hidden &&
      (w.time >= 5 || directing || w.pilot?.arsenal.active || w.player.power !== 'idle')
    )
      this.guide.hidden = true
    if (w.response) this.contacts.update(w)
    else if (w.options.scene === 'play') this.arena(w)
    if (w.response || w.options.scene === 'play') {
      this.dock?.update(w, !this.guide.hidden)
      this.chart.update(w, this.dock)
    }
    const hideReplay = !highlight || !this.guide.hidden || directing
    if (this.highlight.hidden !== hideReplay) this.highlight.hidden = hideReplay
    if (!hideReplay && this.replayEvent.textContent !== highlight)
      this.replayEvent.textContent = highlight
  }
}
