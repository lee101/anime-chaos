import { angleDelta, smoothstep } from '../core/math'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { Action, MAX_ENERGY, STEP } from '../core/world'
import type { World } from '../core/world'
import { MouthTrace } from './beam-trace'
import { TUNING } from './combat'
import type { Resonance, Weapon, WeaponView } from './combat'
import { Furnace } from './furnace'
import type { Pose } from './pose'
import { Tide } from './tide'

const REST_TICKS = Math.round(0.5 / STEP)
const COST = 20 * STEP
const EPSILON = 1e-8

// Prepare before the stance is solved; trace and spend after it. The final
// partial tick belongs to the current shot, even if no frame is drawn for it.
export abstract class PoweredWeapon implements Weapon {
  private readonly armTicks: number
  private readonly color: number
  private armed = 0
  private rest = 0
  firing = 0
  share = 0
  wave = 0
  glow = 0

  constructor(readonly world: World) {
    const tuning = TUNING[world.options.titan]
    this.armTicks = Math.round(tuning.charge / STEP)
    this.color = tuning.rgb
  }

  prepare(blocked = false): void {
    const { player: p, input, effects } = this.world
    const down = (input.held & Action.Power) !== 0 && p.hp > 0
    // A release and re-press can share one input sample. Melee cancels a
    // charge too, but cannot clear the physical release latch at exhaustion.
    if (!down || input.released & Action.Power || (blocked && p.power !== 'exhausted'))
      p.power = 'idle'
    if (down && !blocked && p.power === 'idle') {
      this.armed = this.firing = 0
      if (p.energy < 20 - EPSILON) p.power = 'exhausted'
      else {
        p.power = 'charging'
        effects.sound('charge', p.mouth)
      }
    }

    if (p.power === 'charging' || p.power === 'channeling') {
      this.rest = 0
      this.armed = Math.min(this.armTicks, this.armed + 1)
      p.charge = this.armed / this.armTicks
      // A rearward free look can demand half a revolution. Hold a full
      // charge without expenditure until the body turns into the neck's
      // aiming range. Once firing, the mouth trace limits any fast sweep.
      if (
        this.armed === this.armTicks &&
        p.power === 'charging' &&
        Math.abs(angleDelta(p.yaw, this.world.aim.yaw)) <= 0.58
      )
        p.power = 'channeling'
      this.wave = p.charge
      this.glow = smoothstep(0, 0.16, p.charge)
    } else {
      this.armed = 0
      p.charge = 0
      this.glow = Math.max(0, this.glow - STEP / 0.18)
      if (!this.glow) this.wave = 0
      if (++this.rest > REST_TICKS) p.energy = Math.min(MAX_ENERGY, p.energy + 18 * STEP)
    }
    const live = p.power === 'channeling'
    this.firing = live ? this.firing + 1 : 0
    this.share = live ? Math.min(1, p.energy / COST) : 0
  }

  protected abstract readonly trace: MouthTrace

  bearing(headYaw: number) {
    return this.trace.bearing(headYaw)
  }

  resolve(pose: Pose, headYaw: number, compression = 0): void {
    const { player: p, time } = this.world
    pose.skin.color = this.color
    pose.skin.charge = this.wave
    pose.skin.emissive = this.glow * (5 + 9 * this.wave + 1.1 * Math.sin(time * 25))
    // The opposed streams end in free air at their shared pressure
    // front. A blocked well must start a new pull, not detonate unseen
    // after continuing to count firing ticks behind the front.
    if (!compression) this.cast(pose, headYaw)
    if (this.share && this.world.spout && this.world.options.titan !== 'nacre') {
      const { aim, options, squall } = this.world
      squall?.heat(p.mouth, aim.hit.point, this.share * (options.titan === 'caldera' ? 0.73 : 0.49))
    }
    if (!this.firing || this.world.options.mode === 'sandbox') return
    p.energy -= COST * (compression || 1)
    if (compression) this.firing = 0
    if (p.energy < EPSILON) {
      p.energy = p.charge = 0
      p.power = 'exhausted'
    }
  }

  protected abstract cast(pose: Pose, headYaw: number): void
  abstract draw(frame: DrawFrame, pose: Pose): void
}

// Borrow this controller directly as the read-only view. Neither the pose nor
// the mutable ray result is a snapshot for an effect to retain across steps.
export class Channel extends PoweredWeapon implements WeaponView {
  protected readonly trace: MouthTrace
  private readonly effect: Resonance
  readonly axis
  pose!: Pose

  constructor(
    world: World,
    readonly particles: ParticleQueue,
  ) {
    super(world)
    this.trace = new MouthTrace(world)
    this.axis = this.trace.axis
    this.effect = world.options.titan === 'caldera' ? new Furnace() : new Tide()
  }

  protected override cast(pose: Pose, headYaw: number): void {
    this.pose = pose
    this.trace.cast(headYaw)
    this.effect.step(this)
  }

  override draw(frame: DrawFrame, pose: Pose): void {
    // The intact seed can be drawn before the first simulation tick.
    this.pose = pose
    this.effect.draw(this, frame)
  }
}
