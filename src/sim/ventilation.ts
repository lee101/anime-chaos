import { copy, distanceSq, madd, saturate, set, v3 } from '../core/math'
import { BAY, RayHit, STEP, STOREY, waterLevel } from '../core/world'
import type { BodyView, DamageCause, World } from '../core/world'
import { Compound } from './compound'
import type { FireWorld, Seat } from './conduction'
import { parkingDeck } from './elevation'
import { DECK } from './support'
import type { StructureGrid } from './support'

const CAPACITY = 64
const LEAN = 21
const SPACING = 6
// Fractions of ONE withheld room dose. Even a target riding the head all
// the way down the lane cannot collect the full charge at each station.
const SHARES = [0.21, 0.32, 0.28, 0.19]
const DOOR = STOREY - DECK
const DOOR_FLOW = BAY * DOOR * Math.sqrt(DOOR)
type Burner = Seat & { char: number; heat: number; cause: DamageCause }

// The bays share air: posts, unlike perimeter infill, aren't partitions.
// Retain the stable material grid, never the borrowed pose of its carrier.
export class GasLayer {
  private grid?: StructureGrid
  private owner = -1
  private stock = 0
  private leak = 0
  private flash = Infinity
  private limit = 0
  private readonly probe = { origin: v3(), direction: v3(), range: 0 }
  private readonly hit = new RayHit()
  private readonly wave = {
    kind: 'blast' as const,
    source: -1,
    from: v3(),
    direction: this.probe.direction,
    radius: 0,
    amount: 0,
    impulse: 0,
    groundCoupling: 0,
  }
  readonly lip = v3()
  readonly head = v3()
  strength = 0
  clearance = 0

  get active() {
    return !!this.grid
  }

  get axis() {
    return this.probe.direction
  }

  get confined() {
    return this.active && this.flash === Infinity
  }

  private readonly locate = (body: BodyView): void => {
    if (body.id === this.owner && body instanceof Compound && body.fixed) this.grid = body.grid
  }

  reset(): void {
    this.grid = undefined
    this.stock = this.strength = 0
    this.flash = Infinity
  }

  bind(world: FireWorld, seat: Seat): void {
    const { spec } = seat.block!
    const floor = Math.floor(seat.part / (spec.baysX * spec.baysZ))
    // An exposed rooftop, open parking level or lattice can't hold a charge.
    if (
      seat.at.y > seat.rest.y - DECK ||
      parkingDeck(spec) ||
      (spec.style === 'plant' && floor) ||
      (spec.style !== 'hall' &&
        spec.style !== 'station' &&
        spec.style !== 'plant' &&
        spec.floors <= 6 &&
        floor < 2)
    )
      return
    this.owner = spec.id
    world.structures.nearby(seat.rest, 1, this.locate)
  }

  // A complete diaphragm above and below is essential. A torn floor
  // disperses the layer; a broken curtain wall gives it a directed outlet.
  private survey(world: World, seat: Seat): void {
    const { cells, stride } = this.grid!
    const first = seat.part - (seat.part % stride)
    const { spec, c, s } = seat.block!
    let closest = Infinity
    let flow = 0
    for (let i = first; i < first + stride; i++) {
      const b = cells[i]
      if (
        !b.slab ||
        b.owner !== this.owner ||
        (b.below && (!b.below.slab || b.below.owner !== this.owner))
      )
        return this.reset()
      for (let mask = b.faces; mask; mask &= mask - 1) {
        const bit = mask & -mask
        const skin = b.skin
        const gone = b.broken & bit
        // Opening factor A√H: a single clerestory leaks, but does not
        // supply a full bay fire like a stripped wall or open balcony.
        const h = gone ? DOOR : b.glass & bit ? 0 : skin ? skin.upper - skin.lower : 1.88
        if (!h) continue
        flow += BAY * h * Math.sqrt(h)
        if (flow > 2 * DOOR_FLOW) return this.reset()
        if (h < 1 || this.flash !== Infinity) continue
        const sign = bit === 1 || bit === 4 ? -1 : 1
        const dx = bit < 4 ? sign * c : -sign * s
        const dz = bit < 4 ? sign * s : sign * c
        const p = set(
          this.probe.origin,
          spec.x + c * b.x - s * b.z + dx * (BAY / 2 + 0.2),
          seat.rest.y - 1.44,
          spec.z + s * b.x + c * b.z + dz * (BAY / 2 + 0.2),
        )
        const d = distanceSq(seat.at, p)
        if (d >= closest) continue
        closest = d
        copy(p, this.lip)
        set(this.axis, dx, 0, dz)
      }
    }
    if (this.flash !== Infinity) return
    this.leak = flow / 7
    if (this.leak < 1) return
    // A remote opening or distributed leakage dilutes rather than ignites.
    if (closest > (2 * BAY) ** 2 || this.stock < LEAN) return this.reset()
    // Let the gravity current reach the hot pocket before ignition.
    this.flash = world.tick + Math.ceil((0.23 + Math.sqrt(closest) / 13) / STEP)
  }

  // Run on the combustion clock, never on the staggered particle budget.
  // The returned remainder alone is available to cook the joints this tick.
  burn(world: FireWorld, seat: Burner, dose: number, source: number): number {
    // Only armed, sealed floors need a scan. Detect a breach on its exact
    // tick: another partial heat pulse must not push a lean mixture over.
    if (!this.strength) this.survey(world, seat)
    if (!this.grid) return dose
    if (this.flash === Infinity) {
      this.stock *= 1 - STEP * (0.09 + 0.45 * this.leak + 1.8 * (1 - seat.heat))
      const stored = Math.min(
        CAPACITY - this.stock,
        dose * 0.74 * saturate(3 * (seat.char - 0.08)) * (1 - 0.59 * this.leak),
      )
      this.stock += stored
      return dose - stored
    }
    const age = world.tick - this.flash
    if (
      age >= SPACING * SHARES.length ||
      seat.heat < 0.58 ||
      waterLevel(world, this.lip.x, this.lip.z) >= this.lip.y
    )
      this.reset()
    else if (age >= 0) this.advance(world, source, seat.cause, age)
    return dose
  }

  private advance(world: World, source: number, cause: DamageCause, age: number): void {
    const { wave, probe, axis, lip, head, hit } = this
    const power = this.stock / CAPACITY
    const peak = Math.sqrt(power)
    const stride = 2.4 + 1.6 * power
    const index = age / SPACING
    const run = index * stride
    madd(lip, axis, run, head)
    if (world.hydraulics?.active && world.hydraulics.level(head.x, head.z) >= head.y)
      return this.reset()
    if (!(age % SPACING)) {
      // Probe back through the throat on each payment. A falling plate or
      // rising water intercepts the jet; there is no second exit or retry.
      madd(lip, axis, -1.5, probe.origin)
      probe.range = 22
      this.limit = (world.raycast(probe, hit, 'architecture') ? hit.distance : probe.range) - 1.5
      if (this.limit <= run + 0.3) return this.reset()
      madd(lip, axis, Math.min(this.limit - 0.15, run + stride / 2), wave.from)
      if (waterLevel(world, wave.from.x, wave.from.z) >= lip.y) return this.reset()
      wave.source = source
      wave.radius = 2.3 + power + index * 0.35
      wave.amount = this.stock * SHARES[index]
      wave.impulse = wave.amount * 0.58
      world.damage.enqueue(wave, cause)
      world.draft?.gust(wave.from, axis, peak, wave.radius * 1.6)
      if (!index) {
        world.effects.sound('blast', lip, 0.93 * peak, 0.8 + 0.14 * power)
        world.effects.shake(lip, 0.68 * peak)
      }
    }
    this.clearance = this.limit - run
    if (this.clearance < 0.15) return this.reset()
    this.strength = peak * saturate((SHARES.length - index) / 1.35)
  }
}
