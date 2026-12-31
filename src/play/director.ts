import { clamp, copy, lengthSq, lerp, lerp3, set, smoothstep, v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { CameraFrame, DrawFrame } from '../core/scene'
import { MAX_HP, STEP } from '../core/world'
import type { Hurl } from '../sim/hurl'
import type { RailWreck } from '../sim/rail-wreck'
import type { AudioEngine } from './audio'
import { Dashcam } from './dashcam'
import { flightGuide, sideline, type FlightLens, type Trajectory } from './flight-view'
import { Footage } from './footage'
import { logWreck, RailTake, type RailPath } from './rail-path'
import { PressureTrack, ReplayPath, VentPath } from './replay-path'
import type { Slice } from './slice'
import { SoundReel } from './sound-reel'
import { Witness } from './witness'

// The shot tracks two moving subjects independently of the player's orbit.
// Keep a little more than the length of the film, even on a sparse display.
const HISTORY = 8 * 60
const RUNOUT = 148
const shots = ['Director', 'Flyover', 'Ringside', 'Orbit', 'Dashcam', 'Witness'] as const
const speeds = [0.5, 1, 1.5] as const

export class Director {
  private readonly film = new Footage()
  private readonly positions = new Float32Array(HISTORY * 6)
  private flights?: Float32Array
  private release = -Infinity
  private trackedThrough = -Infinity
  private launcher = 0
  private receivedFrom = -Infinity
  private flight?: Trajectory
  private readonly perch = v3()
  private lensAspect = 0
  private lens?: FlightLens
  private path?: ReplayPath | VentPath | RailPath
  private rail?: RailTake
  private pressure?: PressureTrack
  private readonly vent = v3()
  private pathMode = 0
  private pathAspect = 0
  private readonly sound = new SoundReel()
  private readonly site = v3()
  private hitAt = -Infinity
  private impact = 0
  private strength = 0
  private kind = ''
  private hp = MAX_HP
  private opponent: number
  private ending = false
  private frame: DrawFrame | null = null
  private start = 0
  private end = 0
  private peak = 0
  private yaw = 0
  private elapsed = 0
  private cursor = 0
  private speed = 1
  private camera = 0
  private siteShot = false
  private witness?: Witness
  private cab?: Dashcam | null
  title = ''

  constructor(
    private readonly w: Slice,
    private readonly audio: AudioEngine,
  ) {
    this.opponent = w.rival?.maxHp ?? 0
    this.sample()
  }

  // Store only audible one-shots accepted by the live mixer, not all the
  // potential sounds of a collapsing tower. No recorded audio or file I/O.
  readonly heard: NonNullable<AudioEngine['heard']> = (cue, at, gain, rate, source) => {
    this.sound.record(this.w, this.w.frame.camera.eye, cue, at, gain, rate, source)
  }

  private mark(kind: string, strength: number, at?: Readonly<V3>): boolean {
    const tick = this.w.tick
    if (strength < this.strength * (1 - smoothstep(45, 180, tick - this.hitAt))) return false
    this.hitAt = tick
    this.kind = kind
    this.rail = undefined
    this.strength = strength
    if (at) copy(at, this.site)
    return true
  }

  private projectile(payload: Hurl, slot: number): void {
    const { throwTick, impactTick } = payload
    const { tick } = this.w
    const hit = tick === impactTick
    if (!hit && !payload.active && !payload.flying) return
    const at = hit ? payload.landing : payload.body?.position
    if (!at) return
    // Parallel throws keep separate slots, even if they strike in reverse
    // order. A catch is different: one material body changes hands.
    const p = this.flights ??= new Float32Array(HISTORY * 6)
    const i = (tick % HISTORY) * 6 + slot
    p[i] = at.x
    p[i + 1] = at.y
    p[i + 2] = at.z
    const caught = tick === payload.catchTick
    if (caught) {
      this.receivedFrom = this.w.rival!.hurl.throwTick
      const first = Math.max(tick - HISTORY + 1, this.receivedFrom - 8)
      for (let t = first; t < tick; t++) {
        const k = (t % HISTORY) * 6
        p[k] = p[k + 3]
        p[k + 1] = p[k + 4]
        p[k + 2] = p[k + 5]
      }
    }
    // Damage arrives one tick later. Keep it from overwriting the shot
    // that caused it; a later knockout still takes precedence.
    const origin = payload.returning ? this.receivedFrom : throwTick
    if (caught || hit || tick === throwTick) {
      const title = caught ? 'Catch' : payload.returning ? 'Return' : 'Hurl'
      const rank = caught ? 9.5 : payload.returning ? hit ? 11 : 10 : hit ? 8.25 : 7.4
      if (this.mark(title, rank, at)) {
        this.launcher = slot
        this.release = origin
      }
    }
    if (this.release === origin && this.launcher === slot && (!payload.active || payload.returning))
      this.trackedThrough = tick
  }

  private derailment(hit: RailWreck): void {
    // An almost stationary car can lose support without making a spectacle.
    // A coupled run-out belongs to the initiating strike, not a succession
    // of new peaks. Keep the strongest neighbour for the widening frame.
    if (hit.energy < 250) return
    const rail = this.rail
    if (rail && hit.tick - rail.hit.tick <= RUNOUT) {
      const prior = rail.hit
      if (hit.energy < prior.energy * 2.5 && Math.hypot(prior.at.x - hit.at.x, prior.at.z - hit.at.z) < 32) {
        if (hit.car !== prior.car && hit.energy > (rail.linked?.energy ?? 0)) rail.linked = logWreck(hit)
        return
      }
    }
    // Beat falling rubble on a hard dispatch, but not a launch or catch.
    const rank = 5 + 2.2 * smoothstep(250, 1800, hit.energy) + (hit.fuel ? 0.1 : 0)
    if (this.mark('Derailment', rank, hit.at)) {
      this.rail = new RailTake(this.w, hit, this.w.catalog)
    }
  }

  sample(): void {
    const { tick, player, rival, response, run, structures } = this.w
    this.audio.capture(this.sound, this.w, rival?.player)
    const i = (tick % HISTORY) * 6
    const p = this.positions
    // The mouth's elevation follows a genuine fall; its horizontal swing
    // would whip the camera around on every bite. Track the pelvis in XZ.
    p[i] = player.position.x
    p[i + 1] = Math.max(8, player.mouth.y * 0.56)
    p[i + 2] = player.position.z
    if (rival) {
      p[i + 3] = rival.player.position.x
      p[i + 4] = Math.max(8, rival.chest.y * 0.84)
      p[i + 5] = rival.player.position.z
    }
    const loss = this.hp - player.hp
    this.hp = player.hp
    if (run.phase === 'defeat' || run.phase === 'victory') {
      const ship = response?.deck ?? response?.bastion.unit
      if (
        !this.ending ||
        (run.phase === 'victory' &&
          ship &&
          (response?.deck ? !response.deck.landed : response?.bastion.unit?.mode === 'fall'))
      ) {
        this.mark(
          run.phase === 'defeat' ? 'Last stand' : rival ? 'Knockout' : 'Final strike',
          100,
          ship?.position,
        )
      }
      this.ending = true
      return
    }
    if (this.ending) {
      this.ending = false
      this.strength = 0
    }
    if (rival && run.phase === 'playing') {
      const hit = Math.max(loss, this.opponent - rival.player.hp)
      this.opponent = rival.player.hp
      const { front } = rival
      if (front.active || tick - front.end <= RUNOUT) {
        const track = this.pressure ??= new PressureTrack(HISTORY)
        track.record(tick, front, player.mouth, rival.player.mouth)
        if (front.age >= 6 && (front.active || front.end === tick)) {
          const rank = front.active ? 8 + 2 * front.pressure : 9.5 + 3 * front.pressure
          if (this.mark('Pressure lock', rank)) {
            track.start = front.start
            track.peak = tick
          }
        }
      }
      if (rival.wallTick === tick) this.mark('Wall slam', 10)
      else if (rival.throwTick === tick) this.mark('Throw', 9)
      else if (hit > 0.5) this.mark('Clash', 2 + Math.min(6, hit / 12))
    } else if (loss > 25) this.mark('Under fire', 2)
    const payload = this.w.hurl
    if (rival?.hurl) this.projectile(rival.hurl, 3)
    if (payload) this.projectile(payload, 0)
    if (payload && !rival) {
      const a = payload.body
      // Ease the second subject out of the shoulder, follow the actual
      // flight, then hold on the impact even if the fragment disintegrates.
      const flight = payload.throwTick > Math.max(payload.impactTick, payload.brokenTick)
      const at = payload.active || flight ? a?.position :
        tick - payload.impactTick < 150 ? payload.landing : undefined
      const j = i === 0 ? p.length - 6 : i - 6
      const speed = payload.active ? 0.12 : 0.34
      p[i + 3] = at ? lerp(p[j + 3], at.x, speed) : p[i]
      p[i + 4] = at ? lerp(p[j + 4], at.y, speed) : p[i + 1]
      p[i + 5] = at ? lerp(p[j + 5], at.z, speed) : p[i + 2]
    }
    const diversion = this.w.circuit?.diversion
    if (diversion) this.mark('Lightning strike', 8.5, diversion)
    const jet = this.w.fires.backdraft
    if (jet.tick === tick && this.mark('Backdraft', 7 + jet.strength, jet.lip)) {
      copy(jet.axis, this.vent)
      this.site.x += 6 * this.vent.x
      this.site.z += 6 * this.vent.z
    }
    const wreck = this.w.railway?.wreck
    if (wreck?.tick === tick) this.derailment(wreck)
    if (this.rail && tick - this.hitAt <= RUNOUT) {
      if (tick > this.hitAt) this.rail.guard(this.w)
      // Once dispatched, the consist and its falling neighbours are
      // one event. A secondary slab must not steal the initiating hit.
      return
    }
    if (tick % 6 !== 0) return
    // Use momentum, not a score increment. This also finds collapses in the
    // unscored sandbox and a toppling upper storey before it reaches grade.
    let best = 1100
    let point: Readonly<V3> | undefined
    for (const body of structures.falling) {
      if (body.asleep || body.position.y < 2) continue
      const value = body.mass * Math.min(24, Math.sqrt(lengthSq(body.velocity)))
      if (value > best) {
        best = value
        point = body.position
      }
    }
    if (point) this.mark('Collapse', Math.min(7, 2 + Math.log(best / 1100)), point)
  }

  record(frame: DrawFrame): void {
    this.witness = undefined
    this.cab = undefined
    this.film.record(frame, this.w.tick)
  }

  get ready(): boolean {
    return this.film.count >= 3 && this.film.lastTick - this.film.firstTick >= 24
  }

  get highlight(): string {
    const age = this.w.tick - this.hitAt
    return this.ready && this.hitAt >= this.film.firstTick && age < 170 && this.strength >= 4
      ? this.kind
      : ''
  }

  get shot(): string {
    return shots[this.camera]
  }

  get rate(): number {
    return speeds[this.speed]
  }

  get progress(): number {
    return this.end === this.start ? 0 : (this.cursor - this.start) / (this.end - this.start)
  }

  angle(step: number): void {
    this.camera = (this.camera + step + shots.length) % shots.length
    if (this.shot !== 'Dashcam') return
    if (this.cab === undefined) {
      this.cab = Dashcam.find({
        history: this.film.history,
        lots: this.w.catalog,
        positions: this.positions,
        start: this.start,
        end: this.end,
        peak: this.peak,
        site: this.siteShot ? this.site : undefined,
        vent: this.title === 'Backdraft' ? this.vent : undefined,
        rail: this.title === 'Derailment' ? this.rail : undefined,
        fixtures: this.w.city.fixtures,
        duel: !!this.w.rival,
        flight: this.flight,
        cues: this.sound.cues,
      }) ?? null
    }
    // No safe sedan pointed at the action in this clip. Keep cycling in
    // the requested direction rather than inventing a drive down the road.
    if (!this.cab) this.camera += Math.sign(step)
  }

  tempo(step: number): void {
    this.speed = clamp(this.speed + step, 0, speeds.length - 1)
  }

  // Freeze the cut immediately on input. A second key before the next
  // presentation can still choose the lens without projecting all the
  // people, vehicles, audio and lighting once for an unseen angle.
  prime(): void {
    const { firstTick, lastTick } = this.film
    const recent = this.hitAt >= firstTick
    this.title = recent ? this.kind : this.w.rival ? 'Duel' : 'City cam'
    this.peak = recent
      ? this.hitAt
      : Math.round(lastTick - Math.min(50, (lastTick - firstTick) * 0.35))
    const exchange = this.title === 'Catch' || this.title === 'Return'
    const lead = exchange ? Math.min(this.peak - 172, this.release - 38) : this.peak - 172
    this.start = Math.max(firstTick, lead, lastTick - HISTORY + 1)
    this.end = Math.min(lastTick, this.peak + RUNOUT)
    this.lensAspect = 0
    this.path = undefined
    this.flight = exchange || this.title === 'Hurl' ? {
      positions: this.flights!, slot: this.launcher, launch: this.release,
      finish: Math.min(this.trackedThrough, this.end),
      touch: exchange ? this.w.hurl!.touchTick : undefined,
      caught: exchange ? this.w.hurl!.catchTick : undefined,
      returned: this.title === 'Return' ? this.w.hurl!.throwTick : undefined,
    } : undefined
    this.peak = clamp(this.peak, this.start, this.end)
    this.impact = this.peak - this.start
    this.siteShot = this.title === 'Collapse' || this.title === 'Final strike' || this.title === 'Backdraft' ||
      this.title === 'Lightning strike' || this.title === 'Derailment' || (this.title === 'Hurl' && !this.w.rival)
    this.cursor = this.start
    this.camera = this.elapsed = 0
    this.speed = 1
    this.sound.begin(this.start, this.film.history)
    const i = (this.peak % HISTORY) * 6
    const p = this.positions
    const dx = (this.siteShot ? this.site.x : p[i + 3]) - p[i]
    const dz = (this.siteShot ? this.site.z : p[i + 5]) - p[i + 2]
    this.yaw = this.siteShot || this.w.rival ? Math.atan2(dx, -dz) : this.w.player.yaw
    this.frame = this.film.at(this.start)
    this.audio.replay(this.frame, this.sound)
  }

  begin(): DrawFrame {
    this.prime()
    const frame = this.compose()
    this.film.refine(frame)
    return frame
  }

  advance(seconds: number): DrawFrame | null {
    const duration = this.end - this.start
    this.elapsed += (seconds * this.rate) / (1.24 * STEP)
    if (this.elapsed >= duration) return null
    // The shutter eases to roughly a third speed at the actual hit, on
    // both sides of the cut. Absolute time avoids frame-rate integration drift.
    const dt = this.elapsed - this.impact
    const span = dt < 0 ? this.impact : duration - this.impact
    const u = Math.abs(dt) / Math.max(span, 1)
    this.cursor = this.peak + dt * (0.37 + 0.63 * u * (2 - u))
    this.frame = this.film.at(this.cursor)
    const frame = this.compose()
    this.sound.cursor = this.cursor
    this.sound.speed = 0.65 + u * 0.28
    // A paused source exposure can still get a new lens or a different angle.
    this.film.refine(frame)
    return frame
  }

  private compose(): DrawFrame {
    const frame = this.frame!
    const c = frame.camera
    c.aspect = this.w.camera.aspect
    set(c.shake, 0, 0, 0)
    frame.damage = 0
    if (shots[this.camera] === 'Dashcam') {
      this.cab!.compose(c, this.cursor, frame.sky.rain)
      return frame
    }
    if (shots[this.camera] === 'Witness') {
      // A distant chain collapse can be unrelated to the action on the street.
      // Keep both duelists; only a final strike outranks the nearby titan.
      if (this.witness?.aspect !== c.aspect) {
        this.witness = new Witness(this.w, {
          history: this.film.history,
          positions: this.positions,
          start: this.start,
          end: this.end,
          peak: this.peak,
          site: (this.siteShot && !this.w.rival) || this.flight ? this.site : undefined,
          flight: this.flight,
          wreck: this.title === 'Derailment' ? this.rail?.hit : undefined,
          linked: this.title === 'Derailment' ? this.rail?.linked : undefined,
          strike: this.title === 'Final strike',
          cues: this.sound.cues,
        })
      }
      this.witness.compose(c, this.cursor)
      return frame
    }
    const automatic = this.camera === 0
    const flight = automatic ? this.flight : undefined
    if (flight && this.cursor >= this.release - 7) {
      this.followFlight(c, flight)
      return frame
    }
    // Give the incoming train a full second to travel through the close
    // composition. Don't insert a flash of flyover on an abbreviated reel.
    const rail = this.title === 'Derailment' ? this.rail : undefined
    const cut = !automatic || flight ? this.end : rail
      ? this.peak - this.start < 90 ? this.start : this.peak - 64
      : Math.max(this.start, this.peak - 21)
    const mode = this.camera === 3 ? 'Orbit' :
      this.camera === 2 || automatic && this.cursor >= cut ? 'Ringside' : 'Flyover'
    const key = automatic && mode === 'Ringside' ? -1 : this.camera
    if (!this.path || this.pathMode !== key || this.pathAspect !== c.aspect) {
      const site = this.siteShot && !this.flight ? this.site : undefined
      const pair = site ? this.title === 'Lightning strike' : !!this.w.rival || !!this.flight
      const low = automatic && mode === 'Ringside'
      const stop = flight ? this.release - 7 : low ? this.end : cut
      if (flight) this.flightLens(c, flight)
      this.path = undefined
      if (mode === 'Ringside') {
        if (rail) this.path = rail.scout(low ? cut : this.start, this.end, this.film.history)
        else if (this.title === 'Backdraft')
          this.path = VentPath.scout(this.site, this.vent, this.peak, this.w.catalog, this.film.history)
      }
      this.path ??= new ReplayPath(low ? cut : this.start, stop, this.positions, this.w.catalog,
        this.yaw, c.aspect, mode, pair, site, flight ? this.perch : undefined, this.flight,
        automatic && this.title === 'Pressure lock' ? this.pressure : undefined,
        this.flight || this.title === 'Throw' ? this.film.history : undefined)
      this.pathMode = key
      this.pathAspect = c.aspect
    }
    this.path.compose(c, this.cursor)
    return frame
  }

  private flightLens(c: CameraFrame, flight: Trajectory) {
    if (!this.lens || this.lensAspect !== c.aspect) {
      this.lensAspect = c.aspect
      this.lens = sideline(flight, this.film.history, this.w.catalog, this.start, this.end, c.aspect, this.yaw, this.perch)
    }
    return this.lens
  }

  // The sideline lens pans with the departing mass. Cut just before
  // release, with the claw still in view. Use the *recorded* trajectory:
  // no extra ballistic extrapolation, even when the impact recycles it.
  private followFlight(c: CameraFrame, flight: Trajectory): void {
    const { positions: p, finish: last, slot, launch } = flight
    const to = (last % HISTORY) * 6 + slot
    const lens = this.flightLens(c, flight)
    copy(lens.second && this.cursor >= lens.second.tick ? lens.second.eye : this.perch, c.eye)
    const aim = flightGuide(flight, this.start, this.cursor, lens.lead, c.focus)
    let glass = lens.glass
    if (lens.launchFace) {
      const settle = clamp((flight.touch ?? last) - launch - 8, 14, 36)
      const hold = 1 - smoothstep(launch - 4, launch + settle, this.cursor)
      lerp3(aim, lens.launchFace, lens.launchPull * hold, aim)
      glass = lerp(glass, lens.launchLens, hold)
    }
    if (lens.catchAim) {
      const caught = flight.caught!, touch = flight.touch ?? caught
      const hold = smoothstep(touch - 18, touch, this.cursor) * (1 - smoothstep(caught, caught + 20, this.cursor))
      lerp3(aim, lens.catchAim, 0.38 * hold, aim)
      // Don't rack out and immediately in again between the catch and cast.
      glass = lerp(glass, lens.catchLens, lens.returnAim
        ? smoothstep(touch - 18, touch, this.cursor) * (1 - smoothstep(flight.returned!, flight.returned! + 17, this.cursor))
        : hold)
    }
    if (lens.returnAim) {
      const cast = flight.returned!
      const hold = smoothstep(cast - 23, cast, this.cursor) * (1 - smoothstep(cast, cast + 17, this.cursor))
      lerp3(aim, lens.returnAim, 0.39 * hold, aim)
      glass = lerp(glass, lens.returnLens, hold)
    }
    if (lens.reaction) {
      const hold = smoothstep(last - 38, last - 2, this.cursor)
      lerp3(aim, lens.reaction, 0.55 * hold, aim)
      glass = lerp(glass, lens.endLens, hold)
    } else if (flight.caught === undefined || flight.returned !== undefined) {
      aim.y -= Math.min(6, Math.max(0, p[to + 1] - 5)) * smoothstep(last + 6, last + 98, this.cursor)
    }
    const x = aim.x - c.eye.x, z = aim.z - c.eye.z
    c.yaw = Math.atan2(x, -z)
    c.pitch = Math.atan2(c.eye.y - aim.y, Math.hypot(x, z))
    c.roll = c.cutawayRadius = 0
    c.fovY = 2 * Math.atan(glass) + 0.17 * smoothstep(last, last + 80, this.cursor)
  }

  restore(): void {
    this.audio.replay(null)
    this.film.restore(this.w.frame)
    this.frame = null
  }

  snapshot() {
    const film = this.film
    const camera = this.frame?.camera
    const cab = camera?.cab
    return {
      ready: this.ready,
      first: film.firstTick,
      last: film.lastTick,
      samples: film.count,
      bytes: film.bytes,
      active: !!camera,
      shot: this.shot,
      rate: this.rate,
      title: this.title,
      progress: this.progress,
      sourceTick: this.cursor,
      impactTick: this.peak,
      wreck: this.title === 'Derailment' && this.rail ? {
        ...logWreck(this.rail.hit), linked: this.rail.linked && logWreck(this.rail.linked),
      } : undefined,
      flight: this.flight && {
        launch: this.flight.launch, caught: this.flight.caught,
        returned: this.flight.returned, finish: this.flight.finish,
      },
      eye: camera && copy(camera.eye),
      cab: cab && {
        index: cab.index, position: copy(cab.position), speed: cab.speed,
        brake: cab.brake, stage: cab.stage, jolt: cab.jolt, wiper: cab.wiper,
        swayRight: cab.swayRight, swayBack: cab.swayBack,
      },
    }
  }
}

