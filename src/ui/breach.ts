import type { Unit } from '../army/squad'
import { Action, PLAYER_ID } from '../core/world'
import type { BuildingSpec, DamageEvent } from '../core/world'
import type { Slice } from '../play/slice'
import type { Compound } from '../sim/compound'

const bearings = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖']

// One opening line and two independent receipts. Neither is a scoring event.
export class FirstBreach {
  private readonly loss = new Map<BuildingSpec, string>()
  private readonly health = new WeakMap<Unit, number>()
  private next = 0
  private structure: 'intact' | 'breached' | 'collapsed' = 'intact'
  private site?: BuildingSpec
  private armor = false
  private opening = true
  private receipt = ''
  private until = 0

  constructor(private readonly w: Slice) {
    w.structures.onFloorLoss = this.record
  }

  // Capture the cause at separation. The mouth, strike patches and damage
  // slots can all have changed by the time the HUD samples the world.
  private readonly record = (root: Compound, event?: DamageEvent): void => {
    if (this.w.run.phase !== 'playing' || this.w.response!.mission.payout.resonators.count >= 2) {
      this.stop()
      return
    }
    const site = root.grid.spec
    if (site.objective || (this.site && site !== this.site)) return
    if (root.cause.instigator === PLAYER_ID) this.loss.set(site, this.source(site.id, event))
    else if (this.loss.has(site)) this.loss.set(site, 'Combined damage')
  }

  private source(id: number, event?: DamageEvent): string {
    if (!event || event.parentId || event.source !== PLAYER_ID) return 'Aftermath'
    if (event.kind === 'kinetic') {
      const strike = this.w.pilot!.arsenal.contact(event.id)
      if (!strike) return 'Body impact'
      return strike.id === id ? 'Melee hit' : 'Shockwave'
    }
    if (event.kind === 'beam') return this.w.aim.hit.id === id ? 'Beam hit' : 'Beam splash'
    if (event.kind === 'thermal') return 'Breath damage'
    return event.kind === 'roar' ? 'Roar' : 'Blast damage'
  }

  private stop(): void {
    this.w.structures.onFloorLoss = undefined
    this.loss.clear()
    this.site = undefined
  }

  private progress(site: BuildingSpec, fraction: number): void {
    const { camera, player, tick } = this.w
    const yaw = Math.atan2(site.x - player.position.x, player.position.z - site.z)
    const direction = bearings[Math.round((yaw - camera.yaw) * 4 / Math.PI) & 7]
    const name = site.style ? site.style[0].toUpperCase() + site.style.slice(1) : 'Building'
    // Detached floor area, not a damage estimate. Don't round up to a payout.
    const percent = Math.floor(100 * fraction) || '<1'
    this.receipt = `${this.loss.get(site)} · ${direction} ${name} ${percent}% / 50%`
    this.next = tick + 6
  }

  private hulls(): void {
    const { aim, player, pilot, response, time } = this.w
    for (const unit of response!.units) {
      if (unit.hp <= 0 || unit.kind === 'bastion') continue
      const previous = this.health.get(unit) ?? unit.maxHp
      if (unit.hp >= previous) continue
      this.health.set(unit, unit.hp)
      // A sight crossing or a shove without damage is not a hit. Match the
      // live mouth trace or the exact strike delivered to this hull.
      const cast = player.power === 'channeling' && aim.hit.id === unit.id
      if (!cast && !(unit.cause && pilot!.arsenal.contact(unit.cause.id))) continue
      this.armor = true
      if (time >= this.until) {
        this.receipt = unit.kind === 'tank' ? 'Armor hit' : 'Vehicle hit'
        this.until = time + 1.6
      }
      break
    }
  }

  get confirmed(): boolean {
    return this.w.time < this.until
  }

  hint(pad: boolean, touch = false): string {
    const { tick, time, player, pilot, structures, response, aim, picked } = this.w
    const paid = response!.mission.payout.buildings.count > 0
    if (paid && this.structure !== 'collapsed') {
      this.until = 0
      this.structure = 'collapsed'
      this.stop()
    } else if (this.structure === 'intact' && this.loss.size) {
      // A sweep can catch several buildings. Compare only affected sites,
      // once the support solve has finished and the payout is known.
      let best = 0
      for (const site of this.loss.keys()) {
        const fraction = structures.detachedFraction(site.id)
        if (fraction > best && fraction < 0.5) {
          best = fraction
          this.site = site
        }
      }
      if (this.site) {
        this.structure = 'breached'
        this.until = time + 2.6
        this.progress(this.site, best)
      } else this.loss.clear()
    } else if (this.site) {
      // Update this single site in place; further fragments never rearm it.
      if (!this.confirmed) this.stop()
      else if (tick >= this.next) this.progress(this.site, structures.detachedFraction(this.site.id))
    }
    if (!this.armor) this.hulls()
    if (this.confirmed) return this.receipt
    if (this.structure !== 'intact' || this.armor || !this.opening || time >= 5) return ''
    const { arsenal } = pilot!
    if (
      player.power !== 'idle' ||
      arsenal.active?.move === 'tail' ||
      arsenal.queued === Action.Tail
    ) {
      this.opening = false
      return ''
    }
    if (!arsenal.active && aim.targetFound && !aim.obstructed && aim.hit.id === picked?.id) {
      const { titan } = this.w.options
      if (aim.hit.kind === 'structure') {
        if (touch) {
          if (titan === 'nacre') return 'Hold Pull · Aim at the base'
          if (titan === 'caldera') return 'Hold Breath · Burn the base'
          return 'Hold Beam · Cut low across supports'
        }
        if (titan === 'nacre')
          return pad ? 'Hold RT · Pull at the base' : 'Hold RMB · Pull at the base'
        if (titan === 'caldera') return pad ? 'Hold RT · Burn the base' : 'Hold RMB · Burn the base'
        return pad ? 'Hold RT · Cut low across supports' : 'Hold RMB · Cut low across supports'
      }
      if (
        titan === 'nacre' && aim.hit.kind === 'water' &&
        this.w.squall && this.w.hydraulics && !this.w.spout
      ) {
        if (touch) return 'Hold Pull on open water to raise a vortex'
        return pad ? 'Hold RT on open water to raise a vortex' : 'Hold RMB on open water to raise a vortex'
      }
    }
    if (touch) return 'Get close · Tap Tail'
    return pad ? 'Get close · B Tail sweep' : 'Get close · Q Tail sweep'
  }
}
