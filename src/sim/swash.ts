import type { V3 } from '../core/math'
import { GRAVITY } from '../core/world'
import type { Surface, World } from '../core/world'
import { AIR_WORK, CAPILLARY, FLOW_STEP, RHO } from './basin'
import type { Basin } from './basin'

// Sills surveyed the START of this transfer. A pier can close the face
// exactly to that head even with deep water on both sides. An overtopping
// face, an open pool at slack water and the chart edge aren't impacts.
function bank(b: Basin, i: number, u: number, v: number): number {
  const { cols, rows, bed, vx, vz, east, south, sillX, sillZ } = b
  const head = bed[i] + b.h[i] - b.rise[i] * FLOW_STEP - CAPILLARY
  let wall = 0
  if (u > 0 && u + 1 < cols) {
    if (vx[i] > 0.1 && !east[i] && Math.max(bed[i + 1], sillX[i]) >= head) wall = 1
    if (vx[i] < -0.1 && !east[i - 1] && Math.max(bed[i - 1], sillX[i - 1]) >= head) wall = -1
  }
  if (v > 0 && v + 1 < rows && (!wall || Math.abs(vz[i]) > Math.abs(vx[i]))) {
    if (vz[i] > 0.1 && !south[i] && Math.max(bed[i + cols], sillZ[i]) >= head) return cols
    if (vz[i] < -0.1 && !south[i - cols] && Math.max(bed[i - cols], sillZ[i - cols]) >= head)
      return -cols
  }
  return wall
}

// The wall supplies a reaction, not work. Turn the stopped strip into
// already running wall jets. Require through-flow at their far ends: a
// blind pocket cannot spend the same impulse on a second turn this solve.
function turn(b: Basin, i: number, along: number, impulse: number, work: number): number {
  const x = Math.abs(along) === 1
  const flow = x ? b.east : b.south
  const velocity = x ? b.vx : b.vz
  const j = i + along
  const face = Math.min(i, j)
  const sign = Math.sign(along)
  if (sign * flow[face + along] <= 0) return 0
  const q = sign * flow[face]
  const lip = Math.max(b.bed[i], b.bed[j], (x ? b.sillX : b.sillZ)[face])
  const open = Math.min(b.bed[i] + b.h[i], b.bed[j] + b.h[j]) - lip
  if (open <= CAPILLARY) return 0
  const mass = Math.max(0.1, (b.h[i] + b.h[j]) * 0.5)
  // Bound by the discharge limit and price the full proposed increment
  // at its midpoint speed. A shortened one can only cost less.
  const room = 12 * Math.min(open, mass) - q
  if (room <= 0) return 0
  const dq = Math.min(room, impulse, (work * mass) / (q + 0.5 * impulse))
  flow[face] += sign * dq
  const dv = (sign * 0.5 * dq) / mass
  velocity[i] += dv
  velocity[j] += dv
  return (dq * (q + 0.5 * dq)) / mass
}

// Only the strip piling up against the wall loses its normal momentum.
// Leave the volume (and its potential energy) for the reflected wave.
// Units throughout are per horizontal area, divided by water density.
function breaker(b: Basin, i: number, wall: number, u: number, v: number): number {
  const x = Math.abs(wall) === 1
  const j = i - wall
  const face = Math.min(i, j)
  const flow = x ? b.east : b.south
  const velocity = x ? b.vx : b.vz
  const q = Math.abs(flow[face])
  const mass = Math.max(0.1, (b.h[i] + b.h[j]) * 0.5)
  const sheet = FLOW_STEP * Math.min(b.rise[i], q / b.step)
  const stopped = Math.min(q, sheet * (q / mass - 0.2))
  if (stopped <= 0) return 0
  const sign = Math.sign(wall)
  flow[face] -= sign * stopped
  const dv = (sign * 0.5 * stopped) / mass
  velocity[i] -= dv
  velocity[j] -= dv
  const work = (stopped * (q - 0.5 * stopped)) / mass

  const side = x ? b.south : b.east
  const stride = x ? b.cols : 1
  const at = x ? v : u
  const left = at >= 2 ? Math.max(0, -side[i - stride]) : 0
  const right = at + 2 < (x ? b.rows : b.cols) ? Math.max(0, side[i]) : 0
  let loss = work
  if (left || right) {
    // Split by outgoing discharge, fading to zero at slack. Reserve
    // half the stagnation work for turbulent mixing in the bend.
    const total = Math.max(left + right, 0.2 * q)
    const push = stopped / total
    const budget = (0.5 * work) / total
    if (left) loss -= turn(b, i, -stride, push * left, budget * left)
    if (right) loss -= turn(b, i, stride, push * right, budget * right)
  }
  // Two thirds bury bubbles; at most eight percent of the struck strip
  // is air. Only the balance is available to the shared spray lane.
  const dose = Math.min((2 * RHO * loss) / (3 * AIR_WORK), (0.08 / 0.008) * sheet)
  b.foam[i] += (1 - b.foam[i]) * (dose / (1 + dose))
  return (loss * b.area) / (3 * FLOW_STEP)
}

// Record where the first mobile sheet came from, not where the charted
// sea was. A previously dry ramp can supply the next post up the ramp.
const WEST = 1
const EAST = 2
const NORTH = 4
const SOUTH = 8
const SPENT = 16
const SHEET = 0.08

// Bore has transferred the volume already. Check the donor at the start
// of that transfer; the receiver need not have been wet or above datum.
function across(b: Basin, i: number, j: number, sill: number, q: number): number {
  if (q <= 0) return 0
  const donor = b.rise[i] > 0 ? j : i
  const depth = b.h[donor] - b.rise[donor] * FLOW_STEP
  return depth > CAPILLARY && b.bed[donor] + depth > Math.max(b.bed[i], b.bed[j], sill) ? q : 0
}

// Test an incoming face, not the net rise: a jet can traverse a full
// post as fast as it fills it. Compare the same discharge in the supply
// column and the narrower moving section over the lip. Neither a uniform
// current nor a pressure difference across a closed sill does any work here.
function jet(b: Basin, i: number, j: number, sill: number, q: number): number {
  if (q < 0.1 * b.step) return 0
  const { bed, h, rise } = b
  const lip = Math.max(bed[i], bed[j], sill)
  const supply = h[j] - rise[j] * FLOW_STEP
  const head = bed[j] + supply
  const tail = bed[i] + h[i] - rise[i] * FLOW_STEP
  if (head <= lip + CAPILLARY || head <= tail) return 0
  const section = Math.max(0.1, 0.5 * (head - lip + Math.max(0, tail - lip)))
  if (section >= supply) return 0
  const speed2 = (q / section) ** 2
  // Only the supercritical part can break. Limit its power both by
  // acceleration through the contraction and by the available head.
  const excess = speed2 - GRAVITY * Math.min(section, h[i])
  if (excess <= 0) return 0
  return (
    0.5 * q * b.step * Math.min(excess, speed2 - (q / supply) ** 2, 2 * GRAVITY * (head - tail))
  )
}

// Pressure can keep driving a spill after the first breaking crest. Use
// the moving face and the head halfway through this solve, not the rate
// of filling the post. The latter is zero in a steady race. Weight down
// smooth subcritical transport by the ratio of kinetic to wave speed².
function drive(b: Basin, i: number, j: number, sill: number, q: number): number {
  if (Math.abs(q) < 0.01) return 0
  const from = q > 0 ? j : i
  const to = q > 0 ? i : j
  const { bed, h, rise } = b
  const lip = Math.max(bed[from], bed[to], sill)
  const before = h[from] - rise[from] * FLOW_STEP
  const supply = bed[from] + before
  if (supply <= lip + CAPILLARY) return 0
  const head = supply + 0.5 * FLOW_STEP * rise[from]
  const tail = bed[to] + h[to] - 0.5 * FLOW_STEP * rise[to]
  if (head <= tail) return 0
  const section = Math.max(0.1, 0.5 * (head - lip + Math.max(0, tail - lip)))
  const speed2 = (q / section) ** 2
  return (
    (RHO * GRAVITY * Math.abs(q) * b.step * (head - tail) * speed2) / (speed2 + GRAVITY * section)
  )
}

function pressure(b: Basin, i: number, sign: number): number {
  const { cols, east, south, sillX, sillZ } = b
  let power = 0
  if (i % cols && sign * east[i - 1] > 0) power += drive(b, i, i - 1, sillX[i - 1], east[i - 1])
  if (sign * east[i] < 0) power += drive(b, i, i + 1, sillX[i], -east[i])
  if (i >= cols && sign * south[i - cols] > 0)
    power += drive(b, i, i - cols, sillZ[i - cols], south[i - cols])
  if (sign * south[i] < 0) power += drive(b, i, i + cols, sillZ[i], -south[i])
  return power
}

// Follow the local centre of hydraulic work. A few neighbouring posts
// can feed one roar, but activity on a different shore cannot move it.
// Keep the last two seconds of radiation for propagation to the boom.
class Race {
  private readonly history = new Float32Array(64 * 4)
  private readonly point = { x: 0, y: 0, z: 0, level: 0 }
  private samples = 0
  private u = 0
  private v = 0
  private level = 0

  constructor(
    readonly origin: Readonly<V3>,
    private readonly sign: number,
  ) {}

  start(b: Basin, i: number): number {
    this.samples = 0
    const power = b.rest[i] ? 0 : pressure(b, i, this.sign)
    if (power <= 1) return 0
    this.u = i % b.cols
    this.v = Math.floor(i / b.cols)
    this.level = 0
    return this.record(b, this.origin.y, power)
  }

  follow(b: Basin): void {
    if (!this.samples) return
    const u = Math.round(this.u),
      v = Math.round(this.v)
    let sum = 0,
      x = 0,
      y = 0,
      z = 0
    for (let r = Math.max(0, v - 2); r <= Math.min(b.rows - 1, v + 2); r++) {
      for (let c = Math.max(0, u - 2); c <= Math.min(b.cols - 1, u + 2); c++) {
        const i = r * b.cols + c
        if (b.rest[i] || b.h[i] < SHEET || (this.sign < 0 && b.rise[i] >= 0)) continue
        const d2 = (c - this.u) ** 2 + (r - this.v) ** 2
        if (d2 >= 6.25) continue
        const w = pressure(b, i, this.sign) * (1 - d2 / 6.25) ** 2
        sum += w
        x += w * c
        y += w * (b.bed[i] + b.h[i])
        z += w * r
      }
    }
    if (sum) {
      this.u += 0.12 * (x / sum - this.u)
      this.v += 0.12 * (z / sum - this.v)
    }
    this.record(b, sum ? y / sum : this.origin.y, sum)
  }

  private record(b: Basin, y: number, power: number): number {
    const target = Math.sqrt(power / (power + 16))
    this.level += (target - this.level) * (target > this.level ? 0.24 : 0.075)
    const k = (this.samples++ & 63) * 4
    this.history[k] = b.x + this.u * b.step
    this.history[k + 1] = y
    this.history[k + 2] = b.z + this.v * b.step
    this.history[k + 3] = this.level
    return target
  }

  heard(at: Readonly<V3>, delay: number) {
    const { origin, samples, history, point } = this
    if (!samples || at.x !== origin.x || at.y !== origin.y || at.z !== origin.z) return
    const lag = Math.min(samples - 1, 63, Math.round(delay / FLOW_STEP))
    const k = ((samples - 1 - lag) & 63) * 4
    point.x = history[k]
    point.y = history[k + 1]
    point.z = history[k + 2]
    point.level = history[k + 3]
    return point
  }
}

// The launch point is copied twice on the way to the mixer. Scope tracks
// to the stable player body (replay cameras can be replaced each draw).
// Match the exact point so a wreck using the same master stays stationary.
const races = new WeakMap<Readonly<V3>, { waterline: Race; backrush: Race }>()

export function swashAt(
  cue: 'waterline' | 'backrush',
  at: Readonly<V3>,
  body: Readonly<V3>,
  delay: number,
) {
  return races.get(body)?.[cue].heard(at, delay)
}

export class Swash {
  private readonly arrival = { tick: -1, x: 0, y: 0, z: 0, vx: 0, vz: 0, rise: 0 }
  private readonly withdrawal = { ...this.arrival }
  private readonly races = {
    waterline: new Race(this.arrival, 1),
    backrush: new Race(this.withdrawal, -1),
  }
  private readonly runup: Uint8Array
  private readonly drawn: Float32Array
  private readonly spray = { x: 0, y: 0, z: 0 }
  private readonly direction = { x: 0, y: 0, z: 0 }
  private readonly sheet = { flow: 0, speed: 0, area: 0, power: 0 }
  private sprayUntil = 0
  private breaks = 0
  private returns = 0
  private breakUntil = 0
  private returnUntil = 0
  private maskedUntil = 0

  constructor(
    private readonly world: World,
    private readonly basin: Basin,
  ) {
    this.runup = new Uint8Array(basin.count)
    this.drawn = new Float32Array(basin.count)
  }

  // One encounter per wetting, independent of the sound lanes. Count only
  // the net gain/loss supported by moving faces, never along-bank transport.
  private crossing(i: number, u: number, v: number): boolean {
    const { basin: b, runup, drawn, sheet } = this
    const { cols, rows, east, south, sillX, sillZ, rise, h, bed, step } = b
    // A final strip can peel away in one solve. Let that still-mobile
    // post report the retreat, never a dry post or a pinned film.
    const entering = rise[i] > 0
    const before = h[i] - rise[i] * FLOW_STEP
    if (h[i] <= CAPILLARY || (entering && before < 0.02)) {
      runup[i] = 0
      drawn[i] = 0
      if (h[i] < SHEET) return false
    }
    const state = runup[i]
    if (state === SPENT) return false
    if (entering) {
      drawn[i] = 0
      if (state || h[i] < SHEET || before >= SHEET) return false
    } else if (!state) return false

    const faces = entering ? WEST | EAST | NORTH | SOUTH : state
    const sign = entering ? 1 : -1
    const w = u && faces & WEST ? across(b, i, i - 1, sillX[i - 1], sign * east[i - 1]) : 0
    const e = u + 1 < cols && faces & EAST ? across(b, i, i + 1, sillX[i], -sign * east[i]) : 0
    const n =
      v && faces & NORTH ? across(b, i, i - cols, sillZ[i - cols], sign * south[i - cols]) : 0
    const s = v + 1 < rows && faces & SOUTH ? across(b, i, i + cols, sillZ[i], -sign * south[i]) : 0
    const peak = Math.max(w, e, n, s)
    const q = Math.min(w + e + n + s, Math.abs(rise[i]) * step)
    if (!q) {
      drawn[i] = 0
      return false
    }
    if (entering) {
      runup[i] = (w ? WEST : 0) | (e ? EAST : 0) | (n ? NORTH : 0) | (s ? SOUTH : 0)
      if (q < 0.1 * step) return false
      sheet.area = 0
    } else {
      // Wait for a strip to peel back, not the first sign change near
      // slack water. Drawdown is paid in metres through entry faces only.
      if (q < 0.01 || peak < 0.08 * before) {
        drawn[i] = 0
        return false
      }
      const loss = (drawn[i] += (q * FLOW_STEP) / step)
      if (loss < 0.02 || loss < 0.05 * h[i]) return false
      runup[i] = SPENT
      // Equivalent footprint exposed by that loss at the charged depth.
      sheet.area = (b.area * loss) / (h[i] + loss)
    }

    // Use the moving section above the lip, not velocity averaged with
    // other faces (two opposing jets can cancel at the post).
    const j = peak === w ? i - 1 : peak === e ? i + 1 : peak === n ? i - cols : i + cols
    const sill = peak === w ? sillX[j] : peak === e ? sillX[i] : peak === n ? sillZ[j] : sillZ[i]
    const lip = Math.max(bed[i], bed[j], sill)
    const a = Math.max(0, bed[i] + before - lip)
    const c = Math.max(0, bed[j] + h[j] - rise[j] * FLOW_STEP - lip)
    sheet.speed = peak / Math.max(0.1, (a + c) * 0.5)
    sheet.flow = q * step

    // On a sloping return the falling sheet can also release potential
    // energy, but only down to the receiving surface, not the bed below it.
    const fall = entering ? 0 : Math.max(0, bed[i] - (bed[j] + h[j]))
    const excess = sheet.speed ** 2 + rise[i] ** 2 + 2 * GRAVITY * fall - GRAVITY * h[i]
    sheet.power = 0.5 * sheet.flow * Math.max(0, excess)
    return true
  }

  private splash(i: number, power: number, wall: number): void {
    const { basin: b, spray, direction, world } = this
    spray.x = b.x + (i % b.cols) * b.step
    spray.y = b.bed[i] + b.h[i]
    spray.z = b.z + Math.floor(i / b.cols) * b.step
    // Turn the normal approach up and slightly back over the wet side.
    // The plume also inherits the local flow; a vertical aim alone would
    // carry the fan straight through the barrier that arrested the sheet.
    const x = Math.abs(wall) === 1
    const z = Math.abs(wall) === b.cols
    direction.x = x ? -0.45 * b.vx[i] : b.vx[i]
    direction.z = z ? -0.45 * b.vz[i] : b.vz[i]
    direction.y = wall ? Math.hypot(b.rise[i], x ? b.vx[i] : b.vz[i]) : Math.abs(b.rise[i])
    world.effects.burst('splash', spray, (0.85 * power) / (power + 14), direction)
    // Space fans by half a post of travel, but don't let a slow draw
    // mask a new front beyond the short swash attack.
    const speed = Math.hypot(x ? 0 : b.vx[i], b.rise[i], z ? 0 : b.vz[i])
    this.sprayUntil = world.time + Math.min(0.35, (0.5 * b.step) / speed)
  }

  step(): void {
    const { world, basin: b } = this
    const { time } = world
    const advancing = time >= this.breakUntil && time >= this.maskedUntil

    // Track run-up even under an earlier sound's tail. A front can wet
    // several bank nodes; don't replay its steady outflow as the lane opens.
    const { cols, rows, h, rest, rise, east, south, sillX, sillZ } = b
    let plume = -1,
      deflection = 0,
      peak = 1,
      best = -1,
      strongest = 0,
      pace = 0,
      exposure = 0
    let surface: Surface = 'earth'
    const sites = b.swashCount
    b.swashCount = 0
    for (let k = 0; k < sites; k++) {
      const i = b.swash[k]
      const u = i % cols
      const v = (i - u) / cols
      const dh = rise[i]
      let edge = i
      let volume = dh * b.area
      if (rest[i] === 0) {
        const crossing = dh !== 0 && this.crossing(i, u, v)
        let power = crossing ? this.sheet.power : 0
        // An already flooded apron can still carry a contracting jet.
        // Compare individual faces; don't sum a broad field of trickles.
        if (dh >= 0 && h[i] >= SHEET && (b.vx[i] || b.vz[i])) {
          if (u && east[i - 1] > 0)
            power = Math.max(power, jet(b, i, i - 1, sillX[i - 1], east[i - 1]))
          if (u + 1 < cols && east[i] < 0)
            power = Math.max(power, jet(b, i, i + 1, sillX[i], -east[i]))
          if (v && south[i - cols] > 0)
            power = Math.max(power, jet(b, i, i - cols, sillZ[i - cols], south[i - cols]))
          if (v + 1 < rows && south[i] < 0)
            power = Math.max(power, jet(b, i, i + cols, sillZ[i], -south[i]))
        }
        // The next crest can hit a wall on a previously flooded apron.
        // There is no new waterline crossing. Arrest the incident strip
        // just as in a deep pool, without charging the first wetting twice.
        const wall = dh >= 0.12 && h[i] - dh * FLOW_STEP >= SHEET ? bank(b, i, u, v) : 0
        if (wall) breaker(b, i, wall, u, v)
        if (!crossing && power <= 1) continue
        if (power > 0) {
          // The first strip wets the bank before it can tear free.
          // Charge one solve of work, not a full second on arrival.
          const energy = power * FLOW_STEP
          b.foam[i] += (1 - b.foam[i]) * (energy / (energy + 14))
          if ((!crossing || dh < 0) && power > peak && time >= this.sprayUntil) {
            peak = power
            plume = i
            deflection = wall
          }
        }
        if (dh < 0 ? time < this.returnUntil || time < this.maskedUntil : !advancing) continue
        // Compare breaking work as equivalent flow through a metre of
        // head. A steep, narrow return can outweigh a wide slow sheet.
        volume = (crossing ? this.sheet.flow : 0) + power / GRAVITY
      } else {
        const wall = bank(b, i, u, v)
        if (!wall) continue
        const power = breaker(b, i, wall, u, v)
        if (power > peak && time >= this.sprayUntil) {
          peak = power
          plume = i
          deflection = wall
        }
        if (!advancing || dh < 0.3 || h[i] < rest[i] + 0.32) continue
        if (h[i] - dh * FLOW_STEP >= rest[i] + 0.32) continue
        edge = i + wall
      }
      const finish = world.terrain.surface(
        b.x + (edge % cols) * b.step,
        b.z + Math.floor(edge / cols) * b.step,
      )
      // Moving m³/s, weighted for rough, aerated wash and soft-bed loss.
      const texture = finish === 'rubble' ? 1.2 : finish === 'sand' ? 0.75 : 1
      const speed = dh < 0 ? this.sheet.speed / (1 + this.sheet.speed) : 0
      const strip = dh < 0 ? this.sheet.area / (0.5 + this.sheet.area) : 0
      const flow = volume * texture * (1 + 0.6 * b.foam[i]) * (1 + speed + strip)
      if (flow <= strongest) continue
      strongest = flow
      pace = speed
      exposure = strip
      best = i
      surface = finish
    }
    if (plume >= 0) this.splash(plume, peak, deflection)
    if (time < this.breakUntil) this.races.waterline.follow(b)
    if (time < this.returnUntil) this.races.backrush.follow(b)
    if (best < 0) return

    const retreat = rise[best] < 0
    const p = retreat ? this.withdrawal : this.arrival
    p.tick = world.tick
    p.x = b.x + (best % cols) * b.step
    p.z = b.z + Math.floor(best / cols) * b.step
    p.y = b.bed[best] + h[best]
    p.vx = b.vx[best]
    p.vz = b.vz[best]
    p.rise = rise[best]
    const hard = surface === 'road' || surface === 'concrete'
    const weight = Math.sqrt(strongest / (strongest + (retreat ? 0.12 : 3)))
    const rate = (hard ? 1.34 : 1.21) - 0.23 * weight + 0.08 * b.foam[best]
    const gain = (hard ? 1 : surface === 'rubble' ? 0.91 : 0.8) * weight
    const load = (retreat ? this.races.backrush : this.races.waterline).start(b, best)
    let doppler = 1,
      flight = 0
    if (load) {
      const ear = world.effects.listener
      races.set(world.player.position, this.races)
      const x = ear.x - p.x,
        y = ear.y - p.y,
        z = ear.z - p.z
      const metres = Math.sqrt(x * x + y * y + z * z)
      const closing = (x * p.vx + y * p.rise + z * p.vz) / Math.max(12, metres)
      doppler = 343 / (343 - closing)
      // The shared lane stays occupied until the delayed tail actually ends.
      flight = metres / 343
    }
    // Leave distance gain, scheduling and warning ducks to the city mix.
    this.maskedUntil = time + 0.35
    if (retreat) {
      // Give a broad retreat a lower, longer rush; a fast narrow tongue
      // hisses higher. Neither raises the shared water or ambience faders.
      const pitch = (rate - 0.11 - 0.18 * exposure + 0.14 * pace) * doppler
      this.returns++
      this.returnUntil = time + flight + 5.3 / pitch
      world.effects.sound(
        'backrush',
        p,
        gain * (0.84 + 0.41 * exposure + 0.34 * pace) + 0.4 * load,
        pitch,
      )
    } else {
      // The long, even water master carries the low pressure register. No
      // extra splash attack and no fresh voice on each passing column.
      const pitch = (rate - 0.31 * load) * doppler
      this.breaks++
      this.breakUntil = time + flight + 6.1 / pitch
      world.effects.sound('waterline', p, gain + 1.55 * load, pitch)
    }
  }

  // Dispatches, not post-mix voice starts. Do not expose live contact storage.
  snapshot() {
    return {
      breaks: this.breaks,
      returns: this.returns,
      lastBreak: this.breaks ? { ...this.arrival } : null,
      lastReturn: this.returns ? { ...this.withdrawal } : null,
    }
  }
}
