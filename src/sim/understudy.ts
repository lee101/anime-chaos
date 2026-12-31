import { angleDelta, clamp, copy, lerp3, madd, normalize, set, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import { Action, PLAYER_ID, RayHit, STEP } from '../core/world'
import type { Slice } from '../play/slice'
import { TUNING } from './combat'
import { Tactics } from './tactics'

// Operate the first controller, not a second Rival. In particular the player
// has a normal three-link combination, grapple, receive and release edges.
// None of these decisions depend on the photographer's position or framing.
export class Understudy {
  private readonly tactics = new Tactics()
  private readonly ray = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID, ignoreDebris: false }
  private readonly wall = new RayHit()
  private readonly lead = v3()
  private readonly focus = v3()
  private side: number
  private held = 0
  private walking = false
  private course = 0
  private survey = 0
  private turn = 0
  private obstruction = Infinity
  private nextGrip = 0
  private nextPower = 0
  private volley = 0
  private lost = 0
  private brace = 0
  private nextBlock = 0
  private nextRake = 0
  private drive = 0
  private links = 0
  private peel = 0
  private throwSide = 0

  constructor(private readonly w: Slice) {
    this.side = w.options.seed & 1 ? -1 : 1
    copy(w.rival!.chest, this.focus)
  }

  // Pilot latches the axes on stick deflection, except under power. Use our
  // own previous buttons: the operator may have pressed any keys this tick.
  private press(held: number, stride = 0, heading = 0): void {
    const { input, aim } = this.w
    if (!this.walking || held & Action.Power) this.course = aim.yaw
    this.walking = !!stride
    input.moveForward = stride ? stride * Math.cos(heading - this.course) : 0
    input.moveRight = stride ? stride * Math.sin(heading - this.course) : 0
    input.lookYaw = input.lookPitch = 0
    input.pressed = held & ~this.held
    input.released = this.held & ~held
    input.held = this.held = held
  }

  private room(from: V3, yaw: number, range: number): number {
    const ray = this.ray
    set(ray.origin, from.x, from.y + 14, from.z)
    set(ray.direction, Math.sin(yaw), 0, -Math.cos(yaw))
    ray.range = range
    return this.w.raycast(ray, this.wall, 'architecture') ? this.wall.distance : Infinity
  }

  // Take a stride around a corner, not a frame-by-frame zigzag. Probe real
  // bearings again as the fight opens up a passage through the block.
  private approach(bearing: number, gap: number, heavy: boolean): void {
    const { tick, player: p, rival } = this.w
    if (tick < this.survey) return
    this.survey = tick + 12
    const range = Math.min(heavy ? 50 : 40, gap)
    const d = this.obstruction = this.room(p.position, bearing, range)
    const cutting = tick < this.peel || rival!.player.power === 'channeling'
    this.turn = 0
    if (d === Infinity && !cutting) return
    const turn = tick < this.peel ? 1.45 : d < range ? 0.95 : heavy ? 0.32 : 0.63
    const left = this.room(p.position, bearing - turn, range)
    const right = this.room(p.position, bearing + turn, range)
    if (left > right + 5) this.side = -1
    if (right > left + 5) this.side = 1
    if (Math.max(left, right) > Math.min(d + 5, range * 0.6)) this.turn = turn * this.side
  }

  private channel(gap: number, bearing: number, hit: boolean): boolean {
    const { player: p, options, tick, circuit } = this.w
    const heavy = options.titan === 'caldera'
    const gravity = options.titan === 'nacre'
    const crowded = gap < (heavy ? 59 : 41)
    if (this.held & Action.Power) {
      const front = this.w.rival!.front
      if (front.active && p.power === 'channeling') {
        const brace = p.energy > 12 && front.pressure > 0.14
        this.press(brace ? Action.Power | Action.Sprint : Action.Power)
        return true
      }
      if (p.power === 'channeling') {
        this.volley++
        this.lost = hit ? 0 : this.lost + 1
      }
      // Complete the last stroke of the well before releasing it. A blocked
      // or crowded mouth is a reason to close in, not to hold forever.
      const spent = gravity
        ? this.volley >= 102 || (this.volley === 42 && (crowded || !hit))
        : this.volley >= 114 || this.lost > 34 || (crowded && this.volley >= 45)
      if ((spent && !(circuit?.armed && circuit.recipient === PLAYER_ID)) ||
          p.power === 'exhausted' || (p.charge === 1 && p.power === 'charging')) {
        this.nextPower = tick + 190
        return false
      }
    } else {
      const tune = TUNING[options.titan]
      const breach = this.w.aim.hit.kind === 'structure' && this.w.aim.hit.distance < gap
      if (tick < this.nextPower || p.energy < 38 || gap > tune.reach + (heavy ? 22 : 0) ||
          (!hit && !breach) || Math.abs(angleDelta(p.yaw, bearing)) > 0.55) return false
      if (crowded && !hit) return false
      this.volley = this.lost = this.links = 0
    }
    const close = gap > 92 && this.obstruction > 30
    const turn = crowded ? 2.48 : this.obstruction < 30 ? 1.22 : close ? 0.18 : 0.34
    this.press(close ? Action.Power | Action.Sprint : Action.Power,
      close || crowded ? 1 : 0.83, bearing + turn * this.side)
    return true
  }

  steer(): void {
    const { w } = this
    const { player: p, aim, tick } = w
    if (w.run.phase !== 'playing') return this.press(0)
    const r = w.rival!, q = r.player, h = w.hurl!
    const { hero, cpu, hold } = r
    const { arsenal: a } = hero.pilot
    const heavy = w.options.titan === 'caldera'
    const dx = q.position.x - p.position.x, dz = q.position.z - p.position.z
    const gap = Math.hypot(dx, dz)
    const bearing = Math.atan2(dx, -dz)
    const error = Math.abs(angleDelta(p.yaw, bearing))
    const sin = Math.sin(bearing), cos = Math.cos(bearing)
    const closing = (p.velocity.x - q.velocity.x) * sin - (p.velocity.z - q.velocity.z) * cos
    const crossing = q.velocity.x * cos + q.velocity.z * sin
    const pursuit = bearing + Math.asin(clamp(crossing / TUNING[w.options.titan].sprint, -0.54, 0.54))
    const shot = aim.hit.kind === 'player'
    const live = p.power === 'channeling'
    madd(r.outlet ?? r.chest, q.velocity, live ? 0.16 : Math.min(0.35, gap / 220), this.lead)
    lerp3(this.focus, this.lead, live ? 0.07 : 0.18, this.focus)
    const x = this.focus.x - p.position.x, z = this.focus.z - p.position.z
    aim.yaw = Math.atan2(x, -z)
    aim.pitch = Math.atan2(p.mouth.y - this.focus.y, Math.hypot(x, z))
    // Pick from the jaw, never through the sideline camera's cutaway. The
    // new pose and the emitter's traverse limits still get the final say.
    const ray = this.ray
    copy(p.mouth, ray.origin)
    normalize(sub(this.focus, ray.origin, ray.direction), ray.direction)
    ray.range = TUNING[w.options.titan].reach
    ray.ignoreDebris = w.options.titan === 'nacre' || (w.options.titan === 'vesper' && !!p.charge)
    aim.targetFound = w.raycast(ray, this.wall)
    copy(this.wall.point, aim.target)
    aim.obstructed = aim.targetFound && this.wall.kind !== 'player'

    if (p.launched || hero.poise.staggered) {
      if (this.held & Action.Power) this.nextPower = tick + 78
      return this.press(0)
    }
    if (hold.active) {
      // Turn the belt under the captured shoulder. A heavier captive can
      // pry the wrist open on the outside of a wide arc; shorten the turn
      // and release before the hand runs out of travel.
      const loaded = cpu.mass > hero.mass
      if (hold.age === 1) {
        const left = this.room(q.position, bearing - 0.9, 39)
        const right = this.room(q.position, bearing + 0.9, 39)
        const turn = loaded ? 0.52 : 0.84
        this.throwSide = left === right ? this.side * 0.45 : left < right ? -turn : turn
      }
      const attack = cpu.pilot.arsenal.active
      const hurry = attack && attack.age > 0.13 && cpu.pilot.arsenal.contactOffset < 0
      this.press(hold.age < (hurry ? 23 : loaded ? 29 : 32) ? Action.Clinch : 0)
      w.input.moveRight = this.throwSide
      return
    }
    if (h.active) {
      const snap = h.returning && gap < 150 && error < 0.4
      const draw = snap ? tick - h.catchTick < 6 : h.load < clamp((gap - closing) / 137, 0.68, 1)
      return this.press(!h.winding && draw ? Action.Clinch : 0)
    }
    if (h.receiving) return this.press(Action.Clinch)
    if (a.active) {
      const reaching = a.reaching
      if (reaching && a.rake) return this.press(Action.Clinch)
      const press = a.active.move === 'left' || a.active.move === 'right'
      const run = press && a.contactOffset < 0 && gap > 29
      return this.press((reaching ? Action.Clinch : 0) | (run ? Action.Sprint : 0),
        run ? 1 : 0, this.drive)
    }

    // A visible lift gives time to brake, but no incoming line exists until
    // the object leaves the claw. Allow a reaction beat, then use the same
    // ballistic reach test and real button edge as a human receiver.
    const opponent = cpu.pilot.arsenal
    if (gap > 81 && tick >= this.nextRake && a.fraction(Action.Clinch) === 1) {
      const lift = opponent.reaching && opponent.rake && opponent.active!.age > 0.14
      if (lift || (r.hurl.active && r.hurl.mass < hero.mass * 0.0034)) {
        if (this.held & Action.Power) this.nextPower = tick + 45
        return this.press(Action.Sprint)
      }
      if (h.threat) {
        if (tick - r.hurl.throwTick < 11) return this.press(Action.Sprint)
        if (h.incoming) {
          this.nextRake = tick + 420
          return this.press(Action.Clinch)
        }
      }
    }
    if (this.held & Action.Power && this.channel(gap, bearing, shot)) return
    if (tick < this.brace) return this.press(Action.Sprint)
    const incoming = gap < 80 && error < 0.86 ? this.tactics.threat(hero, cpu) : 0
    if (incoming && tick >= this.nextBlock && hero.poise.bearing > 0.5 &&
        Math.hypot(p.velocity.x, p.velocity.z) < 3 + incoming * STEP * 6) {
      this.brace = tick + incoming + 5
      this.nextBlock = this.brace + 78
      return this.press(Action.Sprint)
    }

    this.approach(bearing, gap, heavy)
    const clear = this.obstruction === Infinity
    const near = gap - Math.max(0, closing) * 0.45 < (heavy ? 60 : 52)
    const ready = tick >= this.nextGrip && a.fraction(Action.Clinch) === 1
    if (ready && tick >= this.nextRake && error < 0.51 && !near && gap - closing * 1.8 > 88 &&
        gap < 205 && (heavy || gap > 125 || !clear) && a.raking) {
      this.nextGrip = tick + 42
      if (a.surveyRake()) {
        this.nextRake = tick + 420
        this.links = 0
        return this.press(Action.Clinch)
      }
    }
    if (ready && near && clear && error < 0.48 && !q.launched && !a.raking &&
        cpu.poise.guard < 0.45 && hero.poise.bearing > 0.35) {
      const range = Math.hypot(x, z) - closing * 0.35
      const reach = w.options.titan === 'vesper' ? 39 : 46
      if (hold.inReach() || (closing > 5 && range < reach && range > 21)) {
        this.nextGrip = tick + 111
        this.drive = pursuit
        this.links = 0
        return this.press(Action.Clinch | Action.Sprint, 1, this.drive)
      }
    }

    const charging = q.power === 'charging' && q.charge > 0.21
    if (near && clear && (charging || cpu.poise.guard > 0.62) &&
        a.fraction(Action.Roar) === 1 && Math.hypot(x, z) < 53 && error < 0.85)
      return this.press(Action.Roar)
    if (!(this.held & Action.Power) && tick >= 22 && (!near || (shot && this.links >= 2) || !clear) &&
        (gap - closing * 1.2 > 56 || !clear || this.links >= 2) && this.channel(gap, bearing, shot)) return

    if (!clear && this.obstruction < (heavy ? 36 : 29) && error < 0.48 &&
        (!this.turn || heavy) && a.fraction(Action.Smash) === 1)
      return this.press(Action.Smash)
    if (near && clear && (tick >= this.peel || error > 1.4)) {
      const attack = this.tactics.select(hero, cpu, gap, bearing)
      if (attack) {
        this.drive = pursuit
        this.links = attack === Action.Combo ? this.links + 1 : 0
        if (this.links >= 3 || attack === Action.Tail) {
          this.peel = tick + 122
          this.side *= -1
          this.links = 0
        }
        return this.press(attack, attack === Action.Combo ? 1 : 0, this.drive)
      }
    }
    // A neutral stick lets the locked Pilot replant toward the other titan.
    // Don't keep driving away on the old foot while the head turns back.
    if (error > 0.86 && tick >= this.peel) return this.press(0)
    return this.press(Action.Sprint, 1, this.turn ? bearing + this.turn : pursuit)
  }
}
