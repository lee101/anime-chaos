import {
  DEG,
  TAU,
  add,
  angleDelta,
  clamp,
  copy,
  madd,
  normalize,
  rotate,
  set,
  sub,
  v3,
} from '../core/math'
import { BAY, GRAVITY, PLAYER_ID, RayHit, STEP, STOREY, waterLevel } from '../core/world'
import type { BodyView } from '../core/world'
import { Broadside } from './broadside'
import type { ResponseContext, Unit, UnitMode } from './squad'

// One attack every 900 ticks. The repeater gates individual tubes, not the
// clock: knocking it out during the ripple can still prevent the next launch.
const AIM = 120
const LAUNCH = 72
const DIVE = 180
const BROADSIDE = 360
const ESCAPE = 900 - AIM - LAUNCH - DIVE - BROADSIDE
const ELEVATION = 50 * DEG
const RADII = [60, 74, 92, 115, 142, 175, 210, 255, 305, 360]
const HULL = 44 // horizontal turning envelope, including engine pods

interface Obstacle {
  x: number
  z: number
  radius: number
  altitude: number
}

export class Bastion {
  suppressed = 0
  launched = 0
  readonly battery = new Broadside()
  private ship: Unit | null = null
  private readonly berth = v3()
  private readonly anchor = v3()
  private readonly approach = v3()
  private readonly goal = v3()
  private readonly port = v3()
  private readonly heading = v3()
  private readonly sight = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  private readonly hit = new RayHit()
  private readonly obstacles: Obstacle[] = []
  private count = 0
  private side = 1
  private inbound = 0

  constructor(private readonly ctx: ResponseContext) {}

  get unit(): Unit | null {
    return this.ship
  }

  private obstacle(x: number, z: number, radius: number, altitude: number): void {
    const o = (this.obstacles[this.count++] ??= { x, z, radius, altitude })
    o.x = x
    o.z = z
    o.radius = radius
    o.altitude = altitude
  }

  private readonly crane = (b: BodyView): void => {
    const p = b.position
    if (b.kind === 'prop' && p.y > 9 && p.y + b.radius > 18)
      this.obstacle(p.x, p.z, b.radius, p.y + b.radius + 12)
  }

  // Refresh on a new run, not every tick. A sheared tower is only as high as
  // its surviving decks. Usually a single query finds the intact roof.
  private survey(): void {
    const { world } = this.ctx
    const s = world.structures
    this.count = 0
    for (const b of s.buildings) {
      const roof = b.baseY + b.floors * STOREY
      if (roof < 8) continue
      let top = s.supportHeight(b.x, b.z, Infinity)
      if (top < roof) {
        const c = Math.cos(b.yaw),
          r = Math.sin(b.yaw)
        for (let i = 0; i < b.baysX * b.baysZ && top < roof; i++) {
          const x = ((i % b.baysX) + 0.5 - b.baysX / 2) * BAY
          const z = (Math.floor(i / b.baysX) + 0.5 - b.baysZ / 2) * BAY
          top = Math.max(top, s.supportHeight(b.x + x * c - z * r, b.z + x * r + z * c, Infinity))
        }
      }
      if (top >= 8) this.obstacle(b.x, b.z, Math.hypot(b.baysX, b.baysZ) * BAY * 0.5, top + 16)
    }
    world.nearby(set(this.goal, this.anchor.x, 28, this.anchor.z), 210, this.crane, 'targets')
  }

  // Sweep a whole turning disc, not just a line through the fuselage. Higher
  // decks on a transfer force a climb before moving across the obstruction.
  private clearance(x: number, z: number, toX: number, toZ: number, margin = HULL): number {
    const dx = toX - x,
      dz = toZ - z,
      inv = 1 / Math.max(1e-8, dx * dx + dz * dz)
    let ceiling = 0
    for (let i = 0; i < this.count; i++) {
      const o = this.obstacles[i]
      if (o.altitude <= ceiling) continue
      const rx = o.x - x,
        rz = o.z - z,
        t = clamp((rx * dx + rz * dz) * inv, 0, 1)
      if ((rx - dx * t) ** 2 + (rz - dz * t) ** 2 < (o.radius + margin) ** 2) ceiling = o.altitude
    }
    return ceiling
  }

  // Find a low, unobstructed stretch within striking distance of the actual
  // fight. Prefer the waterfront, but a cleared city block also works. Leave
  // room for the six-second lateral drift and the decelerating inbound turn.
  private plan(): void {
    const { world } = this.ctx
    const p = copy(world.player.position, this.anchor)
    this.survey()
    const previous = this.ship?.position
    const preferred = previous
      ? Math.atan2(previous.x - p.x, p.z - previous.z) + this.side * 0.55
      : world.aim.yaw
    const ray = this.sight
    copy(world.player.mouth, ray.origin)
    let best = Infinity
    for (const range of RADII) {
      if (range > best) break
      for (let i = 0; i < 32; i++) {
        const a = preferred + i * (TAU / 32)
        const nx = Math.sin(a),
          nz = -Math.cos(a)
        const x = p.x + nx * range,
          z = p.z + nz * range
        const highX = x + nx * 49,
          highZ = z + nz * 49
        const floor = this.clearance(x, z, highX, highZ, HULL + 8)
        // Plan over the harbour, not a temporarily inundated street.
        const wet = world.terrain.water(x, z) > -Infinity
        const y = Math.max(floor, wet ? 25 : 28, world.terrain.height(x, z) + 23)
        // Penalize out-of-bounds weak points, not out-of-bounds wingtips.
        const ex = x - 31 * nx,
          ez = z - 31 * nz
        let cost = range + Math.abs(angleDelta(preferred, a)) * 12 + (wet ? 0 : 16)
        cost += Math.max(0, Math.abs(ex) - 289, Math.abs(ez) - 289) * 3
        cost += Math.max(0, y - 32) * 15
        if (previous)
          cost += Math.max(0, Math.hypot(previous.x - highX, previous.z - highZ) - 75) * 0.8
        if (cost >= best) continue
        const aim = set(ray.direction, ex - ray.origin.x, y - ray.origin.y, ez - ray.origin.z)
        ray.range = Math.hypot(aim.x, aim.y, aim.z)
        normalize(aim, aim)
        if (world.raycast(ray, this.hit) && this.hit.id !== this.ship?.id) cost += 53
        if (cost >= best) continue
        best = cost
        set(this.berth, x, y, z)
        set(this.approach, nx, 0, nz)
        this.inbound = a + Math.PI
      }
    }
  }

  private arrive(): Unit {
    const { world } = this.ctx
    this.plan()
    const mark = madd(this.berth, this.approach, 74, this.goal)
    const p = this.anchor
    let best = Infinity
    // Scan seaward arcs independently of the attack lane: the quay can be
    // around the corner from the player, especially in the Crown tide race.
    for (let i = 0; i < 32; i++) {
      const a = this.inbound - Math.PI + (TAU * i) / 32
      const nx = Math.sin(a),
        nz = -Math.cos(a)
      for (let d = 270; d <= 390; d += 40) {
        const x = p.x + nx * d,
          z = p.z + nz * d
        if (world.terrain.water(x, z) === -Infinity) continue
        const y = Math.max(72, this.clearance(x, z, mark.x, mark.z))
        const cost = Math.abs(Math.hypot(x - mark.x, z - mark.z) - 142) + y * 1.6 + d * 0.3
        if (cost < best) {
          set(this.port, x, y, z)
          best = cost
        }
        break
      }
    }
    const u = this.ctx.deploy(
      'bastion',
      this.port,
      Math.atan2(mark.x - this.port.x, this.port.z - mark.z),
    )
    this.ship = u
    u.mode = 'pass'
    u.throttle = 1
    set(u.velocity, 38 * Math.sin(u.yaw), 0, -38 * Math.cos(u.yaw))
    world.effects.sound('carrier', u.position, 1.6, 0.94)
    return u
  }

  private enter(u: Unit, mode: UnitMode): void {
    const { world } = this.ctx
    u.mode = mode
    u.entered = world.tick
    if (mode === 'escape') {
      this.side = -this.side
      this.plan()
      world.effects.sound('carrier', u.position, 1.1, 1.06)
      world.effects.shake(u.position, 0.75)
    } else if (mode === 'aim') {
      const p = world.player.position
      if (Math.hypot(p.x - this.anchor.x, p.z - this.anchor.z) > 34) this.plan()
      world.effects.sound('carrier', u.position, 1.35, 0.86)
    } else if (mode === 'launch') {
      this.battery.mark(world, this.approach, this.side, LAUNCH + DIVE, BROADSIDE)
    } else if (mode === 'broadside') {
      world.effects.shake(u.position, 0.65)
    }
  }

  private fire(u: Unit, tube: number): void {
    const { world, mission, rockets } = this.ctx
    if (tube && !mission.relays.some((r) => r.key === 'repeater' && r.hp > 0)) {
      this.suppressed++
      return
    }
    u.gun = tube
    u.flash = 0.18
    const at = set(this.port, tube, 10, -13)
    rotate(u.orientation, at, at)
    add(u.position, at, at)
    const p = world.player.position
    const yaw = Math.atan2(p.x - at.x, at.z - p.z)
    const horizontal = Math.cos(ELEVATION)
    set(this.heading, horizontal * Math.sin(yaw), Math.sin(ELEVATION), -horizontal * Math.cos(yaw))
    rockets.launch(u, at, this.heading)
    this.launched++
    world.effects.flash(at, 0xffb461, 19, 15, 0.18)
  }

  private fly(u: Unit, age: number): void {
    const { position: p, velocity: v, mode } = u
    const low = mode === 'launch' || mode === 'dive' || mode === 'broadside'
    const n = this.approach
    const g = madd(this.berth, n, low ? 0 : mode === 'aim' ? 49 : 74, this.goal)
    if (low) {
      const drift = this.side * (mode === 'broadside' ? 14 * (age / BROADSIDE - 0.5) : -7)
      g.x += n.z * drift
      g.z -= n.x * drift
      if (mode === 'broadside') g.y += Math.sin(age * STEP * 1.6)
    } else g.y = mode === 'aim' ? 56 : 69

    const floor = this.clearance(p.x, p.z, g.x, g.z)
    const dx = g.x - p.x,
      dz = g.z - p.z,
      distance = Math.hypot(dx, dz)
    const speed = mode === 'pass' ? 42 : mode === 'escape' ? 34 : low ? 23 : 19
    const cruise = p.y < floor - 0.5 ? 0 : Math.min(speed, Math.sqrt(30 * distance), 3 * distance)
    const scale = cruise / Math.max(distance, 1e-6)
    const ax = dx * scale - v.x,
      az = dz * scale - v.z
    const thrust = Math.min(1, (18 * STEP) / Math.max(1e-6, Math.hypot(ax, az)))
    v.x += ax * thrust
    v.z += az * thrust
    // Downward acceleration is limited to free fall. Reserve upward thrust
    // to arrest the dive without clipping the surface or resetting impulses.
    const dy = Math.max(g.y, floor) - p.y
    const lift =
      Math.sign(dy) * Math.min(19, 3 * Math.abs(dy), Math.sqrt((dy > 0 ? 17 : 30) * Math.abs(dy)))
    v.y += clamp(lift - v.y, -GRAVITY * STEP, 18 * STEP)
    madd(p, v, STEP, p)

    const yaw =
      mode === 'pass' && distance > 12
        ? Math.atan2(dx, -dz)
        : this.inbound + (low ? (this.side * Math.PI) / 2 : 0)
    const turn = clamp(angleDelta(u.yaw, yaw) * 1.8, -0.78, 0.78)
    u.yaw += turn * STEP
    u.roll += (-turn * 0.22 - u.roll) * 3 * STEP
    u.pitch += (v.y * 0.007 - u.pitch) * 3 * STEP
    u.flap += clamp((low ? 1 : 0) - u.flap, -STEP * 0.6, STEP * 0.45)
    const power = clamp(0.43 + Math.hypot(v.x, v.z) / 70 + v.y / 60, 0.32, 1)
    u.throttle += (power - u.throttle) * 4 * STEP
    const drive = (5 + u.throttle * 11) * STEP
    u.rotor = (u.rotor + drive) % TAU
    const motors = u.scars?.motors
    if (motors) {
      for (let i = 0; i < motors.length; i++) {
        const m = motors[i]
        m.slip = (m.slip + drive * 0.94 * m.loss) % TAU
      }
    }
  }

  private wash(u: Unit): void {
    const { world } = this.ctx
    const at = this.port
    for (let x = -31; x <= 31; x += 62) {
      rotate(u.orientation, set(at, x, 0, 4), at)
      add(u.position, at, at)
      const water = waterLevel(world, at.x, at.z)
      const grade = Math.max(water, world.terrain.height(at.x, at.z))
      if (
        at.y <= grade ||
        at.y - grade > 36 ||
        world.structures.supportHeight(at.x, at.z, at.y) > grade
      )
        continue
      at.y = grade
      world.effects.burst(grade === water ? 'splash' : 'dust', at, 0.65)
    }
  }

  step(): void {
    const { world, mission } = this.ctx
    if (world.run.phase !== 'playing' || (!this.ship && !mission.requested)) return
    const u = this.ship ?? this.arrive()
    if (u.hp <= 0) return
    const age = world.tick - u.entered
    if (u.mode === 'pass' && age >= 240) this.enter(u, 'aim')
    else if (u.mode === 'aim' && age >= AIM) this.enter(u, 'launch')
    else if (u.mode === 'launch' && age >= LAUNCH) this.enter(u, 'dive')
    else if (u.mode === 'dive' && age >= DIVE) this.enter(u, 'broadside')
    else if (u.mode === 'broadside' && age >= BROADSIDE) this.enter(u, 'escape')
    else if (u.mode === 'escape' && age >= ESCAPE) this.enter(u, 'aim')

    const elapsed = world.tick - u.entered
    if (u.mode === 'launch') {
      if (!elapsed) this.fire(u, 0)
      else if (elapsed === 24) this.fire(u, -7)
      else if (elapsed === 48) this.fire(u, 7)
    }
    if (this.battery.mode !== 'idle') this.battery.step(world, u)
    if (u.mode === 'broadside' && elapsed % 24 === 0) this.wash(u)
    this.fly(u, elapsed)
  }
}
