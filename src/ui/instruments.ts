import type { Broadside } from '../army/broadside'
import type { Seeker } from '../army/squad'
import { angleDelta, distanceSq, length, saturate } from '../core/math'
import type { V3 } from '../core/math'
import { Action, BAY, MAX_ENERGY, MAX_HP, PLAYER_ID, STEP } from '../core/world'
import type { Slice } from '../play/slice'
import type { ThrowEstimate } from '../sim/clinch'
import { TUNING, type Move } from '../sim/combat'
import { BraceCue } from './brace-cue'
import { titans } from './display'
import type { Device } from './display'
import { missileLock } from './signals'
import './instruments.css'

// A dark keyline under the same cut keeps the strokes intact over sunlit water.
function mark(lines: string, solids = '', variant = ''): string {
  const art = `<path d="${lines}"/>${solids ? `<path class="solid" d="${solids}"/>` : ''}`
  return `<g class="${variant}"><g class="keyline">${art}</g>${art}</g>`
}

const hook = mark(
  'M5 24Q8 14 22 6M10 35Q15 20 34 8M21 41Q25 27 43 16',
  'M22 6Q11 16 5 30L5 21Q9 11 22 6ZM34 8Q18 22 10 40L10 31Q17 15 34 8ZM43 16Q29 31 21 44L22 35Q29 22 43 16Z',
  'hook',
)
const jaws = mark(
  'M5 14Q24 0 43 14L39 19M5 14L9 19M7 31Q24 47 41 31',
  'M7 13L16 10L13 26ZM41 13L32 10L35 26ZM18 9H30L27 17L24 13L21 17ZM12 35L20 37L17 27ZM36 35L28 37L31 27Z',
  'jaws',
)
const beam = mark(
  'M5 20L12 24M13 11L16 16M26 37L31 42M29 29L39 30M7 39L13 34M16 42L17 38M4 30H9M28 8L23 15M34 20L41 17',
  'M13 30L37 5L43 7L41 13L18 35ZM10 28L17 27L21 34L14 33Z',
  'vesper',
)
const fire = mark(
  'M21 42C8 39 4 29 11 16Q12 22 16 23C21 18 14 11 23 4Q24 10 29 14Q35 19 33 25Q38 23 38 18C45 30 37 40 28 42',
  'M24 43Q13 39 21 28L22 33Q26 29 25 23Q36 36 24 43Z',
  'caldera',
)
const pull = mark(
  'M6 18Q13 3 28 6L22 13M30 6Q45 13 42 28L35 22M42 30Q35 45 20 42L26 35M18 42Q3 35 6 20L13 26',
  'M24 16L31 24L24 32L17 24Z',
  'nacre',
)
const grab = mark(
  'M19 40L9 32L5 18L10 10L17 6L14 17L18 28M29 40L39 32L43 18L38 10L31 6L34 17L30 28M17 35L24 39L31 35',
  'M24 12L30 20L24 28L18 20Z',
  'clinch',
)
const rubble = mark(
  'M15 16L26 6H38L43 17L40 29L27 35L17 30ZM15 16L28 21L43 17M28 21L27 35M5 26L10 21M5 38L13 31M14 43L20 38',
  'M26 6H38L43 17L35 14Z',
  'rubble',
)
const smash = mark(
  'M12 6V15L9 20V28L14 33H34L38 29V18L32 13V6M10 21L15 18H29L32 22L29 25H21M19 26V32M26 26V32M33 25V32M5 34L10 38M43 34L38 38M16 39L12 43M32 39L36 43',
  'M22 38H26L24 44Z',
)
const tail = mark(
  'M6 10Q31 4 39 18C48 35 21 41 6 32C29 33 35 20 7 21M17 15L20 10M25 18L29 13M31 23L36 21M39 34Q30 44 13 40',
  'M12 10L16 4L22 9ZM23 10L30 6L32 13ZM34 15L41 14L40 21Z',
)
const stomp = mark(
  'M9 24L7 16Q13 17 18 22L17 12Q23 6 28 12L29 22Q33 17 40 16L37 25L31 29L29 34H18L16 29ZM4 32L11 36M44 32L37 36M11 40H19L24 44L29 40H37',
  'M20 10L23 3L27 10ZM6 16L5 10L12 16ZM35 16L42 10L40 17Z',
)
const roar = mark(
  'M5 35L10 25L8 18L15 19L7 7L23 13L29 12L33 18L18 22L28 31L23 35L14 32L10 41M36 20Q39 24 36 29M41 14Q48 24 41 35',
  'M20 15L26 16L22 18ZM25 20L30 19L28 25ZM22 30L25 26L27 32Z',
)

export const powerMarks = { vesper: beam, caldera: fire, nacre: pull }

const bindings = [
  { action: Action.Combo, name: 'Claw and bite', mouse: 'LMB', pad: 'RB', art: hook + jaws },
  { action: Action.Power, name: 'Power', mouse: 'RMB', pad: 'RT', art: beam + fire + pull },
  { action: Action.Clinch, name: 'Grab and throw', mouse: 'F', pad: 'LT', art: grab + rubble },
  { action: Action.Smash, name: 'Smash', mouse: 'E', pad: 'Y', art: smash },
  { action: Action.Tail, name: 'Tail sweep', mouse: 'Q', pad: 'B', art: tail },
  { action: Action.Stomp, name: 'Stomp', mouse: 'Space', pad: 'A', art: stomp },
  { action: Action.Roar, name: 'Roar', mouse: 'R', pad: 'X', art: roar },
] as const

const stroke: Record<Move, Action> = {
  left: Action.Combo,
  right: Action.Combo,
  bite: Action.Combo,
  smash: Action.Smash,
  tail: Action.Tail,
  stomp: Action.Stomp,
  roar: Action.Roar,
}
const missed = {
  miss: 'Grab missed',
  brace: 'Grab blocked · Rival braced',
  counter: 'Grab countered',
  angle: 'Grab missed · Face your rival',
}
const restart = 20
const decay = Math.exp(-STEP / 0.13)

type Flight = '' | 'incoming' | 'catch' | 'receiving' | 'snap'

function attack(binding: (typeof bindings)[number]) {
  const item = document.createElement('div')
  item.className = 'maneuver'
  if (binding.action === Action.Power) item.classList.add('power')
  if (binding.action === Action.Clinch) item.classList.add('grab')
  if (binding.action === Action.Roar) item.classList.add('roar')
  item.innerHTML = `<svg viewBox="0 0 48 48" role="img" aria-label="${binding.name}">
      ${binding.art}
      ${binding.action === Action.Power ? `<g class="slash">${mark('M7 43L41 5')}</g>` : ''}
    </svg>
    <span>${binding.mouse}</span><div class="ready-line"><i></i></div>`
  return {
    binding,
    item,
    prompt: item.querySelector('span')!,
    fill: item.querySelector('i')!,
    fraction: -1,
    state: '',
  }
}

function scale(bar: HTMLElement, fraction: number): void {
  bar.style.transform = `scaleX(${fraction})`
}

// Keep the numeric runs in place as their readings change.
function reading(element: Element): Text {
  return element.appendChild(document.createTextNode(''))
}

// Unit inputs, not compass bearings. Prefer a simple strafe on an exact tie.
const diagonal = Math.SQRT1_2
const strides = [
  { right: 1, ahead: 0, mouse: 'Shift+D', pad: 'L3  LS right', touch: 'Right' },
  { right: -1, ahead: 0, mouse: 'Shift+A', pad: 'L3  LS left', touch: 'Left' },
  { right: diagonal, ahead: -diagonal, mouse: 'Shift+S+D', pad: 'L3  LS down-right', touch: 'Down-right' },
  { right: -diagonal, ahead: -diagonal, mouse: 'Shift+S+A', pad: 'L3  LS down-left', touch: 'Down-left' },
  { right: 0, ahead: -1, mouse: 'Shift+S', pad: 'L3  LS down', touch: 'Down' },
  { right: diagonal, ahead: diagonal, mouse: 'Shift+W+D', pad: 'L3  LS up-right', touch: 'Up-right' },
  { right: -diagonal, ahead: diagonal, mouse: 'Shift+W+A', pad: 'L3  LS up-left', touch: 'Up-left' },
  { right: 0, ahead: 1, mouse: 'Shift+W', pad: 'L3  LS up', touch: 'Up' },
] as const

// Compose once on a change of controls, not every frame of a held action.
const spills = {
  angle: 'Face the incoming load',
  crossed: 'Past reach · Grab earlier',
  released: 'Released early',
  interrupted: 'Catch interrupted',
  blocked: 'Path blocked',
  slipped: 'Grip slipped',
  footing: 'Lost footing',
}

function cues(device: Device | 'touch', power: string) {
  const touch = device === 'touch'
  const pad = device === 'pad'
  const brace = touch ? 'Brace' : pad ? 'L3' : 'Shift'
  const grab = touch ? 'Grab' : pad ? 'LT' : 'F'
  const sprint = touch ? '' : `${brace}   `
  const roar = touch ? '' : pad ? 'X   ' : 'R   '
  return {
    device, power, braceKey: brace,
    brace: `Hold ${brace}`,
    stop: `Stop + ${brace}`,
    clash: `Hold ${power} · Aim at mouth`,
    release: `Release ${power}`,
    contest: `Hold ${power} to contest`,
    ready: `Ready · Hold ${power} & aim`,
    charging: `Keep holding ${power}`,
    catchBolt: `Hold ${power} to catch`,
    divert: `Hold ${power} & aim`,
    sprint: `${sprint}Sprint sideways`,
    keep: `${sprint}Keep sprinting`,
    gap: `${sprint}Sprint to a gap`,
    counter: `${roar}Roar now`,
    break: `${roar}Roar to break it`,
    beam: touch ? 'Hold Beam to break it' : `Hold ${power} · Beam breaks it`,
    heat: touch ? 'Hold Breath to break it' : `Hold ${power} · Heat breaks it`,
    pull: touch ? 'Hold Pull to steer' : `Hold ${power} · Pull water to steer`,
    catch: `Hold ${grab} to catch`,
    receive: `Hold ${grab} until caught`,
    snap: `Release ${grab} to snap`,
    aim: touch ? 'Aim · Release Grab' : pad ? 'RS aim · Release LT' : 'Mouse aim · Release F',
    steer: touch ? 'Steer' : pad ? 'LS Steer' : 'A/D Steer',
    throw: `Release ${grab}`,
    hold: `Hold ${grab}`,
    grab: touch ? 'Hold Grab' : `Hold ${grab} to grab`,
    reach: `Keep holding ${grab}`,
    rip: `Hold ${grab} to rip`,
  }
}

// The same finite, round-ended rails drawn by Bearings. Measure to the
// painted edge, not to the mark or to the interior seam between mounts.
function gapSq(x: number, z: number, gun: V3, mark: V3): number {
  const dx = gun.x - mark.x
  const dz = gun.z - mark.z
  x -= mark.x
  z -= mark.z
  const t = saturate((x * dx + z * dz) / Math.max(1, dx * dx + dz * dz))
  return (x - t * dx) ** 2 + (z - t * dz) ** 2
}

function lanes(b: Broadside, tick: number, x: number, z: number): number {
  // Treat a run to the paint as a tie in every direction. A micrometre
  // absorbs projection roundoff; only the battery declares a safe pose.
  const limit = (b.radius - 1e-6) ** 2
  let mask = 0
  if (
    tick < b.primaryEnd &&
    (gapSq(x, z, b.fore, b.lock) <= limit || gapSq(x, z, b.aft, b.lock) <= limit)
  )
    mask |= 1
  if (
    b.noted >= 0 &&
    (gapSq(x, z, b.fore, b.cross) <= limit || gapSq(x, z, b.aft, b.cross) <= limit)
  )
    mask |= 2
  return mask
}

// Only offer a straight run with room for the braced parts that can stop
// the motor. Sample the leading chords against today's occupied storeys;
// never assume a wall will fall by the time the player reaches it.
function room(w: Slice, dx: number, dz: number, metres: number): boolean {
  const p = w.player.position
  const x = p.x + dx * metres
  const z = p.z + dz * metres
  const bounds = w.city.bounds
  if (x < bounds.minX || x > bounds.maxX || z < bounds.minZ || z > bounds.maxZ) return false
  const steps = Math.ceil(metres / (BAY / 3))
  for (const part of w.pilot!.volumes) {
    if (!part.braced) continue
    const { center, radius } = part
    const half = 0.54 * radius
    for (let i = 0; i <= steps; i++) {
      const d = 0.84 * radius + (metres * i) / steps
      const h = w.structures.supportHeight(center.x + dx * d, center.z + dz * d, center.y + half)
      if (h >= center.y - half) return false
    }
  }
  return true
}

export class Instruments {
  private readonly cluster: HTMLElement
  private readonly vitals: HTMLElement
  private readonly protection: HTMLElement
  private readonly hpValue: Text
  private readonly hpBar: HTMLElement
  private readonly lossBar: HTMLElement
  private readonly pulse: HTMLElement
  private readonly energyValue: Text
  private readonly energyBar: HTMLElement
  private readonly cast: HTMLElement
  private readonly grip: HTMLElement
  private readonly notice: Text
  private readonly steer: Text
  private readonly heading: SVGSVGElement
  private readonly carry: Text
  private flightMetres = 0
  private readonly command: Text
  private readonly deadline: Text
  private angle: number | null = NaN
  private releaseIn = -1
  private payload = ''
  private mass = 0
  private material = ''
  private delivery = ''
  private launchLabel = ''
  private incidentMJ = 0
  private impactLabel = ''
  private impactResult = ''
  private detachedBefore = 0
  private raking = false
  private readonly warning: HTMLElement
  private readonly volley: HTMLElement
  private readonly distance: HTMLElement
  private readonly distanceValue: Text
  private readonly response: HTMLElement
  private readonly surge: HTMLElement
  private readonly strikeLabel: HTMLElement
  private readonly strikeClock: HTMLElement
  private readonly strikeHint: HTMLElement
  private strikeTenths = -1
  private surgeGain = 0
  private readonly pressure: HTMLElement
  private readonly pressureLabel: Text
  private readonly pressureFront: HTMLElement
  private readonly pressureValue: Text
  private readonly pressureDetail: Text
  private readonly pressureStance: Text
  private braceCue?: BraceCue
  private readonly rally: HTMLElement
  private readonly stop: HTMLElement
  private readonly powerKey: Text
  private readonly braceKey: Text
  private speed?: number
  private seam = -1
  private readonly broadside: HTMLElement
  private readonly batteryLabel: Text
  private readonly fuse: Text
  private readonly egress: Text
  private walking = false
  private channeling = false
  private travelYaw = 0
  private stride = -1
  private toEdge = -1
  private tenths = -1
  private count = -1
  private metres = -1
  private tracked?: Seeker
  private evadedAt = -Infinity
  private readonly attacks = bindings.map(attack)
  private hp = -1
  private trail = -1
  private loss = 0
  private sampledHp = 0
  private intensity = 0
  private energy = -1
  private word = ''
  private weatherUntil = 0
  private input: Device = 'mouse'
  private cues = cues('mouse', 'RMB')

  constructor(root: HTMLElement) {
    root.innerHTML = `<div class="brace-cue" hidden>
      <span hidden>Stop · </span>Hold <kbd></kbd> + <kbd></kbd><span> to brace</span>
    </div>
    <div class="ordnance">
      <div class="pressure warning" hidden>
        <span></span><div class="front" aria-hidden="true"><i></i></div>
        <strong></strong><em></em><em></em>
      </div>
      <div class="incoming warning" hidden><span></span><strong></strong><em></em></div>
      <div class="grip" hidden>
        <span class="notice"></span><span class="steer"></span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2L22 21L12 16L2 21Z"/></svg>
        <strong></strong><em></em><span class="carry"></span>
      </div>
      <div class="broadside warning" hidden><span></span> <strong></strong> <em></em></div>
      <div class="surge warning" hidden><span></span><strong></strong><em></em></div>
      <div class="condition">
        <svg viewBox="0 0 24 24" role="img" aria-label="Health">
          <path d="M8 2H16V8H22V16H16V22H8V16H2V8H8Z"/>
        </svg>
        <div class="rule"><i class="pulse"></i><i class="loss"></i><i class="health"></i></div>
        <b></b>
      </div>
      <div class="protection" hidden>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 4L12 2L21 4V10Q21 17 12 22Q3 17 3 10Z M7 11L11 15L17 8"/>
        </svg>
        Invulnerable
      </div>
      <div class="reserve">
        <span class="cast"></span>
        <svg viewBox="0 0 24 24" role="img" aria-label="Energy">
          <path d="M11 1H20L14 10H21L6 24L10 14H3Z"/>
        </svg>
        <div class="rule"><i></i><span class="restart" style="left:${(100 * restart) / MAX_ENERGY}%"></span></div><b></b>
      </div>
      <div class="maneuvers"></div>
    </div>`
    this.rally = root.querySelector('.brace-cue')!
    this.stop = this.rally.querySelector('span')!
    this.powerKey = reading(this.rally.querySelector('kbd')!)
    this.braceKey = reading(this.rally.querySelector('kbd:last-of-type')!)
    this.cluster = root.querySelector('.ordnance')!
    this.pressure = root.querySelector('.pressure')!
    this.pressureLabel = reading(this.pressure.querySelector('span')!)
    this.pressureFront = this.pressure.querySelector('i')!
    this.pressureValue = reading(this.pressure.querySelector('strong')!)
    this.pressureDetail = reading(this.pressure.querySelector('em')!)
    this.pressureStance = reading(this.pressure.querySelector('em:last-child')!)
    this.warning = root.querySelector('.incoming')!
    this.volley = this.warning.querySelector('span')!
    this.distance = this.warning.querySelector('strong')!
    this.distanceValue = reading(this.distance)
    this.response = this.warning.querySelector('em')!
    this.surge = root.querySelector('.surge')!
    this.strikeLabel = this.surge.querySelector('span')!
    this.strikeClock = this.surge.querySelector('strong')!
    this.strikeHint = this.surge.querySelector('em')!
    this.broadside = root.querySelector('.broadside')!
    this.batteryLabel = reading(this.broadside.querySelector('span')!)
    this.fuse = reading(this.broadside.querySelector('strong')!)
    this.egress = reading(this.broadside.querySelector('em')!)
    this.vitals = root.querySelector('.condition')!
    this.protection = root.querySelector('.protection')!
    this.hpValue = reading(this.vitals.querySelector('b')!)
    this.hpBar = root.querySelector('.health')!
    this.lossBar = root.querySelector('.loss')!
    this.pulse = this.vitals.querySelector('.pulse')!
    this.energyValue = reading(root.querySelector('.reserve b')!)
    this.energyBar = root.querySelector('.reserve i')!
    this.cast = root.querySelector('.cast')!
    this.grip = root.querySelector('.grip')!
    this.notice = reading(this.grip.querySelector('.notice')!)
    this.steer = reading(this.grip.querySelector('.steer')!)
    this.heading = this.grip.querySelector('svg')!
    this.carry = reading(this.grip.querySelector('.carry')!)
    this.command = reading(this.grip.querySelector('strong')!)
    this.deadline = reading(this.grip.querySelector('em')!)
    const row = root.querySelector('.maneuvers')!
    for (const slot of this.attacks) row.append(slot.item)
  }

  connect(w: Slice): void {
    this.cluster.hidden = !w.pilot
    this.rally.hidden = true
    this.braceCue = w.options.mode === 'battle' ? new BraceCue() : undefined
    this.cluster.dataset.titan = w.options.titan
    this.walking = this.channeling = false
    this.travelYaw = w.aim.yaw
    this.stride = -1
    this.hp = this.energy = -1
    this.tracked = undefined
    this.evadedAt = -Infinity
    this.weatherUntil = 0
    this.surgeGain = -1
    this.sampledHp = w.player.hp
    this.loss = 0
    this.delivery = this.launchLabel = this.impactLabel = this.impactResult = ''
    this.incidentMJ = 0
    this.update(w)
  }

  device(value: Device): void {
    if (this.input === value) return
    this.input = value
    for (const slot of this.attacks) slot.prompt.textContent = slot.binding[value]
  }

  private escape(w: Slice, b: Broadside): string {
    const { position: p, velocity: v } = w.player
    const start = lanes(b, w.tick, p.x, p.z)
    // The pivot can already be outside while a limb or the pulse latch
    // keeps the warning hot. Only the battery can issue a clear.
    if (!start) {
      this.stride = -1
      return this.cues.keep
    }

    // At the handoff a shoulder can still be in the live rake even
    // after the root leaves its paint. Never advise a turn back into it.
    const trailing = b.primaryDanger && !(start & 1)
    const fore = trailing ? gapSq(p.x, p.z, b.fore, b.lock) : 0
    const aft = trailing ? gapSq(p.x, p.z, b.aft, b.lock) : 0
    const c = Math.cos(this.travelYaw)
    const s = Math.sin(this.travelYaw)
    let best = Infinity
    let choice = -1
    let metres = 0
    for (let i = 0; i < strides.length; i++) {
      const { right, ahead } = strides[i]
      const dx = c * right + s * ahead
      const dz = s * right - c * ahead
      if (
        trailing &&
        (gapSq(p.x + dx, p.z + dz, b.fore, b.lock) < fore ||
          gapSq(p.x + dx, p.z + dz, b.aft, b.lock) < aft)
      )
        continue
      // Rank by remaining effort after braking drift, not by distance
      // alone. Keep the current chord through two metres of near ties.
      // Neither allowance enters the displayed ground distance.
      const credit = 0.75 * (v.x * dx + v.z * dz) + (this.stride === i ? 2 : 0)
      let previous = start
      for (let d = 1; d <= 2 * b.radius && d - credit < best; d++) {
        const mask = lanes(b, w.tick, p.x + dx * d, p.z + dz * d)
        if (mask & ~previous) break // Never cut back into an evaded lane.
        previous = mask
        if (mask) continue
        if (room(w, dx, dz, d)) {
          best = d - credit
          choice = i
          metres = d
        }
        break
      }
    }
    if (choice < 0) {
      this.stride = -1
      return this.cues.gap
    }
    if (this.stride === choice && this.toEdge === metres) return this.egress.data
    this.stride = choice
    this.toEdge = metres
    return `Sprint   ${strides[choice][this.cues.device]}   ${metres} m`
  }

  private battery(w: Slice): boolean {
    const bastion = w.response?.bastion
    if (
      !bastion?.unit ||
      bastion.unit.hp <= 0 ||
      bastion.battery.mode === 'idle' ||
      w.tick >= bastion.battery.crossEnd ||
      w.run.phase !== 'playing' ||
      w.player.hp <= 0
    ) {
      if (!this.broadside.hidden) {
        this.broadside.hidden = true
        this.batteryLabel.data = this.fuse.data = this.egress.data = ''
        this.stride = this.tenths = -1
      }
      return false
    }

    const b = bastion.battery
    const { danger } = b
    // The second mark is committed while the first rake is still live.
    // Keep both threats visible, but plan one run through their union.
    const follow = b.noted >= 0
    const label = !follow
      ? 'Broadside'
      : b.primaryDanger
        ? 'Broadside live · Cross lane'
        : 'Cross lane'
    if (this.batteryLabel.data !== label) this.batteryLabel.data = label
    if (this.broadside.hidden) this.broadside.hidden = false
    const discharge = follow ? b.crossAt : b.fireAt
    const tenths = Math.max(0, Math.ceil((discharge - w.tick) * (10 * STEP)))
    if (tenths !== this.tenths) {
      this.tenths = tenths
      this.fuse.data = tenths > 0 ? `${(tenths / 10).toFixed(1)} s` : 'Live'
    }
    if (!danger) this.stride = -1
    const action = danger
      ? this.escape(w, b)
      : follow && w.tick < b.primaryEnd
        ? 'Both clear'
        : 'Clear of lane'
    if (this.egress.data !== action) {
      this.egress.data = action
      this.broadside.classList.toggle('clear', !danger)
    }
    return danger
  }

  get directing(): boolean {
    return !this.warning.hidden || !this.broadside.hidden || !this.surge.hidden ||
      !this.pressure.hidden || (!this.grip.hidden && !!(this.command.data || this.notice.data))
  }

  // One short introduction in view, then a persistent bearing only within
  // the wind field. Use the mouth-height core for the close roar: the rim
  // itself can otherwise be screened by a building.
  private weather(w: Slice): string {
    const { spout: s, player, pilot, camera, options } = w
    if (!s || s.speed < 32) {
      this.weatherUntil = 0
      return ''
    }
    if (
      !this.broadside.hidden || pilot!.arsenal.active || pilot!.poise?.label ||
      player.power !== 'idle' || !player.hp || (w.run.phase !== 'playing' && w.run.phase !== 'roam')
    )
      return ''
    const dx = s.x - player.position.x
    const dz = s.z - player.position.z
    const d2 = dx * dx + dz * dz
    const near = d2 < 16 * s.radius * s.radius
    if (!near && this.weatherUntil && w.time >= this.weatherUntil) return ''
    const bearing = angleDelta(camera.yaw, Math.atan2(dx, -dz))
    if (!near && (d2 > 260 ** 2 || Math.abs(bearing) > 0.65)) return ''
    if (!this.weatherUntil) this.weatherUntil = w.time + 3
    const label = Math.abs(bearing) < 0.65 ? 'Vortex' : bearing > 0 ? 'Vortex →' : 'Vortex ←'
    if (this.volley.textContent !== label) this.volley.textContent = label
    this.count = -1
    this.range(Math.round(Math.sqrt(d2)))
    const m = player.mouth
    const h = m.y - s.y
    const x = s.x + h * s.shearX - m.x
    const z = s.z + h * s.shearZ - m.z
    const roar = pilot!.arsenal.fraction(Action.Roar) === 1 && !(w.input.held & Action.Roar)
    if (roar && x * x + z * z < s.radius * s.radius)
      return this.cues.break
    if (player.energy >= restart && d2 < TUNING[options.titan].reach ** 2) {
      if (options.titan === 'vesper') return this.cues.beam
      if (options.titan === 'caldera') return this.cues.heat
      if (s.wet && w.hydraulics) return this.cues.pull
    }
    return roar ? 'Roar at close range' : 'Keep clear'
  }

  private range(metres: number): void {
    if (this.metres !== metres) {
      this.metres = metres
      this.distanceValue.data = `${metres} m`
    }
  }

  // The deadline belongs to the storm, not the weapon's charge cycle.
  // Only a live path out through the mouth can promise an aimed diversion.
  private lightning(w: Slice, canChannel: boolean): void {
    const c = w.circuit
    if (
      !c || c.state === 'quiet' || c.state === 'grounded' || w.tick >= c.until ||
      !this.broadside.hidden || !w.player.hp ||
      (w.run.phase !== 'playing' && w.run.phase !== 'roam')
    ) {
      if (!this.surge.hidden) this.surge.hidden = true
      return
    }

    const rising = c.state === 'rising'
    // The leading field is not a promise: a different body can intercept
    // the descent. Attribute the result and energy to the actual contact.
    const rival = (rising ? c.approach : c.recipient) === w.rival?.id
    const label = rising
      ? rival ? 'Lightning · Rival leads'
        : w.rival?.player.hp && c.approach === PLAYER_ID ? 'Lightning · You lead' : 'Lightning'
      : c.state === 'diverted'
        ? rival ? 'Rival diverted lightning' : 'Lightning diverted'
        : rival ? 'Rival caught lightning' : 'Lightning caught'
    if (this.strikeLabel.textContent !== label) this.strikeLabel.textContent = label
    const tenths = rising ? Math.ceil((c.until - w.tick) * (10 * STEP)) : 0
    if (tenths !== this.strikeTenths) {
      this.strikeTenths = tenths
      this.strikeClock.textContent = tenths ? `${(tenths / 10).toFixed(1)} s` : ''
    }

    if (rising) {
      const hint = !canChannel ? ''
        : rival && w.player.power === 'channeling' ? 'Charge · Height · Proximity'
        : rival ? this.cues.contest
        : c.routed ? this.cues.ready
        : w.player.power === 'charging' ? this.cues.charging
        : this.cues.catchBolt
      if (this.strikeHint.textContent !== hint) this.strikeHint.textContent = hint
      this.surgeGain = -1
    } else if (c.armed && !rival) {
      const hint = canChannel ? this.cues.divert : ''
      if (this.strikeHint.textContent !== hint) this.strikeHint.textContent = hint
      this.surgeGain = -1
    } else if (this.surgeGain !== c.gain) {
      this.surgeGain = c.gain
      this.strikeHint.textContent = c.gain > 0
        ? `${rival ? 'Rival ' : ''}+${Math.round(c.gain * 10) / 10} energy` : ''
    }
    this.surge.classList.toggle('clear', !rival && (!rising || c.routed))
    if (this.surge.hidden) this.surge.hidden = false
  }

  private teachBrace(w: Slice): boolean {
    const cue = this.braceCue
    if (!cue) return false
    const { x, y } = cue
    const action = cue.locate(w, devicePixelRatio)
    if (!action) return false
    if (this.rally.hidden || cue.x !== x) this.rally.style.setProperty('--x', `${cue.x}px`)
    if (this.rally.hidden || cue.y !== y) this.rally.style.setProperty('--y', `${cue.y}px`)
    const stop = action === 'stop'
    if (this.stop.hidden === stop) this.stop.hidden = !stop
    if (this.powerKey.data !== this.cues.power) {
      this.powerKey.data = this.cues.power
      this.braceKey.data = this.cues.braceKey
    }
    return true
  }

  // The two jets meet at the projected seam, not at a percentage of shared
  // compression. A reversal changes the signed speed before it retakes centre.
  private pressureLock(w: Slice, canChannel: boolean): void {
    const rival = w.rival
    let label = ''
    let detail = ''
    let stance = ''
    let teaching = false
    let speed: number | undefined
    let edge = 0
    if (
      rival && w.run.phase === 'playing' && w.player.hp && rival.player.hp &&
      this.grip.hidden && this.warning.hidden && this.surge.hidden && this.broadside.hidden
    ) {
      const { front, player } = rival
      teaching = canChannel && w.player.charge > 0 && player.charge > 0 && this.teachBrace(w)
      if (front.active) {
        const { a, b, at, axis: n } = front
        const distance = (at.x - a.x) * n.x + (at.y - a.y) * n.y + (at.z - a.z) * n.z
        const span = (b.x - a.x) * n.x + (b.y - a.y) * n.y + (b.z - a.z) * n.z
        const seam = Math.round(100 * distance / span)
        if (seam !== this.seam) {
          this.seam = seam
          this.pressureFront.style.transform = `translateX(${seam}%)`
        }
        label = 'Clash'
        edge = speed = Math.round(front.speed)
        detail = edge > 0 ? 'Winning' : edge < 0 ? 'Losing' : 'Stalled'
        stance = front.bracing ? 'Braced' : teaching ? ''
          : w.input.moveForward || w.input.moveRight ? this.cues.stop : this.cues.brace
      } else if (w.tick - front.end < 1.4 / STEP) {
        edge = front.winner
        label = edge ? 'Rupture' : 'Pressure Lock'
        detail = edge > 0 ? 'Lock won' : edge < 0 ? 'Lock lost'
          : w.player.power === 'exhausted' ? 'Exhausted'
          : player.power === 'exhausted' ? 'Rival spent' : 'Vented'
      } else if (
        canChannel && !w.player.launched &&
        (player.power === 'charging' || player.power === 'channeling')
      ) {
        label = player.power === 'charging' ? 'Rival charging' : 'Rival firing'
        if (!teaching) detail = this.cues.clash
      }
    }
    if (this.rally.hidden === teaching) this.rally.hidden = !teaching
    if (!label) {
      if (!this.pressure.hidden) this.pressure.hidden = true
      return
    }
    if (this.pressure.hidden) this.pressure.hidden = false
    if (label !== this.pressureLabel.data) {
      this.pressureLabel.data = label
      this.pressure.classList.toggle('joined', speed !== undefined)
    }
    if (speed !== this.speed) {
      this.speed = speed
      this.pressureValue.data = speed === undefined ? ''
        : `${speed > 0 ? '+' : speed < 0 ? '−' : ''}${Math.abs(speed)} m/s`
    }
    if (detail !== this.pressureDetail.data) {
      this.pressureDetail.data = detail
      this.pressure.classList.toggle('clear', edge > 0)
      this.pressure.classList.toggle('losing', edge < 0)
    }
    if (stance !== this.pressureStance.data) this.pressureStance.data = stance
  }

  private incoming(w: Slice, canChannel: boolean, duelPriority: boolean): void {
    const { response, tick } = w
    const lock = missileLock(w)
    // A generic lateral hint can point straight back into a painted lane.
    const sprint = this.battery(w) ? 'Follow lane cue' : this.cues.sprint
    let action = ''
    let count = 0
    let clear = false
    if (lock) {
      this.tracked = lock.nearest
      count = lock.count
      this.range(lock.metres)
      if (lock.committed) action = 'Roar charging'
      else if (lock.crossing) action = 'Keep sprinting'
      else if (lock.counter) action = this.cues.counter
      else if (lock.preview) action = 'Wait for cyan'
      else if (lock.sprint) action = sprint
      else action = lock.near ? 'Close pass' : 'Incoming'
    } else if (response && w.run.phase === 'playing') {
      // Both outcomes replace the threat in the same strip. A new live
      // missile always takes priority, including within a staggered salvo.
      const deflectedAt = response.rockets.deflectedAt
      if (tick - Math.max(this.evadedAt, deflectedAt) < 52) {
        count = 1
        clear = true
        action = this.evadedAt > deflectedAt ? 'Evaded' : 'Deflected'
      } else {
        for (const u of response.units) {
          if (u.kind !== 'jet' || u.hp <= 0 || u.mode !== 'dive') continue
          action = sprint
          break
        }
      }
    }
    // One hold at a time. A live lock or inbound slab takes the hand;
    // a timed strike takes precedence over the vortex introduction.
    if (duelPriority) {
      if (!this.surge.hidden) this.surge.hidden = true
    } else if (w.circuit || !this.surge.hidden)
      this.lightning(w, canChannel && (!action || clear))
    const weather = !duelPriority && !action && this.surge.hidden && (w.spout || this.weatherUntil)
      ? this.weather(w) : ''
    if (!action && !weather) {
      if (!this.warning.hidden) {
        this.warning.hidden = true
        this.cluster.classList.remove('counter')
      }
      return
    }
    if (this.warning.hidden) this.warning.hidden = false
    const hideRange = !lock && !weather
    if (this.distance.hidden !== hideRange) this.distance.hidden = hideRange
    this.warning.classList.toggle('clear', clear)
    this.cluster.classList.toggle('counter', !!lock?.counter)
    if (!weather && this.count !== count) {
      this.count = count
      this.volley.textContent = count > 1 ? `${count} missiles` : count ? 'Missile' : 'Jet diving'
    }
    if ((action || weather) !== this.response.textContent) this.response.textContent = action || weather
  }

  // Rubble queues the bearing after this tick's structural solve. Compare
  // just that root across the next dispatch, excluding the original rip
  // and any later cascade. A moving fragment isn't a standing building.
  private impact(w: Slice, h: NonNullable<Slice['hurl']>): void {
    const id = h.impactTarget
    if (id <= PLAYER_ID || h.impactEnergy < 1) return
    if (w.tick === h.impactTick) {
      if (id === w.rival?.id) {
        // Grade the work paid at contact against the last free tick in
        // the rival's frame. A light load can land squarely. Spin and
        // moving limbs can add work, so this isn't a damage percentage.
        const energy = h.impactEnergy
        const incident = h.impactTick > h.throwTick ? this.incidentMJ : 0
        const hit = !incident ? 'Impact'
          : energy < incident * 0.5 ? 'Glance'
          : energy < incident * 0.75 ? 'Partial hit' : 'Full impact'
        this.impactLabel = `${this.delivery} · ${hit}`
        this.impactResult = `${energy.toFixed(1)} MJ`
        return
      }
      this.impactLabel = `${Math.round(h.impactEnergy)} MJ impact`
      this.impactResult = ''
      if (!w.rival) this.detachedBefore = w.structures.detachedFraction(id)
    } else if (!w.rival) {
      for (const site of w.structures.buildings) {
        if (site.id !== id) continue
        const delta = w.structures.detachedFraction(id) - this.detachedBefore
        const lost = Math.round(delta * site.baysX * site.baysZ * site.floors)
        this.impactResult = `${site.style ?? 'Building'} · ${lost || 'No'} ${lost === 1 ? 'bay' : 'bays'} lost`
        break
      }
    }
  }

  // A presentation can span many ticks. Decay the existing loss before
  // adding this tick's damage, so another hit never restarts an older one.
  sample(w: Slice): void {
    if (!w.pilot) return
    const h = w.hurl
    if (h) {
      const shot = h.flying
      if (w.tick === h.throwTick) {
        this.delivery = h.snapping ? 'Snap' : h.returning ? 'Return' : 'Hurl'
        this.launchLabel = shot?.launch ? `${this.delivery} · ${Math.round(length(shot.launch))} m/s` : ''
      }
      if (shot && w.rival)
        this.incidentMJ = shot.mass * distanceSq(shot.velocity, w.rival.player.velocity) / 2000
      else if (w.tick - h.impactTick <= 1) this.impact(w, h)
    }
    // Pilot.move latches the axes at the start of a march. Power strafes
    // track aim, including the final shot that exhausts after movement.
    const moving = !!(w.input.moveRight || w.input.moveForward)
    const power = w.player.power
    if (
      !moving ||
      !this.walking ||
      power === 'charging' ||
      power === 'channeling' ||
      (this.channeling && power === 'exhausted')
    )
      this.travelYaw = w.aim.yaw
    this.walking = moving
    this.channeling = power === 'channeling'

    // Observe the actual crossing, even if several ticks precede the next
    // frame. A missing round, a severed jet link or a roar is not a dodge.
    const m = this.tracked
    if (m && w.response) {
      const { rockets, units } = w.response
      if (!rockets.inbound.includes(m) || rockets.deflectedAt === w.tick) this.tracked = undefined
      else if (!m.locked) {
        const { position: p } = w.player
        const dx = m.position.x - p.x
        const dz = m.position.z - p.z
        let linked = false
        for (const u of units) {
          if (u.id !== m.source) continue
          linked = u.hp > 0
          break
        }
        if (!linked) this.tracked = undefined
        else if (dx * m.velocity.x + dz * m.velocity.z > 0) {
          this.evadedAt = w.tick
          this.tracked = undefined
        }
      }
    }
    const hp = w.player.hp
    if (!this.loss && hp === this.sampledHp) return
    const damage = this.sampledHp - hp
    this.sampledHp = hp
    const loss = this.loss * decay + damage
    this.loss = damage < 0 || loss < 0.25 ? 0 : loss
  }

  private condition(hp: number, tick: number): void {
    const critical = hp <= MAX_HP / 4
    if (hp !== this.hp) {
      const whole = Math.ceil(hp)
      if (whole !== Math.ceil(this.hp)) this.hpValue.data = String(whole)
      this.hp = hp
      this.cluster.classList.toggle('critical', critical)
      scale(this.hpBar, hp / MAX_HP)
    }

    if (critical) {
      const phase = (tick * STEP) % 1
      const intensity = Math.max(0, Math.min(phase / 0.1, (0.4 - phase) / 0.3))
      if (intensity !== this.intensity) {
        this.intensity = intensity
        this.pulse.style.opacity = String(intensity)
      }
    }
    const trail = hp + Math.min(this.loss, MAX_HP / 10)
    if (trail !== this.trail) {
      this.trail = trail
      scale(this.lossBar, trail / MAX_HP)
    }
  }

  private loadLabel(mass: number, material: string): string {
    if (mass !== this.mass || material !== this.material) {
      this.mass = mass
      this.material = material
      this.payload = `${mass.toFixed(mass < 10 ? 1 : 0)} t ${material}`
    }
    return this.payload
  }

  // Both grips borrow the same combo stroke. The committed hand decides
  // the control, not which launcher exists or where the rival is now.
  private grapple(w: Slice, flight: Flight, estimate?: ThrowEstimate): string {
    const { tick, rival, hurl: h } = w
    const hold = rival?.hold
    const arsenal = w.pilot!.arsenal
    const { cues } = this
    const idle = !arsenal.active && w.player.power === 'idle'
    const cast = h ? Math.max(h.missTick, h.brokenTick, h.throwTick, h.spillTick) : -Infinity
    const clinch = hold ? Math.max(hold.throwTick, hold.brokenTick) : -Infinity
    const age = tick - cast
    let stance = ''
    let notice = flight ? 'Incoming' : ''
    let steer = ''
    let load = ''
    let command = ''
    let failure = false
    let tenths = 0
    if (flight === 'receiving') {
      notice = cues.receive
      command = arsenal.counter?.load ? 'Braking · Keep holding' : 'Snap after catch'
    } else if (flight === 'catch') {
      command = cues.catch
    } else if (flight === 'snap') {
      stance = 'Caught'
      notice = cues.snap
      command = 'Hold to aim'
    } else if (h?.active) {
      const body = h.body
      if (!flight && body) {
        const { mass, lading } = body
        load = this.loadLabel(mass, lading === 'tank' ? 'steel tank' : lading === 'flat' ? 'container' : body.material)
      }
      // A tap can commit the cast before the arm finishes lifting.
      if (h.winding || h.snapping || !(w.input.held & Action.Clinch))
        command = h.snapping ? 'Snap return' : h.returning ? 'Returning' : 'Hurling'
      else {
        stance = h.load === 1 ? 'Loaded' : 'Hold to load'
        command = cues.aim
        tenths = Math.ceil(h.remaining * (10 * STEP))
      }
    } else if (hold?.active) {
      stance = hold.load === 1 ? 'Loaded' : 'Heave'
      steer = cues.steer
      command = w.input.held & Action.Clinch ? cues.throw : cues.hold
      tenths = Math.ceil(hold.remaining * STEP * 10)
    } else if (
      h && cast === h.spillTick && cast >= clinch && age < 48 &&
      (!arsenal.reaching || age * STEP <= arsenal.active!.age)
    ) {
      const { spillReason, spillBrake } = arsenal.counter!
      failure = spillBrake === undefined
      const reason = spills[spillReason!]
      command = spillBrake ? `${reason} · Speed −${spillBrake}%`
        : spillReason === 'released' ? `${reason} · ${cues.hold}` : reason
    } else if (flight) {
      // Keep both directions legible through the player's own recovery.
      // A live threat is not necessarily another opportunity to press F.
      if (h && cast === h.throwTick && age < 48 && h.impactTick < cast) command = 'Hurled'
    } else if (arsenal.reaching && this.raking && age * STEP > arsenal.active!.age) {
      // A fresh rake can start before a previous miss expires.
      stance = 'Rake'
    } else if (rival?.grabMiss && !(arsenal.reaching && this.raking)) {
      failure = true
      command = h && rival.hold.distant && (rival.grabMiss === 'miss' || rival.grabMiss === 'angle')
        ? w.railway ? 'Face a nearby wall or wagon' : 'Out of reach · Close in or face a wall'
        : missed[rival.grabMiss]
    } else if (arsenal.reaching && !this.raking) {
      stance = 'Grab'
      command = cues.hold
    } else if (hold && clinch > cast && (arsenal.releasing || (idle && tick - clinch < 32))) {
      if (clinch === hold.throwTick) steer = 'Thrown'
      else command = 'Grip broken'
    } else if (h && cast > clinch && age >= 0) {
      const free = idle || arsenal.reaching || arsenal.releasing
      if (cast === h.missTick && age < 72 && free) {
        failure = true
        command = w.railway ? 'No grip · Face a wall or wagon' : 'No rubble · Face a nearby wall'
      } else if (cast === h.brokenTick && age < 48 && free) {
        failure = true
        command = 'Grip broken'
      } else if (cast === h.throwTick) {
        // Only a paid contact with another body, never a ground stop,
        // a splash, a spent throw or an estimate from launch speed.
        if (h.impactTick < cast) {
          if (age < 48 && free && h.flying) command = this.launchLabel
        } else if (
          tick >= h.impactTick && tick - h.impactTick < (!rival && this.impactResult ? 90 : 60) &&
          h.impactEnergy >= 1 && h.impactTarget > PLAYER_ID &&
          this.warning.hidden && this.broadside.hidden && this.surge.hidden && !rival?.hurl?.active
        ) {
          notice = this.impactLabel
          command = this.impactResult
        }
      }
    }
    // Only a free lane or the initial rake can advertise a passing load.
    // The contact solve, not the reach, earns the aim and release prompts.
    if (!notice && !steer && !command) {
      if (idle && !this.raking && hold?.inReach()) command = cues.grab
      else if (idle || stance === 'Rake') {
        const reach = this.warning.hidden && this.broadside.hidden && this.surge.hidden
          ? w.freightReach : undefined
        if (reach) {
          const { wagon } = reach
          load = this.loadLabel(wagon.load!.mass, wagon.role === 'tank' ? 'steel tank' : 'container')
        }
        if (reach?.committed)
          command = !(w.input.held & Action.Clinch) ? 'Reaching' : cues.reach
        else if (reach || stance === 'Rake') command = cues.rip
      }
    }
    // A side-on lock can put a right-hand throw almost straight towards
    // the lens. Give the bearing relative to the view, not the wrist.
    const guide = steer && estimate
    const metres = guide ? Math.round(guide.metres) : 0
    if (metres !== this.flightMetres) {
      this.flightMetres = metres
      this.carry.data = metres ? `≈${metres} m` : ''
    }
    if (!notice && !steer && !command) {
      if (!this.grip.hidden) this.grip.hidden = true
      return ''
    }
    if (this.grip.hidden) this.grip.hidden = false
    if (notice !== this.notice.data) {
      this.notice.data = notice
      this.grip.classList.toggle('flight', !!flight)
      this.grip.classList.toggle('impact', !!notice && !flight)
    }
    const detail = load || steer
    if (detail !== this.steer.data) {
      this.steer.data = detail
      this.grip.classList.toggle('steering', !!steer)
    }
    if (command !== this.command.data) {
      this.command.data = command
      this.grip.classList.toggle('missed', failure)
    }
    const angle = guide ? Math.round(angleDelta(w.camera.yaw, guide.bearing) * 180 / Math.PI) : null
    if (angle !== this.angle) {
      this.angle = angle
      this.heading.style.display = angle === null ? 'none' : ''
      if (angle !== null) this.heading.style.transform = `rotate(${angle}deg)`
    }
    if (tenths !== this.releaseIn) {
      this.releaseIn = tenths
      this.deadline.data = tenths ? `Auto ${(tenths / 10).toFixed(1)}s` : ''
      this.grip.classList.toggle('urgent', tenths > 0 && tenths <= 3)
    }
    return stance
  }

  update(w: Slice, estimate?: ThrowEstimate): void {
    if (!w.pilot) return
    const device = document.documentElement.classList.contains('touch-play') ? 'touch' : this.input
    const key = device === 'touch' ? titans[w.options.titan].short : device === 'pad' ? 'RT' : 'RMB'
    if (key !== this.cues.power) {
      this.cues = cues(device, key)
      this.toEdge = -1
      if (this.word === 'Release') this.cast.textContent = this.cues.release
    }
    const { hp, energy, power } = w.player
    const roam = w.run.phase === 'roam'
    if (this.vitals.hidden !== roam) {
      this.vitals.hidden = roam
      this.protection.hidden = !roam
      this.cluster.classList.remove('critical')
      this.hp = -1
      this.loss = 0
    }
    if (!roam) this.condition(hp, w.tick)
    if (energy !== this.energy) {
      // Never round a nearly-ready reserve up to the ignition threshold.
      const whole = Math.floor(energy + 1e-8)
      if (whole !== Math.floor(this.energy + 1e-8))
        this.energyValue.data = w.options.mode === 'sandbox' ? '∞' : String(whole)
      this.energy = energy
      scale(this.energyBar, energy / MAX_ENERGY)
    }

    const arsenal = w.pilot.arsenal
    const move = arsenal.active?.move
    const firing = power === 'charging' || power === 'channeling'
    const unavailable = !firing && (power === 'exhausted' || energy < restart - 1e-8)
    // The reach borrows a combo pose. Its input, meter and recovery all
    // belong to the grab, even after the joint has let go of its load.
    const usable = w.run.phase === 'playing' || (roam && !w.rival)
    const grip = usable ? w.hurl?.active ? w.hurl : w.rival?.hold ?? w.hurl : undefined
    const flight: Flight = !usable || !w.rival || !w.hurl ? ''
      : w.hurl.receiving ? 'receiving'
      : w.hurl.snapReady ? 'snap'
      : arsenal.counter?.windup ? arsenal.queued === Action.Clinch ? 'receiving' : 'catch'
      : !w.hurl.threat ? ''
      : w.hurl.incoming ? 'catch' : 'incoming'
    const raking = !!grip && !!w.hurl && (
      w.hurl.active || !w.rival || w.rival.raking || flight === 'catch' || flight === 'receiving'
    )
    if (raking !== this.raking) {
      this.raking = raking
      this.cluster.classList.toggle('raking', raking)
    }
    const clinch = flight === 'receiving' || arsenal.reaching || arsenal.bound || arsenal.releasing
    const active = clinch ? Action.Clinch : move ? stroke[move] : firing ? Action.Power : 0
    const queued = arsenal.queued
    const recovery = arsenal.recovery
    const canChannel = !unavailable && !move && !clinch && !w.pilot.poise?.staggered
    const locked = usable && !flight && !!w.rival?.front.active
    this.incoming(w, canChannel, !!flight || locked)
    const stance = grip && !locked ? this.grapple(w, flight, estimate) : ''
    if ((!grip || locked) && !this.grip.hidden) this.grip.hidden = true
    if (w.rival || !this.pressure.hidden) this.pressureLock(w, canChannel)
    let word = stance || w.pilot.poise?.label || (clinch ? '' : move) || ''
    if (!word && !clinch) {
      if (power === 'charging') word = 'Charge'
      else if (power === 'channeling') word = titans[w.options.titan].short
      else if (power === 'exhausted') word = 'Release'
      else if (unavailable) word = 'Need 20'
    }
    if (word !== this.word) {
      this.cluster.dataset.cast = word
      this.word = word
      this.cast.textContent = word === 'Release' ? this.cues.release : word
    }
    for (const slot of this.attacks) {
      const action = slot.binding.action
      if (action === Action.Clinch) {
        if (slot.item.hidden === !!grip) slot.item.hidden = !grip
        if (!grip) continue
      }
      const standby = action === Action.Power && !firing
      const windingDown = action === active && (clinch ? arsenal.releasing : recovery > 0)
      let fraction: number
      if (action === Action.Clinch && flight === 'receiving') fraction = arsenal.counter!.closure
      else if (action === Action.Clinch && grip?.active) fraction = grip.load
      else if (action === Action.Clinch && arsenal.reaching) fraction = 0
      else if (windingDown && !clinch) fraction = recovery
      else if ((standby && !unavailable) || (clinch && action === Action.Combo)) fraction = 1
      else fraction = arsenal.fraction(action)
      const state =
        action === active
          ? windingDown ? 'recovering' : 'active'
          : action === queued
            ? 'queued'
            : w.pilot.poise?.staggered || (standby && unavailable)
              ? 'blocked'
              : fraction < 1
                ? 'cooling'
                : 'ready'
      if (slot.state !== state) {
        slot.state = state
        slot.item.dataset.state = state
      }
      if (slot.fraction !== fraction) {
        slot.fraction = fraction
        scale(slot.fill, fraction)
      }
    }
  }
}
