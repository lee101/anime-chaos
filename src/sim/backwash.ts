import type { FloodGrid, TerrainGrid, WaterPlane } from '../core/scene'
import { GRAVITY } from '../core/world'
import type { Hydraulics, Ray, RayHit, WetSample, World } from '../core/world'
import { AIR_WORK, Basin, CAPILLARY, RHO } from './basin'
import { Bore } from './bore'
import { Impound } from './impound'
import type { Shutters } from './shutters'
import { Sills } from './sills'
import { Sounding } from './sounding'
import { Swash } from './swash'

// Sample only Bore's linear drag loss, rho * 0.035 * q²/H per second
// per square metre. The roller mixes bubbles down into the moving face,
// not just a film at its tip. This is not another stress on the face.
const SPILL_RATE = (RHO * 0.035) / AIR_WORK

// Bodies read the last completed surface for the entire game tick. Work is
// booked on live staggered faces immediately, so two receivers cannot spend
// the same moving water even if no frame is submitted between their steps.
export class Backwash implements Hydraulics {
  readonly basin: Basin
  readonly grid: FloodGrid
  private readonly bore: Bore
  private readonly driver: Impound
  private readonly sills: Sills
  private readonly sounding: Sounding
  private readonly swash: Swash
  private published: boolean
  private windWake = false
  private drawCount = 0
  private drawWork = 0
  private plungeCount = 0
  private plungeWork = 0
  private returns = 0
  private impulse = 0
  private lastDraw = -1
  private lastPlunge = -1
  private lastExchange = -1

  constructor(
    private readonly world: World,
    ground: TerrainGrid,
    sea: WaterPlane,
    shutters?: Shutters,
  ) {
    const b = (this.basin = new Basin(ground, sea, world.terrain))
    this.grid = b.grid
    this.sills = new Sills(b, world, shutters)
    this.bore = new Bore(b)
    this.sounding = new Sounding(b)
    this.driver = new Impound(b, this.sounding)
    this.swash = new Swash(world, b)
    this.sounding.publish()
    // A single plane cannot describe the initial head across a dry dock.
    // Publish it without waking the solver or waiting for the first impulse.
    this.published = ground.dry !== undefined
  }

  get active(): boolean {
    return this.published
  }

  get high(): number {
    return this.grid.high
  }

  atRest(first: number, last: number, width: number): boolean {
    return this.published && this.sounding.atRest(first, last, width)
  }

  level(x: number, z: number): number {
    return this.published ? this.sounding.level(x, z) : this.world.terrain.water(x, z)
  }

  film(x: number, z: number): number {
    return this.published ? this.sounding.film(x, z) : 0
  }

  sample(x: number, z: number, out: WetSample): boolean {
    return this.published && this.sounding.sample(x, z, out)
  }

  trace(ray: Ray, nearest: RayHit): void {
    this.sounding.trace(ray, nearest)
  }

  drawIn(x: number, z: number, strength: number, source: number): number {
    const work = this.driver.drawIn(x, z, strength, source)
    if (work > 0) {
      this.drawCount++
      this.drawWork += work
      this.lastDraw = this.world.tick
    }
    return work
  }

  plunge(
    x: number,
    z: number,
    radius: number,
    speed: number,
    lost: number,
    source: number,
    instigator: number,
  ): number {
    const work = this.driver.plunge(x, z, radius, speed, lost, source, instigator)
    if (work > 0) {
      this.plungeCount++
      this.plungeWork += work
      this.lastPlunge = this.world.tick
    }
    return work
  }

  exchange(x: number, z: number, jx: number, jz: number, work: number): number {
    if (!this.published) return 0
    const wake = this.driver.wakeWork
    const fraction = this.driver.exchange(x, z, jx, jz, work)
    if (fraction > 0) {
      const impulse = fraction * Math.hypot(jx, jz)
      this.returns++
      this.impulse += impulse
      this.lastExchange = this.world.tick
      // A sliding entry can do most of its work in drag without a plunge.
      // Reserve the kinetic gain of the water and the first 1 m/s of
      // dissipated work per unit impulse (quiet slip). Never re-kick a face.
      const churn = -fraction * work - (this.driver.wakeWork - wake) - 1.0 * impulse
      if (churn > 0) {
        const b = this.basin
        const i = this.sounding.contact(x, z, b.index(x, z))
        if (i >= 0) b.foam[i] += (1 - b.foam[i]) * (churn / (churn + AIR_WORK * b.area))
      }
    }
    return fraction
  }

  advance(): void {
    if (this.world.tick & 1) return
    this.sills.update()
    const { basin, world } = this
    const storm = world.spout
    const loaded = storm && storm.speed > 0 && basin.sea.charted && this.driver.wind(storm, AIR_WORK)
    if (!basin.active) return
    if (loaded) this.windWake = true
    this.bore.step()
    basin.transportFoam(SPILL_RATE)
    const sleep = !loaded && this.windWake && world.tick % 60 === 0 && basin.settle()
    // Record the air admitted over the lip with that very same head.
    // The effects lanes resolve their roots after publication.
    if (!sleep) this.swash.step()
    this.sounding.publish()
    this.published = true
    if (sleep) {
      basin.clear()
      this.windWake = false
    }
  }

  // Full-field diagnostics are intentionally off the gameplay and benchmark
  // paths. Account both faces exactly once, including water at rest outside
  // the work area. A lifted or eroded bed can also do work on the column.
  snapshot() {
    const b = this.basin
    const { h, bed, rest, east, south, area, cols, count, tide, initialVolume } = b
    let wet = 0,
      damp = 0,
      crest = 0,
      trough = 0,
      volume = 0,
      minDepth = Infinity,
      kinetic = 0,
      potential = 0
    for (let i = 0; i < count; i++) {
      const depth = h[i]
      volume += depth
      minDepth = Math.min(minDepth, depth)
      const datumDepth = tide - bed[i]
      const head = depth - datumDepth
      if (depth > CAPILLARY) crest = Math.max(crest, head)
      if (rest[i] > 0) trough = Math.min(trough, head)
      if (!rest[i] && depth > 0.08) wet++
      if (depth <= CAPILLARY && b.damp[i] > 0.01) damp++
      // Twice the integral of (y - tide) through the column, relative to
      // filling this bed to tide. A missing column stores the head that
      // pays for ingress; its initial depth in rest[] is zero, not datumDepth.
      potential += datumDepth > 0 ? head * head : depth * (depth - 2 * datumDepth)
      if (east[i]) kinetic += east[i] ** 2 / Math.max(0.1, (depth + h[i + 1]) / 2)
      if (south[i]) kinetic += south[i] ** 2 / Math.max(0.1, (depth + h[i + cols]) / 2)
    }
    return {
      active: this.published,
      revision: this.grid.revision,
      low: this.grid.low,
      high: this.grid.high,
      wetArea: wet * area,
      dampArea: damp * area,
      crest,
      trough,
      minDepth,
      initialVolume,
      volume: volume * area,
      energy: 0.5 * RHO * area * (GRAVITY * potential + kinetic),
      drawCount: this.drawCount,
      drawWork: this.drawWork,
      plungeCount: this.plungeCount,
      plungeWork: this.plungeWork,
      braking: this.driver.braking,
      wakeWork: this.driver.wakeWork,
      returns: this.returns,
      impulse: this.impulse,
      lastDraw: this.lastDraw,
      lastPlunge: this.lastPlunge,
      lastExchange: this.lastExchange,
      sound: this.swash.snapshot(),
    }
  }
}
