import {
  TAU,
  add,
  angleDelta,
  clamp,
  copy,
  distance,
  forward,
  madd,
  normalize,
  rotate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { BAY, GRAVITY, RayHit, STEP, STOREY } from '../core/world'
import type { World } from '../core/world'
import { airLoad, Clearance } from './crosswind'
import type { ResponseContext, Unit } from './squad'

const SPEED = 110
const GATE = 410
const CRUISE = 120
const SKIM = 45
const HEIGHTS = [SKIM, 66, 91, 119]
const PEEL = 0.32
const RELEASE = 270
const RAIL = v3(2, -0.8, 0)
const INTERVAL = Math.round(18 / STEP)

// Account for the inner wing and the width of the mantle at skim height.
// Leave room for a resting shoulder, not a raised claw.
function clearance(world: World): number {
  return world.options.titan === 'caldera' ? 30 : 21
}

// Project the occupied blocks onto a proposed run. Check both wings through the
// pull-out as well as the *different* line from the release point to the titan.
// This is route selection only; moving cover is traced again before firing.
export class Airspace {
  readonly gate = v3()
  private readonly towers
  private readonly lastCourse: (number | undefined)[] = []

  constructor(private readonly world: World) {
    this.towers = world.structures.buildings
      .filter((b) => b.baseY + b.floors * STOREY > 31)
      .map((b) => ({
        spec: b,
        c: Math.cos(b.yaw),
        s: Math.sin(b.yaw),
        halfX: (b.baysX * BAY) / 2,
        halfZ: (b.baysZ * BAY) / 2,
        roof: b.baseY + b.floors * STOREY,
        surveyed: -Infinity,
      }))
    // Gate and circuit share one safe cruising level, even for the first
    // aircraft joining over the tallest district rather than offshore.
    this.gate.y = CRUISE
    for (const tower of this.towers) this.gate.y = Math.max(this.gate.y, tower.roof + 18)
  }

  clear(
    x: number,
    z: number,
    yaw: number,
    offset: number,
    slope: number,
    approach: number,
    sight: boolean,
    height = SKIM,
  ): boolean {
    const s = Math.sin(yaw),
      c = Math.cos(yaw)
    for (const t of this.towers) {
      const b = t.spec,
        dx = b.x - x,
        dz = b.z - z
      const along = dz * c - dx * s
      if (along < -205 || along > approach + 36) continue
      const across = dx * c + dz * s
      if (Math.abs(across) > 110) continue
      const cos = Math.abs(c * t.c + s * t.s),
        sin = Math.abs(s * t.c - c * t.s)
      const breadth = t.halfX * cos + t.halfZ * sin
      const depth = t.halfZ * cos + t.halfX * sin
      // During the climbing turn the outside wing sweeps a wider arc than
      // the fuselage. Bound the whole chord through this particular block.
      const near = Math.max(0, Math.abs(along) - depth)
      const bend = along < 0 ? (PEEL * Math.sign(offset)) / (2 * SPEED) : 0
      const inner = bend * near ** 2
      const outer = bend * (Math.abs(along) + depth) ** 2
      const underWing =
        Math.abs(across - offset - (inner + outer) * 0.5) <
        breadth + 8 + Math.abs(outer - inner) * 0.5
      const underShot =
        sight &&
        along + depth > 0 &&
        along - depth < RELEASE &&
        Math.abs(across - ((offset + 2) * along) / RELEASE) < breadth + 5
      if (!underWing && !underShot) continue
      // Only resurvey relevant roofs. A toppled spire opens up a new avenue.
      if (this.world.tick - t.surveyed >= 60) {
        const buildings = this.world.structures
        const roof = b.baseY + b.floors * STOREY
        t.roof = buildings.supportHeight(b.x, b.z, Infinity)
        // A hole in the centre is not clearance for a wing. Check remaining
        // bays on damaged roofs only; stop as soon as an intact deck is found.
        if (t.roof < roof - 0.5) {
          for (let i = 0; i < b.baysX * b.baysZ && t.roof < roof - 0.5; i++) {
            const x = ((i % b.baysX) + 0.5) * BAY - t.halfX
            const z = (Math.floor(i / b.baysX) + 0.5) * BAY - t.halfZ
            t.roof = Math.max(
              t.roof,
              buildings.supportHeight(b.x + x * t.c - z * t.s, b.z + x * t.s + z * t.c, Infinity),
            )
          }
        }
        t.surveyed = this.world.tick
      }
      const rise =
        along > 0
          ? slope * Math.max(0, (slope > 0 ? near : along + depth) - 20)
          : near * Math.min(0.49, near * 0.0035)
      if (underWing && t.roof + 7 > height + rise) return false
      if (underShot) {
        const shoulder = this.world.player.position.y + 45
        const rack = height + (RELEASE - 14) * slope - 2
        if (t.roof + 3 > shoulder + ((rack - shoulder) * near) / RELEASE) return false
      }
    }
    return true
  }

  // Ingress starts facing the player, slightly across the shoulder line so
  // the approaching aircraft is not hidden behind the crest. Search both banks.
  vector(hand: number): number {
    const { player, aim } = this.world
    const x = player.position.x + player.velocity.x * 3
    const z = player.position.z + player.velocity.z * 3
    const side = hand > 0 ? 1 : 0
    const previous = this.lastCourse[side]
    const width = clearance(this.world)
    const axis = aim.yaw + Math.PI
    let yaw = axis + hand * 0.7,
      offset = hand * width,
      best = Infinity
    // Approach from one side of the sight, cross to the opposite shoulder.
    // Search both sides of the forward sector before accepting a high pass.
    // Don't send the next pilot around the back of the player for variety.
    for (let i = 0; i < 29; i++) {
      const delta = (Math.ceil(i / 2) * (i % 2 ? hand : -hand) * TAU) / 72
      const candidate = axis + delta
      const flank = Math.sign(delta) || hand
      const repeat = previous !== undefined && Math.abs(angleDelta(previous, candidate)) < 0.28
      // Enter near the edge of the forward sector and cross the sight.
      // A shallow approach or a same-side exit puts the climbing fighter
      // on the chase boom rather than clear of the opposite shoulder.
      const angle = Math.abs(delta)
      const cost =
        Math.abs(angle - 0.7) +
        (repeat ? 0.43 : 0) +
        (flank === hand ? 0 : 0.18) +
        Math.max(0, 0.43 - angle, angle - 0.78) * 3
      if (cost >= best) continue
      for (let j = 0; j < 2; j++) {
        const lane = (j ? -flank : flank) * width
        for (const height of HEIGHTS) {
          const score = cost + j * 0.48 + (height - SKIM) * 0.037
          if (score >= best) break
          const slope = (this.gate.y - height) / (GATE - 14)
          if (!this.clear(x, z, candidate, lane, slope, GATE, true, height)) continue
          yaw = candidate
          offset = lane
          best = score
          break
        }
      }
    }
    this.lastCourse[side] = yaw
    const s = Math.sin(yaw),
      c = Math.cos(yaw)
    this.gate.x = x + c * offset - s * GATE
    this.gate.z = z + s * offset + c * GATE
    return yaw
  }
}

function sweep(delta: number): number {
  return delta - TAU * Math.floor(delta / TAU)
}

// Join the climb-out to the next inbound heading by a pair of tangent
// turns. Fit the radii to the remaining time in this aircraft's 18 s slot,
// not the distance to a waypoint (which would orbit a missed fix forever).
class Circuit {
  private start = 0
  private firstRate = 0
  private lastRate = 0
  private first = 0
  private straight = 0
  private length = 0
  private travelled = 0

  plot(u: Unit, gate: V3, yaw: number, seconds: number, redirect = false): boolean {
    const dx = gate.x - u.position.x,
      dz = gate.z - u.position.z
    const c = Math.cos(u.yaw),
      s = Math.sin(u.yaw),
      endC = Math.cos(yaw),
      endS = Math.sin(yaw)
    // An inside tangent (opposite turns) often avoids an entire extra circle
    // when the fight has crossed the harbour since the last pass.
    let best = redirect ? seconds * 17 : Infinity
    let found = false
    for (let i = 0; i < 4; i++) {
      const entry = i & 1 ? -1 : 1
      const exit = i & 2 ? -entry : entry
      const rx = exit * endC - entry * c,
        rz = exit * endS - entry * s
      for (let r = 125; r <= 225; r += 10) {
        const x = dx + r * rx,
          z = dz + r * rz
        const separation = r * (exit - entry)
        const span = x * x + z * z - separation * separation
        if (span < 0) continue
        const straight = Math.sqrt(span)
        const tangent = Math.atan2(x, -z) - Math.atan2(separation, straight)
        const first = r * sweep((tangent - u.yaw) * entry)
        const length = first + straight + r * sweep((yaw - tangent) * exit)
        const cost = Math.abs(length - SPEED * seconds)
        if (cost >= best) continue
        best = cost
        found = true
        this.first = first
        this.straight = straight
        this.length = length
        this.firstRate = entry / r
        this.lastRate = exit / r
      }
    }
    if (found) {
      this.start = u.yaw
      this.travelled = 0
    }
    return found
  }

  speed(seconds: number): number {
    return clamp((this.length - this.travelled) / seconds, 72, 139)
  }

  heading(horizontalSpeed: number): number {
    const along = Math.min(this.length, this.travelled + (horizontalSpeed * STEP) / 2)
    this.travelled += horizontalSpeed * STEP
    return (
      this.start +
      this.firstRate * Math.min(this.first, along) +
      this.lastRate * Math.max(0, along - this.first - this.straight)
    )
  }
}

export class AttackRun {
  readonly unit: Unit
  private readonly circuit = new Circuit()
  private readonly clearance = new Clearance()
  private turnRate = 0
  private pitchRate = 0
  private rollRate = 0
  private readonly motor = v3()
  private readonly aim = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private readonly offset: number
  private readonly plotted = v3()
  private plottedAxis = 0
  private redirected = false
  private yieldUntil = 0
  private sightAt = 0
  private bank = 0
  private nextGate: number
  private recheck = 0
  private course: number
  private glide = 0
  private speed = SPEED
  private hand: number
  private warned = false
  private passed = false
  private flyby = false

  constructor(
    private readonly ctx: ResponseContext,
    private readonly air: Airspace,
    at: V3,
    heading: number,
  ) {
    const u = (this.unit = ctx.deploy('jet', at, heading))
    u.mode = 'dive'
    u.throttle = 1
    this.ray.ignore = u.id
    this.course = heading
    this.offset = clearance(ctx.world)
    this.nextGate = ctx.world.tick + INTERVAL
    this.hand = this.lane(at, heading)
    scale(forward(heading, 0, this.motor), SPEED, this.motor)
    copy(this.motor, u.velocity)
  }

  private lane(at: V3, heading: number): number {
    const { position, velocity } = this.ctx.world.player
    const dx = at.x - position.x - velocity.x * 3
    const dz = at.z - position.z - velocity.z * 3
    return dx * Math.cos(heading) + dz * Math.sin(heading) > 0 ? 1 : -1
  }

  private enter(mode: Unit['mode']): void {
    this.unit.mode = mode
    this.unit.entered = this.ctx.world.tick
  }

  // Moving slabs, cranes and aircraft may intrude after the lane survey.
  private blocked(course: number, reach: number): boolean {
    const ray = this.ray
    forward(course, -this.glide, ray.direction)
    ray.range = reach
    const p = this.unit.position,
      c = Math.cos(course),
      s = Math.sin(course)
    for (let i = 0; i < 3; i++) {
      const tip = i === 0 ? 0 : i === 1 ? 5.5 : -5.5
      set(ray.origin, p.x + tip * c, p.y - (tip ? 3 : 0), p.z + tip * s)
      if (
        this.ctx.world.raycast(ray, this.hit) &&
        this.hit.kind !== 'debris' &&
        this.hit.kind !== 'missile' &&
        this.hit.kind !== 'player'
      )
        return true
    }
    return false
  }

  // A clear instantaneous ray is insufficient for a rotor crossing the shot,
  // or a carrier rising through a low pass. Compare the two moving sweeps.
  private traffic(from: V3, axis: V3, speed: number, seconds: number, radius: number): boolean {
    for (const other of this.ctx.units) {
      if (other === this.unit || other.kind === 'tank' || other.kind === 'police') continue
      // In a meeting between two holding fighters only the trailing call
      // sign climbs. A committed pass always has priority over the circuit.
      if (
        this.unit.mode === 'orbit' &&
        other.kind === 'jet' &&
        other.mode === 'orbit' &&
        other.id > this.unit.id
      )
        continue
      const p = other.position,
        v = other.velocity
      const x = p.x - from.x,
        z = p.z - from.z
      const vx = v.x - speed * axis.x,
        vz = v.z - speed * axis.z
      const t = clamp(-(x * vx + z * vz) / Math.max(1, vx * vx + vz * vz), 0, seconds)
      const margin = radius + other.radius
      if ((x + t * vx) ** 2 + (z + t * vz) ** 2 > margin * margin) continue
      const dy = p.y - from.y + (v.y - speed * axis.y) * t
      if (Math.abs(dy) < radius + (other.kind === 'bastion' ? 18 : 6)) return true
    }
    return false
  }

  // Lead the crossing, not the missile. Freeze the final fraction of a second
  // so a last-moment sidestep or a correctly timed claw can catch a wing.
  private lineUp(range: number, along: number): boolean {
    const u = this.unit,
      at = u.position,
      { player } = this.ctx.world
    const v = player.velocity
    const closing = SPEED - Math.sin(this.course) * v.x + Math.cos(this.course) * v.z
    const seconds = clamp(range / Math.max(70, closing), 0, 4.5)
    const target = madd(player.position, v, seconds, this.aim)
    const dx = target.x - at.x,
      dz = target.z - at.z
    const ahead = Math.sqrt(Math.max(0, dx * dx + dz * dz - this.offset * this.offset))
    const bearing = Math.atan2(dx, -dz)
    // Try the other shoulder, then a rising pass over the intruding roof.
    // Don't give up an entire slot just because a low escape has closed.
    for (const height of HEIGHTS) {
      const slope = (at.y - height) / Math.max(30, ahead - 14)
      if (slope < -0.35) break
      for (let i = 0; i < (ahead > 170 ? 2 : 1); i++) {
        const hand = i ? -this.hand : this.hand
        const lane = hand * this.offset
        const yaw = bearing + Math.atan2(lane, ahead)
        if (Math.abs(angleDelta(u.yaw, yaw)) > (ahead > 310 ? 1.05 : 0.74)) continue
        if (!this.air.clear(target.x, target.z, yaw, lane, slope, ahead, false, height)) continue
        this.glide = -Math.atan(slope)
        if (this.blocked(yaw, Math.min(145, along - 18))) continue
        if (this.traffic(at, this.ray.direction, this.speed, Math.min(2, ahead / SPEED), 8))
          continue

        // One bank onto the rail, a short separation turn, then line up the
        // claw pass. Check the rejoin tangent as well as the outward leg.
        this.course = yaw
        const hook =
          u.mode === 'launch'
            ? 0.46 * smoothstep(115, 207, ahead)
            : 0.38 * smoothstep(283, 406, ahead)
        if (hook > 0) {
          const reach = 20 * STEP * this.speed
          const outside = yaw + hand * hook
          const rejoin =
            yaw - hand * Math.atan2(reach * Math.sin(hook), ahead - reach * Math.cos(hook))
          if (
            this.air.clear(target.x, target.z, rejoin, lane, slope, ahead, false, height) &&
            !this.blocked(outside, reach) &&
            !this.traffic(at, this.ray.direction, this.speed, reach / this.speed, 8)
          )
            this.course = outside
        }
        this.hand = hand
        const rate = angleDelta(u.yaw, this.course) / (10 * STEP)
        // Begin rolling onto the separation bank before the rail opens.
        // The actual break still needs both the short sweep and the return
        // tangent clear above.
        this.bank =
          u.mode === 'dive' && range >= RELEASE && range - RELEASE < closing * 0.3
            ? -hand * 0.94
            : -Math.atan((this.speed * rate) / GRAVITY)
        return true
      }
    }
    return false
  }

  private release(): void {
    const { world, rockets } = this.ctx,
      u = this.unit
    const ray = this.ray,
      target = world.player.position
    rotate(u.orientation, RAIL, ray.origin)
    add(u.position, ray.origin, ray.origin)
    const c = Math.cos(world.player.yaw),
      s = Math.sin(world.player.yaw)
    const lateral = (ray.origin.x - target.x) * c + (ray.origin.z - target.z) * s
    const side =
      Math.abs(lateral) > 46
        ? Math.sign(lateral)
        : Math.cos(world.player.yaw - u.yaw) < 0
          ? -this.hand
          : this.hand
    const titan = world.options.titan
    // Search outward armour first, then the upper arm and finally the trunk.
    // These are sight lines, not hit points: only release against an actual
    // posed surface with a clear path from the moving hardpoint.
    this.sightAt = world.tick + 3
    for (let i = 0; i < 3; ++i) {
      const mantle = i === 0
      let x = 0,
        y = 40,
        z = 0
      if (i < 2) {
        if (titan === 'caldera') {
          x = side * (mantle ? 17 : 20)
          y = mantle ? 47 : 38
          z = -9
        } else if (titan === 'nacre') {
          x = side * (mantle ? 10 : 11)
          y = mantle ? 56 : 46
          z = mantle ? 9 : -2
        } else {
          x = side * (mantle ? 10.8 : 10.5)
          y = (mantle ? 53 : 45) - side * 1.3
          z = mantle ? 7.4 : 1
        }
      }
      set(this.aim, target.x + c * x - s * z, target.y + y, target.z + s * x + c * z)
      ray.range = distance(ray.origin, this.aim) + 4
      normalize(sub(this.aim, ray.origin, ray.direction), ray.direction)
      if (!world.raycast(ray, this.hit) || this.hit.kind !== 'player') continue
      if (this.traffic(ray.origin, ray.direction, 120, this.hit.distance / 120, 2)) continue
      this.enter('launch')
      u.flash = 0.14
      rockets.launch(u, ray.origin, ray.direction)
      this.recheck = world.tick + 1
      return
    }
  }

  // The shoulder camera can be nearly a second ahead of, or behind, the
  // claw crossing. Lead the pass recording by both its rise and the time
  // from the current airframe to the ear. Never move the sound to the CPA.
  private passSound(): void {
    const { effects, player } = this.ctx.world
    const { position, velocity } = this.unit
    const dx = effects.listener.x - position.x,
      dy = effects.listener.y - position.y,
      dz = effects.listener.z - position.z
    const vx = velocity.x - player.velocity.x,
      vy = velocity.y - player.velocity.y,
      vz = velocity.z - player.velocity.z
    const closing = dx * vx + dy * vy + dz * vz
    if (closing <= 0) return
    const eta = closing / (vx * vx + vy * vy + vz * vz)
    const slantSq = dx * dx + dy * dy + dz * dz
    if (slantSq - closing * eta > 145 * 145) return
    const rate = clamp(this.speed / SPEED, 0.92, 1.12)
    if (eta > 0.6 / rate + Math.sqrt(slantSq) / 343) return
    effects.sound('jet', position, 1.25, rate)
    this.flyby = true
  }

  private ingress(): void {
    const { world } = this.ctx,
      u = this.unit,
      at = u.position
    const target = world.player.position
    const dx = target.x - at.x,
      dz = target.z - at.z
    const range = Math.hypot(dx, dz)
    const along = dx * Math.sin(u.yaw) - dz * Math.cos(u.yaw)
    const warning = !this.warned && range < 398
    if (warning) {
      this.warned = true
      // A runner can close much of the gap to a returning fighter while it
      // turns. Never allow the first warning and the release on the same tick.
      this.sightAt = world.tick + Math.ceil(0.6 / STEP)
    }
    if (world.tick >= this.recheck && along > 70) {
      this.recheck = world.tick + 10
      if (!this.lineUp(range, along)) {
        this.enter('escape')
        return
      }
    }
    // Only sound an established inbound lane. A short rejoin already
    // inside the rail hasn't room for a second and a half of spool-up.
    if (warning && along > RELEASE) world.effects.sound('dive', at, 2.1)
    if (u.mode === 'dive' && range <= RELEASE) {
      if (range < 249 || (world.options.scene === 'play' && this.ctx.mission.tier < 2))
        this.enter('pass')
      else if (along >= range * 0.88 && world.tick >= this.sightAt) {
        // Leave the carrier's telegraphed ripple a clear counter window.
        // Still commit to the crossing rather than circling for a late shot.
        for (const other of this.ctx.units) {
          if (other.kind === 'bastion' && (other.mode === 'aim' || other.mode === 'launch')) {
            this.enter('pass')
            break
          }
        }
        if (u.mode === 'dive') this.release()
      }
    }
    if (!this.flyby && along > 0 && range < RELEASE) this.passSound()
    // A late swing still has the full committed pass to connect. Carry the
    // sighting through the crossing; don't dodge before the player can hit.
    if (along <= 70 && along > 0) this.clearance.scan(world, u)
    if (!this.passed && along < 55) {
      this.passed = true
      world.effects.shake(at, 0.23)
    }
    if (along < 29) this.glide = 0
    if (along <= 0) this.enter('escape')
  }

  private route(redirect: boolean): void {
    const { world } = this.ctx
    const approach = this.air.vector(-this.hand)
    const seconds = (this.nextGate - world.tick) * STEP
    if (this.circuit.plot(this.unit, this.air.gate, approach, seconds, redirect)) {
      this.hand = this.lane(this.air.gate, approach)
      this.plottedAxis = world.aim.yaw
      copy(world.player.position, this.plotted)
    }
    this.redirected = redirect
  }

  step(): void {
    const { world } = this.ctx,
      u = this.unit,
      at = u.position
    if (u.mode === 'orbit' && world.tick >= this.nextGate) {
      this.nextGate += INTERVAL
      if (world.options.scene === 'play' && this.ctx.mission.tier < 3) {
        // Only the advance dive is authorized until the full fighter wave.
        this.route(false)
      } else {
        this.enter('dive')
        this.warned = this.passed = this.flyby = false
        this.course = u.yaw
        this.recheck = 0
      }
    }
    if (u.mode === 'dive' || u.mode === 'launch' || u.mode === 'pass') this.ingress()
    // A high crossing can already be at cruise altitude. Finish the break
    // beyond the player before the circuit can turn back across the pass.
    if (
      u.mode === 'escape' &&
      at.y > this.air.gate.y - 11 &&
      (!this.passed || (world.tick - u.entered) * STEP >= 1.45)
    ) {
      this.route(false)
      this.enter('orbit')
    }
    // The next objective may be on the opposite shore. Redirect once while
    // there's still room for a tangent; never chase the reticle on final.
    if (
      u.mode === 'orbit' &&
      !this.redirected &&
      (this.nextGate - world.tick) * STEP <= 9 &&
      (this.nextGate - world.tick) * STEP >= 5 &&
      (distance(this.plotted, world.player.position) > 40 ||
        Math.abs(angleDelta(this.plottedAxis, world.aim.yaw)) > 0.49)
    )
      this.route(true)

    const orbit = u.mode === 'orbit',
      climb = u.mode === 'escape'
    const avoid = this.clearance
    if (climb) avoid.scan(world, u)
    const cruise = orbit ? this.circuit.speed((this.nextGate - world.tick) * STEP) : SPEED
    // Exchange speed for height on the pull-up; regain it as the nose drops.
    const climbLoss = climb ? 2 * GRAVITY * Math.max(0, Math.sin(u.pitch)) : 0
    this.speed += clamp(cruise - this.speed - climbLoss, -18 * STEP, 18 * STEP)
    const peel = this.hand * PEEL
    const heading = orbit ? this.circuit.heading(this.speed * Math.cos(u.pitch)) : this.course
    if (orbit && (world.tick + u.id) % 8 === 0) {
      const axis = forward(heading, -u.pitch, this.aim)
      if (this.traffic(at, axis, this.speed, 1.35, 10)) this.yieldUntil = world.tick + 90
    }
    const level = this.air.gate.y + (orbit && world.tick < this.yieldUntil ? 34 : 0)
    let bank: number
    if (climb || orbit) {
      // Load the wings before bending the track. In a steep pull most of the
      // lift goes into the climb. As the nose levels, roll further to hold
      // the turn. Neither the attitude nor its rate jumps at circuit entry.
      const urgency = climb ? avoid.rise : 0
      const pitch = clamp((level - at.y) / 64, -0.46, 0.66) + urgency * 0.19
      const pull = clamp((pitch - u.pitch) * 5, -0.6, 0.84 + urgency * 0.22)
      this.pitchRate += clamp(pull - this.pitchRate, -4.6 * STEP, 5.4 * STEP)
      const lateral = climb
        ? peel + 0.46 * avoid.turn
        : clamp(angleDelta(u.yaw, heading) * 12, -1.12, 1.12)
      const load = GRAVITY + this.speed * Math.max(0, this.pitchRate)
      bank = -Math.atan2(lateral * this.speed, load)
      const bend = climb
        ? -Math.sin(u.roll) * Math.hypot(load / this.speed, lateral)
        : lateral
      this.turnRate += clamp(bend - this.turnRate, -2.9 * STEP, 2.9 * STEP)
      u.yaw += this.turnRate * STEP
      u.pitch += this.pitchRate * STEP
    } else {
      const turn = clamp(angleDelta(u.yaw, heading), -1.12 * STEP, 1.12 * STEP)
      const pull = clamp(this.glide - u.pitch, -0.84 * STEP, 0.94 * STEP)
      this.turnRate = turn / STEP
      this.pitchRate = pull / STEP
      u.yaw += turn
      u.pitch += pull
      bank =
        u.mode === 'pass'
          ? -Math.atan((this.speed * this.turnRate) / GRAVITY)
          : this.passed && u.mode === 'launch'
            ? -Math.atan((this.speed * peel) / (GRAVITY * 2))
            : this.bank
    }

    // Preserve impulse in excess of the previous engine command. Air drag
    // damps it over time, never cancelling a swat before the impact sweep.
    const v = u.velocity
    sub(v, this.motor, v)
    scale(forward(u.yaw, -u.pitch, this.motor), this.speed, this.motor)
    madd(this.motor, v, 1 - 2 * STEP, v)
    const gust = airLoad(world, u)
    const error = clamp(bank + gust, -1.27, 1.27) - u.roll
    if (climb || orbit) {
      const roll = clamp(8 * error, -2.6, 2.6)
      this.rollRate += clamp(roll - this.rollRate, -15 * STEP, 15 * STEP)
      u.roll += this.rollRate * STEP
    } else {
      const roll = clamp(error, -2.6 * STEP, 2.6 * STEP)
      this.rollRate = roll / STEP
      u.roll += roll
    }
    const power = orbit ? clamp(this.speed / 153, 0.55, 1) : 1
    u.throttle += clamp(power - u.throttle, -STEP, 1.7 * STEP)
    madd(at, v, STEP, at)
  }
}
