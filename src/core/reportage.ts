import type { V3 } from './math'
import type { Surface, Titan } from './world'

// The operator is a listener and a camera. Never insert a human into the
// game's weapon or scoring targets. Ground is the sole, not the lens.
export interface StreetMark {
  point: V3
  yaw: number
  pitch: number
}

export interface OperatorState {
  readonly position: V3
  readonly velocity: V3
  readonly eyeHeight: number
  readonly surface: Surface
  readonly depth: number // water above the sole, metres
  readonly stride: number // unwrapped radians, pi per foot plant
  readonly exertion: number // 0..1
  readonly crouch: number // 0..1, crouching braces the camera
  readonly shock: number // 0..1, decays after pressure or contact
}

export interface Finder {
  readonly zoom: number // optical magnification, 1 at the wide end
  readonly steady: number // 0..1, includes motion in the magnified view
}

export const assignments = ['portrait', 'power', 'impact'] as const
export type Assignment = (typeof assignments)[number]

// Mark an exposure from the submitted camera, not the titan's logical aim.
// Cropped or obstructed pictures still go on the roll, even if unscored.
export interface Review {
  category: Assignment | null
  points: number // 0..100 per assignment; only the best exposure counts
  caption: string
  advice?: string // Shutter feedback only; never replace a printed caption.
  subject?: Titan
  distance?: number
}

export interface Exposure extends Review {
  serial: number
  tick: number
  zoom: number
  width: number
  height: number
  url?: string // local full-resolution image, revoked when retired
  ready?: Promise<void>
}
