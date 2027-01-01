import { renderView } from '../core/scene'
import { distance, saturate, transformPoint, v3, type V3 } from '../core/math'
import type { PlayerState } from '../core/world'
import type { Slice } from '../play/slice'
import { isBastionEngine } from '../army/hulls'
import { flagship, titans } from './display'
import { gateLabel } from './dock-status'

type Contact = NonNullable<Slice['picked']>

export class Sight {
  private static readonly contacts = {
    structure: 'Building',
    terrain: 'Ground',
    water: 'Water',
    debris: 'Debris',
    prop: 'Fixture',
    car: 'Car',
    train: 'Train',
    boat: 'Boat',
    player: 'Titan',
    jet: 'Jet',
    helicopter: 'Helicopter',
    police: 'Police',
    tank: 'Tank',
  }
  private readonly hud = document.querySelector<HTMLElement>('#hud')!
  private readonly sight = document.querySelector<HTMLElement>('#sight')!
  private elevation = NaN
  private lift = 0
  private rangeX = 0
  private rangeY = 0
  private readonly arcs = this.sight.querySelectorAll<HTMLElement>('#charge .arc')
  private readonly range = document.querySelector<HTMLElement>('#range')!
  private readonly counter = document.createElement('span')
  private readonly intercept = document.querySelector<HTMLElement>('#intercept')!
  private readonly ray = this.mark('mouth-ray')
  private readonly muzzle = this.mark('mouth-ring')
  private readonly edge = this.mark('mouth-edge')
  private readonly cast = this.mark('throw-line')
  private readonly pin = this.mark('throw-pin')
  private readonly origin = v3()
  private first = 0
  private last = 1
  private readonly view = new Float32Array(16)
  private readonly point = v3()
  private lastCharge = -1
  private lastDistance: number | '<1' = -1
  private lastLabel = ''
  private lastWarning = ''
  private downId = -1
  private receipt = ''
  private lastPower: PlayerState['power'] | null = null

  constructor() {
    this.hud.dataset.contact = ''
    this.hud.classList.remove('obstructed', 'stopped')
    this.intercept.hidden = true
    this.pin.hidden = this.cast.hidden = true
    this.range.textContent = ''
    this.range.hidden = true
    this.range.classList.remove('blocked', 'credited')
    this.range.style.translate = ''
    this.sight.style.translate = ''
    this.counter.className = 'stop-metres'
  }

  // Hud.connect replaces Sight, not the HUD. Reuse its painted marks.
  private mark(id: string): HTMLElement {
    const existing = document.getElementById(id)
    if (existing) return existing
    const node = document.createElement('i')
    node.id = id
    node.setAttribute('aria-hidden', 'true')
    this.intercept.before(node)
    return node
  }

  private readout(metres: number | '<1', label: string, miss: boolean, warning: string): void {
    if (metres === this.lastDistance && label === this.lastLabel && warning === this.lastWarning)
      return
    const changed = warning !== this.lastWarning || label !== this.lastLabel
    this.lastDistance = metres
    this.lastWarning = warning
    this.lastLabel = label
    const credited = !!label && label === this.receipt
    this.range.classList.toggle('blocked', warning === 'Blocked')
    this.range.classList.toggle('credited', credited)
    if (warning === 'Blocked') {
      // The jaw can cross several metre boundaries during one charge.
      // Keep the caption and its backing fixed until the contact changes.
      if (changed) this.range.replaceChildren(`${label} blocks muzzle · `, this.counter, ' m')
      this.counter.textContent = String(metres)
      return
    }
    let range = `${metres} m`
    if (miss) range = `${label} · ${range} max`
    else if (warning === 'Off axis') range = `${label} off axis · ${range}`
    else if (credited) range = `${label} · ${range}`
    else if (label) range += ` · ${label}`
    this.range.textContent = range
  }

  private miss({ aim, player, terrain }: Slice): string {
    if (aim.obstructed) return 'Off axis'
    const { hit } = aim
    const m = player.mouth
    if (aim.targetFound)
      return distance(m, aim.target) > hit.distance ? 'Out of range' : 'No contact'

    // The far streets are scenery. Check where the mouth ray actually
    // crosses grade, not its endpoint (which may already be out to sea).
    const p = hit.point
    if (p.y <= 0 && m.y > 0) {
      const t = m.y / (m.y - p.y)
      const x = m.x + (p.x - m.x) * t
      const z = m.z + (p.z - m.z) * t
      const g = terrain.grid
      const outside =
        x < g.x || x > g.x + (g.cols - 1) * g.step || z < g.z || z > g.z + (g.rows - 1) * g.step
      if (outside && terrain.water(x, z) === -Infinity) return 'Outside city'
    }
    return 'No contact'
  }

  // Traces precede fleet movement and damage settlement. A falling hull
  // still stops a ray, but a spent contact can retire in this very tick.
  private identify(w: Slice, hit: Contact, detailed = false): string | null {
    const { response } = w
    const direct = hit === w.aim.hit
    switch (hit.kind) {
      case 'player':
        if (w.rival && hit.id === w.rival.id) return titans[w.rival.titan].name
        break
      case 'miss':
        return this.miss(w)
      case 'bastion':
      case 'jet':
      case 'helicopter':
      case 'tank':
      case 'police':
        if (!response) return null
        for (const unit of response.units) {
          if (unit.id !== hit.id) continue
          if (unit.hp > 0) {
            if (hit.kind !== 'bastion') return Sight.contacts[hit.kind]
            if (!direct) return flagship
            return isBastionEngine(hit.part) ? 'Engine ×2' : 'Hull'
          }
          if (hit.kind !== 'jet') return 'Wreck'
          if (direct && w.tick - unit.entered < 60) {
            if (this.downId !== unit.id) {
              this.downId = unit.id
              const points = response.mission.creditFor(unit)
              this.receipt = points ? `Jet down +${points}` : ''
            }
            if (this.receipt) return this.receipt
          }
          return 'Downed jet'
        }
        return null
      case 'missile':
        if (response) {
          for (const round of response.rockets.inbound) if (round.id === hit.id) return 'Missile'
        }
        return null
      case 'prop':
        if (response) {
          for (const relay of response.mission.relays) {
            if (relay.id !== hit.id) continue
            if (!relay.hp) return null
            if (relay.key === 'repeater') return 'Salvo relay'
            return relay.key === 'west' ? 'Spire A' : 'Spire B'
          }
        }
        break
      case 'structure': {
        const gate = gateLabel(w, hit.id)
        if (gate) return gate
        break
      }
    }
    if (
      !detailed &&
      direct &&
      w.player.power !== 'channeling' &&
      hit.kind !== 'water' &&
      hit.kind !== 'debris'
    )
      return ''
    return Sight.contacts[hit.kind]
  }

  private contact(w: Slice): boolean {
    const { aim, player, picked } = w
    const { hit, obstructed } = aim
    const miss = hit.kind === 'miss'

    // A different face of the intended building isn't a blocked attack.
    // Keep the physical stop and its distance even while cutting nearer
    // cover, and identify a separate target without claiming a hit on it.
    const separate = picked && (picked.id !== hit.id || picked.kind !== hit.kind)
    let warning = ''
    if (obstructed && !miss && separate)
      warning = hit.distance < distance(player.mouth, aim.target) ? 'Blocked' : 'Off axis'
    let label = this.identify(w, hit, !!warning)
    const kind = label === null ? '' : hit.kind
    if (this.hud.dataset.contact !== kind) this.hud.dataset.contact = kind
    const credited = !!label && label === this.receipt
    if (credited) warning = ''
    if (label === 'Out of range' && picked && aim.targetFound) {
      const target = this.identify(w, picked)
      if (target) label = `${target} out of range`
    }
    const metres =
      warning === 'Blocked' && hit.distance > 0 && hit.distance < 1
        ? '<1'
        : Math.round(hit.distance)
    this.readout(metres, label ?? '', miss, warning)
    return label !== null
  }

  // Follow displaced cover without pulling the text into the corner HUD.
  // The diamond stays at the exact impact; only its caption is quantized.
  private placeRange(x: number, y: number): void {
    if (x === this.rangeX && y === this.rangeY) return
    this.rangeX = x
    this.rangeY = y
    this.range.style.translate = x || y ? `${x}vw ${y}vh` : ''
  }

  // Intersect the segment's parameter interval with one frustum plane.
  // Cut in view space: projecting either end behind the eye reverses the ray.
  private clip(a: number, b: number): boolean {
    if (a < 0) {
      if (b < 0) return false
      this.first = Math.max(this.first, a / (a - b))
    } else if (b < 0) this.last = Math.min(this.last, a / (a - b))
    return this.first <= this.last
  }

  // Only draw the travelled portion. The pick isn't a point on this segment:
  // even a clear camera ray can be beyond the head's yaw limit.
  private showRay({ camera, player }: Slice, focal: number): void {
    const a = transformPoint(this.view, player.mouth, this.origin)
    const b = this.point
    this.first = 0
    this.last = 1
    const depth = this.clip(-a.z - camera.near, -b.z - camera.near)
    const nearEnd = this.last
    const ax = a.x * focal
    const ay = -a.y * focal
    const bx = b.x * focal
    const by = -b.y * focal
    const width = 50 * camera.aspect
    const visible =
      depth &&
      this.clip(-a.z * width + ax, -b.z * width + bx) &&
      this.clip(-a.z * width - ax, -b.z * width - bx) &&
      this.clip(-a.z * 50 + ay, -b.z * 50 + by) &&
      this.clip(-a.z * 50 - ay, -b.z * 50 - by)
    const mouth = visible && this.first === 0
    this.muzzle.style.opacity = mouth ? '' : '0'
    if (mouth) this.muzzle.style.translate = `${ax / -a.z}vh ${ay / -a.z}vh`

    // A ring and stop alone read as a barred muzzle at zero travel. Never
    // extend a tiny stroke to a minimum length, or invent a clipped impact.
    const start = this.first
    const end = this.last
    const side = visible && end > start && end < nearEnd
    this.edge.style.opacity = side ? '' : '0'
    if (!visible) {
      this.ray.style.opacity = '0'
      return
    }
    const z0 = -a.z + (a.z - b.z) * start
    const z1 = -a.z + (a.z - b.z) * end
    const x = (ax + (bx - ax) * start) / z0
    const y = (ay + (by - ay) * start) / z0
    const u = (ax + (bx - ax) * end) / z1
    const v = (ay + (by - ay) * end) / z1
    const length = Math.hypot(u - x, v - y)
    this.ray.style.opacity = length < 0.15 ? '0' : ''
    if (!side && length < 0.15) return
    const turn = Math.atan2(v - y, u - x)
    if (length >= 0.15)
      this.ray.style.transform = `translate(${x}vh, ${y}vh) rotate(${turn}rad) scaleX(${length / 100})`
    if (side) this.edge.style.transform = `translate(${u}vh, ${v}vh) rotate(${turn}rad)`
  }

  // The mouth trace still measures the background through gaps between
  // the wings. Don't attach that range to an aircraft or a falling wreck.
  private airClearance(w: Slice, projected: boolean): number {
    if (!w.response) return 0
    const { camera, aim } = w
    let offset = 0
    const credited = !!this.lastLabel && this.lastLabel === this.receipt
    for (const u of w.response.units) {
      if (u.kind !== 'jet') continue
      if (!projected) {
        renderView(camera, this.view)
        projected = true
      }
      const p = transformPoint(this.view, u.position, this.point)
      if (p.z >= -camera.near) continue
      const scale = -50 / (p.z * Math.tan(camera.fovY / 2))
      const x = (p.x * scale) / camera.aspect
      const y = -p.y * scale - this.lift
      const radius = u.radius * scale
      const span = radius / camera.aspect
      if (x < -span - 3 || x > span + 17 || y < -radius - 4 || y > radius + 8) continue
      if (!credited && aim.hit.id !== u.id && w.picked?.id !== u.id) return -1
      offset = Math.max(offset, Math.min(12, Math.ceil(x + span + 1)))
    }
    return offset
  }

  // The open mark tracks a moving prediction. A solid one records the
  // exact instant of arrest, even if the wall is gone on the next draw.
  private throwMark(w: Slice, landing?: V3): void {
    const { player, cpu } = w.rival!
    const { camera } = w
    const at = landing ?? (w.tick - cpu.poise.wallTick < 36 ? cpu.poise.wallContact.point : undefined)
    if (!at && this.pin.hidden) return
    const end = at && transformPoint(this.view, at, this.point)
    const focal = 50 / Math.tan(camera.fovY / 2)
    if (!end || end.z >= -camera.near ||
        Math.abs(end.x) * focal >= -end.z * camera.aspect * 50 ||
        Math.abs(end.y) * focal >= -end.z * 50) {
      if (!this.pin.hidden) this.pin.hidden = this.cast.hidden = true
      return
    }
    const x = -end.x * focal / end.z, y = end.y * focal / end.z
    this.pin.style.translate = `${x}vh ${y}vh`
    this.pin.classList.toggle('slam', !landing)
    if (this.pin.hidden) this.pin.hidden = false
    if (landing) {
      const start = transformPoint(this.view, player.position, this.origin)
      const dx = -start.x * focal / start.z - x, dy = start.y * focal / start.z - y
      const span = Math.hypot(dx, dy)
      if (start.z < -camera.near && span > 1.6) {
        this.cast.style.transform = `translate(${x}vh, ${y}vh) rotate(${Math.atan2(dy, dx)}rad) scaleX(${span / 100})`
        if (this.cast.hidden) this.cast.hidden = false
        return
      }
    }
    if (!this.cast.hidden) this.cast.hidden = true
  }

  present(w: Slice, landing?: V3): void {
    const { player, aim, camera } = w
    if (player.power !== this.lastPower) {
      this.lastPower = player.power
      this.hud.dataset.power = player.power
    }
    const progress =
      player.power === 'channeling' ? 1 : player.power === 'charging' ? player.charge : 0
    if (progress !== this.lastCharge) {
      this.lastCharge = progress
      const turn = `rotate(${180 * saturate(progress)}deg)`
      this.arcs[0].style.transform = turn
      this.arcs[1].style.transform = turn
    }
    const { hit, obstructed } = aim
    if (!Number.isFinite(hit.distance)) return // No emitter trace before the first tick.
    const elevation = camera.pitch - aim.pitch
    if (w.rival || camera.yaw !== aim.yaw) {
      // Both the profile lock and the free shoulder can see the shot
      // obliquely. Keep the sight on the actual acquisition in either case.
      renderView(camera, this.view)
      const p = transformPoint(this.view, aim.target, this.point)
      const k = -50 / (Math.min(-camera.near, p.z) * Math.tan(camera.fovY / 2))
      this.lift = -p.y * k
      this.sight.style.translate = `${(p.x * k) / camera.aspect}vw ${this.lift}vh`
      this.elevation = NaN
      if (w.rival) this.throwMark(w, landing)
    } else if (elevation !== this.elevation) {
      this.elevation = elevation
      this.lift = elevation ? (-50 * Math.tan(elevation)) / Math.tan(camera.fovY / 2) : 0
      this.sight.style.translate = elevation ? `0 ${this.lift}vh` : ''
    }

    // Rift Beam shows its own path and impact in the world.
    if (w.options.titan === 'vesper') return

    const aiming = player.power === 'charging' || player.power === 'channeling'
    const current = this.contact(w)
    this.hud.classList.toggle('obstructed', current && aiming && obstructed)
    const quiet = !current || !aiming || this.lastLabel === 'No contact'
    const trace =
      current && aiming && hit.kind !== 'miss' && (obstructed || player.power === 'channeling')
    const stopped = trace && this.lastWarning === 'Blocked'
    this.hud.classList.toggle('stopped', stopped)
    if (trace) renderView(camera, this.view)
    const clearance = quiet ? 0 : this.airClearance(w, trace)
    const hidden = quiet || clearance < 0
    if (this.range.hidden !== hidden) this.range.hidden = hidden
    const offset = hidden ? 0 : clearance

    // Show the actual emitter stop even a few pixels away from the sight,
    // including the deeper face reached when the beam pierces a loose shard.
    if (trace) {
      const p = transformPoint(this.view, hit.point, this.point)
      const focal = 50 / Math.tan(camera.fovY / 2)
      if (stopped) this.showRay(w, focal)
      if (p.z <= -camera.near) {
        const scale = -focal / p.z
        const x = (p.x * scale) / camera.aspect
        const y = -p.y * scale
        if (Math.abs(x) <= 50 && Math.abs(y) <= 50) {
          if (obstructed) {
            const left = stopped && !offset ? -18 : offset
            const right = Math.max(left, Math.min(4, x))
            const down = Math.max(0, Math.min(10, y) - this.lift)
            this.placeRange(Math.round(right * 10) / 10, Math.round(down * 10) / 10)
          } else this.placeRange(offset, 0)
          this.intercept.style.translate = `${x}vw ${y}vh`
          this.intercept.classList.toggle('blocked', obstructed)
          if (this.intercept.hidden) this.intercept.hidden = false
          return
        }
      }
    }
    this.placeRange(offset, 0)
    if (!this.intercept.hidden) this.intercept.hidden = true
  }
}
