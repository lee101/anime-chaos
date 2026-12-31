import {
  angleDelta,
  clamp,
  copy,
  distance,
  dot,
  lerp3,
  madd,
  normalize,
  scale,
  set,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Bone } from '../core/rig'
import type { Rig } from '../core/rig'
import type { DrawFrame } from '../core/scene'
import { Action, MAX_ENERGY, MAX_HP, PLAYER_ID, RayHit, STEP } from '../core/world'
import type {
  BodyView,
  DamageEvent,
  DamageReceiver,
  DamageSink,
  PlayerState,
  Ray,
  RaySource,
  Titan,
  World,
} from '../core/world'
import type { Slice } from '../play/slice'
import { Clinch } from './clinch'
import { ROAR, TUNING, type Move } from './combat'
import { Counter } from './counter'
import { DRIVE, Exchange } from './exchange'
import type { Volume } from './hulls'
import { Hurl } from './hurl'
import { Pilot } from './pilot'
import { PressureLock } from './pressure-lock'
import { rivalWorld, type RivalWorld } from './rival-world'
import { neckPressure } from './scute-wear'
import { Tactics } from './tactics'

// The open intersections off Palm Boulevard, the freight apron and Exchange.
// Leave room behind the heels for a full tail and in front for both knuckles.
const BERTH = {
  lido: { caldera: [-43, 87], vesper: [-35, 108], nacre: [-40, 106] },
  sable: { caldera: [23, 101], vesper: [21, 81], nacre: [24, 101] },
  crown: { caldera: [-6, 145], vesper: [-18, 160], nacre: [-8, 145] },
}
const POWER = { vesper: 'Rift Beam', caldera: 'Magma Breath', nacre: 'Gravity Well' }
const MOVE: Record<Move, number> = {
  left: Action.Combo, right: Action.Combo, bite: Action.Combo, smash: Action.Smash,
  stomp: Action.Stomp, tail: Action.Tail, roar: Action.Roar,
}
const STRIKE: Record<number, string> = {
  [Action.Combo]: 'Claw rush',
  [Action.Smash]: 'Smash',
  [Action.Stomp]: 'Stomp',
  [Action.Tail]: 'Tail sweep',
  [Action.Roar]: 'Roar',
}
type State =
  'chase' | 'flank' | 'brace' | 'strike' | 'power' | 'hurl' | 'recover' | 'stagger' | 'fallen' | 'celebrate'

function armour(part: Bone): number {
  if (part === Bone.Head || part === Bone.Jaw) return 1.18
  if (part >= Bone.Tail0) return 0.43
  if (part >= Bone.LeftUpperArm && part <= Bone.RightClaw) return 0.68
  return 1
}

class Fighter {
  readonly core
  readonly surface
  readonly chest: Readonly<V3>
  readonly mass: number
  readonly poise
  private readonly axis = v3()
  private nextImpact = 0
  private nextGlance = 0
  private nextBurn = 0
  private nextHazard = 0
  private spent = -Infinity

  constructor(
    readonly id: number,
    readonly world: World,
    readonly pilot: Pilot,
    readonly hurl: Hurl,
    private readonly exchange: Exchange,
  ) {
    this.mass = TUNING[world.options.titan].mass
    this.poise = pilot.poise!
    this.core = pilot.volumes.filter((v) => v.braced)
    this.surface = pilot.volumes.filter(
      (v) => v.braced || (v.bone < Bone.Tail0 && v.radius >= 2.5) || v.bone === Bone.Tail0,
    )
    this.chest = this.core
      .filter((v) => v.bone === Bone.Chest)
      .reduce((a, b) => (a.radius > b.radius ? a : b)).center
  }

  brush(attacker: Fighter): void {
    const { tick } = this.world
    const touch = attacker.pilot.rig.brush
    if (!touch.speed || tick < this.nextGlance || this.pilot.arsenal.driving) return
    const { bone, part, normal, at } = touch
    // The coupled wrist already pays for the captive's motion. Feeding
    // the IK correction back as a headbutt would spend it twice.
    const grip = this.pilot.rig.grasp
    if (grip && (part === grip.claw || part === grip.claw - 1)) return
    const speed = Math.min(32, touch.speed)
    const n = scale(normal, -1, this.axis)
    const j = this.exchange.resolve(attacker, this, bone, part, at, n, speed, 0.065)
    this.nextGlance = tick + 20
    if (speed < 7) return
    this.pilot.injure(at, Math.min(10, (j * speed) / 95000))
    this.world.effects.sound('chitin', at, Math.min(0.8, speed / 34), 0.84)
  }

  // Do not cut structural work to balance a duel. Armour is per receiver,
  // after the shared ray/patch has found a real contact. A fist may knock
  // several bays out, but can only spend that swing once on the other titan.
  take(event: DamageEvent, attacker: Fighter): number {
    const { world: w, pilot, id } = this
    if (event.source === id || event.instigator === id || !w.player.hp) return 0
    const { kind, amount } = event
    const before = w.player.hp
    const tick = w.tick
    const scale = id === PLAYER_ID ? 0.72 : 1
    if (event.bearingId !== undefined && event.instigator === attacker.id &&
        event.source === attacker.hurl.projectile) {
      // Only the sweep's actual receiver can spend this impulse. A skirt,
      // a wall hit or a later bounce isn't a second direct strike. Rubble
      // already arrested the projectile; the thrower recoiled at release.
      if (event.bearingId !== id || !event.direction || attacker.hurl.throwTick === this.spent) return 0
      this.spent = attacker.hurl.throwTick
      const at = event.from
      let nearest = Infinity, part = Bone.Chest
      for (const v of pilot.volumes) {
        const gap = Math.abs(distance(at, v.center) - v.radius)
        if (gap < nearest) {
          nearest = gap
          part = v.bone
        }
      }
      const dv = event.impulse / this.mass
      madd(w.player.velocity, event.direction, dv, w.player.velocity)
      pilot.rig.load(at, event.direction, dv, part)
      const caught = this.poise.hit(at, part, event.direction, dv, attacker.world.player.position)
      const work = (event.bearingWork ?? 0) * (1 - caught)
      if (work) {
        pilot.rig.recoilFrom(w, at, event.direction, work, part)
        if (work > 2700) w.effects.sound('chitin', at, Math.min(1.3, Math.sqrt(work / 24000)), 0.62)
      }
      // Crush load saturates on a brittle slab. Above that threshold
      // transferred work still distinguishes a skim from a direct hit.
      const depth = 0.7 + 0.52 * work / (work + 21000)
      pilot.injure(at, amount * depth * 0.56 * armour(part) * scale * (1 - caught))
      return before - w.player.hp
    }
    if (event.source !== attacker.id) {
      // Collateral fragments share a short window, not one HP pool per pane.
      if (!amount || tick < this.nextHazard) return 0
      pilot.receive(event, amount * 0.13, 10)
      if (w.player.hp < before) this.nextHazard = tick + 12
      return 0
    }
    const contact = attacker.world.aim.hit.kind === 'player'
    if (kind === 'beam' || kind === 'thermal') {
      if (!amount || tick < this.nextBurn) return 0
      // The furnace may touch a second part of the body with a side jet.
      pilot.receive(event, amount * scale * (kind === 'beam' ? 0.49 : 0.7), 7, contact)
      if (before !== w.player.hp) {
        this.nextBurn = tick + 1
        this.poise.scorch(before - w.player.hp)
      }
      return before - w.player.hp
    }
    if (kind === 'implosion') {
      pilot.receive(event, 0, 0)
      return 0
    }
    if (tick < this.nextImpact) return 0
    const patch = kind === 'kinetic' ? attacker.pilot.arsenal.contact(event.id) : undefined
    const roar = kind === 'roar'
    const blast = kind === 'blast'
    const origin = attacker.world.player
    const n = this.axis
    if (patch?.kind === 'player') {
      // A real swept hit has a bone, a point, a closing velocity and an
      // outward surface normal. An adjacent wall's fracture radius has none.
      const { move, bone, part, at, closing, relative, normal } = patch
      set(n, -normal.x, -normal.y, -normal.z)
      const j = this.exchange.resolve(
        attacker,
        this,
        bone,
        part,
        at,
        n,
        closing,
        DRIVE[move],
        relative,
      )
      if (!j) return 0
      const caught = this.poise.hit(at, part, this.exchange.impulse, 1 / this.mass, origin.position)
      pilot.injure(at, Math.min(145, amount * 0.56 * armour(part)) * scale * (1 - caught))
      if (j > this.mass * 2) w.effects.sound('chitin', at, 1.12, 0.75)
    } else {
      // An open-air swing, or one checked by cover, cannot score through
      // the wall. A planted stomp and a roar do transmit a radial wave.
      if (patch && patch.move !== 'stomp') return 0
      if (!patch && kind === 'kinetic' && event.direction && event.falloff !== 'flat') return 0
      const radial = roar || blast || !!patch
      sub(this.chest, radial ? event.from : origin.position, n)
      const range = Math.hypot(n.x, n.z)
      set(n, n.x, 0, n.z)
      normalize(n, n)
      const front = Math.sin(origin.yaw) * n.x - Math.cos(origin.yaw) * n.z
      const cone = roar ? 0.68 + 0.32 * front : 1
      const struck = pilot.struckPart(event)
      if (!struck) return 0
      if (radial) {
        pilot.receive(
          event,
          (roar ? 54 * cone : amount * 0.56) * scale,
          145 * scale,
          blast && contact,
          struck,
        )
        if (w.player.hp === before) return 0
        const spread = clamp(1 - range / (roar ? ROAR.radius : event.radius + 12), 0, 1)
        const push = (roar ? 14 * cone : Math.sqrt(amount) * 0.78) * spread * (24000 / this.mass)
        madd(w.player.velocity, n, push, w.player.velocity)
        pilot.rig.load(this.chest, n, push, Bone.Chest)
        // A pressure wave goes around raised arms. Only a direct strike
        // can be intercepted; a close roar also breaks breath control.
        this.poise.hit(this.chest, Bone.Chest, n, push, origin.position, roar ? 'roar' : 'wave')
      } else {
        // Untagged kinetic events carry no articulated contact history.
        // Convert the incoming work once, independently of HP or armour.
        if (!amount) return 0
        this.exchange.resolve(
          attacker,
          this,
          Bone.Chest,
          Bone.Chest,
          event.from,
          n,
          2 * Math.sqrt(amount),
          1,
        )
        const caught = this.poise.hit(
          event.from,
          Bone.Chest,
          this.exchange.impulse,
          1 / this.mass,
          origin.position,
        )
        const exposed = (1 - caught) * scale
        pilot.receive(event, amount * 0.56 * exposed, 145 * exposed, false, struck)
      }
    }
    const loss = before - w.player.hp
    if (!loss) return 0
    this.nextImpact = tick + 22
    if (roar || loss > 65) {
      const at = patch?.at ?? this.chest
      w.effects.burst('shockwave', at, 0.8)
      if (patch?.kind !== 'player') w.effects.sound('chitin', at, 1.1, 0.78)
    }
    return loss
  }
}

export class Rival implements RaySource, DamageReceiver {
  readonly id: number
  readonly titan: Titan
  readonly player: PlayerState
  readonly maxHp = 1160
  readonly chest: Readonly<V3>
  readonly volumes: readonly Volume[]
  readonly hold: Clinch
  readonly hurl: Hurl
  readonly hero: Fighter
  readonly cpu: Fighter
  readonly front: PressureLock
  private nextSurvey = 0
  private readonly view: RivalWorld
  private state: State = 'chase'
  private since = 0
  private until = 0
  private attack = 0
  private readonly tactics = new Tactics()
  private readonly exchange = new Exchange()
  private readonly normal = v3()
  private readonly patch = v3()
  private readonly lead = v3()
  private readonly pressure = new Float32Array(8)
  private nextClash = 0
  private volley = 0
  private wasted = 0
  private reserve = 0
  private drive = 0
  private connected = false
  private reangle = false
  private missX = 0
  private missZ = 0
  private nextPower = 108 // initial run-in
  private course = 0
  private side = 1
  private cut = 0
  private readonly feeler = { origin: v3(), direction: v3(), range: 0, ignore: 0 }
  private readonly obstruction = new RayHit()

  constructor(
    private readonly w: Slice,
    rig: Rig,
  ) {
    this.id = w.allocateId()
    this.titan = w.options.rival!
    this.front = new PressureLock(w.options.titan, this.titan)
    this.hero = new Fighter(PLAYER_ID, w, w.pilot!, w.hurl!, this.exchange)
    this.hero.hurl.rivalId = this.id
    const [x, z] = BERTH[w.options.district][this.titan]
    const p = w.player.position
    const yaw = Math.atan2(p.x - x, z - p.z)
    const position = v3(x, w.terrain.height(x, z), z)
    this.player = {
      position,
      velocity: v3(),
      yaw,
      mouth: copy(position),
      hp: this.maxHp,
      energy: MAX_ENERGY,
      power: 'idle',
      charge: 0,
    }
    this.view = rivalWorld(w, this.id, this.titan, this.player)
    copy(this.hero.chest, this.view.aim.target)
    const pilot = new Pilot(this.view, rig, w.city.bounds, w.frame.particles, this.id)
    this.volumes = pilot.volumes
    w.rubble.armour(pilot)
    this.hurl = new Hurl(this.view, pilot, w.rubble, w.frame.particles, this.id)
    this.cpu = new Fighter(this.id, this.view, pilot, this.hurl, this.exchange)
    this.hold = new Clinch(this.hero, this.cpu, this.exchange)
    this.hero.pilot.arsenal.clinch = this.hold
    w.rubble.counter = this.hero.pilot.arsenal.counter = new Counter(w, this.hero.pilot, this.hurl)
    this.hero.pilot.rig.opponent = this.cpu
    pilot.rig.opponent = this.hero
    this.chest = this.cpu.chest
    this.feeler.ignore = this.id
    this.side = w.options.seed & 1 ? 1 : -1
  }

  trace(ray: Ray, nearest: RayHit): void {
    this.hero.pilot.trace(ray, nearest)
    this.cpu.pilot.trace(ray, nearest)
  }

  nearby(center: Readonly<V3>, radius: number, visit: (body: BodyView) => void): void {
    this.hero.pilot.nearby(center, radius, visit)
    this.cpu.pilot.nearby(center, radius, visit)
  }

  applyDamage(event: DamageEvent, _damage: DamageSink): void {
    if (this.w.run.phase !== 'playing') return
    if (event.kind === 'kinetic' && (event.source === PLAYER_ID || event.source === this.id)) {
      const { arsenal } = (event.source === PLAYER_ID ? this.hero : this.cpu).pilot
      if (arsenal.reaching) {
        const patch = arsenal.contact(event.id)
        if (patch?.kind === 'player') {
          // An intercepted wrist still delivers its real blow, but can't
          // also close around a piece freed by a second patch of that rake.
          if (arsenal.rake) arsenal.letGo()
          else if (this.hold.catch(patch)) return
        }
      }
    }
    const loss = this.hero.take(event, this.cpu)
    if (loss && event.source === this.id && this.state === 'strike') this.connected = true
    this.cpu.take(event, this.hero)
    this.react()
  }

  private react(): void {
    const { poise } = this.cpu
    const { tick } = this.w
    if (poise.staggered && this.state !== 'stagger') {
      const landing = this.state === 'recover' ? this.until : 0
      this.enter('stagger', Math.max(landing, poise.until) - tick)
    }
    // The anti-stunlock rule can suppress a new stagger, not the actual
    // wall arrest. Wait through the rise of the knee load in either case.
    if (poise.wallTick === tick) {
      if (this.state !== 'stagger' && this.state !== 'recover') this.enter('recover')
      this.until = Math.max(this.until, tick + Math.ceil(0.255 / STEP))
    }
  }

  get aim() {
    return this.view.aim
  }

  // A locked camera can follow the opening jaw, not a moving point in air.
  // Manual players keep full control of the sight, even during a contest.
  get outlet(): Readonly<V3> | undefined {
    return this.player.charge > 0.58 && this.w.player.charge > 0.3 ? this.player.mouth : undefined
  }

  get raking(): boolean {
    return this.hero.pilot.arsenal.raking
  }

  get grappling(): boolean {
    return this.hold.active
  }

  get grabMiss() {
    return this.hold.miss
  }

  get throwTick(): number {
    return this.hold.throwTick
  }

  get wallTick(): number {
    return Math.max(this.hero.poise.wallTick, this.cpu.poise.wallTick)
  }

  get tell(): string {
    if (this.player.launched && this.player.hp > 0) return 'Airborne'
    if (this.hurl.active) return this.hurl.winding ? 'Hurling' : 'Hefting'
    if (this.state === 'hurl') return this.liveStroke() ? 'Tearing loose' : 'Recovering'
    // Losing balance stops a new input, not a limb already in flight.
    const { active } = this.cpu.pilot.arsenal
    if (active && this.liveStroke() && this.w.run.phase === 'playing')
      return active.move === 'bite' ? 'Bite' : STRIKE[MOVE[active.move]]
    if (this.grappling && this.state !== 'strike' && this.state !== 'power') return 'Caught'
    switch (this.state) {
      case 'chase':
        return 'Closing in'
      case 'flank':
        return 'Flanking'
      case 'brace':
        return this.cpu.poise.label || 'Bracing'
      case 'power':
        return POWER[this.titan]
      case 'strike':
        return this.attack === Action.Combo && this.tactics.opener === 'bite'
          ? 'Bite' : STRIKE[this.attack]
      case 'recover':
      case 'stagger':
        if (this.w.tick - this.cpu.poise.wallTick < 36) return 'Wall slam'
        return this.cpu.poise.label || 'Recovering'
      default:
        return ''
    }
  }

  private enter(state: State, ticks = 0, action = 0): void {
    if (this.state === 'power') {
      // Channel rests for half a second, then replaces 18 energy per second.
      const deficit = MAX_ENERGY - this.player.energy
      this.nextPower = this.w.tick + Math.ceil((0.5 + deficit / 18) / STEP)
    }
    if (state === 'strike') this.connected = false
    this.state = state
    this.since = this.w.tick
    this.until = ticks ? this.w.tick + ticks : 0
    this.attack = action
  }

  private liveStroke(): boolean {
    const { arsenal } = this.cpu.pilot
    const move = arsenal.active?.move
    if (!move || arsenal.releasing) return false
    // The pressure wave is instantaneous. The rear edge, unlike a fist,
    // is dangerous for the whole second half of the swing.
    if (move === 'roar') return arsenal.contactOffset <= 0
    if (move === 'smash' || move === 'stomp' || move === 'bite') return arsenal.contactOffset <= 4
    return arsenal.contactOffset < 0 || !!arsenal.driving
  }

  private clearance(heading: number, range: number): number {
    const { position } = this.player
    const ray = this.feeler
    set(ray.origin, position.x, position.y + 11, position.z)
    set(ray.direction, Math.sin(heading), 0, -Math.cos(heading))
    ray.range = range
    return this.w.raycast(ray, this.obstruction, 'architecture') && this.obstruction.kind === 'structure'
      ? this.obstruction.distance : range
  }

  private decide(distance: number, bearing: number): void {
    const { tick, player: foe, circuit, spout } = this.w
    const { arsenal, rig } = this.cpu.pilot
    const p = this.player
    const heavy = this.titan === 'caldera', hook = this.titan === 'nacre'
    const close = heavy ? 43 : hook ? 34 : 26
    const tune = TUNING[this.titan]
    if (this.state === 'stagger' && !this.cpu.poise.staggered)
      this.enter('recover', Math.max(0, this.until - tick))
    if (p.launched) return
    if (this.state === 'hurl') {
      if (this.hurl.active || this.liveStroke()) return
      this.enter('recover')
    }
    if (this.state === 'power') {
      if (this.front.active && p.power === 'channeling') return
      const stalled = p.power === 'charging' && p.charge === 1
      if (p.power === 'channeling') {
        this.volley++
        if (this.view.aim.hit.kind === 'player') this.wasted = 0
        else this.wasted += 20 * STEP
      }
      // Release a lost line instead of endlessly tracking behind the neck.
      // Gravity must finish the 42nd tick to burst; spend a second pull only
      // with room to work. A captured stroke gets its real outlet first.
      const routing = circuit?.armed && circuit.recipient === this.id
      const pressured = distance < close + 15
      const spent = hook
        ? this.volley >= 102 || (this.volley === 42 && (pressured || this.wasted > 0))
        : p.energy <= this.reserve + (pressured ? 8 : 0) || this.wasted >= 10
      if (!stalled && p.power !== 'exhausted' && (!spent || routing)) return
      this.enter('recover', Math.ceil(0.5 * p.charge / STEP))
    } else if (this.state === 'strike') {
      if (tick - this.since <= Tactics.warning || this.liveStroke()) return
      // Melee includes the entire follow-through. Do not keep advertising
      // the attack, or append another generic recovery after it goes idle.
      const stroke = arsenal.active
      if (!this.connected && this.attack !== Action.Roar) {
        this.reangle = true
        this.missX = foe.position.x - p.position.x
        this.missZ = foe.position.z - p.position.z
      }
      this.enter('recover', stroke ? Math.round((stroke.duration - stroke.age) / STEP) - 1 : 0)
    }
    if (this.state === 'brace') {
      if (tick < this.until) return
      this.enter('chase')
    }
    if (this.state === 'recover' || this.state === 'stagger') {
      // A stagger can end on the first grounded frame. A compressed leg
      // still carrying more than a full guard squat isn't free to drive.
      // We decide before Melee.prepare retires the previous frame's stroke.
      if (tick < this.until || (arsenal.active && arsenal.recovery <= 1) ||
          (rig.pose.flight?.compression ?? 0) > 2.9) return
      this.enter('chase')
    }
    if (this.grappling) {
      if (this.hold.age >= 7 && arsenal.fraction(Action.Roar) === 1)
        this.enter('strike', 0, Action.Roar)
      return
    }

    const error = Math.abs(angleDelta(p.yaw, bearing))
    const s = Math.sin(bearing), c = Math.cos(bearing)
    const vx = foe.velocity.x - p.velocity.x, vz = foe.velocity.z - p.velocity.z
    const closing = vz * c - vx * s
    const crossing = vx * c + vz * s
    const opponent = this.hero.pilot.arsenal
    const opening = this.hero.poise.staggered || (opponent.recovery > 0 && !opponent.driving)
    const chestX = this.hero.chest.x - p.position.x, chestZ = this.hero.chest.z - p.position.z
    const near = distance < close + 18 || chestX * chestX + chestZ * chestZ < (close + 18) ** 2 ||
      (distance < 90 && error > 1.15) || (opening && distance < 66)
    const guard = this.hero.poise.guard > 0.6 && Math.cos(bearing - foe.yaw) < -0.48
    const wounded = p.hp / this.maxHp + 0.18 < foe.hp / MAX_HP
    const cast = foe.power === 'channeling' || (foe.power === 'charging' && foe.charge > 0.2)
    const swing = opponent.active
    const rushing = swing && (swing.age > 0.11 || this.state === 'flank') &&
      closing > 6 && distance - closing < close + 24
    if (this.reangle) {
      // A miss or a checked hand buys the defender space. Work a new line
      // until the relative footprint has shifted by a claw's width.
      const dx = foe.position.x - p.position.x - this.missX
      const dz = foe.position.z - p.position.z - this.missZ
      if (dx * dx + dz * dz >= 36 || opening || cast) this.reangle = false
    }
    const left = circuit?.state === 'rising' ? circuit.until - tick : 0
    const collect = left > 27 && left <= tune.charge / STEP + 24 && p.energy >= 30
    const charged = tick >= this.nextPower && p.energy >= 42
    const ranged = (collect || charged) && error < 0.81 && distance < tune.reach + (heavy ? 28 : 0)

    let covered = false
    if (near || (swing && distance < 80)) {
      const ray = this.feeler
      copy(this.chest, ray.origin)
      const d = sub(this.hero.chest, ray.origin, ray.direction)
      ray.range = Math.hypot(d.x, d.y, d.z)
      normalize(d, d)
      covered = this.w.raycast(ray, this.obstruction, 'architecture') &&
        this.obstruction.kind === 'structure'
    }
    const incoming = swing && !covered && distance < 80 && error < 0.88
      ? this.tactics.threat(this.cpu, this.hero) : 0
    if (incoming) {
      // A running body cannot plant on command. Price the speed it can
      // actually shed before contact and the grip of the pads beneath it.
      const speed = Math.hypot(p.velocity.x, p.velocity.z)
      const arrival = speed - incoming * STEP * Math.max(tune.cruise, speed) / 1.5
      if (arrival < (heavy ? 4.5 : 3) && this.cpu.poise.bearing > 0.6 &&
          (heavy || wounded || swing?.move === 'smash' || (!hook && speed < 1.5))) {
        this.enter('brace', incoming + 7)
        return
      }
    }
    // A shoulder-high obstruction need not obstruct the muzzle. Conversely
    // a clear street isn't proof that a low jaw can see past the next bay.
    const hit = this.view.aim.hit
    const shot = hit.kind === 'player'
    const breach = hit.kind === 'structure' &&
      (this.titan === 'vesper' || (hook && hit.distance > 18) || (heavy && hit.distance < 32))
    const aligned = Math.abs(crossing) * tune.charge < distance * (heavy ? 0.48 : 0.32)
    const outlet = ranged && (shot || breach)
    if (near && !covered && !this.reangle && !(collect && outlet)) {
      const action = this.tactics.select(this.cpu, this.hero, distance, bearing)
      if (action) {
        this.enter('strike', 0, action)
        return
      }
    }
    // Don't stop a good approach to charge another volley when the next
    // stride will already bring a strike to bear.
    const closingIn = near || distance - Math.max(0, closing) * 0.75 < close + 18
    const fire = !rushing && aligned && distance > (heavy ? 40 : 17) &&
      (!closingIn || guard || wounded || covered)
    // Commit only with room for a full windup. A close rush beats the
    // lift, a broad crossing defeats a long lead, and a high wall is
    // better breached with power. Survey real edges once per decision.
    if (!collect && !closingIn && !cast && !charged && !rushing && error < 0.5 &&
        distance > 98 && distance < 212 && distance - closing * 1.8 > 77 &&
        Math.abs(crossing) < 12 && foe.hp > 145 && tick >= this.nextSurvey &&
        !arsenal.active && arsenal.fraction(Action.Clinch) === 1) {
      this.nextSurvey = tick + 30
      const ray = this.feeler
      copy(this.chest, ray.origin)
      const delta = sub(this.hero.chest, ray.origin, ray.direction)
      ray.range = Math.hypot(delta.x, delta.y, delta.z)
      normalize(delta, delta)
      if (!this.w.raycast(ray, this.obstruction, 'architecture') && arsenal.surveyRake()) {
        // If the lip slips before the grip takes, spend a stride finding
        // a different purchase instead of repeating the same empty rake.
        this.nextSurvey = tick + 90
        this.enter('hurl', 0, Action.Clinch)
        return
      }
    }
    if (outlet && (collect || fire)) {
      // Spend up to two starts' worth of energy; a genuine storm refill
      // extends the channel, a missed half-start is reason to reposition.
      this.reserve = Math.max(0, p.energy - 40)
      this.volley = this.wasted = 0
      this.enter('power', 0, Action.Power)
      return
    }

    // Probe the two ways around a real bearing, not a building's intact
    // bounding box. A torn-open passage is available on the next step.
    const probe = Math.min(distance, close + 6)
    const obstacle = this.clearance(bearing, probe)
    const barrier = obstacle < probe || (covered && near)
    let turn = 0
    if (barrier) {
      const span = Math.min(distance, probe + 12)
      const right = this.clearance(bearing + 0.91, span)
      const left = this.clearance(bearing - 0.91, span)
      const bypass = Math.max(left, right) > obstacle + 7
      const advance = (p.velocity.x * s - p.velocity.z * c) * (Tactics.warning + 45) * STEP
      const drop = (heavy ? 34 : 26) + advance
      if ((!bypass || heavy) && obstacle < probe && obstacle <= drop && error < 0.48 &&
          arsenal.fraction(Action.Smash) === 1) {
        this.enter('strike', 0, Action.Smash)
        return
      }
      if (Math.abs(right - left) > 4) this.side = right > left ? 1 : -1
      turn = bypass ? 0.91 : 0.48
    } else {
      // Cut behind a raised guard or across a committed line. The lighter
      // hunter takes a wider berth; the knuckle walker keeps driving in.
      const danger = guard || cast || this.reangle || (!heavy && (incoming || rushing))
      if (danger && distance < close + 60) {
        const shoulder = Math.sin(bearing - foe.yaw)
        if (this.state !== 'flank' && Math.abs(shoulder) > 0.08) this.side = Math.sign(shoulder)
        turn = (hook ? 1.08 : heavy ? 0.55 : 0.83) + (wounded ? 0.34 : 0)
      }
      // Forecast the visible foot of the vortex one stride out. Cross
      // away from its moving core instead of running along its inflow.
      if (spout && spout.speed > 25) {
        const x = spout.x + spout.vx - p.position.x, z = spout.z + spout.vz - p.position.z
        const along = x * s - z * c, across = x * c + z * s
        if (along > 0 && along < probe + spout.radius && Math.abs(across) < spout.radius + 12) {
          if (Math.abs(across) > 1) this.side = across > 0 ? -1 : 1
          turn = 1.15
        }
      }
      if (turn) {
        const span = Math.min(probe, tune.sprint * 1.5)
        const room = this.clearance(bearing + turn * this.side, span)
        if (room < span && this.clearance(bearing - turn * this.side, span) > room + 4)
          this.side *= -1
      }
    }
    this.cut = turn
    const state = turn ? 'flank' : 'chase'
    if (this.state !== state) this.enter(state)
  }

  private steer(): void {
    const { player: p, view, w } = this
    const { input, aim } = view
    const dx = w.player.position.x - p.position.x
    const dz = w.player.position.z - p.position.z
    const distance = Math.hypot(dx, dz)
    const bearing = Math.atan2(dx, -dz)
    this.decide(distance, bearing)
    const firing = p.power === 'channeling'
    // Slow tracking under load makes a late sidestep useful. MouthTrace
    // still owns yaw limits, the first obstruction and the actual hit.
    const velocity = w.player.velocity
    const lead = firing ? 0.12 : Math.min(0.42, distance / 190)
    const contest = this.state === 'power' && w.player.charge > 0.45
    madd(contest ? w.player.mouth : this.hero.chest, velocity, lead, this.lead)
    const wrench = this.hold.wrench
    if (wrench) {
      this.lead.x += dz * wrench
      this.lead.z -= dx * wrench
      this.lead.y += 0.24 * distance * Math.abs(wrench)
    }
    lerp3(aim.target, this.lead, firing && !wrench ? 0.028 : 0.19, aim.target)
    const pursuit = Math.atan2(dx + velocity.x * lead, -dz - velocity.z * lead)
    aim.yaw = this.state === 'power' ? pursuit : bearing
    aim.pitch = Math.atan2(p.mouth.y - aim.target.y, Math.max(1, distance))
    const age = w.tick - this.since
    let held = 0,
      heading = bearing,
      stride = 0
    if (p.launched) {
      aim.yaw = p.yaw
    } else if (this.state === 'hurl') {
      // Release earlier under pressure; a long, high or retreating shot
      // needs a full draw. The actual mass still determines launch speed.
      const retreat = velocity.x * Math.sin(bearing) - velocity.z * Math.cos(bearing)
      const range = distance + retreat + this.hero.chest.y - this.chest.y
      if (!this.hurl.active || this.hurl.load < clamp(range / 145, 0.64, 1)) held = Action.Clinch
    } else if (this.state === 'brace') {
      held = Action.Sprint
    } else if (this.state === 'power') {
      held = Action.Power
      const room = this.titan === 'caldera' ? 50 : 32
      heading += this.side * (1.15 + clamp((room - distance) / 12, 0, 1.3))
      stride = 0.48
      // Plant on a stable front. A jet that is already overrunning the
      // stance leaves too little time to set both feet: try to shear away.
      if (this.front.active && this.front.pressure > 0.72 && this.front.speed < 15 &&
          p.energy > 10 && this.cpu.poise.bearing > 0.4) {
        stride = 0
        held |= Action.Sprint
      }
    } else if (this.state === 'strike') {
      const chain = this.attack === Action.Combo
      const arsenal = this.cpu.pilot.arsenal
      // One committed link. A second claw or the jaw needs a fresh line
      // after recovery, not a held button chasing a target that dodged.
      if (age === Tactics.warning) {
        this.drive = pursuit
        if (chain) arsenal.chooseOpener(this.tactics.opener)
        held = this.attack
      }
      // The feet commit before the leading edge. Do not turn the root
      // through a planted heel or reverse a club to chase a sidestep.
      if (
        this.attack !== Action.Tail &&
        distance > 15 &&
        (!arsenal.active || arsenal.contactOffset < (chain ? -7 : -18))
      ) {
        heading = age < Tactics.warning ? pursuit : this.drive
        stride = chain ? 0.9 : 0.45
      }
    } else if (this.state === 'flank' || this.state === 'chase') {
      held = Action.Sprint
      stride = 1
      // Lead a crossing run, not an oncoming one. The intercept angle
      // depends on the quarry's sideways speed relative to our own sprint.
      const lateral = velocity.x * Math.cos(bearing) + velocity.z * Math.sin(bearing)
      heading = Math.abs(lateral) > 2
        ? bearing + Math.asin(clamp(lateral / TUNING[this.titan].sprint, -0.65, 0.65))
        : pursuit
      if (this.state === 'flank') heading = bearing + this.side * this.cut
    }
    // Pilot latches free movement axes until release. Counter-rotate the
    // stick as the quarry changes bearing without rotating the whole map.
    if ((!input.moveForward && !input.moveRight) || held & Action.Power) this.course = aim.yaw
    input.moveForward = stride * Math.cos(heading - this.course)
    input.moveRight = stride * Math.sin(heading - this.course)
    input.pressed = held & ~input.held
    input.released = input.held & ~held
    input.held = held
  }

  private collide(): void {
    const { hero, cpu } = this
    const a = hero.world.player,
      b = cpu.world.player
    const dx = b.position.x - a.position.x,
      dz = b.position.z - a.position.z
    if (hero.pilot.rig.brush.speed > cpu.pilot.rig.brush.speed) cpu.brush(hero)
    else hero.brush(cpu)
    if (dx * dx + dz * dz > 72 * 72) return
    // One manifold representative per pair of heavy cores. Arms and tails
    // have their own constrained sweep; never count every overlapping sphere.
    let overlap = 0
    let left: Volume | undefined, right: Volume | undefined
    for (const u of hero.core) {
      for (const v of cpu.core) {
        const x = v.center.x - u.center.x,
          y = v.center.y - u.center.y,
          z = v.center.z - u.center.z
        const r = u.radius + v.radius
        const d2 = x * x + y * y + z * z
        if (d2 >= r * r || x * dx + z * dz <= 0) continue
        const depth = r - Math.sqrt(d2)
        if (depth <= overlap) continue
        overlap = depth
        left = u
        right = v
      }
    }
    if (!left || !right) return
    const n = sub(right.center, left.center, this.normal)
    n.y = 0
    normalize(n, n)
    const at = lerp3(
      left.center,
      right.center,
      left.radius / (left.radius + right.radius),
      this.patch,
    )
    const root = dot(a.velocity, n) - dot(b.velocity, n)
    const local = dot(left.velocity, n) - dot(right.velocity, n)
    const approach = root + clamp((local - root) * 0.33, -4, 4)
    if (approach > 0 && this.w.tick >= this.nextClash) {
      const j = this.exchange.resolve(hero, cpu, left.bone, right.bone, at, n, approach, 1)
      if (approach > 6) {
        this.nextClash = this.w.tick + 26
        const work = 0.5 * j * (approach - 6)
        const impulse = this.exchange.impulse
        const heldA = hero.poise.hit(at, left.bone, impulse, -1 / hero.mass, b.position)
        const heldB = cpu.poise.hit(at, right.bone, impulse, 1 / cpu.mass, a.position)
        hero.pilot.injure(at, Math.min(38, work / (hero.mass * 2.8)) * (1 - heldA))
        cpu.pilot.injure(at, Math.min(38, work / (cpu.mass * 2.8)) * (1 - heldB))
        this.w.effects.shake(at, approach * 0.09)
        this.w.effects.sound('crash', at, 1.15, 0.68)
      }
    }
    this.exchange.separate(hero, cpu, n, overlap)
  }

  step(paired = false): void {
    const phase = this.w.run.phase
    if (phase === 'paused') return
    if (phase === 'playing') this.steer()
    else {
      const { input, run } = this.view
      input.held = input.pressed = input.released = input.moveRight = input.moveForward = 0
      run.phase = phase === 'defeat' && this.player.hp > 0 ? 'victory' : 'defeat'
    }
    const fall = this.player.launched ? -this.player.velocity.y : 0
    this.hurl.prepare(true)
    this.cpu.pilot.step(false, paired)
    if (paired || this.front.active) this.front.step(this.w, this.hero, this.cpu, paired)
    if (phase === 'playing') {
      // Don't wind up a new strike while the landing leg is still taking
      // the load. A stagger or a wall impact takes precedence below.
      if (fall > 0 && !this.player.launched)
        this.enter('recover', Math.round(clamp(fall * 3.6, 13, 24)))
      this.collide()
      this.hold.step()
      this.react()
    }
  }

  settle(): void {
    if (this.w.run.phase !== 'playing') return
    if (this.w.player.hp <= 0) this.w.run.phase = 'defeat'
    else if (this.player.hp <= 0) this.w.run.phase = 'victory'
    else return
    if (this.grappling) this.hold.release()
    this.enter(this.player.hp <= 0 ? 'fallen' : 'celebrate')
  }

  draw(frame: DrawFrame): void {
    const { pose } = this.cpu.pilot.rig
    pose.skin.pressure = this.grappling && neckPressure(this.hero.pilot.rig.pose, pose, this.hold, this.pressure)
      ? this.pressure : undefined
    this.cpu.pilot.draw(frame)
    this.front.draw(this.w, frame)
  }

  snapshot(benchmark = false) {
    const p = this.player
    return {
      id: this.id,
      titan: this.titan,
      maxHp: this.maxHp,
      player: {
        ...p,
        position: copy(p.position),
        mouth: copy(p.mouth),
        velocity: copy(p.velocity),
      },
      chest: copy(this.chest),
      state: this.state,
      hurl: benchmark ? undefined : this.hurl.snapshot(),
      front: benchmark ? undefined : this.front.snapshot(),
      attack: p.launched ? null : this.hurl.active ? 'hurl'
        : this.liveStroke() ? this.cpu.pilot.arsenal.active!.move
        : this.attack === Action.Power ? 'power' : null,
      tell: this.tell,
      footing: this.cpu.poise.label,
      playerFooting: this.hero.poise.label,
      wallTick: Number.isFinite(this.wallTick) ? this.wallTick : null,
      grip: this.grappling ? { load: this.hold.load, steer: this.hold.steer } : null,
      grabMiss: this.grabMiss,
      throwTick: Number.isFinite(this.throwTick) ? this.throwTick : null,
      since: this.since,
      until: this.until,
      nextPower: this.nextPower,
      hit: this.view.aim.hit.id === this.id ? PLAYER_ID : this.view.aim.hit.id,
    }
  }
}
