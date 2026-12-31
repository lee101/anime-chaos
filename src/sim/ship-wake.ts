import type { V3 } from '../core/math'
import { GRAVITY } from '../core/world'
import { AIR_WORK, FLOW_STEP, RHO, type Basin } from './basin'

// Short, dispersive ship waves and the depth-averaged flood have very
// different speeds. Transport the former in sparse groups, not by launching
// a new long-wave explosion at every propeller. Both meet in Sounding.
export const shipWakes = new WeakMap<Basin, ShipWake>()
const GROUPS = 960
const POSTS = GROUPS * 12 // four linear weights, each with up to two return columns
const DECAY = Math.exp(-FLOW_STEP / 8)
const DRAIN = Math.exp(-FLOW_STEP / 4.9)
const BREAK = Math.exp(-FLOW_STEP / 1.8)
const ROLL = Math.exp(-FLOW_STEP / 0.83)
const JET = Math.exp(-FLOW_STEP / 1.55)
const RETURN = Math.exp(-FLOW_STEP / 10)
const WAVE_WORK = (0.5 * RHO * GRAVITY) / AIR_WORK

class Group {
  x = 0
  z = 0
  dx = 0
  dz = 0
  post = 0
  backX = 0
  backZ = 0
  head = 0
  air = 0
  phase = 0
  frequency = 0
  inflow = 0
  formation = 0
  step = 0
}

// A group crossing a closed face breaks on the incident side. Require an
// open route round at least one corner even for a diagonal interpolation.
function open(b: Basin, i: number, j: number): boolean {
  const sill = Math.abs(i - j) === 1 ? b.sillX : b.sillZ
  const lip = Math.max(b.bed[i], b.bed[j], sill[Math.min(i, j)])
  return Math.min(b.bed[i] + b.h[i], b.bed[j] + b.h[j]) - lip > 0.04
}

function connected(b: Basin, i: number, j: number): boolean {
  if (i === j) return true
  const d = j - i
  if (Math.abs(d) === 1 || Math.abs(d) === b.cols) return open(b, i, j)
  const a = i + Math.sign(d) * b.cols
  const c = j - Math.sign(d) * b.cols
  return (open(b, i, a) && open(b, a, j)) || (open(b, i, c) && open(b, c, j))
}

export class ShipWake {
  private readonly groups = Array.from({ length: GROUPS }, () => new Group())
  private used = 0
  private recycle = 0
  private scheduled = false
  private readonly slot: Uint16Array
  readonly post = new Int32Array(POSTS)
  readonly lift = new Float32Array(POSTS)
  readonly air = new Float32Array(POSTS)
  readonly original = new Uint32Array(2 * POSTS)
  readonly state = new Uint8Array(POSTS)
  count = 0
  low = 0
  high = 0

  constructor(private readonly b: Basin) {
    this.slot = new Uint16Array(b.count)
    shipWakes.set(b, this)
  }

  // Supply just one wet post to a sleeping chart to schedule publication.
  // Never stretch Bore's work rectangle between far-apart moving vessels.
  schedule(): void {
    const b = this.b
    if (!b.active && this.used) {
      const i = this.groups[0].post
      b.include(i % b.cols, Math.floor(i / b.cols))
      this.scheduled = true
    }
  }

  private launch(at: V3, i: number, x: number, z: number, build: number): Group {
    const w = this.groups[this.used < GROUPS ? this.used++ : this.recycle++ % GROUPS]
    w.x = at.x
    w.z = at.z
    w.post = i
    w.phase = w.frequency = w.inflow = w.formation = 0
    w.step = FLOW_STEP * build
    // The hollow is inboard, not along the track. Otherwise successive
    // sources on a straight course cancel each other.
    const share = -1 / (Math.abs(x) + Math.abs(z))
    w.backX = x * share
    w.backZ = z * share
    return w
  }

  shed(at: V3, velocity: V3, side: V3, hand: number, draft: number, screw: boolean): void {
    const b = this.b
    const i = b.index(at.x, at.z)
    if (i < 0 || b.h[i] < 0.12 || draft <= 0) return
    const vx = velocity.x - b.vx[i],
      vz = velocity.z - b.vz[i]
    const speed = Math.sqrt(vx * vx + vz * vz)
    const closing = screw ? 0 : Math.max(0, b.rise[i] - velocity.y - 0.25)
    if (speed < 0.45 && !closing) return
    const scale = hand / Math.sqrt(side.x * side.x + side.z * side.z)
    const nx = side.x * scale,
      nz = side.z * scale
    const normal = vx * nx + vz * nz
    const axial = vx * nz - vz * nx
    const run = Math.min(8, screw ? Math.abs(axial) : speed)
    const load = Math.min(1, draft / 1.8) * (1 + (0.8 * normal) / Math.max(0.45, speed))
    const head = Math.min(0.25, (0.21 * run * run * load) / (2 * GRAVITY), 0.13 * draft)
    if (screw) {
      if (head < 0.002) return
      // The race starts on the shaft axis, not in the direction the
      // stern swings. Its outward roll mixes away before the slower
      // entrainment into the centreline. Limit the excursion by draft.
      const w = this.launch(at, i, nx, nz, Math.max(1.4, run * 0.5))
      const jet = -0.23 * Math.sign(axial) * run
      const spread = Math.min(run, 2.1 * draft)
      w.dx = jet * nz + 0.36 * spread * nx
      w.dz = -jet * nx + 0.36 * spread * nz
      w.inflow = 0.11 * spread * (Math.abs(nx) + Math.abs(nz))
      w.head = 0.34 * head
      w.air = Math.min(0.4, 0.08 * run * load)
      return
    }

    // Split the incident work between the outgoing rib, the much
    // smaller roll on the hull and the bubbles released by breaking.
    const entry = Math.min(0.13 * draft, 0.25, (closing * closing) / (2 * GRAVITY))
    const ridge = 0.84 * head
    const roll = 0.16 * head + 0.5 * entry
    const dose = WAVE_WORK * (head * head + entry * entry - ridge * ridge - roll * roll)
    const air = dose / (1 + dose)
    if (ridge >= 0.008) {
      // A cusp travels U/3 along the through-water course and sqrt(2) U/6
      // normal to it. Project the chine onto that normal: in a skid the
      // arms pinch together instead of turning with the new heading.
      const w = this.launch(at, i, nx, nz, Math.max(1.4, run * 0.5))
      const across = (Math.SQRT2 / 6) * (axial / speed)
      w.dx = (run / speed) * (vx / 3 - across * vz)
      w.dz = (run / speed) * (vz / 3 + across * vx)
      w.frequency = (FLOW_STEP * GRAVITY) / (Math.sqrt(8 / 3) * run)
      w.head = ridge
      w.air = 0.12 * air
    }

    // The broken sheet stays beside the chine as the gravity wave runs
    // out from under it. A descending corner can slap the water even
    // without forward way; the same corner lifting clear cannot.
    if (roll < 0.008 && 0.88 * air < 0.003) return
    const w = this.launch(at, i, nx, nz, Math.max(3, 1.5 * run))
    const spill = 0.21 * run + 0.18 * Math.min(6, closing)
    const along = 0.1 * Math.sign(axial) * run
    w.dx = along * nz + spill * nx
    w.dz = -along * nx + spill * nz
    w.head = roll
    w.air = 0.88 * air
  }

  private node(i: number): number {
    if (this.slot[i]) return this.slot[i] - 1
    const k = this.count++
    this.slot[i] = k + 1
    this.post[k] = i
    this.lift[k] = this.air[k] = 0
    return k
  }

  // Lift a crest entirely out of its own trailing trough. Don't borrow
  // through a wall or let crossing packets empty a shallow donor.
  private deposit(w: Group, i: number, weight: number, head: number): void {
    const b = this.b
    if (!weight || !connected(b, w.post, i)) return
    const k = this.node(i)
    this.air[k] += weight * w.air
    if (!head) return
    if (w.backX) this.liftFrom(k, i + Math.sign(w.backX), weight * head * Math.abs(w.backX))
    if (w.backZ)
      this.liftFrom(k, i + Math.sign(w.backZ) * b.cols, weight * head * Math.abs(w.backZ))
  }

  private liftFrom(k: number, j: number, height: number): void {
    const b = this.b
    if (!open(b, this.post[k], j)) return
    const l = this.node(j)
    // The next half cycle reverses the orbital displacement. Limit
    // withdrawal at the actual donor even when a trough crosses a shoal.
    const from = height > 0 ? l : k
    const to = height > 0 ? k : l
    const rise = Math.min(
      Math.abs(height),
      Math.min(0.34, 0.25 * b.h[this.post[from]]) + this.lift[from],
      0.34 - this.lift[to],
    )
    if (rise > 0) {
      this.lift[to] += rise
      this.lift[from] -= rise
    }
  }

  advance(): void {
    const b = this.b
    // Retire only our own untouched singleton. A real discharge or any
    // other driving footprint will already have widened the rectangle.
    if (this.scheduled && b.left === b.right && b.front === b.back) b.clear()
    this.scheduled = false
    for (let k = 0; k < this.count; k++) this.slot[this.post[k]] = 0
    this.count = 0
    for (let n = this.used - 1; n >= 0; n--) {
      const w = this.groups[n]
      const i = w.post
      if (b.h[i] <= 0.04 || (w.head < 0.008 && w.air < 0.003)) {
        this.groups[n] = this.groups[--this.used]
        this.groups[this.used] = w
        continue
      }
      const shoal = Math.min(1, Math.sqrt(b.h[i] / 2))
      const x = w.x + FLOW_STEP * ((w.dx + w.inflow * w.backX) * shoal + b.vx[i])
      const z = w.z + FLOW_STEP * ((w.dz + w.inflow * w.backZ) * shoal + b.vz[i])
      const j = b.index(x, z)
      if (j < 0) {
        // Leaving the survey isn't a collision.
        w.head = w.air = 0
        continue
      }
      const hit = !connected(b, i, j)
      if (!hit) {
        w.x = x
        w.z = z
        w.post = j
      }
      // Break at a wave height of about three quarters of local depth.
      // Only the lost part of the envelope can aerate the incident side.
      const limit = hit ? 0 : 0.38 * b.h[w.post]
      if (w.head > limit) {
        const dose = WAVE_WORK * (w.head * w.head - limit * limit) * w.formation
        w.air += (1 - w.air) * (dose / (1 + dose))
        w.head = limit
      }
      if (hit) {
        if (Math.abs(j - i) !== b.cols) w.dx = 0
        if (Math.abs(j - i) !== 1) w.dz = 0
        w.frequency = w.inflow = 0
      }
      const u = (w.x - b.x) / b.step,
        v = (w.z - b.z) / b.step
      const a = Math.floor(u),
        c = Math.floor(v),
        p = a + c * b.cols
      const s = u - a,
        t = v - c
      w.formation = Math.min(1, w.formation + w.step)
      const head = w.frequency ? w.head * Math.cos(w.phase) : w.head
      this.deposit(w, p, w.formation * (1 - s) * (1 - t), head)
      this.deposit(w, p + 1, w.formation * s * (1 - t), head)
      this.deposit(w, p + b.cols, w.formation * (1 - s) * t, head)
      this.deposit(w, p + b.cols + 1, w.formation * s * t, head)
      if (w.frequency) w.phase += w.frequency
      else {
        const drag = w.inflow ? JET : ROLL
        w.dx *= drag
        w.dz *= drag
        w.inflow *= RETURN
      }
      w.head *= (w.frequency ? DECAY : BREAK) * (0.92 + 0.08 * shoal)
      w.air *= w.inflow ? DRAIN : BREAK
    }
  }
}
