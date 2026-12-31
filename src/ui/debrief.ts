import type { Slice } from '../play/slice'
import { coasts, flagship, tiers, titans } from './display'
import type { Decision, Device, Intent, Navigator } from './display'
import { PressDesk } from './press-desk'
import './debrief.css'

type Mode = 'paused' | 'victory' | 'defeat'

const headings = { paused: 'Paused', victory: 'Victory', defeat: 'Defeat' }
const choices: Record<Mode, readonly Decision[]> = {
  paused: ['resume', 'restart', 'select'],
  victory: ['roam', 'restart', 'select'],
  defeat: ['restart', 'select'],
}
const labels: Record<Decision, string> = {
  resume: 'Resume',
  roam: 'Free roam',
  restart: 'Restart',
  select: 'Main menu',
  replay: 'Watch replay',
  resolution: 'Resolution',
}
const technique = {
  vesper: 'Sweep the beam across ground-floor columns.',
  caldera: 'Ignite cars to spread the fire.',
  nacre: 'Hold until the debris bursts.',
}
const storm = {
  vesper: 'Hold your beam through a vortex to break it.',
  caldera: 'Keep breathing fire into a vortex to break it.',
  nacre: 'Pull open water to form a vortex. Pull nearby water to steer it.',
}
const points = new Intl.NumberFormat('en-US')

function binding(keys: string, pad: string): string {
  return `<span class="db-keys">${keys}</span><span class="db-pad">${pad}</span>`
}

function control(name: string, keys: string, pad: string, note = ''): string {
  return `<div><dt>${name}${note ? `<small>${note}</small>` : ''}</dt><dd>${binding(keys, pad)}</dd></div>`
}

const reserves = 'A cuts off tanks. B cuts off helicopters.'
const missileGuide = `<strong>Roar now</strong> · Press <strong>${binding('R', 'X')}</strong> to deflect missiles.`

const layout = `
  <div class="db-orders">
    <header>
      <div class="db-label db-location"><span class="db-district"></span><span class="db-titan"></span></div>
      <h1></h1>
    </header>
    <nav aria-label="Actions">${'<button type="button"></button>'.repeat(5)}</nav>
    <div class="db-brief">
      <div class="db-label db-progress"></div>
      <h2 class="db-goal"></h2>
      <p class="db-advice"></p>
      <p class="db-threshold"></p>
      <p class="db-optional"></p>
    </div>
  </div>
  <section class="db-controls">
    <header><h2>Controls</h2><span class="db-label">${binding('Mouse &amp; keys', 'Controller')}</span></header>
    <dl>
      ${control('Move', 'WASD', 'Left stick')}
      ${control('Orbit', 'Mouse', 'Right stick', '<span class="db-keys">L capture · Esc release</span>')}
      ${control('<span class="db-follow"></span>', 'C', 'LB', 'Tap to toggle · Hold to track')}
      ${control('Replay', 'V', 'R3', binding('Then ← ← for Dashcam', 'Then D-pad ← ← for Dashcam'))}
      ${control('Sprint', 'Shift', 'L3')}
    </dl>
    <dl>
      ${control('Claw / bite', 'LMB', 'RB', 'Combo ×3')}
      ${control('<span class="db-grab">Grab / throw</span>', 'Hold F', 'Hold LT')}
      ${control('Smash', 'E', 'Y')}
      ${control('Tail sweep', 'Q', 'B')}
      ${control('Stomp', 'Space', 'A')}
      ${control('Roar', 'R', 'X')}
    </dl>
    <p class="db-hurl"><span class="db-catch"><strong>Incoming slab?</strong> Hold <strong>${binding('F', 'LT')}</strong> until caught. Release to throw back.<br><strong>At range: </strong></span>Hold <strong>${binding('F', 'LT')}</strong> to rip <span class="db-rip"></span>. Aim with ${binding('mouse', 'right stick')}. Hold for power. Release to throw. Auto-throw at zero.</p>
    <p class="db-counter"></p>
    <dl>
      ${control('<span class="db-power"></span>', 'Hold RMB', 'Hold RT')}
    </dl>
    <p class="db-technique"></p>
  </section>
  <section class="db-controls db-camera" hidden>
    <header><h2>Empty roll</h2><span class="db-label">Shot list</span></header>
    <p><strong>Portrait</strong> · Frame a titan’s face.<br>
      <strong>Power</strong> · Catch a roar, charge or throw.<br>
      <strong>Impact</strong> · Shoot the instant of contact.</p>
    <dl>
      ${control('Move', 'WASD', 'Left stick')}
      ${control('Look', 'Mouse', 'Right stick')}
      ${control('Sprint', 'Shift', 'L3')}
      ${control('Replay', 'V', 'R3')}
    </dl>
    <dl>
      ${control('Track', 'Hold C', 'Hold LB')}
      ${control('Crouch & steady', 'Hold Space', 'Hold A')}
      ${control('Zoom', 'Hold RMB', 'Hold RT')}
      ${control('Shutter', 'LMB', 'RB')}
    </dl>
  </section>
  <section class="db-result">
    <h2 class="db-label">Final score</h2>
    <div class="db-score"></div>
    <dl class="db-best">
      <div><dt>Personal best</dt><dd></dd></div>
    </dl>
    <div class="db-battle">
      <dl>
        <div><dt>Damage dealt</dt><dd class="db-damage"></dd></div>
        <div><dt class="db-loss"></dt><dd class="db-loss-score"></dd></div>
        <div><dt>Knockout + health</dt><dd class="db-knockout"></dd></div>
      </dl>
    </div>
    <div class="db-payout">
      <table aria-label="Score breakdown">
        <thead class="db-label">
          <tr><th scope="col">Target</th><th scope="col">Status</th><th scope="col">Points</th></tr>
        </thead>
        <tbody>
          <tr><th scope="row">Buildings</th><td class="db-buildings"></td><td class="db-building-points"></td></tr>
          <tr><th scope="row">Vehicles</th><td class="db-units"></td><td class="db-unit-points"></td></tr>
          <tr><th scope="row">Spires</th><td class="db-count"></td><td class="db-station-points"></td></tr>
          <tr><th scope="row">Salvo relay</th><td class="db-repeater"></td><td class="db-repeater-points"></td></tr>
          <tr><th scope="row">${flagship}</th><td class="db-bastion"></td><td class="db-bastion-points"></td></tr>
        </tbody>
      </table>
      <p>First six kills per vehicle type count.</p>
    </div>
    <p class="db-earned"></p>
  </section>
  <footer>
    <span><b>${binding('↑ ↓', 'D-pad')}</b> Select</span>
    <span><b>${binding('Enter', 'A')}</b> Confirm</span>
    <span class="db-browse" hidden><b>← →</b> Photos</span>
    <span class="db-resume"><b>${binding('Esc', 'Menu')}</b> Resume</span>
    <span class="db-keys"><b>M</b> Sound</span>
  </footer>`

export class Debrief implements Navigator {
  private actions = choices.paused
  private readonly buttons: NodeListOf<HTMLButtonElement>
  private selected = 0
  private desk?: PressDesk

  constructor(
    private readonly root: HTMLElement,
    private readonly choose: (decision: Decision) => void,
  ) {
    root.setAttribute('role', 'dialog')
    root.setAttribute('aria-modal', 'true')
    root.innerHTML = layout
    this.buttons = root.querySelectorAll('button')
    this.buttons.forEach((button, i) => {
      // Unlocking the cursor can put it over Restart without the player moving it.
      button.addEventListener('mousemove', (event) => {
        if (button.classList.contains('db-current') || root.dataset.device === 'pad') return
        if (event.movementX || event.movementY) this.focus(i)
      })
      button.addEventListener('focus', () => {
        if (!button.classList.contains('db-current')) this.focus(i)
      })
      button.addEventListener('click', () => this.decide(this.actions[i]))
    })
  }

  show(w: Slice, mode: Mode, replay: boolean, best?: number, earned = '', adaptive?: boolean): void {
    const paused = mode === 'paused'
    const { titan, district } = w.options
    const sandbox = w.options.mode === 'sandbox'
    const rival = w.rival
    this.closeDesk()
    const report = w.dispatch
    const title = report && !paused ? (report.complete ? 'Filed' : 'Missed') : headings[mode]
    this.root.classList.toggle('db-dispatch', !!report)
    this.root.setAttribute('aria-label', report ? `Field Report · ${title}` : title)
    this.node('h1').textContent = title
    this.node('.db-district').textContent = coasts[district].name
    this.node('.db-titan').textContent = report ? 'Field Report' : titans[titan].name
    this.node('.db-controls').hidden = !paused || !!report
    this.node('.db-camera').hidden = !report || !!report.roll.length
    this.node('.db-browse').hidden = !report?.roll.length
    this.node('.db-resume').hidden = !paused
    this.node('.db-result').hidden = paused || !!report
    this.node('.db-battle').hidden = !rival
    if (report) {
      if (report.roll.length)
        this.desk = new PressDesk(this.root, w.options, report, () => {
          this.buttons[this.selected].classList.remove('db-current')
        })
    } else if (paused) {
      const battle = !!rival?.player.hp
      const rubble = !!w.hurl && (!rival || battle)
      const grab = this.node('.db-grab')
      grab.closest('div')!.hidden = !rubble && !battle
      grab.textContent = battle ? rubble ? 'Grab / hurl' : 'Grab / throw' : 'Hurl rubble'
      this.node('.db-hurl').hidden = !rubble
      this.node('.db-rip').textContent =
        w.railway ? 'a nearby wall or passing cargo. Time the reach for a tank or container' : 'rubble from a nearby wall'
      this.node('.db-catch').hidden = !battle
      this.node('.db-follow').textContent = battle ? 'Rival lock' : 'Follow camera'
      this.node('.db-power').textContent = titans[titan].attack
      const tip = this.node('.db-technique')
      tip.textContent =
        w.squall && (!rival || w.spout)
          ? `${storm[titan]} Roar up close to break it.`
          : rival && rival.player.hp
            ? 'Roar up close to interrupt a charge.'
            : technique[titan]
      if (w.circuit && rival?.player.hp)
        tip.textContent += ' Charge and height attract lightning near the storm core.'
    } else {
      this.node('.db-score').textContent = points.format(w.run.score)
      this.node('.db-earned').textContent = earned
      if (rival) {
        this.node('.db-damage').textContent = points.format(w.duelDamage)
        this.node('.db-loss').textContent = `Buildings down × ${w.wrecked}`
        this.node('.db-loss-score').textContent = points.format(w.wrecked * 500)
        this.node('.db-knockout').textContent = points.format(w.knockoutBonus)
      }
      const comparison = this.node('.db-best')
      comparison.hidden = best === undefined || best <= w.run.score
      if (best !== undefined && best > w.run.score)
        this.node('.db-best dd').textContent = points.format(best)
    }
    this.brief(w, mode)
    const available = choices[report && !paused ? 'defeat' : mode]
    this.actions = replay ? [...available, 'replay'] : available
    if (paused && adaptive !== undefined) this.actions = [...this.actions, 'resolution']
    this.buttons.forEach((button, i) => {
      const action = this.actions[i]
      button.hidden = !action
      button.classList.toggle('db-resolution', action === 'resolution')
      button.textContent =
        action === 'restart' && sandbox
          ? 'Reset city'
          : action === 'restart' && rival && !report
            ? 'Rematch'
            : action
              ? labels[action]
              : ''
    })
    if (paused && adaptive !== undefined) this.resolution(adaptive)
    this.focus(0)
    // Don't default to discarding the roll on a second confirmation after knockout.
    if (!paused) this.desk?.preview()
  }

  resolution(adaptive: boolean): void {
    this.buttons[this.actions.indexOf('resolution')].textContent =
      `${labels.resolution}: ${adaptive ? 'Auto' : 'Native'}`
  }

  refocus(): void {
    if (this.desk?.active) this.desk.active.focus({ preventScroll: true })
    else this.focus(this.selected)
  }

  device(value: Device): void {
    this.root.dataset.device = value
  }

  input(intent: Intent): void {
    if (this.desk?.input(intent)) return
    if (intent === 'up' || intent === 'down') {
      if (this.desk?.active) return this.focus(this.selected)
      const count = this.actions.length
      this.focus((this.selected + (intent === 'down' ? 1 : -1) + count) % count)
    } else if (intent === 'confirm') this.decide(this.actions[this.selected])
    else if ((intent === 'back' || intent === 'pause') && this.actions[0] === 'resume') {
      this.decide('resume')
    }
  }

  private decide(action: Decision): void {
    if (action !== 'replay' && action !== 'resolution') this.closeDesk()
    this.choose(action)
  }

  private closeDesk(): void {
    this.desk?.remove()
    this.desk = undefined
  }

  private node(selector: string): HTMLElement {
    return this.root.querySelector<HTMLElement>(selector)!
  }

  private focus(index: number): void {
    if (this.desk) this.desk.active = undefined
    this.buttons[this.selected].classList.remove('db-current')
    this.selected = index
    const button = this.buttons[index]
    button.classList.add('db-current')
    button.focus({ preventScroll: true })
  }

  private brief(w: Slice, mode: Mode): void {
    const progress = this.node('.db-progress')
    const goal = this.node('.db-goal')
    const advice = this.node('.db-advice')
    const threshold = this.node('.db-threshold')
    const optional = this.node('.db-optional')
    const counter = this.node('.db-counter')
    threshold.hidden = optional.hidden = counter.hidden = true
    progress.hidden = !w.response || mode === 'victory'
    this.node('.db-payout').hidden = !w.response
    if (w.dispatch) {
      const { count, total, roll } = w.dispatch
      progress.hidden = false
      progress.textContent = `${count} / 3 assignments filed`
      goal.textContent = `${total} / 300 pts`
      advice.textContent = w.dispatch.complete
        ? 'Pick shots or let the editor choose. Best shots score.'
        : mode === 'paused'
          ? 'File all three before knockout to make the front page. Only your best shots count.'
          : 'Knockout. Only your best shot in each category counts.'
      if (roll.length) {
        optional.hidden = false
        optional.textContent =
          mode === 'paused'
            ? '12 frames. Pins, picks and top shots stay this round.'
            : 'Save photos before leaving this round.'
      }
      return
    }
    if (w.rival) {
      const r = w.rival
      const name = titans[r.titan].name
      const down = r.player.hp <= 0
      progress.hidden = false
      progress.textContent = `Rival Battle  /  ${points.format(w.run.score)} pts`
      if (mode === 'victory' || (mode === 'paused' && down)) {
        goal.textContent = mode === 'victory' ? `${name} defeated` : 'Free roam'
        advice.textContent = 'Explore the ruins or start a rematch in an intact city.'
      } else {
        goal.textContent =
          mode === 'defeat' ? (down ? 'Double knockout' : `${name} wins`) : `Defeat ${name}`
        advice.textContent = `${Math.ceil(r.player.hp)} HP left  ·  ${w.wrecked} buildings down`
        optional.hidden = false
        optional.innerHTML = `Up close, hold ${binding('F', 'LT')} to grab. Steer with ${binding('A/D', 'LS')}. Release to throw.<br>Pressure Lock: hold ${binding('RMB', 'RT')} on the firing mouth. Keep firing, stand still and hold ${binding('Shift', 'L3')} to brace. Pushing costs extra energy.`
      }
      return
    }
    if (w.options.mode === 'sandbox') {
      goal.textContent = 'Sandbox'
      advice.textContent = 'No army. Unlimited energy. Reset the city to rebuild every street.'
      progress.hidden = false
      progress.textContent = `${w.wrecked} buildings down`
      return
    }
    if (!w.response) {
      goal.textContent = 'Break the supports'
      advice.textContent = 'Strike low to bring the upper floors down.'
      return
    }

    const { mission, bastion } = w.response
    const ship = bastion.unit
    const down = ship !== null && ship.hp <= 0
    const { payout, escalation } = mission
    const stations = payout.resonators.count
    if (mode !== 'paused') {
      this.node('.db-buildings').textContent = `${payout.buildings.count} down`
      this.node('.db-units').textContent = `${payout.units.count} credited`
      this.node('.db-count').textContent = `${stations} / 2`
      this.node('.db-repeater').textContent = !payout.repeater.count
        ? 'Intact'
        : bastion.suppressed
          ? `−${bastion.suppressed} missile${bastion.suppressed === 1 ? '' : 's'}`
          : 'Destroyed'
      this.node('.db-bastion').textContent = !ship
        ? 'Not deployed'
        : down
          ? 'Down'
          : `${Math.ceil(ship.hp)} HP`
      this.node('.db-building-points').textContent = points.format(payout.buildings.points)
      this.node('.db-unit-points').textContent = points.format(payout.units.points)
      this.node('.db-station-points').textContent = points.format(payout.resonators.points)
      this.node('.db-repeater-points').textContent = points.format(payout.repeater.points)
      this.node('.db-bastion-points').textContent = points.format(payout.bastion.points)
    }

    // Pause freezes the phase itself; the retained wreck distinguishes a return to the ruins.
    if (mode === 'victory' || (mode === 'paused' && down)) {
      progress.hidden = true
      goal.textContent = mode === 'victory' ? `${flagship} destroyed` : 'Free roam'
      advice.textContent =
        mode === 'victory'
          ? 'Free roam keeps the ruins. No damage or scoring.'
          : `Invulnerable · ${points.format(w.run.score)} points banked`
      return
    }
    const tier = `Chaos ${tiers[mission.tier - 1]}`
    const relay = 'Destroy the relay: 3 missiles → 1.'
    const engines = 'Hit engines for double damage during dives.'
    const chaos = `Collapse buildings for +${escalation.buildings} chaos each.`
    if (mode === 'defeat') {
      progress.textContent = tier
      if (ship) {
        goal.textContent = `Counter ${flagship}`
        advice.textContent = payout.repeater.count ? engines : relay
        optional.hidden = false
        optional.innerHTML = missileGuide
      } else if (w.response.units.some((u) => u.kind === 'jet' && u.hp > 0)) {
        goal.textContent = 'Dodge the dive'
        advice.innerHTML = `Sprint sideways as the jet dives.<br>${missileGuide}`
      } else if (stations === 2) {
        goal.textContent = `Reach Chaos IV to face ${flagship}`
        advice.textContent = chaos
      } else {
        goal.textContent = 'Cut off reinforcements'
        advice.textContent = reserves
      }
      return
    }

    counter.hidden = false
    counter.innerHTML = missileGuide
    progress.textContent = `${tier}  /  ${points.format(w.run.score)} pts`
    if (stations === 0) {
      goal.textContent = 'Destroy both spires'
      advice.textContent =
        mission.tier < 3
          ? `Hit the coils or drop their platforms.\n${reserves}`
          : 'Drop the platforms. A cuts off tanks.'
    } else if (stations === 1) {
      const west = mission.relays.some((r) => r.key === 'west' && r.hp > 0)
      goal.textContent = `Destroy spire ${west ? 'A' : 'B'}`
      advice.textContent =
        !west && mission.tier >= 3
          ? 'Hit the coils or drop the platform.'
          : `Drop its platform to stop ${west ? 'tank' : 'helicopter'} reinforcements.`
    } else if (mission.tier < 4) {
      goal.textContent = `Draw out ${flagship}`
      advice.textContent = chaos
    } else {
      goal.textContent = `Destroy ${flagship}`
      advice.textContent = engines
    }
    if (mission.tier < 4) {
      threshold.hidden = false
      threshold.textContent = `Chaos IV unlocks ${flagship} · ${w.run.threat} / ${escalation.target}`
    } else if (stations < 2) {
      threshold.hidden = false
      threshold.textContent = `${flagship} arrives when both spires fall.`
    }
    optional.hidden = false
    optional.textContent = payout.repeater.count ? 'Relay down · Single missiles only' : relay
  }
}
