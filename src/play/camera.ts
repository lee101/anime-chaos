import {
  DEG,
  angleDelta,
  clamp,
  copy,
  forward,
  lengthSq,
  lerp,
  lerp3,
  madd,
  normalize,
  right,
  scale,
  set,
  smoothstep,
  sub,
  v3,
} from '../core/math'
import type { V3 } from '../core/math'
import type { FreightReach } from '../core/rail-stock'
import { Bone } from '../core/rig'
import type { CameraFrame } from '../core/scene'
import { Action, GRAVITY, PLAYER_ID, RayHit, STEP } from '../core/world'
import type { BodyView, PlayerState, World } from '../core/world'
import type { Clinch } from '../sim/clinch'
import { TUNING, type Arsenal } from '../sim/combat'
import type { Volume } from '../sim/hulls'
import type { Hurl } from '../sim/hurl'

// The two film views share the same arm and lens. The skyline view
// pitches down 23.8°; the harbour pass (f1625) looks down 40.56°.
const BOOM = 108
const HIGH_AIM = -16 * DEG
const SHALLOW = 10 * DEG
const SKYLINE = 23.8 * DEG
const HOLD_TICKS = Math.round(0.25 / STEP)
const LOOK_GRACE = Math.round(0.6 / STEP)
export const SHOULDER = 22
export const SKULL_HEIGHT = 62
const FOLLOW = 1 - Math.exp(-STEP / 0.18)
const MIN_BOOM = 54
const CLEARANCE = 1.6
const FREQUENCY = 10
const DECAY = Math.exp(-STEP * FREQUENCY)
const IRIS_TICKS = Math.round(1 / (STEP * FREQUENCY))

// Exact critically damped response over one fixed tick. Impulses change the
// carriage's velocity, never its position. No idle phase or render-time clock.
class Suspension {
  private speed = 0

  constructor(public value = 0) {}

  step(goal: number, impulse = 0): void {
    const error = this.value - goal
    const speed = this.speed + impulse
    const change = (speed + FREQUENCY * error) * STEP
    this.value = goal + (error + change) * DECAY
    this.speed = (speed - FREQUENCY * change) * DECAY
    if (Math.abs(this.speed) < 1e-7 && Math.abs(error) < 1e-8) {
      this.value = goal
      this.speed = 0
    }
  }
}

interface Released extends BodyView {
  readonly grid: { readonly spec: { readonly id: number } }
  readonly asleep: boolean
  readonly spin: Readonly<V3>
}

type CameraWorld = Pick<World, 'tick' | 'options' | 'run' | 'input' | 'aim' | 'player' | 'raycast'> & {
  readonly terrain: Pick<World['terrain'], 'height'>
  readonly railway?: World['railway']
  readonly freightReach?: FreightReach
  readonly hurl?: Pick<Hurl, 'active' | 'claw' | 'goal' | 'throwTick' | 'brokenTick'> & {
    readonly body:
      | (Pick<BodyView, 'id' | 'position' | 'radius'> & { readonly half?: Readonly<V3> })
      | undefined
    readonly impactTick?: number
    readonly receiving?: boolean
    readonly returning?: boolean
  }
  readonly pilot?: {
    readonly volumes: readonly Volume[]
    readonly arsenal?: Pick<Arsenal, 'active'>
    readonly rig: { readonly opponent?: { readonly surface: readonly Volume[] } }
  } | null
}

interface RivalFocus {
  readonly chest: Readonly<V3>
  readonly outlet?: Readonly<V3> | undefined
  readonly wallTick?: number
  readonly hold?: Pick<Clinch, 'active' | 'age' | 'goal' | 'steer' | 'load'>
  readonly hurl?: CameraWorld['hurl']
  readonly player?: Pick<PlayerState, 'position' | 'velocity' | 'launched'> & Partial<Pick<PlayerState, 'charge'>>
}

// Neutral shoulder breadth is a useful baseline for the sight line. A
// swinging arm should not make the operator chase its changing extremity.
function breadth(surface: readonly Volume[]): number {
  let width = 0
  for (const part of surface)
    if (part.braced) width = Math.max(width, Math.abs(part.rest.x) + part.radius)
  return width
}

export class Orbit {
  private readonly side = v3()
  private readonly axis = v3()
  private readonly pick = {
    origin: v3(),
    direction: v3(),
    range: 340, // 320 m reach plus room for the forward extension of the head
    ignore: PLAYER_ID,
    ignoreDebris: false,
  }
  private readonly target = new RayHit()
  private readonly cover = new RayHit()
  private readonly lens = new RayHit()
  private readonly sight = { origin: v3(), direction: v3(), range: 0, ignore: PLAYER_ID }
  private readonly aperture: number
  private readonly span: number
  private visible = this.target
  private readonly lastVelocity: V3
  private readonly impact?: { previous: V3; massRatio: number; lift: Suspension }
  private originX = 0
  private originZ = 0
  private fallingId = -1
  private fallingSpeed = 0
  private fallingMass = 0
  private readonly bank = new Suspension()
  private readonly dolly = new Suspension()
  private readonly height: Suspension
  private support: number
  private correction = 0
  private reach = BOOM
  private settling = 0
  private lastView = 0
  private followWreck = true
  private pinned = false
  private watchTicks = 0
  private manualTicks = 0
  private site = 0
  private duelArm = 0
  private clinch = 0
  private crossfire = 0
  private opening = 0
  private reveal = 0
  private tracking = false
  private profileYaw = 0
  private profilePitch = 0
  private lastFlight = -Infinity
  private shift = 0
  private dip = 0
  private pullback = 0
  private arc = 0
  private flank = 1
  private truck = 0
  private lower = 0
  private extension = 0
  private casting = false
  private rail = 0
  private hoist = 0
  private guardArm = 0
  private guardDrop = 0
  private swing = 0
  private deck = 0
  private deckSpeed = 0
  private readonly deckEye = v3()
  private readonly outboard: number
  private readonly strike = v3()
  private strikeTick = -Infinity
  private clearance = 0

  constructor(
    private readonly world: CameraWorld,
    private readonly camera: CameraFrame,
    private readonly rival: RivalFocus | null = null,
  ) {
    this.support = world.player.position.y
    this.height = new Suspension(this.support)
    this.aperture = camera.cutawayRadius
    const pilot = world.pilot
    this.outboard = pilot && !rival ? Math.max(27, breadth(pilot.volumes) + 9) : 27
    this.span = pilot?.rig.opponent
      ? Math.max(29, breadth(pilot.volumes) + breadth(pilot.rig.opponent.surface) + 2)
      : 29
    this.pinned = !!rival
    this.lastVelocity = copy(world.player.velocity)
    if (rival?.player && world.options.rival) {
      this.impact = {
        previous: copy(rival.player.velocity),
        massRatio: TUNING[world.options.rival].mass / TUNING.caldera.mass,
        lift: new Suspension(),
      }
    }
    if (world.options.scene === 'play' || world.options.scene === 'slice')
      camera.pitch = world.aim.pitch = SKYLINE
  }

  // Identity under the sight, before the independent mouth trace finds cover.
  get picked(): Readonly<Pick<RayHit, 'id' | 'kind' | 'part'>> {
    return this.visible
  }

  get following(): 'titan' | 'collapse' | 'paused' | 'rival' | undefined {
    if (!this.pinned && !this.watchTicks) return
    if (this.manualTicks) return 'paused'
    if (this.rival && this.world.run.phase === 'playing') return 'rival'
    return this.site ? 'collapse' : 'titan'
  }

  step(wreck?: Readonly<V3>, released?: readonly Released[]): void {
    const { aim, input, player, hurl, tick } = this.world
    // Hold the sight through the first impact. A lost purchase doesn't
    // earn that beat; a new attack or explicit follow command takes over.
    this.casting =
      !!hurl &&
      !this.rival &&
      player.hp > 0 &&
      !wreck &&
      (hurl.active ||
        (this.casting &&
          hurl.throwTick > hurl.brokenTick &&
          (tick - hurl.throwTick) * STEP < 1.45 &&
          (hurl.impactTick === undefined || hurl.impactTick < hurl.throwTick ||
            (tick - hurl.impactTick) * STEP < 0.22) &&
          player.power === 'idle' &&
          !input.pressed))
    aim.yaw = angleDelta(0, aim.yaw + input.lookYaw)
    aim.pitch = clamp(aim.pitch + input.lookPitch, HIGH_AIM, 63 * DEG)
    if (this.pinned || this.watchTicks || (input.pressed | input.held) & Action.Watch)
      this.follow(released, !!wreck)
    const tracking = this.following === 'rival'
    // Hand the displayed bearing to the operator, not the fighter's bearing.
    // Otherwise the first unlocked shot can be a full profile off the sight.
    const handoff = this.tracking && !tracking
    if (handoff) {
      aim.yaw = angleDelta(0, this.camera.yaw + input.lookYaw)
      aim.pitch = clamp(this.camera.pitch + input.lookPitch, HIGH_AIM, 63 * DEG)
    }
    this.tracking = tracking
    // Only after the result is banked. Pan the existing arm just enough
    // to keep a nearby falling deck past the right shoulder. Never chase
    // a wreck behind the player, or fight either axis of manual input.
    if (wreck && this.followWreck) {
      const dx = wreck.x - player.position.x,
        dz = wreck.z - player.position.z
      const range = Math.hypot(dx, dz)
      const azimuth = Math.atan2(dx, -dz)
      const off = angleDelta(aim.yaw, azimuth)
      if (input.lookPitch || input.lookYaw || range < 10 || Math.abs(off) > 80 * DEG)
        this.followWreck = false
      else {
        const drop = this.height.value + SKULL_HEIGHT - Math.max(-2, wreck.y)
        const lead = Math.min(0.64, (SHOULDER + (BOOM + range) * 0.14) / range)
        const tilt = clamp(Math.atan2(drop, range * Math.cos(off)), SHALLOW, 56 * DEG)
        const rate = 22 * DEG * STEP
        aim.yaw = angleDelta(0, aim.yaw + clamp((off - lead) * FOLLOW, -rate, rate))
        aim.pitch = this.camera.pitch + clamp((tilt - this.camera.pitch) * FOLLOW, -rate, rate)
      }
    }
    // The same boom can follow the shoulders all the way down. A player
    // still steering the camera always takes precedence, even in defeat.
    if (player.hp <= 0 && this.settling < 3.65) {
      if (!this.settling) this.lastView = this.camera.pitch
      this.settling += STEP
      if (input.lookPitch) this.settling = Infinity
      else if (this.lastView < 40 * DEG)
        aim.pitch =
          this.lastView + (40 * DEG - this.lastView) * smoothstep(0.52, 3.65, this.settling)
    }
    // A change of supporting foot isn't a camera cut. In free fall, feed
    // forward most of the suspension lag. The carriage retains its downward
    // velocity through touchdown rather than switching to a walking speed.
    const vy = player.velocity.y
    const travel = Math.max(6, Math.abs(vy)) * STEP
    this.support += clamp(player.position.y - this.support, -travel, travel)
    this.height.step(this.support + (1.4 / FREQUENCY) * vy)
    if (tracking) {
      // Hand the whole physical carriage back, not just the bearing.
      this.shift += this.truck
      this.dip += this.lower
      this.pullback += this.extension
      this.arc = this.truck = this.lower = this.extension = 0
      this.frameDuel()
    } else if (this.rival) this.frameFree(handoff)
    else {
      if (this.casting || this.rail) this.frameCast()
      if (this.world.pilot && this.world.options.scene === 'play')
        this.clearShoulder(this.world.pilot.volumes)
    }
    // Recover gradually as we walk off a facade, but do not carry a lens
    // constraint from the other side of a manual orbit.
    if (Math.abs(input.lookYaw) + Math.abs(input.lookPitch) > 12 * DEG) this.correction = 0
    else this.correction -= clamp(this.correction * FOLLOW, -1.5, 1.5)
    if (Math.abs(this.correction) < 1e-5) this.correction = 0
    this.place(true, released)
  }

  private acquire(): void {
    const { player, aim } = this.world

    // Clip the unshaken pick at the same view depth as foregroundCut.
    // A wall straddling this plane still counts (distance zero from inside).
    // Pilot separately traces from the real emitter, without the camera cut.
    const ray = this.pick
    this.visible = this.target
    if (!this.tracking) this.camera.cutawayRadius = this.aperture
    // Aim a pressure well past the objects being drawn into it. A cutting
    // beam still has to penetrate those fragments from the actual mouth.
    ray.ignoreDebris =
      this.casting ||
      (!!this.rival && !!this.world.hurl?.active) ||
      this.world.options.titan === 'nacre' ||
      (this.world.options.titan === 'vesper' &&
        (player.power === 'charging' || player.power === 'channeling'))
    if (this.tracking) {
      // A profile camera must not shoot around a building on the kaiju's
      // behalf. Acquire the first actual surface between jaw and rival.
      const at = this.rival!.outlet ?? this.rival!.chest
      copy(player.mouth, ray.origin)
      set(ray.direction, at.x - ray.origin.x, at.y - ray.origin.y, at.z - ray.origin.z)
      normalize(ray.direction, ray.direction)
      aim.targetFound = this.world.raycast(ray, this.target)
      copy(this.target.point, aim.target)
      return
    }
    madd(this.camera.eye, ray.direction, this.reach, ray.origin)
    aim.targetFound = this.world.raycast(ray, this.target)
    // The carriage may have returned before the slab lands. Only pierce
    // a loose hit if this is still the same airborne body, not a reused slot.
    const hurl = this.world.hurl
    if (
      this.target.kind === 'debris' &&
      hurl &&
      hurl.throwTick > Math.max(hurl.brokenTick, hurl.impactTick ?? -Infinity) &&
      this.target.id === hurl.body?.id
    ) {
      ray.ignoreDebris = true
      aim.targetFound = this.world.raycast(ray, this.target)
    }
    if (this.aperture) this.checkCover()
    copy(this.visible.point, aim.target)
  }

  // Don't carve a window through the hotel we're attacking just because
  // it brushes the shoulder plane. If the view to the titan is clear, keep
  // the near face and pick it. Unrelated cover still needs the opening.
  private checkCover(): void {
    const { camera, world, sight, cover } = this
    if (this.blocked()) return
    copy(this.pick.direction, sight.direction)
    sight.range = this.reach
    if (world.raycast(sight, cover, 'architecture')) {
      if (cover.kind !== 'structure' || cover.id !== this.target.id || !cover.distance) return
      this.visible = cover
    }
    camera.cutawayRadius = 0
  }

  private blocked(
    at: Readonly<V3> = this.camera.focus,
    eye: Readonly<V3> = this.camera.eye,
    limit?: number,
  ): boolean {
    const { sight, axis } = this
    copy(eye, sight.origin)
    const d = sub(at, eye, sight.direction)
    const range = Math.sqrt(lengthSq(d))
    sight.range = range
    // A wall beyond foregroundCut's depth cannot be cleared by opening
    // the lens. In particular, leave the rival's receiving wall intact.
    if (limit !== undefined) {
      const depth = d.x * axis.x + d.y * axis.y + d.z * axis.z
      if (depth > limit) sight.range *= limit / depth
    }
    scale(d, 1 / range, d)
    // The near face in `cover` may itself be the acquired surface.
    return this.world.raycast(sight, this.lens, 'architecture')
  }

  private follow(sections: readonly Released[] | undefined, wreck: boolean): void {
    const { player, input, aim, run } = this.world
    // Start on key-down. Only a short, real release toggles the latch;
    // clearing controls on blur or pause must not turn a hold into a tap.
    if (input.pressed & Action.Watch) this.manualTicks = 0
    if (input.held & Action.Watch) this.watchTicks++
    else {
      if (input.released & Action.Watch && this.watchTicks < HOLD_TICKS) this.pinned = !this.pinned
      this.watchTicks = 0
    }
    if (wreck || player.hp <= 0 || run.phase === 'victory') {
      this.pinned = false
      this.watchTicks = 0
    }
    if (!this.pinned && !this.watchTicks) {
      this.site = 0
      return
    }

    // Ignore a pixel of drift for takeover. Deliberate movement on either
    // axis overrides follow, then it resumes without another button press.
    if (Math.abs(input.lookYaw) + Math.abs(input.lookPitch) > 0.25 * DEG)
      this.manualTicks = LOOK_GRACE
    // Deliberately pulling off lock while carrying switches to a manual
    // cast. Don't snap back to the opponent midway through that stroke.
    else if (this.manualTicks && !(this.rival && this.world.hurl?.active)) this.manualTicks--
    const duel = this.rival && run.phase === 'playing'
    if (
      !duel &&
      (this.casting ||
        player.power === 'charging' ||
        player.power === 'channeling' ||
        (input.held | input.pressed) & ~(Action.Sprint | Action.Watch))
    )
      this.manualTicks = Math.max(this.manualTicks, 1)
    if (this.manualTicks) {
      this.site = 0
      return
    }

    if (duel) {
      const chest = this.rival!.chest
      const p = player.position
      const dx = chest.x - p.x,
        dz = chest.z - p.z
      const yaw = Math.atan2(dx, -dz)
      const pitch = clamp(
        Math.atan2(this.height.value + SKULL_HEIGHT - chest.y, Math.hypot(dx, dz)),
        0,
        44 * DEG,
      )
      if (!this.world.tick) {
        aim.yaw = yaw
        aim.pitch = pitch
      } else this.pan(angleDelta(aim.yaw, yaw), pitch, 170 * DEG * STEP)
      return
    }
    if (sections?.length && this.witness(sections)) return
    this.site = 0
    this.pan(angleDelta(aim.yaw, player.yaw), SKYLINE, 135 * DEG * STEP)
  }

  // Stay with the same building across splits. When it settles, return to
  // the titan and keep watching for the next collapse in front of the lens.
  private witness(sections: readonly Released[]): boolean {
    const { player, aim } = this.world
    const p = player.position
    if (!this.site) {
      const fx = Math.sin(aim.yaw),
        fz = -Math.cos(aim.yaw)
      // Prefer the large moving return near the sight, not a tiny, very
      // fast chip or a collapse behind the operator. A slowly rocking roof
      // may have more rim speed than centroid speed.
      let best = 0
      for (const b of sections) {
        if (b.asleep || b.mass < 50) continue
        const x = b.position.x - p.x,
          z = b.position.z - p.z
        const ahead = x * fx + z * fz
        if (ahead < 12 || ahead > 320 || Math.abs(z * fx - x * fz - SHOULDER) > ahead + 18) continue
        const motion = lengthSq(b.velocity) + 0.25 * b.radius * b.radius * lengthSq(b.spin)
        if (motion < 0.16) continue
        const value = (b.mass * Math.min(16, motion)) / (x * x + z * z + BOOM * BOOM)
        if (value <= best) continue
        this.site = b.grid.spec.id
        best = value
      }
      if (!this.site) return false
    }
    let x = 0,
      y = 0,
      z = 0,
      mass = 0
    for (const b of sections) {
      if (!b.mass || b.asleep || b.grid.spec.id !== this.site) continue
      x += b.position.x * b.mass
      y += b.position.y * b.mass
      z += b.position.z * b.mass
      mass += b.mass
    }
    if (!mass) return false
    const dx = x / mass - p.x,
      dz = z / mass - p.z
    const distance = Math.hypot(dx, dz)
    const off = angleDelta(aim.yaw, Math.atan2(dx, -dz))
    if (distance < 12 || Math.abs(off) > 83 * DEG) return false
    // Keep the centre of mass to the right of the horns as its depth
    // changes. Derive pitch at the goal bearing, not on the old sightline.
    const drop = this.height.value + SKULL_HEIGHT - y / mass
    const across = SHOULDER + 0.16 * (BOOM + Math.hypot(distance, drop))
    const lead = Math.asin(Math.min(0.62, across / distance))
    const tilt = clamp(Math.atan2(drop, distance * Math.cos(lead)), SHALLOW, 56 * DEG)
    this.pan(off - lead, tilt, 36 * DEG * STEP)
    return true
  }

  private pan(turn: number, tilt: number, rate: number): void {
    const { aim } = this.world
    aim.yaw = angleDelta(0, aim.yaw + clamp(turn * FOLLOW, -rate, rate))
    aim.pitch += clamp((tilt - aim.pitch) * FOLLOW, -rate, rate)
  }

  // Translate the carriage, not the pick or the focal length. The arm can
  // run farther on a portrait display; bound its speed even on a resize.
  private trim(shift = 0, dip = 0, pullback = 0): void {
    if (!this.world.tick) {
      this.shift = shift
      this.dip = dip
      this.pullback = pullback
      return
    }
    this.shift += clamp((shift - this.shift) * FOLLOW, -0.65, 0.65)
    this.dip += (dip - this.dip) * FOLLOW
    this.pullback += clamp((pullback - this.pullback) * FOLLOW, -1.25, 1.25)
    if (!pullback && Math.abs(this.shift) + Math.abs(this.dip) + this.pullback < 0.001)
      this.shift = this.dip = this.pullback = 0
  }

  // Carry the sight on the loaded side. A fixed rail clears the shoulder
  // without aiming at the wrist, following its backswing or recentering
  // on a picked depth. The same unshaken axis now drives view and pick.
  private frameCast(): void {
    const side = this.casting ? (this.world.hurl!.claw === Bone.LeftClaw ? -1 : 1) : 0
    const rate = STEP / (this.casting ? 0.4 : 0.68)
    this.rail += clamp(side - this.rail, -rate, rate)
    const weight = smoothstep(0, 1, Math.abs(this.rail))
    this.shift = weight * (Math.sign(this.rail) * this.outboard - SHOULDER)
    this.dip = 10 * weight

    // A long load seen end-on disappears into the wrist. Walk around
    // the outside of the loaded elbow as it rises. Use the body's own
    // dimensions, not its tumbling orientation or the requested pose.
    const hurl = this.world.hurl!
    const half = hurl.active ? hurl.body?.half : undefined
    const width = half ? Math.min(half.x, half.z) : 0
    const slender = half
      ? smoothstep(1.6, 3, Math.max(half.x, half.z) / Math.max(width, half.y))
      : 0
    // Leave the low load in view as it clears the roofline. Spread the
    // shoulder crossing over the lift instead of adding it to the pan.
    const sweep = this.casting ? STEP / (0.4 + 0.54 * slender) : rate
    this.swing += clamp(side - this.swing, -sweep, sweep)
    const rateOut = STEP / (this.casting ? 1.65 : 0.95)
    this.hoist = Math.min(
      Math.abs(this.rail),
      this.hoist + clamp(slender - this.hoist, -rateOut, STEP / 0.94),
    )

    if (!this.casting) {
      this.pullback = clamp(this.pullback, -weight * 16, weight * BOOM * 1.6)
      return
    }
    const extra = this.castReach(weight)
    this.pullback += clamp(extra - this.pullback, this.pullback > 0 ? 0 : -1.1, 3.6)
  }

  // Rotation of a handset changes the film gate between two physics
  // steps. Refit immediately, without resampling input, grip or spring.
  resize(): void {
    if (!this.casting) return
    this.pullback = this.castReach(smoothstep(0, 1, Math.abs(this.rail)))
    this.correction = 0
    this.place(false, undefined, true)
  }

  private castReach(weight: number): number {
    const { player, aim, hurl } = this.world
    // A portrait lens needs room for the trunk as well as the payload.
    // Test the moving sphere against all four frustum planes. Pay for
    // extra reach along the ray only; keep it through the release rather
    // than pumping the lens when the hand reverses.
    const vertical = 0.88 * Math.tan(this.camera.fovY * 0.5)
    const horizontal = vertical * this.camera.aspect
    let depth = (Math.abs(SHOULDER + this.shift) + 10) / horizontal
    if (hurl?.active) {
      const body = hurl.body
      const at = body?.position ?? hurl.goal
      const radius = body?.radius ?? 3
      const x = at.x - player.position.x
      const y = at.y - (this.height.value + SKULL_HEIGHT - this.dip)
      const z = at.z - player.position.z
      right(aim.yaw, this.side)
      depth = Math.max(depth, this.fitLoad(x, y, z, SHOULDER + this.shift, radius, aim.pitch, vertical))
    }
    // Approach along the existing sight on wide lenses. Account for
    // every metre of travel even when the grip crosses the shallow stop.
    const inward = 16 * weight * smoothstep(1.2, 1.7, this.camera.aspect)
    return clamp(depth - BOOM, -inward, BOOM * 1.6)
  }

  // Minimum axial travel from a plane through the shoulder. The side
  // vector belongs to the lens being fitted, not necessarily the sight.
  private fitLoad(
    x: number, y: number, z: number, offset: number, radius: number, pitch: number, vertical: number,
  ): number {
    const across = x * this.side.x + z * this.side.z - offset
    const along = x * this.side.z - z * this.side.x
    const sin = Math.sin(pitch),
      cos = Math.cos(pitch)
    const up = y * cos + along * sin
    const ahead = along * cos - y * sin
    const horizontal = vertical * this.camera.aspect
    return Math.max(
      (Math.abs(across) + radius * Math.sqrt(1 + horizontal * horizontal)) / horizontal,
      (Math.abs(up) + radius * Math.sqrt(1 + vertical * vertical)) / vertical,
    ) - ahead
  }

  // Look down the loading side before the claw closes. The arm has a
  // fixed stop, not a tracking head: a second wagon passing the first
  // cannot drag the view along the train. Only the displayed eye moves.
  private frameDeck(advance: boolean, offer?: FreightReach): void {
    const { camera, world, deckEye, sight } = this
    const { player, aim } = world
    const side = Math.sign(this.deck) || offer!.side
    const field = camera.aspect * Math.tan(camera.fovY * 0.5)
    // Look over, rather than along, the lowered forearm. Leave the top
    // surface visible between the receiver and the near factory parapet.
    const shoulder = side * (9 + 3 * smoothstep(0.25, 0.7, field))
    const depth = Math.max(BOOM - 3, (SHOULDER + Math.abs(shoulder)) / (0.92 * field))
    const pitch = Math.max(camera.pitch, Math.min(54 * DEG, camera.pitch + 29 * DEG))
    const yaw = aim.yaw - side * Math.atan2(21, depth * Math.cos(pitch))
    // Carry the lens stop on both ends of the slide. Otherwise a facade
    // entered while walking would charge the same correction every tick.
    const arm = Math.max(MIN_BOOM, depth + this.correction)
    const height = this.height.value + 35
    set(deckEye, player.position.x, height, player.position.z)
    madd(deckEye, right(yaw, this.side), shoulder, deckEye)
    madd(deckEye, forward(yaw, pitch, sight.direction), -arm, deckEye)

    if (advance) {
      let goal = 0
      if (offer && offer.side === side) {
        // Allow for the closing speed over the first half of the move.
        // Keep the selected flank through compression and the first part
        // of the lift, until the ordinary cast carriage has caught up.
        const { edge, wagon } = offer
        const x = edge.x - player.position.x + 0.3 * (wagon.velocity.x - player.velocity.x)
        const z = edge.z - player.position.z + 0.3 * (wagon.velocity.z - player.velocity.z)
        goal = offer.committed ? 1 : 1 - smoothstep(28 ** 2, 43 ** 2, x * x + z * z)
        goal *= smoothstep(8 * DEG, 20 * DEG, aim.pitch)
        // A tall plant can stand just outside the loading gauge. Stay
        // closer to the track if the full travel would hide the lip.
        if (goal && this.blocked(edge, deckEye)) goal *= 0.72
      } else if (this.casting && this.hoist && this.hoist < 0.22 && side === Math.sign(this.rail))
        goal = Math.abs(this.deck)

      // Retain carriage momentum across the tiny gaps between exposed
      // bays. Reversing immediately at each lost bearing hides the wagon
      // under the wrist for most of the actual time available to press.
      const current = Math.abs(this.deck)
      sub(deckEye, camera.eye, sight.direction)
      const span = Math.sqrt(lengthSq(sight.direction))
      const rate = STEP * 123 / Math.max(57, span)
      const desired = clamp(goal - current, -rate, rate)
      this.deckSpeed += clamp(desired - this.deckSpeed, -0.2 * rate, 0.2 * rate)
      let next = clamp(current + this.deckSpeed, 0, 1)
      if (next > current) {
        // Probe only the next step along the slide. Do not cross a side
        // wall and let the axial lens stop jump out of the back of it.
        lerp3(camera.eye, deckEye, current, sight.origin)
        if (span > 0) {
          scale(sight.direction, 1 / span, sight.direction)
          sight.range = CLEARANCE + span * (next - current)
          if (world.raycast(sight, this.lens, 'architecture')) next = current
        }
      }
      if (!next || next === 1 || next === current) this.deckSpeed = 0
      this.deck = side * next
    }
    const blend = Math.abs(this.deck)
    lerp3(camera.eye, deckEye, blend, camera.eye)
    camera.focus.y = lerp(camera.focus.y, height, blend)
    camera.yaw = angleDelta(0, camera.yaw + blend * angleDelta(camera.yaw, yaw))
    camera.pitch = lerp(camera.pitch, pitch, blend)
    this.reach = lerp(this.reach, arm, blend)
    forward(camera.yaw, camera.pitch, this.axis)
  }

  // A shot can finish long before the struck surface gives way. Reserve
  // space for the return across the street, but only while it is under
  // the operator's sight. Never steer at the contact or a passing load.
  private actionLane(side: V3, sine: number, cosine: number, height: number): number {
    const { player, aim, tick, railway, pilot } = this.world
    if (player.power === 'channeling' && aim.hit.kind !== 'miss') {
      copy(aim.hit.point, this.strike)
      this.strikeTick = tick
    }
    if (player.power === 'channeling' || pilot?.arsenal?.active) return 1

    const age = (tick - this.strikeTick) * STEP
    let weight =
      age < 5
        ? this.overlap(this.strike, side, sine, cosine, height) * (1 - smoothstep(3.6, 5, age))
        : 0
    if (railway) {
      const cars = railway.cars
      for (let i = 0; i < cars.length && weight < 1; i++) {
        const car = cars[i]
        if (car.alive)
          weight = Math.max(weight, this.overlap(car.position, side, sine, cosine, height))
      }
    }
    return weight
  }

  private overlap(at: Readonly<V3>, side: V3, sine: number, cosine: number, height: number): number {
    const p = this.world.player.position
    const x = at.x - p.x
    const z = at.z - p.z
    const along = x * side.z - z * side.x
    if (along < 0) return 0
    const across = x * side.x + z * side.z - SHOULDER
    const up = (at.y - height) * cosine + along * sine
    // A car can travel several lengths up the lane. Passing alongside
    // it, outside the operator's narrow horizontal pick, isn't framing it.
    return 1 - smoothstep(12 ** 2, 26 ** 2, 4 * across * across + up * up)
  }

  // Test the *unmodified* shoulder ray against the posed armour. A sight
  // just tangent to the skin still hides the load and its contact patch.
  // Ignore the swinging links: an arm stroke mustn't drive a camera pan.
  private clearShoulder(volumes: readonly Volume[]): void {
    const { player, input, aim, tick, pilot, railway } = this.world
    let load = 0
    const running = input.held & Action.Sprint && input.moveForward > 0
    const hold = player.power === 'charging' || running ? 0.42 : 0
    const active = hold || player.power === 'channeling' || pilot?.arsenal?.active
    if (this.rail || this.following || player.hp <= 0 || this.world.freightReach?.committed)
      this.strikeTick = -Infinity
    else if (
      tick &&
      aim.pitch >= SHALLOW &&
      (active || railway || (tick - this.strikeTick) * STEP < 5)
    ) {
      const side = right(aim.yaw, this.side)
      const sine = Math.sin(aim.pitch)
      const cosine = Math.cos(aim.pitch)
      const height = this.height.value + SKULL_HEIGHT
      const lane = this.actionLane(side, sine, cosine, height)
      if (lane || hold) {
        let margin = 0
        for (let j = 0; j < volumes.length; j++) {
          const { braced, bone, radius, center } = volumes[j]
          if (!braced && bone > Bone.Jaw) continue
          const x = center.x - player.position.x
          const z = center.z - player.position.z
          const across = x * side.x + z * side.z - SHOULDER
          const vertical = (center.y - height) * cosine + (x * side.z - z * side.x) * sine
          const chord = (radius + 2 + 6 * lane) ** 2 - vertical * vertical
          if (chord > across * across) margin = Math.max(margin, Math.sqrt(chord) + across)
        }
        load = smoothstep(0, 7, margin) * Math.max(lane, hold)
      }
    }
    if (!load && !this.clearance) return

    // Limit both directions of travel; blend into the loaded wrist rail
    // rather than dropping all the parallax on the first tick of a grip.
    const { camera } = this
    const narrow = 1 - smoothstep(0.6, 1.15, camera.aspect)
    const turn = (14 - 3 * narrow) * DEG
    const slide = 12 - 3 * narrow
    const field = camera.aspect * Math.tan(camera.fovY * 0.5)
    const extra = clamp(27 / (0.88 * field) - BOOM, 0, 90)
    const rate = STEP / ((load > this.clearance ? 0.6 : 0.9) + extra * 0.004)
    const delta = load - this.clearance
    const next = Math.abs(delta) < 0.001 ? load : this.clearance + clamp(delta * 0.18, -rate, rate)
    const opening = smoothstep(0, 1, next) * (1 - smoothstep(0, 1, Math.abs(this.rail)))

    // An automatic sidestep mustn't drag the lens through a side wall and
    // force a sudden jump to the rear face. Probe the tangent of the arm
    // before taking that step. Manual orbit still has the axial stops.
    if (next > this.clearance) {
      const { sight, side } = this
      right(camera.yaw, side)
      const cos = Math.cos(camera.pitch)
      const across = slide + turn * this.reach * cos
      const ahead = turn * (SHOULDER + this.truck) - extra * cos
      copy(camera.eye, sight.origin)
      set(
        sight.direction,
        side.x * across + side.z * ahead,
        4 + extra * Math.sin(camera.pitch),
        side.z * across - side.x * ahead,
      )
      const speed = Math.sqrt(lengthSq(sight.direction))
      scale(sight.direction, 1 / speed, sight.direction)
      sight.range = CLEARANCE + speed * (opening - smoothstep(0, 1, this.clearance))
      if (this.world.raycast(sight, this.lens, 'architecture')) return
    }
    this.clearance = next
    this.arc = turn * opening
    this.truck = slide * opening
    this.lower = -4 * opening
    this.extension = extra * opening
  }

  // The operator still owns the parallel shoulder ray. Swing the *eye*
  // around it when the two bodies would stack; never steer that ray at
  // the rival. Use the bearing of the trunks, not the picked distance:
  // missing a horn and picking the horizon must not jerk the camera.
  private frameFree(handoff: boolean): void {
    const { camera, world } = this
    const { player, aim } = world
    if (this.duelArm) {
      this.duelArm *= 1 - FOLLOW
      this.lastFlight = -Infinity
      this.trim()
      if (this.duelArm < 0.001 && !this.pullback) this.duelArm = 0
    }
    if (handoff) return
    const { chest } = this.rival!
    const x = chest.x - player.position.x
    const z = chest.z - player.position.z
    const side = right(aim.yaw, this.side)
    const along = x * side.z - z * side.x
    const across = x * side.x + z * side.z
    const narrow = 1 - smoothstep(0.6, 1.35, camera.aspect)
    const field = camera.aspect * Math.tan(camera.fovY * 0.5)
    // Keep the same flank through feints. On a phone the arm can't turn
    // as far before a missed shot leaves the field, so change sides sooner.
    if (Math.abs(this.arc) < 2 * DEG) this.flank = across < -3 ? -1 : 1
    else if (this.flank * across < -11 + 4 * narrow) this.flank = -this.flank
    const overlap = 1 - smoothstep(10, this.span, Math.abs(across))
    const close =
      world.run.phase === 'playing' && player.hp > 0
        ? overlap *
          smoothstep(3, 19, along) *
          (1 - smoothstep(78, 148, along)) *
          smoothstep(-10 * DEG, SHALLOW, aim.pitch) *
          (1 - smoothstep(36 * DEG, 60 * DEG, aim.pitch))
        : 0
    // Reserve the far end of a missed shot as well as the contact patch.
    const opening = Math.atan2(this.span, Math.max(18, along)) + 11 * DEG
    const angle = this.flank * close * Math.min(opening, Math.atan(1.09 * field))
    const rate = 1.65 / this.reach
    this.arc += clamp((angle - this.arc) * FOLLOW, -rate, rate)
    // Keep the arm extended while crossing sides. A lateral dodge or a
    // change of flank should never pump the lens in and back out.
    const load = smoothstep(0, Math.min(28 * DEG, Math.atan(field)), Math.abs(angle))
    const slide = this.flank < 0 ? -29 : 4
    const drop = clamp(15 + (player.position.y + 42 - chest.y) * 0.35, 8, 24)
    this.truck += clamp((slide * load - this.truck) * FOLLOW, -0.7, 0.7)
    this.lower += clamp((drop * load - this.lower) * FOLLOW, -0.7, 0.7)
    const extra = Math.max(0, (8 + 56 * narrow) * load - this.pullback)
    this.extension += clamp((extra - this.extension) * FOLLOW, -1, 1)
    if (!angle && Math.abs(this.arc) + Math.abs(this.truck) + this.lower + this.extension < 0.001)
      this.arc = this.truck = this.lower = this.extension = 0
  }

  private castWindow(hurl?: CameraWorld['hurl']): number {
    if (!hurl) return 0
    if (hurl.active) return 1
    if (hurl.throwTick <= hurl.brokenTick) return 0
    const landing = hurl.impactTick ?? -Infinity
    const end = landing >= hurl.throwTick ? landing : hurl.throwTick + 2.1 / STEP
    return 1 - smoothstep(0.2, 1, (this.world.tick - end) * STEP)
  }

  private frameDuel(): void {
    const { camera, world } = this
    // Spread the two trunks across the image rather than keeping a fixed
    // angular offset to a bobbing chest. Ease both range and bearing; only
    // the jaw ray needs the instantaneous pose.
    const p = world.player.position
    const { chest, hold, player: other } = this.rival!
    const dx = chest.x - p.x
    const dz = chest.z - p.z
    const range = Math.hypot(dx, dz)
    const blend = world.tick ? FOLLOW : 1
    this.duelArm += (1 - this.duelArm) * blend
    this.clinch += (1 - smoothstep(30, 97, range) - this.clinch) * blend
    const profile = Math.atan2(this.span, range) + this.clinch * 28 * DEG
    let bearing = Math.atan2(dx, -dz)
    if (other) {
      // A stagger can swing the breastplate right across the near pivot.
      // Don't revolve around a fallen chest while the hips are still planted.
      const x = other.position.x - p.x
      const z = other.position.z - p.z
      const drift = smoothstep(8, 26, Math.hypot(dx - x, dz - z))
      bearing += drift * angleDelta(bearing, Math.atan2(x, -z))
    }
    let yaw = bearing - Math.min(76 * DEG, profile)
    let pitch = (12 + 3 * this.clinch) * DEG
    let limit = 135 * DEG * STEP
    let shift = 0
    let dip = 0
    let pullback = 0

    // A reach or a broken grip isn't a launch. Follow the loaded claw,
    // then stay broadside through actual flight and the first foot plant.
    if (hold?.active) this.lastFlight = -Infinity
    else if (other?.launched) this.lastFlight = world.tick
    const weight = hold?.active
      ? smoothstep(0, 8, hold.age)
      : 1 - smoothstep(0.14, 1.25, (world.tick - this.lastFlight) * STEP)
    // A converging pair needs lateral separation before ignition. Move
    // during the charge and ease back out of the recoil, without moving
    // either mouth ray. The ordinary exchange arm already fits the lane.
    const opposed = Math.min(world.player.charge, other?.charge ?? 0)
    this.crossfire = Math.max(smoothstep(0, 0.68, opposed), this.crossfire - STEP / 1.12)
    const exchange = Math.max(this.crossfire, this.castWindow(world.hurl), this.castWindow(this.rival!.hurl))
    this.opening = smoothstep(0.3, 0.85, Math.max(this.clinch, weight))
    if (hold && other && weight) {
      const { position: q, velocity: v } = other
      const x = q.x - p.x,
        z = q.z - p.z
      const bearing = Math.atan2(x, -z)
      let heading = bearing
      let lead = 0
      let height = 34
      if (hold.active) {
        // Open farther around the near shoulder for a far-side grip.
        const grip = Math.atan2(hold.goal.x - p.x, p.z - hold.goal.z)
        heading += 0.35 * clamp(angleDelta(bearing, grip), -24 * DEG, 24 * DEG)
        heading += 4 * DEG * hold.load * hold.steer
        height += 0.45 * clamp(hold.goal.y - p.y - height, -9, 9)
      } else if (other.launched) {
        // Allow for the pan's lag, but reserve a little more space along
        // the landing corridor. Recompute from velocity after a deflection.
        const rise = Math.max(0, q.y - world.terrain.height(q.x, q.z))
        lead = Math.min(0.55, (v.y + Math.sqrt(v.y * v.y + 2 * GRAVITY * rise)) / GRAVITY)
        const ahead = Math.min(0.18, lead)
        heading = Math.atan2(x + ahead * v.x, -z - ahead * v.z)
      }
      const broadside = heading - (hold.active ? 81 + 4 * hold.load : 88) * DEG
      yaw += weight * angleDelta(yaw, broadside)
      // Bring the horizon behind the shoulders at purchase. Tilt back
      // towards the street as the pads approach their landing.
      const tilt = hold.active ? 13 : 16 - 3 * lead
      pitch += weight * (tilt * DEG - pitch)
      limit = 64 * DEG * STEP

      right(broadside, this.side)
      const span = (x + lead * v.x) * this.side.x + (z + lead * v.z) * this.side.z
      const half = clamp(span * 0.5, 12, 42)
      const fit = (half + 10) / (camera.aspect * Math.tan(camera.fovY * 0.5))
      const depth = Math.min(170, Math.max(86 + half * 0.32, fit))
      shift = weight * (half - SHOULDER)
      dip = weight * (SKULL_HEIGHT - 8 - 15 * this.clinch - height)
      pullback = weight * (depth - BOOM - 10 * this.clinch)
    } else if (exchange) {
      // Clear the near silhouette at the moment either claw finds a
      // purchase. Keep the whole flight lane open for a simultaneous
      // return, without steering the jaw ray or leading the opponent.
      const slope = camera.aspect * Math.tan(camera.fovY * 0.5)
      const lane = Math.min(118, 267 * slope)
      // The far hand can be hidden behind the muzzle in a three-quarter
      // view. Ease toward profile during a catch; leave the actual aim,
      // lead and free-look angles in the player's hands.
      const receive = world.hurl?.receiving || (world.hurl?.returning && world.hurl.active)
      const flank = this.crossfire ? 74 : receive ? 76 : 62
      const arc = Math.max(profile, Math.min(flank * DEG, Math.asin(Math.min(1, lane / range))))
      if (receive) pitch += 4 * DEG * exchange
      const half = Math.min(53, Math.sin(arc) * range * 0.46)
      const depth = Math.min(232, Math.max(98, (half + 28) / (slope * 0.91)))
      yaw += exchange * angleDelta(yaw, bearing - Math.min(76 * DEG, arc))
      shift = exchange * (half - SHOULDER)
      dip = (exchange * 14 - this.crossfire * 7) * (1 - this.clinch)
      pullback = exchange * (depth - BOOM - 10 * this.clinch)
    } else if (this.pullback) {
      // A missed purchase eases out on the same arm, without waiting for
      // the landing beat reserved for a real launch.
      limit = 64 * DEG * STEP
    }
    // Limit carriage speed on a long arm; an identical pan on a phone
    // can otherwise sweep twice as far through the surrounding buildings.
    limit = world.tick ? Math.min(limit, 2 / this.reach) : Math.PI
    const turn = clamp(angleDelta(camera.yaw, yaw) * blend, -limit, limit)
    this.profileYaw = angleDelta(0, camera.yaw + turn)
    this.profilePitch = camera.pitch + clamp((pitch - camera.pitch) * blend, -limit, limit)

    this.fitPair(shift, dip, pullback, turn, weight)
  }

  // A ground pivot is not a screen edge. The quadruped in particular
  // carries its hips metres behind that pivot. Fit both moving armour
  // envelopes even before a grip, and through the return to chase.
  private fitPair(shift: number, dip: number, pullback: number, turn: number, weight: number): void {
    const { camera, world } = this
    const { hold, player: other } = this.rival!
    const p = world.player.position
    const narrow = 1 - smoothstep(0.68, 1.22, camera.aspect)
    const pilot = world.pilot
    const opponent = pilot?.rig.opponent
    if (narrow && pilot && opponent && other) {
      // Reserve a border outside the tangent, not inside the silhouette.
      // Skin, stagger and the rolling shoulder all extend beyond the probes.
      const slope = 0.85 * camera.aspect * Math.tan(camera.fovY * 0.5)
      const normal = Math.sqrt(1 + slope * slope)
      // Account for a tenth of a second of the carriage's pan lag.
      const side = right(this.profileYaw + (world.tick ? turn * (0.1 / STEP) : 0), this.side)
      const forwardSlope = slope * Math.cos(this.profilePitch)
      const dropSlope = slope * Math.sin(this.profilePitch)
      const focusY = this.height.value + SKULL_HEIGHT - this.duelArm * (8 + 15 * this.clinch) - dip
      let left = Infinity
      let rightmost = -Infinity
      for (let i = 0; i < 2; i++) {
        const volumes = i ? opponent.surface : pilot.volumes
        const ahead = i ? (other.launched ? 0.18 : 0.1) : 0
        const x0 = p.x - ahead * (other.velocity.x - world.player.velocity.x)
        const z0 = p.z - ahead * (other.velocity.z - world.player.velocity.z)
        for (let j = 0; j < volumes.length; j++) {
          const { center, radius, braced, bone } = volumes[j]
          if (!braced && bone !== Bone.Head) continue
          const x = center.x - x0
          const z = center.z - z0
          const across = x * side.x + z * side.z
          // Each sphere imposes two tangent-plane limits on the
          // carriage. Subtract depth credit before combining them.
          const pad =
            radius * normal -
            (x * side.z - z * side.x) * forwardSlope +
            (center.y - focusY) * dropSlope
          left = Math.min(left, across - pad)
          rightmost = Math.max(rightmost, across + pad)
        }
      }
      const mid = (left + rightmost) * 0.5
      let centre = mid
      if (hold?.active) {
        const claw = (hold.goal.x - p.x) * side.x + (hold.goal.z - p.z) * side.z
        centre += weight * clamp(0.28 * (claw - centre), -5, 5)
      }
      centre = clamp(centre, -16, 52)
      const depth = Math.min(246, ((rightmost - left) * 0.5 + Math.abs(centre - mid)) / slope)
      shift += narrow * (centre - SHOULDER - shift)
      pullback += narrow * Math.max(0, depth - BOOM - 10 * this.clinch - pullback)
    }
    this.trim(shift, dip, pullback)
  }

  private balance(velocity: Readonly<V3>, released?: readonly Released[]): void {
    const { lastVelocity, side } = this
    let dx = velocity.x - lastVelocity.x
    let dz = velocity.z - lastVelocity.z
    let catchUp = Math.max(0, velocity.y - lastVelocity.y)
    copy(velocity, lastVelocity)

    // A sudden change of the thrown body's momentum loads the opposite
    // end of the rig. Resolve the direction in world space before the pan.
    // Ignore gravity, steering and ordinary braking between contacts.
    if (this.impact) {
      const { previous, massRatio, lift } = this.impact
      const { velocity: v, launched } = this.rival!.player!
      const x = v.x - previous.x
      const y = v.y - previous.y
      const z = v.z - previous.z
      copy(v, previous)
      const impulse2 = x * x + y * y + z * z
      let heave = 0
      // Camera samples the last solved step. A wall may also arrest a
      // shove which never lifted the feet.
      const solved = this.world.tick - 1
      const contact = this.lastFlight >= solved || this.rival!.wallTick === solved
      if (this.tracking && contact && impulse2 > 4) {
        const load = massRatio * Math.min(1, 120 / this.reach)
        dx -= x * load
        dz -= z * load
        catchUp += y * load
        // Carry upward through the release; brace down when the flight
        // is arrested, including a horizontal stop after the first plant.
        heave = Math.min(18, Math.sqrt(impulse2) * load) * (launched && y > 2 ? 1 : -1)
      }
      lift.step(0, heave)
    }

    // Listen to the largest nearby descending mass. Only momentum actually
    // arrested on the same section couples into the rig; losing sight of a
    // piece, a split, or releasing a roof into free fall is not a strike.
    let next: Released | undefined
    let strongest = 0
    if (released) {
      const eye = this.camera.eye
      for (let i = 0; i < released.length; i++) {
        const b = released[i]
        const speed = Math.max(0, -b.velocity.y)
        const tracked = b.id === this.fallingId && b.mass === this.fallingMass
        if (!tracked && (b.asleep || b.mass < 300 || speed < 4)) continue
        const x = eye.x - b.position.x
        const y = eye.y - b.position.y
        const z = eye.z - b.position.z
        const range2 = x * x + y * y + z * z + 30 ** 2
        const stopped = this.fallingSpeed - speed
        if (tracked && stopped > 2) {
          const pulse = Math.min(6, (2 * b.mass * stopped) / range2) / Math.sqrt(range2)
          // Direct pressure moves the lens away from the impact, opposite
          // to the lag caused by acceleration at the other end of the boom.
          dx -= x * pulse
          dz -= z * pulse
          catchUp -= y * pulse
        }
        if (b.asleep || speed < 4) continue
        const energy = (b.mass * speed * speed) / range2
        if (energy > strongest) {
          next = b
          strongest = energy
        }
      }
    }
    this.fallingId = next?.id ?? -1
    if (next) {
      this.fallingMass = next.mass
      this.fallingSpeed = -next.velocity.y
    }

    // Resolve actual momentum changes in the current mount axes. A pan
    // during a steady glide is not a turn, nor is free fall a landing.
    const axis = this.pick.direction
    const horizontal = axis.x * side.z - axis.z * side.x
    const across = dx * side.x + dz * side.z
    const ahead = dx * side.z - dz * side.x
    const up = catchUp * horizontal - ahead * axis.y
    const axial = ahead * horizontal + catchUp * axis.y
    const torque = (across - 0.65 * up) / GRAVITY
    this.bank.step(0, clamp(torque, -1.5, 1.5) * 10 * DEG)

    // Give a run more room on the same prime lens. An abrupt stop also
    // carries the rig forward; a gradual coast spends that momentum slowly.
    const speed2 = velocity.x * velocity.x + velocity.z * velocity.z
    this.dolly.step(Math.min(4, speed2 * 0.01), clamp(axial, -22, 22))
  }

  // Protect the physical lens, not the entire intervening arm: a facade
  // beyond the lens envelope is handled by the existing foreground cut.
  // Slide on the sight itself, so even an elevated aim keeps the same pick.
  private clearLens(): void {
    const { camera, sight, lens, world } = this
    const axis = this.axis
    madd(camera.eye, axis, -CLEARANCE, sight.origin)
    copy(axis, sight.direction)
    sight.range = 2 * CLEARANCE
    if (!world.raycast(sight, lens, 'architecture')) return
    // A closed ray includes the resting contact. Don't integrate the
    // rounding residue of a second presentation as another displacement.
    if (sight.range - lens.distance < 1e-8) return

    // Approaching a wall from behind: stay on its near side. If the
    // lens has entered sideways, choose the shorter of the two exits.
    let shift = sight.range - lens.distance
    if (!lens.distance) {
      const travel = this.reach - MIN_BOOM
      madd(camera.eye, axis, travel, sight.origin)
      scale(axis, -1, sight.direction)
      sight.range = travel + CLEARANCE
      world.raycast(sight, lens, 'architecture')
      const enclosed = lens.distance < CLEARANCE
      shift = lens.distance - sight.range
      // A deep tower can contain even the short stop. Don't push through
      // the fighter to escape: look for the rear face instead.
      let back = enclosed ? BOOM : -shift
      copy(axis, sight.direction)
      // Two overlapping floors can swallow both stops. Bracket the
      // outside before accepting a rear exit, even during a sideways pan.
      while (back <= camera.far) {
        madd(camera.eye, axis, -back, sight.origin)
        sight.range = back + CLEARANCE
        world.raycast(sight, lens, 'architecture')
        if (lens.distance >= 2 * CLEARANCE) {
          shift = sight.range - lens.distance
          break
        }
        if (!enclosed) break
        back *= 2
      }
    }
    this.correction += shift
    this.reach += shift
    madd(camera.eye, axis, -shift, camera.eye)
  }

  present(): void {
    this.place(false)
  }

  private place(advance: boolean, released?: readonly Released[], resized = false): void {
    const { aim, player } = this.world
    const { position } = player
    const c = this.camera
    const moved = position.x !== this.originX || position.z !== this.originZ
    this.originX = position.x
    this.originZ = position.z
    c.yaw = this.tracking ? this.profileYaw : aim.yaw
    c.pitch = this.tracking ? this.profilePitch : Math.max(SHALLOW, aim.pitch)
    // Ease out of the shallow stop during pickup, before the arm is
    // loaded. An already elevated sight mustn't cut the view by 26°.
    if (this.rail && aim.pitch < SHALLOW) {
      const stop = HIGH_AIM + (SHALLOW - HIGH_AIM) * (1 - smoothstep(0, 1, Math.abs(this.rail)))
      c.pitch = Math.max(stop, aim.pitch)
    }
    const axis = this.pick.direction
    forward(c.yaw, c.pitch, axis)
    right(c.yaw, this.side)
    if (advance) this.balance(player.velocity, released)
    c.roll =
      clamp(this.bank.value, -0.6 * DEG, 0.6 * DEG) * smoothstep(SHALLOW, SHALLOW + 5 * DEG, c.pitch)
    const drop = this.duelArm * (8 + 15 * this.clinch - (this.impact?.lift.value ?? 0)) + this.dip
    set(c.focus, position.x, this.height.value + SKULL_HEIGHT - drop, position.z)
    const boom = BOOM + 10 * this.clinch * this.duelArm + this.pullback
    madd(c.focus, this.side, SHOULDER + this.shift, c.eye)
    madd(c.eye, axis, -boom, c.eye)
    // Above the shallow stop, elevate the sight without orbiting under the
    // animal. Find the oblique distance to the very same shoulder plane.
    const elevation = this.tracking ? 0 : c.pitch - aim.pitch
    if (elevation) forward(c.yaw, aim.pitch, axis)
    const dolly = clamp(this.dolly.value, -1.5, 5)
    const nominal = (elevation ? boom / Math.cos(elevation) : boom) + dolly
    // Acquire on the unmodified sight before swinging off it. The new
    // view can see past a wall; neither the pick nor the jaw ray may.
    const hoist = this.hoist && smoothstep(0, 1, this.hoist)
    const offer =
      advance &&
      this.world.options.scene === 'play' &&
      !this.rival &&
      !this.rail &&
      !this.following &&
      player.power === 'idle' &&
      player.hp > 0 &&
      aim.pitch > 8 * DEG
        ? this.world.freightReach
        : undefined
    const offset = hoist || this.arc || this.truck || this.lower || this.extension || this.deck || offer
    if (offset) {
      if (advance) {
        this.reach = nominal
        if (dolly) madd(c.eye, axis, -dolly, c.eye)
        this.acquire()
      }
      let arc = this.arc
      let shift = this.shift
      this.reach = boom + this.extension + dolly
      if (hoist) {
        // The street pickup needed a long arm, not the whole throw.
        // Approach the raised load on the viewing arm only. Reserve
        // both the horns and the far end of a missed pick on a phone.
        const field = c.aspect * Math.tan(c.fovY * 0.5)
        const fit = Math.max(MIN_BOOM, (this.outboard + 10) / (0.88 * field))
        this.reach -= hoist * Math.max(0, boom - fit)
        shift =
          smoothstep(0, 1, Math.abs(this.swing)) * (Math.sign(this.swing) * this.outboard - SHOULDER)
        arc += Math.sign(this.rail) * hoist * Math.min(43 * DEG, Math.atan(0.96 * field))
      }
      c.yaw = angleDelta(0, aim.yaw - arc)
      c.focus.y -= this.lower + 4 * hoist
      right(c.yaw, this.side)
      forward(c.yaw, c.pitch, this.axis)
      madd(c.focus, this.side, SHOULDER + shift + this.truck, c.eye)
      if (hoist) {
        // The lifted carriage closes in and swings around the elbow *after*
        // picking. A fast turn can put the load behind that new shoulder
        // even when it fits perfectly on the sight. Fit the actual sphere
        // here, then ease back in rather than pumping with the return stroke.
        const hurl = this.world.hurl
        const body = hurl?.active && hurl.body
        let required = 0
        if (body) {
          const { x, y, z } = body.position
          const slope = 0.88 * Math.tan(c.fovY * 0.5)
          required = this.fitLoad(x - c.eye.x, y - c.eye.y, z - c.eye.z, 0, body.radius, c.pitch, slope)
        }
        const reserve = Math.max(0, required - this.reach)
        if (advance) this.guardArm = Math.max(reserve, this.guardArm - Math.min(1.1, this.guardArm * FOLLOW))
        this.reach += Math.max(reserve, this.guardArm)
        // A tank at the lower edge is technically in view but can lie
        // behind the controls. Lower the carriage in its own film plane
        // as the load enters a corner. Don't change the sight or zoom.
        let drop = 0
        if (body) {
          const x = body.position.x - c.eye.x, y = body.position.y - c.eye.y, z = body.position.z - c.eye.z
          const along = x * this.side.z - z * this.side.x
          const depth = x * this.axis.x + y * this.axis.y + z * this.axis.z + this.reach
          const up = y * Math.cos(c.pitch) - along * this.axis.y
          const half = Math.tan(c.fovY / 2)
          const edge = (Math.abs(x * this.side.x + z * this.side.z) + body.radius) / (depth * half * c.aspect)
          const stop = half * lerp(0.88, 0.48, smoothstep(0.22, 0.46, edge))
          drop = Math.max(0, body.radius * Math.sqrt(1 + stop * stop) - up - depth * stop)
        }
        if (advance) this.guardDrop = Math.max(drop, this.guardDrop - Math.min(0.85, this.guardDrop * FOLLOW))
        const slide = Math.max(drop, this.guardDrop)
        if (slide) {
          c.eye.x += slide * this.side.z * this.axis.y
          c.eye.y -= slide * Math.cos(c.pitch)
          c.eye.z -= slide * this.side.x * this.axis.y
        }
      } else this.guardDrop = this.guardArm = 0
    } else {
      copy(axis, this.axis)
      this.reach = nominal
    }
    this.correction = Math.max(MIN_BOOM - this.reach, this.correction)
    this.reach += this.correction
    const extension = offset ? this.reach : dolly + this.correction
    if (extension) madd(c.eye, this.axis, -extension, c.eye)
    if (this.deck || offer) this.frameDeck(advance, offer)
    // Pilot movement follows the pick. A duel can also bring falling
    // architecture across a stationary eye. Never advance the springs
    // again or overwrite the acquired surface during presentation.
    if (advance || moved || this.rival || resized) this.clearLens()
    if (advance && !offset) this.acquire()
    // The new arm can cross unrelated cover even when the sight doesn't.
    if (offset && this.aperture && !c.cutawayRadius && this.blocked()) c.cutawayRadius = this.aperture
    if (this.tracking && this.aperture) {
      // Centre the opening between the actors, not below the thrower's
      // shoulder. Only cut foreground up to the action plane; the actual
      // jaw-to-target trace still sees every wall.
      const { chest, hold } = this.rival!
      const action = hold?.active ? hold.goal : chest
      const arm = SHOULDER + this.shift
      const dx = action.x - position.x
      const dz = action.z - position.z
      const depth = dx * this.axis.x + dz * this.axis.z + (action.y - c.focus.y) * this.axis.y
      const lead = clamp(depth, 0, 12) * this.opening
      if (advance) {
        // Test the two trunks before centring the opening. A low roof
        // crossing a foot isn't cover; a pier across the grip alone is.
        const limit = this.reach + lead
        const covered =
          this.blocked() ||
          this.blocked(chest, c.eye, limit) ||
          (hold?.active &&
            (this.blocked(action, c.eye, limit) || this.blocked(player.mouth, c.eye, limit)))
        // Feather a crossing over one suspension response. A second
        // presentation of this tick must not move the iris or the rig.
        if (!this.world.tick) this.reveal = covered ? IRIS_TICKS : 0
        else this.reveal = clamp(this.reveal + (covered ? 1 : -1), 0, IRIS_TICKS)
      }
      madd(c.focus, this.side, arm * this.opening, c.focus)
      madd(c.focus, this.axis, lead, c.focus)
      if (this.reveal) {
        const span = Math.max(arm, dx * this.side.x + dz * this.side.z - arm)
        const radius = this.aperture + this.opening * (10 + span * 0.85)
        c.cutawayRadius = smoothstep(0, IRIS_TICKS, this.reveal) * radius
      } else c.cutawayRadius = 0
    } else this.reveal = 0
  }
}
