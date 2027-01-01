import { Response } from '../army/response'
import { createDistrict } from '../city/coast'
import { createLido } from '../city/lido'
import type { CityLayout } from '../city/lido'
import { DamageQueue, firstHit } from '../core/damage'
import { copy, set, v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { FreightReach } from '../core/rail-stock'
import type { Rig } from '../core/rig'
import { beginFrame, createCamera, createFrame } from '../core/scene'
import type { CameraFrame, DrawFrame, TerrainGrid } from '../core/scene'
import type { Condensation } from '../core/squall'
import { Action, isDuel, MAX_ENERGY, MAX_HP, PLAYER_ID, RayHit, STEP } from '../core/world'
import type {
  Aim,
  BodyView,
  BuildingSpec,
  DamageReceiver,
  DebrisSpawn,
  InputFrame,
  PlayerState,
  Ray,
  RaySource,
  RunState,
  SceneOptions,
  World,
} from '../core/world'
import { Backwash } from '../sim/backwash'
import { BlastField } from '../sim/blast'
import { Rubble } from '../sim/debris'
import { Draft } from '../sim/draft'
import { Feedback } from '../sim/effects'
import { Feeders } from '../sim/feeders'
import { Fires } from '../sim/fires'
import { Fixtures } from '../sim/fixtures'
import { Hurl } from '../sim/hurl'
import { Pilot } from '../sim/pilot'
import { Rail } from '../sim/rail'
import { Residents } from '../sim/residents'
import { Rival } from '../sim/rival'
import { Shutters } from '../sim/shutters'
import { Squall } from '../sim/squall'
import { StormCircuit } from '../sim/storm-circuit'
import { Buildings } from '../sim/structures'
import { Ground } from '../sim/terrain'
import { Traffic } from '../sim/traffic'
import { Orbit } from './camera'
import { Dispatch } from './dispatch'
import { RailFoley } from './rail-foley'
import {
  observationCamera,
  replaySetup,
  replayView,
  sampleScenario,
  stageAttack,
} from './scenarios'
import { Weather } from './weather'

// Opt-in CPU profiling only. Cumulative values let the browser separate
// individual frames without resetting a clock during a multi-tick frame.
class Sections {
  readonly ms: Record<string, number> = {}
  start = 0
  lap(name: string): void {
    const now = performance.now()
    this.ms[name] = (this.ms[name] ?? 0) + (now - this.start)
    this.start = now
  }
}

export class Slice implements World {
  readonly viewport: { width: number; height: number }
  readonly camera: CameraFrame
  readonly frame: DrawFrame
  readonly player: PlayerState
  readonly aim: Aim
  readonly run: RunState = { phase: 'playing', score: 0, threat: 0 }
  readonly input: InputFrame = {
    moveRight: 0,
    moveForward: 0,
    lookYaw: 0,
    lookPitch: 0,
    held: 0,
    pressed: 0,
    released: 0,
  }
  readonly damage: DamageQueue
  readonly draft = new Draft(this)
  readonly squall?: Squall
  readonly circuit?: StormCircuit
  spout?: Readonly<Condensation>
  readonly effects: Feedback
  readonly terrain: Ground
  readonly hydraulics?: Backwash
  readonly shutters?: Shutters
  readonly city: CityLayout
  private readonly weather: Weather
  private readonly sections?: Sections
  readonly catalog: readonly BuildingSpec[]
  readonly structures: Buildings
  readonly rubble: Rubble
  private readonly traffic: Traffic | null
  readonly railway?: Rail
  private reach?: FreightReach
  get freightReach(): FreightReach | undefined { return this.reach }
  private readonly railFoley?: RailFoley
  private readonly fixtures: Fixtures | null
  readonly residents: Residents
  readonly dispatch?: Dispatch
  readonly pilot: Pilot | null
  readonly hurl?: Hurl
  readonly rival: Rival | null
  private readonly standing?: number[]
  wrecked = 0
  readonly response: Response | null
  readonly fires: Fires
  readonly feeders?: Feeders
  private readonly orbit: Orbit | null
  private readonly detectors: readonly RaySource[]
  private readonly architecture: readonly RaySource[]
  private readonly receivers: readonly DamageReceiver[]
  private readonly grid: TerrainGrid
  private supportRevision = -1
  private minRevision = -1
  private terrainMin = Infinity
  private nextId = PLAYER_ID + 1
  private damageCount = 0
  private peakAwakeBodies = 0
  private peakContacts = 0
  private peakPendingDamage = 0
  tick = 0

  constructor(
    readonly options: SceneOptions,
    rig: Rig,
    width: number,
    height: number,
    viewIndex = 0,
    breakdown = false,
    rivalRig?: Rig,
  ) {
    if (breakdown) this.sections = new Sections()
    this.viewport = { width, height }
    this.camera = createCamera(width / height)
    this.frame = createFrame(this.camera)
    const { scene, mode = 'rampage' } = options
    const viewer = scene === 'view'
    const battle = scene === 'play' && isDuel(mode)
    if (battle && (!rivalRig || rivalRig.id !== options.rival || options.rival === options.titan))
      throw new Error('Rival Battle needs a second, different kaiju.')
    if (scene === 'play' && mode === 'sandbox') this.run.phase = 'roam'
    const defense =
      (scene === 'play' && mode === 'rampage') ||
      scene === 'jet' ||
      scene === 'peak' ||
      scene === 'surge' ||
      scene === 'carrier'
    const full =
      scene === 'play' ||
      defense ||
      scene === 'span' ||
      scene === 'stomp' ||
      (viewer && options.districtView)
    const build = full ? createDistrict : createLido
    const city = (this.city = build(options, () => this.allocateId()))
    this.grid = this.frame.terrain = city.grid
    this.frame.water = city.water
    if (!viewer) this.frame.retained = city.scenery
    this.weather = new Weather(options, this.frame)
    this.catalog = city.buildings
    this.player = {
      position: copy(city.spawn),
      velocity: v3(),
      yaw: 0,
      mouth: copy(city.spawn),
      hp: MAX_HP,
      energy: MAX_ENERGY,
      power: 'idle',
      charge: 0,
    }
    this.aim = {
      yaw: this.camera.yaw,
      pitch: this.camera.pitch,
      target: v3(),
      targetFound: false,
      hit: new RayHit(),
      obstructed: false,
    }
    replaySetup(this)
    this.effects = new Feedback(this, this.frame)
    this.terrain = new Ground(this, this.grid, city.water)
    this.rubble = new Rubble(this)
    this.structures = new Buildings(this, viewer ? [this.catalog[viewIndex]] : this.catalog)
    if (!viewer && city.water[0]?.charted) {
      if (this.grid.dry) this.shutters = new Shutters(this)
      this.hydraulics = new Backwash(this, this.grid, city.water[0], this.shutters)
      this.terrain.hydraulics = this.hydraulics
      if (this.hydraulics.active) this.frame.flood = this.hydraulics.grid
    }
    this.traffic = viewer ? null : new Traffic(this, city.roads)
    this.fixtures = viewer ? null : new Fixtures(this, city.fixtures)
    this.architecture = this.shutters
      ? [this.structures, this.terrain, this.shutters]
      : [this.structures, this.terrain]
    // Include actual street obstacles, not the firing titan or swarms of chips.
    const cover = [...this.architecture]
    if (this.fixtures) cover.push(this.fixtures)
    this.damage = new DamageQueue(new BlastField(cover, this.traffic ?? undefined, this.effects))
    this.pilot =
      viewer || scene === 'tower' || scene === 'span'
        ? null
        : new Pilot(this, rig, city.bounds, this.frame.particles)
    if (this.pilot) this.rubble.armour(this.pilot)
    if (scene === 'play' && this.pilot)
      this.hurl = new Hurl(this, this.pilot, this.rubble, this.frame.particles)
    this.fires = new Fires(this)
    this.response = defense ? new Response(this, city.roads, this.frame.particles) : null
    if (scene === 'play' && this.frame.sky.rain)
      this.squall = new Squall(this, this.frame.sky.wind, this.frame.particles)
    this.rival = battle ? new Rival(this, rivalRig!) : null
    if (scene === 'play' && options.district === 'sable') {
      this.railway = new Rail(this, this.traffic!, this.frame.particles)
      this.railFoley = new RailFoley(this)
      cover.push(this.railway)
    }
    if (scene === 'play' && !defense) this.standing = this.catalog.map((site) => site.id)

    // Let existing fragments receive a force before the same force creates new
    // ones. Secondary damage always lands in the next wave, not this traversal.
    const receivers: (RaySource & DamageReceiver)[] = [this.rubble]
    if (this.rival) receivers.push(this.rival)
    else if (this.pilot) receivers.push(this.pilot)
    if (this.traffic) receivers.push(this.traffic)
    if (this.railway) receivers.push(this.railway)
    receivers.push(this.structures, this.terrain)
    if (this.shutters) receivers.push(this.shutters)
    if (this.fixtures) receivers.push(this.fixtures)
    if (this.response) receivers.push(this.response)
    this.detectors = receivers
    this.residents = new Residents(this, viewer ? [] : city.roads, this.traffic)
    // People react to the same physical events but never intercept a
    // weapon trace, affect load transfer or become a scoring target.
    if (scene === 'play' || defense) this.feeders = new Feeders(this)
    if (this.squall) this.circuit = new StormCircuit(this)
    const listeners: DamageReceiver[] = [...receivers, this.fires, this.residents]
    if (this.feeders) listeners.push(this.feeders)
    if (this.squall) listeners.push(this.squall)
    if (battle && mode === 'dispatch') {
      this.dispatch = new Dispatch(this)
      listeners.push(this.dispatch.operator, this.dispatch.sheet)
    }
    this.receivers = listeners
    this.orbit = this.pilot && !this.dispatch ? new Orbit(this, this.camera, this.rival) : null
    if (this.orbit) {
      this.orbit.present()
      this.orbit.step()
    } else if (!this.dispatch) observationCamera(this, this.camera)
    this.frame.camera = replayView(this, this.camera)
  }

  get picked() {
    return this.orbit?.picked
  }

  get following() {
    return this.orbit?.following
  }

  get time(): number {
    return this.tick * STEP
  }

  get awakeBodies(): number {
    return this.rubble.awake + this.structures.awake
  }

  get contacts(): number {
    return this.rubble.contacts + this.structures.contacts
  }

  allocateId(): number {
    return this.nextId++
  }

  spawnDebris(fragment: DebrisSpawn): number {
    return this.rubble.spawn(fragment)
  }

  raycast(ray: Ray, out: RayHit, group?: 'architecture'): boolean {
    return firstHit(ray, group === 'architecture' ? this.architecture : this.detectors, out)
  }

  nearby(
    center: Readonly<V3>,
    radius: number,
    visit: (body: BodyView) => void,
    group?: 'wreckage' | 'targets' | 'solids' | 'roadside' | 'wayside',
  ): void {
    const mobile = group !== 'wreckage' && group !== 'roadside' && group !== 'wayside'
    if (mobile) (this.rival ?? this.pilot)?.nearby(center, radius, visit)
    if (group !== 'targets' && group !== 'wayside') {
      this.structures.nearby(center, radius, visit)
      this.shutters?.nearby(center, radius, visit)
    }
    if (mobile) this.traffic?.nearby(center, radius, visit)
    if (mobile) this.railway?.nearby(center, radius, visit)
    if (group !== 'wreckage') {
      this.fixtures?.nearby(center, radius, visit)
      this.response?.nearby(center, radius, visit)
    }
    if (!group || group === 'wreckage' || group === 'roadside')
      this.rubble.nearby(center, radius, visit)
  }

  // Only independent movers can enter a previously clear street between
  // support revisions. Wreckage and shutters already have their own survey.
  movingObstacles(visit: (b: BodyView) => void): void {
    const center = this.player.position
    this.fixtures?.moving(visit)
    ;(this.rival ?? this.pilot)?.nearby(center, Infinity, visit)
    this.traffic?.nearby(center, Infinity, visit)
    this.railway?.nearby(center, Infinity, visit)
    this.response?.nearby(center, Infinity, visit)
  }

  shoot(at: V3, radius: number, amount: number): void {
    this.damage.enqueue({
      kind: 'kinetic',
      source: PLAYER_ID,
      from: at,
      radius,
      amount,
      impulse: 0.6 * amount,
    })
  }

  // Count a site once at the same half-floor threshold as Rampage. In battle
  // the city is shared collateral, and the last hit banks the entire wave.
  private settleArena(): void {
    const sites = this.standing!
    const rival = this.rival
    if (rival && this.run.phase !== 'playing') {
      rival.settle()
      return
    }
    const knockout = rival && (rival.player.hp <= 0 || this.player.hp <= 0)
    if (this.tick % 6 === 0 || knockout) {
      for (let i = sites.length - 1; i >= 0; i--) {
        if (this.structures.detachedFraction(sites[i]) < 0.5) continue
        sites[i] = sites[sites.length - 1]
        sites.pop()
        this.wrecked++
      }
    }
    if (!rival) return
    rival.settle()
    if (!this.dispatch) this.run.score = this.wrecked * 500 + this.duelDamage + this.knockoutBonus
  }

  get duelDamage(): number {
    return this.rival
      ? Math.round(10000 * (1 - Math.max(0, this.rival.player.hp) / this.rival.maxHp))
      : 0
  }

  get knockoutBonus(): number {
    return this.rival && this.rival.player.hp <= 0 && this.player.hp > 0
      ? 5000 + Math.ceil(this.player.hp) * 5
      : 0
  }

  step(input: InputFrame): void {
    const cpu = this.sections
    if (cpu) cpu.start = performance.now()
    this.tick++
    this.frame.time = this.time
    const lightning = this.weather.step(this.effects)
    if (this.squall) {
      this.squall.step(lightning)
      this.spout = this.squall.column
    }
    if (this.dispatch) this.dispatch.steer()
    else sampleScenario(this, input, this.input)
    if (this.response && this.options.scene !== 'play') stageAttack(this, this.response)
    const carrier = this.run.phase === 'victory' ? this.response : null
    this.orbit?.step(
      carrier?.deck?.position ?? carrier?.bastion.unit?.position,
      this.structures.falling,
    )
    const locked = !!this.dispatch || this.following === 'rival'
    this.hurl?.prepare(locked)
    // With two live muzzles solve both poses before tracing either
    // weapon. Preserve the ordinary single-shot ordering otherwise.
    const paired = !!this.rival && this.run.phase === 'playing' &&
      this.rival.player.charge > 0 && !!(this.input.held & Action.Power)
    this.pilot?.step(locked, paired)
    this.rival?.step(paired)
    this.orbit?.present()
    cpu?.lap('pilot')
    if (this.railway) {
      this.railway.step()
      this.railFoley!.step()
      cpu?.lap('rail')
    }
    this.traffic?.step(this.frame.sky.rain ? this.frame.particles : undefined)
    cpu?.lap('traffic')
    this.response?.step()
    cpu?.lap('army')
    this.circuit?.step(lightning)
    const delivered = this.damage.dispatch(this.receivers)
    this.damageCount += delivered
    cpu?.lap('damage')
    this.shutters?.step()
    this.structures.step()
    cpu?.lap('structures')
    this.feeders?.step()
    cpu?.lap('feeders')
    this.hurl?.couple()
    this.rival?.hurl.couple()
    this.rubble.step()
    this.hurl?.observe()
    this.rival?.hurl.observe()
    cpu?.lap('rubble')
    this.terrain.step()
    this.fixtures?.step(this.supportRevision !== this.grid.revision)
    this.supportRevision = this.grid.revision
    cpu?.lap('streets')
    this.fires.step()
    this.residents.step()
    cpu?.lap('residentsAndFires')
    this.response?.settle()
    if (this.standing) this.settleArena()
    cpu?.lap('settle')
    if (this.hydraulics) {
      this.hydraulics.advance()
      this.frame.flood = this.hydraulics.active ? this.hydraulics.grid : null
    }
    cpu?.lap('hydraulics')
    this.effects.step()
    this.dispatch?.step(input)
    cpu?.lap('effects')
    if (this.player.hp <= 0) this.run.phase = 'defeat'
    if (this.railway && !this.dispatch) {
      const free = (this.run.phase === 'playing' || this.run.phase === 'roam') &&
        !this.player.launched && !this.pilot!.poise?.staggered
      this.reach = free ? this.pilot!.arsenal.freightReach() : undefined
    }
    this.peakAwakeBodies = Math.max(this.peakAwakeBodies, this.awakeBodies)
    this.peakContacts = Math.max(this.peakContacts, this.contacts)
    this.peakPendingDamage = Math.max(this.peakPendingDamage, delivered, this.damage.pending)
  }

  draw(): DrawFrame {
    const { frame, sections: cpu } = this
    if (cpu) cpu.start = performance.now()
    beginFrame(frame, this.time)
    frame.voltage = this.feeders?.voltage
    frame.spout = this.spout
    this.weather.draw()
    this.terrain.draw(frame)
    this.structures.draw(frame)
    this.shutters?.draw(frame)
    cpu?.lap('cityDraw')
    this.rubble.draw(frame)
    cpu?.lap('rubbleDraw')
    this.railway?.draw(frame)
    this.traffic?.draw(frame)
    this.residents.draw(frame)
    cpu?.lap('streetDraw')
    this.pilot?.draw(frame)
    this.rival?.draw(frame)
    this.response?.draw(frame)
    this.fires.draw(frame)
    this.feeders?.draw(frame)
    this.circuit?.draw(frame)
    this.effects.draw(frame)
    cpu?.lap('effectsDraw')
    if (this.dispatch) frame.damage = 0
    if ((!this.orbit && !this.dispatch) || frame.camera !== this.camera) set(frame.camera.shake, 0, 0, 0)
    return frame
  }

  resize(width: number, height: number): void {
    this.viewport.width = width
    this.viewport.height = height
    const aspect = width / height
    const changed = this.camera.aspect !== aspect
    this.frame.camera.aspect = this.camera.aspect = aspect
    if (changed) {
      this.orbit?.resize()
      this.dispatch?.lens.resize()
    }
  }

  snapshot(benchmark = false): Record<string, unknown> {
    // Telemetry owns its vectors. A caller can compare snapshots after stepping
    // again without retaining any borrowed views or cloning the city/rig.
    const { player, aim, grid } = this
    const { camera } = this.frame
    // Benchmarks sample each frame. Do not turn map inspection (including
    // one support trace per building) into part of the measured workload.
    if (!benchmark && this.minRevision !== grid.revision) {
      let min = Infinity
      for (let i = 0; i < grid.heights.length; i++) min = Math.min(min, grid.heights[i])
      this.terrainMin = min
      this.minRevision = grid.revision
    }
    const gates = !benchmark && this.shutters
    const craneRoad = gates ? { depth: 0, tanks: 0, police: 0 } : undefined
    if (craneRoad) this.response?.craneRoad(craneRoad)
    return {
      ...this.options,
      mode: this.options.mode ?? 'rampage',
      hero: !benchmark && this.frame.skin?.hero ? { ...this.frame.skin.hero } : undefined,
      opponent: this.rival?.snapshot(benchmark),
      dispatch: benchmark ? undefined : this.dispatch?.snapshot(),
      hurl: benchmark ? undefined : this.hurl?.snapshot(),
      power: benchmark ? undefined : this.feeders?.snapshot(),
      circuit: benchmark ? undefined : this.circuit?.snapshot(),
      wrecked: this.response?.mission.payout.buildings.count ?? this.wrecked,
      following: this.following,
      craneRoad,
      shutters: gates
        ? [0, 1, 2].map((index) => ({
            id: gates.id(index),
            crest: Number.isFinite(gates.crest(index)) ? gates.crest(index) : null,
            cause: { ...gates.cause(index) },
          }))
        : undefined,
      split: this.sections ? { ...this.sections.ms } : undefined,
      tick: this.tick,
      time: this.time,
      viewport: { ...this.viewport },
      input: { ...this.input },
      run: { ...this.run },
      army: benchmark ? undefined : this.response?.snapshot(),
      residents: benchmark ? undefined : this.residents.snapshot(),
      hydraulics: benchmark ? undefined : this.hydraulics?.snapshot(),
      ships: benchmark ? undefined : this.fixtures?.ships(),
      floodTraffic: benchmark ? undefined : this.traffic?.floodSnapshot(),
      railway: benchmark ? undefined : this.railway?.snapshot(),
      freightReach: !benchmark && this.reach ? {
        id: this.reach.wagon.id,
        role: this.reach.wagon.role,
        mass: this.reach.wagon.load!.mass,
        edge: copy(this.reach.edge),
        side: this.reach.side,
        committed: this.reach.committed,
      } : undefined,
      floodFire: benchmark ? undefined : this.fires.floodSnapshot(),
      fireCount: this.fires.count,
      fires: benchmark ? undefined : this.fires.snapshot(),
      stroke: this.pilot?.arsenal.active?.move,
      attacks:
        benchmark || !this.pilot
          ? undefined
          : [Action.Combo, Action.Smash, Action.Tail, Action.Stomp, Action.Roar, Action.Power].map(
              (action) => this.pilot!.arsenal.fraction(action),
            ),
      camera: {
        ...camera,
        eye: copy(camera.eye),
        focus: copy(camera.focus),
        shake: copy(camera.shake),
      },
      player: {
        ...player,
        position: copy(player.position),
        velocity: copy(player.velocity),
        mouth: copy(player.mouth),
      },
      aim: {
        ...aim,
        target: copy(aim.target),
        hit: {
          kind: aim.hit.kind,
          id: aim.hit.id,
          part: aim.hit.part,
          distance: Number.isFinite(aim.hit.distance) ? aim.hit.distance : null,
          point: copy(aim.hit.point),
          normal: copy(aim.hit.normal),
        },
      },
      structures: benchmark
        ? undefined
        : this.structures.buildings.map((spec) => {
            const detachedFraction = this.structures.detachedFraction(spec.id)
            const top = this.structures.supportHeight(spec.x, spec.z, Infinity)
            return {
              ...spec,
              detachedFraction,
              supportedFraction: 1 - detachedFraction,
              centerSupportY: Number.isFinite(top) ? top : null,
            }
          }),
      awakeBodies: this.awakeBodies,
      peakAwakeBodies: this.peakAwakeBodies,
      awakeStructures: this.structures.awake,
      awakeRubble: this.rubble.awake,
      rubble: this.rubble.count,
      traffic: this.traffic?.count ?? 0,
      fixtures: this.fixtures?.count ?? 0,
      contacts: this.contacts,
      peakContacts: this.peakContacts,
      damageCount: this.damageCount,
      pendingDamage: this.damage.pending,
      peakPendingDamage: this.peakPendingDamage,
      terrainMin: benchmark ? undefined : this.terrainMin,
      terrainRevision: grid.revision,
      weather: benchmark
        ? undefined
        : { ...this.frame.sky, sun: copy(this.frame.sky.sun), wind: copy(this.frame.sky.wind) },
      spout: !benchmark && this.spout ? { ...this.spout } : undefined,
      waves: benchmark ? undefined : Array.from(this.frame.ripples),
    }
  }
}
