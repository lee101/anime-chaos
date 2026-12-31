import { add, axisAngle, quat, quatMul, rotate, v3 } from '../core/math'
import type { Quat, V3 } from '../core/math'
import type { DrawFrame } from '../core/scene'
import type { BodyView, DamageCause, DamageReceiver, RaySource, World } from '../core/world'

export type UnitKind = 'police' | 'tank' | 'helicopter' | 'jet' | 'bastion'
export type Battery = 'west' | 'east' | 'repeater'
export type UnitMode =
  | 'converge'
  | 'stop'
  | 'aim'
  | 'pursue'
  | 'strafe'
  | 'launch'
  | 'orbit'
  | 'evade'
  | 'dive'
  | 'escape'
  | 'pass'
  | 'broadside'
  | 'fall'
  | 'scrap'
export const ARMOR = {
  police: { hp: 38, mass: 1.8, radius: 3 },
  tank: { hp: 235, mass: 46, radius: 7 },
  helicopter: { hp: 85, mass: 7.4, radius: 9 },
  jet: { hp: 64, mass: 14, radius: 10 },
  bastion: { hp: 2400, mass: 1450, radius: 50 },
} as const

const axle = v3(1, 0, 0)

// Allocated only on the carrier. Scars are fixed to the skin, never to an
// event (borrowed) or its instigator. The four nacelles articulate separately
// from the hull even though the targeting system groups them in pairs.
class CarrierScars {
  readonly motors = Array.from({ length: 4 }, (_, i) => ({
    pivot: v3((i < 2 ? -1 : 1) * (i & 1 ? 35.52 : 26.48), 0, 4),
    loss: 0,
    slip: 0,
  }))
  readonly sites = Array.from({ length: 40 }, () => ({
    at: v3(),
    face: quat(),
    motor: -1,
    damage: 0,
    struck: 0,
    hotUntil: 0,
    next: 0,
  }))
  count = 0

  // Shared by the fixed-step vent and the renderer. Local +Y points out
  // of the torn sheet; on a pod this rotates with the casing, not the fan.
  mount(u: Unit, index: number, point: V3, rotation: Quat): void {
    const site = this.sites[index]
    if (site.motor >= 0) {
      axisAngle(axle, 0.12 + 1.14 * u.flap, rotation)
      add(rotate(rotation, site.at, point), this.motors[site.motor].pivot, point)
      quatMul(rotation, site.face, rotation)
      quatMul(u.orientation, rotation, rotation)
      rotate(u.orientation, point, point)
    } else {
      quatMul(u.orientation, site.face, rotation)
      rotate(u.orientation, site.at, point)
    }
    add(point, u.position, point)
  }
}

// Near-body physics uses oriented hit volumes. Only broad-phase and radar
// see this sphere. Velocity, orientation and control surfaces live in one state.
export class Unit implements BodyView {
  readonly position = v3()
  readonly velocity = v3()
  readonly orientation = quat()
  readonly spin = v3()
  readonly radius: number
  readonly mass: number
  readonly maxHp: number
  hp: number
  yaw = 0
  pitch = 0 // positive nose up
  roll = 0 // positive port wing DOWN
  turret = 0 // relative yaw
  gun = 0 // relative elevation, positive up
  rotor = 0 // radians
  wheels = 0 // radians of travel
  throttle = 0
  flap = 0 // extension 0..1
  flash = 0 // seconds until muzzle flash ends
  hurt = 0 // seconds of localized damage tint
  mode: UnitMode = 'converge'
  entered = 0 // tick on entry
  cause: DamageCause | null = null
  readonly scars?: CarrierScars

  constructor(
    readonly kind: UnitKind,
    readonly id: number,
  ) {
    const a = ARMOR[kind]
    this.hp = this.maxHp = a.hp
    this.mass = a.mass
    this.radius = a.radius
    if (kind === 'bastion') this.scars = new CarrierScars()
  }
}

export interface Relay {
  readonly key: Battery
  readonly site: number // original building id
  readonly position: V3 // strike point at coil centre
  readonly hp: number
  readonly maxHp: number
}
export interface ArrayState {
  readonly relays: readonly Relay[]
  readonly tier: number // I, II, III, IV
  readonly requested: boolean // both down, tier IV
  down(unit: Unit): void // first loss only
}
export interface Seeker extends BodyView {
  readonly kind: 'missile'
  readonly heading: V3
  readonly locked: boolean
  readonly source: number
}
export interface Ordnance {
  readonly inbound: readonly Seeker[]
  launch(source: Unit, at: V3, direction: V3): void
}
export interface ResponseContext {
  readonly world: World
  readonly mission: ArrayState
  readonly rockets: Ordnance
  readonly units: readonly Unit[] // including active falling hulks
  // Manager owns registration and disposal, every brain owns its live movement.
  deploy(kind: UnitKind, at: Readonly<V3>, yaw: number): Unit
}
export interface CombatBody extends RaySource, DamageReceiver {
  nearby(center: Readonly<V3>, radius: number, visit: (item: BodyView) => void): void
  draw(frame: DrawFrame): void
}
