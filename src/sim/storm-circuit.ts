import { ARC_TINT, strokeFlux, type CircuitState } from '../core/arc'
import { clamp, copy, distance, dot, hash32, lerp3, madd, rng, scale, set, sub, TAU, v3, type V3 } from '../core/math'
import { Bone } from '../core/rig'
import { Material, type DrawFrame } from '../core/scene'
import { BAY, MAX_ENERGY, PLAYER_ID, RayHit, STEP, STOREY, TERRAIN_ID, waterLevel, type BodyView, type PlayerState } from '../core/world'
import type { Slice } from '../play/slice'
import { centerOf, type Prop } from './fixtures'
import { GroundCurrent } from './ground-current'
import type { Volume } from './hulls'
import { Leader, Streamer } from './leader'

const FIELD = 120
const STEPS = 3
const HOLD = 85
const CORONA = 0x9cb4ff
const DOWN = { x: 0, y: -1, z: 0 }

function active(p: PlayerState): boolean {
  return p.hp > 0 && (p.power === 'charging' || p.power === 'channeling')
}

class Downlead {
  private readonly centre = v3()
  readonly path = [v3(), v3(), v3(), v3()]
  readonly lamp = v3()
  private readonly socket = v3()
  private readonly delta = v3()
  private readonly barrier = new RayHit()
  private hit!: RayHit
  links = 0
  wired = false

  constructor(private readonly w: Slice) {}

  bind(hit: RayHit): void {
    this.links = 0
    this.wired = false
    if (hit.kind !== 'prop') return
    this.hit = hit
    this.w.nearby(hit.point, 0, this.visit, 'wayside')
  }

  private readonly visit = (body: BodyView): void => {
    const { hit, w, path, socket } = this
    if (body.id !== hit.id || body.kind !== 'prop') return
    // Read the same posed member as contact and sight. A strike can
    // separate it from the post later in this very damage wave.
    const { fixture, anchor, afloat, solids } = body as Prop
    const wood = fixture.material === 'wood'
    if (afloat || (!wood && fixture.material !== 'steel')) return
    const bed = w.terrain.height(anchor.x, anchor.z)
    if (Math.abs(bed - anchor.y) > 0.2) return

    let part = 0, powered = false, conducts = false
    copy(hit.point, socket)
    for (const { batch, first, count } of fixture.parts) {
      const d = batch.data
      for (let k = first; k < first + count; k++, part++) {
        const i = k * batch.stride
        const material = batch.words[i + 7] >>> 24 & 15
        const lit = d[i + 3] > 0 && (material === Material.Paint || material === Material.Glass)
        if (lit && !powered) {
          powered = true
          set(this.lamp, d[i], d[i + 1], d[i + 2])
        }
        if (part !== hit.part) continue
        conducts = material === Material.Metal || lit
        if (wood && material === Material.Leaf) {
          // Spray centres are not branch tips. Recover the signed socket
          // packed by Gardens.spray; palm fronds sit directly on the bud.
          const packed = -d[i + 3] * 16777216
          const unit = Math.max(d[i + 4], d[i + 5], d[i + 6]) / 127
          set(socket, d[i] + (packed << 24 >> 24) * unit,
            d[i + 1] + (packed << 16 >> 24) * unit, d[i + 2] + (packed << 8 >> 24) * unit)
        }
      }
    }
    if (!wood) {
      if (!powered || !conducts) return
      // Only a planted metal fitting with a lamp circuit can backfeed.
      // An unlit rail, insulating panel or moored boat is not a power line.
      for (const member of solids) {
        if ((member.batch.words[member.offset + 7] >>> 24 & 15) !== Material.Metal) continue
        const { half, axes } = member
        const center = centerOf(member, this.centre)
        if (center.y - half.y * Math.abs(axes[1].y) > bed + 0.12) continue
        if (Math.hypot(center.x - anchor.x, center.z - anchor.z) > Math.max(half.x, half.z) + 0.1) continue
        set(path[0], anchor.x, bed, anchor.z)
        this.wired = true
        return
      }
      return
    }

    // Rain flashes down bark to the root plate, not across the street
    // to the nearest service. Follow a fork or bowed palm onto its trunk.
    if (!w.frame.sky.rain || hit.point.y - bed < 2) return
    const dx = hit.point.x - anchor.x, dz = hit.point.z - anchor.z
    const r = Math.hypot(dx, dz)
    const nx = r > 0.01 ? dx / r : 1, nz = r > 0.01 ? dz / r : 0
    for (let j = 0; j < path.length - 1; j++) {
      let best = Infinity, radius = 0
      const top = path[j], bottom = path[j + 1]
      for (const member of solids) {
        const { half, axes } = member
        const center = centerOf(member, this.centre)
        const axis = axes[1]
        if (axis.y < 0.18 || center.y - axis.y * half.y > socket.y - 0.14) continue
        const t = clamp(dot(sub(socket, center, this.delta), axis), -half.y, half.y)
        const gap = distance(socket, madd(center, axis, t, this.delta))
        if (gap > half.x + 0.12 || gap >= best) continue
        best = gap
        radius = half.x + 0.05
        copy(this.delta, top)
        madd(center, axis, -half.y, bottom)
      }
      if (!radius) return
      top.x += radius * nx
      top.z += radius * nz
      if (bottom.y <= bed + 0.12) {
        if (Math.hypot(bottom.x - anchor.x, bottom.z - anchor.z) > radius) return
        set(bottom, bottom.x + radius * nx, bed + 0.04, bottom.z + radius * nz)
        // An overhanging spray cannot conduct through a wall to its stem.
        const span = distance(hit.point, path[0])
        if (span > 0.1) {
          const direction = sub(path[0], hit.point, this.delta)
          scale(direction, 1 / span, direction)
          if (w.raycast({ origin: hit.point, direction, range: span, ignore: hit.id }, this.barrier)) return
        }
        this.links = j + 2
        return
      }
      copy(bottom, socket)
    }
  }
}

// The field and corona precede the actual leader. Only the last three
// source ticks are its descent, and only the first return transfers work.
// Lightning can be caught at a raised, charged head. Hot plasma offers a
// path out of the mouth; the camera pick never becomes a conductor.
export class StormCircuit {
  private readonly random: () => number
  private readonly current: GroundCurrent
  private readonly lead: Downlead
  private readonly leader = new Leader()
  private readonly core = v3()
  private readonly hero = new Streamer()
  private readonly enemy = new Streamer()
  private readonly ground = new Streamer()
  private readonly roof = this.ground.root
  private readonly cloud = v3()
  private readonly foot = v3()
  private readonly trace = { origin: v3(), direction: v3(), range: 0, ignore: -1 }
  private readonly hit = new RayHit()
  private readonly light = { cloud: this.cloud, foot: this.foot, flux: 0 }
  private readonly outlet = v3()
  private readonly terminal = v3()
  private readonly high = v3()
  private readonly a = v3()
  private readonly b = v3()
  private readonly tip = v3()
  private readonly fork = v3()
  private impact = -Infinity
  private delivered = -Infinity
  private seed = 0
  private strength = 0
  private airborne = false
  private branches = 0
  private tripped = false
  private target = -1
  private surface: RayHit['kind'] = 'miss'
  private contender = 0
  state: CircuitState = 'quiet'
  until = 0
  recipient = TERRAIN_ID
  gain = 0
  armed = false

  constructor(private readonly w: Slice) {
    this.random = rng(w.options.seed, 0x73616c74)
    this.current = new GroundCurrent(w)
    this.lead = new Downlead(w)
  }

  // A sustained channel leads the field, not necessarily the return stroke.
  get approach(): number {
    return this.contender
  }

  get routed(): boolean {
    return this.contender === PLAYER_ID && this.w.player.power === 'channeling'
  }

  get diversion(): Readonly<V3> | undefined {
    return this.state === 'diverted' && this.delivered === this.w.tick ? this.terminal : undefined
  }

  private charge(): void {
    const { w, random, core } = this
    const { player, spout } = w
    const angle = player.yaw + (random() - 0.5) * 1.95
    const range = 43 + 48 * random()
    set(core, player.position.x + Math.sin(angle) * range, 0, player.position.z - Math.cos(angle) * range)
    // Wind carries the lower charge pocket. An existing column concentrates
    // spray and biases it toward the water, but need not capture the flash.
    if (spout) {
      const wet = Math.min(0.52, spout.speed * spout.wet * 0.008)
      core.x += (spout.x - core.x) * wet
      core.z += (spout.z - core.z) * wet
    }
    const wind = w.frame.sky.wind
    set(this.cloud, core.x - 12 * wind.x, 550 + 95 * random(), core.z - 12 * wind.z)
    const x = core.x + 2 * wind.x, z = core.z + 2 * wind.z
    set(this.roof, x, 0, z)
    // Choose the nearest exposed high corner against a descending curved
    // equipotential. The building list is a shortlist, never proof of a hit.
    let best = 0
    for (const s of w.structures.buildings) {
      const dx = x - s.x, dz = z - s.z
      const height = s.baseY + s.floors * STOREY
      if (dx * dx + dz * dz > (height + 58) ** 2) continue
      const c = Math.cos(s.yaw), k = Math.sin(s.yaw)
      const a = Math.sign(dx * c - dz * k) * (s.baysX - 1) * BAY * 0.5
      const b = Math.sign(dx * k + dz * c) * (s.baysZ - 1) * BAY * 0.5
      const px = s.x + a * c + b * k, pz = s.z - a * k + b * c
      const loss = ((x - px) ** 2 + (z - pz) ** 2) / 104
      if (height - loss <= best) continue
      const bearing = w.structures.bearingHeight(px, pz, height + 5)
      if (bearing - loss <= best) continue
      best = bearing - loss
      set(this.roof, px, bearing, pz)
    }
    this.seed = hash32(w.options.seed ^ this.impact)
    this.hero.reset(hash32(this.seed ^ PLAYER_ID))
    this.enemy.reset(hash32(this.seed ^ (w.rival?.id ?? -1)))
    this.ground.reset(this.seed)
    this.delivered = -Infinity
    this.strength = 0.84 + random() * 0.39
    this.contender = this.recipient = this.gain = this.branches = 0
    this.surface = 'miss'
    this.target = -1
    this.tripped = this.armed = this.airborne = false
    this.until = this.impact
    this.state = 'rising'
  }

  private field(p: PlayerState): number {
    if (!active(p)) return 0
    const m = p.mouth
    const offset = (m.x - this.core.x) ** 2 + (m.z - this.core.z) ** 2
    // Extruded plasma has far more collecting area than a partly charged
    // jaw. Competing kaiju solve the same field, independent of player order.
    const reach = p.power === 'channeling' ? 202 : 132 + p.charge * 48
    return (1 + m.y / 90) * (0.38 + 0.62 * p.charge) * Math.max(0, 1 - offset / (reach * reach))
  }

  private pose(stream: Streamer, p: PlayerState, surface: readonly Volume[], load: number, leads: boolean): void {
    if (!active(p) && !stream.links) return
    const horn = copy(p.mouth, stream.root)
    for (const v of surface) {
      if (v.bone !== Bone.Head || v.center.y + v.radius <= horn.y) continue
      set(horn, v.center.x, v.center.y + v.radius, v.center.z)
    }
    stream.grow(this.core, load, leads)
  }

  private get rising(): Streamer {
    return this.contender === PLAYER_ID ? this.hero : this.contender ? this.enemy : this.ground
  }

  private collect(age: number): void {
    const { w, hero, enemy, ground, roof } = this
    const { rival, pilot } = w
    hero.excite(this.field(w.player))
    if (rival) enemy.excite(this.field(rival.player))
    // Once the descending channel is in flight it cannot slew sideways,
    // but losing power still breaks the connection before the return.
    if (age > -STEPS) return
    // A long upward leader screens the competing tips. Breaking its source
    // (including a stagger or leaving the field) reopens the race immediately.
    // An unclaimed strike can still be caught quite late.
    if (!this.contender || !this.rising.committed) {
      const a = hero.pickup, b = enemy.pickup
      this.contender = b > a || (b === a && b > 0 && (this.seed & 1)) ? rival!.id
        : a > 0 ? PLAYER_ID : TERRAIN_ID
    }
    const load = (age + FIELD) / FIELD
    this.pose(hero, w.player, pilot!.volumes, load, this.contender === PLAYER_ID)
    if (rival) this.pose(enemy, rival.player, pilot!.rig.opponent!.surface, load, this.contender === rival.id)
    // A roof selected two seconds ago can already have lost its top deck.
    if (roof.y > 0) roof.y = w.structures.bearingHeight(roof.x, roof.z, roof.y + 1)
    if (roof.y > 0) {
      ground.excite(Math.min(1, roof.y / 60))
      ground.grow(this.core, load, !this.contender)
    }
  }

  private descend(at: V3): void {
    const ray = this.trace
    set(ray.origin, at.x, this.cloud.y, at.z)
    copy(DOWN, ray.direction)
    ray.range = this.cloud.y + 80
    ray.ignore = -1
    this.airborne = !this.w.raycast(ray, this.hit)
    copy(this.hit.point, this.foot)
  }

  private connection(): Streamer | undefined {
    if (this.contender)
      return this.hit.kind === 'player' && this.hit.id === this.contender ? this.rising : undefined
    return this.hit.kind === 'structure' && Math.abs(this.foot.y - this.roof.y) < 0.5 ? this.ground : undefined
  }

  private attach(): void {
    this.descend(this.rising.root)
    if (!this.airborne) this.leader.build(this.cloud, this.foot, this.seed, this.connection())
  }

  private deposit(source: number, strength: number): void {
    const { w, hit, terminal } = this
    const { id, kind, normal } = hit
    copy(hit.point, terminal)
    this.target = id
    this.surface = kind
    this.delivered = w.tick
    const wet = kind === 'water'
    const animal = kind === 'player'
    const powered = source !== TERRAIN_ID
    const lead = this.lead
    lead.bind(hit)
    const root = lead.links ? lead.path[lead.links - 1] : undefined
    const vent = root ? 0.18 * strength / (1 + 0.025 * distance(terminal, root)) : 0
    // One deposit, never one per branch or dart. At an exposed surface,
    // blow-off is directional; in water it is a much smaller pressure pulse.
    const receipt = w.damage.enqueue({
      kind: wet || animal ? 'blast' : 'thermal',
      source, from: terminal,
      direction: animal || wet ? undefined : this.trace.direction,
      radius: wet ? 3 : animal ? 3.6 : powered ? 4.5 : 2.8,
      amount: strength * (wet ? 26 : animal ? powered ? 96 : 22 : powered ? 252 : 102),
      playerLimit: powered ? 63 : 14,
      groundCoupling: wet ? 0 : 0.14,
      impulse: (animal ? 0 : wet ? 40 : 185) * (strength - vent),
    })
    if (wet) {
      this.branches = this.current.strike(terminal, strength, source, source)
    } else {
      const cause = { id: receipt, instigator: source }
      if (kind === 'structure' && w.feeders)
        this.tripped = w.feeders.surge(id, terminal, strength, cause)
      else if (lead.wired && w.feeders) {
        const shoe = lead.path[0]
        this.tripped = w.feeders.tap(lead.lamp, shoe, strength * 0.62, cause)
        if (this.tripped) {
          w.effects.burst('sparks', shoe, 1.45 * strength)
          w.effects.flash(shoe, CORONA, 8, 11 * strength, 0.1)
        }
      } else if (root) {
        // The steam vent spends part of the original impulse. No second
        // thermal deposit, crater, or HP hit down at the foot of the tree.
        this.branches = 1
        const level = waterLevel(w, root.x, root.z)
        if (level > root.y) {
          root.y = level
          this.branches += this.current.strike(root, vent, source, source)
        } else {
          w.damage.enqueue({
            kind: 'blast', from: root, radius: 2.6, amount: 0, impulse: 185 * vent,
            source: id, playerLimit: 0, groundCoupling: 0,
          }, cause)
          w.effects.burst('steam', root, 8 * vent)
        }
        w.effects.flash(root, CORONA, 8, 60 * vent, 0.09)
      }
      if (!root) w.effects.burst('sparks', terminal, 1.7 * strength, normal)
    }
    w.effects.burst('steam', terminal, (wet ? 1.45 : 0.72) * strength, normal)
    w.effects.shake(terminal, 0.63 * strength)
    w.effects.flash(terminal, 0xc7daff, 17, 7 * strength, 0.17)
    if (powered) {
      this.state = 'diverted'
      this.armed = false
      this.until = w.tick + HOLD
      // The new outlet ends the discharge. Only this finite path can
      // boil a hole in a spray column, not its extension past cover.
      w.squall?.heat(this.outlet, terminal, strength * 11)
    }
  }

  private route(): void {
    const { w, trace, hit } = this
    const actor = this.recipient === PLAYER_ID ? w : w.rival!
    const p = actor.player
    if (!active(p) || w.tick - this.impact >= HOLD) {
      this.armed = false
      return
    }
    if (p.power !== 'channeling') return
    // Aim.hit is the resolved mouth trace. Re-test it in district IDs:
    // gravity ignores loose chips, some lasers already bored through them,
    // and an aircraft can have advanced since the emitter was posed.
    const end = actor.aim.hit.point
    sub(end, p.mouth, trace.direction)
    const span = distance(end, p.mouth)
    if (span < 0.001) return
    scale(trace.direction, 1 / span, trace.direction)
    trace.range = span + 0.01
    trace.ignore = this.recipient
    copy(p.mouth, trace.origin)
    if (!w.raycast(trace, hit)) return
    copy(p.mouth, this.outlet)
    this.deposit(this.recipient, this.strength)
  }

  private strike(): void {
    const { w, foot, cloud, hit, strength } = this
    const missed = this.airborne
    // Three ticks can move a jet clean out of the channel. Keep the same
    // horizontal attachment, but pay only the first surface still there.
    const before = foot.y, previous = this.connection()
    this.descend(foot)
    if (this.airborne) {
      this.state = 'quiet'
      return
    }
    const connection = this.connection()
    if (missed || previous !== connection || Math.abs(foot.y - before) > 0.24)
      this.leader.build(cloud, foot, this.seed, connection)
    lerp3(foot, cloud, 0.54, this.high)
    w.effects.sound('crack', foot, strength, 1.14 - 0.15 * strength)
    w.effects.sound('thunder', this.high, 1.65, 0.93)
    w.squall?.heat(cloud, foot, 5 * strength)
    this.until = w.tick + HOLD
    const receiver = hit.kind === 'player' && (hit.id === PLAYER_ID ? w.player : w.rival?.player)
    if (receiver && (hit.id === PLAYER_ID ? this.hero : this.enemy).pickup) {
      this.recipient = hit.id
      this.gain = Math.min(MAX_ENERGY - receiver.energy, 36 * strength)
      receiver.energy += this.gain
      this.state = 'caught'
      this.armed = true
    } else {
      this.state = 'grounded'
      this.deposit(TERRAIN_ID, strength)
    }
  }

  step(front: boolean): void {
    const { tick, run } = this.w
    if (run.phase !== 'playing' && run.phase !== 'roam') {
      this.armed = false
      this.state = 'quiet'
      return
    }
    if (front) this.impact = tick + Math.round((4.55 + this.random() * 0.63) / STEP)
    const age = tick - this.impact
    if (age === -FIELD) this.charge()
    if (this.state === 'quiet') return
    if (age <= 0) this.collect(age)
    if (age === -STEPS) this.attach()
    if (age >= 0) {
      if (!age) this.strike()
      if (this.armed) this.route()
      if (tick >= this.until) this.state = 'quiet'
    }
  }

  // Partition a short electrical path. Keep the same channel as it fades;
  // the camera and render cadence must not advance a random stream.
  private arc(frame: DrawFrame, start: V3, end: V3, seed: number, width: number, flux: number,
    spread = 1.8): void {
    const d = distance(start, end)
    if (d < 0.01) return
    const count = clamp(Math.ceil(d / (spread < 0.5 ? 0.8 : 1.8)), 4, 96)
    const amplitude = Math.min(spread, d * 0.18) / 127.5
    let a = copy(start, this.a), b = this.b
    let dx = 0, dy = 0, dz = 0
    for (let i = 1; i < count; i++) {
      const bits = hash32(seed + i)
      const t = i / count
      const envelope = amplitude * Math.min(1, 5 * t, 5 - 5 * t)
      // Carry bends into the following steps. Independent metre-scale
      // offsets at every joint make an implausible sawtooth in profile.
      dx = dx * 0.74 + ((bits & 255) - 127.5)
      dy = dy * 0.74 + ((bits >> 8 & 255) - 127.5)
      dz = dz * 0.74 + ((bits >> 16 & 255) - 127.5)
      lerp3(start, end, t, b)
      b.x += dx * envelope * 0.56
      b.y += dy * envelope * 0.56
      b.z += dz * envelope * 0.56
      frame.beams.add(a, b, width, ARC_TINT, flux)
      const prev = a
      a = b
      b = prev
    }
    frame.beams.add(a, end, width, ARC_TINT, flux)
  }

  private corona(frame: DrawFrame, at: V3, load: number): void {
    const { fork, tip } = this
    const seed = this.seed ^ (this.w.tick >> 2)
    for (let i = 0; i < 4; i++) {
      const bits = hash32(seed + i)
      const a = TAU * (bits & 255) / 256
      const r = 1.3 + load * ((bits >> 16) & 15) * 0.26
      set(tip, at.x + Math.sin(a) * r, at.y + 1.6 + load * (2 + (bits >> 8 & 7)), at.z + Math.cos(a) * r)
      this.arc(frame, at, tip, bits, 0.055 + 0.057 * load, 0.7 + 2.8 * load)
      if (bits & 256) {
        lerp3(at, tip, 0.58, fork)
        fork.x -= Math.cos(a) * 0.73
        fork.z += Math.sin(a) * 0.73
        frame.beams.add(fork, tip, 0.048, ARC_TINT, 1.35 * load)
      }
    }
    frame.lights.add(at.x, at.y + 1, at.z, 7 + 7 * load, CORONA, 1.45 * load)
  }

  draw(frame: DrawFrame): void {
    frame.lightning = undefined
    const age = this.w.tick - this.impact
    if (this.state === 'quiet') return
    if (age < 0) {
      this.hero.draw(frame, 1)
      if (this.w.rival) this.enemy.draw(frame, 1)
      if (this.roof.y > 0) this.ground.draw(frame, this.contender ? 0.5 : 1)
    } else if (this.armed) {
      const receiver = this.recipient === PLAYER_ID ? this.w : this.w.rival!
      this.corona(frame, receiver.player.mouth, 1 - age / HOLD)
    }
    if (!this.airborne && age >= -STEPS && age <= 8) {
      this.leader.draw(frame, age, this.strength)
      if (age >= 0) {
        this.light.flux = this.strength * strokeFlux(age)
        frame.lightning = this.light
      }
    }
    const flux = strokeFlux(this.w.tick - this.delivered)
    if (flux && this.state === 'diverted') {
      if (this.delivered === this.impact) this.arc(frame, this.foot, this.outlet, this.seed, 0.22, 7.2 * flux)
      this.arc(frame, this.outlet, this.terminal, this.seed + 12, 0.235, 10 * flux)
    }
    if (flux && this.lead.links) {
      let from = this.terminal
      for (let i = 0; i < this.lead.links; i++) {
        const to = this.lead.path[i]
        this.arc(frame, from, to, this.seed + 331 * i, 0.156, flux * 6.2 * this.strength, i ? 0.17 : 0.44)
        from = to
      }
    }
    this.current.draw(frame)
  }

  snapshot() {
    return {
      state: this.state, until: this.until, approach: this.contender, recipient: this.recipient,
      armed: this.armed, gain: this.gain, tripped: this.tripped, branches: this.branches,
      strike: this.impact, foot: copy(this.foot), cloud: copy(this.cloud),
      contact: this.target, surface: this.surface, terminal: copy(this.terminal), delivered: this.delivered,
    }
  }
}
