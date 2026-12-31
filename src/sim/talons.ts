import {
  add, axisAngle, clamp, cross, distance, distanceSq, dot, length, madd, normalize, quat, rotate,
  scale, set, smoothstep, sub, v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { STEP } from '../core/world'
import type { World } from '../core/world'
import type { Clinch } from './clinch'
import type { Animal } from './combat'
import type { Counter } from './counter'
import type { Chunk } from './debris'
import type { Hurl } from './hurl'
import type { Melee } from './melee'
import type { Pose } from './pose'

// Pad landmarks, not the enclosing spheres used by the arm's sweep. Each
// row is a tip in wrist space, a hinge axis and its positive travel limit.
// X is outboard; the axial vector changes parity in the opposite hand.
const scythe = [
  [0.06, -9.1, -3, -0.76, 0, -0.65, 0.084],
  [-2.19, -15.83, -3.05, -0.88, 0, -0.47, 0.36],
  [-1.78, -5.4, -3.53, 0.15, 0, 1, 0.24],
  [-1.8, -8.56, -3.86, 0.42, 0, 1, 0.48],
]
const fork = [
  [0.61, -10.6, -4.03, -0.49, 0, -0.87, 0.07],
  [-1.74, -20.2, -4.85, -0.55, 0, -0.84, 0.29],
  [-1.95, -7.43, -3.72, 0.08, 0, 1, 0.39],
  [-1.95, -10.22, -0.96, 1, 0, 0.21, 0.52],
]
const paw = [
  [-5.83, -6.48, -3.21, -0.29, -0.46, 0.79, 0.41],
  [1.08, -7.06, -10.18, -1, -0.07, 0, 0.39],
  [4.87, -7.14, -7.7, -0.85, 0.36, -0.34, 0.43],
  [6.88, -7.15, -3.86, -0.44, 0.54, -0.72, 0.49],
]

class Digit {
  readonly axis: V3
  readonly lever: V3
  readonly limit: number
  angle = 0
  speed = 0
  spread = 0

  constructor(pose: Pose, wrist: number, readonly bone: number, i: number) {
    const broad = pose.rig.id === 'caldera'
    const fit = broad ? paw : pose.rig.id === 'nacre' ? fork : scythe
    const [x, y, z, a, b, c, limit] = fit[i]
    const side = wrist === B.LeftClaw ? -1 : 1
    const r = pose.rest[wrist]
    this.axis = normalize(v3(a, b * side, c * side))
    const sweep = broad && side > 0 ? 0.14 : 0
    const tip = v3(r.x + side * (x + sweep * z), r.y + y, r.z + z - sweep * x)
    this.lever = sub(tip, pose.rest[bone], tip)
    this.limit = limit
  }
}

// A loaded scythe can fold past its striking stroke. The opposing
// metacarpal abducts first so the terminal pad can turn under the keel.
const OPEN_THUMB = -1.12

// Neither short jaw can span the gap to a load hanging straight beneath
// the terminal hook. Bank about the captured tooth instead. Vesper's
// heel bears on the roof; Nacre opposes the hook with a separate tine.
class Saddle {
  private id = -1
  fits = false
  private reachSq = 0
  private readonly bind = v3()
  private readonly pad = v3()
  private readonly palm = v3()
  private readonly socket = v3()
  private readonly flank = v3()
  private readonly previous = v3()
  private readonly pin = v3()
  private readonly target = v3()
  private readonly bank = v3()
  private readonly chord = v3()
  private readonly lever = v3()
  private readonly axis = v3()
  private readonly temp = v3()
  private readonly turn = quat()
  private round = false
  private crossed = false
  private fold = 0
  private tuck = 0
  private wrap = 0
  private pressure = 0
  private wide = 0
  private depth = 0

  constructor(readonly forked: boolean) {}

  private span(pose: Pose, claw: B): void {
    const elbow = pose.rest[claw - 1]
    this.reachSq = (0.99 * (distance(pose.rest[claw - 2], elbow) + distance(elbow, pose.rest[claw]))) ** 2
  }

  // Before flexion the hook is the previous material point in the wrist
  // frame. Only the unsplit distal blade can roll about that same point.
  seat(pose: Pose, grip: Hurl, body: Chunk, blade: Digit): boolean {
    const { claw } = grip
    const { pin, bind, temp, bank, socket, turn } = this
    pose.point(claw, grip.hook, pin)
    if (this.forked) return this.seatFork(pose, claw, body, blade)
    if (this.id === body.id) {
      if (!this.fits) return false
      this.fold = 1 - (1 - this.tuck) * (1 - grip.extension) * (1 - 0.46 * grip.compression)
      // Make room for the short jaw during the roll. Wait for the palm
      // to come around the roof before bringing the tip underneath it.
      sub(pose.point(blade.bone - 1, this.palm, temp), pin, temp)
      const height = bank.x * dot(temp, body.axes[0]) + bank.y * dot(temp, body.axes[1])
      this.wrap = 1 - smoothstep(0, 3, height)
      this.pressure = 0
      if (this.wrap > 0.85) {
        // The rolling hull bears near the tip; a flat underside contacts
        // the wider pad behind it. Consume the remaining separation along
        // the metacarpal arc, independently of the elbow and primary.
        sub(pose.point(blade.bone + 2, this.pad, temp), pin, temp)
        const x = socket.x + dot(temp, body.axes[0])
        const y = socket.y + dot(temp, body.axes[1])
        if (bank.x * x + bank.y * y < 0) {
          const gap = this.round ? Math.sqrt(x * x + y * y) - this.depth :
            Math.max(Math.abs(x) - body.half.x, Math.abs(y) - body.half.y)
          this.pressure = clamp(0.22 * gap, -0.12, 0.12)
        }
      }
      return true
    }
    this.pressure = this.wrap = 0
    this.id = body.id
    this.fits = false
    pose.unpoint(blade.bone, pin, bind)
    const r = pose.rest[claw]
    if (bind.y > r.y - 12) return false
    const left = claw === B.LeftClaw
    // The bearing heel is on the fully weighted part of the long digit.
    set(this.palm, r.x + (left ? 0.34 : -0.14), r.y - 6.2, r.z - 4.24)
    const [x, y, z] = body.axes
    sub(pin, body.position, temp)
    const px = dot(temp, x), py = dot(temp, y), pz = dot(temp, z)
    const h = body.half
    const round = this.round = body.lading === 'tank'
    if (round) set(this.pad, r.x + (left ? 1.93 : -1.73), r.y - 7.62, r.z - 3.76)
    else set(this.pad, r.x + (left ? 2.08 : -1.88), r.y - 6.75, r.z - 3.8)
    const radius = round ? Math.max(0.01, Math.sqrt(px * px + py * py)) : 0
    const wide = Math.abs(px) / h.x > Math.abs(py) / h.y
    const nx = round ? px / radius : wide ? Math.sign(px) : 0
    const ny = round ? py / radius : wide ? 0 : Math.sign(py)
    this.depth = wide ? h.x : h.y
    this.wide = wide ? h.y : h.x
    // Use the shell, not the next hand step above it. Freeze this basis
    // in load space so the same two faces drive the grip as it tumbles.
    const lift = this.depth - nx * px - ny * py
    set(socket, px + nx * lift, py + ny * lift, pz)
    sub(pose.pivots[claw - 2], pin, temp)
    const flank = ny * dot(temp, x) > nx * dot(temp, y) ? 1 : -1
    const along = left ? -flank : flank
    set(this.flank, ny * flank, -nx * flank, 0)
    set(bank, nx, ny, along)
    // Shorten the chord by folding the distal blade before trying to
    // wrap. An open palm can overhang a coupler even when a flexed one
    // has room to oppose the hook. Keep the original material tooth.
    const distal = pose.rest[blade.bone]
    const room = h.z - along * pz
    if (room <= 0) return false
    for (let i = 0; i <= 8; i++) {
      const f = i / 8
      rotate(axisAngle(blade.axis, this.bladeAngle(f), turn), sub(bind, distal, temp), temp)
      add(distal, temp, temp)
      if (distanceSq(temp, this.palm) <= room * room + this.depth ** 2) {
        this.tuck = this.fold = f
        this.fits = true
        break
      }
    }
    this.span(pose, claw)
    return this.fits
  }

  private seatFork(pose: Pose, claw: B, body: Chunk, blade: Digit): boolean {
    const { pin, bind, bank, socket, temp } = this
    const [x, y, z] = body.axes
    const shoulder = pose.pivots[claw - 2]
    if (this.id !== body.id) {
      this.id = body.id
      pose.unpoint(blade.bone, pin, bind)
      const r = pose.rest[claw], left = claw === B.LeftClaw
      // Bearing ridge on the rear tine, a little behind the pointed end.
      set(this.pad, r.x + (left ? 2.08 : -1.91), r.y - 10.03, r.z - (left ? 1.21 : 0.99))
      const h = body.half
      sub(pin, body.position, temp)
      set(socket, clamp(dot(temp, x), -h.x, h.x), clamp(dot(temp, y), -h.y, h.y), dot(temp, z))
      sub(shoulder, pin, temp)
      const flank = dot(temp, x) < 0 ? -1 : 1
      const roof = socket.y < 0 ? -1 : 1
      set(bank, flank, roof, (left ? -flank : flank) * roof)
      // A folded jaw needs six metres of shell beyond the hooked tooth.
      // If it would overhang the coupler, roll around the opposite flank.
      this.crossed = h.z - bank.z * socket.z < 6
      if (this.crossed) {
        bank.x = -bank.x
        bank.z = -bank.z
      }
      this.fits = bind.y < r.y - 16 && Math.abs(socket.y) > 0.6 * h.y && h.z - bank.z * socket.z >= 6
      this.round = body.lading === 'tank'
      this.span(pose, claw)
    }
    if (!this.fits) return false
    // Wait for enough slack in the 20 m blade to fold without pulling
    // the pin. Estimate the wrist at the first bearing angle in shell
    // space; take up more blade if that puts the elbow near full reach.
    this.wrap = smoothstep(7, 18, Math.sqrt(this.reachSq) + 20 - distance(shoulder, pin))
    madd(pin, x, 6.6 * bank.x, temp)
    madd(temp, y, -3.3 * bank.y, temp)
    madd(temp, z, 13.8 * bank.z, temp)
    this.fold = smoothstep(0.86, 1.32, distanceSq(shoulder, temp) / this.reachSq)
    return true
  }

  private bladeAngle(fold: number): number {
    return this.round ? 0.5 + 0.67 * fold : 0.22 + 0.72 * fold
  }

  // Shorten the long blade as the elbow extends. Transfer support from
  // the far edge of the palm to the heel, keeping the thumb below it.
  flex(i: number): number {
    const f = this.fold, wrap = this.wrap
    if (this.forked) {
      if (!i) return (-0.21 + (this.round ? 0.06 : 0.12) * f) * wrap
      if (i === 1) return (1.18 + 0.27 * f) * wrap
      return (i === 2 ? 0.2 : -0.5) * wrap
    }
    if (!i) return 0.084 + wrap * (this.round ? 0.416 : 0.326 + 0.05 * f)
    if (i === 1) return 0.36 + wrap * (this.bladeAngle(f) - 0.36)
    if (i === 2) return -0.31 + (2 - wrap) * wrap * (this.round ? -0.54 + 0.34 * f : -0.72 + 0.33 * f) + this.pressure
    return -0.2 + wrap * wrap * (this.round ? 0.72 - 0.1 * f : 1.01 - 0.66 * f)
  }

  get spread(): number {
    if (this.forked) return 0
    return 0.36 + this.wrap * (this.round ? -0.33 + 0.41 * this.fold : -0.39 + 0.17 * this.fold)
  }

  roll(pose: Pose, claw: B, body: Chunk, blade: number, curl: number): void {
    const { chord, lever, bank, flank, socket, axis, temp, target, fold, round } = this
    const [x, y, z] = body.axes
    const wrist = pose.pivots[claw]
    const point = pose.point(blade, this.bind, temp)
    sub(wrist, point, lever)
    let dx: number, dy: number
    if (this.forked) {
      // Swing outboard until the wrist rounds the flank, then tuck
      // the independent tine against the lower wall or cylindrical belly.
      sub(pose.point(blade + 2, this.pad, chord), point, chord)
      const flare = smoothstep(2, 10, bank.y * dot(lever, y))
      // In a crossed grip the convex edge bears a little farther out on
      // the tank, rather than driving the point through the belly.
      const across = !round ? 0.84 : this.crossed ? 0.6 : 0.46
      const under = !round ? 0.95 : this.crossed ? 0.7 : 0.84
      dx = bank.x * (across * body.half.x + 5 * flare) - socket.x
      dy = -bank.y * under * body.half.y - socket.y
    } else {
      sub(pose.point(blade - 1, this.palm, chord), point, chord)
      const across = this.wide * ((round ? 1.72 : 1.3) * (1 - this.wrap) +
        (round ? -0.36 + 0.86 * fold : -0.84 + 1.43 * fold))
      const high = this.depth * (round ? 0.84 + 0.13 * fold : 0.88 + 0.15 * fold)
      dx = bank.x * high + flank.x * across - socket.x
      dy = bank.y * high + flank.y * across - socket.y
    }
    const dz = Math.sqrt(Math.max(0, dot(chord, chord) - dx * dx - dy * dy))
    normalize(chord, chord)
    scale(z, dz * bank.z, target)
    madd(target, x, dx, target)
    madd(target, y, dy, target)
    cross(chord, normalize(target, target), axis)
    if (this.forked) {
      // Align the jaw plane as well as the chord. Otherwise the inner
      // blade can rotate through the shell on its way to the far lip.
      scale(x, bank.x, temp)
      madd(temp, y, bank.y * (round ? 0.58 : 0.4), temp)
      normalize(cross(target, temp, temp), temp)
      normalize(cross(chord, lever, flank), flank)
      madd(axis, cross(flank, temp, temp), 0.72, axis)
      // Don't roll across the loaded shoulder at full extension. Let the
      // elbow take up the reach first, then use the freed angular travel.
      const rate = this.crossed ? (5.4 + 1.8 * (1 - fold)) * this.wrap : 5.4
      this.pivot(pose, claw, Math.min(rate * STEP * curl, 0.56 * length(axis)), true)
      return
    }
    // Roll the palm around that bearing to bring the short digit under
    // the load, rather than resting the two pads on the same upper face.
    const rise = 0.42 * (1 - this.wrap) + (round ? 0.39 - 0.1 * fold : 0.38 - 0.08 * fold)
    scale(x, flank.x + rise * bank.x, temp)
    madd(temp, y, flank.y + rise * bank.y, temp)
    const moment = dot(cross(lever, temp, temp), chord)
    const twist = moment / Math.max(1, length(cross(chord, lever, temp)))
    madd(axis, chord, twist * 0.5, axis)
    this.pivot(pose, claw, Math.min(3.65 * STEP * curl, 0.8 * length(axis)), this.wrap > 0)
  }

  // During a catch the impact can be halfway up the blade, not on its
  // tip. Seat the short jaw against the nearest lip about that same pin.
  press(pose: Pose, catchArm: Counter, body: Chunk, thumb: number, curl: number): void {
    const { chord, lever, axis, temp, pin, pad, bank, previous } = this
    const { claw, socket, patch } = catchArm
    const shoulder = pose.pivots[claw - 2], elbow = pose.pivots[claw - 1]
    if (this.id !== body.id) {
      this.id = body.id
      this.span(pose, claw)
      const r = pose.rest[claw]
      set(pad, r.x + (claw === B.LeftClaw ? 2.1 : -1.9), r.y - 7.94, r.z - 3.86)
      set(bank, claw === B.LeftClaw ? 0.27 : -0.27, -0.39, 0.84)
      sub(shoulder, elbow, previous)
    }
    patch.point(pose.rig, pose.skin.matrices, pin, temp)
    sub(pose.point(thumb, pad, chord), pin, chord)
    sub(pose.pivots[claw], pin, lever)
    const [x, y, z] = body.axes, h = body.half
    const a = socket.x + dot(chord, x)
    const b = socket.y + dot(chord, y)
    const c = socket.z + dot(chord, z)
    scale(x, clamp(a, -h.x, h.x) - a, temp)
    madd(temp, y, clamp(b, -h.y, h.y) - b, temp)
    madd(temp, z, clamp(c, -h.z, h.z) - c, temp)
    cross(chord, temp, axis)
    // Roll the raised rim of the blade clear without moving the two
    // pads apart. Follow the spin at the lip, not just the centre.
    rotate(pose.attitude(claw), bank, temp)
    const twist = dot(cross(temp, y, temp), chord) * (socket.y < 0 ? 1 : -1)
    madd(axis, chord, twist * 0.46, axis)
    scale(axis, 0.86 / Math.max(1, dot(chord, chord)), axis)
    madd(axis, body.spin, STEP, axis)
    // Give back wrist travel when the folding elbow is about to spend
    // the arm slew budget. Otherwise clipping it would open the socket.
    sub(shoulder, elbow, temp)
    const travel = length(sub(temp, previous, temp))
    let angle = Math.min(6.1 * STEP * curl, length(axis))
    if (travel > 0.85) {
      scale(normalize(axis, axis), angle, axis)
      cross(lever, temp, temp)
      madd(axis, temp, 5 * (1 - 0.85 / travel) / Math.max(1, dot(lever, lever)), axis)
      angle = Math.min(7.2 * STEP, length(axis))
    }
    this.pivot(pose, claw, angle)
    sub(shoulder, elbow, previous)
  }

  // The wrist and hook can be well inside reach while the free end of
  // a wagon is crossing the elbow. Swivel the two links together about
  // their chord, away from the nearest point on the shell.
  clearElbow(pose: Pose, claw: B, body: Chunk, curl: number): void {
    const { temp, chord, axis, lever, turn } = this
    const shoulder = pose.pivots[claw - 2], elbow = pose.pivots[claw - 1]
    sub(elbow, body.position, temp)
    const gap = length(sub(temp, body.nearest(temp, chord), temp))
    if (gap >= 12.5) return
    normalize(sub(pose.pivots[claw], shoulder, axis), axis)
    cross(axis, sub(elbow, shoulder, lever), lever)
    const slope = dot(lever, temp)
    const angle = clamp(slope, -1, 1) * (1 - smoothstep(6.5, 12.5, gap)) * curl * 5.4 * STEP
    pose.turn(claw - 2, claw - 1, axisAngle(axis, angle, turn))
  }

  private pivot(pose: Pose, claw: B, angle: number, folding = false): void {
    const { turn, lever, axis, temp, pin } = this
    if (angle < 0.0001) return
    axisAngle(axis, angle, turn)
    rotate(turn, lever, lever)
    // Stay inside the elbow's working shell. The two-link solve still
    // owns both lengths and the arm slew and wall passes still run.
    const goal = add(pin, lever, temp)
    const shoulder = pose.pivots[claw - 2]
    const excess = distanceSq(shoulder, goal) - this.reachSq
    if (excess > 0) {
      if (!folding) return
      // If the flexing blade would run out of elbow travel, trim the
      // bank about the tooth. Rejecting the entire roll here moves the
      // pin by the full flexion stroke in a single step.
      cross(lever, sub(shoulder, pin, this.chord), axis)
      const trim = 0.52 * excess / Math.max(1, length(axis))
      if (trim > 3.65 * STEP) return
      pose.turn(claw, claw, turn)
      axisAngle(axis, trim, turn)
      add(pin, rotate(turn, lever, lever), goal)
    }
    pose.turn(claw, claw, turn)
    pose.reachArm(claw - 2, goal)
  }
}

// Scalar compliant motors, one per digit. Project the nearest point of
// the oriented load onto the instantaneous fingertip arc. No attraction
// acts on the chunk: the material socket supplies its only net impulse.
export class Talons {
  private readonly digits: Digit[] = []
  private readonly velocity = v3()
  private readonly tip = v3()
  private readonly edge = v3()
  private readonly n = v3()
  private readonly broad: boolean
  private saddle?: Saddle

  constructor(private readonly pose: Pose) {
    this.broad = pose.rig.id === 'caldera'
    if (pose.rig.id === 'vesper') this.saddle = new Saddle(false)
    for (let i = B.Paddle + 1; i < pose.rig.boneCount; i++) {
      this.digits.push(new Digit(pose, i < B.Paddle + 5 ? B.LeftClaw : B.RightClaw, i, (i - B.Paddle - 1) % 4))
    }
  }

  private close(d: Digit, body: Chunk, goal: number, curl: number): number {
    const { velocity, tip, edge } = this
    sub(tip, body.position, edge)
    let gap = -Infinity, slope = 0, square = 0, gradient = 0
    const round = body.lading === 'tank'
    if (round) {
      const [x, y] = body.axes
      const a = dot(x, edge), b = dot(y, edge)
      const radius = Math.sqrt(a * a + b * b)
      gap = radius - body.half.x
      slope = (a * dot(x, velocity) + b * dot(y, velocity)) / Math.max(0.01, radius)
      if (gap > 0) {
        square = gap * gap
        gradient = gap * slope
      }
    }
    for (let j = round ? 2 : 0; j < 3; j++) {
      const n = body.axes[j]
      const p = dot(n, edge), u = (p < 0 ? -1 : 1) * dot(n, velocity)
      const dist = Math.abs(p) - (j === 0 ? body.half.x : j === 1 ? body.half.y : body.half.z)
      if (dist > gap) {
        gap = dist
        slope = u
      }
      if (dist > 0) {
        square += dist * dist
        gradient += u * dist
      }
    }
    if (gap > 0) {
      if (square > 25) return goal
      gap = Math.sqrt(square)
      slope = gradient / gap
    }
    // A blocked pad relaxes independently, including at the end of the
    // closing stroke. Keep the actuators bounded near a dead centre.
    const aim = d.angle + (0.032 - gap) * slope / (0.36 + slope * slope)
    const influence = (1 - smoothstep(0.1, 3.8, gap)) * (gap < 0.1 ? 1 : curl)
    return goal + influence * (aim - goal)
  }

  drive(w: World, animal: Animal, arsenal: Melee, grip: Hurl | Clinch | undefined, guard: number, casting?: Hurl): void {
    if (!this.digits.length) return
    const { pose, tip, velocity, n, broad } = this
    const stroke = arsenal.active, move = stroke?.move, phase = arsenal.contactOffset
    const receiver = arsenal.counter?.engaged ? arsenal.counter : undefined
    for (let side = 0; side < 2; side++) {
      const wrist = side ? B.RightClaw : B.LeftClaw
      const hold = grip?.claw === wrist ? grip : undefined
      const peel = casting?.claw === wrist && casting.compression && this.saddle?.fits && !this.saddle.forked &&
        casting.flying?.parting ? 1 - smoothstep(4, 12, w.tick - casting.throwTick) : 0
      const incoming = receiver?.claw === wrist ? receiver : undefined
      const body = hold && 'body' in hold ? hold.body : incoming?.load
      const grasp = hold ? ('returning' in hold && hold.returning ? 1 : hold.curl) : incoming?.closure ?? 0
      const start = 4 * side
      const hurl = hold && 'winding' in hold ? hold : undefined
      let saddle: Saddle | undefined
      if (!broad && body?.lading && hurl && !hurl.returning && grasp) {
        const seat = this.saddle ??= new Saddle(true)
        if (seat.seat(pose, hurl, body, this.digits[start + 1])) saddle = seat
      }
      // Only an exposed lip permits rolling over the blade. A catch on
      // the broad face would turn the long tine through the plate.
      const arrest = incoming ?? (hurl?.returning ? arsenal.counter : undefined)
      const caught = this.saddle && !this.saddle.forked && body && arrest &&
        body.half.z - Math.abs(arrest.socket.z) < body.half.y - Math.abs(arrest.socket.y) ? arrest : undefined
      const attacking = move === (side ? 'right' : 'left') || move === 'smash'
      const support = broad ? animal.supports[side].bearingWeight : 0
      const aim = incoming || (attacking && arsenal.reaching)
      const cut = attacking ? smoothstep(-9, 3, phase) * (1 - smoothstep(5, 20, phase)) : 0
      const opening = aim ? -0.51 : attacking ? -0.26 + 1.03 * cut : guard * 0.64 + 0.22 * w.player.charge
      for (let i = 0; i < 4; i++) {
        const d = this.digits[start + i]
        if (!saddle && (body || broad)) {
          const q = pose.attitude(d.bone)
          rotate(q, d.lever, tip)
          cross(rotate(q, d.axis, n), tip, velocity)
          add(tip, pose.pivots[d.bone], tip)
        }
        // Open the opposers first; the long primary edge presents its
        // regular striking surface until contact. The short tines close
        // before the terminal hook. Support flattens a weight-bearing paw.
        const primary = !broad && i < 2
        // The hammer IK seats the extended blade. Curling its tip
        // on the downstroke shortens the pin before it reaches ground.
        const hammer = move === 'smash' && primary
        const flex = hammer ? opening * smoothstep(4, 13, phase) : aim && (broad || primary) ? 0 : opening
        const preload = broad ? support * 0.16 : 0
        const gather = smoothstep(i === 1 ? 0.21 : 0, i === 1 ? 1 : 0.78, grasp)
        let goal = d.limit * ((flex - preload) * (1 - gather) + (primary ? 0.55 : 0.89) * gather)
        if (saddle) goal += (saddle.flex(i) - goal) * grasp
        else if (caught && !primary) goal += ((i === 2 ? 0.14 : 0.44) - goal) * grasp
        else if (body) goal = this.close(d, body, goal, gather)
        else if (primary && i === 1 && hold && !('winding' in hold)) goal = hold.flex(goal, d.angle, d.axis)
        else if (broad && tip.y < w.player.position.y + 2.5) {
          const gap = tip.y - w.terrain.height(tip.x, tip.z)
          if (gap + velocity.y * (goal - d.angle) < 0.045)
            goal = d.angle + (0.045 - gap) * velocity.y / (0.2 + velocity.y * velocity.y)
        }
        // Open the underside first. Straightening the whole hand in
        // unison would send the opposer up through the departing shell.
        if (peel && !primary) goal += ((i === 2 ? OPEN_THUMB : -0.2) - goal) * peel
        const fast = saddle && hurl?.winding || (peel && !primary)
        const rate = fast ? 36 : (broad ? 15 : 18) + (i === 1 ? 0 : 3)
        // The short jaw can oppose across the palm, not just bend in
        // the blade plane. Wind back out of that spread after release.
        const spread = i === 2 ? (saddle ? saddle.spread : caught ? -0.62 : 0) * grasp : 0
        const open = saddle?.forked ? Math.min(goal, -0.65 * d.limit) :
          (saddle || peel) && i === 2 ? OPEN_THUMB : -0.65 * d.limit
        const limit = saddle ? Math.max(goal, d.limit) : d.limit
        const turn = clamp(goal, open, limit) - d.angle
        d.speed += (rate * rate * turn - 1.56 * rate * d.speed) * STEP
        d.angle = clamp(d.angle + d.speed * STEP, Math.min(open, d.angle), Math.max(limit, d.angle))
        if (spread || d.spread) {
          d.spread += clamp(spread - d.spread, -4 * STEP, 4 * STEP)
          scale(d.axis, d.angle, n)
          n.x += d.spread
          pose.flex(d.bone, n, length(n))
        } else pose.flex(d.bone, d.axis, d.angle)
      }
      if (saddle && body) {
        saddle.roll(pose, wrist, body, this.digits[start + 1].bone, grasp)
        saddle.clearElbow(pose, wrist, body, grasp)
      } else if (caught && body) this.saddle?.press(pose, caught, body, this.digits[start + 3].bone, grasp)
    }
  }
}
