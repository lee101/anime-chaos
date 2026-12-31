import { clamp, copy, dot, lerp, madd, scale, set, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Bone as B } from '../core/rig'
import { Action, GRAVITY, PLAYER_ID, STEP, waterLevel } from '../core/world'
import type { World } from '../core/world'
import { Caldera } from './caldera'
import { TUNING, type Animal } from './combat'
import type { Clinch } from './clinch'
import type { Flight } from './flight'
import { JetStance } from './jet-stance'
import { ThrowStance } from './throw-stance'

// An opening lasts less than a second. Subsequent blows still move the body,
// but cannot keep extending the loss of control through a whole combination.
export class Poise {
  until = 0
  wallTick = -Infinity
  readonly wallContact = { point: v3(), bearingId: 0 }
  readonly landing = v3()
  landingTick = -Infinity
  breakTick = -Infinity
  blockTick = -Infinity
  guard = 0
  private holding = false
  private ready = 0
  private heat = 0
  private dip = 0
  private coil = 0
  private response?: ThrowStance
  private pushedAt = -Infinity
  private readonly push = v3()
  private readonly direction = v3()
  private readonly press = {
    kind: 'kinetic' as const,
    source: PLAYER_ID,
    from: v3(),
    direction: v3(),
    radius: 0,
    impulse: 0,
    amount: 0,
    groundCoupling: 0.12,
  }

  constructor(
    private readonly world: World,
    private readonly animal: Animal,
  ) {}

  private get motion(): ThrowStance {
    return (this.response ??= new ThrowStance(this.world, this.animal))
  }

  get flight(): Flight {
    return (this.animal.pose.flight ??= this.motion)
  }

  engage(grip: Clinch, captive: boolean): void {
    this.motion.engage(grip, captive)
  }

  // Two alternating feet or a diagonal pair can carry a full load.
  // A slipping foot, an unweighted step and deep water reduce purchase.
  get bearing(): number {
    const { supports, grounded } = this.animal
    const w = this.world
    if (!grounded || w.player.launched) return 0
    let sum = 0
    for (const pad of supports) {
      const weight = pad.bearingWeight
      if (!weight) continue
      const { x, y, z } = pad.at
      const surface = w.terrain.surface(x, z)
      const wet = waterLevel(w, x, z) > y
      sum += weight * (wet || surface === 'sand' ? 0.52 : surface === 'rubble' ? 0.73 : 1)
    }
    return Math.min(1, (2 * sum) / supports.length)
  }

  // Average the sagittal moment of the jaw force about the loaded prints.
  // Divide by weight times hip height to compare across sizes and stances.
  oppose(axis: V3, force: number, plant: number): void {
    const { player: p, options } = this.world
    const { grounded, supports, pose } = this.animal
    if (!grounded || p.launched) return
    const s = Math.sin(p.yaw), c = Math.cos(p.yaw)
    const along = axis.x * s - axis.z * c
    const across = axis.x * c + axis.z * s
    let moment = 0, twist = 0, load = 0
    for (const pad of supports) {
      const weight = pad.bearingWeight
      if (!weight) continue
      const reach = (p.mouth.x - pad.at.x) * s - (p.mouth.z - pad.at.z) * c
      const side = (p.mouth.x - pad.at.x) * c + (p.mouth.z - pad.at.z) * s
      moment += weight * ((p.mouth.y - pad.at.y) * along - reach * axis.y)
      twist += weight * (side * along - reach * across)
      load += weight
    }
    if (!load) return
    const resistance = load * TUNING[options.titan].mass * GRAVITY * pose.rest[B.Pelvis].y
    const jet = (pose.jet ??= new JetStance(options.titan === 'caldera'))
    // Offset of the line of thrust from the centre of pressure, in
    // shoulder half-spans. Both the force and axis reverse on the far side.
    const offset = twist * Math.sign(force) / (load * pose.rest[B.RightUpperArm].x)
    jet.load(clamp((force * moment) / resistance, 0, 1), plant, clamp(offset, -1, 1))
  }

  // Ground reaction on the trailing foot. Deposit the opposite load at
  // that bearing. The rest of the impulse stays in the thrower's recoil.
  pushOff(j: V3, share: number, source: 'grip' | 'jet'): void {
    const { player, damage, effects } = this.world
    const { supports } = this.animal
    const patch = this.press
    let load = 0
    const horizontal = Math.hypot(j.x, j.z)
    const speed = Math.max(1, horizontal)
    for (const pad of supports) {
      const p = pad.at
      const leverage = (player.position.x - p.x) * j.x + (player.position.z - p.z) * j.z
      const weight = pad.bearingWeight * clamp(1 + leverage / (24 * speed), 0.25, 2)
      if (weight <= load) continue
      load = weight
      copy(p, patch.from)
    }
    if (!load || !share) return
    // Only a throw unwinds the engaged grip. The jet's reaction torque
    // acts at the jaw; its press here still belongs to the bearing foot.
    if (source === 'grip') this.motion.depart(j, share, patch.from)
    player.velocity.x += j.x * share
    player.velocity.z += j.z * share
    const kick = speed * share
    if (source === 'jet') this.animal.pose.jet?.kick(horizontal * share)
    set(patch.direction, -0.6 * j.x / speed, -0.8, -0.6 * j.z / speed)
    patch.radius = this.world.options.titan === 'caldera' ? 5.2 : 4
    patch.impulse = 13 * kick
    patch.amount = 0.61 * patch.impulse
    damage.enqueue(patch)
    const { x, y, z } = patch.from
    const wet = waterLevel(this.world, x, z) > y
    effects.burst(wet ? 'splash' : 'dust', patch.from, Math.min(2, kick / 8), patch.direction)
    effects.sound('scrape', patch.from, Math.min(1, kick * 0.11), 0.66)
  }

  get staggered(): boolean {
    return this.world.tick < this.until
  }

  get label(): string {
    const { tick, run } = this.world
    if (run.phase !== 'playing') return ''
    if (this.staggered) return tick - this.wallTick < 36 ? 'Wall slam' : 'Staggered'
    if (!this.holding) return ''
    if (tick - this.blockTick < 21) return 'Blocked'
    return this.guard >= 0.8 ? 'Braced' : 'Bracing'
  }

  step(idle: boolean, coil = 0): void {
    const { player, input, tick, run } = this.world
    const { pose, supports, grounded } = this.animal
    if (run.phase !== 'playing') {
      this.holding = false
      this.until = this.guard = this.coil = pose.kneeYield = 0
      pose.jet = undefined
      set(this.push, 0, 0, 0)
      return
    }
    if (this.response) {
      if (this.response.advance()) pose.flight = this.response
      else if (!pose.flight) this.response = undefined
    }
    this.heat = Math.max(0, this.heat - 18 * STEP)
    this.holding =
      idle &&
      !this.staggered &&
      !!(input.held & Action.Sprint) &&
      !input.moveForward &&
      !input.moveRight
    let target = 0
    if (this.holding && grounded) {
      let weight = 0
      for (const pad of supports) weight += pad.bearingWeight
      const v = player.velocity
      target = (weight / supports.length) * (1 - smoothstep(1.5, 7, Math.hypot(v.x, v.z)))
    }
    this.guard += clamp(target - this.guard, -7 * STEP, 4 * STEP)
    const age = (tick - this.breakTick) * STEP
    const recovery = smoothstep(0, 0.24, age) * (1 - smoothstep(0.27, 0.94, age))
    // The planted thrower uncoils over the release, not in a single frame.
    this.coil = Math.max(coil, this.coil - 4.6 * STEP)
    const buckle = Math.max(recovery * this.dip, pose.flight?.compression ?? 0)
    if (pose.jet && !pose.jet.advance(player.yaw)) pose.jet = undefined
    const squat = Math.max(this.guard * 2.9, pose.jet?.drop ?? 0) + buckle + this.coil * 3.7
    // Apply before each species' leg IK. Never move the ground pivot down
    // through the street, or pull a planted foot along with the pelvis.
    pose.kneeYield = grounded && !player.launched ? Math.min(6, squat) : 0
  }

  private stumble(strength: number): void {
    const { tick } = this.world
    if (tick < this.ready || strength < 1) return
    const deep = clamp(strength - 1, 0, 1)
    this.breakTick = tick
    this.until = tick + Math.round(lerp(27, 53, deep))
    this.ready = this.until + 84
    this.dip = lerp(3.1, 5.7, deep)
    this.holding = false
    this.heat = 0
  }

  // Sustained breath can exhaust a stance even though it carries little
  // momentum. Do not convert heat into a fictitious horizontal shove.
  scorch(dose: number): void {
    if (this.world.tick < this.ready) return
    this.heat += dose
    if (this.heat >= 225) this.stumble(1.36)
  }

  // The pair solver already exchanged J. Only an actual bearing may take
  // part of it back out of the body. Return the fraction caught by the guard.
  hit(
    at: V3,
    bone: B,
    impulse: V3,
    k: number,
    from: V3,
    kind: 'strike' | 'wave' | 'roar' = 'strike',
  ): number {
    const w = this.world
    const { player: p, tick } = w
    const { grounded, supports, pose } = this.animal
    const v = p.velocity
    const d = scale(impulse, k, this.direction)
    const down = Math.max(0, -d.y)
    const speed = Math.hypot(d.x, d.z)
    if (speed < 0.01 && down < 0.01) return 0
    if (speed > 0) set(d, d.x / speed, 0, d.z / speed)
    else set(d, 0, 0, 0)
    const broad = w.options.titan === 'caldera'
    const height = Math.max(10, pose.pivots[B.Pelvis].y - p.position.y)
    let bearing: Readonly<V3> | undefined
    let edge = -Infinity,
      weight = 0
    if (grounded) {
      for (const pad of supports) {
        const load = pad.bearingWeight
        if (!load) continue
        weight += load
        const a = pad.at
        const lever = ((a.x - p.position.x) * d.x + (a.z - p.position.z) * d.z) * load
        if (lever <= edge) continue
        edge = lever
        bearing = a
      }
    }
    const stance = weight / supports.length
    const leg = bone >= B.LeftThigh && bone < B.Tail0
    const tail = bone >= B.Tail0
    let caught = 0
    if (bearing && this.holding && this.guard > 0 && kind === 'strike' && !leg && !tail) {
      const dx = from.x - p.position.x,
        dz = from.z - p.position.z
      const facing = (dx * Math.sin(p.yaw) - dz * Math.cos(p.yaw)) / Math.max(1, Math.hypot(dx, dz))
      const front = smoothstep(0.27, 0.84, facing)
      const floor = w.terrain.surface(bearing.x, bearing.z)
      const wet = waterLevel(w, bearing.x, bearing.z) > bearing.y
      const grip = wet || floor === 'sand' ? 0.52 : floor === 'rubble' ? 0.73 : 1
      // Friction is bounded by the loaded pads and the time they have to
      // arrest the impact. A square block still gives way under a huge hit.
      const capacity = GRAVITY * grip * (broad ? 0.95 : 0.74)
      const load = Math.hypot(speed, down)
      caught = front * Math.min(stance, this.guard) * Math.min(0.72, capacity / Math.max(1, load))
      if (caught) {
        madd(v, d, -speed * caught, v)
        const arrested = caught * load
        if (arrested > 0.8 && tick - this.blockTick > 12) {
          this.blockTick = tick
          const press = this.press
          copy(bearing, press.from)
          set(press.direction, 0.6 * d.x, -0.8, 0.6 * d.z)
          press.impulse = 11 * arrested * (TUNING[w.options.titan].mass / TUNING.vesper.mass)
          press.amount = 0.54 * press.impulse
          press.radius = broad ? 5.4 : 3.8
          w.damage.enqueue(press)
          w.effects.burst(wet ? 'splash' : 'dust', bearing, Math.min(1.6, 0.25 * arrested), d)
          w.effects.sound('chitin', at, 0.9, 0.68)
        }
      }
    }

    // Keep only the new speed actually carrying the receiver away. A charge
    // arrested head-on is not credit for a future wall hit in the old direction.
    const carried = Math.min(speed * (1 - caught), Math.max(0, dot(d, v)))
    if (carried > 0) {
      madd(this.push, d, carried, this.push)
      this.pushedAt = tick
    }
    this.trim()

    // Compare the shifted capture point (dv * sqrt(h/g)) with the supporting
    // edge plus a recovery step. A low sweep shears a planted leg; a hammer
    // instead folds the knees, even when it travels almost straight down.
    const reach = Math.max(0, edge + (broad ? 4 : 2))
    const room = 5.1 + 3.6 * stance + Math.min(11, reach) * 0.62
    const leverage = leg ? 1.12 : clamp((at.y - p.position.y) / height, 0.5, 1.42)
    const drive = Math.hypot(speed * leverage, down * 0.92) * (tail ? 0.4 : 1) * (1 - caught)
    const excess = (drive * Math.sqrt(height / GRAVITY)) / room
    const channel = p.power === 'charging' || p.power === 'channeling'
    this.stumble(kind === 'roar' && (channel || this.holding) ? Math.max(1.25, excess) : excess)
    return caught
  }

  // Remove work already spent braking or turning. Separation correction,
  // walking into a second building and scraping along a wall cannot rearm it.
  trim(): void {
    const u = this.push
    const sq = dot(u, u)
    if (!sq) return
    const v = this.world.player.velocity
    const keep = clamp(dot(u, v) / sq, 0, 1)
    if (this.world.tick - this.pushedAt > 90 || sq * keep * keep < 1) set(u, 0, 0, 0)
    else if (keep < 1) scale(u, keep, u)
  }

  // A thrown body has one vertical work budget. Spend it where the
  // descending limb actually finds support, even on a surviving roof.
  land(speed: number): number {
    const { supports } = this.animal
    const w = this.world
    const { position, velocity } = w.player
    const tangent = Math.hypot(velocity.x, velocity.z)
    const broad = this.animal instanceof Caldera ? this.animal.supports : undefined
    // Caldera weighs the previous solve, so all four grip readings are
    // zero on arrival. Only a newly seated, reachable print has age zero.
    let at: Readonly<V3> = position
    let best = 0
    for (let i = 0; i < supports.length; i++) {
      const pad = supports[i]
      const weight = broad ? +(broad[i].age === 0) : pad.bearingWeight
      if (!weight) continue
      const dx = pad.at.x - position.x,
        dz = pad.at.z - position.z
      const lead = (dx * velocity.x + dz * velocity.z) / Math.max(1, tangent)
      const load = weight * clamp(1 + lead / (broad ? 24 : 10), 0.1, 2)
      if (load > best || (load === best && pad.at.y > at.y)) {
        best = load
        at = pad.at
      }
    }
    const water = waterLevel(w, at.x, at.z)
    const wet = water > at.y
    const work = 0.5 * TUNING[w.options.titan].mass * speed ** 2 * (wet ? 0.64 : 1)
    const shock = Math.min(2.8, Math.sqrt(work / 310000))
    // The gait has zeroed vertical velocity by now. Preserve the incoming
    // vector for the catch, without writing it back into the motor.
    const incoming = set(this.direction, velocity.x, -speed, velocity.z)
    this.flight.land(at, shock, incoming)
    if (speed < 3) return 0
    // Keep the actual first loaded print, not the motor pivot fallback
    // or a foot goal which will move again during recovery.
    if (best) {
      copy(at, this.landing)
      this.landingTick = w.tick
    }
    // Footfall owns normal pressure and damage. Eject only the material
    // scraped forward at the leading print, not a second radial pulse.
    if (best && tangent > speed) {
      const scour = Math.min(1.8, shock * Math.sqrt((tangent - speed) / 10))
      if (wet) {
        w.effects.burst('splash', set(this.press.from, at.x, water, at.z), scour, incoming)
      } else {
        const surface =
          at.y > w.terrain.height(at.x, at.z) + 0.6 ? 'deck' : w.terrain.surface(at.x, at.z)
        w.effects.burst('dust', at, scour, incoming)
        if (surface !== 'sand' && surface !== 'earth')
          w.effects.burst('chips', at, 0.6 * scour, incoming)
      }
    }
    w.effects.sound('landing', at, 0.71 + 0.28 * shock, 0.62)
    w.effects.shake(at, 1.65 * shock)
    this.stumble(0.52 + 0.41 * shock)
    return Math.min(78, work / 19300)
  }

  wall(at: V3, nx: number, nz: number, closing: number): number {
    const w = this.world
    const speed = Math.min(closing, this.push.x * nx + this.push.z * nz)
    if (speed < 4 || w.run.phase !== 'playing') return 0
    set(this.push, 0, 0, 0)
    this.wallTick = w.tick
    // Save the checked patch before damage can shed it. A moving slab
    // cannot give credit to a different, stationary deck underneath.
    copy(at, this.wallContact.point)
    if (w.structures.bearingHeight(at.x, at.z, at.y, this.wallContact) !== at.y)
      this.wallContact.bearingId = 0
    const work = 0.5 * TUNING[w.options.titan].mass * speed * speed
    const strength = Math.min(2.4, Math.sqrt(work / 440000))
    this.stumble(0.86 + 0.58 * strength)
    this.flight.wall(nx, nz, strength)
    const outward = set(this.direction, -nx, 0.22, -nz)
    w.effects.burst('chips', at, strength, outward)
    w.effects.burst('dust', at, 1.32 * strength, outward)
    w.effects.sound('wall', at, 0.8 + strength * 0.27, 0.72)
    return Math.min(62, work / 26000)
  }
}
