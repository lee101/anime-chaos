import type { FreightReach } from '../core/rail-stock'
import { Action, isDuel, MAX_ENERGY, STEP } from '../core/world'
import type { World } from '../core/world'
import type { Clinch } from './clinch'
import type { Counter } from './counter'
import { ROAR, type Arsenal, type Move, type Stroke } from './combat'
import type { Pose } from './pose'
import { Rake } from './rake'
import { Strikes, type Contact } from './strikes'

const CHAIN = ['left', 'right', 'bite'] as const
const SPECIALS = [Action.Roar, Action.Stomp, Action.Smash, Action.Tail] as const
const BUFFER = 9
const RESET = 90
const GRAB_RECOVERY = 210

// All comparisons are in whole simulation ticks, including a buffered press
// exactly on the boundary. The pose receives continuous units (seconds).
const MOVES: Record<Move, { action: Action; duration: number; contact: number; cooldown: number }> =
  {
    left: { action: Action.Combo, duration: 0.65, contact: 21, cooldown: 39 },
    right: { action: Action.Combo, duration: 0.65, contact: 21, cooldown: 39 },
    bite: { action: Action.Combo, duration: 1, contact: 30, cooldown: 60 },
    smash: { action: Action.Smash, duration: 1.42, contact: 45, cooldown: 180 },
    tail: { action: Action.Tail, duration: 1.55, contact: 36, cooldown: 240 },
    stomp: { action: Action.Stomp, duration: 1.45, contact: 51, cooldown: 300 },
    roar: { action: Action.Roar, duration: 1.65, contact: ROAR.contact, cooldown: 480 },
  }

const SPECIAL_MOVE = {
  [Action.Roar]: 'roar',
  [Action.Stomp]: 'stomp',
  [Action.Smash]: 'smash',
  [Action.Tail]: 'tail',
} as const

export class Melee implements Arsenal {
  private readonly strikes: Strikes
  private readonly stroke = { move: 'left' as Move, age: 0, duration: 0 }
  private readonly ready = new Float64Array(Action.Roar + 1)
  private readonly cooldown = new Uint16Array(Action.Roar + 1)
  private start = 0
  private contactTick = 0
  private free = 0
  private running = false
  private special: Move | 'clinch' | 'receive' | null = null
  private hook: 'reach' | 'receive' | 'hold' | 'release' | undefined
  private nextGrab = 0
  private specialUntil = 0
  private opener?: number
  private next = 0
  private taps = 0
  private lastCombo = -Infinity
  private previousPose: Pose | null = null
  private survey?: Rake
  private surveyed = -Infinity
  private hand = 0
  private offer?: FreightReach
  clinch?: Clinch
  counter?: Counter
  rake?: Rake

  constructor(private readonly world: World) {
    this.strikes = new Strikes(world)
  }

  get active(): Stroke | null {
    return this.running ? this.stroke : null
  }

  get contactOffset(): number {
    return this.running ? this.world.tick - this.contactTick : Infinity
  }

  get queued(): Action | undefined {
    if (this.special === 'clinch' || this.special === 'receive') return Action.Clinch
    return this.special ? MOVES[this.special].action : this.taps ? Action.Combo : undefined
  }

  // A CPU decision and its button press run on the same tick. Reuse that
  // exact patch. The player can still change the sight after a preview.
  surveyRake(): boolean {
    const rake = (this.survey ??= new Rake())
    if (this.surveyed !== this.world.tick) {
      this.surveyed = this.world.tick
      this.hand = rake.choose(this.world, MOVES.left.contact)
    }
    return rake.found
  }

  // At the end of a step, the car, footing and cover are in the state
  // that the next press will see. Never survey over a live rake: its edge
  // is steering a real finger onto the same station of the chosen shell.
  freightReach(): FreightReach | undefined {
    const { world: w, counter } = this
    const committed = this.reaching
    if (!committed) {
      if (this.running || this.special || w.tick < this.nextGrab || !this.raking ||
          counter?.windup || counter?.threat || w.player.power !== 'idle') return
      const rake = this.survey ??= new Rake()
      this.hand = rake.choose(w, MOVES.left.contact, true)
    }
    const rake = committed ? this.rake : this.survey
    const wagon = rake?.freightTarget
    if (!rake || !wagon?.alive) return
    const side = this.hand ? 1 : -1
    const current = this.offer
    if (current && current.wagon === wagon && current.side === side && current.committed === committed)
      return current
    return this.offer = { wagon, side, committed, edge: rake.edge }
  }

  get raking(): boolean {
    return this.hook ? !!this.rake : !this.clinch || this.clinch.distant
  }

  get reaching(): boolean {
    return this.hook === 'reach'
  }

  get bound(): boolean {
    return this.hook === 'hold'
  }

  get releasing(): boolean {
    return this.hook === 'release'
  }

  // Hooking a moving opponent spends the rake. Recovery resumes on
  // release, but the withdrawing edge can never score the same hit again.
  latch(): void {
    this.hook = 'hold'
    this.nextGrab = this.world.tick + GRAB_RECOVERY
    this.special = null
    this.taps = this.next = 0
  }

  letGo(): void {
    this.hook = 'release'
  }

  get recovery(): number {
    if (!this.running || this.bound || this.world.tick < this.contactTick) return 0
    return (this.world.tick - this.contactTick + 1) / (this.free - this.contactTick)
  }

  contact(id: number): Contact | undefined {
    return this.strikes.delivered(id)
  }

  get impact(): Contact | undefined {
    return this.strikes.impact
  }

  // A CPU opening is a choice of link, not an extra press. Leave it outside
  // the ordinary chain until a combo actually starts, past any timeout.
  chooseOpener(move: (typeof CHAIN)[number]): void {
    this.opener = CHAIN.indexOf(move)
  }

  // A fast aircraft can meet the back of a rising hand a few frames
  // before its palm reaches the intended target. Not the windup or return.
  get driving(): Move | undefined {
    if (!this.running || this.bound || this.releasing || this.hook === 'receive') return
    const move = this.stroke.move
    const offset = this.contactOffset
    if (offset >= -8 && offset <= (move === 'tail' ? 30 : 6)) return move
  }

  fraction(action: Action): number {
    if (action === Action.Clinch)
      return 1 - Math.max(0, this.nextGrab - this.world.tick) / GRAB_RECOVERY
    if (action === Action.Power) {
      const p = this.world.player
      if (p.power === 'charging') return p.charge
      if (p.power === 'channeling') return p.energy / MAX_ENERGY
      return Math.min(1, p.energy / 20)
    }
    const left = this.ready[action] - this.world.tick
    return left > 0 ? 1 - left / this.cooldown[action] : 1
  }

  private begin(move: Move): void {
    const tick = this.world.tick
    const { action, duration, contact, cooldown } = MOVES[move]
    this.ready[action] = tick + cooldown
    this.cooldown[action] = cooldown
    this.start = tick
    // Windup audio, driven limbs and swept impacts share this clock, even
    // when a buffered combo starts on the last move's recovery boundary.
    this.contactTick = tick + contact
    this.free = tick + Math.ceil(duration / STEP)
    this.running = true
    this.stroke.move = move
    this.stroke.duration = duration
    this.stroke.age = 0
    if (action === Action.Combo) {
      if (this.taps) this.taps--
      else this.lastCombo = tick // continuing a hold constitutes the next press
      this.next = (this.next + 1) % CHAIN.length
    } else {
      this.special = null
      this.taps = this.next = 0
    }
  }

  prepare(recoverUntil = 0): void {
    const { input, tick, run } = this.world
    if (run.phase === 'defeat' || run.phase === 'victory') {
      this.running = false
      this.hook = undefined
      this.rake = undefined
      this.special = null
      this.opener = undefined
      this.taps = this.next = 0
      return
    }
    if (this.bound || (this.hook === 'receive' && tick - this.start >= 16)) {
      // Hold a receiving arm just before the strike. Keep the load under
      // tension without repeated contact or a queued auto-swing.
      this.start++
      this.contactTick++
      this.free++
      return
    }
    if (tick >= this.free) {
      this.running = false
      this.hook = undefined
      this.rake = undefined
    }
    if (tick - this.lastCombo >= RESET) this.next = 0
    if (tick > this.specialUntil) this.special = null
    // A stagger breaks the chain; only the final nine ticks can hold input.
    const free = Math.max(this.free, recoverUntil)
    if (recoverUntil > tick + BUFFER) {
      this.special = null
      this.opener = undefined
      this.taps = this.next = 0
    }

    // Once the leading blow lands, the player can commit one follow-up.
    // A later available choice replaces it; no press extends a cooldown,
    // skips a recovery, repeats on hold, or banks a blow during the windup.
    const follow = this.running && tick >= this.contactTick && tick >= recoverUntil
    const accepts = follow || free <= tick + BUFFER
    let selected = false
    if (
      accepts &&
      input.pressed & Action.Clinch &&
      (run.phase === 'playing' || run.phase === 'roam') &&
      this.world.options.scene === 'play' &&
      (!isDuel(this.world.options.mode) || run.phase === 'playing') &&
      this.nextGrab <= tick + BUFFER
    ) {
      this.special = 'clinch'
      this.specialUntil = Math.max(free, tick + BUFFER)
      this.taps = 0
      selected = true
    } else if (input.pressed && accepts) {
      for (const action of SPECIALS) {
        if (input.pressed & action && this.ready[action] <= tick + BUFFER) {
          this.special = SPECIAL_MOVE[action]
          selected = true
          this.specialUntil = Math.max(free, tick + BUFFER)
          this.taps = 0
          break
        }
      }
    }
    if (!selected && input.pressed & Action.Combo && recoverUntil <= tick + BUFFER) {
      // Keep rapid chain clicks local to this combination. As with a
      // special, only a deliberate new press can change a queued choice.
      if (accepts) this.special = null
      if (this.next && (this.running || this.taps)) {
        this.taps = Math.min(CHAIN.length - this.next, this.taps + 1)
        this.lastCombo = tick
      } else if (accepts) {
        this.taps = 1
        this.lastCombo = tick
      }
    }

    if (!this.running && tick >= recoverUntil) {
      if (this.special === 'clinch' || this.special === 'receive') {
        if (tick >= this.nextGrab) {
          const waiting = this.special === 'receive'
          this.special = null
          if (this.counter?.windup) {
            if (input.held & Action.Clinch) {
              this.special = 'receive'
              this.specialUntil = tick + 1
            }
            return
          }
          if (waiting && !(input.held & Action.Clinch)) return
          if (this.counter?.open()) {
            this.rake = this.counter.grip
            this.next = this.counter.left ? 0 : 1
          } else if (waiting) {
            // The opponent dropped it or a sidestep changed the line.
            // Don't turn an anticipated catch into an unrelated wall rip.
            return
          } else if (this.raking && (this.surveyRake() || !this.clinch)) {
            this.rake = this.survey
            this.next = this.hand
          } else {
            const { player, aim } = this.world
            const dx = aim.target.x - player.position.x
            const dz = aim.target.z - player.position.z
            const side = dx * Math.cos(player.yaw) + dz * Math.sin(player.yaw)
            this.next = side > 2 ? 1 : 0
          }
          this.hook = this.counter?.engaged ? 'receive' : 'reach'
          this.begin(CHAIN[this.next])
        }
      } else if (this.special) {
        if (tick >= this.ready[MOVES[this.special].action]) this.begin(this.special)
      } else if (this.taps || input.held & Action.Combo) {
        this.next = this.opener ?? this.next
        this.opener = undefined
        this.begin(CHAIN[this.next])
      }
    }
    if (!this.running) return
    const age = tick - this.start
    this.stroke.age = age * STEP
    // Pilot projects the tail out of cover after resolve(). Read that solved
    // pose here, before the next animation overwrites its bone matrices.
    if (this.previousPose && !this.releasing)
      this.strikes.capture(this.previousPose, this.stroke.move, this.contactOffset)
  }

  resolve(pose: Pose): void {
    this.previousPose = pose
    if (!this.running || this.bound || this.releasing || this.hook === 'receive') return
    this.strikes.resolve(pose, this.stroke.move, this.contactOffset)
  }
}
