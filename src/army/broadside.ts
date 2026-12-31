import {
  add,
  clamp,
  copy,
  length,
  madd,
  raySphere,
  rotate,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import { Material, Shape } from '../core/scene'
import type { DrawFrame } from '../core/scene'
import { RayHit } from '../core/world'
import type { World } from '../core/world'
import type { Pilot } from '../sim/pilot'
import type { Unit } from './squad'

const LOAD = 96 // final high-current stage, ticks before the first discharge
const PITCH = 18 // ticks between bores in a sweep
const SPACING = 3.3 // metres between pulses across the mark
const BARREL = 5.6
const AMBER = 0xffa52a

function station(wave: number, index: number): number {
  return wave === 1 ? 5 - index : index
}

function guide(pass: number): number {
  return pass < 2.5 ? 0 : 1
}

// Share the finite bore geometry, never the trained gun or its hit record.
function rake(origin: V3, direction: V3, lock: V3, across: V3, wave: number, pass: number): number {
  const x = (pass - 2.5) * SPACING
  const y = wave === 0 ? x : wave === 1 ? -7 - x * 0.65 : 5 + x * 0.38
  madd(lock, across, x, direction)
  direction.y += y
  sub(direction, origin, direction)
  const distance = length(direction)
  scale(direction, 1 / Math.max(1e-8, distance), direction)
  // Range-gate the pulse just beyond the mark, not across the district.
  return distance + 12
}

// Each mount rakes its half of the beaten zone. Trace from the trunnion,
// not beyond the barrel: a wedged obstruction or the near nacelle counts.
class Mount {
  readonly foot = v3()
  readonly direction = v3()
  readonly muzzle = v3()
  readonly stop = new RayHit()
  range = 0
  reach = 0
  fired = -Infinity

  constructor(
    readonly end: number,
    readonly origin: V3,
  ) {}

  train(
    u: Unit,
    side: number,
    lift: number,
    lock: V3,
    across: V3,
    wave: number,
    pass: number,
  ): void {
    const { foot, origin, direction } = this
    set(foot, side * 12.3, 3.8, this.end * 24)
    set(origin, foot.x, foot.y + 2.9 * lift, foot.z)
    add(u.position, rotate(u.orientation, foot, foot), foot)
    add(u.position, rotate(u.orientation, origin, origin), origin)
    this.range = rake(origin, direction, lock, across, wave, pass)
    this.reach = BARREL * lift
    madd(origin, direction, this.reach, this.muzzle)
  }

  draw(frame: DrawFrame, u: Unit, lift: number, load: number, tick: number, guide: boolean): void {
    const { dynamic: out, lights } = frame
    const { origin: p, foot, muzzle: m, direction: d } = this
    const glow = load * (5.5 + 1.4 * Math.cos(tick * 0.23 + this.end))
    const recoil = 1 - smoothstep(0, 13, tick - this.fired)
    const metal = Material.Metal
    out.beamBetween(foot, p, 3.75, 0x3a474e, metal)
    out.shape(Shape.Ellipsoid, p.x, p.y, p.z, 4, 3.1 * lift, 4.5, 0xd6d8ce, metal, u.orientation)
    out.beamBetween(p, m, 1.48, 0x222e37, metal)
    // The charged sleeve recoils over the fixed guide rail, exposing its bore.
    for (let i = 0; i < 3; i++) {
      const a = (2.3 + i * 1.17 - recoil) * lift
      const b = a + 0.64 * lift
      out.beamBetween(
        madd(p, d, a, sleeve),
        madd(p, d, b, collar),
        2.15,
        i === 1 ? 0x645b53 : AMBER,
        metal,
        Shape.Cylinder,
        i === 1 ? 0 : glow,
      )
    }
    if (!load) return
    out.shape(
      Shape.Ellipsoid,
      m.x,
      m.y,
      m.z,
      1.6,
      1.6,
      1.6,
      0xffd978,
      metal,
      u.orientation,
      glow * 2,
    )
    lights.add(m.x, m.y, m.z, 12, AMBER, glow)
    if (guide && this.stop.distance > this.reach)
      frame.beams.add(m, this.stop.point, 0.22, AMBER, load * 1.8)
  }
}

const sleeve = v3(),
  collar = v3()

export class Broadside {
  mode: 'idle' | 'mark' | 'fire' = 'idle'
  readonly lock = v3()
  readonly cross = v3()
  readonly fore = v3()
  readonly aft = v3()
  started = 0
  fireAt = 0
  primaryEnd = 0
  noted = -1
  crossAt = 0
  crossEnd = 0
  expires = 0
  radius = 0
  primaryDanger = false
  crossDanger = false
  danger = false
  shots = 0
  hits = 0
  escaped = 0
  private readonly across = v3()
  private readonly transverse = v3()
  private readonly mounts = [new Mount(-1, this.fore), new Mount(1, this.aft)]
  private readonly probe = v3()
  private clearAt = -Infinity
  private crossClearAt = -Infinity
  private readonly flash = v3()
  private readonly end = v3()
  private readonly impact = {
    kind: 'kinetic' as const,
    source: 0,
    from: v3(),
    direction: v3(),
    falloff: 'flat' as const,
    radius: 0.32,
    amount: 148,
    playerLimit: 0,
    impulse: 76,
  }
  private side = 1
  private firstShot = 0
  private firstHit = 0
  private lift = 0
  private load = 0
  private guide = 0
  private fired = -Infinity

  mark(w: World, approach: V3, side: number, warning: number, duration: number): void {
    this.mode = 'mark'
    this.started = w.tick
    this.clearAt = this.crossClearAt = w.tick
    this.noted = -1
    this.fireAt = w.tick + warning
    const cycle = duration / 3
    // Retire each lane just after its last bore, not after the recovery.
    this.primaryEnd = this.fireAt + cycle + 5 * PITCH + 1
    this.crossAt = this.fireAt + 2 * cycle
    this.crossEnd = this.crossAt + 5 * PITCH + 1
    this.expires = this.fireAt + duration
    this.firstShot = this.shots
    this.firstHit = this.hits
    this.side = -side
    // Launch commits both opening rakes, including the return across the hips.
    copy(w.player.position, this.lock).y += 36
    set(this.across, -side * approach.z, 0, side * approach.x)
    this.radius = w.options.titan === 'caldera' ? 30 : 22
  }

  // While the fore gun fires, the aft officer takes one bearing on the
  // braking run. Full-speed release takes 1.5 s at constant deceleration.
  // The pilot can keep running or cut across that course after the call.
  private echo(w: World): void {
    const { position, velocity } = w.player
    const p = this.cross
    set(p, position.x + velocity.x * 0.75, position.y + 36, position.z + velocity.z * 0.75)
    const x = p.x - this.aft.x,
      z = p.z - this.aft.z
    const distance = Math.hypot(x, z)
    if (distance < 1) copy(this.across, this.transverse)
    else {
      // Sweep across the observed bearing, fore half first, even as the ship drifts.
      const sign = z * this.across.x - x * this.across.z < 0 ? -1 : 1
      set(this.transverse, (sign * z) / distance, 0, (-sign * x) / distance)
    }
    this.noted = w.tick
  }

  cease(): void {
    this.mode = 'idle'
    this.primaryDanger = this.crossDanger = this.danger = false
  }

  // The sprint prompt includes the approach to the mark. Running straight
  // up a gun line is not an escape. This envelope never resolves a hit.
  private exposed(at: V3, origin: V3, mark: V3): boolean {
    const dx = origin.x - mark.x,
      dz = origin.z - mark.z
    const x = at.x - mark.x,
      z = at.z - mark.z
    const t = clamp((x * dx + z * dz) / Math.max(1, dx * dx + dz * dz), 0, 1)
    const y = mark.y + t * (origin.y - mark.y) - at.y
    return y > -8 && y < 72 && (x - t * dx) ** 2 + (z - t * dz) ** 2 <= this.radius ** 2
  }

  // A clear pivot can leave a jaw or a knuckle in a later rake. Project
  // remaining pulses from today's trunnions through the current pose, without
  // relying on cover surviving. One station of clearance bridges the gaps
  // between pulses as the ship banks and the animal shifts its weight.
  private swept(
    { pilot, player }: World & { readonly pilot?: Pick<Pilot, 'volumes'> | null },
    age: number,
    cycle: number,
    echo: boolean,
  ): boolean {
    const mark = echo ? this.cross : this.lock
    const axis = echo ? this.transverse : this.across
    const limit = echo ? 3 : 2
    let checked = 0
    for (let wave = echo ? 2 : 0; wave < limit; wave++) {
      const first = Math.max(0, Math.ceil((age - wave * cycle) / PITCH))
      for (let index = first; index <= 5; index++) {
        const pass = station(wave, index)
        const gun = guide(pass)
        const { origin } = this.mounts[gun]
        // Only count an approach while that mount still has a pulse on this mark.
        if (!(checked & (1 << gun))) {
          if (this.exposed(player.position, origin, mark)) return true
          checked |= 1 << gun
        }
        if (!pilot) continue
        const range = rake(origin, this.probe, mark, axis, wave, pass)
        for (const { center, radius } of pilot.volumes) {
          if (raySphere(origin, this.probe, center, radius + SPACING, range) !== Infinity)
            return true
        }
      }
    }
    return false
  }

  private discharge(w: World, u: Unit, gun: Mount, first: boolean): void {
    const { stop, muzzle, direction } = gun
    if (stop.id === u.id || stop.distance <= gun.reach) return
    this.shots++
    this.fired = gun.fired = w.tick
    copy(muzzle, this.flash)
    copy(stop.point, this.end)
    const fx = w.effects
    fx.flash(muzzle, 0xffc04e, 21, 19, 0.14)
    fx.burst('smoke', muzzle, 0.36, direction)
    if (first) fx.sound('cannon', muzzle, 1.14, gun.end < 0 ? 0.82 : 0.94)
    if (stop.kind === 'miss') return
    const { point, normal } = stop
    if (stop.kind === 'water') {
      fx.burst('splash', point, 1.35, normal)
      fx.burst('steam', point, 0.75, normal)
      return
    }
    const direct = stop.kind === 'player'
    if (direct) this.hits++
    // Punch one exposed face. Even a thin return that fails in this wave
    // protects the animal behind it until a later shot finds the opening.
    const hit = this.impact
    hit.source = u.id
    hit.from = point
    hit.direction = direction
    hit.playerLimit = direct ? 66 : 0
    w.damage.enqueue(hit)
    fx.flash(point, 0xffbd59, 17, 18, 0.16)
    fx.burst('sparks', point, 1.25, normal)
    if (stop.kind === 'structure' || stop.kind === 'terrain') fx.burst('chips', point, 1, normal)
  }

  step(w: World, u: Unit): void {
    const tick = w.tick
    if (tick >= this.expires) {
      if (this.shots > this.firstShot && this.hits === this.firstHit) this.escaped++
      this.cease()
      return
    }
    const age = tick - this.fireAt
    if (age >= 0) this.mode = 'fire'
    this.lift = smoothstep(0, 54, tick - this.started) * smoothstep(0, 24, this.expires - tick)
    this.load = smoothstep(-LOAD, 0, age) * this.lift
    let direct = false

    // Hand off during the gap after the return rake. No extra discharges.
    const cycle = (this.expires - this.fireAt) / 3
    const wave = tick >= this.primaryEnd ? 2 : age >= cycle ? 1 : 0
    const elapsed = age - wave * cycle
    const index = clamp(elapsed / PITCH, 0, 5)
    const pass = station(wave, index)
    this.guide = tick < this.crossEnd ? guide(pass) : -1
    const release = elapsed >= 0 && elapsed <= 5 * PITCH && elapsed % PITCH === 0
    for (let i = 0; i < this.mounts.length; i++) {
      const gun = this.mounts[i]
      // Aft can train on the echo once fore takes over the return guide.
      const ready = wave === 1 && i === 1 && this.guide === 0
      const aim = ready ? 3 : clamp(pass, i * 3, i * 3 + 2)
      if (ready || wave === 2)
        gun.train(u, this.side, this.lift, this.cross, this.transverse, 2, aim)
      else gun.train(u, this.side, this.lift, this.lock, this.across, wave, aim)
      if (i !== this.guide) continue
      if (age === -LOAD) w.effects.sound('breaker', gun.origin, 1.22, 1)
      if (!this.load) continue
      w.raycast(gun, gun.stop)
      direct = release && gun.stop.kind === 'player'
      if (release) this.discharge(w, u, gun, index % 3 === 0)
    }
    // Both trunnions now have today's pose. The second fore pulse leaves
    // 222 ticks before the echo opens; no further course samples are taken.
    if (age === PITCH) this.echo(w)

    // Bridge a single pulse gap independently. Never keep an exhausted
    // lane hot or let a clear first mark mask an approaching second rake.
    const primary = tick < this.primaryEnd
    const cross = this.noted >= 0 && tick < this.crossEnd
    if (primary && (direct || this.swept(w, age, cycle, false))) this.clearAt = tick + PITCH
    if (cross && ((wave === 2 && direct) || this.swept(w, age, cycle, true)))
      this.crossClearAt = tick + PITCH
    this.primaryDanger = primary && tick < this.clearAt
    this.crossDanger = cross && tick < this.crossClearAt
    this.danger = this.primaryDanger || this.crossDanger
  }

  draw(frame: DrawFrame, u: Unit, tick: number): void {
    if (this.mode === 'idle' || !this.lift) return
    const heat = 1 - smoothstep(2, 10, tick - this.fired)
    for (let i = 0; i < this.mounts.length; i++)
      this.mounts[i].draw(frame, u, this.lift, this.load, tick, i === this.guide && !heat)
    if (heat) frame.beams.add(this.flash, this.end, 0.48 + 0.65 * heat, AMBER, 17 * heat)
  }
}
