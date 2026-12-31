import { ARC_TINT, strokeFlux } from '../core/arc'
import { clamp, copy, distanceSq, hash32, scale, set, sub, TAU, v3, type V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import { PLAYER_ID, RayHit, TERRAIN_ID, waterLevel, type BodyView, type World } from '../core/world'
import { Basin } from './basin'
import type { Pilot } from './pilot'

const CORE = 3 // The terminal has already paid for this patch.
const SHEET = 0.025
const STEP = 1.35
const STEPS = 14
const CONTACTS = 3
const PROBES = 10
const UP = v3(0, 1, 0)

// A wet triangle can span a closed gate between two *full* columns.
// Test the same shared opening as the hydraulic solve, even at slack tide.
function open(b: Basin, i: number, j: number): boolean {
  const sill = Math.abs(i - j) === 1 ? b.sillX : b.sillZ
  const head = Math.min(b.bed[i] + b.h[i], b.bed[j] + b.h[j])
  return head - Math.max(b.bed[i], b.bed[j], sill[Math.min(i, j)]) > SHEET
}

function connected(b: Basin, i: number, j: number): boolean {
  const dx = j % b.cols - i % b.cols
  if (!dx || j - i === dx) return open(b, i, j)
  // A substep straddling a corner must not cut diagonally between banks.
  return open(b, i, i + dx) && open(b, i + dx, j) && open(b, i, j - dx) && open(b, j - dx, j)
}

class Link {
  readonly end = v3()
  from!: V3
  power = 0
}

class Contact {
  readonly point = v3()
  residual = 0
  end = 0
}

// The field dies within a tick; only a few paths of residual emission persist.
// Grow towards conductors, not along a fan of rays spaced around the terminal.
export class GroundCurrent {
  private readonly origin = v3()
  private readonly next = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: TERRAIN_ID }
  private readonly hit = new RayHit()
  private readonly links: Link[] = []
  private readonly contacts = Array.from({ length: CONTACTS }, () => new Contact())
  private readonly basin?: Basin
  private count = 0
  private birth = -Infinity
  private seed = 0
  private budget = 0
  private strength = 0
  private source = 0
  private probes = 0
  private branches = 0
  private endLevel = 0

  constructor(private readonly world: World) {
    const h = world.hydraulics
    if (h && 'basin' in h && h.basin instanceof Basin) this.basin = h.basin
  }

  // Equivalent length in open seawater. Use the original saltwater footprint
  // as a salinity proxy; a thin inland wash has less conducting cross-section.
  private resistance(
    p: V3, dx: number, dz: number, span: number, previous: number, bed: number,
  ): number {
    const { world: w, basin: b } = this
    let head = p.y
    let loss = 0
    for (let k = 1; k <= 6; k++) {
      const x = p.x + dx * (k / 6), z = p.z + dz * (k / 6)
      const y = waterLevel(w, x, z)
      const floor = w.terrain.height(x, z)
      const depth = Math.min(head, y) - Math.max(bed, floor)
      if (depth <= SHEET) return Infinity
      const i = b?.index(x, z) ?? -1
      if (b && previous >= 0 && i >= 0 && previous !== i && !connected(b, previous, i)) return Infinity
      const marine = b && i >= 0 ? b.rest[i] > 0 : w.terrain.water(x, z) !== -Infinity
      loss += (marine ? 1 : 1.34) * (1 + 0.28 / (0.15 + depth))
      previous = i
      head = y
      bed = floor
    }
    // The last probe lies exactly at the endpoint of a successful path.
    this.endLevel = head
    return span * loss / 6
  }

  // Choose the steepest remaining potential gradient in a narrow forward
  // cone. Bound both path length and work; never hunt around a blind corner.
  private walk(start: V3, x: number, z: number, budget: number, target = -1): boolean {
    const { world: w, next, ray, hit, links } = this
    const first = this.count
    let p = start
    let left = budget
    for (let step = 0; step < STEPS; step++) {
      const dx = x - p.x, dz = z - p.z
      const range = Math.hypot(dx, dz)
      if (range < 0.05 || left < 0.1) break
      const span = Math.min(STEP, range)
      const post = this.basin?.index(p.x, p.z) ?? -1
      const bed = w.terrain.height(p.x, p.z)
      let cost = Infinity, best = Infinity
      for (let side = -1; side <= 1; side++) {
        if (range <= STEP && side) continue
        const noise = hash32(++this.seed) / 4294967296
        const slip = side * (0.2 + 0.28 * noise)
        const length = span * Math.sqrt(1 + slip * slip)
        const weight = 1 + 0.22 * noise
        // Even infinitely deep salt water costs at least one per probe.
        // Keep the same multiplication order, random stream and tie break.
        if (length * 6 / 6 * weight >= best) continue
        const sx = (dx - dz * slip) * span / range
        const sz = (dz + dx * slip) * span / range
        const drop = this.resistance(p, sx, sz, length, post, bed)
        const score = drop * weight
        if (score >= best) continue
        best = score
        cost = drop
        set(next, p.x + sx, this.endLevel, p.z + sz)
      }
      if (cost > left) break

      // The water mesh would intercept its own tangent ray. Trace just under
      // the surface against the real limbs, panels, shutters and bridge piles.
      sub(next, p, ray.direction)
      ray.range = Math.hypot(ray.direction.x, ray.direction.y, ray.direction.z)
      scale(ray.direction, 1 / ray.range, ray.direction)
      copy(p, ray.origin).y -= 0.012
      const blocked = w.raycast(ray, hit)
      if (blocked) {
        if (hit.distance < 0.01) break
        const y = waterLevel(w, hit.point.x, hit.point.z)
        if (hit.point.y > y || hit.point.y <= w.terrain.height(hit.point.x, hit.point.z)) break
        cost *= hit.distance / ray.range
        set(next, hit.point.x, y, hit.point.z)
      }
      const link = links[this.count] ??= new Link()
      this.count++
      link.from = p
      link.power = this.strength * (left / this.budget)
      p = copy(next, link.end)
      left -= cost
      if (!blocked) continue
      if (hit.id !== target || distanceSq(hit.point, this.origin) <= CORE * CORE) break
      if (left <= 0) break
      const contact = this.contacts[this.branches]
      copy(hit.point, contact.point)
      contact.residual = left / this.budget
      contact.end = this.count
      return true
    }
    if (target < 0 && this.count > first) return true
    this.count = first
    return false
  }

  private readonly visit = (body: BodyView): void => {
    if (body.id === this.source || this.probes >= PROBES || this.branches >= CONTACTS) return
    // The player broad-phase sphere encloses its entire tail. Aim only at
    // posed volumes near the sheet; never treat the pelvis as a wet foot.
    if (body.kind === 'player') {
      const pilot = (this.world as World & { pilot?: Pilot | null }).pilot
      const volumes = body.id === PLAYER_ID ? pilot?.volumes : pilot?.rig.opponent?.surface
      if (volumes) {
        let closest = Infinity, aim: Readonly<V3> | undefined
        for (const { center, radius } of volumes) {
          const gap = Math.sqrt(distanceSq(center, this.origin)) - radius
          if (gap <= CORE) return
          if (gap >= closest || gap >= this.budget) continue
          if (Math.abs(center.y - waterLevel(this.world, center.x, center.z)) > radius) continue
          closest = gap
          aim = center
        }
        if (aim) this.contact(aim, body.id)
        return
      }
    } else if (body.kind === 'prop') {
      const { fixture } = body as BodyView & { fixture?: { material: string } }
      if (fixture && fixture.material !== 'steel') return
    } else if (body.kind !== 'car' && body.kind !== 'tank' && body.kind !== 'police' &&
      body.kind !== 'boat' && body.kind !== 'bastion') return
    this.contact(body.position, body.id)
  }

  private contact(at: Readonly<V3>, id: number): void {
    this.probes++
    if (this.walk(this.origin, at.x, at.z, this.budget, id)) this.branches++
  }

  strike(at: Readonly<V3>, strength: number, source: number, instigator: number): number {
    const { world: w, origin, links } = this
    const { x, z } = at
    const y = waterLevel(w, x, z)
    if (strength <= 0 || Math.abs(at.y - y) > 0.15 || y <= w.terrain.height(x, z) + SHEET) return 0
    set(origin, x, y, z)
    this.birth = w.tick
    this.strength = clamp(strength, 0, 1.4)
    this.budget = 10 + 6 * this.strength
    this.source = source
    this.seed = hash32(w.options.seed ^ w.tick ^ source)
    this.count = this.probes = this.branches = 0
    w.nearby(origin, this.budget, this.visit, 'targets')
    // Share one finite current between confirmed parallel paths. Use
    // remaining head as relative conductance; each share then pays its own
    // line losses. Probing more targets must not multiply the source.
    let total = 0, first = 0
    for (let i = 0; i < this.branches; i++) total += this.contacts[i].residual
    for (let i = 0; i < this.branches; i++) {
      const { point, residual, end } = this.contacts[i]
      const share = residual / total
      const glow = Math.sqrt(share)
      while (first < end) links[first++].power *= glow
      w.damage.enqueue({
        kind: 'beam', source, instigator,
        from: point, radius: 0.06, falloff: 'flat', groundCoupling: 0,
        amount: 9 * this.strength * share * residual, playerLimit: 7,
      })
    }

    // An unoccupied patch still returns current through the water itself.
    // Keep just one short leading track and a weaker offshoot from its flank.
    if (!this.branches) {
      let heading = TAU * (hash32(++this.seed) / 4294967296)
      for (let i = 0; i < 3; i++, heading += 2.4) {
        if (this.walk(origin, x + 9 * Math.cos(heading), z + 9 * Math.sin(heading), 0.64 * this.budget)) {
          this.branches++
          break
        }
      }
    }
    if (this.branches === 1 && this.count >= 4) {
      const stem = links[Math.floor(this.count * 0.36)]
      const p = stem.end, dx = p.x - stem.from.x, dz = p.z - stem.from.z
      const side = this.seed & 1 ? 2.4 : -2.4
      if (this.walk(p, p.x + 2 * dx - side * dz, p.z + 2 * dz + side * dx, this.budget * 0.3))
        this.branches++
    }
    w.hydraulics?.plunge(x, z, 2.5, 2.6 * this.strength, 95 * this.strength, source, instigator)
    if (w.structures.bearingHeight(x, z, y + 4) <= y)
      w.effects.burst('splash', origin, 0.52 * this.strength, UP)
    return this.branches
  }

  draw(frame: DrawFrame): void {
    const age = this.world.tick - this.birth
    if (age >= 5 || age < 0) return
    const flux = strokeFlux(age)
    for (let i = 0; i < this.count; i++) {
      const { from, end, power } = this.links[i]
      const glow = 4.2 * power * flux
      if (glow < 0.5) continue
      const a = set(this.ray.origin, from.x, from.y + 0.08, from.z)
      const b = set(this.next, end.x, end.y + 0.08, end.z)
      frame.beams.add(a, b, 0.045 + 0.073 * power, ARC_TINT, glow)
    }
  }
}
