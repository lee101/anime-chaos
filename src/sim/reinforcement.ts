import { cross, dot, length, rotate, scale, set, sub, v3 } from '../core/math'
import { Batch, Material, Shape } from '../core/scene'
import { STEP } from '../core/world'
import type { Compound, DeckCrease } from './compound'
import { DECK } from './support'
import type { Bay } from './support'

// Once the footing has already failed, the concrete keys between ribs
// have gone. Only sliding friction remains (Caltrans CA14-2240, §3).
// Model two 25 mm bars in damaged cover at an assumed 1.25 MPa residual
// bond. This is kN per metre still embedded, NOT a second bearing.
const DRAG = Math.PI * 0.025 * 1250
const SHORT = 25 * 0.025
const LONG = 36 * 0.025

// Negative mat. Each shank turns into the crack at the same setback
// from its soffit pivot. Cover is to the bar centre.
const SETBACK = 0.22
const LAP = 0.053
const THROUGH = 0.09
const STOCK = 1.2
const GAUGE = 0.034

// The chord between those two turns bisects the fold angle. Project
// one arm of the rotating section onto that bisector to obtain HALF
// the new span. Pay any excess out of the buried shank, not by
// stretching the bar. Neither a rebound nor a skipped draw can refund it.
export function turnMat(fold: DeckCrease, angle: number): void {
  fold.turn += angle
  if (angle <= 0 || fold.turn <= 0) return
  const sine = Math.sin(fold.turn / 2)
  const takeUp = SETBACK * (Math.cos(fold.turn / 2) - 1)
  if (fold.paired) fold.lapSlip = Math.max(fold.lapSlip, takeUp + (DECK - LAP) * sine)
  fold.throughSlip = Math.max(fold.throughSlip, takeUp + (DECK - THROUGH) * sine)
}

interface Mat {
  fold: DeckCrease
  seat?: Batch
  lip?: Batch
  parted: boolean
}

function anchored(c: Bay, root: Compound): boolean {
  const lower = c.below
  return lower
    ? lower.owner === root.id && lower.rooted && !!(lower.slab || lower.column)
    : c.founded
}

export class Reinforcement {
  // Only heels which actually open need history. It belongs to the post,
  // not the first island to carry it through the air.
  private readonly paid = new WeakMap<Bay, [number, number]>()
  private readonly creases: Mat[] = []
  readonly release = v3()
  private readonly base = v3()
  private readonly tip = v3()
  private readonly local = v3()
  private readonly line = v3()
  private readonly arm = v3()
  private readonly along = v3()

  private ends(body: Compound, root: Compound, c: Bay, hand: number): void {
    const offset = hand * (0.5 * c.width - 0.08)
    const p = set(this.local, c.x + offset, c.y - c.legHeight, c.z - offset)
    root.world(p, this.base)
    p.y += c.shortening
    // A point on the sole belongs to the UPPER course even at zero stroke.
    const post = body.courses?.[c.floor] ?? body
    post.world(p, this.tip)
  }

  // Spend slip once, and only on a lifting heel. A slack bar cannot pull
  // the shoe back onto its stump or give a reversing frame a fresh brake.
  pull(body: Compound, root: Compound): number {
    let released = 0
    for (const c of body.shoes) {
      if (c.bearing || !c.toe || !anchored(c, root)) continue
      let pair = this.paid.get(c)
      for (let i = 0; i < 2; i++) {
        const limit = i ? LONG : SHORT
        const before = pair?.[i] ?? 0
        if (before === limit) continue
        this.ends(body, root, c, i ? 1 : -1)
        if (this.tip.y <= this.base.y) continue
        const line = sub(this.tip, this.base, this.line)
        const span = length(line)
        if (span <= before || span < 0.002) continue
        const next = Math.min(span, limit)
        if (!pair) {
          pair = [0, 0]
          this.paid.set(c, pair)
        }
        pair[i] = next
        if (next === limit) {
          const p = this.release
          released++
          p.x += (this.base.x - p.x) / released
          p.y += (this.base.y - p.y) / released
          p.z += (this.base.z - p.z) / released
        }
        // A coupled knee has its own two-body constraint. Never apply a
        // single-body impulse to one half of it. Its bars still pull free.
        if (body.knee) continue
        scale(line, 1 / span, line)
        const arm = sub(this.tip, body.pivot, this.arm)
        const roll = dot(cross(body.spin, arm, this.along), line)
        const speed = dot(body.velocityAt(this.tip, this.along), line)
        if (roll <= 0 || speed <= 0) continue
        // Integrate the diminishing bond over the new length only. Limit
        // both the impulse and its work, including a last sub-step of slip.
        const force = DRAG * (limit - 0.5 * (before + next))
        const dt = Math.min(STEP, (next - before) / speed)
        const j = Math.min(force * dt, Math.min(roll, speed) * body.foldMass(this.tip, line))
        body.impulse(this.tip, scale(line, -j, line))
      }
    }
    return released
  }

  drawHeel(out: Batch, body: Compound, root: Compound, c: Bay): void {
    const pair = this.paid.get(c)
    if (!pair) return
    const seated = body.hinged && anchored(c, root)
    for (let i = 0; i < 2; i++) {
      const slip = pair[i]
      if (!slip) continue
      const hand = i ? 1 : -1
      this.ends(body, root, c, hand)
      const { tip, base, line, local, arm } = this
      const post = body.courses?.[c.floor] ?? body
      if (!seated || slip === (i ? LONG : SHORT)) {
        // The pulled shank follows the loose post even after it rolls
        // over. Its dogleg is in material space, not a world-down spike.
        local.y -= slip * 0.7
        local.x += hand * slip * 0.1
        post.world(local, arm)
        local.z += hand * slip * 0.22
        local.y -= slip * 0.19
        post.world(local, base)
      } else {
        const span = length(sub(tip, base, line))
        if (span >= slip - 0.001) {
          out.beamBetween(base, tip, 0.044, 0x723f2a, Material.Metal, Shape.Box)
          continue
        }
        // Paid steel buckles on reclosure. Two equal legs preserve its
        // length; bend away from the column in the original footing frame.
        const away = rotate(root.rotation, set(local, hand, 0, -hand), local)
        const along = cross(line, away, this.along)
        if (length(along) < 1e-8) cross(line, set(local, 0, 1, 0), along)
        const bend = cross(along, line, arm)
        const size = length(bend)
        const sag = 0.5 * Math.sqrt(slip * slip - span * span)
        if (size > 1e-12) scale(bend, sag / size, bend)
        else set(bend, hand * sag, 0, 0)
        bend.x += 0.5 * (base.x + tip.x)
        bend.y += 0.5 * (base.y + tip.y)
        bend.z += 0.5 * (base.z + tip.z)
      }
      out.beamBetween(tip, arm, 0.044, 0x723f2a, Material.Metal, Shape.Box)
      out.beamBetween(arm, base, 0.041, 0x865236, Material.Metal, Shape.Box)
    }
  }

  retain(fold: DeckCrease): void {
    this.creases.push({ fold, parted: false })
  }

  // A second cut can move either end onto another body. Resolve the
  // owner at submission, but form each plastic return only once.
  drawEdges(out: Batch, detached: ReadonlyMap<number, Compound>): void {
    if (!this.creases.length) return
    let keep = 0
    for (const mat of this.creases) {
      const { fold } = mat
      const { seat, root, lip } = fold
      if (!seat.slab && !lip.slab) continue
      this.creases[keep++] = mat
      const a = !seat.slab ? undefined : seat.owner === root.id ? root : detached.get(seat.owner)
      const b = lip.slab ? detached.get(lip.owner) : undefined
      const attached = a === root && b?.fold === fold
      if (attached) this.links(out, fold, root, b)
      if (attached && fold.paired) continue
      if (a) this.returned(out, mat, 'seat', a, attached)
      if (b) this.returned(out, mat, 'lip', b, attached)
      mat.parted = !attached
    }
    this.creases.length = keep
  }

  private returned(out: Batch, mat: Mat, side: 'seat' | 'lip', body: Compound, attached: boolean): void {
    const { fold } = mat
    const c = fold[side]
    const other = side === 'seat' ? fold.lip : fold.seat
    let model = mat[side]
    if (!model) {
      model = mat[side] = new Batch(8)
      this.tails(model, c, other, true, fold.lapSlip)
    }
    if (!attached && !mat.parted) this.tails(model, c, other, false, fold.throughSlip)
    const row = body.courses?.[c.floor] ?? body
    out.appendTransformed(model, row.origin, row.rotation)
  }

  private links(out: Batch, fold: DeckCrease, a: Compound, b: Compound): void {
    const { seat, lip } = fold
    const x = lip.ix - seat.ix, z = lip.iz - seat.iz
    const { local, base, tip, arm, along, line } = this
    for (let i = 0; i < 4; i++) {
      const short = i === 1 || i === 2
      if (short && !fold.paired) continue
      const slip = short ? fold.lapSlip : fold.throughSlip
      const root = STOCK - slip
      const u = (i - 1.5) * 0.92
      const cx = (seat.x + lip.x) / 2 + z * u,
        cz = (seat.z + lip.z) / 2 - x * u
      const y = seat.y - (short ? LAP : THROUGH)
      a.world(set(local, cx - x * root, y, cz - z * root), base)
      a.world(set(local, cx - x * SETBACK, y, cz - z * SETBACK), arm)
      b.world(set(local, cx + x * root, y, cz + z * root), tip)
      b.world(set(local, cx + x * SETBACK, y, cz + z * SETBACK), along)
      out.beamBetween(base, arm, GAUGE, 0x683e2c, Material.Metal, Shape.Box)
      out.beamBetween(tip, along, GAUGE, 0x734834, Material.Metal, Shape.Box)

      // Buckle towards the soffit on closure. The two equal lengths
      // meet on the perpendicular bisector, even on a yawed building.
      sub(along, arm, line)
      const slack = (SETBACK + slip) ** 2 - dot(line, line) / 4
      if (slack <= 1e-12) {
        out.beamBetween(arm, along, GAUGE, 0x804932, Material.Metal, Shape.Box)
      } else {
        cross(b.axis, line, tip)
        scale(tip, Math.sqrt(slack / dot(tip, tip)), tip)
        tip.x += (arm.x + along.x) / 2
        tip.y += (arm.y + along.y) / 2
        tip.z += (arm.z + along.z) / 2
        out.beamBetween(arm, tip, GAUGE, 0x804932, Material.Metal, Shape.Box)
        out.beamBetween(tip, along, GAUGE, 0x804932, Material.Metal, Shape.Box)
      }
    }
  }

  // Pejatović & Muttoni (2024), §3.1: rupture near the crack at a
  // section of combined axial and bending strain. Approximate alternate
  // breaks at opposing turns: one end keeps most of the free chord,
  // the other a short nib. Never assign the same steel to both ends.
  private tails(out: Batch, c: Bay, other: Bay, short: boolean, slip: number): void {
    const x = other.ix - c.ix, z = other.iz - c.iz
    const y = c.y - (short ? LAP : THROUGH)
    const root = STOCK - slip
    // Assume the yielded length works back through at most one slab
    // depth of cover. Keep a full gauge clear of the old joint plane.
    const bend = SETBACK + Math.min(DECK, 4 * slip)
    const { base, arm, tip } = this
    for (let hand = -1; hand <= 1; hand += 2) {
      const u = hand * (short ? 0.46 : 1.38)
      const cx = (c.x + other.x) / 2 + z * u
      const cz = (c.z + other.z) / 2 - x * u
      // The other plate's local tangent is reversed. At each station
      // the opposite length adjustments cancel, including at zero slip.
      const free = bend + slip + hand * (SETBACK + slip - 2 * GAUGE)
      const reach = Math.min(bend - GAUGE, free * 0.8)
      const drop = Math.sqrt(free * free - reach * reach)
      set(base, cx - x * root, y, cz - z * root)
      set(arm, cx - x * bend, y, cz - z * bend)
      set(tip, arm.x + x * reach, y - drop, arm.z + z * reach)
      out.beamBetween(base, arm, GAUGE, 0x683e2c, Material.Metal, Shape.Box)
      out.beamBetween(arm, tip, GAUGE, 0x804932, Material.Metal, Shape.Box)
    }
  }
}
