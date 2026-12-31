import { clamp, distanceSq } from '../core/math'
import type { V3 } from '../core/math'
import type { SoundCue } from '../core/world'
import { swashAt } from '../sim/swash'
import type { FrontCue } from './front-sound'
import type { RailClip } from './rail-foley'

export type Music = 'dawn' | 'breach' | 'pursuit' | 'bastion' | 'respite' | 'undertow'
// Distinct contacts, shared masters. Keep the decode manifest free of
// aliases: a car crash cannot consume the cooldown for a thrown body.
export const impacts = { landing: 'crash', wall: 'smash', slab: 'rubbleb', girder: 'rebar' } as const
export type Clip =
  | Exclude<SoundCue, keyof typeof impacts>
  | Music
  | RailClip
  | 'stepb'
  | 'stepc'
  | 'glassb'
  | 'rubbleb'
  | 'blastb'
  | 'clothb'
  | 'diveb'
  | 'divec'
  | 'jetb'
  | 'missileb'
  | 'missilec'
  | 'hurtb'
  | 'hurtc'

export const takes: Partial<Record<SoundCue, readonly Clip[]>> = {
  step: ['step', 'stepb', 'stepc'],
  blast: ['blast', 'blastb'],
  glass: ['glass', 'glassb'],
  rubble: ['rubble', 'rubbleb'],
  cloth: ['cloth', 'clothb'],
  dive: ['dive', 'diveb', 'divec'],
  jet: ['jet', 'jetb'],
  missile: ['missile', 'missileb', 'missilec'],
  hurt: ['hurt', 'hurtb', 'hurtc'],
}

export interface CueMix {
  gain: number
  priority: number
  limit: number
  interval: number
  scatter: number
  reflect: boolean
}

// Creative faders in dB on the mastered files. The same lane and polyphony
// budget apply to every take. Priorities: bed, detail, impact, combat, body,
// warning. Leave pre-timed sweeps and the pitched charge at the caller's rate.
function stage(
  db: number,
  priority = 0,
  limit = 1,
  interval = 1,
  scatter = 0,
  reflect = false,
): CueMix {
  return { gain: 10 ** (db / 20), priority, limit, interval, scatter, reflect }
}

const step = stage(-4, 4, 4, 0.13, 0.025, true)
const glass = stage(-7, 1, 3, 0.3, 0.066, true)
const rubble = stage(-8, 2, 3, 0.33, 0.075, true)
const blast = stage(-3, 2, 4, 0.18, 0.04, true)
// A squeezed bay and its return stroke use the same short air takes as
// fabric. Keep both on the city bus, but compete with chips as an onset.
const cloth = stage(-7.5, 2, 2, 0.6, 0.055, true)
// Retain the warning onset and tracked pitch arc, but leave room for the
// structural transients even when approach and bank overlap.
const jet = stage(-9, 3, 2, 0.55)
const dive = stage(-6, 5, 2, 0.8)
const missile = stage(-3.5, 5, 3, 0.14, 0.015)
const hurt = stage(-4, 4, 1, 0.75, 0.04, true)

// This is also the download manifest. Procedural sources are printed once
// per output device, not fetched or counted as decoded masters.
export const mix: Record<Exclude<Clip, 'crack' | 'snap' | RailClip | FrontCue>, CueMix> = {
  dawn: stage(-4),
  surf: stage(-17),
  step,
  breach: stage(-6),
  claw: stage(-4.5, 4, 2, 0.13, 0, true),
  charge: stage(-5, 4, 1, 0.06, 0, true),
  laser: stage(-6, 4, 1, 1, 0, true),
  flame: stage(-6, 4, 1, 1, 0, true),
  pull: stage(-3, 4, 2, 0.32, 0.02, true),
  smash: stage(-1, 4, 2, 0.21, 0.025, true),
  tail: stage(-1, 4, 1, 0.25, 0, true),
  bite: stage(-1, 4, 2, 0.18, 0.025, true),
  vesper: stage(-2, 4, 1, 1.3, 0.015, true),
  caldera: stage(-2, 4, 1, 1.3, 0.015, true),
  nacre: stage(-2, 4, 1, 1.3, 0.015, true),
  hurt,
  chitin: stage(-7.5, 4, 2, 0.16, 0.055, true),
  inhale: stage(-6, 4, 1, 1.9, 0.025, true),
  vent: stage(-6, 4, 1, 2, 0.03, true),
  pant: stage(-8.5, 4, 1, 1.65, 0.045, true),
  fountain: stage(-2, 4, 3, 0.15, 0.035, true),
  storm: stage(-14),
  thunder: stage(-5, 3, 2, 0.55),
  splash: stage(-4, 2, 3, 0.42, 0.045, true),
  waterline: stage(-6, 2, 1, 2.5, 0, true),
  plunge: stage(-5, 2, 1, 3.2, 0.035, true),
  backrush: stage(-6, 2, 1, 3.6, 0.03, true),
  chain: stage(-7, 2, 1, 1.6, 0.045, true),
  foghorn: stage(-11, 1, 1, 5.5, 0, true),
  blast,
  glass,
  stress: stage(-6, 2, 2, 1.45, 0.05, true),
  rebar: stage(-4, 3, 2, 1.35, 0.055, true),
  collapse: stage(-3, 3, 2, 1.4, 0.045, true),
  rubble,
  asphalt: stage(-6, 2, 2, 0.38, 0.05, true),
  scrape: stage(-6.5, 2, 1, 1.1, 0.045, true),
  fire: stage(-12, 1, 2, 2.8, 0.04),
  traffic: stage(-8, 1, 2, 1.1, 0.03),
  crash: stage(-5, 2, 3, 0.26, 0.06, true),
  skid: stage(-9, 1, 1, 1.7, 0.035),
  evac: stage(-8, 1, 2, 1.4, 0.05),
  cloth,
  // Soles and breaker are 8.3 and 2 dB below the -18.5 LUFS masters.
  soles: stage(-10.5 + 8.3, 1, 1, 0.95, 0.065),
  siren: stage(-12, 1, 2, 2.9),
  cannon: stage(-5, 3, 3, 0.22, 0.035, true),
  salvo: stage(-6, 3, 2, 0.49, 0.015, true),
  jet,
  dive,
  rotor: stage(-11, 2, 2, 0.6),
  missile,
  carrier: stage(-5, 5, 1, 1.7),
  breaker: stage(-2.5 + 2, 5, 1, 1.6),
  pursuit: stage(-6.5),
  bastion: stage(-6),
  respite: stage(-3),
  undertow: stage(-3),
  stepb: step,
  stepc: step,
  glassb: glass,
  rubbleb: rubble,
  blastb: blast,
  clothb: cloth,
  diveb: dive,
  divec: dive,
  jetb: jet,
  missileb: missile,
  missilec: missile,
  hurtb: hurt,
  hurtc: hurt,
}

export const cueMix: Record<SoundCue, CueMix> = {
  ...mix,
  snap: stage(-1, 4, 2, 0.08, 0.028, true),
  // Airborne even when the player is the contact point.
  crack: stage(-3, 3, 2, 0.55, 0, true),
  // Airborne even when the seam is pushed right back to a mouth. Packets
  // are paced by simulation ticks, not a second audio-clock cooldown. Leave
  // room for the ones still in flight to a distant street listener.
  lock: stage(-2.5, 3, 2, 0, 0, true),
  shear: stage(-4.5, 3, 8, 0),
  blowback: stage(-2, 3, 2, 0, 0, true),
  airhorn: stage(-4.5, 3, 1, 2.5, 0.012, true),
  wheelset: stage(-6, 2, 6, 0.052, 0.034),
  airbrake: stage(-5, 2, 1, 1.6, 0.05, true),
  landing: stage(-1.5, 4, 2, 0.22, 0, true),
  wall: stage(0, 4, 2, 0.18, 0, true),
  slab: stage(-1.8, 4, 2, 0.18, 0, true),
  girder: stage(0, 4, 2, 0.18, 0, true),
}

// The chase camera is on a long boom. Own-body sounds reach the player by
// contact; detached events travel all the way to the ear, including altitude.
// Feedback has already applied inverse distance gain before calling sound().
export class Propagation {
  direct = false
  delay = 0
  pan = 0
  front = 0
  bend = 0
  cutoff = 0
  metres = 0

  // The rim belongs to the street, not the headphones. Project its
  // signed angular offset onto the current head axis on every turn.
  bearing(loss: number, bend: number): number {
    return clamp(this.pan * (1 - 0.48 * loss) + this.front * bend, -0.94, 0.94)
  }

  locate(
    cue: SoundCue,
    at: Readonly<V3>,
    body: Readonly<V3> | null,
    ear: Readonly<V3>,
    yaw: number,
    coupled = false,
  ): void {
    this.direct =
      !!body &&
      (coupled ||
        // A released load competes with body hits, but is no longer in the claw.
        (cueMix[cue].priority === 4 && cue !== 'slab' && cue !== 'girder' && distanceSq(at, body) < 85 ** 2) ||
        ((cue === 'splash' || cue === 'asphalt' || cue === 'waterline' || cue === 'scrape') &&
          distanceSq(at, body) < 24 ** 2))
    const dx = at.x - ear.x,
      dy = at.y - ear.y,
      dz = at.z - ear.z
    const metres = Math.sqrt(dx * dx + dy * dy + dz * dz)
    this.metres = metres
    this.delay = this.direct ? 0 : metres / 343
    const c = Math.cos(yaw),
      s = Math.sin(yaw),
      radius = Math.max(12, metres)
    // The camera can be a hundred metres above the pavement. Keep slant
    // range for absorption and delay, but localise by azimuth. Near the
    // nadir, ease back toward centre rather than flipping across both ears.
    const near = body ? 12 : 4
    let side = (dx * c + dz * s) / Math.sqrt(dx * dx + dz * dz + 0.22 * dy * dy + near * near)
    if (this.direct && body) {
      // Nearby pads straddle the ground pivot. At an extended wrist or
      // raised jaw, the camera hears the airborne crack; a torso-relative
      // bearing there would throw a centred clinch into the far ear.
      const x = at.x - body.x,
        z = at.z - body.z
      const ground = x * x + z * z
      const local = (x * c + z * s) / Math.sqrt(ground + 16 ** 2)
      // A swing begins at the extended tip, not the eventual contact.
      // Let the near ear follow that pickup even above shoulder level.
      const conducted = cue === 'claw' || cue === 'tail' || cue === 'snap'
        ? 0.52
        : (cue === 'step' || cue === 'fountain' ? 0.88 : 0.64) /
          (1 + ground / 25 ** 2 + ((at.y - body.y) / 18) ** 2)
      side += (local - side) * conducted
    }
    this.pan = clamp(side * (1 + 0.74 * (1 - Math.abs(side))), -0.94, 0.94)
    // A source passing behind the listener loses presence, not its bass.
    this.front = (dx * s - dz * c) / radius
    const behind = Math.max(0, -this.front)
    this.cutoff = this.direct ? 19000 : 18000 / (1 + (metres / 210) ** 1.6 + behind * 1.4)
    if (!body || (cue !== 'waterline' && cue !== 'backrush')) return
    const flow = swashAt(cue, at, body, this.delay)
    if (!flow) return
    // Only move the sound image. Delay and the cover ray still refer to
    // the real emission point. Let the high wash open with the falling
    // head, then close down to the low rumble as the last flow subsides.
    const x = flow.x - ear.x,
      z = flow.z - ear.z
    const range = Math.sqrt(x * x + 0.22 * (flow.y - ear.y) ** 2 + z * z + 12 ** 2)
    this.pan = clamp((x * c + z * s) / range, -0.94, 0.94)
    const floor = cue === 'waterline' ? 90 : 850
    // Give a partly open lip some midrange before the full spray band.
    // A spent crest still closes to the same low register.
    this.cutoff = Math.min(this.cutoff, floor + flow.level * (6100 + 6400 * flow.level))
  }
}
