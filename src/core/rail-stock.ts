import type { Quat, V3 } from './math'
import type { Batch } from './scene'
import type { BodyView } from './world'

// Metric stock diagram. +Z points at the long hood, +Y up, X across.
// Origin at rail height midway between the two bogie pivots. The deck,
// lading and bogies have distinct skins and can part under load.
export const wheelRadius = 0.46
export const axleOffset = 0.88
export const deckTop = 1.24
export const gauge = 1.5
export const stock = {
  switcher: { length: 14.8, width: 3.08, pivot: 4.32, height: 4.54, mass: 78 },
  flat: { length: 13.6, width: 2.82, pivot: 4.5, height: 3.83, mass: 20 },
  tank: { length: 14, width: 3.04, pivot: 4.6, height: 4.72, mass: 23 },
} as const
export type RailType = keyof typeof stock

// Cargo is expressed relative to its own centre of mass. The centre is
// measured in the common stock diagram, the full size is the solid shell.
export interface Consignment {
  readonly skin: Batch
  readonly centre: V3
  readonly size: V3
  readonly mass: number
  readonly fuel: number // tonnes contained in mass
}

export interface WagonView extends BodyView {
  readonly kind: 'train'
  readonly role: RailType
  readonly load?: Consignment
  readonly freight: V3
  readonly rotation: Quat
  readonly axes: readonly V3[]
  readonly height: number
  readonly speed: number // m/s signed along the line
  readonly braking: number // fraction of full service
  readonly alive: boolean
  readonly attached: boolean // drawgear at the +Z end intact
  readonly fuel: number
}

// The next reach under the current sight, not an awarded pickup. A moving
// car can lose its bearing or leave the claw before the stroke lands.
export interface FreightReach {
  readonly wagon: WagonView
  readonly edge: V3
  readonly side: -1 | 1
  readonly committed: boolean
}

export interface CrossingState {
  readonly z: number
  readonly half: number
  readonly x: number
  readonly active: boolean
  readonly occupied: boolean
  readonly arm: number // fraction lowered, zero when raised
  readonly distance: number // signed distance from nearest arriving end, metres
}

export interface Railway {
  readonly cars: readonly WagonView[]
  readonly crossings: readonly CrossingState[]
}
