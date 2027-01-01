import type { Rig } from '../core/rig'
import type { V3 } from '../core/math'
import type { DrawFrame, ParticleQueue } from '../core/scene'
import { Action, type PlayerState, type Titan, type World } from '../core/world'
import type { Pose } from './pose'

export type Move = 'left' | 'right' | 'bite' | 'smash' | 'tail' | 'stomp' | 'roar'
export const ROAR = { contact: 24, radius: 60 } as const
export const MOVES: Record<Move, { action: Action; duration: number; contact: number; cooldown: number }> =
  {
    left: { action: Action.Combo, duration: 0.65, contact: 21, cooldown: 39 },
    right: { action: Action.Combo, duration: 0.65, contact: 21, cooldown: 39 },
    bite: { action: Action.Combo, duration: 1, contact: 30, cooldown: 60 },
    smash: { action: Action.Smash, duration: 1.42, contact: 45, cooldown: 180 },
    tail: { action: Action.Tail, duration: 1.55, contact: 36, cooldown: 240 },
    stomp: { action: Action.Stomp, duration: 1.45, contact: 51, cooldown: 300 },
    roar: { action: Action.Roar, duration: 1.65, contact: ROAR.contact, cooldown: 480 },
  }
export interface Stroke {
  readonly move: Move
  readonly age: number // seconds from start, zero on first tick
  readonly duration: number // includes recovery
}
export interface Animal {
  readonly pose: Pose
  readonly supports: readonly { readonly at: Readonly<V3>; readonly bearingWeight: number }[]
  readonly grounded: boolean
  readonly headYaw: number
  hit(side: number, strength: number): void
  step(
    world: World,
    turnRate: number,
    oldSpeed: number,
    stopRate: number,
    stroke: Stroke | null,
  ): void
}
export interface Species {
  new (rig: Rig, player: PlayerState): Animal
}
export interface Arsenal {
  readonly active: Stroke | null
  fraction(action: Action): number // 0 = fired now; 1 = off cooldown
}
export interface Weapon {
  prepare(blocked?: boolean): void
  bearing(headYaw: number): V3
  resolve(pose: Pose, headYaw: number, compression?: number): void
  draw(frame: DrawFrame, pose: Pose): void
}
export interface WeaponView {
  readonly world: World
  readonly pose: Pose
  readonly particles: ParticleQueue
  readonly axis: V3
  readonly firing: number // one-based tick of channel, zero otherwise
  readonly share: number // 0..1 last energy tick
  readonly wave: number // remembered charge while fading
  readonly glow: number // 0..1 over 0.18s decay
}
export interface Resonance {
  step(state: WeaponView): void
  draw(state: WeaponView, frame: DrawFrame): void
}
export const TUNING: Record<
  Titan,
  { cruise: number; sprint: number; mass: number; reach: number; charge: number; rgb: number }
> = {
  vesper: { cruise: 10.5, sprint: 19, mass: 24000, reach: 320, charge: 0.8, rgb: 0xff1811 },
  caldera: { cruise: 8.4, sprint: 15, mass: 41000, reach: 150, charge: 1, rgb: 0xff590e },
  nacre: { cruise: 11.55, sprint: 20, mass: 19000, reach: 240, charge: 1.2, rgb: 0x34e9ff },
}
