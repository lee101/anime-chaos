import type { V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import { PLAYER_ID } from '../core/world'
import type { BodyView, DamageEvent, DamageSink, Ray, RayHit, World } from '../core/world'
import { Coil } from './relays'
import type { ArrayState, CombatBody, Unit } from './squad'

const bounty = { police: 25, tank: 100, helicopter: 150, jet: 300, bastion: 5000 }
const tierStep = 30
const escalation = { target: 3 * tierStep, buildings: 10, resonators: 30, repeater: 20 } as const

type Source = 'buildings' | 'units' | 'resonators' | 'repeater' | 'bastion'
interface Credit {
  count: number
  points: number
}

export class Mission implements ArrayState, CombatBody {
  readonly relays: Coil[] = []
  readonly escalation = escalation
  private readonly credits: Record<Source, Credit> = {
    buildings: { count: 0, points: 0 },
    units: { count: 0, points: 0 },
    resonators: { count: 0, points: 0 },
    repeater: { count: 0, points: 0 },
    bastion: { count: 0, points: 0 },
  }
  private readonly standing: number[] = []
  private readonly credited = new Set<number>()
  private readonly kills = { police: 0, tank: 0, helicopter: 0, jet: 0 }
  private bastionLost = false

  constructor(private readonly world: World) {
    for (const site of world.structures.buildings) {
      if (site.objective) this.relays.push(new Coil(world, site, site.objective))
      else this.standing.push(site.id)
    }
  }

  // Read the same credits that made the score, not the wreckage after the decision.
  get payout(): Readonly<Record<Source, Readonly<Credit>>> {
    return this.credits
  }

  private award(source: Source, points: number): void {
    const credit = this.credits[source]
    credit.count++
    credit.points += points
    this.world.run.score += points
  }

  get tier(): number {
    return Math.min(4, 1 + Math.floor(this.world.run.threat / tierStep))
  }

  get requested(): boolean {
    return (
      this.world.options.scene === 'play' &&
      this.world.run.phase === 'playing' &&
      this.credits.resonators.count === 2 &&
      this.tier === 4 &&
      !this.bastionLost
    )
  }

  // The score delta can include unrelated kills and buildings in this wave.
  creditFor(unit: Unit): number {
    return this.credited.has(unit.id) ? bounty[unit.kind] : 0
  }

  down(unit: Unit): void {
    const { run } = this.world
    if (run.phase !== 'playing' || this.credited.has(unit.id)) return
    const { kind } = unit
    // Resolve the result after the *whole* wave, including a simultaneous titan loss.
    if (kind === 'bastion') {
      this.bastionLost = true
      return
    }
    if (unit.cause?.instigator !== PLAYER_ID || this.kills[kind] >= 6) return
    this.kills[kind]++
    this.credited.add(unit.id)
    this.award('units', bounty[kind])
  }

  step(): void {
    const { run, structures, player } = this.world
    // The optional relay still has a physical bearing in free roam, but the
    // result screen already banked the run. No subsequent loss can alter it.
    for (const relay of this.relays) {
      if (!relay.settle() || run.phase !== 'playing') continue
      if (relay.key === 'repeater') {
        run.threat += escalation.repeater
        this.award('repeater', 1500)
      } else {
        run.threat += escalation.resonators
        this.award('resonators', 2000)
      }
    }
    if (run.phase !== 'playing') return

    // Only original, non-objective sites enter this list. A released group
    // never gets an entry of its own, even after it splits again on impact.
    const sites = this.standing
    for (let i = sites.length - 1; i >= 0; i--) {
      if (structures.detachedFraction(sites[i]) < 0.5) continue
      run.threat += escalation.buildings
      this.award('buildings', 500)
      sites[i] = sites[sites.length - 1]
      sites.pop()
    }
    if (player.hp <= 0) run.phase = 'defeat'
    else if (this.bastionLost) {
      // The carrier is an objective, not a last-hit bounty. A failing
      // building, unpiloted jet or fuel flash can finish it for the player.
      this.award('bastion', bounty.bastion)
      run.phase = 'victory'
    }
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    for (const relay of this.relays) if (relay.overlaps(center, radius)) visit(relay)
  }

  trace(ray: Ray, nearest: RayHit): void {
    for (const relay of this.relays) relay.trace(ray, nearest)
  }

  applyDamage(event: DamageEvent, _sink: DamageSink): void {
    if (event.amount <= 0 || event.kind === 'roar') return
    for (const relay of this.relays) relay.strike(event)
  }

  draw(frame: DrawFrame): void {
    for (const relay of this.relays) relay.draw(frame)
  }
}
