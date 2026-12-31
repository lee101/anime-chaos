import { axisAngle, quat, quatMul, rotate, set, v3, yawQuat } from '../core/math'
import { Batch, Material } from '../core/scene'
import { GRAVITY, STEP, STOREY, type DamageEvent } from '../core/world'
import type { Compound } from './compound'
import { faceBox, faces, type Face } from './hotel-detail'
import { DECK, type Bay } from './support'
import { Fit, furnished, LINING } from './tenancy'

// A timber-faced ceiling cassette and its two carriers, 17 kg/m² of the
// existing deck allowance. The rear edge sits in an open channel; the
// perimeter trim normally seats the other end. Once that seat tears away
// the two folded hangers can straighten and then draw through their clips.
// Forces (kN), free length and clip stroke (m) are game fits.
const { width, depth, back, gauge } = LINING
export const LINING_MASS = width * depth * 0.017
const ARM = depth / 2
const INERTIA = LINING_MASS * (depth ** 2 / 3 + gauge ** 2 / 12)
const WEIGHT_MOMENT = LINING_MASS * GRAVITY * ARM
const DROP = 0.56
const CLIP = 1.12
const STROKE = 0.26
const PICKUP = depth - 0.32
const LIMIT = 2 * Math.asin((DROP + STROKE) / (2 * PICKUP))
const pitch = v3(1, 0, 0)
const turns = faces.map(f => yawQuat(Math.atan2(-f.nx, f.nz)))
const a = v3(), b = v3(), bend = v3()

// A framed sheet bears at its leading edge, unlike loose splinters.
// The same skin identifies that contact mode after the last clip pulls.
export class LiningSkin extends Batch {
  constructor(pair: Ceiling, side: number, stock: number) {
    super(3)
    const { root, bay: c, face } = pair
    furnished(this, root.grid.spec, face, c.x, c.y - STOREY, c.z, 0, stock, Fit.Hidden, 0, 0, side)
  }
}

class LiningLeaf {
  readonly skin: LiningSkin
  readonly center = v3()
  readonly rotation = quat()
  readonly u: number
  private turn = 0
  speed = 0
  stopped = false

  constructor(readonly pair: Ceiling, side: number, stock: number, private readonly lost: number) {
    this.u = side * LINING.u
    this.skin = new LiningSkin(pair, side, stock)
    this.pose()
  }

  private pose(): void {
    const { bay: c, face: f } = this.pair
    const r = back + ARM * Math.cos(this.turn)
    set(this.center, c.x + f.nz * this.u + f.nx * r, c.y - DECK - gauge / 2 - ARM * Math.sin(this.turn),
      c.z - f.nx * this.u + f.nz * r)
    const q = this.rotation
    quatMul(turns[31 - Math.clz32(f.bit)], axisAngle(pitch, this.turn, q), q)
  }

  // Gravity is the only source of speed. Integrate work against actual
  // chord payout, not arc length. A single keeper takes the entire load
  // after a torn carrier; a pair can arrest it before the channel unseats.
  private kinetic(turn: number): number {
    const draw = Math.max(0, 2 * PICKUP * Math.sin(turn / 2) - DROP)
    return WEIGHT_MOMENT * Math.sin(turn) - (this.lost ? 1 : 2) * CLIP * draw
  }

  advance(): boolean {
    if (this.stopped) return false
    const resisting = 2 * PICKUP * Math.sin(this.turn / 2) >= DROP
      ? (this.lost ? 1 : 2) * CLIP * PICKUP * Math.cos(this.turn / 2) : 0
    const acceleration = (WEIGHT_MOMENT * Math.cos(this.turn) - resisting) / INERTIA
    let next = Math.min(LIMIT, this.turn + STEP * (this.speed + 0.5 * STEP * acceleration))
    const energy = this.kinetic(next)
    if (energy <= 0 || next <= this.turn) {
      // Resolve the last fractional step so the resting drop does not
      // depend on a numerical overshoot or on when it was last drawn.
      let lo = this.turn, hi = LIMIT
      for (let i = 0; i < 16; i++) {
        const m = (lo + hi) / 2
        if (this.kinetic(m) > 0) lo = m
        else hi = m
      }
      next = lo
      this.stopped = true
      this.speed = 0
    } else this.speed = Math.sqrt(2 * energy / INERTIA)
    this.turn = next
    this.pose()
    return !this.stopped && next === LIMIT
  }

  draw(out: Batch): void {
    const { bay: c, face: f } = this.pair
    out.appendTransformed(this.skin, this.center, this.rotation)
    for (let j = -1; j <= 1; j += 2) {
      if (j === this.lost) continue
      const u = this.u + j * LINING.runner
      const x = c.x + f.nz * u + f.nx * back, z = c.z - f.nx * u + f.nz * back
      const y = c.y - DECK - gauge / 2
      set(a, x + f.nx * PICKUP, y, z + f.nz * PICKUP)
      rotate(this.rotation, set(b, 0, 0, PICKUP), b)
      set(b, x + b.x, y + b.y, z + b.z)
      const span = 2 * PICKUP * Math.sin(this.turn / 2)
      if (span >= DROP) out.beamBetween(a, b, 0.036, 0x989892)
      else {
        const fold = -j * Math.sqrt(DROP ** 2 - span ** 2) / 2
        set(bend, (a.x + b.x) / 2 + f.nz * fold, (a.y + b.y) / 2, (a.z + b.z) / 2 - f.nx * fold)
        out.beamBetween(a, bend, 0.036, 0x989892)
        out.beamBetween(bend, b, 0.036, 0x989892)
      }
    }
  }
}

export class Ceiling {
  readonly face: Face
  readonly id: number
  readonly instigator: number
  readonly leaves: LiningLeaf[] = []
  // Page state: each side can seat once and leave once. The moving
  // pieces are submitted separately, never rebaking a tower per step.
  seated = 0

  constructor(readonly root: Compound, readonly bay: Bay, stock: number, event: DamageEvent, u: number) {
    this.id = event.id
    this.instigator = event.instigator
    this.face = faces[31 - Math.clz32(bay.faces)]
    for (let side = -1; side <= 1; side += 2) {
      // Project the pulled length of trim onto the two carriers. The
      // nearer keeper goes with the trim only within the struck half.
      const along = u - side * LINING.u
      const lost = Math.abs(along) <= LINING.u + event.radius ? (along >= 0 ? 1 : -1) : 0
      this.leaves.push(new LiningLeaf(this, side, stock, lost))
    }
  }

  drawSeat(out: Batch): void {
    const { bay: c, face: f } = this
    const y = c.y - DECK
    // Both screw lines remain embedded in the post strip even when
    // the falling carrier has slipped clear of the channel.
    faceBox(out, f, c.x, y - 0.045, c.z, 0, back, 3.74, 0.13, 0.12, 0x77746c, Material.Metal)
    faceBox(out, f, c.x, y - 0.048, c.z, 0, 0.1, 0.94, 0.096, 2.8, 0xc4bda7, Material.Wood)
    for (let i = -1; i <= 1; i += 2)
      for (let j = -1; j <= 1; j += 2)
        faceBox(out, f, c.x, y - 0.025, c.z, i * LINING.u + j * LINING.runner, back + PICKUP,
          0.11, 0.08, 0.14, 0x5f5f59, Material.Metal)
    for (const leaf of this.leaves) if (leaf.stopped) leaf.draw(out)
  }
}
