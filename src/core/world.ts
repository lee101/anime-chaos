import type { Quat, V3 } from './math'
import type { Railway } from './rail-stock'
import type { Batch, GpuStats } from './scene'
import type { Spout } from './squall'

// Metres, tonnes, seconds; world yaw turns from -Z towards +X. Tick 0 is the intact seed.
export const STEP = 1 / 60
export const GRAVITY = 9.81
export const PLAYER_ID = 1
export const TERRAIN_ID = 0
export const MAX_HP = 1000
export const MAX_ENERGY = 100
export const BAY = 6
export const STOREY = 3.4
export const FLOOR_MASS_PER_M2 = 0.76

export type Titan = 'vesper' | 'caldera' | 'nacre'
export type District = 'lido' | 'sable' | 'crown'
export type Light = 'afternoon' | 'sunset' | 'night' | 'storm'
export type Scene =
  | 'play'
  | 'slice'
  | 'tower'
  | 'beam'
  | 'stride'
  | 'moves'
  | 'stomp'
  | 'jet'
  | 'carrier'
  | 'peak'
  | 'surge'
  | 'span'
  | 'view'
export type Vantage = 'chase' | 'profile' | 'street' | 'overhead'
export type GameMode = 'rampage' | 'battle' | 'sandbox' | 'dispatch'

export function isDuel(mode: GameMode | undefined): boolean {
  return mode === 'battle' || mode === 'dispatch'
}

export interface SceneOptions {
  readonly seed: number
  readonly scene: Scene
  readonly titan: Titan
  readonly district: District
  readonly light: Light
  readonly vantage?: Vantage
  readonly districtView?: boolean
  readonly mode?: GameMode
  readonly rival?: Titan
}

export const DEFAULT_SCENE: SceneOptions = {
  seed: 613,
  scene: 'slice',
  titan: 'vesper',
  district: 'lido',
  light: 'afternoon',
}

export enum Action {
  Sprint = 1 << 0,
  Combo = 1 << 1,
  Power = 1 << 2,
  Smash = 1 << 3,
  Tail = 1 << 4,
  Stomp = 1 << 5,
  Roar = 1 << 6,
  Watch = 1 << 7,
  Clinch = 1 << 8,
}

// One replay sample per tick. Camera-relative unit disc; look deltas in radians,
// positive right/down. Edges are latched even for a press + release between ticks.
export interface InputFrame {
  moveRight: number
  moveForward: number
  lookYaw: number
  lookPitch: number
  held: number
  pressed: number
  released: number
}

export interface PlayerState {
  position: V3 // ground pivot, not the animated pelvis
  velocity: V3
  yaw: number
  mouth: V3
  hp: number
  energy: number
  power: 'idle' | 'charging' | 'channeling' | 'exhausted'
  charge: number // 0..1
  breath?: number // signed rib expansion; one unit is a resting inspiration
  breathHeld?: boolean // suppress audible flow while the throat is occupied
  deflection?: V3 // occupied mouth's transient angular recoil, world radians
  launched?: boolean // loaded throw: the gait catches the first real bearing on descent
}

// Logical aim, before any presentation-only shake. Pick target past the camera
// cutaway, then trace from the animated mouth against all real collision shapes.
export interface Aim {
  yaw: number
  pitch: number
  target: V3
  targetFound: boolean // false for a free direction without a surface under the reticle
  hit: RayHit
  obstructed: boolean
}

export interface RunState {
  phase: 'playing' | 'paused' | 'defeat' | 'victory' | 'roam'
  score: number
  threat: number // accumulated points, not the tier
}

export interface FrameStats {
  intervalMs: number
  simulationMs: number
  submitMs: number
  gpu: GpuStats | null
  awakeBodies: number
  contacts: number
  pendingDamage: number
}

// IDs remain unique for a run. Part IDs are local to an entity; e.g. tile,
// engine or limb. Neither array slots nor render instance indices are IDs.
export type EntityId = number
export type BodyKind =
  | 'player'
  | 'structure'
  | 'debris'
  | 'prop'
  | 'car'
  | 'train'
  | 'boat'
  | 'police'
  | 'tank'
  | 'helicopter'
  | 'jet'
  | 'missile'
  | 'bastion'
export type HitKind = BodyKind | 'terrain' | 'water'

export interface Ray {
  readonly origin: Readonly<V3>
  readonly direction: Readonly<V3> // unit vector; distance and range in metres
  readonly range: number
  readonly ignore?: EntityId
  readonly ignoreDebris?: boolean // skip loose fragments on a penetration trace; range still applies
}

export class RayHit {
  // Inertia at the hit, without retaining a whole mutable compound or
  // searching the debris field again to exchange momentum with one body.
  mass = Infinity
  readonly velocity: V3 = { x: 0, y: 0, z: 0 }
  readonly center: V3 = { x: 0, y: 0, z: 0 }
  id: EntityId = -1
  part = -1
  kind: HitKind | 'miss' = 'miss'
  // True on the moving part of a committed blow, not the rest of the body.
  striking = false
  distance = Infinity
  readonly point: V3 = { x: 0, y: 0, z: 0 }
  readonly normal: V3 = { x: 0, y: 0, z: 0 }
}

export interface RaySource {
  // Offer actual occupied shapes via recordHit; never reset the shared nearest hit.
  trace(ray: Ray, nearest: RayHit): void
}

export interface BodyView {
  readonly id: EntityId
  readonly kind: BodyKind
  readonly position: Readonly<V3>
  readonly velocity: Readonly<V3>
  readonly radius: number // enclosing sphere, broad phase only
  readonly mass: number
  // Current world-axis half-spans for moving civil works in a fairway.
  readonly clearanceBox?: Readonly<V3>
}

export interface Queries {
  // Architecture retains the complete building and terrain (including water)
  // hit order after the swept volume has ruled out moving actors and debris.
  raycast(ray: Ray, out: RayHit, group?: 'architecture'): boolean
  // Stable order, once per overlapping bounding sphere, including sleeping bodies.
  // Roadside omits player and traffic; wayside also omits structures and rubble.
  // Views are borrowed for the callback; send forces through damage, never mutate here.
  nearby(
    center: Readonly<V3>,
    radius: number,
    visit: (body: BodyView) => void,
    group?: 'wreckage' | 'targets' | 'solids' | 'roadside' | 'wayside',
  ): void
}

export type Architecture =
  | 'hotel'
  | 'office'
  | 'condo'
  | 'garage'
  | 'plant'
  | 'silo'
  | 'hall'
  | 'spire'
  | 'bridge'
  | 'station'
  | 'gantry'

export interface BuildingSpec {
  readonly id: EntityId
  readonly x: number // footprint centre
  readonly z: number
  readonly baseY: number
  readonly yaw: number
  readonly baysX: number
  readonly baysZ: number
  readonly floors: number
  readonly style?: Architecture
  readonly district?: District
  readonly objective?: 'west' | 'east' | 'repeater'
}

export interface Structures {
  readonly buildings: readonly BuildingSpec[]
  // Highest occupied support at/below ceiling, including released slabs; -Infinity if none.
  supportHeight(x: number, z: number, ceiling: number): number
  // Falling pieces cannot bear loads. If requested, identify the actual
  // rooted or settled receiver of a subsequent vertical impact.
  bearingHeight(x: number, z: number, ceiling: number, out?: { bearingId: number }): number
  // Detached original floor area / initial area, not a building health bar.
  detachedFraction(id: EntityId): number
}

export type Surface = 'road' | 'concrete' | 'earth' | 'sand' | 'rubble'

export interface Terrain {
  height(x: number, z: number): number // solid ground, including craters and settled fines
  surface(x: number, z: number): Surface
  water(x: number, z: number): number // undisturbed datum, -Infinity outside the basin
  // Signed transfer of settled fines in tonnes. Returns actual signed mass moved.
  transferRubble(x: number, z: number, tonnes: number): number
}

// One physical surface, shared by the ray, body and rendering paths. The
// damp film left behind by a retreating column never provides buoyancy.
export interface WetSample {
  level: number
  depth: number
  vx: number
  vz: number
  rise: number
  foam: number
  damp: number
  source: EntityId
  instigator: EntityId
}

export function wetSample(): WetSample {
  return {
    level: -Infinity,
    depth: 0,
    vx: 0,
    vz: 0,
    rise: 0,
    foam: 0,
    damp: 0,
    source: 0,
    instigator: 0,
  }
}

export interface Hydraulics extends RaySource {
  readonly active: boolean
  readonly high: number
  // False on unmodified ground or water. Do not retain a previous sample
  // on false; at a drained column true with level = -Infinity is possible.
  sample(x: number, z: number, out: WetSample): boolean
  level(x: number, z: number): number
  film(x: number, z: number): number
  // Receipts are positive work in kJ, never a request for damage.
  plunge(
    x: number,
    z: number,
    radius: number,
    speed: number,
    lost: number,
    source: EntityId,
    instigator: EntityId,
  ): number
  drawIn(x: number, z: number, strength: number, source: EntityId): number
  // Accepted fraction of impulse to a body (kN·s). Its opposite has
  // already been debited. Work includes rotational kinetic energy.
  exchange(x: number, z: number, jx: number, jz: number, work: number): number
}

export function waterLevel(world: World, x: number, z: number): number {
  return world.hydraulics?.level(x, z) ?? world.terrain.water(x, z)
}

export type DamageKind = 'kinetic' | 'beam' | 'thermal' | 'implosion' | 'blast' | 'roar'
export type Falloff = 'flat' | 'linear' | 'quadratic'

// Retain these two numbers on detached masses, fires and disabled aircraft.
// Their later impacts have a new source but preserve the original instigator.
export interface DamageCause {
  readonly id: number // event sequence number, not entity ID
  readonly instigator: EntityId
}

export interface DamageRequest {
  readonly kind: DamageKind
  readonly source: EntityId
  readonly instigator?: EntityId // root only; defaults to source
  readonly from: Readonly<V3>
  readonly to?: Readonly<V3> | undefined // absent = sphere; otherwise swept sphere
  readonly radius: number
  readonly endRadius?: number // linear taper, default radius
  readonly amount: number // peak damage this tick, once per target, not per contact
  readonly playerLimit?: number // max HP from this impact, separate from its structural work
  readonly groundCoupling?: number // solid-bed penetration multiplier; default 1, 0 still sweeps fines
  // A loose body's closing hit has already arrested that body. Only
  // this much work (kJ) can reach its bearing, not every nearby bay.
  readonly bearingWork?: number | undefined
  readonly bearingId?: EntityId | undefined // -1: radial ground skirt, not a direct strike
  readonly impulse?: number // signed kN·s; negative pulls, zero damage is valid
  readonly direction?: Readonly<V3> | undefined // absent = radial about the sampled axis
  readonly falloff?: Falloff // default linear
}

// Borrowed for one delivery, sampled in metres relative to the burst.
export interface BlastExposure {
  transmission(x: number, y: number, z: number, radius: number): number
}

export interface DamageEvent extends DamageRequest {
  readonly id: number
  readonly parentId: number // 0 for a root event
  readonly exposure?: BlastExposure
  readonly instigator: EntityId
  readonly endRadius: number
  readonly impulse: number
  readonly falloff: Falloff
}

export interface DamageSink {
  // Snapshots borrowed inputs immediately. During delivery the parent is implicit;
  // pass a retained cause for a delayed crash. Returns the new sequence number.
  enqueue(request: DamageRequest, cause?: DamageCause): number
}

export interface DamageReceiver {
  // Event storage is borrowed for this call only. Resolve each member/target once;
  // emit new closing impacts, not contacts on every solver iteration.
  applyDamage(event: DamageEvent, damage: DamageSink): void
}

// Only independent, collidable fragments cross this port. Structural compounds
// retain their own member graph. Cosmetic chips use effects instead.
export interface DebrisSpawn {
  readonly material: 'concrete' | 'steel' | 'glass' | 'asphalt' | 'wood'
  readonly fracture?: number // source face, construction and finish of a freed bay
  // Optional immutable, part-local geometry retained through fracture.
  readonly skin?: Batch
  // A secured load keeps its identity when a wagon loses its wheelsets.
  readonly lading?: 'tank' | 'flat'
  // Same geometry and local transform, with heat damage after ignition.
  readonly scorchedSkin?: Batch
  // Watertight volume (m³), not the enclosing box of a punctured hull.
  readonly displacement?: number
  readonly size: Readonly<V3> // full extents
  readonly position: Readonly<V3>
  readonly rotation: Readonly<Quat>
  readonly velocity: Readonly<V3>
  readonly spin: Readonly<V3> // world angular velocity, rad/s
  readonly mass: number
  readonly cause: DamageCause
}

export type Burst =
  | 'glass'
  | 'dust'
  | 'collapse'
  | 'sparks'
  | 'chips'
  | 'blast'
  | 'smoke'
  | 'fire'
  | 'beamHit'
  | 'splash'
  | 'steam'
  | 'shockwave'
export type SoundCue =
  | Titan
  | 'hurt'
  | 'chitin'
  | 'step'
  | 'fountain'
  | 'claw'
  | 'bite'
  | 'tail'
  | 'smash'
  | 'charge'
  | 'laser'
  | 'lock'
  | 'shear'
  | 'blowback'
  | 'flame'
  | 'pull'
  | 'glass'
  | 'stress'
  | 'collapse'
  | 'rubble'
  | 'blast'
  | 'fire'
  | 'jet'
  | 'rotor'
  | 'missile'
  | 'carrier'
  | 'dive'
  | 'siren'
  | 'traffic'
  | 'skid'
  | 'crash'
  | 'landing'
  | 'wall'
  | 'slab'
  | 'snap'
  | 'girder'
  | 'salvo'
  | 'cannon'
  | 'evac'
  | 'airhorn'
  | 'wheelset'
  | 'airbrake'
  | 'scrape'
  | 'asphalt'
  | 'waterline'
  | 'splash'
  | 'surf'
  | 'storm'
  | 'crack'
  | 'thunder'
  | 'inhale'
  | 'vent'
  | 'pant'
  | 'cloth'
  | 'soles'
  | 'chain'
  | 'rebar'
  | 'foghorn'
  | 'breaker'
  | 'backrush'
  | 'plunge'

// Semantic fixed-step outputs. Consume/copy borrowed vectors on receipt; the effects
// owner accumulates spawns until presentation. No effect can cause gameplay damage.
export interface Effects {
  readonly listener: Readonly<V3>
  burst(kind: Burst, at: Readonly<V3>, strength: number, direction?: Readonly<V3>): void
  flash(at: Readonly<V3>, rgb: number, radius: number, intensity: number, seconds: number): void
  sound(cue: SoundCue, at: Readonly<V3>, gain?: number, rate?: number): void
  shake(at: Readonly<V3>, strength: number): void
}

// A passing pressure front leaves a short-lived draft on the traversed deck.
// Directions are borrowed. A nonzero sample optionally returns the strongest one.
export interface StreetDraft {
  readonly lastTick: number
  gust(at: Readonly<V3>, direction: Readonly<V3>, strength: number, radius: number): void
  sample(at: Readonly<V3>, direction?: V3): number
}

// Composition root owns the clock, IDs and ordered receiver list. Sample input,
// step systems, deliver one damage wave, then resolve support/run state. Rendering
// may sample repeatedly or skip ticks but must never advance these services.
export interface World extends Queries {
  readonly options: SceneOptions
  readonly tick: number
  readonly time: number // tick * STEP
  readonly viewport: { readonly width: number; readonly height: number }
  readonly input: Readonly<InputFrame>
  readonly player: PlayerState
  readonly aim: Aim
  readonly run: RunState
  readonly terrain: Terrain
  readonly hydraulics?: Hydraulics
  readonly structures: Structures
  readonly damage: DamageSink
  readonly effects: Effects
  readonly draft?: StreetDraft
  readonly spout?: Readonly<Spout>
  readonly squall?: {
    drawIn(at: Readonly<V3>, work: number): void
    heat(from: Readonly<V3>, end: Readonly<V3>, dose: number): void
  }
  readonly feeders?: { readonly voltage: Uint8Array | undefined }
  readonly railway?: Railway
  allocateId(): EntityId // starts after reserved terrain and player IDs
  spawnDebris(fragment: DebrisSpawn): EntityId
}
