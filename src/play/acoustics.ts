import { clamp, copy, distanceSq, dot, hash32, madd, scale, sub, v3 } from '../core/math'
import type { V3 } from '../core/math'
import type { OperatorState } from '../core/reportage'
import type { DrawFrame } from '../core/scene'
import { GRAVITY, PLAYER_ID, RayHit, STEP, TERRAIN_ID, waterLevel, wetSample } from '../core/world'
import type { BodyView, Ray, RaySource, SoundCue, World } from '../core/world'
import { Unit } from '../army/squad'
import { contactArc } from './contact-arc'
import { contactBank, type ContactBank } from './contact-modes'
import { printSnap, snapSeconds } from './foley'
import { Propagation } from './mix'
import { returnStroke, STROKE_HZ } from './return-stroke'
import type { Flight } from './sound-reel'
import type { ReplayStreet } from './replay-street'

type SoundWorld = World & {
  readonly frame?: DrawFrame
  readonly dispatch?: { readonly operator: OperatorState }
  readonly railway?: World['railway'] & Partial<RaySource>
}

// Keep swarms of loose chips, actors and projectiles out of the acoustic
// query. The moving consist offers its actual tanks, bogies and gaps to
// the same nearest-hit record as the fixed street.
function cast(world: SoundWorld, ray: Ray, hit: RayHit): boolean {
  const found = world.raycast(ray, hit, 'architecture')
  const line = world.railway
  if (!line?.trace) return found
  const id = hit.id
  line.trace(ray, hit)
  if (hit.id === id) return found
  madd(ray.origin, ray.direction, hit.distance, hit.point)
  return true
}

function shoulderAt(ear: V3, body: V3, out: V3): V3 {
  const arm = Math.min(1, 36 / Math.max(1, Math.sqrt(distanceSq(ear, body))))
  return madd(body, sub(ear, body, out), arm, out)
}

function imagePan(point: V3, ear: V3, c: number, s: number): number {
  const dx = point.x - ear.x, dz = point.z - ear.z
  const side = (dx * c + dz * s) / Math.sqrt(dx * dx + dz * dz + 0.16 * (point.y - ear.y) ** 2 + 4)
  return clamp(side * (1 + 0.82 * (1 - Math.abs(side))), -0.96, 0.96)
}

// A measured scattering patch, shared briefly by nearby emitters. Only the
// surface is cached: the two legs of each new arrival are source-specific.
class Patch {
  readonly point = v3()
  readonly normal = v3()
  hard = false
  wall = -1
  specular = false
  pan = 0
  reflectivity = 0
  seconds = 0
  gain = 0
  hz = 0

  route(ear: V3, at: V3, path: SoundPath, yaw: number, direct: number, close = false): void {
    this.seconds = this.gain = 0
    if (!this.reflectivity) return
    const { point, normal } = this
    const back = Math.sqrt(distanceSq(ear, point))
    const out = Math.sqrt(distanceSq(at, point))
    const travel = back + out
    // The dry sound has already travelled to the camera. Contact sounds use
    // the same excess distance relative to their immediate, bone-conducted hit.
    const extra = travel - direct
    if (extra < (close ? 0.65 : 1.7) || extra > 110) return
    // A source behind a facade can't light its street face. At grazing
    // incidence keep scattered lows, not the full bright slap of masonry.
    const facing =
      (at.x - point.x) * normal.x + (at.y - point.y) * normal.y + (at.z - point.z) * normal.z
    if (this.wall !== -1 && facing < -0.5) return
    const incidence = clamp(facing / Math.max(1, out), 0, 1)
    this.pan = imagePan(point, ear, Math.cos(yaw), Math.sin(yaw))
    this.seconds = extra / 343
    // A verified mirror path carries a coherent slap. Cornices, pavement
    // and other scatterers lose more presence with path length.
    const pressure = this.specular ? 0.6 : 0.32 + 0.15 * incidence
    // A shoe and a camera are small radiators. A shop across the road
    // shouldn't throw back nearly as much of a click as a low soffit.
    const loss = close ? travel / 8 : extra / 53 + travel / 500
    this.gain = (pressure * this.reflectivity) / (1 + loss)
    const bright = 1700 + this.reflectivity * (4800 + 3400 * incidence)
    this.hz = Math.min(path.cutoff, bright / (1 + travel / 280))
  }
}

// Keep independent budgets: a burst in the distance cannot use up the
// next heel's measurement, nor borrow its neighbouring shop fronts.
class Street {
  left = new Patch()
  right = new Patch()
  readonly listener = v3()
  readonly emitter = v3()
  measured = -Infinity
}

// Reuse the same two return slots even under a covered arcade. Keep the
// strongest distinct paths, not two copies of a corner's mirror image.
class CloseStreet extends Street {
  probe = new Patch()

  offer(): void {
    const { probe, left, right } = this
    if (!probe.gain) return
    const slot = left.gain && distanceSq(left.point, probe.point) < 0.25 ? 'left' :
      right.gain && distanceSq(right.point, probe.point) < 0.25 ? 'right' :
      left.gain <= right.gain ? 'left' : 'right'
    if (probe.gain <= this[slot].gain) return
    this.probe = this[slot]
    this[slot] = probe
  }
}

function readings() {
  return { probes: 0, tested: 0, blocked: 0, rays: 0, hits: 0, sends: 0 }
}
export class SoundPath extends Propagation {
  archive?: ReplayStreet
  private readonly ray = {
    origin: v3(),
    direction: v3(),
    range: 0,
    ignore: PLAYER_ID,
    ignoreDebris: true,
  }
  private readonly hit = new RayHit()
  private readonly wet = wetSample()
  private surfaceCue = false
  screenHz = 0
  private readonly shoulder = v3()
  private readonly near = new Street()
  private readonly far = new Street()
  private close?: CloseStreet
  private street = this.near
  private checked = -Infinity
  stats = readings()

  get left(): Patch {
    return this.street.left
  }

  get right(): Patch {
    return this.street.right
  }

  reset(): void {
    this.stats = readings()
    this.near.measured = this.far.measured = this.checked = -Infinity
    this.left.seconds = this.right.seconds = this.left.gain = this.right.gain = 0
  }

  override locate(
    cue: SoundCue,
    at: Readonly<V3>,
    body: Readonly<V3> | null,
    ear: Readonly<V3>,
    yaw: number,
    coupled = false,
  ): void {
    super.locate(cue, at, this.archive ? null : body, ear, yaw, coupled)
    // The immediate path terminates on the titan, not at the end of
    // the chase boom. Put its airborne receiver at shoulder height on
    // the same sightline, retaining close and first-person perspectives.
    if (this.direct && body) shoulderAt(ear, body, this.shoulder)
    // These voices radiate from the air/water interface. Their borrowed
    // contact point may be well below a later crest during the recorded tail.
    this.surfaceCue =
      cue === 'splash' ||
      cue === 'plunge' ||
      cue === 'fountain' ||
      cue === 'waterline' ||
      cue === 'backrush'
  }

  // Sample at the actual interface, not the player pivot or the chart datum.
  // Aeration and fast upward flow bring spray back above a deep column.
  immersion(world: World, at: Readonly<V3>): number {
    const { wet } = this
    const { x, z } = at
    const active = world.hydraulics?.sample(x, z, wet)
    const depth = active ? wet.depth : waterLevel(world, x, z) - world.terrain.height(x, z)
    if (depth <= 0) return 0
    const spray = active ? wet.foam + 0.14 * Math.max(0, wet.rise) : 0
    return depth / (depth + 0.65 + spray)
  }

  // The opening fracture is at the pane. The fine scatter is at the
  // first deck, earth or water below it. Include the change in acoustic
  // range, not another complete trip from the pane to the camera.
  readonly landing = v3()

  fall(world: World, at: Readonly<V3>, ear: Readonly<V3>): number {
    const { x, y, z } = at
    const floor = Math.max(
      world.structures.supportHeight(x, z, y - 0.1),
      world.terrain.height(x, z),
      waterLevel(world, x, z),
    )
    if (floor >= y) return 0
    const p = this.landing
    p.x = x
    p.y = floor
    p.z = z
    const propagation = (Math.sqrt(distanceSq(p, ear)) - Math.sqrt(distanceSq(at, ear))) / 343
    return Math.sqrt((2 * (y - floor)) / GRAVITY) + propagation
  }

  // At a hot contact, steam vents even off still water. A grazing jet
  // deposits less heat per unit area than a steep cut. A cold draw needs
  // actual moving, aerated water to throw spray into the air.
  spray(world: World): number {
    const { hit } = world.aim
    if (hit.kind !== 'water') return 0
    if (world.options.titan !== 'nacre') {
      const incidence = clamp((world.player.mouth.y - hit.point.y) / Math.max(1, hit.distance), 0, 1)
      return (0.45 + 0.55 * incidence) * (world.options.titan === 'caldera' ? 1 : 0.82)
    }
    const { wet } = this
    if (!world.hydraulics?.sample(hit.point.x, hit.point.z, wet) || wet.depth <= 0) return 0
    const rise = Math.max(0, wet.rise)
    const work = rise * rise + 0.35 * (wet.vx * wet.vx + wet.vz * wet.vz)
    return Math.sqrt((wet.foam * work) / (work + 5))
  }

  available(now: number): boolean {
    return now >= this.checked
  }

  // Test a broken path through an aperture in the plane of the screen.
  // Both legs must clear. The archive skips 3.5 m at the start of a ray;
  // extend the first leg through the rim cell to close that gap.
  private clearVia(world: World, ear: V3, at: V3, x: number, y: number, z: number): boolean {
    const { archive, ray, hit } = this
    const { origin, direction } = ray
    if (archive) {
      if (archive.trace(ear, x, y, z, -2)) return false
    } else {
      copy(ear, origin)
      direction.x = x - ear.x
      direction.y = y - ear.y
      direction.z = z - ear.z
      ray.range = Math.sqrt(dot(direction, direction))
      scale(direction, 1 / ray.range, direction)
      if (cast(world, ray, hit)) return false
    }
    origin.x = x
    origin.y = y
    origin.z = z
    if (archive) return !archive.trace(origin, at.x, at.y, at.z, 7)
    const out = Math.sqrt(distanceSq(origin, at))
    if (out <= 7) return true
    scale(sub(at, origin, direction), 1 / out, direction)
    ray.range = out - 7
    return !cast(world, ray, hit)
  }

  cover(world: SoundWorld, ear: V3, at: V3, now: number, previous = false): boolean {
    const { ray, hit, stats, archive, metres } = this
    if (this.direct || metres < 12) {
      this.screenHz = this.bend = 0
      return false
    }
    // The archive has already voxelised the whole neighbourhood. A second
    // arrival in this exposure needn't wait for a live city ray slot.
    if (!archive) {
      if (!this.available(now)) return previous
      this.checked = now + (world.dispatch ? 0.022 : 0.04)
    }
    this.screenHz = this.bend = 0
    stats.probes++
    let d = 0
    if (archive) {
      d = archive.trace(ear, at.x, at.y, at.z, 7)
      const depth = Math.min(d, metres - 7 - d)
      if (d) this.screenHz = 4800 / (1 + 1.9 * clamp(depth / 17, 0, 1))
    } else {
      // The ray omits the emitter's own facade. Test immersion at the
      // emitter itself; neither a wet road nor a splash is a wall.
      const level = this.surfaceCue ? -Infinity : waterLevel(world, at.x, at.z)
      if (
        level > at.y + 0.85 &&
        level > world.terrain.height(at.x, at.z) + 0.85 &&
        ear.y >= waterLevel(world, ear.x, ear.z)
      ) {
        this.screenHz = 380 + 1200 / (1 + level - at.y)
        stats.blocked++
        return true
      }
      copy(ear, ray.origin)
      scale(sub(at, ear, ray.direction), 1 / metres, ray.direction)
      ray.range = metres - 7
      if (cast(world, ray, hit) && hit.kind !== 'water') {
        d = hit.distance
        const face = Math.abs(dot(ray.direction, hit.normal))
        const gap = ray.range - d
        const shadow = (0.32 + 0.68 * face) * clamp(Math.min(d, gap) / 19, 0, 1)
        this.screenHz = (hit.kind === 'terrain' ? 2350 : 4100) / (1 + 2.25 * shadow)
        if (hit.kind === 'structure' && gap > 9) {
          madd(hit.point, ray.direction, 5, ray.origin)
          ray.range = gap - 5
          if (cast(world, ray, hit) && hit.id !== TERRAIN_ID) this.screenHz *= 0.58
        }
      }
    }
    const screened = !!this.screenHz
    if (screened) stats.blocked++
    const dx = at.x - ear.x, dz = at.z - ear.z
    const span = Math.sqrt(dx * dx + dz * dz)
    if (span < 4 || metres < 18 || (!screened && metres > 120)) return screened
    if (!screened) d = metres * 0.5
    if (d < 2 || d > 110 || metres - d < 9) return screened

    // Resolve the first Fresnel zone (~500 Hz). Even on the lit side
    // of a corner part of that wavefront can be cut off. Sample the
    // inner zone there; go out to the full radius only in the shadow.
    const u = d / metres
    const x = ear.x + dx * u, y = ear.y + (at.y - ear.y) * u, z = ear.z + dz * u
    const r = Math.min(6, Math.sqrt(0.686 * d * (1 - u)))
    const rx = -dz * r / span, rz = dx * r / span
    let aperture = 0
    for (let side = -1; side <= 1; side += 2) {
      const sx = side * rx, sz = side * rz
      const inner = this.clearVia(world, ear, at, x + sx * 0.5, y, z + sz * 0.5)
      if (!inner && (!screened || !this.clearVia(world, ear, at, x + sx, y, z + sz))) continue
      // Excess path length is quadratic in offset. An opening tight
      // against the geometric ray admits much more of the upper band.
      const radius = inner ? r * 0.5 : r
      aperture += inner ? 1 : 0.29
      this.bend += side * radius / Math.sqrt(d * d + radius * radius)
    }
    if (!screened) {
      if (aperture === 2) return false
      this.screenHz = 5700 + 3400 * aperture
      this.bend *= 0.4
      stats.blocked++
      return true
    }
    // Sound can spill over a wagon or a broken sill even where neither
    // side opens. A vertical detour restores presence but not a false pan.
    if (aperture < 1) {
      const rise = -(at.y - ear.y) * r / (metres * span)
      if (this.clearVia(world, ear, at, x + rise * dx, y + r * span / metres, z + rise * dz))
        aperture += 0.32
    }
    this.screenHz = this.screenHz * 0.72 + 5100 * aperture / (0.9 + aperture)
    return true
  }

  get nextFarSurvey(): number {
    return this.far.measured + 0.12
  }

  reflect(world: World, ear: V3, at: V3, yaw: number, now: number): boolean {
    const street = (this.street = this.direct ? this.near : this.far)
    if (this.direct) ear = this.shoulder
    const direct = this.direct ? Math.sqrt(distanceSq(ear, at)) : this.metres
    const age = now - street.measured
    if (age >= 0.12) {
      street.measured = now
      copy(ear, street.listener)
      copy(at, street.emitter)
      // Survey across the *sound path*, not the screen. Looking down a
      // side street must not turn two flanking walls into one frontal hit.
      const dx = at.x - ear.x, dz = at.z - ear.z
      const span = Math.sqrt(dx * dx + dz * dz)
      const width = Math.min(46, (this.direct ? 10 : 24) + direct * 0.16)
      const x = span > 4 ? -dz * width / span : Math.cos(yaw) * width
      const z = span > 4 ? dx * width / span : Math.sin(yaw) * width
      const along = this.direct ? 0.68 : Math.min(0.5, 24 / Math.max(1, direct))
      const reverse = x * Math.cos(yaw) + z * Math.sin(yaw) < 0
      this.patch(world, reverse ? street.right : street.left, -x, -z, along)
      this.patch(world, reverse ? street.left : street.right, 1.18 * x, 1.18 * z, along * 1.19)
    } else if (
      distanceSq(ear, street.listener) > 14 ** 2 ||
      distanceSq(at, street.emitter) > 32 ** 2
    ) {
      return false
    }
    this.left.route(ear, at, this, yaw, direct)
    this.right.route(ear, at, this, yaw, direct)
    // Sharing a measured surface doesn't license a path through a
    // neighbouring bay. Test the new source leg, without changing the
    // cached patch for the next arrival on the original side.
    if (age < 0.12 && distanceSq(at, street.emitter) > 1) {
      if (this.left.gain && !this.lit(world, this.left, at))
        this.left.gain = this.left.seconds = 0
      if (this.right.gain && !this.lit(world, this.right, at))
        this.right.gain = this.right.seconds = 0
    }
    // Two probes can converge on the same mirror image. It is one path.
    if (this.left.gain && this.right.gain && distanceSq(this.left.point, this.right.point) < 1) {
      const duplicate = this.left.gain > this.right.gain ? this.right : this.left
      duplicate.gain = duplicate.seconds = 0
    }
    return this.left.gain + this.right.gain > 0
  }

  // A local contact has no useful long source axis. Sound the occupied
  // faces around the *eye*, including overhead, in fixed world directions.
  // Turning the view then moves a return between ears without losing it.
  pickup(world: World, ear: V3, at: V3, yaw: number): boolean {
    this.locate('soles', at, null, ear, yaw)
    const room = this.close ??= new CloseStreet()
    this.street = room
    copy(ear, room.listener)
    copy(at, room.emitter)
    room.left.gain = room.left.seconds = room.right.gain = room.right.seconds = 0
    room.left.pan = room.right.pan = 0
    const { ray, hit } = this
    // There is no separate floor slap for a sole already on the floor.
    const floor = this.metres === 0
    for (let i = 0; i < (floor ? 6 : 5); i++) {
      copy(ear, ray.origin)
      ray.direction.x = i === 0 ? -1 : i === 1 ? 1 : 0
      ray.direction.z = i === 2 ? -1 : i === 3 ? 1 : 0
      ray.direction.y = i === 4 ? 1 : i === 5 ? -1 : 0
      ray.range = i === 5 ? 3 : 24
      this.stats.rays++
      if (!cast(world, ray, hit) || hit.distance < 0.3) continue
      const p = room.probe
      p.reflectivity = 0
      p.wall = -1
      this.scatter(world, p, true)
      p.route(ear, at, this, yaw, this.metres, true)
      room.offer()
    }
    if (room.left.pan > room.right.pan) {
      const left = room.left
      room.left = room.right
      room.right = left
    }
    return room.left.gain + room.right.gain > 0
  }

  private patch(world: World, patch: Patch, dx: number, dz: number, along: number): void {
    const { ray, hit } = this
    const { listener, emitter } = this.street
    const x = listener.x + along * (emitter.x - listener.x) + dx
    const z = listener.z + along * (emitter.z - listener.z) + dz
    const d = ray.direction
    copy(listener, ray.origin)
    patch.reflectivity = 0
    patch.wall = -1
    const y = listener.y + Math.min(0.5, along) * (emitter.y - listener.y)
    if (this.archive) {
      // Only claim scattered energy from a coarse historical cell. No
      // infinite mirror and no borrowing walls from the live simulation.
      this.stats.rays++
      if (!this.archive.trace(listener, x, y, z, 0)) return
      copy(this.archive.point, patch.point)
      if (!this.lit(world, patch, emitter)) return
      sub(listener, patch.point, patch.normal)
      scale(patch.normal, 1 / Math.sqrt(dot(patch.normal, patch.normal)), patch.normal)
      patch.specular = false
      patch.hard = true
      patch.reflectivity = 0.78
      this.stats.hits++
      return
    }
    // Find the first occupied flank at the height of the wavefront.
    // Over an open quay sample a smaller patch of ground or rough water
    // instead. Never turn the clear side into an imaginary second wall.
    let found = false
    if (this.direct) {
      // A horizontal fan from the shoulders overshoots low blocks. Use
      // the occupied column only to aim: the live ray still has to hit
      // a real member. A detached deck changes the very next sounding.
      for (let i = 0; i < 4; i++) {
        const px = x + dx * i * 0.72
        const pz = z + dz * i * 0.72
        const roof = world.structures.supportHeight(px, pz, Infinity)
        if (!Number.isFinite(roof)) continue
        const ground = world.terrain.height(px, pz)
        if (roof < ground + 2) continue
        d.x = px - listener.x
        d.z = pz - listener.z
        const target = emitter.y > roof ? roof : ground + 0.38 * (roof - ground)
        d.y = Math.min(target, 0.5 * (emitter.y + listener.y)) - listener.y
        ray.range = Math.sqrt(dot(d, d))
        if (ray.range < 1) break
        scale(d, 1 / ray.range, d)
        this.stats.rays++
        found =
          cast(world, ray, hit) &&
          hit.distance >= 1 &&
          (hit.normal.y < 0.5 || emitter.y >= hit.point.y)
        break
      }
    } else {
      // A street-height listener hears the side of the block before
      // the gutter. Follow the rising wave to an elevated mouth.
      d.x = x - listener.x
      d.y = y - listener.y
      d.z = z - listener.z
      ray.range = Math.sqrt(dot(d, d))
      scale(d, 1 / ray.range, d)
      this.stats.rays++
      found = cast(world, ray, hit) && hit.distance >= 1
    }
    if (!found) {
      // For a close pickup the floor image is underfoot, not a pair
      // of distant slaps from the empty road either side.
      const local = !this.direct && this.metres < 8
      const px = local ? 0.5 * (listener.x + emitter.x) : x
      const pz = local ? 0.5 * (listener.z + emitter.z) : z
      const ground = Math.max(world.terrain.height(px, pz), waterLevel(world, px, pz))
      d.x = px - listener.x
      d.y = ground - listener.y - 0.2
      d.z = pz - listener.z
      ray.range = Math.sqrt(dot(d, d))
      if (ray.range < 1) return
      scale(d, 1 / ray.range, d)
      this.stats.rays++
      if (!cast(world, ray, hit) || hit.distance < 1) return
    }
    this.scatter(world, patch, false)
  }

  private scatter(world: World, patch: Patch, close: boolean): void {
    const { ray, hit } = this
    const { listener, emitter } = this.street
    const d = ray.direction
    patch.specular = false
    patch.hard = hit.kind === 'structure' || hit.kind === 'train'
    if (patch.hard) {
      // Reflect the emitter across the measured plane, then confirm the
      // intersection against *occupied* geometry. A hole in that storey
      // or a nearer intervening roof must not become an infinite mirror.
      const incidence = dot(sub(emitter, hit.point, d), hit.normal)
      if (incidence < -0.5) return
      copy(hit.point, patch.point)
      copy(hit.normal, patch.normal)
      patch.wall = hit.id
      patch.reflectivity = hit.kind === 'train' ? 0.74 : 1 - 0.24 * Math.abs(hit.normal.y)
      if (close && !this.metres && incidence > hit.distance * 0.9999) {
        // A normal ray from the shutter already proved both legs.
        patch.specular = true
      } else if (incidence > 0.5 && hit.kind !== 'train') {
        madd(emitter, patch.normal, -2 * incidence, d)
        sub(d, listener, d)
        ray.range = Math.sqrt(dot(d, d))
        scale(d, 1 / ray.range, d)
        this.stats.rays++
        if (
          cast(world, ray, hit) &&
          hit.id === patch.wall &&
          dot(patch.normal, hit.normal) > 0.98 &&
          Math.abs(dot(sub(hit.point, patch.point, d), patch.normal)) < 0.5
        ) {
          patch.specular = true
          copy(hit.point, patch.point)
        }
      }
    } else if (hit.kind === 'water') {
      // A tilted facet scatters into the side paths; white water absorbs
      // the bright return. Leave the quiet, specular sea alone.
      const { wet } = this
      const slope = Math.min(1, 4 * (1 - Math.abs(hit.normal.y)))
      const foam = world.hydraulics?.sample(hit.point.x, hit.point.z, wet) ? wet.foam : 0
      patch.reflectivity = (0.27 + 0.27 * slope) * (1 - 0.64 * foam)
    } else if (hit.kind === 'terrain') {
      const surface = world.terrain.surface(hit.point.x, hit.point.z)
      const damp = world.hydraulics?.film(hit.point.x, hit.point.z) ?? 0
      patch.reflectivity =
        surface === 'road' || surface === 'concrete' ? 0.72 + 0.15 * damp : 0.24 + 0.07 * damp
    } else return
    if (!patch.hard) {
      copy(hit.point, patch.point)
      copy(hit.normal, patch.normal)
    }
    if ((close && !this.metres) || this.lit(world, patch, emitter, close)) this.stats.hits++
    else patch.reflectivity = 0
  }

  // Check the outgoing leg for every surface: a patch of road seen
  // from the near side cannot pass a bright return through the block.
  private lit(world: World, patch: Patch, emitter: V3, close = false): boolean {
    if (this.archive) {
      this.stats.rays++
      return !this.archive.trace(patch.point, emitter.x, emitter.y, emitter.z, 7)
    }
    const { ray } = this
    madd(patch.point, patch.normal, close ? 0.02 : 0.18, ray.origin)
    const out = Math.sqrt(distanceSq(ray.origin, emitter))
    // A four-metre allowance for a titan's emitting body would skip the
    // entire leg from a nearby sill to the far side of a photographer.
    if (out <= (close ? 0.05 : 5)) return true
    scale(sub(emitter, ray.origin, ray.direction), 1 / out, ray.direction)
    ray.range = out - (close ? 0.04 : 4)
    this.stats.rays++
    return !cast(world, ray, this.hit)
  }
}

// Feedback hands over a borrowed point, not an aircraft reference. Bind the
// actual body at emission and re-sample just its predicted neighbourhood. The
// sound keeps following the same ID even when two flight paths cross.
export class AirTrack {
  id = 0
  presence = 1
  private readonly position = v3()
  private readonly velocity = v3()
  private readonly predicted = v3()
  private nearest = Infinity
  private sampled = 0
  private lost = Infinity
  private disabled = Infinity
  private handoff = Infinity
  private released = false
  private readonly player: Pick<World['player'], 'position' | 'velocity'>
  lead?: AudioParam
  pass?: AudioParam
  private front = 1
  private readonly reference: number
  private lag: number
  trail?: Flight

  constructor(
    private readonly cue: SoundCue,
    world: SoundWorld,
    at: V3,
    metres: number,
  ) {
    this.player = world.dispatch?.operator ?? world.player
    this.reference = 145 ** 2 + metres * metres
    this.lag = metres / 343
    copy(at, this.predicted)
    this.sampled = world.time
    world.nearby(at, 12, this.identify, 'targets')
  }

  private readonly identify = (body: BodyView): void => {
    const { kind } = body
    if (
      this.cue === 'rotor'
        ? kind !== 'helicopter'
        : this.cue === 'missile'
          ? kind !== 'missile'
          : this.cue === 'salvo'
            ? kind !== 'helicopter' && kind !== 'jet'
            : kind !== 'jet'
    )
      return
    const d = distanceSq(body.position, this.predicted)
    if (d >= this.nearest) return
    this.nearest = d
    this.handoff = Infinity
    this.id = body.id
    this.capture(body)
  }

  private readonly capture = (body: BodyView): void => {
    if (body.id !== this.id) return
    copy(body.position, this.position)
    copy(body.velocity, this.velocity)
    this.lost = Infinity
    // A disabled hull still occupies the target query. Its engine does
    // not run all the way to ground contact. Never retain the borrowed body.
    this.disabled =
      body instanceof Unit && body.mode === 'fall' && this.cue !== 'salvo'
        ? body.entered * STEP
        : Infinity
    if (this.cue === 'dive' && body instanceof Unit && body.mode !== 'dive')
      this.handoff = Math.min(this.handoff, body.entered * STEP)
  }

  follow(world: World, at: V3): boolean {
    const elapsed = world.time - this.sampled
    if (elapsed >= 0.1 && this.lost === Infinity && this.disabled === Infinity) {
      madd(this.position, this.velocity, elapsed, this.predicted)
      this.lost = world.time
      world.nearby(this.predicted, 16, this.capture, 'targets')
      if (this.lost === Infinity) {
        this.sampled = world.time
        this.trail?.record(world.tick, this.position)
      }
      if (this.trail) this.trail.end = Math.min(this.lost, this.disabled) / STEP
    }
    // The last wavefront reaches the ear after the emitter disappears.
    const heard = world.time - this.lag
    if (heard >= Math.min(this.lost, this.disabled)) return false
    if (heard >= this.handoff) this.released = true
    madd(this.position, this.velocity, heard - this.sampled, at)
    return true
  }

  tune(
    source: AudioBufferSourceNode,
    gain: AudioParam,
    level: number,
    at: V3,
    ear: V3,
    metres: number,
    now: number,
  ): void {
    this.lag = metres / 343
    // Translate with the runner, never with an orbit of the camera boom.
    // Doppler is heard at the ear; the threatened crossing is at the body.
    const v = this.velocity,
      runner = this.player.velocity
    const vx = v.x - runner.x,
      vy = v.y - runner.y,
      vz = v.z - runner.z
    const radial =
      ((at.x - ear.x) * vx + (at.y - ear.y) * vy + (at.z - ear.z) * vz) / Math.max(12, metres)
    const approach = this.cue === 'dive'
    const shift = approach ? -0.92 : -1.15
    source.detune.setTargetAtTime(clamp(shift * radial, -145, 145), now, 0.055)
    if (this.lead && this.pass) {
      // Horizontal closing cosine, softened across the shoulders. A round
      // that sails past or turns away sheds its key even if the chase ear
      // hasn't crossed yet. A real rail release retires the intake instead.
      const dx = this.player.position.x - at.x,
        dz = this.player.position.z - at.z
      const closing =
        (dx * vx + dz * vz) /
        Math.sqrt((dx * dx + dz * dz + 22 ** 2) * (vx * vx + vz * vz + 12 ** 2))
      const front = this.released ? 0 : clamp(0.44 + closing, 0, 1)
      if (Math.abs(this.front - front) > 0.01) {
        this.front = front
        const glide = approach ? 0.105 : 0.058
        this.lead.setTargetAtTime(front, now, glide)
        this.pass.setTargetAtTime(1 - front, now, glide)
      }
    }
    // Replace emission falloff, not another full gain rise on top of a
    // recorded approach. Let the crossing take over as the nose swings away.
    let change = Math.sqrt(this.reference / (145 ** 2 + metres * metres))
    if (approach || this.cue === 'jet') {
      const aspect = clamp(radial / 100, -1, 1)
      const away = Math.max(0, aspect)
      if (approach) {
        change = Math.min(1.5, change) * (0.75 - 0.25 * aspect) * (0.75 + 0.25 * this.front)
        this.presence = (0.85 - 0.15 * aspect) * (0.68 + 0.32 * this.front)
      } else {
        change *= 1 - 0.34 * away
        this.presence = 1 - 0.6 * away
      }
    } else if (this.cue === 'missile') {
      change *= 0.56 + 0.44 * this.front
      this.presence = 0.4 + 0.6 * this.front
    }
    gain.setTargetAtTime(Math.SQRT1_2 * Math.min(1.25, level * change), now, 0.06)
  }
}

// The weather masters already contain two independent shore microphones.
// Expose each to the corresponding bank, rather than panning a stereo bed
// as a point source. A fallen building or an advancing flood changes the
// next survey. No emitter, delay loop or per-frame source churn is needed.
class Shore {
  readonly input: GainNode
  private readonly ears: BiquadFilterNode[] = []
  private readonly levels: AudioParam[] = []
  survey = 0
  private turnAt = 0
  private cursor = 0
  private readonly shoulder = v3()
  private readonly ray = { origin: v3(), direction: v3(), range: 0 }
  private readonly hit = new RayHit()

  constructor(context: AudioContext, to: AudioNode, private readonly taps: ReturnTap[]) {
    this.input = context.createGain()
    const channels = context.createChannelSplitter(2)
    this.input.connect(channels)
    const stereo = context.createChannelMerger(2)
    for (let i = 0; i < 2; i++) {
      const air = context.createBiquadFilter()
      air.frequency.value = 14000
      air.Q.value = -3
      const level = context.createGain()
      channels.connect(air, i).connect(level).connect(stereo, 0, i)
      this.ears.push(air)
      this.levels.push(level.gain)
    }
    stereo.connect(to)
  }

  // Turn the first arrivals with the same listener as the dry voices.
  // Never scrub a live delay line: that would pitch an entire wall when
  // the camera turns. Recheck at most one occupied face per bearing tick.
  private turn(world: World, eye: V3, yaw: number, now: number, archive?: ReplayStreet): void {
    const { taps, ray, hit } = this
    this.turnAt = now + 1 / 30
    const c = Math.cos(yaw), s = Math.sin(yaw)
    let checked = false, shoulder: V3 | undefined
    for (let n = taps.length, i = this.cursor; n; n--) {
      if (i === taps.length) i = 0
      const tap = taps[i++]
      if (tap.until <= now || !tap.active) continue
      const ear = tap.direct ? (shoulder ??= shoulderAt(eye, world.player.position, this.shoulder)) : eye
      const point = tap.point
      const pan = imagePan(point, ear, c, s)
      if (Math.abs(pan - tap.lastPan) >= 0.012) {
        tap.pan.pan.setTargetAtTime(pan, now, 0.025)
        tap.lastPan = pan
      }
      if (checked || !tap.hard || now < tap.checkAt) continue
      this.cursor = i
      checked = true
      tap.checkAt = now + 0.15
      const distance = Math.sqrt(distanceSq(ear, point))
      let visible = false
      if (archive) {
        const d = archive.trace(ear, point.x, point.y, point.z, -4)
        visible = d > 0 && Math.abs(distance - d) < 5
      } else if (distance > 0.1) {
        copy(ear, ray.origin)
        scale(sub(point, ear, ray.direction), 1 / distance, ray.direction)
        ray.range = distance + 0.5
        visible = cast(world, ray, hit) && hit.id === tap.wall && hit.distance >= distance - 1
      }
      if (!visible) {
        // The source still owns its delay line until drained. Only its
        // feed to the room dies; do not truncate the diffuse tail.
        tap.send.gain.setTargetAtTime(0, now, 0.052)
        tap.active = false
      }
    }
  }

  // The distant skyline survey cannot see the deck immediately above the
  // photographer, or distinguish the open side of a shopfront. Use the
  // first occupied face, not the height of the tallest standing storey.
  private shade(world: World, eye: V3, x: number, y: number, z: number): number {
    const { ray, hit } = this
    copy(eye, ray.origin)
    ray.direction.x = x
    ray.direction.y = y
    ray.direction.z = z
    ray.range = y ? 15 : 9
    if (!cast(world, ray, hit) || (hit.kind !== 'structure' && hit.kind !== 'train')) return 0
    return (1 - hit.distance / ray.range) * Math.max(0, -dot(hit.normal, ray.direction))
  }

  update(world: SoundWorld | null, yaw: number, now: number, replay?: DrawFrame, archive?: ReplayStreet): void {
    const eye = (replay ?? world?.frame)?.camera.eye
    if (world && eye && this.taps.length && now >= this.turnAt)
      this.turn(world, eye, yaw, now, archive)
    if (now < this.survey) return
    const cut = this.survey === 0
    this.survey = now + 0.32
    const street = world?.dispatch && !replay && !archive ? eye : undefined
    const cover = world && street ? this.shade(world, street, 0, 1, 0) : 0
    const c = Math.cos(yaw),
      s = Math.sin(yaw)
    for (let i = 0; i < 2; i++) {
      let gain = 1,
        hz = 14000
      if (world) {
        const position = replay?.camera.eye ?? world.dispatch?.operator.position ?? world.player.position
        const sign = i ? 1 : -1
        let water = 0,
          shelter = 0
        for (let j = 1; j <= 3; j++) {
          const lateral = sign * (j * 33 - 12)
          const forward = j === 2 ? -15 : j * 11
          const x = position.x + c * lateral + s * forward
          const z = position.z + s * lateral - c * forward
          const weight = (6 - j) / 12
          if (archive && replay) {
            shelter += weight * archive.shelter(x, z)
            for (const plane of replay.water) {
              if (Math.abs(plane.x - x) <= plane.width / 2 && Math.abs(plane.z - z) <= plane.depth / 2) {
                water += weight
                break
              }
            }
          } else {
            const ground = world.terrain.height(x, z)
            const roof = world.structures.supportHeight(x, z, Infinity)
            water += weight * clamp((waterLevel(world, x, z) - ground) / 1.5, 0, 1)
            shelter += weight * clamp((roof - ground) / 38, 0, 1)
          }
        }
        // Unequal stretches of onshore wind, stable on pause and replay.
        const beat = (replay?.time ?? world.time) / (3.7 + i * 0.8)
        const epoch = Math.floor(beat)
        const key = world.options.seed ^ Math.imul(i + 1, 0x718f3)
        const a = hash32(key + epoch) / 0x100000000
        const b = hash32(key + epoch + 1) / 0x100000000
        const gust = a + (b - a) * (beat - epoch)
        const rain = world.options.light === 'storm'
        gain =
          ((rain ? 0.8 : 0.6) + (rain ? 0.22 : 0.76) * water + 0.44 * gust) *
          (1 - 0.42 * shelter)
        hz = (rain ? 10500 : 6600) * (0.84 + 0.52 * gust + 0.5 * water) / (1 + 2.8 * shelter)
        if (street) {
          const flank = this.shade(world, street, sign * c, 0, sign * s)
          gain *= (1 - 0.33 * cover) * (1 - 0.17 * flank)
          hz /= 1 + 1.9 * cover + 0.73 * flank
        }
      }
      this.ears[i].frequency.setTargetAtTime(hz, now, cut ? 0.052 : 0.5)
      this.levels[i].setTargetAtTime(gain, now, cut ? 0.06 : 0.58)
    }
  }
}

// Finite, decorrelated impulse responses, not circulating delay lines. A
// shrinking one-pole bandwidth absorbs the top end fastest. Scale by the
// integrated energy of the exponential, independently of device sample rate.
function diffuse(
  context: AudioContext,
  seconds: number,
  to: AudioNode,
  spread: BiquadFilterNode,
): BiquadFilterNode {
  const n = Math.ceil(seconds * context.sampleRate)
  const impulse = context.createBuffer(2, n, context.sampleRate)
  const loss = Math.pow(0.001, 1 / n)
  const gap = Math.ceil((seconds > 1 ? 0.036 : 0.014) * context.sampleRate)
  let seed = hash32(n)
  for (let channel = 0; channel < 2; channel++) {
    const data = impulse.getChannelData(channel)
    let level = Math.sqrt((3 * 2 * Math.log(1000)) / n)
    let low = 0
    for (let i = gap; i < n; i++) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      low += (seed / 0x80000000 - low) * (0.55 - 0.49 * (i / n))
      data[i] = low * level
      level *= loss
    }
  }
  const convolver = context.createConvolver()
  convolver.normalize = false
  convolver.buffer = impulse
  const input = context.createBiquadFilter()
  input.type = 'highpass'
  input.frequency.value = 165
  input.Q.value = -3
  // Keep the long wavelengths in the direct wave. The first arrival
  // precedes the diffuse field and follows the measured image bearing.
  input.connect(to)
  input.connect(convolver).connect(to)
  // Air torn off a broad source is diffuse even over an open beach.
  // Feed only the independent stereo response, never another dry copy.
  // Keep the post-shadow left/right balance and the common low pressure.
  spread.type = 'highpass'
  spread.frequency.value = seconds > 1 ? 115 : 820
  spread.Q.value = -3
  const send = context.createGain()
  send.gain.value = seconds > 1 ? 0.34 : 0.48
  spread.connect(send).connect(convolver)
  return input
}

// Rectify only the control sum. Saturation bounds the cut even when a
// whole salvo arrives together; the critically damped filter removes ripple.
function detector(context: AudioContext, depth: number, knee: number): WaveShaperNode {
  const key = context.createWaveShaper()
  key.channelCountMode = 'explicit'
  key.channelCount = 2
  const curve = new Float32Array(8193)
  for (let i = 0; i < curve.length; i++) {
    const level = Math.max(0, Math.abs(i / 4096 - 1) - 0.00075)
    curve[i] = (-depth * level) / (level + knee)
  }
  key.curve = curve
  return key
}

function smooth(context: AudioContext, key: AudioNode, hz: number): ChannelSplitterNode {
  const envelope = context.createBiquadFilter()
  envelope.frequency.value = hz
  envelope.Q.value = -6.1
  return key.connect(envelope).connect(context.createChannelSplitter(2))
}

// Parallel subtraction, not another gain ride. Each bandpass peaks at
// unity; even both keys fully open cannot cancel or invert a dry voice.
function tailBand(
  context: AudioContext,
  key: ChannelSplitterNode,
  to: AudioNode,
  hz: number,
  q: number,
): BiquadFilterNode {
  const band = context.createBiquadFilter()
  band.type = 'bandpass'
  band.frequency.value = hz
  band.Q.value = q
  // AudioParams sum to mono. Split after filtering so a hard-left
  // intake doesn't dig a hole in a right-hand return or room discharge.
  const channels = band.connect(context.createChannelSplitter(2))
  const stereo = context.createChannelMerger(2)
  for (let ear = 0; ear < 2; ear++) {
    const send = context.createGain()
    send.gain.value = 0
    key.connect(send.gain, ear)
    channels.connect(send, ear).connect(stereo, 0, ear)
  }
  stereo.connect(to)
  return band
}

// Cover the low wake of a blast as well as the falling floor. The skirts
// meet in the low mids where a grip still carries through a closed window.
// Detection and subtraction follow the same registers in each ear.
const loadBand = { hz: 142, q: 0.36, knee: 0.0055 }
const edgeBand = { hz: 2880, q: 0.7, knee: 0.0025 }

function crackKey(
  context: AudioContext,
  heads: AudioNode,
  band: typeof loadBand,
): ChannelSplitterNode {
  const listen = context.createBiquadFilter()
  listen.type = 'bandpass'
  listen.frequency.value = band.hz
  listen.Q.value = band.q
  heads.connect(listen)
  return smooth(context, listen.connect(detector(context, 0.72, band.knee)), 22)
}

// The voice already feeds its dry bus. Send only the two corrections back
// to it, and present the corrected tail to the warning and detail cuts in
// series. No stack of simultaneous keys can subtract the same band twice.
function masker(
  context: AudioContext,
  dry: AudioNode,
  warning: AudioNode,
  detail: AudioNode,
  slab: ChannelSplitterNode,
  steel: ChannelSplitterNode,
): GainNode {
  const tails = context.createGain()
  const correction = context.createGain()
  tails.connect(tailBand(context, slab, correction, loadBand.hz, loadBand.q))
  tails.connect(tailBand(context, steel, correction, edgeBand.hz, edgeBand.q))
  correction.connect(dry)
  correction.connect(warning)
  correction.connect(detail)
  tails.connect(warning)
  tails.connect(detail)
  return tails
}

// A longer second path could read the previous source out of the ring
// even after its short echo finishes. Wait out the *maximum* delay plus
// filter decay. Long diffuse tails belong to the two shared convolvers.
const MAX_DELAY = 0.33
const DRAIN = MAX_DELAY + 0.06

class ReturnTap {
  readonly shade: BiquadFilterNode
  readonly delay: DelayNode
  readonly pan: StereoPannerNode
  readonly send: GainNode
  held?: GainNode
  until = 0
  readonly point = v3()
  direct = false
  hard = false
  active = false
  wall = -1
  checkAt = 0
  lastPan = 0

  constructor(
    context: AudioContext,
    public room: AudioNode,
  ) {
    this.shade = context.createBiquadFilter()
    this.shade.channelCountMode = 'explicit'
    this.shade.channelCount = 1
    this.shade.Q.value = -3
    this.delay = context.createDelay(MAX_DELAY)
    this.pan = context.createStereoPanner()
    this.send = context.createGain()
    this.shade.connect(this.delay).connect(this.pan).connect(this.send)
    this.send.connect(room)
  }
}

export class Output {
  readonly crack: AudioBuffer
  readonly snap: AudioBuffer
  readonly contacts: ContactBank
  readonly scatter: BiquadFilterNode
  readonly roll: BiquadFilterNode
  readonly master: GainNode
  readonly exterior: GainNode
  readonly openAir: GainNode
  readonly shore: Shore
  private readonly gait: GainNode
  private arc?: AudioBuffer
  readonly city: DynamicsCompressorNode
  readonly score: GainNode
  readonly street: BiquadFilterNode
  readonly aircraft: GainNode
  readonly warning: WaveShaperNode
  private readonly intake: BiquadFilterNode
  private readonly debris: BiquadFilterNode
  private readonly structure: BiquadFilterNode
  private readonly texture: BiquadFilterNode
  readonly heads: GainNode
  private readonly subtract: GainNode
  private readonly cityTails: GainNode
  private readonly foregroundTails: GainNode
  private readonly taps: ReturnTap[] = []
  ducks = 0
  private readonly open: BiquadFilterNode
  private readonly returns: GainNode
  private readonly backdrop: GainNode
  private lastAccent = -1
  private warningUntil = 0
  private impactUntil = 0
  private depth = 0

  constructor(readonly context: AudioContext) {
    this.crack = context.createBuffer(1, STROKE_HZ, STROKE_HZ)
    returnStroke(this.crack.getChannelData(0))
    this.snap = context.createBuffer(1, 48000 * snapSeconds, 48000)
    printSnap(this.snap.getChannelData(0))
    this.contacts = contactBank(context)
    this.master = context.createGain()
    // The receiver changes with the lens, not the score or mute control.
    // Sum dry paths, their corrections and the city returns exactly once.
    this.exterior = context.createGain()
    this.openAir = context.createGain()
    this.exterior.connect(this.openAir).connect(this.master)
    this.shore = new Shore(context, this.exterior, this.taps)
    this.gait = context.createGain()
    this.gait.gain.value = 0
    this.gait.connect(this.exterior)
    this.score = context.createGain()
    this.score.connect(this.master)
    this.backdrop = context.createGain()
    this.backdrop.connect(this.exterior)
    // Compress the destruction bus alone. Trim the built-in makeup; never
    // feed its detector with the titan, score or weapons warnings.
    this.city = context.createDynamicsCompressor()
    this.city.threshold.value = -15
    this.city.ratio.value = 4
    this.city.knee.value = 8
    this.city.attack.value = 0.006
    this.city.release.value = 0.28
    const trim = context.createGain()
    trim.gain.value = 0.5
    this.city.connect(trim).connect(this.backdrop)

    this.warning = detector(context, 0.58, 0.005)
    // Key on audible intake, not the motor's low rumble. Keep the same
    // response on both sides of the destruction compressor boundary.
    this.intake = context.createBiquadFilter()
    this.intake.type = 'bandpass'
    this.intake.frequency.value = 1060
    this.intake.Q.value = 0.66
    this.intake.connect(this.warning)
    const warning = smooth(context, this.warning, 8)
    this.debris = tailBand(context, warning, this.city, 1060, 0.66)
    this.structure = tailBand(context, warning, this.exterior, 1060, 0.66)

    // Only audible rasp and escaping air earn a slot above the engine
    // band. Submerged metal and the bass left by a spent wave don't key it.
    this.texture = context.createBiquadFilter()
    this.texture.type = 'bandpass'
    this.texture.frequency.value = 2450
    this.texture.Q.value = 0.76
    const detail = smooth(context, this.texture.connect(detector(context, 0.4, 0.003)), 12)
    const chips = tailBand(context, detail, this.city, 2450, 0.76)
    const fracture = tailBand(context, detail, this.exterior, 2450, 0.76)

    this.heads = context.createGain()
    this.subtract = context.createGain()
    this.subtract.gain.value = -1
    this.subtract.connect(this.heads)
    const slab = crackKey(context, this.heads, loadBand)
    const steel = crackKey(context, this.heads, edgeBand)
    this.cityTails = masker(context, this.city, this.debris, chips, slab, steel)
    this.foregroundTails = masker(context, this.exterior, this.structure, fracture, slab, steel)

    this.aircraft = context.createGain()
    this.aircraft.connect(this.exterior)
    this.aircraft.connect(this.foregroundTails)
    const backing = context.createGain()
    backing.gain.value = 0.42
    this.score.connect(backing).connect(tailBand(context, warning, this.master, 1060, 0.66))
    this.returns = context.createGain()
    this.returns.connect(this.city)
    this.returns.connect(this.cityTails)
    this.scatter = context.createBiquadFilter()
    this.roll = context.createBiquadFilter()
    this.street = diffuse(context, 1.32, this.returns, this.roll)
    this.open = diffuse(context, 0.27, this.returns, this.scatter)

    const limiter = context.createWaveShaper()
    const curve = new Float32Array(2049)
    for (let i = 0; i < curve.length; i++) {
      const x = i / 1024 - 1
      const a = Math.abs(x)
      curve[i] = a < 0.42 ? x : Math.sign(x) * (0.42 + 0.27 * Math.tanh((a - 0.42) / 0.27))
    }
    limiter.curve = curve
    limiter.oversample = '2x'
    this.master.connect(limiter).connect(context.destination)
  }

  clear(now: number): void {
    this.shore.survey = 0
    this.lastAccent = -1
    this.warningUntil = this.impactUntil = 0
    for (const gain of [this.aircraft.gain, this.score.gain, this.backdrop.gain, this.gait.gain]) {
      gain.cancelAndHoldAtTime(now)
      gain.setTargetAtTime(gain === this.gait.gain ? 0 : 1, now, 0.025)
    }
    // Suppress in-flight echoes on mute and world changes, not on pause.
    for (const tap of this.taps) {
      if (tap.until > now) {
        tap.send.gain.cancelAndHoldAtTime(now)
        tap.send.gain.linearRampToValueAtTime(0, now + 0.015)
        tap.until = Math.min(tap.until, now + 0.025 + DRAIN)
      }
      tap.active = false
      tap.held = undefined
    }
    const wet = this.returns.gain
    wet.cancelAndHoldAtTime(now)
    wet.setTargetAtTime(0, now, 0.008)
    wet.setTargetAtTime(1, now + 0.33, 0.11)
  }

  // Both ears get the conducted component. No airborne returns from it:
  // those belong to the later pressure front at the actual attachment.
  conduct(now: number, strength: number, speed: number) {
    const { context } = this
    if (!this.arc) {
      this.arc = context.createBuffer(1, STROKE_HZ / 5, STROKE_HZ)
      contactArc(this.arc.getChannelData(0))
    }
    const source = context.createBufferSource()
    const volume = context.createGain()
    source.buffer = this.arc
    source.playbackRate.value = speed
    volume.gain.value = strength
    source.connect(volume).connect(this.exterior)
    volume.connect(this.heads)
    source.start(now)
    return { source, volume }
  }

  // Subtract only the settling part of the gait. A strike can coincide
  // with a transfer of weight without losing the initial compression.
  strike(now: number): void {
    const gain = this.gait.gain
    gain.cancelAndHoldAtTime(now)
    gain.setTargetAtTime(-0.58, now, 0.006)
    gain.setTargetAtTime(0, now + 0.17, 0.12)
  }

  detail(volume: GainNode, foreground: boolean): void {
    volume.connect(this.texture)
    // Air and steel yield to a real warning, never to one another.
    volume.connect(foreground ? this.structure : this.debris)
  }

  tail(volume: GainNode, start: number, foreground: boolean, cue: SoundCue, speed: number, offset = 0): void {
    const tails = foreground ? this.foregroundTails : this.cityTails
    // These sources already have a sustained register at the start of a
    // cut. They yield to an arriving head, never to a silent visual cue.
    if (
      cue === 'laser' || cue === 'flame' || cue === 'charge' ||
      cue === 'airhorn' || cue === 'wheelset' ||
      cue === 'traffic' || cue === 'fire' || cue === 'hurt' || cue === 'caldera' ||
      cue === 'nacre' || cue === 'vesper' || (cue === 'thunder' && offset >= 0.9) ||
      (cue === 'rebar' && offset > 0)
    ) {
      volume.connect(tails)
      return
    }
    // Split in source time. The roll's first pressure maximum is at
    // 550 ms; steel has to stretch before it tears. A replay can start
    // part-way through either slope without manufacturing a second head.
    const foot = cue === 'step' || cue === 'fountain'
    const late = cue === 'claw' || cue === 'tail' || cue === 'chitin'
    const roll = cue === 'thunder'
    const steel = cue === 'rebar'
    const load = cue === 'slab' || cue === 'girder'
    // Keep the post's recoil in the head. The pane chatter can clear
    // a coincident buckle but must not key a cut on the buckle itself.
    const yieldPost = cue === 'stress'
    const hold = roll ? 0.58 : steel ? 0.54 : yieldPost ? 0.19 : late ? 0.17 :
      cue === 'collapse' ? 0.16 : load || cue === 'glass' ? 0.11 : 0.075
    const release = roll ? 0.9 : steel ? 0.82 : yieldPost ? 0.29 : late ? 0.37 :
      cue === 'collapse' ? 0.34 : load || cue === 'glass' ? 0.21 : 0.17
    // A cut can join the long suction wake well past the release ramp.
    // That is all tail, never an inverted attack or automation in the past.
    if (offset >= release) {
      volume.connect(foot ? this.gait : tails)
      return
    }
    const body = this.context.createGain()
    body.gain.setValueAtTime(Math.max(0, (offset - hold) / (release - hold)), start)
    if (offset < hold) body.gain.setValueAtTime(0, start + (hold - offset) / speed)
    body.gain.linearRampToValueAtTime(1, start + (release - offset) / speed)
    volume.connect(body).connect(foot ? this.gait : tails)
    if (
      foot || late || roll || steel || load ||
      // Only the two pressure discontinuities drive the shell and make
      // room in the old tails. The moving shear stays on the detail bus.
      cue === 'lock' ||
      cue === 'blowback' ||
      cue === 'collapse' ||
      cue === 'plunge' ||
      yieldPost ||
      cue === 'landing' ||
      cue === 'wall' ||
      cue === 'crack' ||
      cue === 'snap' ||
      cue === 'bite' ||
      cue === 'smash'
    ) {
      // The complementary attack is volume - body. No timers, retrigger
      // lockout or scheduled control signal outliving a stolen source.
      volume.connect(this.heads)
      body.connect(this.subtract)
    }
  }

  reflect(source: GainNode, path: SoundPath, end: number): boolean {
    const left = this.tap(source, path.left, end, path.direct)
    const right = this.tap(source, path.right, end, path.direct)
    return left || right
  }

  release(source: GainNode, end: number): void {
    for (const tap of this.taps) {
      if (tap.held !== source) continue
      tap.held = undefined
      tap.until = end + DRAIN
    }
  }

  private tap(source: GainNode, patch: Patch, end: number, direct: boolean): boolean {
    if (!patch.gain) return false
    const { context, taps } = this
    const room = patch.hard ? this.street : this.open
    const now = context.currentTime
    let tap: ReturnTap | undefined
    for (let i = 0; i < taps.length; i++) {
      if (taps[i].until <= now) {
        tap = taps[i]
        if (tap.room === room) break
      }
    }
    if (!tap) {
      // Leave space for immediate contacts under a hail of long tails.
      if (taps.length >= (direct ? 32 : 24)) return false
      tap = new ReturnTap(context, room)
      taps.push(tap)
    } else if (tap.room !== room) {
      tap.send.disconnect()
      tap.send.connect(room)
      tap.room = room
    }
    tap.until = end + DRAIN
    if (end === Infinity) tap.held = source
    tap.shade.frequency.value = patch.hz
    tap.delay.delayTime.value = patch.seconds
    copy(patch.point, tap.point)
    tap.direct = direct
    tap.hard = patch.hard
    tap.wall = patch.wall
    tap.checkAt = now + 0.15
    tap.active = true
    tap.lastPan = patch.pan
    tap.pan.pan.setValueAtTime(patch.pan, now)
    tap.send.gain.setValueAtTime(Math.SQRT2 * patch.gain, now)
    source.connect(tap.shade)
    return true
  }

  engine(volume: GainNode, cue: SoundCue, start: number, track?: AirTrack): void {
    if (cue === 'jet' || cue === 'rotor') {
      volume.connect(this.aircraft)
      return
    }
    if (!track && cue === 'missile') {
      volume.connect(this.exterior)
      volume.connect(this.intake)
      return
    }
    // Complementary gains on the same recording, downstream of every
    // fade and cover change. Only the dry leg can open the intake band.
    const lead = this.context.createGain()
    const pass = this.context.createGain()
    pass.gain.value = 0
    if (track) {
      track.lead = lead.gain
      track.pass = pass.gain
    } else {
      // An unbound sweep still has its printed rise and fall.
      lead.gain.setValueAtTime(1, start + 0.61)
      lead.gain.linearRampToValueAtTime(0, start + 0.94)
      pass.gain.setValueAtTime(0, start + 0.61)
      pass.gain.linearRampToValueAtTime(1, start + 0.94)
    }
    volume.connect(lead).connect(this.exterior)
    lead.connect(this.intake)
    volume.connect(pass).connect(this.aircraft)
  }

  impact(now: number, strength: number, structural: boolean): void {
    const depth = strength * (structural ? 0.58 : 0.26)
    // A lesser hit in the release must not drive a fast *rise* in gain.
    const active = now < this.impactUntil ? this.depth : 1 - this.aircraft.gain.value
    if (depth <= active) return
    const hold = structural ? 0.31 : 0.14
    this.impactUntil = now + hold
    this.depth = depth
    this.ducks++
    this.duck(this.aircraft.gain, 1 - depth, now, hold)
  }

  accent(now: number, warning: boolean, foreground: boolean): void {
    if (!warning && (now < this.warningUntil || now - this.lastAccent < 0.44)) return
    if (warning) this.warningUntil = now + 0.38
    this.lastAccent = now
    this.duck(this.score.gain, warning ? 0.61 : 0.76, now, warning ? 0.38 : 0.18)
    if (foreground) this.duck(this.backdrop.gain, warning ? 0.61 : 0.8, now, 0.22)
  }

  private duck(gain: AudioParam, level: number, now: number, hold: number): void {
    gain.cancelAndHoldAtTime(now)
    gain.setTargetAtTime(level, now, 0.018)
    gain.setTargetAtTime(1, now + hold, 0.3)
  }
}
